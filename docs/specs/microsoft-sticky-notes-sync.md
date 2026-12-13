# Spec: Microsoft Sticky Notes Sync

| | |
|---|---|
| **Status** | Phases 1 and 2 implemented and live-tested on 2026-12-12 (see §13, which lists where the build differs from this draft). Phase 0 spike passed (§3.1) |
| **Target version** | Next minor release, with pull and push together (the planned 1.3.0 pull-only step was skipped) |
| **Author** | Andrew Hughes |
| **Last updated** | 2026-12-12 |

## 1. Summary

Add optional, opt-in sync between Sticky Notes for Linux and the user's Microsoft account, so notes made on Windows (Sticky Notes, Outlook, OneNote feed) appear on Linux and the other way round. Sync uses the Microsoft Graph v1.0 `note` resource (`/me/notes`), which reads and writes the Outlook **Notes** folder that Windows Sticky Notes syncs to.

The app stays offline-first. Sync is off by default, all network access stays in the main process, and the local SQLite database stays the source of truth for the UI.

## 2. Goals and non-goals

### Goals
- G1. Sign in with a Microsoft account using a standard desktop OAuth flow, and stay signed in across restarts.
- G2. Pull: remote notes show up locally with subject, body, and deletes kept in step.
- G3. Push (two-way): local creates, edits, and deletes reach Microsoft.
- G4. Never lose user text silently. Conflicts keep both versions.
- G5. Keep the current security posture: sandboxed renderers, renderer CSP `connect-src 'none'`, main-process sanitizing, and secrets in the OS keyring.
- G6. Work offline and catch up when the network returns.

### Non-goals (this spec)
- Syncing note **color**, window position, size, or pin state. Graph has no documented color property (see §11, Q11). These stay local-only unless Q11 finds one.
- Inline image editing. Linux has no image support today (`htmlSanitizer.ts` has no `img` allowance). See §7.4 for how notes that carry images are handled.
- More than one account at a time.
- EWS (`IPM.StickyNote` over Exchange Web Services). EWS in Exchange Online is being retired, so it is ruled out.
- App-only (daemon) auth. Graph does not support application permissions on `/me/notes`.

## 3. Feasibility risk: personal accounts (blocking)

Microsoft's v1.0 docs list personal accounts (outlook.com, hotmail.com) as supported for `ShortNotes.Read` and `ShortNotes.ReadWrite`. Two open Microsoft Q&A threads (Sept and Nov 2026) report `403 ErrorAccessDenied` on `/v1.0/me/notes` **and** `/beta/me/notes` for personal accounts, even when consent succeeds and the token carries the scopes. An MVP reproduced it and confirmed work/school accounts work. No Microsoft answer or workaround has been posted.

Most people who use Windows Sticky Notes sign in with personal accounts, so this decides whether the feature is worth building now.

**Phase 0 gate (manual, about half a day, no app code):**
1. In Graph Explorer, sign in with a **personal** account and a **work/school** account. For each, run `GET /v1.0/me/notes`, `GET /v1.0/me/notes/delta`, then `POST`, `PATCH` (with `If-Match`), and `DELETE` on a test note.
2. Record whether personal accounts return 200 or 403.
3. Fallback probe (personal account, `Mail.Read`): `GET /v1.0/me/mailFolders/notes/messages`. This is unverified: sticky notes are `IPM.StickyNote` items, not messages, so they may not appear. If it does work, it gives **read-only** import at best.
4. Answer the open questions in §11 (the color property, how `subject` and the body relate, the body HTML shape, whether `isDeleted` notes show up in delta, whether `DELETE` honors `If-Match`).

**Decision rule:**
- Personal accounts work → build as specced.
- Personal accounts get 403, work accounts work → build it, but label it "Work or school accounts" in the UI. Map the personal-account 403 to a clear message (§8.3) and keep a feature flag ready to widen support once Microsoft fixes the backend. Re-test monthly.
- Mail fallback works and `/me/notes` does not → optional read-only "Import from Microsoft" for personal accounts, tracked as a separate follow-up and not part of this spec.

### 3.1 Phase 0 results (2026-12-12, personal outlook.com account)

The test was a standalone PKCE probe script against the spike app registration "Sticky Notes for Linux (sync spike)", client ID `c772a6f7-6ddc-44d9-9799-51192d29bed3`, authority `/consumers`. The reported personal-account 403 did **not** happen. **Decision: go, for personal and work/school accounts.**

| Check | Result |
|---|---|
| Consent `ShortNotes.ReadWrite` | Granted. Token scope includes it |
| `GET /v1.0/me/notes`, `/beta/me/notes` | 200. Real Windows Sticky Notes returned, paged with `@odata.nextLink` |
| `GET /v1.0/me/notes/delta` | 200. Paged, then `@odata.deltaLink`. Reports a **create**, an **edit**, and a **delete** of a test note, each as one item |
| Delete in delta | `{"id": "...", "@removed": {"reason": "deleted"}}` only. No `isDeleted: true` items |
| Our own edit echoed in delta | Yes. The delta `changeKey` equals the PATCH response `changeKey`, so echoes can be skipped by `changeKey` alone |
| `POST /me/notes` | 201 |
| `PATCH` with current `If-Match` | 200, new `changeKey` |
| `PATCH` with stale `If-Match` | **412** `ErrorIrresolvableConflict` |
| `DELETE` with stale `If-Match` | **204. `If-Match` is ignored on DELETE** |
| After DELETE | `GET` → 404. The item moves to the mailbox **Deleted Items** folder, so the user can recover it in Outlook |
| Open extension on create | Works. Read back with `$expand=extensions($filter=id eq 'Microsoft.OutlookServices.OpenTypeExtension.com.netsysprep.stickynotes')` (an unfiltered `$expand=extensions` returns 400) |
| Invalid `$deltatoken` | 400 `BadRequest` "Badly formed token". What an *expired* token returns is still unknown |
| Item class | All notes are `IPM.StickyNote` (`String 0x001A`) |
| Color | The classic Outlook `PidLidNoteColor` (`Integer {0006200E-0000-0000-C000-000000000046} Id 0x8B00`) is **absent** from every note, and `categories` is empty. (§3.2 shows Windows does keep color in some other property) |
| `subject` | Never empty. On 8 of 9 notes it matches the first line of the body: Windows derives it from the body |
| Body HTML (Windows-authored) | Full document, `<html><body><div id=…>` wrapping `p`, `span`, `ul`/`li`. Inline styles are only `font-weight`, `padding`, `list-style-type`. This all fits the Tiptap/sanitizer subset |
| Attachments | None in the sample (0 of 9) |
| Mail API fallback | Not needed. (`/mailFolders/notes` returns 404, while `/mailFolders/notes/messages` returns 200, so the well-known name isn't consistent.) |

**What this changes in the spec:**
- The personal-account fallback in §3 and `accountUnsupported` become defensive only. Keep the error mapping, but drop the "work or school only" label.
- Authority `/common` is confirmed.
- §7.2 delete: `If-Match` gives no protection. Before deleting, `GET` the note's `changeKey`. If it differs from the stored one, the remote note was edited since our last sync, so treat it as a conflict and skip the delete (the user deleted locally, but the remote edit wins and the note comes back locally). The race between the GET and the DELETE is accepted, because Deleted Items keeps a recoverable copy.
- §7.1: the delta `$select` must include `body` and `hasAttachments`.
- §7.1 step 4: treat both a 400 on the delta token and a 410 / `syncStateNotFound` as "reset delta".
- §7.2 create de-duplication: ~~use the open extension~~ superseded: a local `pending_create` marker plus a text match on the next pull (§13).
- §7.4 subject: on push, set `subject` to the first plain-text line (capped at 255 characters), the way Windows does. On pull, ignore `subject` and keep `notes.title` local.
- Color: the classic property is absent, but Windows does store color somewhere else (see §3.2 and Q11).

### 3.2 Follow-up results (2026-12-12): round trip, Windows dialect, subject

**Linux → Graph → Linux** (7 fixtures shaped like the editor's output, through `sanitizeNoteHtmlMain`, 3 PATCH/GET cycles each): every fixture was **stable across cycles** and kept its text. The server's copy never matched the local copy byte for byte on the first fetch, for three reasons, which normalization must absorb:
- a leading `\n` left over from the `<head>` Graph adds;
- a space inserted between `</label>` and `<div>` in task items;
- runs of tabs and spaces collapsed to a single space.

**Windows rewrites the whole body in its own dialect when the user edits a note:**
```html
<body id="NotesClientContent"><div>
  <p><span style="font-weight:bold">Windows </span>test back</p>
  <p>Plain line with <span style="font-style:italic">italic</span> …</p>
  <ul style="padding:0px 20px"><li style="list-style-type:disc"><p><span style="text-decoration:underline">…</span></p></li>
  <li style="list-style-type:disc"><p><span style="text-decoration:line-through">…</span></p></li></ul>
</div></body>
```
(The `<head>` also holds a `<style>` reset block, which the sanitizer drops.)

| Linux markup | How Windows displays it | After a Windows edit |
|---|---|---|
| `<em>` | Italic ✅ | `span font-style:italic` |
| `<strong>` | **Plain** ❌ | — |
| `<u>` | **Plain** ❌ | — |
| `<a href>` | Plain text, the text is kept ❌ | `<a>` removed, the URL is lost |
| `<ul><li>` | Bullets ✅ | `li list-style-type:disc` |
| Task list (`data-type="taskList"`) | Plain bullets; **checked state not visible** ❌ | Becomes ordinary bullets, so the **checked state is lost** |
| No color set | Gray (Windows default) | — |

- **Subject (Q9):** Windows **rewrites `subject` to the first line** whenever it saves a note (this one became "Windows test back"). The server never sets `subject` itself: it stays `null` when created without one, and after a body-only PATCH.
- **Your 9 existing notes through the current sanitizer:** all text kept, the output is idempotent, and all 76 list items kept. **But 10 bold spans lose their bold**, because `style` is stripped. All Windows-authored formatting would be lost.
- **Delta tokens (Q7):** a tampered token gets 400 "Badly formed token". What an expired one returns is still unknown; a delta link was saved to test once it has aged.
- **Throttling (Q10):** not stress-tested. No rate-limit headers appeared on normal responses and there were no 429s. Microsoft documents Outlook limits as 4 concurrent requests and 10,000 requests per 10 minutes for each app and mailbox.
- **Color:** Windows keeps color somewhere other than `PidLidNoteColor`, because your colored notes show colors and the probe's notes show gray. The property hasn't been found yet.

**What this changes in §7.4 (content mapping), replacing the earlier rules:**
1. **Pull, before sanitizing:** a `windowsDialect.toSemantic()` pass, in the main process using parse5, turns `span` styles into tags: `font-weight:bold|700+` → `<strong>`, `font-style:italic` → `<em>`, `text-decoration:underline` → `<u>`, `text-decoration:line-through` → `<s>` (and combinations of these). It also turns bullet lists containing `[ ] ` / `[x] ` markers into task items (see 3). After that, the sanitizer stays strict and `style` stays forbidden.
2. **Push:** `windowsDialect.fromSemantic()` produces the Windows dialect: `<strong>` → `span font-weight:bold`, `<u>` → `span text-decoration:underline`, and so on, plus `ul`/`li` with `list-style-type:disc`. Then notes look right in Windows Sticky Notes, and the hash stays stable because Windows rewrites in the same dialect.
3. **Task lists:** Windows has no checklists. Push each task item as a bullet whose text starts with `[ ] ` or `[x] `, so the checked state survives as text and Windows edits keep it. Pull reverses this for any list with at least one marker (unmarked items become unticked), and also reads `☐`/`☑`/`☒`. (`☑` was tried first, but Windows draws it as a colour emoji and `☐` as plain text, so the two states looked unrelated.)
4. **Links:** Windows removes `<a>`. On push, use the plain URL as the text (`text (https://…)` when the text differs from the URL), so the URL isn't silently lost. Tiptap's autolink re-links it on Linux.
5. **Subject:** on push, set `subject` to the first plain-text line, capped at 255 characters (matching Windows). On pull, ignore it.
6. **Normalized hash:** `sha256(trimInterTagWhitespace(sanitize(toSemantic(body))))`. Unit-test it with the fixtures captured on 2026-12-12.

### 3.3 Images inserted on Windows (2026-12-12)

An image inserted in Windows Sticky Notes is stored **separately from the body**:
- `hasAttachments` becomes `true`.
- There is one `#microsoft.graph.fileAttachment`, named `<guid>.png`, with `contentType` `image/png`, `isInline: false`, and `contentId` = the same GUID.
- **The body HTML is unchanged.** There is no `<img>` and no `cid:` reference.
- `changeKey` and `lastModifiedDateTime` still change.

**What this means:**
- **Editing the body from Linux keeps images: confirmed 2026-12-12.** A body + subject PATCH (with `If-Match`, using Windows-dialect HTML) on a note with one image attachment returned 200. Afterwards it had the same attachment ID, name and size, and `hasAttachments` was still `true`. This replaces the §7.4 "read-only" rule.
- **Windows display of a Linux-pushed body in Windows dialect: confirmed 2026-12-12.** The image is still shown as a strip above the text. Bold (`span font-weight:bold`), italic, and underline all display correctly. `☑` / `☐` display as a checked or empty box after the bullet, so checklist state can be read. `text (https://…)` displays as plain text. This confirms the push mapping in §3.2.
- **Change detection can't rely on the body hash alone.** Adding or removing an image changes `changeKey` but not the body. Track `hasAttachments` plus a list of attachment IDs, so that an image-only change still updates the local record (and later, the image display).
- **Displaying images later** (Phase 3): `GET /me/notes/{id}/attachments`, then show the images as a strip above the text, the way Windows does, as `data:` URLs (the CSP already allows `img-src data:`). The 3 MB per-image limit applies.

## 4. User experience

### 4.1 Settings: new "Microsoft account" section in `ManagerMenu.tsx`
- The section sits at the **top** of the settings menu.
- **Signed out:** a **Sign in to sync with Windows** item; the first-sign-in dialog explains that notes are stored on Microsoft's servers.
- **Signed in:** account name and email, then a **Sync** pill switch (the same style as the existing toggles), "Last synced 2 min ago", **Sync now**, and **Sign out**.
- **Sign out** asks: *Keep synced notes on this computer* (default; they become local-only notes) or *Remove synced notes from this computer* (they move to Trash, so they can be restored).

### 4.2 First sign-in when local notes already exist
A dialog with three choices:
- **Merge** (default): upload local notes and download remote notes. No automatic de-duplication.
- **Download only**: existing local notes stay local-only (`remote_id = NULL`, never pushed). Only notes created later get pushed.
- **Cancel**

### 4.3 Status
- A small sync status glyph in the Notes Manager header: idle, syncing, offline, error. Clicking it runs **Sync now**, or opens Settings when only the user can fix things (sign in again, sync off, deletes awaiting confirmation).
- Errors that need the user (signed out remotely, consent revoked, account not supported) show a dismissible banner in the Manager. Short transient errors (network) do not.
- ~~A note that carries remote images shows a badge (§7.4).~~ Dropped: no notice is shown; images are kept on edit (§13).
- If encryption at rest is on, signing in shows a one-time notice: *Synced notes are stored unencrypted by this app on Microsoft's servers.*

## 5. Architecture

All new code lives in the main process. Renderers never get network access, and the production CSP stays `connect-src 'none'`.

```
src/main/sync/
  auth.ts          MSAL Node public client, PKCE loopback, token cache plugin (safeStorage)
  graphClient.ts   Thin typed Graph wrapper: fetch, retry/backoff, Retry-After, error mapping
  syncEngine.ts    Pure reconcile logic: pull(delta) / push(queue) / conflict resolution
  syncService.ts   Triggers (startup, interval, local change, resume, manual), backoff, status, sign-in modes
  mapping.ts       Graph note <-> local Note (HTML normalization, subject/title)
```

- `syncEngine.ts` depends on interfaces (`GraphNotesApi`, `NotesStore`), not on Electron or `fetch`, so it can be unit-tested against an in-memory fake Graph.
- Requests go only to `login.microsoftonline.com` and `graph.microsoft.com`. `graphClient` rejects any other host, including hosts that appear in `@odata.nextLink` or `@odata.deltaLink`.
- Graph requests use Electron `net.fetch` (system proxy settings apply). Not yet tested behind a proxy.

### 5.1 Authentication (`auth.ts`)
- **Library:** `@azure/msal-node` `PublicClientApplication`. It handles PKCE, refresh, and token caching.
- **Flow:** Authorization Code with PKCE. MSAL builds the URL (`getAuthCodeUrl`) and redeems the code (`acquireTokenByCode`); the app's own one-shot listener on `127.0.0.1` (random port, state check, 5-minute timeout) receives the redirect `http://127.0.0.1:<port>`. MSAL's `acquireTokenInteractive` listener was replaced because it waits forever if the tab is closed. The system browser opens with `shell.openExternal`. Device Code flow is **not** offered: it is a known phishing vector and many tenants block it through Conditional Access.
- **Authority:** `https://login.microsoftonline.com/common`, so both personal and work/school accounts can sign in. If Phase 0 finds personal accounts unsupported, switch to `/organizations`.
- **Scopes:** `https://graph.microsoft.com/ShortNotes.ReadWrite` and `https://graph.microsoft.com/User.Read` (fully qualified; MSAL adds `offline_access`). `User.Read` is only used to show the account name. Pull and push ship together, so there is no incremental consent step.
- **App registration:** "Sticky Notes for Linux", client ID `ab8e92ee-aa5d-46e6-a313-2bf650fdbfc0`: a public client ("Allow public client flows" = yes, redirects `http://127.0.0.1` and `http://localhost`, supported accounts set to personal + work/school). The maintainer owns it and its client ID is built into the app. There is no secret. Forks and packagers can override it with `STICKY_NOTES_MS_CLIENT_ID`.
- **Token storage:** an MSAL `ICachePlugin` serializes the cache, seals it with the existing `KeyringAdapter` (`crypto.ts`, `safeStorage`), and writes it to `${dataDir}/msal-cache.bin` with mode `0600`. If the keyring is unavailable (`basic_text`), the cache stays **in memory only** (the plugin keeps it, because MSAL clears and reloads its cache through the plugin before every silent lookup) and the user signs in again each launch. This matches how encryption at rest refuses weak protection.
- **Sign out:** `removeAccount` and delete the cache file. *Keep* also clears the delta link but keeps note links, so signing in again with the same account resumes cleanly; *Remove* moves synced notes to the local Trash and clears the sync bookkeeping.

### 5.2 IPC (Manager role only, enforced by `WindowManager.rendererRole`)
| Channel | Purpose |
|---|---|
| `sync:getStatus` → `SyncStatus` | `{ enabled, account?: {name, username}, state: 'idle'\|'syncing'\|'offline'\|'error'\|'signedOut', lastSyncedAt, error?: SyncErrorCode }` |
| `sync:signIn(mode: 'merge'\|'downloadOnly')` | Starts the interactive flow |
| `sync:signOut(keepLocal: boolean)` | |
| `sync:setEnabled(boolean)` | Pauses or resumes sync without signing out |
| `sync:syncNow` | |
| event `sync:statusChanged` | Pushed to the Manager |

Note windows get one new event, `note:externallyUpdated`. Today `NoteView.tsx` loads its note once (`getNote` on mount), so a remote edit to an open note needs a way to reload (§7.5).

`SyncErrorCode` is a closed enum (`network`, `throttled`, `authExpired`, `consentRevoked`, `accountUnsupported`, `serverError`, `unknown`). Raw Graph error text never reaches renderers. It is logged through `logger.ts` with tokens and note content removed.

## 6. Data model (migration v4)

`notes` already has `remote_id`, `sync_status`, `change_key`, and `last_synced_at` (added in v1 and unused so far). Migration v4 goes through the existing `VACUUM INTO` backup path and:

```sql
ALTER TABLE notes ADD COLUMN local_rev INTEGER NOT NULL DEFAULT 0;      -- ++ on every content/title edit or delete/restore
ALTER TABLE notes ADD COLUMN synced_rev INTEGER NOT NULL DEFAULT 0;     -- local_rev last confirmed pushed/pulled
ALTER TABLE notes ADD COLUMN remote_hash TEXT DEFAULT NULL;             -- sha256 of normalized remote body+subject at last sync
ALTER TABLE notes ADD COLUMN remote_has_attachments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notes ADD COLUMN sync_excluded INTEGER NOT NULL DEFAULT 0;  -- 1 = local-only (downloadOnly mode / kept after sign-out)
CREATE UNIQUE INDEX idx_notes_remote_id ON notes(remote_id) WHERE remote_id IS NOT NULL;
CREATE INDEX idx_notes_dirty ON notes(local_rev) WHERE local_rev <> synced_rev;

CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,   -- 'account_home_id', 'delta_link', 'last_full_sync_at', 'initial_mode'
  value TEXT NOT NULL
);

CREATE TABLE sync_tombstones (            -- remote deletes owed after a local permanent delete
  remote_id TEXT PRIMARY KEY,
  change_key TEXT,
  deleted_at INTEGER NOT NULL
);
```

- "Dirty" is `local_rev <> synced_rev`, which replaces string checks on `sync_status`. Keep `sync_status` and derive it (`pending_create` when `remote_id IS NULL`, `pending_delete` when `deleted_at IS NOT NULL`, and so on) so the existing type still works, or drop it from `Note` in a later cleanup.
- `local_rev` is bumped inside `updateNote`, `deleteNote`, and `restoreNote`. It is **not** bumped for color, position, size, or pin changes, because those are not synced.
- `permanentlyDeleteNote` and `emptyTrash` write a `sync_tombstones` row when a remote note exists that has not been deleted remotely yet.
- `delta_link` holds a delta token. It is stored in plaintext: it is opaque, it does not authenticate on its own, and it is useless without an access token.
- Encryption at rest: sync columns hold no note content and stay plaintext. Content still goes through `AesGcmNoteCipher` as it does today. `remote_hash` is computed over the plaintext, which leaks only whether content is equal. That is acceptable, and is written down in SECURITY.md.

## 7. Sync algorithm

One sync cycle holds a single in-process mutex and runs in this order: **push tombstones → push dirty notes → pull delta**. Pushing first makes the pull return our own writes with fresh `changeKey`s, and those get skipped by comparing hashes.

### 7.1 Pull (`GET /v1.0/me/notes/delta`)
1. Start from the stored `delta_link`. If there is none, call `/me/notes/delta?$select=id,subject,body,changeKey,lastModifiedDateTime,isDeleted,hasAttachments` (parameters only apply on the first call; Graph encodes them into later tokens).
2. Follow `@odata.nextLink` until `@odata.deltaLink` arrives, applying each page inside one SQLite transaction. Save the new `delta_link` only after the last page commits, so a cycle that dies partway is safe to replay.
3. For each item:
   - `@removed` (or `isDeleted: true`): find the local note by `remote_id`. If it is clean, soft-delete it (to Trash). If it is dirty, **conflict** (§7.3): keep the local version as a new local note with `remote_id = NULL` so it gets pushed again.
   - Unknown `remote_id`: insert a new local note (color `yellow`, `is_open = 0`, so remote notes don't pop onto the desktop on first sync; the Manager lists them).
   - Known `remote_id`: compute `remote_hash` of the normalized content. If it equals the stored hash, only update `change_key` (an echo of our own write). If it differs and the note is clean, overwrite the local content. If it differs and the note is dirty, **conflict**.
4. Token expired (`410 Gone`, or `syncStateNotFound`/`resyncRequired`): drop `delta_link`, run a full delta from scratch, and reconcile by `remote_id`. Linked local notes that the full listing does not return are treated as remote-deleted.

### 7.2 Push
- **Create** (`remote_id IS NULL`, not deleted, not `sync_excluded`): `POST /me/notes` with `{subject, body:{contentType:'html', content}}`. Store `id`, `changeKey`, `remote_hash`, and set `synced_rev = local_rev as it was when the request was sent`. If the user edited during the request, the note stays dirty and goes out again on the next cycle.
  - Duplicate risk: a crash after the POST succeeds but before the commit would create the note twice. As built, a `pending_create:<id>` marker is written before the POST; while it exists the note is not POSTed again, and the next pull links a remote note with the same text to it. Unmatched markers are cleared after a full pull. (Open extensions work, §3.1, but need an extra filtered `$expand` per read.)
- **Update:** `PATCH /me/notes/{id}` with `If-Match: <change_key>`. A `412` means a conflict (§7.3).
- **Delete** (soft-deleted local note that has `remote_id`): `GET` the note first and `DELETE /me/notes/{id}` only if its `changeKey` is unchanged (Phase 0 found DELETE ignores `If-Match`). On success, clear `remote_id` so a later **restore** from Trash re-creates the note remotely as new. A `404` counts as success.
- **Tombstones:** `DELETE` each one, then remove the row on 2xx or 404.

### 7.3 Conflicts: keep both, never merge text
When both sides changed (a dirty note with a differing remote hash, a `412`, or a remote delete of a dirty note):
1. Apply the remote version to the existing local note, which keeps the `remote_id`.
2. Save the local version as a **new** note with `remote_id = NULL`, the same color, and a "Conflicted copy · <host> · <date>" first line, so it uploads on the next push.
3. Increment a counter that the Manager banner reports ("1 note had conflicting edits; a copy was kept").

This is the same trade-off Dropbox and OneDrive make for conflicting copies. Text is never merged automatically.

### 7.4 Content mapping (`mapping.ts`)
- **Remote → local:** `body.contentType === 'text'` gets HTML-escaped into `<p>` paragraphs. HTML (often a full Outlook document with `<head>`, styles, and `cid:` images) goes through `sanitizeNoteHtml` in `htmlSanitizer.ts` (parse5, already able to handle full documents). Unsupported markup is dropped, and `content_plain` is derived as it is today.
- **Local → remote:** send the sanitized `content_html` as `contentType: 'html'`.
- **Normalization for `remote_hash`:** hash the **post-sanitize** HTML plus the subject. Then converting the remote HTML to Tiptap's subset never looks like a local edit, which avoids an endless rewrite loop.
- **Subject and title:** map `subject` to `notes.title`. Phase 0 checks what Windows Sticky Notes writes to `subject` (probably empty, or the first line). If Windows ignores `subject`, push an empty subject and leave `title` local-only.
- **Images (`hasAttachments: true`):** Windows stores images as separate, non-inline attachments, not in the body (§3.3). Notes with images stay **editable** on Linux; images are not shown until Phase 3, and (as built) no notice is shown either. A PATCH never includes `attachments`. (It is confirmed that a body PATCH keeps attachments, §3.3.)
- **Size guard:** bodies larger than 1 MB are skipped with a logged warning, so one bad note cannot stall sync.

### 7.5 Open note windows
When a pull changes a note whose window is open:
- If the editor is clean, send `note:externallyUpdated`. `NoteView` re-fetches and resets the Tiptap content while keeping the selection where it can.
- If the editor has unsaved changes, those local changes win when they save, and the next push may then hit `412`, which leads to §7.3. No content is ever replaced under someone who is typing.

### 7.6 Scheduling (`syncService.ts`)
Triggers: app start (after windows restore), every 5 minutes while running, 10 s after the last local content save (debounced), `powerMonitor` `resume`, network coming back online, and **Sync now**. Only one cycle runs at a time, and a trigger that arrives mid-cycle sets a "run again" flag. Before quit, `before-quit` does **not** wait on the network: pending changes stay in SQLite and go out at next launch.

## 8. Errors, throttling, resilience

### 8.1 HTTP handling (`graphClient.ts`)
| Response | Action |
|---|---|
| 429 / 503 / 504 | Honor `Retry-After`. Otherwise use exponential backoff with jitter (2 s → 5 min cap) and mark the state `throttled` |
| 401 | Refresh the token silently once. If that fails, switch to `signedOut` and show the banner |
| 403 `ErrorAccessDenied` | `accountUnsupported` when the account is personal (`tid` = `9188040d-6c67-4c5b-b112-36a304b66dad`), otherwise `consentRevoked`. Sync stops until the user acts |
| 404 on PATCH | The remote copy was deleted, so treat it as a remote delete of a dirty note (conflict) |
| 410 on delta | Full resync (§7.1.4) |
| 412 | Conflict (§7.3) |
| Network error | Switch to `offline` and retry on the next trigger |

### 8.2 Safety limits
- If one pull would soft-delete more than 50% of linked notes (and more than 10), pause and ask the user to confirm. This protects against a backend glitch or a wrong account.
- Remote notes are only ever soft-deleted locally (to Trash), never hard-deleted.
- The account's `homeAccountId` is stored in `sync_state`. As built, signing in as a different account unlinks every note first (they stay as local notes), so two accounts never mix.

### 8.3 User-facing messages
- `accountUnsupported`: "Microsoft doesn't currently allow Sticky Notes sync for personal accounts through its public API. Your notes are safe on this computer." Link to the tracking issue.

## 9. Security and privacy changes
- **Done.** **SECURITY.md:** change "offline-first" to "offline-first; optional Microsoft sync". Document the allowed network hosts, token storage, the in-memory-only fallback, that sync sends plaintext to Microsoft even with encryption at rest on, and the `remote_hash` equality leak.
- **ARCHITECTURE.md:** add `src/main/sync/*` to the process diagram, plus a "Sync" section covering the algorithm summary and trade-offs (keep-both conflicts, read-only image notes, no color sync).
- The renderer CSP stays the same. The `connect-src` change in `vite.config.ts` stays dev-only.
- The loopback listener binds to `127.0.0.1` only, serves one request, and shuts down after the redirect or the timeout.
- All Graph JSON goes through a runtime schema check before it touches SQLite, in the same style as the IPC handlers.
- New dependency: `@azure/msal-node`. Pin it, run the existing audit, and note that it is main-process only.

## 10. Testing
- **Unit (`tests/sync*.test.ts`, run with the existing `npm test`):** `syncEngine` against an in-memory `FakeGraphNotes` that models `changeKey`, delta tokens, `@removed`, 412, 410, and 429. Cases: first sync with merge and with download-only; echo suppression; edit locally, remote, and both (conflict copy); remote delete of a clean and of a dirty note; local delete, then restore; permanent delete creating a tombstone; a crash between POST and commit; delta token expiry; the mass-delete guard; attachment notes staying read-only; encryption at rest on.
- **Mapping:** fixtures of real Outlook and Sticky Notes HTML captured in Phase 0, run through the sanitizer, checking hash stability (the same input always gives the same hash).
- **Migration:** v3 → v4 on an existing DB fixture, including the backup and integrity check.
- **IPC:** the `sync:*` channels reject note-window senders.
- **E2E (Playwright):** the Settings section's states, with the sync service stubbed by an environment flag. No live Microsoft calls in CI. *Not built yet.*
- **Manual release checklist:** one round trip with a real work account (and a personal account if it's supported) against Windows Sticky Notes.

## 11. Open questions
Answered by Phase 0 (§3.1):
1. Personal accounts → **200**, they work.
2. Color → not `PidLidNoteColor` and not `categories`. Moved to Q11.
3. `subject` is derived from the first line of the body. The body is simple HTML wrapped in a full document.
4. Delete → `@removed` only.
5. `DELETE` **ignores** `If-Match`.
6. Open extensions work, but reading them needs a filtered `$expand`.

Answered by the follow-up (§3.2):

8. The round trip is stable after normalization. Windows rewrites everything into a span-style dialect, which needs mapping in both directions.
9. Windows rewrites `subject` to the first line whenever it saves a note. The server never sets it.

Still open:

7. What does an **expired** delta token return? (An invalid or tampered one returns 400.) Handle any 400 or 410 on a delta link as a reset. A saved link will be re-tested after it has aged.
10. Throttling: the documented Outlook limits (4 concurrent requests and 10,000 per 10 minutes for each app and mailbox) are assumed. Requests are sent one at a time and `Retry-After` is honored. **Do not load-test the service.**
11. **Color:** find the property Windows Sticky Notes uses (it isn't `PidLidNoteColor`). If it's found and writable, map it to `NoteColor`. If not, color stays local-only, and notes created on Linux show gray on Windows.

## 12. Phases
| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Spike** | Manual Graph Explorer tests, answers to §11, captured fixtures | Go/no-go decision written up in this doc |
| **1. Auth + pull (1.3.0)** | `auth.ts`, `graphClient.ts`, migration v4, pull-only engine, Settings UI, status, read-only for all synced notes | Remote notes show up and track remote edits and deletes. Sign-in survives a restart. The test matrix passes |
| **2. Two-way (1.4.0)** | Push, conflicts, tombstones, incremental consent to `ReadWrite`, first-sign-in merge dialog, `note:externallyUpdated` | Round trip with Windows Sticky Notes. Conflict tests pass. SECURITY.md and ARCHITECTURE.md updated |
| **3. Polish** | Showing inline images, color mapping (if Q2 says yes), Mail-API read-only import for personal accounts (if §3 says so) | Each item done separately |

## 13. As built (2026-12-12)

Phases 1 and 2 shipped together. Where the build differs from the sections above:

- **Sign-in:** the app runs its own loopback listener and redirects to `http://127.0.0.1:<port>`, because MSAL's listener never closes if the tab is abandoned, and `localhost` resolves to `::1` first on some systems. Scopes are fully qualified.
- **Token cache without a keyring:** MSAL clears its in-memory cache before every silent lookup and reloads it through the cache plugin, so the plugin itself holds the memory-only cache. (Live testing found this: tokens vanished right after sign-in with `no_tokens_found`.) Sign-in checks that a silent token works before reporting success.
- **Create de-duplication:** a `pending_create` marker and a text match instead of an open extension (§7.2).
- **Deletes:** `GET` then compare `changeKey` before `DELETE` (§7.2).
- **Checklists:** `[ ] ` / `[x] ` markers instead of ☐/☑; any list containing a marker is a checklist (§3.2).
- **Images:** no badge or notice; attachments are kept on body PATCH.
- **Header glyph:** runs Sync now; opens Settings only when the user must act. The account section is the first section in Settings.
- **Different account:** all notes are unlinked automatically, instead of asking.
- **Requests:** `net.fetch`, one at a time, 60-second timeout, only `https://graph.microsoft.com`.
- **Diagnostics:** `STICKY_NOTES_DEBUG_AUTH=1` logs MSAL's trace (no PII).
- **Not built:** the E2E test for the Settings states; Phase 3 (images, color); Q7, Q10 and Q11 remain open.

**Live test (2026-12-12, personal account, Windows 11 Sticky Notes):** sign-in, first download, a new note from Linux, Linux edits to a note with an image (image kept), checklists as `[ ]`/`[x]`, and a Windows edit (bold over the markers) arriving on Linux with the checkboxes and bold intact.

## References
- [Graph `note` resource (v1.0)](https://learn.microsoft.com/en-us/graph/api/resources/note?view=graph-rest-1.0)
- [note: delta (v1.0)](https://learn.microsoft.com/en-us/graph/api/note-delta?view=graph-rest-1.0)
- [Update note (v1.0)](https://learn.microsoft.com/en-us/graph/api/note-update?view=graph-rest-1.0)
- [List notes (v1.0)](https://learn.microsoft.com/en-us/graph/api/user-list-notes?view=graph-rest-1.0)
- [Q&A: 403 on /me/notes for personal accounts](https://learn.microsoft.com/en-us/answers/questions/6017164/get-me-notes-returns-403-erroraccessdenied-for-a-p)
- [Q&A: 403 despite ShortNotes.ReadWrite consent](https://learn.microsoft.com/en-us/answers/questions/6059005/microsoft-graph-sticky-notes-api-returns-403-error)
