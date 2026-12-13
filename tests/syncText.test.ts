import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SyncStatus } from '../src/shared/types';
import { syncGlyphAction, syncGlyphTitle } from '../src/renderer/utils/syncText';

const base: SyncStatus = {
  state: 'idle',
  enabled: true,
  account: { name: 'Test', username: 'test@example.com' },
  lastSyncedAt: Date.now(),
  error: null,
  conflictCount: 0,
  sessionOnly: false,
};

test('the header sync icon syncs when that can help, and opens the menu when the user must act', () => {
  assert.equal(syncGlyphAction(base), 'syncNow');
  assert.equal(syncGlyphAction({ ...base, state: 'offline', error: 'network' }), 'syncNow');
  assert.equal(syncGlyphAction({ ...base, state: 'error', error: 'throttled' }), 'syncNow');
  assert.equal(syncGlyphAction({ ...base, state: 'syncing' }), 'none');
  assert.equal(syncGlyphAction({ ...base, state: 'disabled' }), 'openMenu');
  for (const error of [
    'authExpired',
    'consentRevoked',
    'accountUnsupported',
    'massDeletePaused',
  ] as const) {
    assert.equal(syncGlyphAction({ ...base, state: 'error', error }), 'openMenu', error);
  }
  assert.equal(syncGlyphTitle(base), 'Last synced just now · Click to sync now');
  assert.equal(syncGlyphTitle({ ...base, state: 'syncing' }), 'Syncing…');
});
