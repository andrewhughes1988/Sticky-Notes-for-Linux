import { contextBridge, ipcRenderer } from 'electron';
import { AppConfig, SettingChangeListener, StickyNotesAPI, SyncStatus } from '../shared/types';

// Parse CLI flags passed to this specific renderer window
const args = process.argv;
const noteIdArg = args.find((arg) => arg.startsWith('--note-id='));
const windowTypeArg = args.find((arg) => arg.startsWith('--window-type='));

const currentNoteId = noteIdArg ? noteIdArg.slice('--note-id='.length) : null;
const windowType = windowTypeArg ? windowTypeArg.slice('--window-type='.length) : 'note';

const api: StickyNotesAPI = {
  isNoteWindow: windowType === 'note',
  noteId: currentNoteId,

  createNote: (initial) => ipcRenderer.invoke('notes:create', initial),
  getNote: (id: string) => ipcRenderer.invoke('notes:getById', id),
  getNotePreviews: (query) => ipcRenderer.invoke('notes:getPreviews', query),
  updateNote: (id, updates) => ipcRenderer.invoke('notes:update', id, updates),
  closeNoteWindow: (id: string) => ipcRenderer.invoke('notes:closeWindow', id),
  openNoteWindow: (id: string) => ipcRenderer.invoke('notes:openWindow', id),
  deleteNote: (id: string) => ipcRenderer.invoke('notes:delete', id),
  togglePin: (id: string) => ipcRenderer.invoke('notes:togglePin', id),

  getDeletedNotes: () => ipcRenderer.invoke('notes:getDeleted'),
  restoreNote: (id: string) => ipcRenderer.invoke('notes:restore', id),
  permanentlyDeleteNote: (id: string) => ipcRenderer.invoke('notes:deletePermanent', id),
  emptyTrash: () => ipcRenderer.invoke('notes:emptyTrash'),
  exportNotes: (format) => ipcRenderer.invoke('notes:export', format),
  getMigrationBackupCount: () => ipcRenderer.invoke('backups:count'),
  purgeMigrationBackups: () => ipcRenderer.invoke('backups:purge'),

  getEncryptionStatus: () => ipcRenderer.invoke('security:getEncryptionStatus'),
  setEncryptionEnabled: (enabled: boolean) => ipcRenderer.invoke('security:setEncryption', enabled),

  showManagerWindow: () => ipcRenderer.invoke('manager:show'),
  showManagerSettings: () => ipcRenderer.invoke('manager:showSettings'),
  takeSettingsRequest: () => ipcRenderer.invoke('manager:takeSettingsRequest'),
  onSettingsRequested: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('manager:settingsRequested', handler);
    return () => {
      ipcRenderer.removeListener('manager:settingsRequested', handler);
    };
  },
  closeManagerWindow: () => ipcRenderer.invoke('manager:close'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  logRendererError: (errorName) => ipcRenderer.invoke('app:logRendererError', errorName),
  openExternalLink: (url: string) => ipcRenderer.invoke('shell:openExternal', url),

  onNotesChanged: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('notes:changed', handler);
    return () => {
      ipcRenderer.removeListener('notes:changed', handler);
    };
  },

  onSettingsChanged: (callback: SettingChangeListener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      key: keyof AppConfig,
      value: AppConfig[keyof AppConfig]
    ) => callback(key, value);
    ipcRenderer.on('settings:changed', handler);
    return () => {
      ipcRenderer.removeListener('settings:changed', handler);
    };
  },

  onFlushRequested: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, requestId: number) => {
      Promise.resolve()
        .then(callback)
        .then(
          () => ipcRenderer.send('editor:flushed', requestId, true),
          () => ipcRenderer.send('editor:flushed', requestId, false)
        );
    };
    ipcRenderer.on('editor:flush', listener);
    ipcRenderer.send('editor:ready');
    return () => {
      ipcRenderer.removeListener('editor:flush', listener);
      ipcRenderer.send('editor:unready');
    };
  },

  onFlushCancelled: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('editor:resume', listener);
    return () => {
      ipcRenderer.removeListener('editor:resume', listener);
    };
  },

  getSyncStatus: () => ipcRenderer.invoke('sync:getStatus'),
  syncSignIn: (mode) => ipcRenderer.invoke('sync:signIn', mode),
  syncSignOut: (keepLocal) => ipcRenderer.invoke('sync:signOut', keepLocal),
  setSyncEnabled: (enabled) => ipcRenderer.invoke('sync:setEnabled', enabled),
  syncNow: () => ipcRenderer.invoke('sync:syncNow'),
  dismissSyncNotice: () => ipcRenderer.invoke('sync:dismissNotice'),
  confirmSyncDeletes: () => ipcRenderer.invoke('sync:confirmDeletes'),
  onSyncStatusChanged: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, status: SyncStatus) => callback(status);
    ipcRenderer.on('sync:statusChanged', handler);
    return () => {
      ipcRenderer.removeListener('sync:statusChanged', handler);
    };
  },
  onNoteExternallyUpdated: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('note:externallyUpdated', handler);
    return () => {
      ipcRenderer.removeListener('note:externallyUpdated', handler);
    };
  },

  getConfig: () => ipcRenderer.invoke('settings:getAll'),
  getTheme: () => ipcRenderer.invoke('settings:getTheme'),
  setConfig: (key, value) => ipcRenderer.invoke('settings:set', key, value),
};

contextBridge.exposeInMainWorld('stickyNotesAPI', api);
