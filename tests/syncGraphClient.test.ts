import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GraphClient,
  GraphError,
  assertGraphUrl,
  readGraphNote,
  toSyncErrorCode,
} from '../src/main/sync/graphClient';

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

function fakeFetch(replies: Reply[]) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.headers,
    });
  };
  return { fetchImpl, requests };
}

const NOTE = {
  id: 'AQMk1',
  changeKey: 'CK1',
  subject: 'Hi',
  body: { contentType: 'html', content: '<p>Hi</p>' },
  hasAttachments: false,
};

test('only Graph over HTTPS is ever contacted, including links Graph returns', () => {
  assert.equal(
    assertGraphUrl('https://graph.microsoft.com/v1.0/me/notes/delta?$deltatoken=x'),
    'https://graph.microsoft.com/v1.0/me/notes/delta?$deltatoken=x'
  );
  for (const bad of [
    'http://graph.microsoft.com/v1.0/me/notes',
    'https://graph.microsoft.com.evil.example/v1.0',
    'https://user:pw@graph.microsoft.com/v1.0',
    'https://evil.example/?https://graph.microsoft.com',
    'not a url',
  ]) {
    assert.throws(() => assertGraphUrl(bad), GraphError, bad);
  }
});

test('delta rejects a nextLink that points anywhere but Graph', async () => {
  const { fetchImpl } = fakeFetch([
    { status: 200, body: { value: [], '@odata.nextLink': 'https://evil.example/steal' } },
  ]);
  const client = new GraphClient(fetchImpl, async () => 'token');
  await assert.rejects(client.delta(), (error: GraphError) => error.code === 'untrustedLink');
});

test('delta parses notes and @removed items and sends the bearer token', async () => {
  const { fetchImpl, requests } = fakeFetch([
    {
      status: 200,
      body: {
        value: [NOTE, { id: 'gone', '@removed': { reason: 'deleted' } }],
        '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/notes/delta?$deltatoken=abc',
      },
    },
  ]);
  const client = new GraphClient(fetchImpl, async () => 'secret-token');
  const page = await client.delta();
  assert.equal(page.items.length, 2);
  assert.deepEqual(page.items[1], { removed: true, id: 'gone' });
  assert.equal(page.items[0].removed, false);
  assert.match(
    requests[0].url,
    /^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/notes\/delta\?\$select=/
  );
  assert.equal(
    (requests[0].init.headers as Record<string, string>).authorization,
    'Bearer secret-token'
  );
  assert.equal(requests[0].init.redirect, 'error');
});

test('a 401 refreshes the token once and retries', async () => {
  const { fetchImpl, requests } = fakeFetch([{ status: 401 }, { status: 200, body: NOTE }]);
  const forced: boolean[] = [];
  const client = new GraphClient(fetchImpl, async (force) => {
    forced.push(force);
    return force ? 'fresh' : 'stale';
  });
  const note = await client.get('AQMk1');
  assert.equal(note?.changeKey, 'CK1');
  assert.deepEqual(forced, [false, true]);
  assert.equal(requests.length, 2);
});

test('a short Retry-After is honoured once inline; a long one surfaces as throttled', async () => {
  const slept: number[] = [];
  const short = fakeFetch([
    { status: 429, headers: { 'retry-after': '2' } },
    { status: 200, body: NOTE },
  ]);
  const client = new GraphClient(
    short.fetchImpl,
    async () => 't',
    async (ms) => {
      slept.push(ms);
    }
  );
  await client.get('x');
  assert.deepEqual(slept, [2000]);

  const long = fakeFetch([{ status: 429, headers: { 'retry-after': '120' } }]);
  const client2 = new GraphClient(
    long.fetchImpl,
    async () => 't',
    async () => {}
  );
  await assert.rejects(client2.get('x'), (error: GraphError) => {
    assert.equal(error.retryAfterMs, 120_000);
    assert.equal(toSyncErrorCode(error), 'throttled');
    return true;
  });
});

test('update sends If-Match; 412 and 404 surface; delete treats 404 as done', async () => {
  const { fetchImpl, requests } = fakeFetch([
    { status: 412, body: { error: { code: 'ErrorIrresolvableConflict', message: 'm' } } },
    { status: 404, body: { error: { code: 'ErrorItemNotFound' } } },
    { status: 404, body: { error: { code: 'ErrorItemNotFound' } } },
  ]);
  const client = new GraphClient(fetchImpl, async () => 't');
  await assert.rejects(
    client.update('id/1', 'CK9', { subject: 's', html: '<p>s</p>' }),
    (e: GraphError) => e.status === 412
  );
  assert.equal((requests[0].init.headers as Record<string, string>)['If-Match'], 'CK9');
  assert.match(requests[0].url, /\/me\/notes\/id%2F1$/);
  assert.equal(await client.get('missing'), null);
  await client.remove('missing');
});

test('Graph JSON is shape-checked before use', () => {
  assert.throws(() => readGraphNote({ id: '', changeKey: 'x' }));
  assert.throws(() => readGraphNote({ id: 'x' }));
  assert.throws(() =>
    readGraphNote({ id: 'x', changeKey: 'y', body: { content: 'x'.repeat(4_000_001) } })
  );
  const note = readGraphNote({
    id: 'x',
    changeKey: 'y',
    body: { contentType: 'Text', content: 'hi' },
  });
  assert.equal(note.body.contentType, 'text');
  assert.equal(note.hasAttachments, false);
});

test('403 maps to accountUnsupported for personal accounts and consentRevoked otherwise', () => {
  const denied = new GraphError(403, 'ErrorAccessDenied');
  assert.equal(toSyncErrorCode(denied, true), 'accountUnsupported');
  assert.equal(toSyncErrorCode(denied, false), 'consentRevoked');
  assert.equal(toSyncErrorCode(new TypeError('fetch failed')), 'network');
  assert.equal(toSyncErrorCode(new GraphError(500, 'x')), 'serverError');
});

test('a stalled request times out and counts as a network failure', async () => {
  const hang = (_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    });
  const client = new GraphClient(hang, async () => 't', undefined, 20);
  await assert.rejects(client.get('x'), (error: Error) => toSyncErrorCode(error) === 'network');
});

test('getChangeKey asks only for id and changeKey, and treats 404 as gone', async () => {
  const { fetchImpl, requests } = fakeFetch([
    { status: 200, body: { id: 'AQMk1', changeKey: 'CK7' } },
    { status: 404, body: { error: { code: 'ErrorItemNotFound' } } },
    { status: 200, body: { id: 'AQMk1' } },
  ]);
  const client = new GraphClient(fetchImpl, async () => 't');
  assert.equal(await client.getChangeKey('AQMk1'), 'CK7');
  assert.match(requests[0].url, /\/me\/notes\/AQMk1\?\$select=id,changeKey$/);
  assert.equal(await client.getChangeKey('missing'), null);
  await assert.rejects(
    client.getChangeKey('AQMk1'),
    (e: GraphError) => e.code === 'invalidChangeKey'
  );
});
