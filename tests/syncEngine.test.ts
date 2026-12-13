import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { DatabaseService } from '../src/main/database';
import { AesGcmNoteCipher, generateDataEncryptionKey } from '../src/main/crypto';
import { DELTA_LINK_KEY, SyncEngine } from '../src/main/sync/syncEngine';
import { FakeGraph } from './helpers/fakeGraph';

function setup() {
  const db = new DatabaseService(':memory:');
  const graph = new FakeGraph();
  const engine = new SyncEngine(db, graph, 'test-host', () => new Date('2026-12-12T12:00:00Z'));
  return { db, graph, engine };
}

function localNote(db: DatabaseService, text: string) {
  return db.createNote({ content_html: `<p>${text}</p>`, content_plain: text });
}

function edit(db: DatabaseService, id: string, text: string) {
  db.updateNote(id, { content_html: `<p>${text}</p>`, content_plain: text });
}

function activeNotes(db: DatabaseService) {
  return db.getAllNotes();
}

test('first sync uploads local notes, downloads remote ones closed, and a second cycle writes nothing', async () => {
  const { db, graph, engine } = setup();
  try {
    const local = localNote(db, 'Linux groceries');
    graph.remoteCreate(
      '<div><p><span style="font-weight:bold">From</span> Windows</p></div>',
      'From Windows'
    );

    const first = await engine.run();
    assert.deepEqual(graph.writes(), ['create']);
    const uploaded = [...graph.notes.values()].find((n) => n.html.includes('Linux groceries'));
    assert.ok(uploaded, 'local note uploaded');
    assert.equal(uploaded.subject, 'Linux groceries');
    assert.equal(db.getNoteById(local.id)?.remote_id, uploaded.id);

    const downloaded = activeNotes(db).find((n) => n.content_plain === 'From Windows');
    assert.ok(downloaded, 'remote note downloaded');
    assert.equal(downloaded.is_open, 0);
    assert.equal(downloaded.content_html, '<p><strong>From</strong> Windows</p>');
    assert.equal(downloaded.local_rev, downloaded.synced_rev);
    assert.ok(first.changedNoteIds.has(downloaded.id));

    graph.calls = [];
    const second = await engine.run();
    assert.deepEqual(graph.writes(), [], 'echo of our own create is not re-applied or re-pushed');
    assert.equal(second.changedNoteIds.size, 0);
    assert.equal(activeNotes(db).length, 2);
  } finally {
    db.close();
  }
});

test('download-only sign-in keeps existing local notes local, but new notes upload', async () => {
  const { db, graph, engine } = setup();
  try {
    const existing = localNote(db, 'Private Linux note');
    db.applySignInMode('downloadOnly');
    graph.remoteCreate('<p>Remote</p>');
    await engine.run();
    assert.equal(graph.writes().length, 0);
    assert.equal(db.getNoteById(existing.id)?.remote_id, null);

    localNote(db, 'Created after sign-in');
    await engine.run();
    assert.deepEqual(graph.writes(), ['create']);
  } finally {
    db.close();
  }
});

test('empty notes are not uploaded until they have text', async () => {
  const { db, graph, engine } = setup();
  try {
    const note = db.createNote({});
    await engine.run();
    assert.equal(graph.writes().length, 0);
    edit(db, note.id, 'now with text');
    await engine.run();
    assert.deepEqual(graph.writes(), ['create']);
  } finally {
    db.close();
  }
});

test('local edits push with If-Match and remote edits apply to clean notes', async () => {
  const { db, graph, engine } = setup();
  try {
    const note = localNote(db, 'v1');
    await engine.run();
    const remoteId = db.getNoteById(note.id)!.remote_id!;

    edit(db, note.id, 'v2 from Linux');
    graph.calls = [];
    await engine.run();
    assert.deepEqual(graph.writes(), [`update ${remoteId}`]);
    assert.match(graph.notes.get(remoteId)!.html, /v2 from Linux/);

    graph.remoteEdit(remoteId, {
      html: '<p>v3 from <span style="font-style:italic">Windows</span></p>',
    });
    const result = await engine.run();
    const updated = db.getNoteById(note.id)!;
    assert.equal(updated.content_html, '<p>v3 from <em>Windows</em></p>');
    assert.equal(updated.content_plain, 'v3 from Windows');
    assert.equal(updated.title, 'v3 from Windows');
    assert.equal(updated.local_rev, updated.synced_rev);
    assert.ok(result.changedNoteIds.has(note.id));
  } finally {
    db.close();
  }
});

test('edits on both sides keep both versions: remote wins in place, local becomes a conflicted copy', async () => {
  const { db, graph, engine } = setup();
  try {
    const note = localNote(db, 'original');
    await engine.run();
    const remoteId = db.getNoteById(note.id)!.remote_id!;

    graph.remoteEdit(remoteId, { html: '<p>Windows edit</p>' });
    edit(db, note.id, 'Linux edit');
    const result = await engine.run(); // push gets 412, then resolves

    assert.equal(result.conflicts, 1);
    assert.equal(result.followUp, true);
    assert.equal(db.getNoteById(note.id)!.content_plain, 'Windows edit');
    const copy = activeNotes(db).find((n) => n.content_plain.includes('Linux edit'));
    assert.ok(copy, 'local text kept');
    assert.match(
      copy.content_plain,
      /^Conflicted copy · test-host · 2026-12-12 12:00\nLinux edit$/
    );
    assert.equal(copy.remote_id, null);

    await engine.run(); // follow-up uploads the copy
    assert.equal(db.getNoteById(copy.id)!.remote_id !== null, true);
    assert.equal(graph.notes.size, 2);
  } finally {
    db.close();
  }
});

test('remote delete trashes a clean note; a note edited here is kept and uploaded again', async () => {
  const { db, graph, engine } = setup();
  try {
    const clean = localNote(db, 'clean');
    const edited = localNote(db, 'edited');
    await engine.run();
    const cleanRemote = db.getNoteById(clean.id)!.remote_id!;
    const editedRemote = db.getNoteById(edited.id)!.remote_id!;

    graph.remoteDelete(cleanRemote);
    graph.remoteDelete(editedRemote);
    edit(db, edited.id, 'edited again on Linux');
    const result = await engine.run();

    assert.equal(db.getNoteById(clean.id), null, 'clean note moved to Trash');
    assert.ok(db.getDeletedNotes().some((n) => n.id === clean.id));
    assert.ok(result.trashedNoteIds.has(clean.id));
    // The edited note's update hits 404, so it is unlinked and re-created.
    await engine.run();
    const kept = db.getNoteById(edited.id)!;
    assert.equal(kept.content_plain, 'edited again on Linux');
    assert.ok(kept.remote_id && kept.remote_id !== editedRemote);
  } finally {
    db.close();
  }
});

test('local delete removes the remote note; restoring from Trash uploads it again', async () => {
  const { db, graph, engine } = setup();
  try {
    const note = localNote(db, 'to be deleted');
    await engine.run();
    const remoteId = db.getNoteById(note.id)!.remote_id!;

    db.deleteNote(note.id);
    graph.calls = [];
    await engine.run();
    assert.deepEqual(graph.writes(), [`remove ${remoteId}`]);
    assert.equal(graph.notes.has(remoteId), false);

    db.restoreNote(note.id);
    graph.calls = [];
    await engine.run();
    assert.deepEqual(graph.writes(), ['create']);
    assert.notEqual(db.getNoteById(note.id)!.remote_id, remoteId);
  } finally {
    db.close();
  }
});

test('a local delete does not remove a note edited remotely since the last sync', async () => {
  const { db, graph, engine } = setup();
  try {
    const note = localNote(db, 'shared');
    await engine.run();
    const remoteId = db.getNoteById(note.id)!.remote_id!;
    graph.remoteEdit(remoteId, { html: '<p>edited on Windows</p>' });
    db.deleteNote(note.id);
    await engine.run();
    assert.ok(graph.notes.has(remoteId), 'remote edit survives');
    assert.ok(
      activeNotes(db).some((n) => n.content_plain === 'edited on Windows'),
      'edit comes back'
    );
  } finally {
    db.close();
  }
});

test('permanent delete and Empty Trash leave tombstones that delete remotely', async () => {
  const { db, graph, engine } = setup();
  try {
    const a = localNote(db, 'a');
    const b = localNote(db, 'b');
    await engine.run();
    const remoteA = db.getNoteById(a.id)!.remote_id!;
    const remoteB = db.getNoteById(b.id)!.remote_id!;

    // Deleted and purged before any sync ran: only the tombstone remembers the remote note.
    db.deleteNote(a.id);
    db.permanentlyDeleteNote(a.id);
    db.deleteNote(b.id);
    db.emptyTrash();
    assert.equal(db.getTombstones().length, 2);

    await engine.run();
    assert.equal(graph.notes.has(remoteA), false);
    assert.equal(graph.notes.has(remoteB), false);
    assert.equal(db.getTombstones().length, 0);
  } finally {
    db.close();
  }
});

test('a crash after the create request does not duplicate the note', async () => {
  const { db, graph, engine } = setup();
  try {
    const note = localNote(db, 'only once');
    graph.failAfterNextCreate = true;
    await assert.rejects(engine.run());
    assert.equal(graph.notes.size, 1);
    assert.equal(db.getNoteById(note.id)!.remote_id, null);

    await engine.run();
    await engine.run();
    assert.equal(graph.notes.size, 1, 'no second remote copy');
    assert.equal(db.getNoteById(note.id)!.remote_id, [...graph.notes.keys()][0]);
    assert.equal(activeNotes(db).length, 1, 'no duplicate local copy');
  } finally {
    db.close();
  }
});

test('an expired delta token triggers a full resync that also catches missed deletes', async () => {
  const { db, graph, engine } = setup();
  try {
    const keep = localNote(db, 'keep');
    const gone = localNote(db, 'gone');
    await engine.run();
    graph.remoteDelete(db.getNoteById(gone.id)!.remote_id!);
    graph.expiredBelow = Number.MAX_SAFE_INTEGER; // every stored token is now expired
    graph.calls = [];
    await engine.run();
    assert.deepEqual(
      graph.calls.filter((c) => c.startsWith('delta')),
      ['delta(link)', 'delta()']
    );
    assert.ok(db.getNoteById(keep.id));
    assert.equal(db.getNoteById(gone.id), null);
    assert.ok(db.getSyncValue(DELTA_LINK_KEY));
  } finally {
    db.close();
  }
});

test('delta paging follows nextLink until the deltaLink', async () => {
  const { db, graph, engine } = setup();
  try {
    graph.pageSize = 2;
    for (let i = 0; i < 5; i++) graph.remoteCreate(`<p>remote ${i}</p>`);
    await engine.run();
    assert.equal(activeNotes(db).length, 5);
    assert.equal(graph.calls.filter((c) => c.startsWith('delta')).length, 3);
  } finally {
    db.close();
  }
});

test('the mass-delete guard pauses a pull that would remove most notes until confirmed', async () => {
  const { db, graph, engine } = setup();
  try {
    for (let i = 0; i < 12; i++) graph.remoteCreate(`<p>note ${i}</p>`);
    await engine.run();
    assert.equal(activeNotes(db).length, 12);
    const link = db.getSyncValue(DELTA_LINK_KEY);

    for (const id of [...graph.notes.keys()]) graph.remoteDelete(id);
    const paused = await engine.run();
    assert.equal(paused.massDeletePaused, true);
    assert.equal(paused.pendingRemovals, 12);
    assert.equal(activeNotes(db).length, 12, 'nothing trashed');
    assert.equal(db.getSyncValue(DELTA_LINK_KEY), link, 'delta link not advanced');

    const confirmed = await engine.run({ allowMassDelete: true });
    assert.equal(confirmed.trashedNoteIds.size, 12);
    assert.equal(activeNotes(db).length, 0);
    assert.equal(db.getDeletedNotes().length, 12, 'recoverable from Trash');
  } finally {
    db.close();
  }
});

test('an image added on Windows updates the attachment flag without touching the text', async () => {
  const { db, graph, engine } = setup();
  try {
    const remoteId = graph.remoteCreate('<p>with picture</p>');
    await engine.run();
    const note = activeNotes(db)[0];
    graph.remoteEdit(remoteId, { hasAttachments: true });
    const result = await engine.run();
    const after = db.getNoteById(note.id)!;
    assert.equal(after.remote_has_attachments, 1);
    assert.equal(after.content_html, note.content_html);
    assert.equal(after.updated_at, note.updated_at, 'not treated as a content change');
    assert.ok(result.changedNoteIds.has(note.id), 'open window refreshes the badge');

    // Editing it from Linux still works and does not drop the flag.
    edit(db, note.id, 'with picture, edited on Linux');
    await engine.run();
    assert.match(graph.notes.get(remoteId)!.html, /edited on Linux/);
    assert.equal(graph.notes.get(remoteId)!.hasAttachments, true);
  } finally {
    db.close();
  }
});

test('checklists, marks and links survive a Linux → Windows → Linux round trip', async () => {
  const { db, graph, engine } = setup();
  try {
    const html =
      '<p><strong>Plan</strong> <u>today</u> see <a href="https://example.com" rel="noopener noreferrer">site</a></p>' +
      '<ul class="task-list" data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label><div><p>done</p></div></li>' +
      '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>todo</p></div></li></ul>';
    const note = db.createNote({
      content_html: html,
      content_plain: 'Plan today see site\ndone\ntodo',
    });
    await engine.run();
    const remote = graph.notes.get(db.getNoteById(note.id)!.remote_id!)!;
    assert.match(remote.html, /<span style="font-weight:bold">Plan<\/span>/);
    assert.match(remote.html, /\[x\] done/);
    assert.match(remote.html, /\[ \] todo/);
    assert.match(remote.html, /site \(https:\/\/example\.com\/\)/);

    // Windows rewrites the note in its dialect (as observed), adding a word.
    graph.remoteEdit(remote.id, {
      html: '<div><p><span style="font-weight:bold">Plan</span> <span style="text-decoration:underline">today</span> see site (https://example.com/)</p><ul style="padding:0px 20px"><li style="list-style-type:disc"><p>[x] done</p></li><li style="list-style-type:disc"><p>[ ] todo later</p></li></ul></div>',
    });
    await engine.run();
    const back = db.getNoteById(note.id)!;
    assert.match(back.content_html, /<strong>Plan<\/strong> <u>today<\/u>/);
    assert.match(back.content_html, /data-type="taskItem" data-checked="true">.*<p>done<\/p>/);
    assert.match(back.content_html, /data-checked="false">.*<p>todo later<\/p>/);
  } finally {
    db.close();
  }
});

test('sync works with encryption at rest and keeps note content encrypted on disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-sync-'));
  const file = path.join(dir, 'notes.db');
  const db = new DatabaseService(file);
  const graph = new FakeGraph();
  const engine = new SyncEngine(db, graph, 'test-host');
  try {
    db.enableEncryption(new AesGcmNoteCipher(generateDataEncryptionKey()), 'wrapped-key');
    localNote(db, 'secret plan');
    graph.remoteCreate('<p>remote secret</p>');
    await engine.run();
    assert.ok(
      [...graph.notes.values()].some((n) => n.html.includes('secret plan')),
      'uploaded as plaintext'
    );
    assert.deepEqual(
      activeNotes(db)
        .map((n) => n.content_plain)
        .sort(),
      ['remote secret', 'secret plan']
    );

    const raw = new Database(file, { readonly: true });
    try {
      const rows = raw
        .prepare('SELECT title, content_html, content_plain FROM notes')
        .all() as Record<string, string>[];
      assert.equal(rows.length, 2);
      for (const row of rows) {
        for (const value of Object.values(row)) assert.match(value, /^enc:v1:/, 'stored encrypted');
      }
    } finally {
      raw.close();
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hasSyncKeyWithPrefix matches a literal prefix only', () => {
  const db = new DatabaseService(':memory:');
  try {
    assert.equal(db.hasSyncKeyWithPrefix('pending_create:'), false);
    db.setSyncValue('pending_createX', '1');
    assert.equal(db.hasSyncKeyWithPrefix('pending_create:'), false);
    db.setSyncValue('pending_create:abc', '3');
    assert.equal(db.hasSyncKeyWithPrefix('pending_create:'), true);
    db.setSyncValue('pending_create:abc', null);
    assert.equal(db.hasSyncKeyWithPrefix('pending_create:'), false);
  } finally {
    db.close();
  }
});
