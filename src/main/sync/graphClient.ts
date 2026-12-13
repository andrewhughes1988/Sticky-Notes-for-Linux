/**
 * Minimal Microsoft Graph client for the Outlook note resource (/me/notes).
 * One request at a time; only https://graph.microsoft.com is ever contacted, including links
 * that Graph returns (@odata.nextLink / @odata.deltaLink).
 */
import type { SyncErrorCode } from '../../shared/types';

export const GRAPH_ORIGIN = 'https://graph.microsoft.com';
const NOTES_PATH = '/v1.0/me/notes';
const DELTA_SELECT =
  'id,subject,body,changeKey,hasAttachments,createdDateTime,lastModifiedDateTime';
const MAX_BODY_CHARS = 4_000_000;
const MAX_INLINE_RETRY_MS = 30_000;
/** A stalled connection must not leave sync "in progress" forever. */
export const REQUEST_TIMEOUT_MS = 60_000;
const PERSONAL_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface GraphNote {
  id: string;
  changeKey: string;
  subject: string;
  body: { contentType: 'html' | 'text'; content: string };
  hasAttachments: boolean;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
}

export type DeltaItem = { removed: true; id: string } | ({ removed: false } & GraphNote);

export interface DeltaPage {
  items: DeltaItem[];
  nextLink?: string;
  deltaLink?: string;
}

export interface NoteWrite {
  subject: string;
  html: string;
}

/** The Graph operations the sync engine needs. The engine is tested against a fake of this. */
export interface GraphNotesApi {
  /** First page of a fresh delta when url is omitted; otherwise the nextLink or deltaLink to follow. */
  delta(url?: string): Promise<DeltaPage>;
  get(id: string): Promise<GraphNote | null>;
  /** The note's current changeKey without its body, or null when it is gone. */
  getChangeKey(id: string): Promise<string | null>;
  create(note: NoteWrite): Promise<GraphNote>;
  /** Throws GraphError with status 412 when changeKey is stale. */
  update(id: string, changeKey: string, note: NoteWrite): Promise<GraphNote>;
  /** Succeeds when the note is already gone. */
  remove(id: string): Promise<void>;
}

export class GraphError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterMs: number | null = null
  ) {
    super(`Microsoft Graph request failed (${status} ${code})`);
    this.name = 'GraphError';
  }
}

/** Maps a failure to the closed set of codes renderers may see. Never includes raw text. */
export function toSyncErrorCode(error: unknown, personalAccount = false): SyncErrorCode {
  if (error instanceof GraphError) {
    if (error.status === 429 || error.status === 503 || error.status === 504) return 'throttled';
    if (error.status === 401) return 'authExpired';
    if (error.status === 403) return personalAccount ? 'accountUnsupported' : 'consentRevoked';
    if (error.status >= 500) return 'serverError';
    return 'unknown';
  }
  if (error instanceof TypeError) return 'network'; // fetch() network failures
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'network';
  }
  if (
    error instanceof Error &&
    /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|net::ERR_/.test(error.message)
  ) {
    return 'network';
  }
  return 'unknown';
}

export function isPersonalTenant(tenantId: string | undefined): boolean {
  return tenantId === PERSONAL_TENANT_ID;
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 3600) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 3_600_000)) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Runtime shape check: Graph JSON never reaches SQLite without it. */
export function readGraphNote(value: unknown): GraphNote {
  if (!isRecord(value)) throw new GraphError(502, 'invalidNote');
  const { id, changeKey, subject, body, hasAttachments, createdDateTime, lastModifiedDateTime } =
    value;
  if (typeof id !== 'string' || !id || id.length > 1024) throw new GraphError(502, 'invalidNoteId');
  if (typeof changeKey !== 'string' || !changeKey || changeKey.length > 1024) {
    throw new GraphError(502, 'invalidChangeKey');
  }
  let parsedBody: GraphNote['body'] = { contentType: 'html', content: '' };
  if (isRecord(body)) {
    const content = typeof body.content === 'string' ? body.content : '';
    if (content.length > MAX_BODY_CHARS) throw new GraphError(502, 'noteTooLarge');
    parsedBody = {
      contentType: String(body.contentType).toLowerCase() === 'text' ? 'text' : 'html',
      content,
    };
  }
  return {
    id,
    changeKey,
    subject: typeof subject === 'string' ? subject.slice(0, 1024) : '',
    body: parsedBody,
    hasAttachments: hasAttachments === true,
    createdDateTime: typeof createdDateTime === 'string' ? createdDateTime : undefined,
    lastModifiedDateTime:
      typeof lastModifiedDateTime === 'string' ? lastModifiedDateTime : undefined,
  };
}

function readDeltaItem(value: unknown): DeltaItem {
  if (isRecord(value) && isRecord(value['@removed'])) {
    if (typeof value.id !== 'string' || !value.id) throw new GraphError(502, 'invalidNoteId');
    return { removed: true, id: value.id };
  }
  return { removed: false, ...readGraphNote(value) };
}

/** Rejects any URL that is not Graph over HTTPS. */
export function assertGraphUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new GraphError(502, 'invalidLink');
  }
  if (parsed.origin !== GRAPH_ORIGIN || parsed.username || parsed.password) {
    throw new GraphError(502, 'untrustedLink');
  }
  return parsed.href;
}

export class GraphClient implements GraphNotesApi {
  constructor(
    private readonly fetchImpl: FetchLike,
    /** Returns a valid access token; forceRefresh after a 401. */
    private readonly getToken: (forceRefresh: boolean) => Promise<string>,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly timeoutMs = REQUEST_TIMEOUT_MS
  ) {}

  private async request(
    method: string,
    url: string,
    options: { body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; json: unknown }> {
    const target = assertGraphUrl(url);
    let refreshed = false;
    let throttleRetried = false;
    for (;;) {
      const token = await this.getToken(refreshed);
      const response = await this.fetchImpl(target, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...options.headers,
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
      const text = await response.text();
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (response.ok) return { status: response.status, json };

      const code =
        isRecord(json) && isRecord(json.error) && typeof json.error.code === 'string'
          ? json.error.code.slice(0, 100)
          : 'httpError';
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        continue;
      }
      if (
        (response.status === 429 || response.status === 503) &&
        !throttleRetried &&
        retryAfterMs !== null &&
        retryAfterMs <= MAX_INLINE_RETRY_MS
      ) {
        throttleRetried = true;
        await this.sleep(retryAfterMs);
        continue;
      }
      throw new GraphError(response.status, code, retryAfterMs);
    }
  }

  async delta(url?: string): Promise<DeltaPage> {
    const target = url ?? `${GRAPH_ORIGIN}${NOTES_PATH}/delta?$select=${DELTA_SELECT}`;
    const { json } = await this.request('GET', target);
    if (!isRecord(json) || !Array.isArray(json.value)) throw new GraphError(502, 'invalidDelta');
    const nextLink =
      typeof json['@odata.nextLink'] === 'string' ? json['@odata.nextLink'] : undefined;
    const deltaLink =
      typeof json['@odata.deltaLink'] === 'string' ? json['@odata.deltaLink'] : undefined;
    return {
      items: json.value.map(readDeltaItem),
      nextLink: nextLink && assertGraphUrl(nextLink),
      deltaLink: deltaLink && assertGraphUrl(deltaLink),
    };
  }

  async get(id: string): Promise<GraphNote | null> {
    try {
      const { json } = await this.request(
        'GET',
        `${GRAPH_ORIGIN}${NOTES_PATH}/${encodeURIComponent(id)}?$select=${DELTA_SELECT}`
      );
      return readGraphNote(json);
    } catch (error) {
      if (error instanceof GraphError && error.status === 404) return null;
      throw error;
    }
  }

  async getChangeKey(id: string): Promise<string | null> {
    try {
      const { json } = await this.request(
        'GET',
        `${GRAPH_ORIGIN}${NOTES_PATH}/${encodeURIComponent(id)}?$select=id,changeKey`
      );
      const changeKey = isRecord(json) ? json.changeKey : undefined;
      if (typeof changeKey !== 'string' || !changeKey || changeKey.length > 1024) {
        throw new GraphError(502, 'invalidChangeKey');
      }
      return changeKey;
    } catch (error) {
      if (error instanceof GraphError && error.status === 404) return null;
      throw error;
    }
  }

  async create(note: NoteWrite): Promise<GraphNote> {
    const { json } = await this.request('POST', `${GRAPH_ORIGIN}${NOTES_PATH}`, {
      body: { subject: note.subject, body: { contentType: 'html', content: note.html } },
    });
    return readGraphNote(json);
  }

  async update(id: string, changeKey: string, note: NoteWrite): Promise<GraphNote> {
    const { json } = await this.request(
      'PATCH',
      `${GRAPH_ORIGIN}${NOTES_PATH}/${encodeURIComponent(id)}`,
      {
        headers: { 'If-Match': changeKey },
        body: { subject: note.subject, body: { contentType: 'html', content: note.html } },
      }
    );
    return readGraphNote(json);
  }

  async remove(id: string): Promise<void> {
    try {
      await this.request('DELETE', `${GRAPH_ORIGIN}${NOTES_PATH}/${encodeURIComponent(id)}`);
    } catch (error) {
      if (error instanceof GraphError && error.status === 404) return;
      throw error;
    }
  }
}
