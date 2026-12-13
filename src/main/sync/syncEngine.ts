/**
 * One sync cycle between the local SQLite notes and Microsoft Graph /me/notes:
 *   1. push tombstones (notes permanently deleted locally),
 *   2. push dirty notes (creates, updates, deletes),
 *   3. pull the delta since the last cycle.
 * Pushing first means the pull sees our own writes with known changeKeys and skips them.
 *
 * Conflicts keep both versions and never merge text: the remote version wins in place and the
 * local version is saved as a new "Conflicted copy" note that uploads on the next cycle.
 * Rules and rationale: docs/specs/microsoft-sticky-notes-sync.md §7.
 */
import os from 'node:os';
import type { Note } from '../../shared/types';
import type { RemoteNoteContent } from '../database';
import { type DeltaItem, GraphError, type GraphNote, type GraphNotesApi } from './graphClient';
import {
  MAX_SYNC_BODY_CHARS,
  fromSemantic,
  htmlToPlain,
  normalizedHash,
  subjectFromPlain,
  toSemantic,
} from './mapping';

/** The database operations a cycle needs. DatabaseService implements this. */
export interface SyncStore {
  transaction<T>(fn: () => T): T;
  getDirtyNotes(): Note[];
  getNoteForSync(id: string): Note | null;
  getNoteByRemoteId(remoteId: string): Note | null;
  listLinkedNotes(): { id: string; remote_id: string }[];
  createNote(initial: Partial<Note>): Note;
  restoreNote(id: string): boolean;
  insertRemoteNote(input: RemoteNoteContent): Note;
  applyRemoteContent(id: string, expectedLocalRev: number, input: RemoteNoteContent): boolean;
  updateRemoteMeta(
    id: string,
    meta: { change_key: string; remote_has_attachments: boolean; remote_hash?: string }
  ): void;
  markPushed(
    id: string,
    pushed: {
      remote_id: string;
      change_key: string;
      remote_hash: string;
      remote_has_attachments: boolean;
      rev: number;
    }
  ): void;
  unlinkRemote(id: string, syncedRev?: number): void;
  markSynced(id: string, rev: number): void;
  applyRemoteDelete(id: string, expectedLocalRev: number): boolean;
  getTombstones(): { remote_id: string; change_key: string | null }[];
  removeTombstone(remoteId: string): void;
  getSyncValue(key: string): string | null;
  /** Whether any sync_state key starts with prefix. */
  hasSyncKeyWithPrefix(prefix: string): boolean;
  setSyncValue(key: string, value: string | null): void;
}

export interface SyncCycleOptions {
  /** Apply a pull that would remove more than half of the synced notes (user confirmed). */
  allowMassDelete?: boolean;
}

export interface SyncCycleResult {
  /** Local notes whose content changed because of this cycle. */
  changedNoteIds: Set<string>;
  /** Local notes moved to Trash because they were deleted remotely. */
  trashedNoteIds: Set<string>;
  conflicts: number;
  /** The pull was not applied: it would remove too many notes. Nothing was trashed. */
  massDeletePaused: boolean;
  /** Pending removals counted by the mass-delete guard. */
  pendingRemovals: number;
  /** The cycle created new local work (conflict copies, re-creates); run again soon. */
  followUp: boolean;
}

export const DELTA_LINK_KEY = 'delta_link';
const PENDING_CREATE_PREFIX = 'pending_create:';
const MASS_DELETE_MIN = 10;
const MAX_DELTA_PAGES = 500;

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function toTimestamp(value: string | undefined): number | undefined {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function remoteToContent(remote: GraphNote): RemoteNoteContent {
  const html = toSemantic(remote.body.content, remote.body.contentType);
  return {
    remote_id: remote.id,
    change_key: remote.changeKey,
    content_html: html,
    content_plain: htmlToPlain(html),
    remote_hash: normalizedHash(remote.body.content, remote.body.contentType),
    remote_has_attachments: remote.hasAttachments,
    created_at: toTimestamp(remote.createdDateTime),
    updated_at: toTimestamp(remote.lastModifiedDateTime),
  };
}

export class SyncEngine {
  constructor(
    private readonly store: SyncStore,
    private readonly api: GraphNotesApi,
    private readonly deviceName: string = os.hostname() || 'Linux',
    private readonly now: () => Date = () => new Date()
  ) {}

  async run(options: SyncCycleOptions = {}): Promise<SyncCycleResult> {
    const result: SyncCycleResult = {
      changedNoteIds: new Set(),
      trashedNoteIds: new Set(),
      conflicts: 0,
      massDeletePaused: false,
      pendingRemovals: 0,
      followUp: false,
    };
    await this.pushTombstones();
    await this.pushDirtyNotes(result);
    await this.pull(result, options);
    this.clearUnmatchedCreateMarkers(result);
    return result;
  }

  // --- push -----------------------------------------------------------------------------------

  private async pushTombstones(): Promise<void> {
    for (const tombstone of this.store.getTombstones()) {
      const changeKey = await this.api.getChangeKey(tombstone.remote_id);
      // DELETE ignores If-Match, so compare changeKeys first. A remote edit since our last sync
      // wins: drop the tombstone and let the pull bring the note back as a new local note.
      if (changeKey && (!tombstone.change_key || changeKey === tombstone.change_key)) {
        await this.api.remove(tombstone.remote_id);
      }
      this.store.removeTombstone(tombstone.remote_id);
    }
  }

  private async pushDirtyNotes(result: SyncCycleResult): Promise<void> {
    for (const note of this.store.getDirtyNotes()) {
      if (note.deleted_at !== null) {
        await this.pushDelete(note);
      } else if (note.remote_id === null) {
        await this.pushCreate(note, result);
      } else {
        await this.pushUpdate(note, result);
      }
    }
  }

  private async pushDelete(note: Note): Promise<void> {
    if (!note.remote_id) {
      this.store.markSynced(note.id, note.local_rev);
      return;
    }
    const changeKey = await this.api.getChangeKey(note.remote_id);
    if (changeKey && changeKey === note.change_key) {
      await this.api.remove(note.remote_id);
    }
    // Gone already, deleted now, or edited remotely since our last sync. In the last case the
    // local note stays in Trash and the pull brings the remote edit back as a new note.
    this.store.unlinkRemote(note.id, note.local_rev);
  }

  private writeFor(note: Note) {
    return { subject: subjectFromPlain(note.content_plain), html: fromSemantic(note.content_html) };
  }

  private recordPushed(note: Note, remote: GraphNote): void {
    this.store.markPushed(note.id, {
      remote_id: remote.id,
      change_key: remote.changeKey,
      remote_hash: normalizedHash(remote.body.content, remote.body.contentType),
      remote_has_attachments: remote.hasAttachments,
      rev: note.local_rev,
    });
  }

  private async pushCreate(note: Note, result: SyncCycleResult): Promise<void> {
    // Windows creates notes as you type; we wait for text so empty notes are not uploaded.
    if (!note.content_plain.trim() || note.content_html.length > MAX_SYNC_BODY_CHARS) return;
    const marker = `${PENDING_CREATE_PREFIX}${note.id}`;
    if (this.store.getSyncValue(marker) !== null) {
      // An earlier create may have reached Graph before a crash. Let this cycle's pull link it;
      // if it does not, the marker is cleared and the next cycle creates the note.
      result.followUp = true;
      return;
    }
    // A crash between POST and commit would duplicate the note; the marker lets the next pull
    // link the remote copy instead of inserting it again.
    this.store.setSyncValue(marker, String(note.local_rev));
    const created = await this.api.create(this.writeFor(note));
    this.store.transaction(() => {
      this.recordPushed(note, created);
      this.store.setSyncValue(marker, null);
    });
  }

  private async pushUpdate(note: Note, result: SyncCycleResult): Promise<void> {
    if (note.content_html.length > MAX_SYNC_BODY_CHARS || !note.remote_id) return;
    try {
      const updated = await this.api.update(
        note.remote_id,
        note.change_key ?? '*',
        this.writeFor(note)
      );
      this.recordPushed(note, updated);
    } catch (error) {
      if (!(error instanceof GraphError) || (error.status !== 412 && error.status !== 404))
        throw error;
      const current = await this.api.get(note.remote_id);
      if (!current) {
        // Deleted remotely while edited here: keep the local text and upload it as a new note.
        this.store.unlinkRemote(note.id);
        result.followUp = true;
        return;
      }
      this.resolveConflict(note, current, result);
    }
  }

  // --- conflicts ------------------------------------------------------------------------------

  private conflictHeader(): string {
    const stamp = this.now().toISOString().slice(0, 16).replace('T', ' ');
    return `Conflicted copy · ${this.deviceName} · ${stamp}`;
  }

  /** Remote wins in place; the local version becomes a new note that uploads next cycle. */
  private resolveConflict(local: Note, remote: GraphNote, result: SyncCycleResult): void {
    const content = remoteToContent(remote);
    this.store.transaction(() => {
      const header = this.conflictHeader();
      const copy = this.store.createNote({
        color: local.color,
        is_open: 0,
        content_html: `<p>${escapeText(header)}</p>${local.content_html}`,
        content_plain: `${header}\n${local.content_plain}`,
        title: header.slice(0, 80),
      });
      let target = local;
      if (local.deleted_at !== null) {
        this.store.restoreNote(local.id);
        target = this.store.getNoteForSync(local.id) ?? local;
      }
      this.store.applyRemoteContent(target.id, target.local_rev, content);
      result.changedNoteIds.add(local.id);
      result.changedNoteIds.add(copy.id);
    });
    result.conflicts++;
    result.followUp = true;
  }

  // --- pull -----------------------------------------------------------------------------------

  private async pull(result: SyncCycleResult, options: SyncCycleOptions): Promise<void> {
    let link = this.store.getSyncValue(DELTA_LINK_KEY) ?? undefined;
    let fresh = link === undefined;
    let first: Awaited<ReturnType<GraphNotesApi['delta']>>;
    try {
      first = await this.api.delta(link);
    } catch (error) {
      // An invalid or expired delta token is 400 or 410: start change tracking over.
      if (link && error instanceof GraphError && (error.status === 400 || error.status === 410)) {
        this.store.setSyncValue(DELTA_LINK_KEY, null);
        link = undefined;
        fresh = true;
        first = await this.api.delta();
      } else {
        throw error;
      }
    }

    const seen = new Set<string>();
    const removed = new Set<string>();
    let page = first;
    let deltaLink: string | undefined;
    for (let pages = 0; ; pages++) {
      this.store.transaction(() => {
        for (const item of page.items) this.applyItem(item, seen, removed, result);
      });
      if (page.deltaLink) {
        deltaLink = page.deltaLink;
        break;
      }
      if (!page.nextLink || pages >= MAX_DELTA_PAGES) break;
      page = await this.api.delta(page.nextLink);
    }

    // A full listing is authoritative: linked notes it did not return are gone remotely.
    if (fresh && deltaLink) {
      for (const linked of this.store.listLinkedNotes()) {
        if (!seen.has(linked.remote_id)) removed.add(linked.remote_id);
      }
    }

    const removals = [...removed]
      .map((remoteId) => this.store.getNoteByRemoteId(remoteId))
      .filter((note): note is Note => note !== null);
    const activeRemovals = removals.filter((note) => note.deleted_at === null);
    const linkedCount = this.store.listLinkedNotes().length;
    result.pendingRemovals = activeRemovals.length;
    if (
      !options.allowMassDelete &&
      activeRemovals.length > MASS_DELETE_MIN &&
      activeRemovals.length > linkedCount / 2
    ) {
      // Leave the delta link unsaved so the same removals are offered again after confirmation.
      result.massDeletePaused = true;
      return;
    }

    this.store.transaction(() => {
      for (const note of removals) {
        if (note.local_rev !== note.synced_rev && note.deleted_at === null) {
          // Deleted remotely but edited here: keep the edit and upload it as a new note.
          this.store.unlinkRemote(note.id);
          result.conflicts++;
          result.followUp = true;
        } else if (this.store.applyRemoteDelete(note.id, note.local_rev)) {
          result.trashedNoteIds.add(note.id);
        }
      }
      if (deltaLink) this.store.setSyncValue(DELTA_LINK_KEY, deltaLink);
    });
  }

  private applyItem(
    item: DeltaItem,
    seen: Set<string>,
    removed: Set<string>,
    result: SyncCycleResult
  ): void {
    if (item.removed) {
      removed.add(item.id);
      return;
    }
    seen.add(item.id);
    removed.delete(item.id);
    if (item.body.content.length > MAX_SYNC_BODY_CHARS) return;

    const local = this.store.getNoteByRemoteId(item.id);
    if (!local) {
      const content = remoteToContent(item);
      const pending = this.findPendingCreate(content.content_plain);
      if (pending) {
        this.store.markPushed(pending.id, {
          remote_id: item.id,
          change_key: item.changeKey,
          remote_hash: content.remote_hash,
          remote_has_attachments: item.hasAttachments,
          rev: Number(this.store.getSyncValue(`${PENDING_CREATE_PREFIX}${pending.id}`)) || 0,
        });
        this.store.setSyncValue(`${PENDING_CREATE_PREFIX}${pending.id}`, null);
        return;
      }
      const inserted = this.store.insertRemoteNote(content);
      result.changedNoteIds.add(inserted.id);
      return;
    }

    if (local.change_key === item.changeKey) return; // our own write, or nothing new
    const hash = normalizedHash(item.body.content, item.body.contentType);
    if (local.remote_hash === hash) {
      // New version, same text: an image was added or removed, or Windows re-saved the note.
      this.store.updateRemoteMeta(local.id, {
        change_key: item.changeKey,
        remote_has_attachments: item.hasAttachments,
      });
      if (Boolean(local.remote_has_attachments) !== item.hasAttachments) {
        result.changedNoteIds.add(local.id);
      }
      return;
    }

    if (local.local_rev === local.synced_rev) {
      this.store.applyRemoteContent(local.id, local.local_rev, remoteToContent(item));
      result.changedNoteIds.add(local.id);
    } else {
      this.resolveConflict(local, item, result);
    }
  }

  private clearUnmatchedCreateMarkers(result: SyncCycleResult): void {
    if (!this.store.hasSyncKeyWithPrefix(PENDING_CREATE_PREFIX)) return;
    for (const note of this.store.getDirtyNotes()) {
      const marker = `${PENDING_CREATE_PREFIX}${note.id}`;
      if (note.remote_id === null && this.store.getSyncValue(marker) !== null) {
        this.store.setSyncValue(marker, null);
        result.followUp = true;
      }
    }
  }

  /** A local note whose create may have reached Graph before a crash, matched by its text. */
  private findPendingCreate(remotePlain: string): Note | null {
    // Markers exist only while a create is in flight or was interrupted, so normally there are none.
    if (!this.store.hasSyncKeyWithPrefix(PENDING_CREATE_PREFIX)) return null;
    const candidates = this.store
      .getDirtyNotes()
      .filter(
        (note) =>
          note.remote_id === null &&
          this.store.getSyncValue(`${PENDING_CREATE_PREFIX}${note.id}`) !== null
      );
    const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
    return (
      candidates.find((note) => normalize(note.content_plain) === normalize(remotePlain)) ?? null
    );
  }
}
