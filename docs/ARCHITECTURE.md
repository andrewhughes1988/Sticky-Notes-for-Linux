# Architecture Overview

## Process Model

Sticky Notes for Linux follows Electron's strict multi-process security model:

```
┌─────────────────────────────────────────────────────────────────┐
│ Main Process (src/main/)                                        │
│  ├─ main.ts          App lifecycle, single-instance, signals    │
│  ├─ database.ts      SQLite (better-sqlite3) + FTS5 + migrations│
│  ├─ windowManager.ts BrowserWindow registry, flush, recovery    │
│  ├─ ipcHandlers.ts   Role-scoped, schema-validated IPC handlers │
│  ├─ htmlSanitizer.ts Main-process defense-in-depth sanitizer    │
│  ├─ tray.ts          Linux system tray menu                     │
│  ├─ autostart.ts     XDG autostart .desktop manager             │
│  ├─ logger.ts        Bounded rotating error log                 │
│  └─ sync/            Optional Microsoft Sticky Notes sync       │
│      ├─ auth.ts         MSAL sign-in (PKCE), token cache        │
│      ├─ graphClient.ts  Graph /me/notes client                  │
│      ├─ mapping.ts      Windows HTML <-> editor HTML            │
│      ├─ syncEngine.ts   Push, pull, conflicts, delete guard     │
│      └─ syncService.ts  Scheduling, backoff, status             │
├─────────────────────────────────────────────────────────────────┤
│ Preload Bridge (src/preload/preload.ts)                         │
│  contextBridge.exposeInMainWorld('stickyNotesAPI', ...)         │
├─────────────────────────────────────────────────────────────────┤
│ Sandboxed Renderer Processes (src/renderer/)                    │
│  ├─ NoteView.tsx     Individual sticky note + Tiptap RichEditor │
│  └─ ManagerView.tsx  Notes list, FTS search, Trash, settings    │
└─────────────────────────────────────────────────────────────────┘
```

## IPC Security & Role Scoping

Every renderer window is launched with `--window-type=note --note-id=<uuid>` or `--window-type=manager`, but **main never trusts renderer-claimed arguments**. Instead, `WindowManager.rendererRole(event)` maps `event.sender` (`WebContents`) directly against the main-process `noteWindows` map and `managerWindow` reference after verifying `event.senderFrame === event.sender.mainFrame` and the exact renderer origin/pathname:

- **Note windows** can only read, update, pin, close, or delete their own `noteId`.
- **Manager window** can query paginated previews/trash, open/restore/delete notes, export backups, purge migration backups, update settings, and drive Microsoft sync (`sync:*` channels: status, sign in/out, enable, sync now, dismiss notices, confirm deletes).

## Database & Persistence (`src/main/database.ts`)

- Location: `${XDG_DATA_HOME:-$HOME/.local/share}/sticky-notes/stickynotes.db` (dir `0700`, file `0600`).
- SQLite configuration: `journal_mode = WAL`, `synchronous = FULL`, `busy_timeout = 5000`, `secure_delete = ON`, `foreign_keys = ON`.
- Full-text search: `notes_fts` FTS5 virtual table using the `trigram` tokenizer (`secure-delete` enabled), kept synchronized via SQL triggers.
- Soft-delete Trash: `deleteNote(id)` sets `deleted_at` (removing the row from active `notes_fts`), allowing recovery via `restoreNote(id)` or permanent purge via `permanentlyDeleteNote(id)`.
- Migrations: Versioned via `PRAGMA user_version` inside an `IMMEDIATE` transaction. Existing databases are snapshotted via `VACUUM INTO` and integrity-checked before applying schema upgrades.

## Microsoft Sticky Notes Sync (`src/main/sync/`)

Optional two-way sync with Sticky Notes on Windows through the Microsoft Graph `/me/notes` API. It is off until the user signs in, runs only in the main process, and never touches window position, size, pin state or color (those stay local). Design and Phase 0 findings: [`docs/specs/microsoft-sticky-notes-sync.md`](specs/microsoft-sticky-notes-sync.md).

- **Change tracking (schema v4):** content edits, deletes and restores bump `notes.local_rev`; a successful push records `synced_rev`. A note is dirty when `local_rev <> synced_rev`, or when it is unlinked and not excluded (`sync_excluded = 1` keeps a note local). Permanent deletes of linked notes write `sync_tombstones`. Delta links and the signed-in account id live in `sync_state`.
- **Cycle (`SyncEngine.run`):** push tombstones, then push dirty notes (POST new, PATCH with `If-Match: changeKey`), then pull `GET /me/notes/delta` page by page. The delta link is saved only after every page and removal is applied; a 400/410 on a saved link falls back to a full listing. Creates write a `pending_create` marker first, so a crash between the POST and linking the note cannot upload it twice.
- **Conflicts:** a 412 on PATCH, or a remote change to a locally dirty note, keeps both: the local text becomes a new note titled "Conflicted copy · <host> · <time>" and the remote version is applied in place. Remote content equal to what Linux last pushed (same normalized hash or `changeKey`) is recognised as an echo and skipped.
- **Deletes:** a local delete first re-reads the remote note and only deletes it if its `changeKey` is unchanged (Graph ignores `If-Match` on DELETE). Remote deletes move clean local notes to Trash and unlink edited ones. More than 10 remote deletions that are also more than half of the linked notes pause sync until the user confirms in the Notes Manager.
- **Format mapping (`mapping.ts`):** Windows stores rich text as `<span style>` runs (`font-weight:bold`, `font-style:italic`, `text-decoration:underline|line-through`) inside `<body id="NotesClientContent">`. Inbound HTML is converted to the editor's tags and sanitized; outbound HTML is written in that dialect. Windows has no checklists or links, so task items travel as `[ ] ` / `[x] ` bullets (any list containing a marker comes back as a checklist; ☐/☑ from earlier builds are also read) and links as `text (url)`. Images on Windows notes are attachments that a body-only PATCH keeps; Linux does not display them yet.
- **Scheduling (`SyncService`):** a cycle 3 s after startup, every 5 minutes, 10 s after local edits, on resume from sleep, and on **Sync now** (the header cloud icon or the settings menu). Cycles never overlap. Network and throttling errors back off (honouring `Retry-After`); an expired sign-in, revoked consent or unsupported account stops syncing until the user acts. Note windows reload when sync changes their text, unless they hold unsaved edits.
- **First sign-in:** **Merge** uploads existing local notes and downloads remote ones; **Download only** marks existing local notes `sync_excluded`. Signing in with a different account first unlinks every note, so two accounts' notes never mix. Signing out either keeps synced notes as local notes or moves them to the local Trash; nothing is deleted remotely.

## Autosave & Shutdown Flush Handshake

1. Edits in `RichEditor` mark `Autosave` dirty and schedule `AutosaveTimer` (300 ms idle delay, 2,000 ms max-wait deadline; paused during IME composition).
2. `Autosave.flush()` serializes IPC writes and tracks revision numbers so edits arriving mid-write trigger a follow-up write.
3. On window close or application quit (`before-quit`), `WindowManager` sends `editor:flush` to each ready editor, waits for `editor:flushed` acknowledgment, persists window bounds, checkpoints WAL (`TRUNCATE`), and closes SQLite cleanly.

## Linux Display Backend & Taskbar Identity (`src/main/linuxPlatform.ts`)

Starting in Electron 38+, Linux automatically selects native Wayland when `WAYLAND_DISPLAY` is set. Because the Wayland `xdg-shell` protocol does not allow client applications to set always-on-top (`setAlwaysOnTop`) or read/restore global desktop coordinates (`x`, `y`), Sticky Notes prefers the `x11` (XWayland) Ozone backend whenever `DISPLAY` is present—preserving pinning, exact desktop position restoration, and `moveTop()` on KDE Plasma and GNOME Wayland sessions—while falling back cleanly to native Wayland (`ozone-platform-hint=auto` + `WaylandWindowDecorations`) on pure-Wayland systems without XWayland (and preserving stored coordinates rather than overwriting them with `(0, 0)`). Users can override this at any time via `--ozone-platform=wayland`.

To ensure running windows associate with the pinned `.desktop` launcher instead of spawning a duplicate taskbar icon, `main.ts` explicitly sets `--class=com.netsysprep.stickynotes` and `app.setDesktopName('sticky-notes-linux.desktop')` (mirrored by `desktopName` in `package.json` and `StartupWMClass=com.netsysprep.stickynotes` in both the `.deb` and autostart desktop entries).

## Testing & Native ABI Notes

Because `better-sqlite3` is compiled against Electron's Node ABI (`npm run rebuild`), unit tests run using the Electron binary in Node mode:

```bash
npm test   # ELECTRON_RUN_AS_NODE=1 electron --import tsx --test tests/*.test.ts
```

Note that packaged releases disable `ELECTRON_RUN_AS_NODE` via `@electron/fuses` (`scripts/after-pack-fuses.js`), so `npm test` uses the unpacked development Electron binary in `node_modules/`.

## Intentional Design Decisions & Accepted Trade-offs

- **Manual Exports Are Plaintext & Preserve Existing File Permissions (`src/main/windowManager.ts`):** `exportNotes()` writes JSON and Markdown exports as plaintext via `fs.writeFileSync(..., { mode: 0o600 })` so backups remain portable and readable by external tools. When overwriting an existing file selected in the save dialog, the destination file's existing permissions are intentionally left unchanged, and no additional plaintext confirmation modal is shown when encryption-at-rest is enabled.
- **Binary Dark Mode Switch in Settings (`src/renderer/components/ManagerMenu.tsx`):** Although `AppConfig.theme` stores `'system' | 'light' | 'dark'` in SQLite (defaulting to `'system'` on first launch), the Settings popover intentionally presents a single binary Light/Dark switch for simplicity rather than a 3-way selector. Once toggled explicitly, the chosen `'light'` or `'dark'` preference persists without exposing a UI control to revert to `'system'`.
