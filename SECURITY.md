# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Sticky Notes for Linux, please report it responsibly by emailing **andrew.hughes@netsysprep.com** with:

- A clear description of the issue and affected version
- Minimal reproduction steps or proof-of-concept
- Potential security impact

Please do not disclose unpatched vulnerabilities in public GitHub issues.

## Security Architecture & Threat Model

Sticky Notes for Linux is designed as an **offline-first** desktop application with strict privilege boundaries. The only network feature is optional Microsoft Sticky Notes sync, which is off until you sign in (see [Microsoft Sticky Notes Sync](#microsoft-sticky-notes-sync)).

- **Process Isolation:** All renderer windows run with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and `webSecurity: true`.
- **Electron Fuses:** Packaged releases disable `RunAsNode`, `EnableNodeOptionsEnvironmentVariable`, and `EnableNodeCliInspectArguments`, and enforce `OnlyLoadAppFromAsar` and ASAR integrity validation.
- **Content Security Policy:** Production builds enforce `connect-src 'none'` (renderers never reach the network; sync runs only in the main process), `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`, and `form-action 'none'`.
- **IPC Role-Based Access Control:** Every IPC call validates its sender frame origin and enforces per-window role scoping (note windows may only read/modify their own note ID; settings and notes-list operations require the Notes Manager window).
- **Defense-in-Depth HTML Sanitization:** Note HTML is constrained by the Tiptap/ProseMirror document schema, sanitized via DOMPurify with strict tag/attribute/class/protocol hooks in the renderer, and sanitized again in the main process before SQLite persistence.
- **External Links & Permissions:** All browser permission requests (camera, mic, geolocation, notifications, etc.) are denied globally. Navigation, redirects, and `<webview>` attachments are blocked; external links open only for `https:`, `http:`, and `mailto:` URLs validated via `new URL()`.
- **Local Storage Permissions:** The data directory (`${XDG_DATA_HOME:-$HOME/.local/share}/sticky-notes`) is created with POSIX mode `0700` and the SQLite database file with mode `0600`. SQLite runs with `PRAGMA secure_delete = ON` and FTS5 `secure-delete` enabled.

## Data-at-Rest Considerations

- **Optional Application-Layer Encryption-at-Rest:** Notes Manager includes an **Encrypt at rest** option backed by your Linux desktop keyring via Electron `safeStorage` (KWallet / GNOME Keyring / libsecret). When enabled, all note titles, HTML bodies, and plain text are encrypted with AES-256-GCM (unique 96-bit IV + per-field AAD binding), the on-disk FTS5 index is cleared (`delete-all`), and SQLite runs `VACUUM` + `wal_checkpoint(TRUNCATE)` to purge old plaintext pages. Search runs transparently in memory while unlocked.
- If your desktop session lacks an OS keyring (`basic_text` fallback), the option stays disabled rather than silently providing weak protection. Full-disk or home-directory encryption (e.g., LUKS, fscrypt) is recommended in addition.
- Pre-migration backup files (`*.pre-v*.bak`) are full copies of the database, created with mode `0600` before schema upgrades. A backup made while encryption is off holds your notes in plaintext, so turning on **Encrypt at rest** deletes all of them (the Notes Manager asks first). You can also remove them from the Notes Manager settings menu, after a confirmation, once you are sure your notes upgraded cleanly.
- **Manual Exports:** JSON and Markdown backups exported from Notes Manager are intentionally written as portable plaintext without an extra confirmation prompt; new export files use mode `0600`, while overwriting an existing destination file preserves its existing POSIX permissions.

## Microsoft Sticky Notes Sync

Sync is opt-in: nothing contacts Microsoft until you choose **Sign in to sync with Windows** in the Notes Manager settings.

- **Network surface:** Only the main process talks to Microsoft. Note data goes to `https://graph.microsoft.com` (`/v1.0/me/notes`) through Electron `net.fetch`; every URL, including `@odata.nextLink`/`@odata.deltaLink` values returned by Graph, must be HTTPS on that exact host, credentials in URLs are rejected, redirects are refused, and responses are shape-checked before use. Requests time out after 60 seconds. MSAL Node contacts `https://login.microsoftonline.com` to redeem the sign-in code and refresh tokens.
- **Sign-in:** OAuth 2.0 authorization code flow with PKCE in your default browser (only `https://login.microsoftonline.com` URLs are opened). The redirect goes to a one-shot listener on `127.0.0.1` (random port) that checks `state`, answers a single request with a `default-src 'none'` page, and closes; it gives up after 5 minutes. Requested permissions: `ShortNotes.ReadWrite` and `User.Read` (Microsoft adds `openid`, `profile`, `offline_access`). The app is a public client and holds no secret; forks can use their own registration via `STICKY_NOTES_MS_CLIENT_ID`.
- **Token storage:** The MSAL token cache is sealed with the desktop keyring (Electron `safeStorage`) and written to `msal-cache.bin` in the data directory with mode `0600` via an atomic rename. Without a keyring (`basic_text`), tokens stay in memory only and you sign in again each launch; they are never written to disk unsealed. Signing out removes the cache file.
- **Where your notes live:** Synced notes are stored in your Microsoft account (Outlook/Exchange), where **encryption at rest in this app does not apply**: Microsoft holds them as it holds Windows Sticky Notes. Notes kept local (created before sign-in with **Download only**, or after choosing to keep them local) are never uploaded.
- **Sync bookkeeping in SQLite:** Each synced note stores its Graph id, `changeKey`, and a SHA-256 of its normalized content (`remote_hash`) in plaintext, even with encryption at rest on. The hash lets the app recognise its own uploads; it also lets someone with the database file confirm a guess of a note's exact content. Deleted synced notes leave a tombstone (Graph id and `changeKey` only) until the delete reaches Microsoft.
- **Safety rails:** Updates use `If-Match` with the last `changeKey`, and deletes re-check the `changeKey` first (Graph ignores `If-Match` on DELETE), so a note edited elsewhere is never overwritten or removed; edits on both sides keep both versions as a conflict copy. If Microsoft reports more than 10 deletions that are also more than half of your synced notes, sync pauses until you confirm.
- **Diagnostics:** `STICKY_NOTES_DEBUG_AUTH=1` writes MSAL's trace to the app log with MSAL's personal-data logging off, plus entry counts of the token cache (never tokens).
