/**
 * Owns sync state for the app: sign-in/out, when cycles run, and the status shown in the
 * Notes Manager. Cycles never overlap and never delay quitting; unsynced changes stay in SQLite.
 */
import type { SyncErrorCode, SyncSignInMode, SyncState, SyncStatus } from '../../shared/types';
import {
  AuthRequiredError,
  type AuthProvider,
  type SignedInAccount,
  SignInCancelledError,
} from './auth';
import { GraphError, isPersonalTenant, toSyncErrorCode, type GraphNotesApi } from './graphClient';
import { DELTA_LINK_KEY, SyncEngine, type SyncCycleOptions, type SyncStore } from './syncEngine';

export interface SyncServiceStore extends SyncStore {
  applySignInMode(mode: SyncSignInMode): void;
  unlinkAllRemote(): void;
  clearSyncBookkeeping(): void;
  trashSyncedNotesLocally(): string[];
}

export interface SyncNotifier {
  /** Content changed for these local notes (reload open editors, refresh lists). */
  notesChanged(changed: Set<string>, trashed: Set<string>): void;
  statusChanged(status: SyncStatus): void;
}

export interface SyncTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const ENABLED_KEY = 'enabled';
const ACCOUNT_KEY = 'account_id';
const LAST_SYNC_KEY = 'last_synced_at';
export const STARTUP_DELAY_MS = 3_000;
export const INTERVAL_MS = 5 * 60_000;
export const LOCAL_CHANGE_DELAY_MS = 10_000;
const FOLLOW_UP_DELAY_MS = 2_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export class SyncService {
  private account: SignedInAccount | null = null;
  private state: SyncState = 'signedOut';
  private error: SyncErrorCode | null = null;
  private conflictCount = 0;
  private running: Promise<void> | null = null;
  private rerun: SyncCycleOptions | null = null;
  private timer: unknown = null;
  private timerDue = Infinity;
  private failures = 0;
  private disposed = false;
  private readonly engine: SyncEngine;

  constructor(
    private readonly store: SyncServiceStore,
    api: GraphNotesApi,
    private readonly auth: AuthProvider,
    private readonly notifier: SyncNotifier,
    private readonly log: (message: string, error?: unknown) => void,
    private readonly timers: SyncTimers = {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    },
    engine?: SyncEngine
  ) {
    this.engine = engine ?? new SyncEngine(store, api);
  }

  private get enabled(): boolean {
    return this.store.getSyncValue(ENABLED_KEY) !== 'false';
  }

  getStatus(): SyncStatus {
    const lastSynced = Number(this.store.getSyncValue(LAST_SYNC_KEY));
    return {
      state: this.state,
      enabled: this.enabled,
      account: this.account ? { name: this.account.name, username: this.account.username } : null,
      lastSyncedAt: Number.isFinite(lastSynced) && lastSynced > 0 ? lastSynced : null,
      error: this.error,
      conflictCount: this.conflictCount,
      sessionOnly: this.auth.sessionOnly,
    };
  }

  private setState(state: SyncState, error: SyncErrorCode | null = null): void {
    this.state = state;
    this.error = error;
    this.notifier.statusChanged(this.getStatus());
  }

  private idleState(): SyncState {
    if (!this.account) return 'signedOut';
    return this.enabled ? 'idle' : 'disabled';
  }

  async init(): Promise<void> {
    try {
      this.account = await this.auth.currentAccount();
    } catch (error) {
      this.log('Could not read the Microsoft sign-in cache', error);
      this.account = null;
    }
    this.setState(this.idleState());
    if (this.account && this.enabled) this.schedule(STARTUP_DELAY_MS);
  }

  /** Signs in, applies the first-sign-in choice and starts syncing. */
  async signIn(mode: SyncSignInMode): Promise<SyncStatus> {
    let account: SignedInAccount;
    try {
      account = await this.auth.signIn();
    } catch (error) {
      if (error instanceof SignInCancelledError) {
        this.setState(this.idleState(), 'signInCancelled');
      } else {
        this.log('Microsoft sign-in failed', error);
        this.setState(this.idleState(), toSyncErrorCode(error));
      }
      return this.getStatus();
    }
    const previous = this.store.getSyncValue(ACCOUNT_KEY);
    this.store.transaction(() => {
      if (previous !== account.homeAccountId) {
        // Another account's links must not mix with this one.
        this.store.unlinkAllRemote();
        this.store.clearSyncBookkeeping();
      }
      this.store.applySignInMode(mode);
      this.store.setSyncValue(ACCOUNT_KEY, account.homeAccountId);
      this.store.setSyncValue(ENABLED_KEY, 'true');
    });
    this.account = account;
    this.failures = 0;
    this.setState('idle');
    await this.syncNow();
    return this.getStatus();
  }

  /**
   * keepLocal: synced notes stay as local notes (links are kept so signing in again with the same
   * account resumes cleanly). Otherwise they move to Trash locally. Nothing is deleted remotely.
   */
  async signOut(keepLocal: boolean): Promise<{ status: SyncStatus; trashed: string[] }> {
    this.cancelTimer();
    await this.running?.catch(() => {});
    let trashed: string[] = [];
    this.store.transaction(() => {
      if (keepLocal) {
        this.store.setSyncValue(DELTA_LINK_KEY, null);
      } else {
        trashed = this.store.trashSyncedNotesLocally();
        this.store.clearSyncBookkeeping();
      }
    });
    try {
      await this.auth.signOut();
    } catch (error) {
      this.log('Could not clear the Microsoft sign-in cache', error);
    }
    this.account = null;
    this.conflictCount = 0;
    this.setState('signedOut');
    if (trashed.length) this.notifier.notesChanged(new Set(), new Set(trashed));
    return { status: this.getStatus(), trashed };
  }

  setEnabled(enabled: boolean): SyncStatus {
    this.store.setSyncValue(ENABLED_KEY, enabled ? 'true' : 'false');
    if (enabled) {
      this.setState(this.idleState());
      this.schedule(0);
    } else {
      this.cancelTimer();
      this.setState(this.idleState());
    }
    return this.getStatus();
  }

  dismissNotice(): SyncStatus {
    this.conflictCount = 0;
    if (this.error === 'massDeletePaused') this.error = null;
    this.notifier.statusChanged(this.getStatus());
    return this.getStatus();
  }

  /** Runs a cycle now (or right after the current one) and resolves when it is done. */
  async syncNow(options: SyncCycleOptions = {}): Promise<SyncStatus> {
    this.cancelTimer();
    await this.runCycle(options);
    return this.getStatus();
  }

  confirmMassDelete(): Promise<SyncStatus> {
    return this.syncNow({ allowMassDelete: true });
  }

  /** Debounced trigger after local edits, deletes and restores. */
  notifyLocalChange(): void {
    if (this.account && this.enabled) this.schedule(LOCAL_CHANGE_DELAY_MS);
  }

  /** Power resume or network back: sync soon. */
  notifyWake(): void {
    if (this.account && this.enabled) this.schedule(STARTUP_DELAY_MS);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
  }

  private cancelTimer(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.timerDue = Infinity;
  }

  /** Schedules a cycle in ms, unless one is already due sooner. */
  private schedule(ms: number): void {
    if (this.disposed) return;
    const due = Date.now() + ms;
    if (this.timer !== null && this.timerDue <= due) return;
    this.cancelTimer();
    this.timerDue = due;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      this.timerDue = Infinity;
      void this.runCycle();
    }, ms);
  }

  private runCycle(options: SyncCycleOptions = {}): Promise<void> {
    if (this.running) {
      this.rerun = { ...this.rerun, ...options };
      return this.running;
    }
    this.running = this.cycle(options).finally(() => {
      this.running = null;
      const again = this.rerun;
      this.rerun = null;
      if (again && !this.disposed) void this.runCycle(again);
    });
    return this.running;
  }

  private async cycle(options: SyncCycleOptions): Promise<void> {
    if (this.disposed || !this.account || !this.enabled) return;
    this.setState('syncing');
    try {
      const result = await this.engine.run(options);
      this.failures = 0;
      this.conflictCount += result.conflicts;
      if (result.changedNoteIds.size || result.trashedNoteIds.size) {
        this.notifier.notesChanged(result.changedNoteIds, result.trashedNoteIds);
      }
      if (result.massDeletePaused) {
        this.setState('error', 'massDeletePaused');
        this.schedule(INTERVAL_MS);
        return;
      }
      this.store.setSyncValue(LAST_SYNC_KEY, String(Date.now()));
      this.setState('idle');
      this.schedule(result.followUp ? FOLLOW_UP_DELAY_MS : INTERVAL_MS);
    } catch (error) {
      this.handleFailure(error);
    }
  }

  private handleFailure(error: unknown): void {
    if (error instanceof AuthRequiredError) {
      this.log('Microsoft sign-in expired; sync paused until the user signs in again', error);
      this.setState('error', 'authExpired');
      return; // Wait for the user to sign in again.
    }
    const code = toSyncErrorCode(error, isPersonalTenant(this.account?.tenantId));
    if (code === 'accountUnsupported' || code === 'consentRevoked') {
      this.log('Microsoft denied access to notes', error);
      this.setState('error', code);
      return; // Needs the user to act.
    }
    this.failures++;
    const backoff = Math.min(MAX_BACKOFF_MS, 2_000 * 2 ** Math.min(this.failures, 8));
    const retryAfter = error instanceof GraphError ? error.retryAfterMs : null;
    // Log the first failure of a streak (and every unexpected one), not every retry while offline.
    if (this.failures === 1 || code === 'unknown' || code === 'serverError') {
      this.log(`Sync cycle failed (${code}); retrying`, error);
    }
    if (code === 'network') {
      this.setState('offline', 'network');
    } else {
      this.setState('error', code);
    }
    this.schedule(
      Math.max(retryAfter ?? 0, code === 'network' ? Math.max(backoff, 30_000) : backoff)
    );
  }
}
