import type { SyncErrorCode, SyncStatus } from '../../shared/types';

const ERROR_TEXT: Record<SyncErrorCode, string> = {
  network: 'Offline. Sync will retry automatically.',
  throttled: 'Microsoft asked Sticky Notes to slow down. Retrying shortly.',
  authExpired: 'Sign in again to keep syncing.',
  consentRevoked: 'Access to your Microsoft notes was revoked. Sign in again to keep syncing.',
  accountUnsupported:
    "Microsoft doesn't currently allow Sticky Notes sync for this account. Your notes are safe on this computer.",
  serverError: "Microsoft's servers had a problem. Retrying shortly.",
  massDeletePaused: 'Sync paused: Microsoft reports that many of your notes were deleted.',
  keyringUnavailable: 'No desktop keyring is available to keep you signed in.',
  signInCancelled: 'Sign-in was cancelled.',
  unknown: 'Sync ran into a problem. Retrying shortly.',
};

export function syncErrorText(code: SyncErrorCode): string {
  return ERROR_TEXT[code] ?? ERROR_TEXT.unknown;
}

/** Errors the user must act on, shown as a banner in the Notes Manager. */
export function needsAttention(status: SyncStatus | null): boolean {
  return (
    status !== null &&
    (status.error === 'authExpired' ||
      status.error === 'consentRevoked' ||
      status.error === 'accountUnsupported' ||
      status.error === 'massDeletePaused')
  );
}

export function lastSyncedText(lastSyncedAt: number | null, now = Date.now()): string {
  if (!lastSyncedAt) return 'Not synced yet';
  const minutes = Math.floor((now - lastSyncedAt) / 60_000);
  if (minutes < 1) return 'Last synced just now';
  if (minutes < 60) return `Last synced ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last synced ${hours} h ago`;
  return `Last synced ${new Date(lastSyncedAt).toLocaleDateString()}`;
}

export function syncStateText(status: SyncStatus): string {
  switch (status.state) {
    case 'syncing':
      return 'Syncing…';
    case 'disabled':
      return 'Sync is off';
    case 'offline':
      return syncErrorText('network');
    case 'error':
      return syncErrorText(status.error ?? 'unknown');
    default:
      return lastSyncedText(status.lastSyncedAt);
  }
}

/**
 * What clicking the header sync icon does: run a sync, or open the menu when only the user can fix
 * things (sign in again, sync turned off, deletes waiting for confirmation). Nothing while syncing.
 */
export function syncGlyphAction(status: SyncStatus): 'syncNow' | 'openMenu' | 'none' {
  if (status.state === 'syncing') return 'none';
  if (status.state === 'disabled' || needsAttention(status)) return 'openMenu';
  return 'syncNow';
}

export function syncGlyphTitle(status: SyncStatus): string {
  const action = syncGlyphAction(status);
  const hint =
    action === 'syncNow'
      ? ' · Click to sync now'
      : action === 'openMenu'
        ? ' · Click for options'
        : '';
  return `${syncStateText(status)}${hint}`;
}
