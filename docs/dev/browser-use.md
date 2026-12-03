# Browser use: the `browse` tool (ADR 0116)

Code: `src/lib/server/browser/` (the contract, the loop, the policy), `builtinTools/browseTool.ts`
(the chat's tool), `components/chat/BrowseCard.svelte`. Off unless `CHAT_BROWSER_ENABLED` is
exactly `true`; user docs in `docs/browser-use.md`. What is not obvious:

- **The runtime is a machine's `cerea-browser` MCP server**, reached through the local-connector
  path (`mcpRuntimeCall`). `isBrowserRuntimeServer` keeps it out of the connector list, the
  settings machine view and `resolveLocalSelection`. `browseMachinesFor` finds machines that are
  online with a `ready` runtime; `browse` is offered only then.
- **The contract is `contract.ts`.** `extract` is model-free (tables, lists, text); mapping onto an
  `output_schema` is one extra model call in the loop. A grant is `{index, id, digest, exp, sig}`:
  `digest` is `actionDigest` (kind, ref, value, page URL without fragment, element name; test
  vectors in `classifier.spec.ts`) and `sig` an HMAC under a per-device key (`grants.ts`, sealed on
  the device row, fetched by the runtime with the machine call `browser.key`, PROTOCOL.md 10.7).
  Change the digest, the signature or the key call and the runtime package together.
- **Control flow reads codes, never sentences.** A refusal result carries an optional `code`
  (`refused`, `refused_stale`, `refused_user`) and a stable `reason`; a runtime error carries an
  optional `code` (`busy`, `window_gone`, `too_large`, `unreachable`, `incompatible`,
  `runtime_error`) and, through the window socket's error `data`, the same shape. `loop.ts` maps
  a code to its decision in one table (`RUNTIME_CODE_RULES`); the English sentences are read only
  by `legacyFailureCode`/`legacyRefusalCode`, for a runtime that sends no code. `BrowseCard` picks
  its stop sentence from `MessageBrowseUpdate.stopDetail`, never from `where.kind`. Grants and
  approvals go through one function, `createAskAndAct`, shared by the first ask and the one fresh
  ask after a stale approval, so the post-answer page re-check exists on both.
- **One task per machine** is a lease on the device row (`lease.ts`), renewed while running.
  Browse asks also list in the Needs-you inbox (`/api/v2/browse/approvals`) and push on the
  `permission` event. Downloads are kept only when the grant that produced them is one the task
  issued (M1); sites are compared by `tldts` with private domains, hosts in one normal form.
- **Classify, then decide** (`classifier.ts`, `policy.ts`): read and input run, commit asks even under
  always-allow, a deny-listed site refuses everything, an allow-listed one lets commits through, and
  an unattended run refuses commits. Unknown elements are commits (fail closed). A batch is cut
  into runs at every action that can change the page, and the element map is refreshed between.
- **An approval waits in process.** The sub-agent loop cannot be parked, so `approvals.ts` writes a
  plain `mcpElicitations` row (no `pending`, so the answer endpoint has nothing to resume), emits
  the chat's own approval card with a `browse` payload, and polls the row like a 2025-era MCP
  prompt (`awaitAnswer`). The loop's wall clock excludes the wait. A restart mid-wait ends the task.
- **File transfer in chunks** (draft ADR 0133, amending 0127). A download's bytes never ride in a tool
  result: `download` lists `{id, name, mime, size, sha256}` and the file stays in the runtime's
  private folder until Cerea has read it with `file_read {id, offset, length}` (`pullFile`: at most
  3 MiB a call, the buffer allocated to the listed size, sha256 computed as the chunks arrive and
  compared, nothing kept on a mismatch). The runtime deletes a file when its last chunk is read, when
  the task ends, or ten minutes after it was saved. The operator's limit travels with every `act` and
  `file_write` (`McpBrowserRuntime`'s `maxFileBytes`); the runtime clamps it to a 1 GiB ceiling.
  `file_read` answers as one text block (a JSON result is otherwise sent twice, which would not fit
  the link's 8 MiB). Every hop's cap is in `docs/dev/adr-0133-browser-file-transfer-chunks.md`.
- **Downloads** are written as conversation attachments first (`writeAttachment`: where the privacy
  pipelines read a document and mark a withheld one), then stored as deliverables so the document
  tools and the sandbox see them. A withheld file is never stored as a deliverable.
- **Uploads** (draft ADR 0127). `upload {ref, file}` is resolved by the loop right before its own
  action (`deps.resolveUpload`, wired in `browseTool.ts` to `resolveConversationFile`, the lookup a
  connector's `{"$file": ...}` uses: only this conversation's files, a withheld file refused with
  the rule's own words). The result fills `attach {name, mime, size, sha256}` (the model's own
  `attach` is dropped). The bytes cross only after the approval, in chunks of at most 3 MiB on the
  runtime's own `file_write` calls (`pushFile` in `fileTransfer.ts`; draft ADR 0133), and the `act`
  call names the staged file by `attach.fileId`: the bytes are never in the approval, the step, the
  stored message or the `act` call. It is always commit class, reason
  `upload`: not covered by an allow list, no "allow on this site" (`scopeKey` has no key for it).
  The digest binds `name|size|sha256`. The limit is the deployment's
  (`CHAT_BROWSER_MAX_FILE_MB`, 100 MB by default, `browserSettings().maxFileBytes`), checked in the loop
  before anything is asked and again in the runtime. `FakeBrowserRuntime.uploaded` records what an approved upload sent.
- **Which computer (`machineChoice.ts`) and Open browser (`open.ts`, C109).** Rules, never the
  model: the conversation's computer (`Conversation.browserDeviceId`, else the device holding its
  kept page), then the user's default (`CodeDevice.browserDefault`, one per user, cleared when the
  device is revoked), then the only ready computer, else a "Which computer?" question
  (`computerAsk.ts`: an `mcpElicitations` row, `server: browse_computer`, rendered by the generic
  `ElicitationForm` and listed in the Needs-you inbox by `/api/v2/browse/approvals`). A remembered
  computer that is not ready is "<name> is offline", never a fallback. `machine` is only a hint,
  used when it is the exact name of a ready computer, the user's latest message names it as a whole
  word, and nothing above decides (never unattended). `open` is a
  runtime tool (contract + `browser-runtime/`, synced both ways): it opens a page of its own and
  returns a resume token; `openBrowserPage` ties it to a conversation through `kept.ts` (so the
  next browse resumes it with no `use_tab`), takes the machine's lease ("busy" while a task runs)
  and checks the deny list. Endpoints: `/api/v2/browser/{open,computers,default}`.
- **A task that adopted a tab stays on it** (`loop.ts`): a cross-site move is denied unless the goal
  names the site, `use_tab` on an adopted tab is answered without asking, and a tab with no title
  is named by its host. The runtime drops a page after a failed action only when it stays silent
  for 8 s, never for a stale ref (that made later steps start "from about:blank").
- `browse` is in `EXTERNAL_BUILTIN_TOOLS` and not in `SUBAGENT_BUILTIN_TOOLS`. Its card is a
  `MessageBrowseUpdate`, replaced by `uuid` like a sub-agent's.
- **A desktop window is a second kind of target (ADR 0122, `windowRegistry.ts`, `windowChannel.ts`,
  `windowTarget.ts`).** The app runs the runtime itself and the chat page relays between it and the server over
  `/api/v2/browser/window` (a WebSocket below SvelteKit, dispatched from `registerMachineUpgrade`, authenticated by a
  one-shot ticket from `POST /api/v2/browser/window/ticket`, sent in `Sec-WebSocket-Protocol` and never in the URL, plus
  the `Origin` check against `PUBLIC_ORIGIN`, which must be set: unset, nothing connects). A turn sends `windowId` in its data
  only while the link is up; `windowForTurn` resolves it to this user's live window on this session, and `browse` uses it
  by default (a computer only when the `machine` hint is a ready computer's exact name and the user's words name it). The
  window is a `RuntimeCall` like a computer's (`windowCall`), so the loop, approvals and the contract schemas are
  untouched. Differences: the **grant key** is `windowGrantKey(session secret, windowId)`, derived by the server from the
  session cookie at ticket time and by the app from the HttpOnly cookie (never sent; one shared test vector in both
  repos' specs); the page never names the cookie and is told no cookie name (the app takes it from `enroll.json`), and
  a cookie that is not `HttpOnly` gives no key; **every grant is single use** (a site rule's grant becomes
  `siteonce:<host>:<uuid>`, because grants cross the page); the **lease** and **kept page** are in memory with the link
  and the lease lapses after 5 minutes without a call or answer (the loop's keep-alive ping holds a live task's);
  the card's `where` says window or computer. **Limits on the socket**: unknown-id answers are offences (five close
  it), 50 messages per 10 s and 96 MiB per minute per window (closes 4429), 4 live windows per user, 10 tickets per
  minute per user, the session re-checked every minute (three failed checks in a row close it), images only
  png, jpeg, webp and gif. **In-process, single replica** like the machine link: with `CHAT_REPLICAS` above 1 a turn
  that carries a `windowId` this process does not hold refuses (`windowRefusal`) instead of using a computer. A window
  that goes mid-task ends it with the `window_gone` detail; a second driver on the panel ends it with the `busy` stop.
- **SPA robustness (additive contract, no ADR).** A real task on an AngularJS timesheet app failed in
  several ways; each is reproduced by the `/spa` fixture (`browser-runtime/test/spaFixture.ts`, a chevron
  button plus an `<a>` with a click handler and no `href`, hash routing with a 1-3 s load, a 1000-character
  textarea bound to `input`/`change`, a Save that does nothing before the page has loaded, a toast, a month
  picker) and by `src/lib/server/browser/spaTask.e2e.spec.ts` (the real loop, runtime and Chromium; the
  model is a scripted policy; skipped where there is no Chromium). Additions, all optional and
  additive on the wire: the `query` tool (`queryRequestSchema`, `queryResultSchema`), `screenshot`'s
  `marks` and `maxWidth` (the marks are drawn on the picture in the runtime process, `browser-runtime/src/marks.ts`, from the boxes of the snapshot's own reading: nothing is injected into the page, so a page can neither observe nor forge a label; `jpeg-js` is the one added dependency, pinned), `BrowserRuntime.query`, `ScreenshotOptions`, and `ModelTurn.promptTokens` /
  `completionTokens`. `BrowseResult.trace` is Cerea-side only (built by the loop from each `act` answer; no
  wire change). The sub-agent's token budget now counts what the task read (the answers, and the part of
  each prompt that is new), not each call's total again at every round. Interrupted calls: the conversation
  route and the generation finalizer (`recordInterruptedCalls`) answer a cut turn's tool calls with the
  reason and log it at warn level with the conversation id; `placeholderResult` is what a replay uses when
  nothing could be written. An older runtime has no `query`: the loop's call fails as a tool error the
  model reads.
- **Copying a long field, circles, and the clipboard (2026-12-02 report).** `fill` text may hold
  line breaks and tabs (`browserActionSchema`; other control characters are still refused, and
  `typeAutocomplete`, which types key by key, refuses them too). `extract {ref}` on a field returns
  the value as it is (`cleanValue`: the same safety as `cleanMultiline`, no whitespace collapsing).
  Copy, cut and paste are `kind: "clipboard"` in `normalizeKey`, a commit with reason `clipboard`
  that `policy.ts` denies with `CLIPBOARD_REFUSAL`; the runtime refuses them too, with no grant
  that could cover them. `platformKey` (`keys.ts`) sends select all, undo and redo as
  `ControlOrMeta+`: on a Mac, Playwright maps `Control+a` to "move to the start of the line"
  (`macEditingCommands`) and has no entry for Control+C or V. A click on an inert `javascript:` link (`void(0)`, `;`: `isInertScriptHref`) is not
  a bad address; one with code in it, and a navigate to any, still is. `CycleGuard` (`progress.ts`) stops a
  task whose last three rounds of 2 to 12 actions are identical on identical page states
  (`stalled`, with `stop_note`); `modelFacingResult` adds `do_not_retry` for `max_steps`,
  `max_tokens`, `max_time` and `stalled`. An approved Enter is remembered per field for the task
  (`approvedEnters` in `createAskAndAct`). The `/copy` fixture (`browser-runtime/test/copyFixture.ts`,
  `?len=`, `?max=`, `?picker=text`, `?actions=js`) reproduces the report; `enterChangedNothing` (`progress.ts`) makes
  the loop tell the model that an Enter changed nothing but the field (the `picker=text` case, where typing
  and Enter leave the form as it was); the report prompts for a task that ran out of road ask which route
  worked and which did not. `BROWSE_TEMPERATURE` (`browseTool.ts`, 0.2) is set in `openAiComplete` unless the
  request base already carries a temperature (the model's `parameters.temperature`): the chat path has no
  list of models that refuse one, the gateway drops it for those it knows, so there is no retry here either. `loop.copyfield.spec.ts`
  and `copyfield.test.ts` hold the tests.
  **Copies are verified, then finished (decisions of 2026-12-02).** `WriteTracker` (`progress.ts`)
  extends the "no `saved` without proof" rule of v0.69 (C204) to a copied text: a `fill` of 20 or more
  characters that an earlier `extract` read (`observeField`, the runtime's raw value, not the escaped
  JSON the model reads) is a `CopyFill`. `noteSwitch` counts the page switches (a click, a choice or an
  address that navigated or updated the page, not a commit: `epoch`). A copy is proven only by an
  `extract` made after the fill and after its commit, in the epoch of the fill, that holds the text
  exactly; a fill in the epoch it was read in is `sameState` and never proven (the gemma runs that typed
  into October and claimed November). While a copy is unproven a success message does not confirm its
  write; `writesReport` says "Not verified" and the loop appends it to every final text, including the
  out-of-road ones, and asks the model once to read the target back before it reports. When the newest
  write is confirmed and its copies are proven (`proofComplete`) the loop says `DONE_NOTE` once; two
  rounds after it that only look again (`onlyLooksAgain`: reads, scrolls, waits, a navigate to the page
  it is on) end the task with `doneReport` (a report call without tools, no `stopped_reason`). Any
  fill, click or choice after the proof is work and starts over. A reload after the save and a read
  in the state it makes is not counted (the epoch changed): read back before reloading. The `extract`
  of a field is clipped at `FIELD_READ_CLIP` (the 20000-character limit, escaped), not at 6000.
  `fill` takes 10000 characters (`browserActionSchema`; the desktop and link caps are megabytes). The
  browse step budget defaults to 40 (`BROWSER_DEFAULTS`): a saved administration value is kept.
  A success message still confirms a write that copied nothing (`looksLikeSuccess`, `progress.ts`); its
  word lists are English only, while the commit-verb lists are multilingual: on a page in another
  language no message is recognised and the write is reported as not confirmed until the value is read back.
  **Copy by reference.** `fieldReads` (`loop.ts`, `runInner`) keeps the raw value of each `extract {ref}`
  that returned text and of a `query` with one whole value, numbered ("Read N" in the result head),
  at most `MAX_FIELD_READS` (8), in memory for the task. `doAct` replaces `{type: fill, from: "read N"}`
  with the literal text before `browserActionSchema` parses it, so the runtime contract, the grant
  binding, classification, approval and the trace see a literal fill (the trace keeps the length only);
  an unknown or evicted number, `from` with `text`, and `from` on another action are tool errors that
  run nothing. `effectiveBudgets` (`loop.ts`) multiplies `maxSeconds` by 1.3 (rounded up to 10 s: 300
  becomes 390) when the agent reads screenshots, a saved value included; an empty model reply is asked
  again once (`emptyReplies`), then `EmptyAnswer` stops the task as `model_error` with a `stop_note`.
  The automatic picture (`attachView`) is taken at the first view, after any round in which an action ran
  (`afterAction`), and after a snapshot or diff only when `pageState()` differs from the state at the last
  picture (`lastViewState`, also set by an on-demand `screenshot`); `extract` and `query` rounds get none.
  `loop.fromread.spec.ts` and `loop.budget.spec.ts` hold the tests.
  `loop.copyverify.spec.ts` and the `WriteTracker` cases of `progress.spec.ts` hold the tests.
- **Screenshots follow the agent's own model.** `vision` in `browseTool.ts` is the browser model's
  capability (`modelTakesImages`: the model list's `multimodal`; the tool-images switch `toolImagesOff` does not apply, because a screenshot is a user message, never a tool result) when
  `CHAT_BROWSER_MODEL` is set, else the chat's. Before 2026-12-02 a configured browser model was
  always text-only (`vision: false`), and a chat model that took images but had tool images switched off was text-only too. The card (`MessageBrowseUpdate.vision`) and the result
  (`page_view`, `BrowseResult.sees_screenshots`) say which.
