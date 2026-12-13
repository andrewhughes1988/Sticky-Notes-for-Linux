import {
  type DeltaItem,
  type DeltaPage,
  GraphError,
  type GraphNote,
  type GraphNotesApi,
  type NoteWrite,
} from '../../src/main/sync/graphClient';

interface StoredNote {
  id: string;
  changeKey: string;
  subject: string;
  html: string;
  hasAttachments: boolean;
  created: number;
}

/** Wraps a body the way Graph returns it (observed 2026-12-12). */
export function graphWrap(html: string): string {
  return `<html><head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>${html}</body></html>`;
}

/**
 * In-memory model of /me/notes: changeKeys, delta tokens, @removed, 412 on stale If-Match,
 * DELETE ignoring If-Match, and injectable failures.
 */
export class FakeGraph implements GraphNotesApi {
  readonly notes = new Map<string, StoredNote>();
  /** Change log: the latest seq per note decides what delta returns. */
  private changes: { seq: number; id: string; removed: boolean }[] = [];
  private seq = 0;
  private nextId = 1;
  private version = 1;
  pageSize = 50;
  /** Delta tokens at or below this are rejected with 410 (expired). */
  expiredBelow = 0;
  calls: string[] = [];
  /** Throw after performing the next create (simulates a crash before the local commit). */
  failAfterNextCreate = false;

  private newKey(): string {
    return `CK${this.version++}`;
  }

  private record(id: string, removed: boolean): void {
    this.changes.push({ seq: ++this.seq, id, removed });
  }

  private toGraph(note: StoredNote): GraphNote {
    return {
      id: note.id,
      changeKey: note.changeKey,
      subject: note.subject,
      body: { contentType: 'html', content: graphWrap(note.html) },
      hasAttachments: note.hasAttachments,
      createdDateTime: new Date(note.created).toISOString(),
      lastModifiedDateTime: new Date(note.created).toISOString(),
    };
  }

  // --- "another device" (Windows) ------------------------------------------------------------

  remoteCreate(html: string, subject = ''): string {
    const id = `R${this.nextId++}`;
    this.notes.set(id, {
      id,
      changeKey: this.newKey(),
      subject,
      html,
      hasAttachments: false,
      created: Date.now(),
    });
    this.record(id, false);
    return id;
  }

  remoteEdit(
    id: string,
    patch: Partial<Pick<StoredNote, 'html' | 'hasAttachments' | 'subject'>>
  ): void {
    const note = this.notes.get(id);
    if (!note) throw new Error(`no remote note ${id}`);
    Object.assign(note, patch, { changeKey: this.newKey() });
    this.record(id, false);
  }

  remoteDelete(id: string): void {
    this.notes.delete(id);
    this.record(id, true);
  }

  // --- GraphNotesApi -------------------------------------------------------------------------

  async delta(url?: string): Promise<DeltaPage> {
    this.calls.push(url ? 'delta(link)' : 'delta()');
    let since = 0;
    let skip = 0;
    if (url) {
      const parsed = new URL(url);
      since = Number(
        parsed.searchParams.get('$deltatoken') ?? parsed.searchParams.get('since') ?? 0
      );
      skip = Number(parsed.searchParams.get('skip') ?? 0);
      if (parsed.searchParams.has('$deltatoken') && since <= this.expiredBelow) {
        throw new GraphError(410, 'syncStateNotFound');
      }
    }
    const latest = new Map<string, { seq: number; removed: boolean }>();
    for (const change of this.changes) {
      if (change.seq > since) latest.set(change.id, { seq: change.seq, removed: change.removed });
    }
    const all: DeltaItem[] = [];
    for (const [id, change] of latest) {
      const note = this.notes.get(id);
      if (change.removed || !note) {
        if (since > 0) all.push({ removed: true, id });
      } else {
        all.push({ removed: false, ...this.toGraph(note) });
      }
    }
    const page = all.slice(skip, skip + this.pageSize);
    const base = 'https://graph.microsoft.com/v1.0/me/notes/delta';
    if (skip + this.pageSize < all.length) {
      return { items: page, nextLink: `${base}?since=${since}&skip=${skip + this.pageSize}` };
    }
    return { items: page, deltaLink: `${base}?$deltatoken=${this.seq}` };
  }

  async get(id: string): Promise<GraphNote | null> {
    this.calls.push(`get ${id}`);
    const note = this.notes.get(id);
    return note ? this.toGraph(note) : null;
  }

  async getChangeKey(id: string): Promise<string | null> {
    this.calls.push(`getChangeKey ${id}`);
    return this.notes.get(id)?.changeKey ?? null;
  }

  async create(write: NoteWrite): Promise<GraphNote> {
    this.calls.push('create');
    const id = `R${this.nextId++}`;
    const note = {
      id,
      changeKey: this.newKey(),
      subject: write.subject,
      html: write.html,
      hasAttachments: false,
      created: Date.now(),
    };
    this.notes.set(id, note);
    this.record(id, false);
    if (this.failAfterNextCreate) {
      this.failAfterNextCreate = false;
      throw new Error('simulated crash after create');
    }
    return this.toGraph(note);
  }

  async update(id: string, changeKey: string, write: NoteWrite): Promise<GraphNote> {
    this.calls.push(`update ${id}`);
    const note = this.notes.get(id);
    if (!note) throw new GraphError(404, 'ErrorItemNotFound');
    if (note.changeKey !== changeKey) throw new GraphError(412, 'ErrorIrresolvableConflict');
    Object.assign(note, { subject: write.subject, html: write.html, changeKey: this.newKey() });
    this.record(id, false);
    return this.toGraph(note);
  }

  async remove(id: string): Promise<void> {
    this.calls.push(`remove ${id}`);
    if (this.notes.delete(id)) this.record(id, true);
  }

  writes(): string[] {
    return this.calls.filter((call) => /^(create|update|remove)/.test(call));
  }
}
