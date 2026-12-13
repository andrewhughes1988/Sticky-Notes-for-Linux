import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { DatabaseService } from '../src/main/database';
import { readBoolean, readSignInMode } from '../src/main/ipcHandlers';

/** Builds a database exactly as schema v3 left it (1.2.0), with one note. */
function createV3Database(file: string): void {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE notes (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', content_html TEXT NOT NULL DEFAULT '',
      content_plain TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT 'yellow',
      is_open INTEGER NOT NULL DEFAULT 1, is_pinned INTEGER NOT NULL DEFAULT 0, pos_x INTEGER, pos_y INTEGER,
      width INTEGER NOT NULL DEFAULT 320, height INTEGER NOT NULL DEFAULT 340, z_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER DEFAULT NULL,
      remote_id TEXT DEFAULT NULL, sync_status TEXT NOT NULL DEFAULT 'synced', change_key TEXT DEFAULT NULL,
      last_synced_at INTEGER DEFAULT NULL, last_active_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_notes_is_open ON notes(is_open) WHERE deleted_at IS NULL;
    CREATE INDEX idx_notes_page ON notes(updated_at DESC, id ASC);
    CREATE INDEX idx_notes_deleted_at ON notes(deleted_at DESC) WHERE deleted_at IS NOT NULL;
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE VIRTUAL TABLE notes_fts USING fts5(title, content_plain, content='notes', tokenize='trigram');
    INSERT INTO notes (id, title, content_html, content_plain, created_at, updated_at, last_active_at)
      VALUES ('n1', 'Old note', '<p>Old note</p>', 'Old note', 1, 1, 1);
    INSERT INTO notes_fts(notes_fts) VALUES('rebuild');
    PRAGMA user_version = 3;
  `);
  db.close();
}

test('migration v3 → v4 adds sync bookkeeping, backs up first, and leaves notes unsynced', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-v4-'));
  const file = path.join(dir, 'stickynotes.db');
  try {
    createV3Database(file);
    const service = new DatabaseService(file);
    try {
      const note = service.getNoteById('n1')!;
      assert.equal(note.content_plain, 'Old note');
      assert.equal(note.local_rev, 1);
      assert.equal(note.synced_rev, 0);
      assert.equal(note.remote_id, null);
      assert.equal(note.sync_excluded, 0);
      assert.equal(service.getDirtyNotes().length, 1, 'existing notes wait for the sign-in choice');
      assert.equal(service.getAllNotes({ search: 'Old' }).length, 1, 'search still works');
      assert.equal(service.listMigrationBackups().length, 1);
    } finally {
      service.close();
    }
    const raw = new Database(file, { readonly: true });
    try {
      assert.equal(raw.pragma('user_version', { simple: true }), 4);
      const tables = (
        raw.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','index')").all() as {
          name: string;
        }[]
      ).map((r) => r.name);
      for (const name of [
        'sync_state',
        'sync_tombstones',
        'idx_notes_remote_id',
        'idx_notes_dirty',
      ]) {
        assert.ok(tables.includes(name), name);
      }
    } finally {
      raw.close();
    }
    // Re-opening a v4 database runs no migration and makes no new backup.
    new DatabaseService(file).close();
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.bak')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only content edits, deletes and restores mark a note for sync', () => {
  const db = new DatabaseService(':memory:');
  try {
    const note = db.createNote({ content_html: '<p>a</p>', content_plain: 'a' });
    const rev = () => db.getNoteForSync(note.id)!.local_rev;
    const start = rev();
    db.updateNote(note.id, { color: 'blue' });
    db.updateNoteBounds(note.id, { x: 1, y: 2, width: 300, height: 300 });
    db.toggleNotePin(note.id);
    assert.equal(rev(), start, 'color, bounds and pin are local-only');
    db.updateNote(note.id, { content_html: '<p>b</p>', content_plain: 'b' });
    assert.equal(rev(), start + 1);
    db.deleteNote(note.id);
    assert.equal(rev(), start + 2);
    db.restoreNote(note.id);
    assert.equal(rev(), start + 3);
  } finally {
    db.close();
  }
});

test('remote_id is unique so one remote note can never link to two local notes', () => {
  const db = new DatabaseService(':memory:');
  try {
    db.createNote({ remote_id: 'R1', content_plain: 'a' });
    assert.throws(() => db.createNote({ remote_id: 'R1', content_plain: 'b' }));
  } finally {
    db.close();
  }
});

test('sync IPC validators accept only the documented values', () => {
  assert.equal(readSignInMode('merge'), 'merge');
  assert.equal(readSignInMode('downloadOnly'), 'downloadOnly');
  assert.throws(() => readSignInMode('upload'));
  assert.throws(() => readSignInMode(undefined));
  assert.equal(readBoolean(true), true);
  assert.throws(() => readBoolean('true'));
});
