# Changelog

All notable changes to Sticky Notes for Linux are documented in this file.

## [1.4.0] - 2026-12-12

### Added
- **Settings from any note:** the note's **···** menu has a **Settings** item that opens the Notes Manager with its settings menu showing.
- **Microsoft logo** next to your signed-in account and the Microsoft sign-in buttons.

### Changed
- The note's **···** menu and its Move to Trash confirmation now follow dark mode.
- In dark menus, the selected note color has a white ring instead of a hard-to-see blue one.

### Fixed
- The cloud icon next to **Sync with Sticky Notes on Windows** no longer shrinks when the label wraps.

## [1.3.2] - 2026-12-12

### Changed
- **Smaller downloads:** packages now include only the files the app needs at runtime (AppImage 138 MB → 121 MB, `.deb` 110 MB → 98 MB).
- **Faster Notes Manager:** opening it, paging and switching tabs load immediately; only search typing waits briefly. With encryption on, browsing the list without a search decrypts only the visible page.
- **Smoother typing:** the note window no longer re-renders the formatting toolbar on every keystroke.
- **Lighter sync:** deleting a synced note no longer downloads its full text first, and pulls skip an unneeded scan of local notes.
- Window positions are saved in a single write when quitting.

## [1.3.1] - 2026-12-12

### Security
- Turning on **Encrypt at rest** now deletes pre-upgrade backups (`*.pre-v*.bak`), which hold unencrypted copies of your notes. The Notes Manager asks before deleting them.

### Changed
- **Remove pre-upgrade backup** in the Notes Manager settings menu now asks for confirmation before deleting.

## [1.3.0] - 2026-12-12

### Added
- **Microsoft Sticky Notes Sync (optional, off by default):** Sign in with a personal Microsoft account to sync notes two-way with Sticky Notes on Windows through Microsoft Graph. Includes background and on-demand sync (click the cloud icon in Notes Manager), conflict handling that keeps both versions instead of overwriting, a mass-delete guard, and offline queuing. Checklists sync as `[ ]` / `[x]` lines; images in Windows notes are preserved when edited on Linux. Sign-in uses PKCE through your browser, and tokens are sealed with your desktop keyring.

### Changed
- Microsoft account settings now appear at the top of the Notes Manager settings menu.
- Database schema upgraded to v4 (a verified `pre-v4` backup is written before upgrading).

### Security
- Replaced the hand-rolled HTML sanitizer with a parse5-based sanitizer.
- Removed `'unsafe-inline'` from the production `style-src` Content Security Policy.
- The app now exits cleanly after an uncaught exception instead of continuing in an unknown state.
- Updated DOMPurify to 3.5.1.

## [1.2.0] - 2026-11-21

### Added
- **Tiptap / ProseMirror Rich Text Editor:** Replaced the custom `contentEditable` implementation with a schema-driven headless Tiptap editor featuring step-based undo/redo, clean checklist editing, legacy HTML checklist upgrade compatibility, and atomic multi-select checklist toggling.
- **Persistent System Tray Lifecycle:** Closing or deleting the last open note keeps the application resident in the system tray; quit explicitly via Tray → Quit, `Ctrl+Q`, or OS signals (`SIGTERM`, `SIGINT`, `SIGHUP`).
- **Soft-Delete Trash & Export/Backup:** Deleted notes move to Trash for recovery or permanent deletion; added JSON/Markdown export and pre-migration backup cleanup in Notes Manager.
- **Keyboard Shortcuts & Context Menu:** Implemented `Ctrl+N` (new note), `Ctrl+Q` (quit), `Ctrl+F` (focus search), `Escape` (clear search), `Ctrl+Shift+V` (paste plain text), `Ctrl+Click` to open links, and native right-click Cut/Copy/Paste/Select All context menus.
- **Electron Fuses & Global Security Hardening:** Configured `@electron/fuses` on packaging, global `session` permission denial, `will-redirect`/`will-attach-webview` blocking, and main-process HTML sanitization.
- **Structured File Logging & Crash Handling:** Added rotating error logs in `${XDG_STATE_HOME:-~/.local/state}/sticky-notes/logs` and `uncaughtException`/`unhandledRejection`/`SIGHUP` handling.
- **CI/CD, Linting & Expanded Tests:** Added GitHub Actions CI, ESLint + Prettier, `tsconfig.test.json`, and security/IPC/sanitizer unit tests.

### Changed
- Unified theme setting (`system` / `light` / `dark`) in SQLite with automatic one-time migration from `localStorage`.
- Improved SQLite reliability (`PRAGMA busy_timeout = 5000`, `wal_checkpoint(TRUNCATE)` on close, `0600` pre-creation) and search performance (eliminated N+1 preview queries, cached dynamic `UPDATE` statements, native short-term filtering).
- Upgraded toolbar and header buttons for full WCAG 2.1 Level A keyboard operability (`onClick`, `aria-label`, `aria-pressed`, `role="toolbar"`, checkbox `:focus-visible`, `prefers-reduced-motion`).
- Fixed `.deb` `after-remove.sh` so package upgrades preserve installed icons; removed dead sync stubs and unused config keys; added root `LICENSE` file.

## [1.1.1] - 2026-11-21
- Improved FTS5 trigram search excerpts and autosave idle/deadline coordination.
- Added verified pre-migration `VACUUM INTO` database backups.

## [1.1.0] - 2026-11-21
- Security and performance improvements.
- Multi-select checklist check/uncheck support.

## [1.0.0] - 2026-08-15
- Initial release with multi-color sticky notes, rich text formatting, checklists, pinning, Notes Manager with search, system tray integration, and Linux autostart.
