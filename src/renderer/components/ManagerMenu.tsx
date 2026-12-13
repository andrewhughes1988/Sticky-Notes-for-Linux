import React, { useLayoutEffect, useRef } from 'react';
import {
  Cloud,
  Download,
  FileText,
  Lock,
  LogOut,
  Moon,
  Power,
  RefreshCw,
  ShieldAlert,
  Sun,
  Trash2,
} from 'lucide-react';
import { EncryptionStatus, SyncStatus } from '../../shared/types';
import { syncStateText } from '../utils/syncText';
import { MicrosoftLogo } from './MicrosoftLogo';

interface ManagerMenuProps {
  isDarkMode: boolean;
  isTrashView: boolean;
  autostart: boolean | null;
  isUpdatingAutostart: boolean;
  autostartError: string | null;
  encryption: EncryptionStatus | null;
  isUpdatingEncryption: boolean;
  backupCount: number;
  sync: SyncStatus | null;
  triggerRef: React.RefObject<HTMLButtonElement>;
  onToggleTheme: () => void;
  onToggleAutostart: (enabled: boolean) => void;
  onRetrySettings: () => void;
  onToggleEncryption: (enabled: boolean) => void;
  onToggleTrashView: () => void;
  onExportJson: () => void;
  onExportMarkdown: () => void;
  onPurgeBackups: () => void;
  onSyncSignIn: () => void;
  onSyncSignOut: () => void;
  onToggleSync: (enabled: boolean) => void;
  onSyncNow: () => void;
  onClose: () => void;
}

const ManagerMenuComponent: React.FC<ManagerMenuProps> = ({
  isDarkMode,
  isTrashView,
  autostart,
  isUpdatingAutostart,
  autostartError,
  encryption,
  isUpdatingEncryption,
  backupCount,
  sync,
  triggerRef,
  onToggleTheme,
  onToggleAutostart,
  onRetrySettings,
  onToggleEncryption,
  onToggleTrashView,
  onExportJson,
  onExportMarkdown,
  onPurgeBackups,
  onSyncSignIn,
  onSyncSignOut,
  onToggleSync,
  onSyncNow,
  onClose,
}) => {
  const popoverRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const trigger = triggerRef.current ?? document.activeElement;
    const popover = popoverRef.current;
    popover?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    popover?.addEventListener('keydown', handleKeyDown);

    return () => {
      popover?.removeEventListener('keydown', handleKeyDown);
      if (
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        (popover?.contains(document.activeElement) || document.activeElement === document.body)
      ) {
        trigger.focus();
      }
    };
  }, [triggerRef, onClose]);

  return (
    <>
      <div className="color-menu-backdrop app-no-drag" aria-hidden="true" onClick={onClose} />

      <div
        ref={popoverRef}
        className="manager-menu-popover app-no-drag"
        role="dialog"
        aria-label="Settings and actions"
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (next && next !== triggerRef.current && !event.currentTarget.contains(next)) {
            onClose();
          }
        }}
      >
        {sync && (
          <>
            <div className="manager-menu-section-label">Microsoft account</div>
            {sync.account ? (
              <>
                <div className="manager-menu-account" title={sync.account.username}>
                  <MicrosoftLogo />
                  <span className="manager-menu-account-text">
                    <span className="manager-menu-account-name">{sync.account.name}</span>
                    {sync.account.username && (
                      <span className="manager-menu-account-user">{sync.account.username}</span>
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  className="manager-menu-item manager-menu-toggle-item"
                  role="switch"
                  aria-checked={sync.enabled}
                  onClick={() => onToggleSync(!sync.enabled)}
                >
                  <span className="manager-menu-item-left">
                    <Cloud size={15} aria-hidden="true" />
                    <span>Sync with Sticky Notes on Windows</span>
                  </span>
                  <span
                    className={`menu-switch-pill ${sync.enabled ? 'on' : ''}`}
                    aria-hidden="true"
                  />
                </button>
                <div
                  className={`manager-menu-sync-state ${sync.state === 'error' ? 'error' : ''}`}
                  role="status"
                >
                  {syncStateText(sync)}
                  {sync.sessionOnly && ' · No keyring: you will sign in again next launch.'}
                </div>
                <button
                  type="button"
                  className="manager-menu-item"
                  disabled={!sync.enabled || sync.state === 'syncing'}
                  onClick={onSyncNow}
                >
                  <span className="manager-menu-item-left">
                    <RefreshCw size={15} aria-hidden="true" />
                    <span>Sync now</span>
                  </span>
                </button>
                {(sync.error === 'authExpired' || sync.error === 'consentRevoked') && (
                  <button
                    type="button"
                    className="manager-menu-item"
                    onClick={() => {
                      onSyncSignIn();
                      onClose();
                    }}
                  >
                    <span className="manager-menu-item-left">
                      <MicrosoftLogo />
                      <span>Sign in again</span>
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className="manager-menu-item"
                  onClick={() => {
                    onSyncSignOut();
                    onClose();
                  }}
                >
                  <span className="manager-menu-item-left">
                    <LogOut size={15} aria-hidden="true" />
                    <span>Sign out</span>
                  </span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="manager-menu-item"
                title="Sync with Sticky Notes on Windows and Outlook. Notes are stored in your Microsoft account."
                onClick={() => {
                  onSyncSignIn();
                  onClose();
                }}
              >
                <span className="manager-menu-item-left">
                  <MicrosoftLogo />
                  <span>Sign in to sync with Windows</span>
                </span>
              </button>
            )}
            {!sync.account && sync.error === 'signInCancelled' && (
              <div className="manager-menu-inline-error" role="alert">
                <span>Sign-in was cancelled.</span>
              </div>
            )}
            <div className="color-menu-divider" />
          </>
        )}

        <div className="manager-menu-section-label">Preferences</div>

        <button
          type="button"
          className="manager-menu-item manager-menu-toggle-item"
          role="switch"
          aria-checked={isDarkMode}
          onClick={onToggleTheme}
        >
          <span className="manager-menu-item-left">
            {isDarkMode ? (
              <Moon size={15} aria-hidden="true" />
            ) : (
              <Sun size={15} aria-hidden="true" />
            )}
            <span>Dark mode</span>
          </span>
          <span className={`menu-switch-pill ${isDarkMode ? 'on' : ''}`} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="manager-menu-item manager-menu-toggle-item"
          role="switch"
          aria-checked={autostart ?? false}
          disabled={autostart === null || isUpdatingAutostart}
          onClick={() => onToggleAutostart(!(autostart ?? false))}
        >
          <span className="manager-menu-item-left">
            <Power size={15} aria-hidden="true" />
            <span>Start at login</span>
          </span>
          <span className={`menu-switch-pill ${autostart ? 'on' : ''}`} aria-hidden="true" />
        </button>

        {autostartError && (
          <div className="manager-menu-inline-error" role="alert">
            <span>{autostartError}</span>
            {autostart === null && (
              <button type="button" className="inline-retry-btn" onClick={onRetrySettings}>
                Retry
              </button>
            )}
          </div>
        )}

        {encryption && (
          <button
            type="button"
            className="manager-menu-item manager-menu-toggle-item"
            role="switch"
            aria-checked={encryption.enabled}
            disabled={(!encryption.available && !encryption.enabled) || isUpdatingEncryption}
            title={
              encryption.available
                ? `Encrypt notes at rest using OS keyring (${encryption.backend})`
                : 'Requires a desktop OS keyring (e.g., KWallet or GNOME Keyring)'
            }
            onClick={() => onToggleEncryption(!encryption.enabled)}
          >
            <span className="manager-menu-item-left">
              <Lock size={15} aria-hidden="true" />
              <span>Encrypt at rest</span>
            </span>
            <span
              className={`menu-switch-pill ${encryption.enabled ? 'on' : ''}`}
              aria-hidden="true"
            />
          </button>
        )}

        <div className="color-menu-divider" />
        <div className="manager-menu-section-label">Data &amp; Recovery</div>

        <button
          type="button"
          className="manager-menu-item"
          onClick={() => {
            onToggleTrashView();
            onClose();
          }}
        >
          <span className="manager-menu-item-left">
            <Trash2 size={15} aria-hidden="true" />
            <span>{isTrashView ? 'Back to notes' : 'Open Trash'}</span>
          </span>
        </button>

        <button
          type="button"
          className="manager-menu-item"
          onClick={() => {
            onExportJson();
            onClose();
          }}
        >
          <span className="manager-menu-item-left">
            <Download size={15} aria-hidden="true" />
            <span>Export as JSON</span>
          </span>
        </button>

        <button
          type="button"
          className="manager-menu-item"
          onClick={() => {
            onExportMarkdown();
            onClose();
          }}
        >
          <span className="manager-menu-item-left">
            <FileText size={15} aria-hidden="true" />
            <span>Export as Markdown</span>
          </span>
        </button>

        {backupCount > 0 && (
          <>
            <div className="color-menu-divider" />
            <button
              type="button"
              className="manager-menu-item"
              onClick={() => {
                onPurgeBackups();
                onClose();
              }}
            >
              <span className="manager-menu-item-left">
                <ShieldAlert size={15} aria-hidden="true" />
                <span>
                  Remove pre-upgrade backup{backupCount === 1 ? '' : 's'} ({backupCount})
                </span>
              </span>
            </button>
          </>
        )}
      </div>
    </>
  );
};

export const ManagerMenu = React.memo(ManagerMenuComponent);
