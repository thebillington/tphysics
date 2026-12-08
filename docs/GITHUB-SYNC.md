# GitHub sync for the tphysics editor

Status: **approved for implementation, revision 6**. Branch: `feat/github-sync`.

This document describes porting pydle's local-first GitHub sync to the tphysics
browser editor: **Save on this device**, **Commit**, **Discard**, the connection
dialog, the commit dialog with diffs, and conflict handling. It is written before
any code changes so the design can be reviewed on its own.

The OAuth application is deliberately **not** part of this change. `js/config.js`
ships with an empty client id and an empty relay URL; the connection UI stays
hidden until both are filled in.

Revision 2 resolved the first architecture review, revision 3 the second, and
revision 4 the product/security review. Revision 5 closed the product review's
remaining HIGH items: pull trigger/reset, a visible pull surface, refresh-vs-auth
failure mapping, and both directions of the conflict warning. Revision 6 applies
the final confirmation nits: content-preserving snapshots for untouched
programs, replace-not-wrap delete, a separate `#sync-notice`, and the last copy
corrections. §16 maps every finding.

---

## 1. Goal

Give a student the same save-and-commit experience pydle's turtle editor has,
without pretending it is more than it is:

- **Save** writes the program to a local vault, with no network;
- GitHub is reached only by an explicit **Commit**, with a message and a diff;
- **Discard** can only destroy something after naming it in a confirmation;
- a program committed on another device is **discovered when the connection
  becomes usable**, including after signing in in the same session;
- a file changed on both sides is surfaced as a conflict, not overwritten;
- no program text leaves the browser until the student commits;
- the editor and local Save/Load **do not depend on the sync layer loading**;
- the editor looks and behaves like the rest of the tool, not like a bolt-on.

The port must not change the Python runtime, the Pyodide worker contract, the
canvas input path, or the OG screenshot tool's DOM assumptions.

---

## 2. What is being ported

pydle's sync is a set of plain ES modules with no build step:

| Layer | Files |
|---|---|
| GitHub client | `js/github/http.js`, `device-flow.js`, `git-data.js`, `commit.js`, `scaffold.js` |
| Local vault | `js/vault/fs.js`, `paths.js`, `tokens.js`, `legacy.js` |
| Seam | `js/sync.js` (the only module that knows both sides) |
| Merge/diff | `js/reconcile.js`, `js/preview.js`, `js/diff.js`, `js/commit-status.js` |
| UI | `js/ui/connect.js`, `commit.js`, `conflict.js`, `dialog.js`, `status.js` |
| Rules/copy | `js/commit-badge.js`, `js/discard-copy.js` |
| Styling | `css/sync.css`, `commit.css`, `conflict.css`, `dialog.css`, `turtle-sync.css` (list rules) |
| Tests | `tests/` and the in-memory GitHub/IndexedDB harness |

The turtle editor (`turtle/index.html`) is the template for the host page: a
standalone CodeMirror + Pyodide page holding one `main.py` per item in its own
vault namespace. Its `start()` sequence (migrate → list → connect → `pull()` →
refresh) is part of the port, with the pull trigger corrected.

---

## 3. Non-goals

- **No multi-file projects.** A tphysics program is one `.py`. Projects keep the
  vault's directory shape with a single `main.py`, so the ported sync code stays
  identical where it matters.
- **No home screen, history window, libraries picker, theme switch, or rename
  action.** These belong to pydle's REPL page, not its turtle editor.
- **No pasted personal access token fallback.** The intended flow is the OAuth
  device flow through the relay worker.
- **No restore UI.** Commits are visible on GitHub, but the editor cannot roll
  back to one.
- **No server-side code in the site.** GitHub Pages remains static.
- **No change to `worker.js`, `tphysics.py`, or `modules/`.**
- **No deployment of the relay or creation of the OAuth app.** Owner steps.

---

## 4. Decisions at a glance

| Question | Decision | Why |
|---|---|---|
| Which pydle editor to mirror | The turtle editor | Same shape: one file, CodeMirror 5, Pyodide, no project tree |
| Local storage | OPFS with IndexedDB fallback, via the vault | Required by `sync.js`; has real files |
| Old saves | One-time `tphysics_file_*` import; failed imports stay visible | Students must not lose work on the update |
| Repository | Private `tphysics-workspace`, created on demand | Cannot collide with someone's source repo |
| Marker file | `tphysics.json` | Strong signal that a repo is a tphysics workspace; a scaffold-shaped root is the repair path |
| Repo layout | `work/<slug>/main.py` | Mirrors pydle; one folder per program |
| Program names | Canonical snake_case slug, max 40 | Safe in a URL, a repo path and a filename |
| User-facing noun | **program** in strings; JS identifiers stay `project` | tphysics has programs; renaming internals adds risk |
| Host page JS | `editor.js` with **no static imports**; two guarded dynamic imports | Local save/load must not depend on the GitHub layer |
| Local persistence | `boot-local.js` (vault + list + Save/Load) loads first | Save/Load work even if sync fails |
| GitHub layer | `sync-boot.js` loads second, adds commit/connect/pull | Additive on top of working local persistence |
| `og/capture.py` contract | `window.editor` assigned before any import | It only needs `editor.setValue` |
| OAuth | Device flow through a relay; scopes `repo` + `offline_access` | github.com has no CORS; `offline_access` guarantees refresh |
| Consent copy | Says “read and write access to all your repositories, used only for the one it creates” | `repo` is broad; the old copy was false |
| Unconfigured state | Connection control hidden; a stored session still reachable | Never offer a dead button; never strand a token |
| Cross-device discovery | Pull on the **transition into connected** with a workspace, once per workspace; a manual **Check GitHub** always retries | Covers first-run sign-in, reconnects after offline, and account changes |
| Existing repo adoption | Marker, empty repo, or scaffold-only root | Repairs half-seeded workspaces without adopting a stranger's repo |
| Commit dialog | One program, one diff, one message, **Commit** | A one-file program does not need a file picker |
| Unsaved buffer | Commit hidden until the program is saved | Matches the badge rule; no dead prompt path |
| Delete | All-or-nothing when committed | A failed remote delete must not be undone by the next pull |

---

## 5. Architecture

### 5.1 Local vault and the persistence boundary

`web/js/vault/fs.js` is ported almost verbatim:

- **OPFS** under the origin's private filesystem, with an **IndexedDB fallback**.
- Layout `project/relative/path`; every path goes through `safeJoin` and
  `assertInside`.
- Project names are stored, not recomputed.
- Missing projects/files read as empty.
- `updatedAt` lives in IndexedDB because OPFS exposes no directory mtime.

Only the `work` namespace is used:

| Constant | pydle | tphysics |
|---|---|---|
| vault namespace (`fs.js`) | `{ work: '', drawings: '.drawings' }` | **`{ work: '' }`** |
| repository root (`sync.js`) | `{ work: 'work', drawings: 'drawings' }` | **`{ work: 'work' }`** |

The database is renamed `pydle` → `tphysics` in **both** `vault/fs.js` and
`vault/tokens.js`; they must agree. The OPFS directory stays `vault`, which is
origin-scoped and already separate from pydle's.

`web/js/program-storage.js` is **local-only**: it uses the vault directly and
does not import `sync.js`.

```js
createPrograms() -> {
  list, read, save, remove, migrate, legacySaves, committed,
}
export const MAIN_FILE = 'main.py';
export const LEGACY_PREFIX = 'tphysics_file_';
```

`committed(name)` is a `vault.readCommitSnapshot()` probe that answers true only
when the snapshot has at least one file (`Object.keys(files).length > 0`); a
snapshot recording a completed remote deletion is not “committed”. The local
delete layer uses it to refuse deleting a program that has been committed, even
when the GitHub layer failed to load. Every program holds exactly one file,
`main.py`. Nothing here commits.

**Save-as never silently overwrites.** `promptText`'s `validate` hook is
synchronous, so the caller preloads
`const names = new Set((await programs.list()).map((p) => p.name))` **before**
opening the prompt, then validates synchronously. A slug already in the vault is
rejected with “There is already a program called …”. A final membership check
after the prompt resolves is cheap.

**Local storage failure is visible, not fatal.** The load overlay keeps a
read-only **“Old saves in this browser”** section, with Open / Download / Copy
and a “Try importing again” action, when either:

- a **write** failed during migration (the work is only in `localStorage`); or
- the vault itself could not be opened, so nothing could be imported.

Keys that were deliberately skipped because a vault program already has that
name, or whose names are unusable or empty, are listed separately as “also kept
in the old format” but are not offered as a retry target; retrying those would
only skip again. If `boot-local.js` cannot load at all, `editor.js` still lists
the raw `tphysics_file_*` names with Download/Copy, so the one failure mode where
the vault is unavailable never makes old work invisible.

### 5.2 Sync mapping

`web/js/sync.js` keeps pydle's structure and invariants, plus four corrections
that must not be ported blindly.

- the **vault is the source of truth**; editing never waits on the network;
- `dirty()` is answered from a local snapshot, so it works offline;
- `previewCommit()` reconciles local, last-committed and remote state; it pulls
  remote changes where the local copy is unchanged, and reports files changed on
  both sides as conflicts;
- `commit()` is the only route that publishes program content, and only the
  selected file goes in. Deleting a committed program commits a deletion;
- `discard()` reconciles first and never guesses when both sides changed;
- `pull()` gains `{ quiet }` and a shared in-flight promise. A failed quiet pull
  must not become `error`: a network failure moves to `offline` and keeps the
  token/workspace, while an auth failure moves to signed-out. The session is
  never discarded by a background check;
- rate limits and auth failures become typed `SyncError`s. The union is
  `auth | network | conflict | config | busy`.

**Snapshot entries always carry content (blocker fix).** pydle's `preflight`
records a file that arrived by pull as a bare hash string
(`nextFiles[path] = remoteHash`), while `preview.js` reads a bare string as
*content*. The two modules disagree, so after a pull `discard()` writes the
40-character blob SHA into `main.py` and records it as the file's content; the
next commit would publish that. This is reproducible in pydle's own fake GitHub.
tphysics fixes all three points:

- `preflight` **carries every stored snapshot entry through with its content**
  and adds `{ hash, content }` for applied paths. Seeding `nextFiles` from
  `snapshotHashes()` alone would flatten untouched committed programs to bare
  hashes, so the next discard of an older program would still corrupt it;
- `snapshotContents` accepts **only** `{ content }`; the tphysics database is new,
  so the old string-as-content shape is not supported. A path present in the
  snapshot without content is `before-missing`, never “added”;
- `discard()` refuses to write a `before` that is not known content, and **never
  deletes a path the snapshot has a hash for**, verified or not.

The test is the exact probe: pull a project → edit **that** project → preview
shows the real prior text → discard restores it. Then edit a **different,
untouched** program that was already committed → preview/discard must use its
real content, not a hash.

**Discard online and offline.** With a snapshot, discard works offline: it
compares against the last commit saved on this device and the confirmation says
so. With no snapshot, the comparison is local-only, the program is treated as
never committed, and the confirmation says GitHub was not checked. An
unverified discard never deletes a file the snapshot knows about.

Constants change:

| pydle | tphysics |
|---|---|
| `pydle-workspace` | `tphysics-workspace` |
| `pydle.json` marker | `tphysics.json` |
| repository root `work/` | `work/` (kept) |
| `pydle_last_project` key | not used (no home screen) |

**Delete is all-or-nothing when committed.** pydle commits the deletion and then
deletes locally even if the remote call failed; the next `pull()` sees the
repository still has the program and writes it back. tphysics changes
`deleteProject()`:

- a program with no commit snapshot is deleted locally; no network;
- a committed program with no workspace/token is **refused**: “Sign in to GitHub
  to delete a program that was committed”;
- a committed program with a workspace deletes **every path under its repository
  prefix** (not just the ones this device remembers), then the local copy; if
  that fails, nothing is deleted locally and the error is reported.

The confirmation has three variants, chosen **before** it is shown:

- local only (no snapshot): “Delete this program? It has never been committed,
  so it is removed from this device only.”
- committed and signed in: “Any changes you have not committed will be lost. It
  is also deleted from GitHub. This cannot be undone.”
- committed and not signed in: refused. “Connect to GitHub to delete a program
  that was committed.” (Cancel is the only button; “Forget this device” is
  described, not offered as an action here.)

The local layer (`boot-local.js`) implements the first and third cases, so a
failed sync import cannot resurrect a committed program by deleting its local
copy and snapshot.

**Marker enforcement is added to `createWorkspace`, with a repair path.** An
existing `tphysics-workspace` is adopted when **any** of these is true:

- the repository is empty (no branch, read from the ref, never `repo.size`);
- `tphysics.json` exists at HEAD;
- the root tree contains only the scaffold it would have written itself
  (`README.md`, `work/`).

The last case repairs a workspace whose first scaffold failed halfway. A root
with anything else is refused with actionable copy. Only a **404** on the marker
means “no marker”; a **403** is rethrown as an auth/network problem and never
produces destructive advice. `isWorkspaceRepo()` (used by `connect()`) gets the
same 403 treatment, so the two paths agree.

The repository is created private with `auto_init: false`; the scaffold is
`README.md`, `tphysics.json`, `work/.gitkeep`. The scaffold README describes
tphysics, says commits are visible on GitHub, and **does not mention an Export
feature** (tphysics has none).

### 5.3 Authentication and the relay

The device flow is ported with ids and copy changed. It needs:

1. a GitHub OAuth App **named `tphysics`** with **Enable Device Flow** ticked;
2. its public **client id** in `web/js/config.js`;
3. a Cloudflare Worker in `relay/` forwarding only `POST /login/device/code` and
   `POST /login/oauth/access_token` to `https://github.com` with CORS headers.

The directory is `relay/`, not `worker/`, because `web/worker.js` is the Pyodide
worker and two “worker” directories in one repository invite mistakes.

`CONFIG.scopes` is `['repo', 'offline_access']`. `offline_access` opts an OAuth
App sign-in into an expiring access token plus a refresh token even when the app
is configured for non-expiring tokens, so the ported refresh branch is live. New
OAuth Apps registered from 5 January 2027 only support expiring tokens anyway.
The code still tolerates a response with no refresh token.

**Refresh failures are split by cause.** pydle maps *any* refresh failure to
`auth` (“The sign-in has expired”), so an offline laptop after the 8-hour access
token expiry reports “signed out” every morning. tphysics changes `ensureToken`:

- a network failure keeps the token and the workspace, and the status becomes
  `offline`; the next request retries;
- `bad_refresh_token` first reloads the token record from IndexedDB and retries
  once, because another tab may have rotated it; if it is still bad, the status
  becomes `signed-out`.

`doConnect` produces the `offline` state itself: a non-auth failure with a stored
token **and** a stored workspace sets `offline` and keeps the workspace. Without
that, the state the UI already styles is dead code.

Device-flow capacity is a real limit: GitHub allows 50 verification-code
submissions per hour per application. Two classes hitting sign-in in one hour can
exceed it; a token-endpoint 403/429 is mapped to the `busy` copy (“GitHub is
busy. Try again in a few minutes.”), and the school guidance staggers sign-in.

**Sign-in errors are classified before they are described.** pydle's
`errorPlan()` tests `errorSource === 'signin'` before `kind === 'network'`, so a
blocked relay is reported as “GitHub needs you to sign in again” and retrying
loops. tphysics tests `network` first and offers “Could not reach the sign-in
service. Your school network may block it. Everything else still works.” with a
Try again action. The code screen also gets a “Can't open GitHub?” escape for a
filtered `github.com`, which cancels the flow and explains why.

The relay keeps pydle's security rule: exact path allowlist, origin allowlist,
client-id pin, and **never logs request or response bodies**, because token
responses pass through.

Until `clientId` and `shimBase` are set, the connection control is hidden. If a
device already holds a session, the control is still shown so “Forget this
device” remains reachable; only a signed-out unconfigured device hides it.

No secret is shipped. The client id is public. tphysics.uk is a separate origin
from pydle, and the renamed database/prefixes are a second guard.

### 5.4 Editor integration: local persistence first, sync second

The page must keep working if any sync module fails. Static imports are evaluated
before the module body, so a 404 in the sync graph would stop `window.editor` from
being assigned. The page therefore loads in three layers:

```
web/index.html
  <script type="module" src="editor.js"></script>

web/editor.js          no static imports
  - CodeMirror, worker boot, Run/Stop, resize, examples, help,
    download/copy, dirty tracking, Ctrl+S / Ctrl+Enter / game keys
  - window.editor = editor                  // for og/capture.py
  - const actions = { save, confirmLeave, openLoad, commit, discard,
                      deleteProgram, checkGitHub }
  - const host = { getCode, setCode, getName, setName, markSaved, isDirty,
                   getLastSaved, showStatus, stopIfRunning, anyDialogOpen,
                   onStateChange, syncUnavailable, setUncommitted,
                   registerActions, runAction }
  - await import('./js/boot-local.js')  -> mountLocal(host)
       returns { programs, list, refreshList, flush, confirmLeave, deleteProgram, legacy }
       catch: Save/Load disabled, Download remains, but editor.js still lists
              raw localStorage keys for Download/Copy
  - await import('./js/sync-boot.js')   -> mountSync(host, local)
       catch: local persistence stays, GitHub controls absent

web/js/boot-local.js   vault + dialogs + list + Save/Load
  - imports vault/paths/legacy, program-storage, dialog, program-list
  - migrates old saves, mounts the list, registers save/confirmLeave/openLoad/
    deleteProgram locally, runs with no network
  - list rows dispatch through host.runAction('open'|'delete') at click time,
    never through a callback captured before sync-boot upgrades it
  - delete refuses a committed program (programs.committed)

web/js/sync-boot.js    static imports of sync + GitHub UI
  - imports sync, connect/commit/status UI, commit-badge, discard-copy
  - mounts status/connect/commit, **captures the previous confirmLeave before
    wrapping it, and replaces deleteProgram outright**, registers
    commit/discard/checkGitHub, owns the pull trigger
```

**The action registry is a merge, not a replacement.** `registerActions(partial)`
copies only the supplied keys, so `sync-boot` adding `commit` cannot drop
`save`. `runAction(name)` reads the live registry at click time, so the program
list and the example selector always call the current handler. `mountLocal`
returns `{ programs, list, refreshList, flush, confirmLeave, deleteProgram, legacy }`;
it does **not** return the action map, because a snapshot would go stale the
moment `sync-boot` upgrades an action.
`mountSync(host, local)` receives that object and uses
`local.programs`/`local.refreshList`. `confirmLeave` **wraps** the local one
(sync guard first for named programs, so the student is not asked twice);
`deleteProgram` is **replaced**, because a local handler that refuses a committed
program must not survive underneath the GitHub-aware one. `runAction` for an
action that no layer has registered yet shows a notice (“GitHub is not connected
yet”) rather than throwing; the Check button exists in phase 2b, before
`checkGitHub` does. This upgrade chain is the one exception to "one writer per
handler", and it only ever runs local → sync.

If the sync layer fails, Ctrl+S still saves locally, the list still works, and
Download remains the escape hatch. If the local layer fails, `editor.js` falls
back to a plain `localStorage` listing of `tphysics_file_*` names with
Download/Copy, so old work is never invisible.

`editor.js` owns the file indicator's **text and title**; the title carries the
program name plus “saved on this device · not in GitHub yet”, so the hover text
still says where the work lives. `sync-boot.js` owns the
Save button's **count, tooltip and `aria-label`**, because those come from the
commit badge. `onStateChange` lets the badge and list refresh after a save, load
or name change. Two different dots must not be confused: the indicator's dot
means **unsaved local edits**, while Save's count/dot means **files not in
GitHub**. Both stay visible in compact mode even when the name is truncated.

No new CodeMirror addons are added. pydle's page uses `findPersistent`,
`replace`, `autoCloseBrackets`, `matchBrackets` and `styleActiveLine`, but
tphysics vendors only `codemirror.min.js`, `python.min.js` and
`comment.min.js`; binding an unknown command throws when pressed.

The worker stays classic and untouched.

### 5.5 Startup and cross-device discovery

1. `editor.js` creates CodeMirror, wires runtime/UI, assigns `window.editor`,
   starts `initWorker()`.
2. It dynamically imports `boot-local.js`, awaits `mountLocal(host)`, then
   dynamically imports `sync-boot.js` and awaits `mountSync(host, local)`. Both
   are caught.
3. `mountLocal`:
   a. mounts the program list (empty state);
   b. runs the legacy import, keeping failures visible;
   c. refreshes the list;
   d. registers local Save/Leave/Load/Delete actions.
4. `mountSync`:
   a. mounts status, connect and commit;
   b. paints the badge as zero;
   c. **subscribes before connecting**, so it sees every transition;
   d. calls `sync.connect()`; a failure never blocks the editor;
   e. upgrades `confirmLeave`, delete and Save-related badge refreshes.

**Pull is a transition into `connected`, keyed to the workspace.** The
subscriber keeps the previous status and pulls when **all** of these are true:

- the status **changed** to `connected` on this notification (comparing current
  with previous, not testing the current value alone);
- there is a workspace;
- no pull has **succeeded** for this `owner/repo` yet.

It records the attempt before starting, so a slow transition cannot start two
pulls. On failure the attempt is cleared, so the next reconnect retries; on
success it is remembered for that workspace. `disconnect()`, a sign-out, or a
workspace whose owner/repo changed clears it, so a second student on the same
machine pulls their own programs. `offline → connected` therefore pulls exactly
once. **Check GitHub first calls `connect()` again if the status is `offline`,
then attempts a pull**, bypassing the remembered state; it is the manual retry
after a boot-time network failure. A later successful request (a commit or a
preview) also sets `connected`, and that transition pulls.

This covers the normal first run, where boot `connect()` finds no token and the
student then signs in through the panel: `beginSignIn` calls `connect()`
internally, the status becomes `connected`, and the same trigger fires.

**Pull state is visible on the main page, not only in a closed overlay.** The
program list lives inside the load overlay, which starts hidden. Every pull state
is therefore also written to `#sync-notice` (a separate `aria-live` node beside
`#sync-status`), and mirrored on the list rows when it is open:

- running → “Checking GitHub…”;
- applied files → “3 files updated from GitHub” (the count is files; each
  program has one, so it reads sensibly either way);
- conflicts → “1 program needs a decision”; the affected row gets
  `.program-item.needs-decision`, and if the open program is one of them the
  Commit button says “Commit — needs a decision”;
- failure → “Couldn't check GitHub” with the **Check GitHub** action still
  available.

A failed pull never changes a good connection status. The sync overlay's
`#sync-pull-note` repeats the same message when it is open. A conflict in a
program that is **not open** is settled by opening it (the row marker and the
status line say so) and committing; there is no hidden modal at boot.

The worker and Pyodide load in parallel. A slow or offline GitHub never delays
Run.

### 5.6 Save, commit, discard, delete

1. **Save** (button or Ctrl+S) prompts for a name when needed, writes `main.py`
   to the vault, updates the indicator and refreshes the list. It never touches
   GitHub. Works without the GitHub layer. A failed write is loud: “Could not
   save this program on this device. Your code is still in the editor — Download
   or Copy it before trying again.” The status reads “Saved on this device: …”,
   so the local verb is never confused with Commit.
2. **Commit** is hidden until the program has a name, there is known
   uncommitted work, and the connection is usable (`commitBadge`'s rule, using
   `status connected` or `offline with a workspace`). It flushes the editor,
   stops a running game, then opens the commit dialog. The dialog shows one
   program, one whole-file diff, a required message, and one primary action.
3. **Discard** is shown by the same rule. It flushes first, asks `previewCommit`
   what would change, and uses program-level wording to say exactly what will be
   restored or removed. It works offline when a snapshot exists, and the
   confirmation says it is comparing with “the last commit saved on this
   device”. With no snapshot it compares locally and uses the combined sentence
   “If this program has never been committed, discarding removes it from this
   device. GitHub was not checked.” — not the file-level “not in GitHub”
   assertion, which would contradict the missing check. An unverified discard
   never deletes a file the snapshot knows about. Conflicts are named and left
   alone.
   After discarding, the editor re-reads `main.py`; if the file is gone (a
   never-committed program) the buffer is cleared, so the next Save cannot
   silently recreate it.
4. Switching programs or loading an example goes through `confirmLeave()`:
   - an unnamed buffer asks before dropping the edits;
   - a named buffer is flushed first;
   - signed out, it confirms only if there were unsaved edits;
   - signed in with uncommitted files, it opens the commit dialog in `leaving`
     mode; cancelling aborts the switch.
   A `beforeunload` warning is shown while `dirty` **or** uncommitted.
5. The load overlay is a list of vault programs with last-modified times, open,
   delete and **Check GitHub**. Deleting a committed program is all-or-nothing
   and says what is at stake.

---

## 6. UI surface

Header (right-hand controls):

```html
<span id="sync-status" class="sync-status"></span>
<span id="sync-notice" class="sync-notice" role="status" aria-live="polite" hidden></span>
```

`#sync-status` belongs to `mountStatus` (it calls `replaceChildren()` on every
render); `#sync-notice` is a separate node written only by the pull/commit
status line, so the two cannot wipe each other.

Editor toolbar:

```html
<span id="file-indicator" class="file-indicator">untitled</span>
<button id="save-btn" class="toolbar-btn" aria-label="Save on this device (Ctrl+S)">
  …icon… <span id="save-count" class="toolbar-count" hidden></span>
</button>
<button id="discard-btn" class="toolbar-label-btn toolbar-discard" hidden>Discard</button>
<button id="commit-btn" class="toolbar-label-btn toolbar-commit" hidden>
  <span class="toolbar-label-text">Commit</span>
  <span id="commit-count" class="toolbar-commit-count"></span>
</button>
<button id="load-btn" class="toolbar-btn" aria-label="Open a saved program">…</button>
<button id="download-btn" class="toolbar-btn" aria-label="Download as .py file">…</button>
<button id="copy-btn" class="toolbar-btn" aria-label="Copy to clipboard">…</button>
```

Every icon-only button gains an `aria-label`; every SVG is `aria-hidden="true"`.

New containers, outside `<main>`:

```html
<div id="sync-overlay" class="overlay sync-overlay hidden">
  <div class="overlay-backdrop"></div>
  <div class="overlay-content" role="dialog" aria-modal="true"
       aria-labelledby="sync-title">
    <div class="overlay-header">
      <h2 id="sync-title">GitHub</h2>
      <button id="close-sync" class="btn btn-close" aria-label="Close GitHub">&times;</button>
    </div>
    <div class="sync-body">
      <p id="sync-pull-note" class="sync-pull-note" role="status"
         aria-live="polite" hidden></p>
      <div id="connect-panel"></div>
    </div>
  </div>
</div>
<div id="commit-root"></div>
```

The sync overlay gets a focus trap and returns focus to the control inside
`#sync-status` (which keeps its accessible name in the dot-only variant).
`mountStatus` dispatches a bubbling **`tphysics:open-sync`** event; the host
listens on `document`. Its copy names the dialog: “Open GitHub”. `recoveryHint`
uses the same name. A pure rule
`showSyncControl({ configured, status, hasIdentity })` decides visibility, so a
stored session is reachable even with an empty client id and can be tested
without a DOM.

**The commit dialog is single-program, not a file picker.** It contains:

- title **Commit to GitHub**, program name as a quiet subtitle;
- the whole-file unified diff with `+N −N`;
- banner states: unverified, pulled, conflicts;
- one required message field (“What changed, and why?”) and a **Commit** button;
- no file list, no checkboxes, no select-all, no per-file counts.

The old `role="listbox"` with checkbox options is not ported. The dialog keeps
pydle's behaviours that are not about the file list: the stale-async token guard,
`aria-busy`, the 7-second “still checking” hint, `leaving` guard mode, and the
clean/load-error/commit-error states with `recoveryHint`. It retries once through
the conflict dialog. Focus moves to the dialog heading when the ready state
paints (not into the message field, so a screen-reader user hears what changed
first); Escape closes; Tab stays inside; closing returns focus to Commit. While a
commit request is in progress the dialog says so and does not pretend it can be
abandoned; the commit finishes and reports its result.

**The conflict dialog is rendered inside `#commit-root`**, not appended to
`document.body`, so two `aria-modal` dialogs are never siblings. Focus moves into
the conflict dialog **before** the commit content is made `inert` and
`aria-hidden` (Chrome refuses `aria-hidden` while a descendant still has focus).
Generic `notify`/`confirmAction` dialogs do the same to whatever overlay is
beneath them, which means `dialog.js` is a modified module, not a verbatim copy.

The conflict choices are **“This device's version”**, **“GitHub's version”**, and
**“Delete it”** for the deleted-elsewhere case. The explanation names both
consequences:

> “You cannot compare them here. Keeping this device's version never loses
> anything: GitHub keeps the old copy in the repository's history. Using
> GitHub's version replaces the copy on this device, and that edit is not in any
> commit.”

The history sentence says **on GitHub**; the editor cannot restore a past commit
(§3).

**Program list contract** (`web/js/ui/program-list.js`):

```js
mountProgramList(element, {
  list: () => Promise<Array<{ name, updatedAt }>>,
  getCurrent: () => string | null,
  onOpen: (name) => unknown,
  onDelete: (name) => unknown,
  onCheck: (() => Promise<void>) | null,
}) -> { refresh(), setCurrent(), setNotice(text), setConflicted(names),
        setBusy(text), destroy() }
```

`element` is emptied and replaced with `.programs-list` containing
`ul.programs-items`. Rows are
`.program-item > button.program-open (span.program-name, span.program-when) +
button.program-delete`, with `.program-item.is-current`,
`.program-item.needs-decision`, `.programs-empty`, `.programs-empty-text`,
`.programs-empty-hint`, `.programs-error`, `.programs-notice`. The empty state
says “No programs on this device yet. If you have committed programs, check the
GitHub connection,” not “No programs saved”.

The load overlay also gets `role="dialog"`, `aria-modal`, a focus trap and focus
return, matching the other dialogs.

CSS: port `sync.css`, `commit.css`, `conflict.css`, `dialog.css`; add the toolbar
rules from pydle's `turtle.css` and `repl.css` (`toolbar-label-btn`, `[hidden]`,
counts, `has-uncommitted`, `has-count`); add the list rules from
`turtle-sync.css` under program names. Only `--accent-cyan` is missing from the
tphysics tokens.

**Responsive behaviour is driven by the editor pane, not just the viewport.** The
canvas can be dragged from 400 px to 1000 px, so a viewport media query alone
would overflow on a 1920 px screen with a wide canvas. `editor.js` observes
`.editor-panel` with a `ResizeObserver` and toggles a compact class; the media
queries are only the initial state. The page targets a landscape laptop/desktop
and needs roughly 1200 px for the full split editor. In compact mode:

- the file indicator truncates to about 60 px and keeps its dirty dot, with the
  full name in `title`;
- Commit becomes icon+count; Discard becomes an **undo/rotate** icon (never a
  bin, which reads as delete) with an `aria-label`; both keep the count/label in
  `aria-label`;
- the connection control becomes dot-only with its full label in `aria-label`,
  but **`#sync-notice` stays text** (truncated, never a colour-only dot), so
  “Checking GitHub…” and “Couldn't check GitHub” remain readable on the laptop
  widths a school actually uses;
- Commit and Discard each gain a small inline SVG (a commit glyph and an undo
  arrow) so the compact variants have something to show.

The dialogs remain usable on a phone, but the split editor is not a phone
layout, and the docs say so. No claim of 400 px support is made. The canvas's
inline `style.width` is untouched, which is why only the toolbar and header
collapse.

---

## 7. Storage migration

`tphysics_file_<name>` keys are imported into the vault **once**, reusing
`js/vault/legacy.js`'s `importLegacyProjects()`:

- `program-storage.js` owns `'tphysics_file_'` and passes it in; the ported
  `legacy.js` loses its pydle default and its exported constant, and
  `legacyPrefix` becomes a required option. `editor.js`'s last-resort raw listing
  (when `boot-local.js` itself fails) uses the same literal through a constant
  handed to it by `boot-local` when available, and a documented literal when it
  is not; that is the one deliberate exception to module ownership;
- normalise the old name to a slug; a name with no usable characters is recorded
  as `failed` and its key is left in place;
- a vault program that already exists is skipped and its key is left alone;
  `importLegacyProjects` does not compare contents, so no copy is deleted on a
  guess;
- a key is removed only after the vault write resolves;
- `importLegacyProjects` is extended to report whether any **write** failed. The
  flag `tphysics_migrated_v1` is set only when no write failed; a storage error
  leaves it unset so the next load retries. Unusable, empty, already-existing
  keys do not block the flag;
- never throw: a failed import must not stop the editor from starting;
- keys whose **write** failed are listed read-only in the load overlay with a
  retry action; skipped/unusable/empty keys are listed separately as “also kept
  in the old format” and are not offered as a retry target. A failed import can
  never make old work invisible.

`sync.deleteProject()` will **not** sweep legacy keys. Matching by normalised
name could delete a key the migration deliberately kept. The migration flag is
the guard instead. This removes `LEGACY_PREFIX` from `sync.js` entirely.

---

## 8. File plan

Copied and adapted from pydle (under `web/js/`):

```
config.js
vault/paths.js  vault/fs.js  vault/tokens.js  vault/legacy.js
github/http.js  github/device-flow.js  github/git-data.js
github/commit.js  github/scaffold.js
sync.js  reconcile.js  preview.js  diff.js  commit-status.js
commit-badge.js  discard-copy.js
ui/dialog.js  ui/connect.js  ui/commit.js  ui/conflict.js  ui/status.js
ui/program-list.js          (adapted from ui/turtle-drawings.js)
program-storage.js          (new: local-only, adapted from ui/turtle-storage.js)
boot-local.js               (new: vault + dialogs + list + Save/Load)
sync-boot.js                (new: GitHub layer and UI)
```

New:

```
web/editor.js               (the current inline script, no static imports)
docs/GITHUB-SYNC.md         (this document; .gitignore must unignore it)
relay/…                     (CORS relay, tphysics names)
package.json                (type: module; test script)
tests/…                     (ported and new)
.github/workflows/test.yml  (node --test on push and pull requests)
```

Changed:

```
web/index.html              (module script, toolbar, dialogs, aria-labels)
web/style.css               (tokens, toolbar, responsive rules)
web/INSTRUCTIONS.md         (Save/Commit/Discard, account and privacy notes)
web/llms.txt                (optional account note)
web/for-teachers/index.html (GitHub FAQ, data-flow sentence)
README.md                   (one line: GitHub sync optional)
.gitignore                  (replace `docs` with `docs/*` + `!docs/GITHUB-SYNC.md`;
                             ignore relay/.wrangler, node_modules)
```

`ui/dialog.js` is a **modified** port (it gains the inert-underneath rule).
`github/device-flow.js` is modified to carry the HTTP status so a token-endpoint
403/429 becomes `busy` instead of `auth`, and `asSyncError` learns that mapping.
`commit.css` is used with a single-program variant that does **not** apply the
two-pane `commit-main` grid; it reuses the compact overlay shell and the diff
pane full width.

Not touched: `web/worker.js`, `web/modules/**`, `tphysics.py`, `examples/**`,
`og/**`. The deploy workflow is not changed; `docs/` and `relay/` are not in the
Pages artifact (`web/`).

---

## 9. Owner setup (after this change)

1. Create a GitHub OAuth App **named `tphysics`** with homepage
   `https://tphysics.uk`; tick **Enable Device Flow**; copy the client id. You do
   not need to change the token-expiry setting: `offline_access` returns a
   refresh token even if the app is configured for non-expiring tokens.
2. Deploy `relay/` to Cloudflare as a Custom Domain, e.g. `auth.tphysics.uk`,
   with `ALLOWED_ORIGINS=https://tphysics.uk,http://localhost:8080` (add the
   local origin while testing with `serve.py`) and `CLIENT_ID=<id>`. Do not use
   a `workers.dev` hostname; school filters block them.
3. Set `clientId` and `shimBase` in `web/js/config.js`.
4. Push to `master` to deploy the site.

A fork needs **its own OAuth App and its own relay**; pointing at
`auth.tphysics.uk` fails the origin allowlist and the client-id pin, by design.
Until step 3, the editor behaves as today, minus `localStorage` (files are in the
vault, migrated automatically).

---

## 10. Security, privacy and claims

**What is true and kept:**

- The token lives in this origin's IndexedDB (`auth` store), never in
  `localStorage`; “Forget this device” clears it.
- The token is sent to `api.github.com`. During sign-in the browser sends the
  device code to the relay and receives the token from it; during refresh it
  sends the refresh token through the relay. Either way the relay forwards to
  `github.com`, and that third hop is stated for teachers.
- The relay stores nothing, holds no secret, and does not log bodies; it sees
  tokens in transit, by necessity.
- Remote strings are rendered with `textContent`, never `innerHTML`; the
  verification and repository links are allowlisted.
- Errors are logged without tokens; a token is never passed to a logger.

**Scope and consent.** `repo` is GitHub's “Full control of private
repositories”. The panel must say:

> “GitHub will ask you to allow read and write access to all your repositories.
> This editor only uses the one repository it creates, but the permission GitHub
> gives is wider than that. If you would rather not, everything still works
> without signing in.”

The old “small amount of access” and “does not read your other repositories”
lines are removed as misleading.

**Shared devices and under-13s.** The vault is per-origin, not per-user: the load
list shows every previous student's program names and dates. “Forget this
device” is local-only, does not revoke the OAuth grant, and does not delete
programs. The copy says both, and Help/for-teachers advise Download-then-Delete
or a private window on shared machines. GitHub accounts are 13+; sync is
optional, no feature requires it, and under-13s use the editor without it. The
age note appears in the panel before sign-in, in Help and on the for-teachers
page.

**Data flow.** Signing in sends the GitHub login, program names, program source
and commit messages to GitHub (a US processor); the relay sees the token in
transit. The repository lives in the student's personal account, not a
school-managed account, so the school cannot administer, see or retrieve it. The
for-teachers FAQ says this in one sentence.

**Phishing.** The device flow is phishable by design. The relay's origin
allowlist and client-id pin stop a third-party page starting a flow; the only
user-side defence is the warning “Never type a code someone else gives you,”
which is given more prominence than a quiet meta line.

**Claims we will not make:**

- not a backup, and not “never lose work”;
- not background sync: only Commit publishes program content (deleting a
  committed program publishes a deletion); only pull/manual Check, connect,
  preview and discard fetch;
- not a merge tool: conflicts are a choice between whole copies, no compare view;
- not history restore: commits are visible on GitHub, not restorable here;
- not a narrow permission: `repo` is full control of private repositories;
- not revocation: “Forget this device” is local-only;
- not school-managed: the repository is in the student's personal account;
- not for under-13s to sign in;
- not anonymous: login, names, source and messages go to GitHub;
- not available on networks blocking github.com, api.github.com or the relay;
- not encrypted beyond HTTPS, and not secret from GitHub;
- not a teacher dashboard, roster, Classroom integration or org/SSO support.

**Overclaims to remove from ported copy:** “your work is saved in your GitHub
repository” (only commits are), “saves a copy of every project” (only committed
ones), “a version you can return to later” (no restore UI), the scaffold README's
“Export downloads the full history” (no such feature). The scaffold README is
rewritten.

---

## 11. Testing plan

Node 18+ from the repository root:

```
node --test tests/
```

Tests live at the repository root and import `../web/js/...`, so they are not
published.

Ported suites: paths, reconcile, preview (the legacy string-as-content case is
dropped; a snapshot path without content is `before-missing`), diff,
commit-status, commit-badge (anchors rewritten), discard-copy (strings updated
with the program-level wording), http, git-data, commit (retry on 422),
commit-flow (sign-in → edit → preview → commit → preview, against the fake
GitHub), vault names, snapshot rename, legacy import, references (rewritten for
`web/js` and the three host modules), module integrity (rewritten).

`tests/helpers/crypto.js` shims `globalThis.crypto` from `node:crypto` once, for
every suite that reaches `sync`/`commit`; Node 18 does not expose it globally to
ES modules.

Added:

- **local persistence without sync**: `program-storage` saves/lists/reads and
  migrates with no `sync.js` imported;
- **migration**: existing program skipped and key retained; unusable/empty key
  kept; failed write leaves the key and leaves the flag unset; clean pass sets
  the flag; legacy fallback lists remaining keys;
- **constants**: repo name, marker, vault `work` root, repo `work/` root, both
  database names;
- **config**: a pure `showSyncControl({ configured, status, hasIdentity })` rule;
  a stored session still shows the control when unconfigured;
- **seam**: `web/editor.js` has no static import of the sync layer, assigns
  `window.editor` before either import, catches both, and `mountSync` registers
  `commit` and upgrades `confirmLeave`;
- **marker**: adopts empty, marker-bearing and scaffold-only roots; refuses a
  foreign root; 403 is not turned into destructive advice;
- **snapshot content (blocker)**: pull a project → edit → preview shows the real
  prior text, not a hash → discard restores that text → commit would publish it;
  a bare hash in `before` is refused;
- **delete**: committed + offline refuses and keeps the program; remote failure
  keeps it; never-committed deletes locally; success removes both and any stale
  remote path; the sync-absent local layer refuses a committed program too;
- **pull trigger**: the pure rule in `pull-trigger.js` covers offline at boot →
  online pulls once, success remembered per workspace, failure clearing the
  flag, sign-out/workspace reset, and no pull without a workspace; two rapid
  triggers share one in-flight pull;
- **refresh policy**: the pure rule in `refresh-policy.js` keeps a session on a
  network/relay failure and signs out only on a rejected refresh token;
- **refresh**: network failure keeps the token and reports `offline`; a
  `bad_refresh_token` reloads the record and retries once before signing out;
- **pull results**: applied/conflict/failure are surfaced on `#sync-status` and
  mirrored on the list, not only in the hidden overlay.

Browser checks use system Chromium, not Playwright:

```
chromium --headless=new --virtual-time-budget=4000 --dump-dom <url>
```

`--virtual-time-budget` is required, and the harness sets
`data-smoke="ok"` only after mounting; the check exits non-zero if it is absent.
It proves the single-program commit dialog renders against a fake `Sync`; it does
not load the vault, `boot-local.js` or OPFS. Focus/ARIA, stacked-dialog behaviour
and the real storage backends are a manual keyboard/browser pass, because
`--dump-dom` cannot see them.

Manual/OG checks after phase 2a:

- `og/capture.py` still drives the editor (`#run-btn`, `editor.setValue`), once
  Playwright is installed from `og/requirements.txt` or by hand;
- Save prompts once, writes the vault, and reloads after a refresh;
- with the sync module blocked, Save/Load still work and Run is unaffected;
- with no client id, no Connect control appears (unless a session is stored);
- Ctrl+S inside the commit dialog does not save behind it; Ctrl+Enter does not
  run; arrows do not move a player;
- keyboard-only commit and conflict flows, including focus return;
- on a second profile, signing in pulls a program committed on the first.

`.github/workflows/test.yml` runs the Node suite on every push and pull request.

---

## 12. Risks and mitigations

| Risk | Mitigation |
|---|---|
| A bad sync import kills the editor | `editor.js` has no static imports; local persistence loads before sync; both guarded |
| Local Save/Load breaks when GitHub does | `boot-local.js` has no sync import |
| A committed program never appears on another device | Pull on the connected transition, plus manual Check GitHub |
| A failed remote delete resurrects a program | Delete is all-or-nothing when committed |
| A pulled file's snapshot records a hash as content | `preflight` stores `{hash, content}`; `discard` refuses unknown `before` |
| Two tabs rotate the same refresh token | Reload the token record and retry once before signing out |
| A class exceeds 50 device codes per hour | Map 403/429 to the busy copy; stagger sign-in |
| A failed import hides old saves | Flag only on clean pass; read-only legacy section and retry |
| Save-as overwrites a migrated program | Preloaded name set, synchronous validation |
| OPFS unavailable | IndexedDB fallback; legacy keys remain visible |
| Scope copy misleads | Consent copy states the real `repo` permission |
| Two modal dialogs | Conflict inside `#commit-root`; lower overlays inert |
| Shared-device privacy | Documented; Forget does not delete programs; teacher guidance |
| Unconfigured OAuth strands a token | Control still shown when a session exists |
| Keyboard handlers leak | `anyDialogOpen()` plus explicit stop before Commit/Discard |
| Toolbar/header overflow | Responsive collapse; supported width stated |
| Pages caching | Up to ~10 minutes; version a module URL if a deploy needs it |
| Tests never run | Separate test workflow |

---

## 13. Implementation phases

Each phase is a commit, and the tree works after each.

1. **Core** — create `web/js/…`, port config/vault/github/sync with tphysics
   constants; add `package.json`, ported tests and the test workflow.
2. **a. Behaviour-neutral seam** — move the inline script to `web/editor.js`
   with no static imports and no behaviour change; assign `window.editor`; check
   CodeMirror and `og/capture.py`.
   **b. Local persistence** — `program-storage.js`, `boot-local.js`, migration,
   Save/Load/list through the vault, legacy fallback.
3. **Program list and toolbar** — `program-list.js`, counts, commit/discard
   buttons, responsive rules, `setCurrent()` wiring.
4. **GitHub layer** — `sync-boot.js`, status/connect dialogs, single-program
   commit dialog, conflict dialog, pull trigger and manual Check, delete,
   keyboard guards.
5. **Styling, copy and docs** — port the sheets, rewrite the false claims,
   update INSTRUCTIONS/for-teachers/llms/README, `relay/`, `.gitignore`.
6. **Final review and verification** — code review, test review, browser smoke,
   keyboard pass, then push the branch.

---

## 14. Copy changes that are not optional

| Where | Current | Must become |
|---|---|---|
| connect panel | “a small amount of access” | real `repo` permission, as in §10 |
| connect panel | “does not read your other repositories” | permission is wider; app uses only its repo |
| sign-in error | network failure → “sign in again” | “Could not reach the sign-in service. Your school network may block it. Everything else still works.” |
| code screen | no escape from a blocked github.com | “Can't open GitHub?” cancels with an explanation |
| app-name check | “Check that pydle is the name” | App is named `tphysics`; copy says so |
| age note | one line deep in the dialog | before sign-in, Help, for-teachers; “ask a teacher or parent” |
| Forget this device | only local sign-out implied | does not revoke the grant; does not delete programs; revocation URL |
| repo creation | “There is no repository called …” | add the marker-mismatch refusal and rename advice |
| commit dialog | “Save to GitHub”, “Save 1 file” | “Commit to GitHub”, “Commit” |
| guard | “Save them before you go” | “Commit them before you go” |
| commit help | “a version you can return to later” | “You can see every commit on GitHub.” |
| conflict | “Keep mine” | “This device's version”; add both consequence sentences and “Delete it” |
| discard | file-level wording | program-level wording, named program; verified vs “GitHub was not checked” |
| delete | generic | the three variants in §5.2 |
| save status | “Saved: name” | “Saved on this device: name” |
| save failure | none | “Could not save … Download or Copy it before trying again.” |
| name prompt hint | “hyphens, my drawing becomes my-drawing” | “my game (or my-game) becomes my_game; it is also the folder in GitHub” |
| indicator title | “Saved in browser only” | “name — saved on this device · not in GitHub yet” |
| scaffold README | pydle + Export | tphysics, no Export claim |
| empty list | “No drawings saved yet” | “No programs on this device yet…” |
| load subtitle | “(browser storage only)” | “(on this device)” |
| README button | “Failed to load README” | “Failed to load the instructions” |
| Help | Save/Load only | Save, Commit, Discard, account/privacy notes |
| llms.txt / JSON-LD | “no account” | “no account needed to run; GitHub sync optional” |
| for-teachers | no GitHub FAQ | optional account, 13+, personal repo, what leaves the device, filters |

---

## 15. Open questions for the final review

1. Is the single-program commit dialog a faithful-enough port, or does removing
   the file list lose a behaviour worth keeping for future multi-file programs?
2. Is the responsive collapse plan implementable with the fixed 56 px header and
   the 820 px canvas, or should the connection control move into the editor
   toolbar at all widths?
3. Is the read-only legacy fallback worth the UI, or is a one-line warning above
   the list enough?

---

## 16. Review resolutions

### 16.1 Revision 2 (first architecture review)

| Finding | Resolution |
|---|---|
| B1 no `pull()` | Status-transition pull + manual Check |
| B2 `legacy.js` missing | Added to §2 and §8 |
| B3 legacy prefix / sweep | Single owner; sweep removed |
| B4 marker claim | Marker/empty/scaffold adoption rule |
| H1 static imports fatal | No-static-import editor; guarded imports |
| H2 event unnamed | `tphysics:open-sync` |
| H3 unsaved commit | Commit hidden until saved |
| H4 `KIND_ROOTS` | Both constants pinned |
| H5 discard buffer | Reload/clear after discard |
| H6 keyboard guards | `anyDialogOpen()` + stop |
| H7 list contract/CSS | Full contract and classes |
| H8 tests | Node + Chromium harness + CI |
| H9 phase size | Split phases |
| M1–M11 | Has-uncommitted, save-as guard, delete copy, pull wording, docs ignore, CI, refresh, hidden CSS, copy table, startup order, browser-only note |
| LOW | DB names, cache wording, addons, tokens, dead keys, `busy`, header, gitignore, no-account, message required |

### 16.2 Revision 3 (second architecture review)

| Finding | Resolution |
|---|---|
| H-N1 host output-only | `registerActions` two-way |
| H-N2 marker dead end/403 | Adoption rule + 403 handling |
| H-N3 pull misses sign-in | Status-transition trigger |
| M-N1 failed pull downgrades | `quiet` pull |
| M-N2 flag after failed writes | Flag only on clean pass |
| M-N3 identical-copy test | Removed; skip retains key |
| M-N4 list classes | Complete |
| M-N5 dump vacuous | Virtual time + sentinel |
| M-N6 async validate | Preload names |
| M-N7 unawaited mount | Awaited and caught |
| M-N8 2b needs Sync | Local persistence ships before sync |
| L-N1…L-N8 | `syncUnavailable`, `docs/*`, `offline_access`, one prefix owner, delete qualification, dialog ARIA, subscribe early, tooltip ownership |

### 16.3 Revision 4 (product/security review)

| Finding | Resolution |
|---|---|
| Scope copy false | §10 and copy table: real `repo` permission |
| Delete undone by pull | §5.2: all-or-nothing when committed |
| Pull misses in-session sign-in | §5.5: status transition + manual Check |
| Save/Load depend on sync | §5.4: `boot-local.js` loads first |
| Old saves invisible if vault fails | §5.1/§7: read-only legacy section and retry |
| Offline shown as signed out | `doConnect` `offline` state when tokens+workspace |
| Expired token keeps badge | Badge uses status + workspace; commit explains |
| Sign-in network error loop | `errorPlan` order and specific copy |
| Blocked github.com dead end | “Can't open GitHub?” escape |
| App-name assertion | App named `tphysics`; copy says so |
| Age notice placement | §10: before sign-in, Help, for-teachers |
| Forget-device gaps | §10: no revocation, programs remain, shared-device advice |
| Repo-refusal copy | §14 |
| Commit/Save mental model | Commit everywhere in the GitHub path |
| Single-file dialog noise | §6: single-program dialog, no listbox |
| Invalid ARIA | listbox removed |
| Discard copy/offline | Program wording; works offline with snapshot |
| Delete uncommitted warning | §5.2 |
| Conflict labels/compare | §6 |
| Pull invisible/no retry | §5.5: list notices + Check |
| Empty state lies | §6 |
| Scope/consent, shared device, data flow, phishing, logging | §10 |
| Scaffold README Export | Rewritten in §5.2 |
| Two modal dialogs | §6: conflict inside `#commit-root`, inert |
| Sync overlay modal trap | §6: focus trap and return |
| `beforeunload` misses dirty | §5.6: dirty or uncommitted |
| Icon aria-labels | §6 |
| Commit focus order | §6: focus heading after load |
| Load overlay shell | §6: proper dialog |
| Header/toolbar overflow | §6: responsive collapse, stated width |
| Worker/ naming | Renamed `relay/` |
| Overclaims list | §10 |
| Docs updates | §8 and §14 |

### 16.4 Revision 5 (final architecture + product reviews)

| Finding | Resolution |
|---|---|
| B1 pulled file's snapshot is a hash; discard writes it into `main.py` | §5.2: `preflight` stores `{hash, content}`, `snapshotContents` accepts only `{content}`, `discard` refuses unknown `before`; exact probe becomes a test |
| H1 `local` undefined; upgrade recursion | §5.4: `mountLocal` return shape, merging `registerActions`, capture-before-replace, `runAction` at click time |
| H2 sync-absent local delete resurrects a committed program | §5.1/§5.2: `program-storage.committed()`; local delete refuses; test with sync blocked |
| H3 `offline` is never produced | §5.3: `doConnect` sets `offline` on non-auth failure with token + workspace |
| M1 `pull` signature/guard | §5.2: listed as modified; shared in-flight promise |
| M2 pull flag never resets | §5.5: per-workspace success; reset on sign-out/workspace change |
| M3 unverified discard wording/deletion | §5.2/§5.6: “compared with the last commit on this device”; never delete a known path unverified |
| M4 merge semantics | §5.4 |
| M5 responsive contradictions | §6: ResizeObserver, Discard undo icon, dirty dot retained |
| M6 conflict delete label | §6: “Delete it” kept |
| M7 discard copy vs tests | §14/§11: program-level strings and tests updated together |
| M8 `dialog.js` modified | §8 |
| M9 pure visibility rule | §6: `showSyncControl({configured,status,hasIdentity})` |
| M10 commit dialog carry-list/focus | §6 |
| LOW: commit-only wording, claims, no error gutter, indicator title, Node crypto shim, file count, localhost origin, boot-local failure fallback, single-pane CSS, inline canvas width | §5.2/§5.4/§6/§9/§10/§11 |
| Product H1 pull on offline / flag reset | §5.5 |
| Product H2 pull state invisible | §5.5: `#sync-status` + list mirror |
| Product H3 refresh vs auth | §5.3 |
| Product H4 conflict warning both ways | §6 |
| Product M1–M14 | §5.2/§5.3/§5.4/§5.6/§6/§9/§11/§14 |
| Product LOW items | §1, §5.6, §6, §9, §10, §14 |

### 16.5 Revision 6 (final confirmation nits)

| Finding | Resolution |
|---|---|
| `preflight` seeds `nextFiles` from hashes, flattening untouched programs | §5.2: carry stored entries with content; extend the probe to an untouched program |
| Delete upgrade could wrap a refusing local handler | §5.4: `deleteProgram` replaced; `confirmLeave` wrapped sync-first |
| Pull notice would fight `mountStatus` over `#sync-status` | §6/§5.5: separate `#sync-notice`, `aria-live`, text in compact mode |
| Duplicate `const actions` | Removed |
| `mountLocal` returns stale actions | Returns `{ programs, list, refreshList, flush, confirmLeave, deleteProgram, legacy }`; `runAction` live; unregistered action shows a notice |
| `committed()` true for an empty snapshot | Requires at least one file |
| Preview legacy string-as-content test | Dropped; no-content path is `before-missing` |
| Token-endpoint busy mapping claimed only | `device-flow.js` carries status; `asSyncError` maps 403/429 to `busy` |
| Node 18 `crypto` shim unstated | `tests/helpers/crypto.js` |
| Test rule names diverged | `showSyncControl({configured,status,hasIdentity})` |
| Discard copy/test drift | Program wording and tests updated together |
| Copy nits: “as well”, “keep it on this device”, Escape wording, relay token direction, “no program text”, token setting, indicator title, prefix ownership, Commit/Discard icons | §1, §5.2, §5.3, §5.4, §6, §7, §9, §10, §14 |
