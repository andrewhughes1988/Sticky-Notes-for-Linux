import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TokenCacheContext } from '@azure/msal-node';
import {
  DEFAULT_CLIENT_ID,
  SignInCancelledError,
  createSealedCachePlugin,
  listenForAuthCode,
  resolveClientId,
} from '../src/main/sync/auth';
import type { KeyringAdapter } from '../src/main/crypto';

test('the loopback listener binds 127.0.0.1, returns the code once, and closes', async () => {
  const listener = await listenForAuthCode('state-1', 5_000);
  const port = new URL(listener.redirectUri).port;
  assert.match(listener.redirectUri, /^http:\/\/127\.0\.0\.1:\d+$/);

  const other = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
  assert.equal(other.status, 404);

  const page = await fetch(
    `http://127.0.0.1:${port}/?code=abc&state=state-1&client_info=eyJ1aWQiOiJ4In0`
  );
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.match(await page.text(), /Signed in/);
  assert.deepEqual(await listener.code, { code: 'abc', clientInfo: 'eyJ1aWQiOiJ4In0' });

  await assert.rejects(
    fetch(`http://127.0.0.1:${port}/?code=again&state=state-1`),
    'server closed'
  );
});

test('a wrong state or a declined consent is treated as cancelled', async () => {
  const wrong = await listenForAuthCode('expected', 5_000);
  await fetch(`${wrong.redirectUri}/?code=abc&state=forged`);
  await assert.rejects(wrong.code, SignInCancelledError);

  const declined = await listenForAuthCode('s', 5_000);
  await fetch(`${declined.redirectUri}/?error=access_denied&state=s`);
  await assert.rejects(declined.code, SignInCancelledError);
});

test('an abandoned sign-in times out and stops listening', async () => {
  const listener = await listenForAuthCode('s', 50);
  await assert.rejects(listener.code, SignInCancelledError);
  const port = new URL(listener.redirectUri).port;
  await assert.rejects(fetch(`http://127.0.0.1:${port}/?code=late&state=s`));
});

function fakeKeyring(available: boolean): KeyringAdapter {
  return {
    isAvailable: () => available,
    backendName: () => (available ? 'kwallet6' : 'basic_text'),
    seal: (secret) => Buffer.from(`sealed:${secret}`).toString('base64'),
    unseal: (sealed) =>
      Buffer.from(sealed, 'base64')
        .toString()
        .replace(/^sealed:/, ''),
  };
}

function fakeContext(initial: string, changed: boolean) {
  let stored = initial;
  const context = {
    cacheHasChanged: changed,
    tokenCache: {
      serialize: () => stored,
      deserialize: (value: string) => {
        stored = value;
      },
    },
  } as unknown as TokenCacheContext;
  return { context, read: () => stored };
}

test('the token cache is sealed by the keyring on disk with mode 0600', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-auth-'));
  const file = path.join(dir, 'msal-cache.bin');
  try {
    const plugin = createSealedCachePlugin(file, fakeKeyring(true), () => {});
    await plugin.afterCacheAccess(fakeContext('{"RefreshToken":"rt"}', true).context);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /RefreshToken/);

    const reader = fakeContext('', false);
    await plugin.beforeCacheAccess(reader.context);
    assert.equal(reader.read(), '{"RefreshToken":"rt"}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('without a keyring the token cache stays in memory and survives MSAL reloads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticky-auth-'));
  const file = path.join(dir, 'msal-cache.bin');
  try {
    const plugin = createSealedCachePlugin(file, fakeKeyring(false), () => {});
    await plugin.afterCacheAccess(fakeContext('{"RefreshToken":"rt"}', true).context);
    assert.equal(fs.existsSync(file), false);
    // MSAL clears memory before each silent lookup and expects the plugin to restore it.
    const reload = fakeContext('', false);
    await plugin.beforeCacheAccess(reload.context);
    assert.equal(reload.read(), '{"RefreshToken":"rt"}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the client ID can be overridden for forks, but only with a GUID', () => {
  assert.equal(resolveClientId({}), DEFAULT_CLIENT_ID);
  const custom = '11111111-2222-3333-4444-555555555555';
  assert.equal(resolveClientId({ STICKY_NOTES_MS_CLIENT_ID: custom }), custom);
  assert.equal(resolveClientId({ STICKY_NOTES_MS_CLIENT_ID: 'not-a-guid' }), DEFAULT_CLIENT_ID);
});
