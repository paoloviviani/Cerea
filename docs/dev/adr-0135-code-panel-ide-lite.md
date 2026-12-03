# ADR 0135 (draft): the /code panel gets IDE-lite comfort for people used to VS Code, without becoming an IDE (extends ADR 0090)

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0135-code-panel-ide-lite.md` by the owner.
  Owner decision of 2026-12-03 (backlog C220). Part 1 (search and live refresh) is built with this ADR; parts 2 and 3 follow it.
- Extends: 0090 (files and a terminal on the owned machine agent, each behind a double veto). Nothing here loosens 0090's
  gates, confinement or redaction.
- Related: 0089 (galopin and its wire protocol), 0106 (the chat drives agent sessions), 0109 (the permission model).
- Wire spec: Cerea `agent/PROTOCOL.md` §9.3 (`files.find`, `files.grep`, `files.watch`, `files.unwatch`), §9.5 (`files.changed`), §9.6.

## Context

The /code panel is chat-first and phone-friendly: a transcript, a composer, and a Files pane next to it. Users who come from
VS Code plus Claude Code (or any agent in an editor) miss four things when they sit down at it: finding a file or a line
without clicking through the tree; seeing what the agent just changed without pressing refresh; reviewing what a turn
changed and keeping or reverting it; and the small comforts of an editor. The panel must not answer by becoming an IDE: no
debugger, no extensions, no language servers, no second window of tooling to maintain. The chat stays the centre; the files
area gets sharper.

## Decision

Track 1 is four parts, built in this order, each behind the same double veto and the same deny list as `files.read` (0090).

### 1. Search (part 1, built with this ADR)

- **Quick open** (`files.find`) and **search in files** (`files.grep`) are machine ops, answered by galopin in pure Go. No
  ripgrep dependency: the packaging ships none, and the binary stays one file.
- **What is searchable** is what git would show: in a git work tree `git ls-files -co --exclude-standard` (tracked plus
  untracked, every `.gitignore` honoured as git honours it), elsewhere a bounded walk that reads each `.gitignore`.
  Never searched or returned: `.git`, symlinks, non-regular files, binary files, files over 1 MiB, and anything on the
  machine's deny list (a file, or a file inside a folder that matches). The `files` policy off refuses both ops. The search
  is a read like `files.read`: it adds no path to content outside the workspace, and every read goes through `os.Root`.
- **Limits** are the protocol's: 5 s machine-side (partial results come back marked `truncated`, 10 s in Cerea), 50 000
  files, 200 / 1000 results, 512 characters of a line. Patterns are RE2, so a pattern cannot run away.
- **UI**: a search button and Ctrl/⌘+P (Go to file) and Ctrl/⌘+Shift+F (Search in files) open a sheet over the Files pane (so
  the phone gets the same thing, full width). Hits are grouped by file and a click opens the file at the line. A galopin
  without the `fileSearch` capability still shows the button, which says "Update galopin on this computer to search."
- **Audit and privacy**: refusals are audited like other file refusals; a query is never written to the audit trail, and
  results are `no-store` because they are file content.

### 2. Live refresh (part 1, built with this ADR)

- **`files.watch` / `files.unwatch`** hold a 60 s lease on folders (fsnotify, not recursive: the pane names the folders it
  shows). galopin sends the debounced `files.changed` notice the protocol already defined (§9.5). Paths of denied files and
  `.git` are never announced. Leases end with their TTL, with the link, and with galopin; one shared watcher exists only
  while a lease does, and nothing ticks (energy rules, `docs/dev/energy.md`).
- **Cerea relays it** as one server-sent stream per open pane (`files-events`), which renews the lease while the browser is
  connected and ends it when the browser leaves. The notices are lossy and unsequenced by design (§9.5), so this stream does
  **not** carry the agent stream's epoch/seq cursor: a reconnect re-lists what the pane shows. The browser holds it only
  while the pane is visible and the tab is shown, and reconnects with a backoff that never polls.
- **The pane** lists the changed folders again, and treats the open file by its revision: unchanged revision (its own save)
  does nothing, a file without unsaved edits is re-read, and a file with unsaved edits that changed on disk is a question,
  **Keep mine** (the next save goes over the new version) or **Load theirs** (the edits are dropped). Nothing is read over
  edits and nothing is saved over the agent's change without that answer. This reuses the existing revision and `conflict`
  logic of `files.write`.

### 3. Review of the agent's changes (part 2, built in parallel on `feat/code-change-review`)

A turn's changes are shown per turn and per file, with **keep** or **revert** for a file or a hunk, and **Ask about this**
on a selection (the selection goes into the composer as a quoted reference). It builds on the session's diff and the
checkout's revert that already exist, and it is a view over what the agent did, not a second editor. This ADR records the
decision; the part carries its own protocol notes if it needs any. A revert is a write like any other: it needs `fileWrite`,
respects the deny list and the root, and is audited.

### 4. Editor comfort and a small git panel (later)

Tabs for open files, an unsaved marker on a tab, find and replace in the open file, go to line. Then a small git panel over
`files.status`: branch, changed files, stage and commit, never merge or rebase tooling. These are CodeMirror features and
thin wrappers over `git`; each is its own PR and checks for a phone layout first.

### Out of scope

A debugger, extensions or plugins, full language servers (completion, diagnostics, go-to-definition across files), a
remote file system mount, and any new path to content outside the workspace. If a later request needs one of these it needs
its own ADR.

## Security

- The same policy as `files.read`, in the same two places: Cerea checks `files: off` and the capability before it forwards,
  galopin checks again. The same default deny list and `fileDeny` apply to every result, name or content.
- No new path for content outside the workspace: no symlink is followed (search skips them, a watch refuses a path with one),
  every read goes through `os.Root`, and `.git` is never reached.
- A watch is a name-only channel: a notice carries paths, never content, and omits what the deny list hides, so a hidden
  file's existence is not announced either.
- The deny list stays what 0090 says it is: it keeps secrets off screens and out of logs, not a boundary against the agent or
  a terminal.
- Resource limits keep the machine calm: a search is bounded in time, files and bytes, a machine has at most 16 leases and
  256 watched folders, and a lease that is not renewed disappears.

## Consequences

- A new capability pair, `fileSearch` and `fileWatch`, in `hello.machine.capabilities`. Old Cerea with new galopin: the keys
  are carried through and ignored, nothing changes. New Cerea with old galopin: the search controls say to update galopin, and
  the Files pane keeps its refresh button and its refresh at each turn.
- galopin gains one dependency, `github.com/fsnotify/fsnotify` (BSD-3-Clause), listed in `THIRD_PARTY_LICENSES`.
- The release note says that search and live refresh need the galopin update.
- Each later part in Track 1 follows this ADR; one that needs a protocol change adds it to §9 as an optional, advertised
  capability, as here.
