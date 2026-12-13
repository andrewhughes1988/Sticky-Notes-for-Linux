import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseService } from '../src/main/database';
import {
  AuthRequiredError,
  type AuthProvider,
  type SignedInAccount,
  SignInCancelledError,
} from '../src/main/sync/auth';
import { GraphError } from '../src/main/sync/graphClient';
import { SyncService, type SyncNotifier } from '../src/main/sync/syncService';
import type { SyncStatus } from '../src/shared/types';
import { FakeGraph } from './helpers/fakeGraph';

class FakeAuth implements AuthProvider {
  sessionOnly = false;
  account: SignedInAccount | null = null;
  nextSignIn: SignedInAccount | Error = {
    homeAccountId: 'acct-1',
    tenantId: '9188040d-6c67-4c5b-b112-36a304b66dad',
    name: 'Test User',
    username: 'test@example.com',
  };
  async currentAccount() {
    return this.account;
  }
  async signIn() {
    if (this.nextSignIn instanceof Error) throw this.nextSignIn;
    this.account = this.nextSignIn;
    return this.account;
  }
  async getAccessToken() {
    if (!this.account) throw new AuthRequiredError();
    return 'token';
  }
  async signOut() {
    this.account = null;
  }
}

/** Timers that never fire on their own; tests run cycles explicitly with syncNow(). */
const manualTimers = { setTimeout: () => ({}), clearTimeout: () => {} };

function setup() {
  const db = new DatabaseService(':memory:');
  const graph = new FakeGraph();
  const auth = new FakeAuth();
  const statuses: SyncStatus[] = [];
  const changes: { changed: Set<string>; trashed: Set<string> }[] = [];
  const notifier: SyncNotifier = {
    notesChanged: (changed, trashed) => changes.push({ changed, trashed }),
    statusChanged: (status) => statuses.push(status),
  };
  const service = new SyncService(db, graph, auth, notifier, () => {}, manualTimers);
  return { db, graph, auth, service, statuses, changes };
}

test('signed out by default; sign-in with merge uploads local notes and reports idle', async () => {
  const { db, graph, service } = setup();
  try {
    await service.init();
    assert.equal(service.getStatus().state, 'signedOut');
    db.createNote({ content_html: '<p>mine</p>', content_plain: 'mine' });
    const status = await service.signIn('merge');
    assert.equal(status.state, 'idle');
    assert.deepEqual(status.account, { name: 'Test User', username: 'test@example.com' });
    assert.ok(status.lastSyncedAt);
    assert.equal(graph.notes.size, 1);
  } finally {
    db.close();
  }
});

test('a cancelled sign-in changes nothing', async () => {
  const { db, auth, service } = setup();
  try {
    auth.nextSignIn = new SignInCancelledError();
    const status = await service.signIn('merge');
    assert.equal(status.state, 'signedOut');
    assert.equal(status.error, 'signInCancelled');
    assert.equal(db.getSyncValue('account_id'), null);
  } finally {
    db.close();
  }
});

test('signing in with a different account drops the old links instead of mixing accounts', async () => {
  const { db, graph, auth, service } = setup();
  try {
    const note = db.createNote({ content_html: '<p>shared</p>', content_plain: 'shared' });
    await service.signIn('merge');
    assert.ok(db.getNoteById(note.id)!.remote_id);
    await service.signOut(true);
    assert.ok(
      db.getNoteById(note.id)!.remote_id,
      'keep-local sign-out keeps links for the same account'
    );

    auth.nextSignIn = {
      homeAccountId: 'acct-2',
      tenantId: 't',
      name: 'Other',
      username: 'o@example.com',
    };
    const otherGraph = graph; // same fake server stands in for the second account
    otherGraph.notes.clear();
    await service.signIn('downloadOnly');
    assert.equal(db.getNoteById(note.id)!.remote_id, null);
    assert.equal(db.getNoteById(note.id)!.sync_excluded, 1);
  } finally {
    db.close();
  }
});

test('sign-out with remove moves synced notes to local Trash and deletes nothing remotely', async () => {
  const { db, graph, service, changes } = setup();
  try {
    const synced = db.createNote({ content_html: '<p>synced</p>', content_plain: 'synced' });
    await service.signIn('merge');
    const local = db.createNote({
      content_html: '<p>later</p>',
      content_plain: 'later',
      sync_excluded: 1,
    });
    graph.calls = [];
    const { status, trashed } = await service.signOut(false);
    assert.equal(status.state, 'signedOut');
    assert.deepEqual(trashed, [synced.id]);
    assert.equal(db.getNoteById(synced.id), null);
    assert.ok(db.getNoteById(local.id));
    assert.equal(graph.writes().length, 0);
    assert.equal(graph.notes.size, 1);
    assert.ok(changes.at(-1)!.trashed.has(synced.id));
  } finally {
    db.close();
  }
});

test('turning sync off stops cycles; an expired sign-in asks the user to sign in again', async () => {
  const { db, graph, auth, service } = setup();
  try {
    await service.signIn('merge');
    service.setEnabled(false);
    assert.equal(service.getStatus().state, 'disabled');
    db.createNote({ content_html: '<p>x</p>', content_plain: 'x' });
    graph.calls = [];
    await service.syncNow();
    assert.equal(graph.calls.length, 0);

    service.setEnabled(true);
    auth.getAccessToken = async () => {
      throw new AuthRequiredError();
    };
    const failingGraph = graph;
    failingGraph.delta = async () => {
      throw new AuthRequiredError();
    };
    const status = await service.syncNow();
    assert.equal(status.state, 'error');
    assert.equal(status.error, 'authExpired');
  } finally {
    db.close();
  }
});

test('network and throttling failures are reported and retried, not surfaced as banners', async () => {
  const { db, graph, service } = setup();
  try {
    await service.signIn('merge');
    graph.delta = async () => {
      throw new TypeError('fetch failed');
    };
    assert.equal((await service.syncNow()).state, 'offline');
    graph.delta = async () => {
      throw new GraphError(429, 'TooManyRequests', 60_000);
    };
    const status = await service.syncNow();
    assert.equal(status.state, 'error');
    assert.equal(status.error, 'throttled');
  } finally {
    db.close();
  }
});

test('conflicts are counted for the Manager notice until dismissed', async () => {
  const { db, graph, service } = setup();
  try {
    const note = db.createNote({ content_html: '<p>a</p>', content_plain: 'a' });
    await service.signIn('merge');
    graph.remoteEdit(db.getNoteById(note.id)!.remote_id!, { html: '<p>remote</p>' });
    db.updateNote(note.id, { content_html: '<p>local</p>', content_plain: 'local' });
    assert.equal((await service.syncNow()).conflictCount, 1);
    assert.equal(service.dismissNotice().conflictCount, 0);
  } finally {
    db.close();
  }
});

test('a paused mass delete is reported and applied only after confirmation', async () => {
  const { db, graph, service } = setup();
  try {
    for (let i = 0; i < 12; i++) graph.remoteCreate(`<p>n${i}</p>`);
    await service.signIn('merge');
    for (const id of [...graph.notes.keys()]) graph.remoteDelete(id);
    const paused = await service.syncNow();
    assert.equal(paused.error, 'massDeletePaused');
    assert.equal(db.getAllNotes().length, 12);
    const applied = await service.confirmMassDelete();
    assert.equal(applied.state, 'idle');
    assert.equal(db.getAllNotes().length, 0);
  } finally {
    db.close();
  }
});
