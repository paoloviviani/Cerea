# Browser use (ADR 0144, ADR 0116)

The chat model drives the browser itself. A computer offers Microsoft's Playwright MCP as the managed
local connector `cerea-playwright` (the desktop app, through galopin's `browser setup` / `enable`, or
the browser extension; the Resources connector list shows it as "Browser · on <computer>"), and every
call to it passes Cerea's gate before it is sent. galopin runs no browser of its own. Off unless `CHAT_BROWSER_ENABLED` is exactly `true` for the extension card, its download
(`/api/v2/browser-extension/download`, `extension/` zipped from the server bundle) and the
health probe; the engine itself has no deployment switch. User docs in `docs/browser-use.md`.

**Retired (ADR 0144, decision 8):** the `browse` tool, its sub-agent loop (`loop.ts`), the
`cerea-browser` runtime package galopin embedded (`agent/internal/browserrt`), the desktop app's own
runtime for the chat in its window (ADR 0122: the window channel, the window ticket endpoint and the app's
`windowBrowser.ts`), the `browser.key` machine
call and its sealed per-device key, and the browse-only admin settings (model and budgets). `git log` before
the "Retire browse" merge has them. What stays of them, and why:

- **`contract.ts`**: the action and snapshot types the gate maps Playwright calls onto, and the file-transfer
  types. `isBrowserServer` keeps a retired `cerea-browser` entry out of the connector list.
- **`classifier.ts`, `policy.ts`, `siteRules.ts`, `siteScope.ts`, `sanitize.ts`**: the rules (ADR 0131). Read and
  input run, a commit asks even under always-allow, a deny-listed site refuses everything, an allow-listed one
  lets commits through, an unattended run refuses commits, unknown elements are commits (fail closed).
- **`approvals.ts`**: the card waits in process, as a durable `mcpElicitations` row the answer endpoint
  and the Needs-you inbox (`/api/v2/browse/approvals`) both read. A restart mid-wait ends the call.
- **`kept.ts`**: "Allow on this site for this chat". **`settings.ts`**: the site lists and the file limit.
- **`downloads.ts`, `fileTransfer.ts`, `byteBudget.ts`, `lease.ts`, `fakeRuntime.ts`**: the file path and the lease
  the Playwright downloads use, and the fake runtime their tests drive (`fileTransfer.spec.ts`, `downloads*.spec.ts`).
- **Old conversations** still render their `browse` steps (`MessageBrowseUpdate`, `BrowseCard.svelte`,
  `exportToolTimeline.ts`); the tool name `browse` stays reserved (`BROWSE_TOOL_NAME`) so it is never a
  connector's.
- **`browser-runtime/`** is no longer shipped. It stays in the repository only as the driver and the fixture
  pages of the desktop app's bridge smoke tests (`desktop/scripts/smoke.mjs`); porting them to Playwright MCP
  and deleting it is a follow-up.

## The child's working directory

Playwright MCP allows file access under `--output-dir` **and under its own working directory**, which
would be galopin's (possibly `$HOME`). galopin therefore starts the child with its working directory set to
`<state>/browser/playwright-out`: the entry carries `"cwd"` in `mcp.json`, and `browser mcp-launch`
changes directory before it execs (`browser_playwright_test.go` asserts both). The output folder is the only
root; uploads reach the page only as a staged copy inside it (`stage/<id>/`, `browser.stage`, `browser.stageShared`).

## Open browser (C109, restored on Playwright)

`src/lib/server/browser/open.ts`: the user's own action, so no gate card. Cerea calls the computer's managed
Playwright server (`machine://` url, `cerea-playwright`) with `browser_tabs {action: "new"}` and then
`browser_navigate {url}` (a bare host gets `https://`; the deny list is checked first). It takes the computer's
lease first and refuses with `busyMessage` while a task holds it. `availability.ts` lists the computers whose
`cerea-playwright` is ready. A galopin not yet updated may still run a browser with no window: it writes "the
browser runs without a window" in the entry's description (`HEADLESS_MARKER`), and Open browser then answers
"This computer's browser runs without a window." and opens nothing. Endpoints `/api/v2/browser/{computers,open,default}`, the composer's `OpenBrowserModal`
and the card in Local connectors; `browserDefault` on the device row picks which computer the list shows first
(`machineChoice.ts`), `Conversation.browserDeviceId` remembers the chat's last one. The gate learns nothing from
these calls; its refs are forgotten on the page change as usual.

## Computers set up by an older galopin

galopin no longer runs a browser of its own. At start and on every reload of `mcp.json` it removes a
`cerea-playwright` entry that is not the desktop app's (`mcp-launch --connect-file`) and any
`cerea-browser` entry, when galopin wrote it (the description says "managed by 'galopin browser'",
as every release wrote, or its arguments point into `<state>/browser`), then `browser/ms-playwright`,
`browser/runtime`, the retired runtime's key and `browser.json` (`agent/browser_retire.go`). A server
the user wrote under one of the two names stays in the file; it is only not offered, with one log line.
`browser/playwright-mcp` and `playwright.json` are never deleted here: the app's `setup` runs beside
`galopin run`. `galopin browser disable` removes them when no connect file is recorded. In a cloud
environment (`GALOPIN_HOSTED`), or where `PLAYWRIGHT_BROWSERS_PATH` points at it, `ms-playwright`
stays: agents keep browsers there. Every edit of `mcp.json` holds a lock on its directory from read
to write, and the removal is decided on the bytes being edited. The profiles
(`browser/playwright-profile`, `browser/profile`) hold sign-ins and are only deleted by
`galopin browser disable --remove-profile`. A read-only or unparseable file is left as it is, its
software too, and the hub does not offer the entry (`mcpconn.Config.Hide`). `setup` and `enable`
need the app's connect file, given or recorded in `playwright.json`, and otherwise say so.
`--engine playwright` is still accepted and does nothing (older desktop apps pass it); any other value
fails. A computer whose galopin is older than this keeps its entry: a standalone `cerea-playwright`
goes on working behind the gate, unsupported, and a `cerea-browser` one is neither a browser nor a
connector.

The published `/api/v3` keeps `browserReason` (always null). `headless` and the `browser_headless`
problem code come only from a computer whose galopin is not yet updated (the server is upgraded first).

## The Playwright gate (ADR 0144)

Code: `src/lib/server/browser/playwrightGate.ts`; hook: `toolInvocation.ts` (the `cerea-playwright`
server is skipped by `approvalTargetFor` and gated in the dispatch). The managed server has no hook
of its own, so every call to it is judged in Cerea before `tools/call`:

- **What it knows.** Per conversation and machine, from results only: ref to role, name and `/url`
  (the `browser_snapshot` YAML and `browser_find`), the `Page URL:` line, the open tabs, the dialog,
  the focused field. Acting results link the snapshot file instead of printing it (0.0.87's
  default), with a small `### Snapshot changes since rN` diff: the gate applies the diff (removed
  refs out, added refs in, `[active]` is the focus), forgets every ref when the page address changes
  with no snapshot, and for any ref it does not know takes role and name from its own fact read (an
  unreadable element asks). Frame refs (`f1e12`) are refs like any other. Calls to one browser run one at a time.
- **Element facts** (form, method, action host, submit, download, contenteditable, search) come from
  the gate's own `browser_evaluate` on the target, never from the model's `element` text. Its
  `FACTS_FUNCTION` lifts the target to its control, names it by the snapshot's name plus the page's
  own label and text (never a field's value), and a failed read is `metaUnknown` (a commit). These
  calls are not gated and never reach the transcript. It does not use the page's `Element`,
  `Document` or `Node` globals (libraries replace them): getters and methods are looked up on the
  node's own prototype chain. A page that patches its own prototypes can lie to them; the machine's
  `allowedTools` is the only runtime-side limit.
- **What a click lands on.** The facts follow the point Playwright clicks: the element is scrolled into
  view, its boxes are cut to the window, and the middle of the first with any area is taken. An
  inline element's boxes are those of its contents, one by one (text runs, blocks, a shadow root's or a
  slot's children), and its own box only when it holds nothing. The
  submit control is looked for from what is drawn there, else from the innermost link, control or
  label inside whose box holds that point. When the target has no `href` of its own, the nearest `a`
  between that point and the target gives the address, its host, `download` and nothing else. A
  `data-method` or `data-turbo-method` of `post`, `put`, `patch` or `delete` on the nearest `a` or
  `button` counts as a submit (`dataMethod`). An SVG link's `xlink:href` is read too. A link's host is
  read from its resolved address (`linkDomain`); an address too long to carry is cut, and a digest of
  the whole one (`linkPrint`, `actionPrint`, `documentPrint`) is what the recheck compares, with no
  "Allow again in this task".
- **An element that is not there never asks** (ADR 0131, amended). When the fact read is answered with
  "Ref … not found", a selector that matches nothing or several elements, or an open dialog
  (`NOT_THERE`), the action would get the same answer, so the call is refused with Cerea's own words
  (the browser's quote the page) and the assistant takes a new snapshot. A page renumbers its elements
  when a pop-up hides the rest of it, so old refs are common. Any other failed read still asks.
- **A key press** that acts (Enter, Space) is judged by the field the page says has the focus
  (`FOCUS_FACTS_FUNCTION`), when it is a place to type. Anything else (a button, a frame, a custom
  element) goes by the focus the gate remembers from the last result, whose names come from the
  snapshot; with neither, it asks.
- **Clicks that do nothing by themselves** (`clickOnly`) run whatever the name says: the cursor in a
  native field or an editor, opening a list (`role=combobox` with a popup), a tab in a tab list, and one
  half of a counter ("Remove adult", a number, "Add adult", nothing else, and only for what a booking
  counts: `COUNTED`). Not when it submits a form, sits inside another control or holds one, or is a
  read-only or `onclick` field: its name decides then. Enter on a list that takes no typing asks. Enter on a suggestion the field marks as highlighted
  (`picksOption`) is judged by the suggestion's name; in a form, or when the suggestion holds a
  link, it still asks.
- **What the call's arguments add.** `browser_click` with `Alt` on a link is a `download`.
  `browser_navigate` and `browser_tabs new` take an address with no scheme, which Cerea completes as
  the pinned @playwright/mcp does (`navigationAddress`; `checkUrlAndNavigate` there) before the deny
  list, the card and the digest see it. Keep the two the same when the pin moves.
- **Decision.** The call becomes a `BrowserAction` and `classifyAction` and `decide` run unchanged,
  with `browserSettings().rules` and `ceilingOf(policy)`. What has no `BrowserAction` (script, drag,
  dialog, upload by path, closing a tab) goes straight to `decide` with the reasons `script`,
  `drag`, `dialog`, `upload`, `user-tab`. A refusal is an ordinary tool error, never a stopped turn.
- **Asking** is `createElicitationApprover` (the card waits in process, like a sub-agent's), with a
  `browser_take_screenshot` of the target. "Allow on this site for this chat" is offered for the
  model's own scripts (`<origin>|script`) and kept in `kept.ts` (a field per conversation on the device row; it lapses after an hour idle and at 8 hours).
- **Allow again in this task** (ADR 0131, amended). `taskKey` (`siteScope.ts`) gives the key of an ask, or
  nothing when it is not offered. A click whose reason is `submit`, `verb`, `download` or `new-domain`: the
  site, role, name, form, where the form and link go, and the **kind of page** (`pageKind`: path and hash
  route with their queries, numbers, ids and dates replaced, paging, sorting and tracking parameters
  dropped), the form's field names and types, and the action it carries (`formChoices`: the button's
  own `name=value`, and the chosen values of selects, checked radios and hidden fields named like an
  action: `action`, `op`, `do`, `cmd`, `command`, `task`, `mode`, `method`, `_method` and the like;
  never tokens, ids or typed text; capped), read from the element's own document
  (`location.href` in `FACTS_FUNCTION`); not offered or honoured when that is unknown, the element is not in
  the top frame, or its origin is not the page's, or for an element that may submit a form the facts
  cannot name (a button in a shadow root). A
  dialog: the message, read whole (`parseDialog`), else no offer. It isn't offered when the button,
  question or page looks like it is about money (word lists in en, it, es, fr, de, so never complete:
  `mentionsMoney` on name, title or hint, form label and message; a checkout, payment or cart word in the host,
  path, hash or a query value of the page, link, form action or target; a payment provider's host). Those
  extra money words only withdraw the offer, they make nothing ask. The grants are `BrowserLeaseScope.grants`:
  in memory, one set per run (a turn and its delegates, or one background task), cleared by `releaseAll`, and
  keyed by server url so each computer has its own. A reply that pauses (another approval, a question) and
  resumes is a new run, so it asks again. Without a scope the choice is not offered. `settle()` checks them
  after `decide`, so a deny list and an unattended run still refuse, and keeps one only on a `task` answer
  whose recheck passed. The recheck compares the element's document by origin, path and `#/` route
  (the query may be rewritten under the card, unless an `id` parameter changes), a stated form action and
  a link also by query, never a plain anchor; a changed `formChoices` is refused too.
- **Words that ask.** "Post", "Share", "Reply" and "Accept" (and the Italian forms) are commit words:
  they ask by name anywhere, in a form or not. "Cancel" and "Apply" (and the Italian forms,
  `SUBMIT_ONLY_WORDS`) are not: they ask when they submit a form, whatever its method (a GET form can
  act: WordPress's bulk "Apply"). A click asks for them on anything that belongs to a form
  (inside it or a button of it, a label for one, a custom element, a shadow root inside it, `form=`),
  except a native field, `type=button` or `type=reset`, and a link to another page. Enter in a field is
  also judged by the name of the form's default button, unless the field is a real search box
  (`searchBox`: `type=search` or `role=search`) or the form states `method="get"` (on the form or the
  submit control's `formmethod`). A GET form with a single text field and no stated method still reads
  as a search, and its button is judged. "Cancel" with a subscription, account, order, booking,
  contract, flight, meeting and the like still asks anywhere (`nameMeansCommit`). `browser-runtime/`
  keeps the old list, where "Cancel" and "Apply" ask anywhere too.
- **Opening another site** is a read, whatever the address holds: a navigation, a new tab and a link,
  in every approval mode and in scheduled runs. `targetHost` carries the host, so the deny list refuses
  a listed one; nothing else limits where the browser goes, and an address can carry text from the chat
  to another site with no card. Only a form sent to another site asks (`new-domain`), a search
  included; on a page with no address the form is compared with the last site, else the element's
  document, and asks when neither is known. A non-web address is `bad-url`. A download asks when the
  element is marked as one; a page or link that answers with a file downloads it unasked.
- **Where a link leads.** A click whose link goes to another site carries its host as `targetHost`. If
  the click also commits (`verb`, `submit` or `download`), the card names it and an allow list must
  cover both sites.
- **What the deny list sees.** The tab's host, `targetHost`, and `reaches`: the link's host, the
  form's and a frame's own, whenever one differs from the tab's host, within the same site too. Only
  the deny check reads `reaches`. A form's host is left out for Space in a text field, and for Enter on
  a link that would not send it. It checks the address asked for, not where a site then redirects.
- **Uploads from the conversation (staging).** `browser_file_upload` and `browser_drop` take paths
  on the machine. Playwright MCP refuses any path outside its output folder (`--output-dir`), so it is only ever
  given a staged copy. An entry of `paths` is a path on the computer (it must be inside a folder the user
  shares, anything else is refused; galopin copies it into a stage with `browser.stageShared`, and the
  shared file itself is never handed over) or `{"$file": "<name>"}`, the reference a connector's arguments use
  (the same object written as a string is read the same way, for a model held to the tool's string
  schema). A reference is resolved at once (`resolveConversationFile`: this branch's files only, a
  withheld file refused with the rule's words, the `CHAT_BROWSER_MAX_FILE_MB` limit) so a bad one is
  refused before anything is asked; then the card (`upload`, commit, never allowed unattended, no
  site allowance) names the file and says it comes from this conversation. Only after the yes does
  `stage` run (`UploadDeps`, wired in `playwrightDepsFor`): the file is read again and must still
  have the digest the card was for, then `stageFile` (`stageFile.ts`) sends it to galopin's
  `browser.stage` op in 3 MiB chunks (PROTOCOL.md §10.7: `<state>/browser/playwright-out/stage/<id>/<name>`, 0700,
  size and sha256 checked, capability `browserStage`, an older galopin is told to update). The
  verdict carries the call's `args` with the staged paths and a `cleanup`; `toolInvocation.ts`
  sends those args, keeps the reference in the card, the stored call and the logs, and runs
  `cleanup` (`browser.unstage`) when the call is over. `PlaywrightState.staged` and
  `releasePlaywrightStaged` are the backstop for a task's end; galopin removes a stage after an hour
  and everything at start. The stage folder is inside the output folder, which `read_download`
  serves by plain top-level file name only, so a stage is never exposed as a download. The model is
  told about `{"$file": ...}` in the descriptions of `browser_file_upload` and `browser_drop`
  (`playwrightHints.ts`, applied in `mcp/tools.ts`). The desktop bridge's `uploadFileOk` accepts exactly
  `<...>/browser/playwright-out/stage/<32 hex>/<file>` (a real file of this user in a folder only they can write).
- **Not in the gate:** `browser_run_code_unsafe`, `browser_network_request` and `browser_close` are
  refused if they ever arrive (galopin takes them out of `allowedTools`); any tool the table does
  not name is refused. The recorded real outputs the tests replay are
  `__fixtures__/playwright-mcp-outputs.json`; regenerate them with the pin.

### Downloads, one task per browser, panel state (ADR 0144 §7)

- **Downloads into the chat** (`playwrightDownloads.ts`). A finished download is a line of the
  result's `### Events` section (`- Downloaded file X to "<path>"`; only that section, never the
  snapshot's fenced page text). Cerea takes the file NAME (last part of the path, however rendered)
  and reads the file through the machine's `cerea-files` connector with its `read_download` tool
  (galopin `internal/filesconn/download.go`): that one folder (Playwright's `--output-dir`,
  `<state>/browser/playwright-out`), read only, a plain name only (no path, no dot name, no link out,
  regular files only, the deny list applies), `length: 0` for `{size, sha256}`, then pieces of at
  most 3 MiB. The pieces go through `pullFile` (size and sha256 checked) and `saveBrowserDownloads`:
  the same attachment path, deployment limit (`CHAT_BROWSER_MAX_FILE_MB`), byte budget, withheld
  handling and `File` update every browser download gets. The note is appended to the tool result the
  model reads. The folder is not a shared folder: `read_download` is the only tool that reaches it, and
  the connector is present on a computer with that folder even with no shared folders. The model
  also sees `read_download` among `cerea-files`' tools (its description says it is for Cerea).
- **Context control** (`playwrightTrim.ts`; `forModel`, built in `runMcpFlow.ts` and applied to every request by the
  turn's policy, `agentLoop/turnPolicy.ts`).
  `browser_snapshot` returns the whole tree inline (5k tokens on a form, 54k docs.python.org, 205k a long
  Wikipedia article) and `browser_find` up to 54k; acting calls return ~70-200 tokens. A pure function of
  the messages, so a rebuilt history gives the request the earlier rounds sent: (1) only the latest page
  text (a `### Snapshot` YAML block in any result, or a `browser_find` `### Result`) stays whole; older
  ones become `[older page snapshot removed; take a new browser_snapshot if needed]`, in pairs
  (`trimmedCount`: the prefix changes on every second page read); diffs, events, download lines and refs in
  diffs stay verbatim. (2) A page text over `PAGE_TEXT_CAP_CHARS` (96k chars, a constant) is cut at a line
  (never inside a ref line), the fence is closed and a note says to use `browser_snapshot` `target`/`depth`
  or `browser_find` `maxResults`. Identified only by `isPlaywrightConfig` (via `playwrightToolOf`). The
  stored result, the card, `parseDownloadEvents` and the gate's ref cache read the untrimmed text: trimming
  only touches `messagesOpenAI` on its way to the model. Measured (`reports-drafts/2026-12-17-...`):
  GitHub 30 to 80 rounds to the 2.5M budget, docs.python.org 24 to 69, local form fixture 51 to 80.
- **One browser per computer** (`playwrightLease.ts`). The lease is a field on the device row
  (`browserLease`, `lease.ts`). A run takes it at its first `cerea-playwright` call on a computer (before the
  gate's own fact reads) and gives it back when the run ends: `runMcpFlow` is a wrapper that owns the
  scope and releases it in a `finally`; a delegate of the turn shares it (`NestedAgentDeps.browserLeases`);
  a background task (ADR 0143) makes its own and releases it when its run ends
  (`runNestedAgent` with no scope; the runner drops the turn's). A second run gets the tool error
  "The browser on <computer> is busy with another task; try again when it finishes."; an expired lease
  is free. Calls of one run, overlapping ones included, share one acquisition.
- **Panel.** `LocalMachineView.browser` is `ready`, `busy` (a live lease), `offline` or `problem`. The
  Resources > Local connectors computer section shows the state. The desktop app's own "This computer" tab
  is the desktop worker's.
- **Downloads over the bridge.** Attached to the desktop app's panel (`connectOverCDP` with `noDefaults`)
  Playwright sends no `Browser.setDownloadBehavior`, so the bridge (`cdpBridge.ts`, `defaultDownloadDir`)
  sets the download folder itself when the connection opens, to exactly
  `<state>/browser/playwright-out/traces` (`playwrightDefaultDownloadDir`: the artifacts folder Playwright
  reads `<guid>` files from and copies finished downloads out of into the output folder), created private
  if missing and checked with `downloadDirOk` and `downloadDirSafe`; it is cleared when the connection
  ends and any folder the client asks for still goes through the unchanged policy.

## Install

`galopin browser setup` installs the pinned `@playwright/mcp` with `npm ci` from an embedded lockfile
carrying every tarball's sha512; no browser is downloaded. The entry runs `galopin browser mcp-launch`, which reads the app's per-start endpoint when the channel
opens; the endpoint is never written to `mcp.json` or the log. The headless renderer the chat uses for
`web_fetch` is a different thing: `docs/dev/web-fetch.md`.
