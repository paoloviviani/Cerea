# The plan tool and sub-agents

Both are builtin tools (`textGeneration/builtinTools/`), offered to any chat whose
turn has tool calling on (`toolsEnabled`).

- **`update_plan`** (`planTool.ts`) persists `Conversation.plan` with a targeted
  `$set`, emits a `Plan` update, and `runMcpFlow` tail-injects the stored plan on
  the last user message each turn (`injectPlanState`) while the tool is offered.
  `ChatMessage` renders one `PlanCard` per message.
- **`delegate`** and **`research`** (`delegateTool.ts`) run `runNestedAgent`
  (`nestedAgent.ts`: the shared agent loop, `agentLoop/engine.ts`, under
  `agentLoop/subAgentPolicy.ts`, ADR 0164) on a fresh message array and return only the final answer
  (plus the pages it read, when its answer does not cite them). Like the chat turn, a sub-agent asks again (twice) for a tool call cut off by the output limit, then hands it on to fail as a tool error, and asks again once for a call written as text (`agentLoop/repairs.ts`). They are nested
  agent builtins: static definitions, bound to the turn's request plumbing in
  `runMcpFlow` (same `OpenAI` client, same `Authorization`/bill-to headers, so a
  sub-agent is billed to the person like the turn). `CHAT_DELEGATION` (admin
  screen `/admin/delegation`, `delegation.ts`) turns both off; the caller passes
  `delegation` to `getEnabledBuiltinTools` only when it is on.
  - Tools: web search/fetch/structured fetch plus the turn's MCP tools
    (`SUBAGENT_BUILTIN_TOOLS`); never `execute_code` (a parked browser call),
    `delegate`/`research` (depth one), the plan tool or the writers. `research`
    is the same loop with a fixed prompt and the three web tools.
  - Model: `model` is validated against `visibleModels(locals)` (what the person
    may use: tool-capable, not the router, never `custom:`), resolved by the
    caller; another model gets its own id and caps, none of the main model's
    sampling.
  - **Approvals.** A sub-agent's MCP call that needs the person's say (Ask mode, not
    granted for the conversation, not read-only per ADR 0147) pauses the run and asks
    through the parent turn's card (ADR 0147, C317). See [Approvals](#approvals) below.
    A run with no way to ask (a background task, a scheduled run, a turn with no
    conversation) keeps the refusal: `createSubAgentApprovalGuard` stays in the chain as
    the last line of defence, and is the only gate those runs have. `web_fetch` and
    `web_fetch_structured` gate themselves in `execute` and are not relayed.
  - Limits, per run and fixed in code (`delegateTool.ts`): 100 tool calls
    (`SUBAGENT_MAX_CALLS`; every call counts, refused ones too, and a round that asks for more
    than are left runs the first and answers the rest as not run), 30 minutes
    (`SUBAGENT_TIMEOUT_MS`), the model's context. At any of them the run answers with what it
    has. No limit on tokens. `maxIterations` is only the loop's structural bound, out of reach
    of the call limit. Three at once per turn (one counter for both tools), Stop through the
    turn's abort signal. A pause for approval carries the counts; a background run and each
    `task_send` start from zero.
  - Page reads: a builtin with `forSubAgent` gives each run an instance of its own
    (`web_fetch`, `web_fetch_structured`), with the same allowed URLs, approvals, token and
    persistent cache. The two share one count of 20 reads (`PageReads`), apart from the turn's
    and from other runs'. A tool that is `usedUp` is no longer offered in the request, and still
    answers with the limit if called. What must survive a pause is in `PausedNestedRun.toolState`:
    each tool keeps its own reads there, and a resumed run adds them up, those of a tool that is
    not on offer at the time included. `web_fetch` remembers a page that failed (keyed like the
    page cache): a lasting failure (`fetching/failure.ts`, by type) is not fetched again, a
    temporary one after a second try.
  - Clocks: while a foreground sub-agent works, the turn's cap (`CHAT_TURN_MAX_MINUTES`) stands
    still and the tool phase's 20 minutes do not count it (`generation/subAgentTime.ts`). A
    hold ends by itself five minutes after the sub-agent's own limit.
  - Tokens: the turn's gateway token may expire during a long run, so a sub-agent's requests,
    a background run's, and the turn's own after a sub-agent worked ask the background grant
    for a current one (`utils/freshAuth.ts`, asked again only near expiry). The same goes for
    what holds that token and may be reached then: `web_search`, `web_fetch`'s document
    extraction, `search_knowledge`, past-chat search and the tool reviewer
    (`BuiltinToolContext.freshToken`, `ToolReviewAsk.freshToken`), and the turn's cost read.
    No grant, a refused one or any failure keeps the token there is. These keep the turn's
    first token: the other builtins that call the gateway (document reading and the document
    tools, transcription, image generation, the knowledge file tools), a connector's browser
    downloads, and the project memory written after the turn. Connectors have their own
    credentials.
  - UI: a `SubAgent` update (re-sent whole, replaced by `uuid` in
    `applyUpdateToMessage` and `consumeMessageUpdates`) drives `SubAgentCard`;
    the card takes the answer or error from the call's own Tool result. The two
    replace-by-uuid copies must stay in step, like the final-answer merge.

## Transcripts

Each foreground `delegate`/`research` call keeps one row in `subAgentTranscripts`
(`SubAgentTranscript`): conversation, message, the call's uuid (the card's), title, model,
status, and `entries`. No user or session id: the owner is the conversation's, and it is
erased with it (no TTL, like a background task's thread). It is not the log in
`nestedAgentCalls`, which keeps no results and expires in a day.

- **Entries** (`server/subAgentTranscripts/entries.ts`, pure): `asked`, `wrote`, `call`
  (arguments, outcome `ok`/`error`/`refused`/`pending`, result or reason) and `note` (the loop's
  own `[SYSTEM:` messages, the moved-to-background note; with `failed`, why the run ended).
  Every text is redacted (`redactSecrets`), the row's title included. A result the loop had
  already cut also loses the line at each side of the cut (at most 2,000 characters), where half
  a secret could hide from the patterns. A row's text is capped at 1,000,000 characters:
  the oldest results go first, then arguments, then written text, each marked `dropped`.
  The background task side view builds its thread with the same function, on read.
- **Writer** (`writer.ts`, used by `delegateTool.ts` only): inserts at the start, updates on each
  `onThread`, on a pause (`relay.pause`, with `round.done`) and at the end with the raw answer or
  the error. Writes are queued in order, never upsert, and a failure is only a warning. Nothing is inserted
  for a conversation that is gone (looked for before and after the insert), and the daily orphan
  sweep removes rows over a day old whose conversation does not exist; the
  call waits at most 1.5 s for the last one. A resumed run updates the same row. A round in
  flight is not in the row: the pane shows the card's activity line meanwhile. A row left
  `running` or `waiting` by a dead process or a Stop is read with the card's phase logic
  (`utils/subAgents.ts`), so it reads as stopped.
- **Reading**: `GET /api/v3/conversations/:id/subagents/:uuid`, the conversation's owner only
  (404 otherwise), never through a share link. With `?since=<updatedAt>` it answers
  `unchanged: true` and no entries when there is nothing newer; the pane also retries a failed read
  three times. The list in **In this chat** (done ones folded under **Completed**) and the pane's header
  come from the messages' `SubAgent` updates, so they work for older calls too; a call with no
  row shows its steps and answer and says the transcript was not kept. The card offers the
  transcript only under the `SUBAGENT_TRANSCRIPTS` context that `ChatWindow` sets.
- **Archive and delete** (`marks.ts`; `PATCH { archived }` and `DELETE` on the same URL): the list
  comes from the messages, so the choice is marked on the conversation (`archivedSubAgents`,
  `deletedSubAgents`, by uuid, like `prunedArtifactVersions`) and also works for a call with no row.
  Deleting removes the row and the call's `subAgentRuns` rows; the writer never upserts, so a late
  write does not bring it back. A call working or paused in a turn that is alive
  (`isTurnAlive`) is a 409; the panel offers the menu only once the card reads as finished. The message keeps its card, steps and answer, and
  `nestedAgentCalls` (arguments, no results) expires within its day.

## The `helpers` tool

`builtinTools/helpersTool.ts`, offered where `delegate` is (never to a sub-agent or to code in a
sandbox): `list`, `archive`, `restore`, `delete` over the chat's sub-agents and, where tasks are on,
its background tasks, when the user asks. Sub-agents come from the stored `SubAgent` updates of every
message (all branches, unlike the panel, which lists the visible one) plus the transcript rows of
calls not yet stored. It uses the panel's own code (`marks.ts`, `backgroundTasks/store.ts`) and
rules: a working one is refused. No approval card; its wording is in `backgroundTaskPrompt.ts`.
In a turn nobody sent (a scheduled run or a woken chat, `params.unattended`) `delete` is refused.

## Approvals

The approval card works by parking the turn and resuming it (`toolApproval.ts`,
`resumeElicitation.ts`). A sub-agent is an in-memory loop inside one tool call, so it
cannot simply wait: it **pauses**, writing its whole loop to the database first. Never give a
sub-agent a way to open an approval prompt without persisting its loop.

**Auto** (ADR 0147, `review/chatTools.ts`). With `deps.toolApproval.reviewer` (the policy is `manual`; `runMcpFlow` sets both when the administrator offers Auto and the user chose the second option), each round's calls that `subAgentCallAsk` says need approval go to the reviewer first, all at once. A call it allows runs through the open gate (`SubAgentRound.reviewed`); a call it sends on goes on as under Ask: the pause below with a relay, the refusal without one. The main loop does the same in `executeToolCalls` for the turn's own calls. A reviewer that throws is a card, never an allow. The reviewer is also given the run's context (ADR 0156, [the reviewer's context](reviewer-context.md)): a sub-agent's call carries `ask.context` built by `reviewContextForCall` in `agentLoop/subAgentPolicy.ts` from `deps.reviewUserMessages` (the parent turn's user messages), the helper's own thread, the other calls of the round as "same round", and the brief the parent model wrote as a model-written prompt. In a scheduled run (`toolApproval.unattended`) the refusal reads `unattendedRefusalText`: the run is unattended, the call cannot be used.

**Pause** (`runNestedAgent`, `subAgentApprovals.ts`). With `deps.toolApproval.relay` (set by
`runMcpFlow` for a Ask-mode turn that is not a scheduled run) and a `spec.relay` (set by
`runSubAgent` when the call has a conversation, a message and an elicitation sink), each round
is split: calls that need no approval run at once; the rest are asked about one at a time, in
order. `subAgentCallAsk` decides (always-allow, granted `server:tool`, a connector's read-only
tool and the managed browser need no card). For the first call that needs one,
`relay.pause(paused, ask)`:

1. inserts a `subAgentRuns` row (`SubAgentRun`): the thread (`PausedNestedRun`: messages
   without the system one, round index, tokens spent, repeat counts, the round's settled tool
   messages and the calls still waiting, milliseconds worked), the helper's brief
   (`params`: title, tools, model), the parent's `toolUuid`/`toolCallId`, the card state and
   the ask;
2. opens the card with `openToolApprovalPrompt({ subAgent })`: an `mcpElicitations` row of
   kind `tool-approval` whose `pending.toolUuid`/`toolCallId` are the **parent's** call and
   whose `pending.subAgent` names the run; `request.helper` makes the card say who asks. While
   another card of the turn is pending, the ask is pushed onto that row's `queue` instead
   (one card at a time, in order; a per-turn lock makes "open or queue" atomic across the
   helpers of one turn). A helper's entries in the queue carry `subAgent`;
3. sets the card to `waiting`, emits the turn state `awaiting_input`, and the run returns
   `{ awaitingInput: true }`. The parent's call gets no result, so the turn parks like any
   other approval. The producer ends when all its inline calls are done, which is what lets
   `roundJoin` resume the turn.

If anything fails (state over 8 MB, the insert, the card) the call is refused as without a relay.

**Answer.** The answer endpoint queues a parked row of kind `approval` as for any approval.
`resumeParkedToolCall` does not run a helper's call: it records the decision on the run
(`decideSubAgentRun`: `waiting` to `answered`, with `{ allow }`), applies "allow for this
conversation" to `conversations.approvedTools`, and pops the queue. A queued helper call
covered by the grant is decided at once; another opens its own card (`noteOpenAsk`).
The deny-timeout sweep denies a helper's card like any other.

**Resume.** When the round is complete, `resumeParkedCallInner` first runs
`resumeSubAgents(ctx)` (`textGeneration/index.ts`): `runMcpFlow` with `resumeSubAgentsOnly`
builds the turn's deps as usual, then `resumeAnsweredSubAgents` claims the `answered` runs
(a claim with a lease, so a process that died is picked up again), and each run goes through
the delegate tool's `resumeRun` with the parent call's own uuid and call id. The loop starts
from the stored thread and counters: it applies the decision to the first waiting call (an
allow runs it through an always-allow copy of the guard, for that call only; a deny gives the
model a "the person declined" message), then goes on with the round. The next waiting call of
the round is checked against the grants again, so one click on "allow for this conversation"
covers the rest. A call that needs another approval pauses again with a new run row. The
parent's `Tool` result and the card updates are yielded like any update, so they are in the turn
before the model is asked. Afterwards the sweeper checks for runs still `waiting`: if there are,
the turn parks again and the model does not run. Runs left `answered` (their tool is no longer
offered) are closed with an error on the parent's call. Nothing is held in memory, so the
resume works on another process, after a restart.

**Budgets.** The sub-agent's 30 minutes count work only: `activeMs` is stored and the
resumed deadline is what is left. Rounds, tool calls, page reads and repeat counts carry across. The turn cap
(`CHAT_TURN_MAX_MINUTES`) is armed per producer run in the conversation route, and a parked
turn has no producer, so the wait does not count against it, as for a parked main-turn call.
The per-turn count of sub-agents started is not charged again for a resumed run.

**Stop.** `endRoundOnStop` abandons the turn's `subAgentRuns` (`stopSubAgentRuns`), stores a
`stopped` card update for each next to the turn state, and the open card is cancelled with the
other approvals.

**Auto (C313).** A reviewer decision slots in at `callAsk`: a call the reviewer allows is not
asked about, one it escalates pauses as above. The reviewer is not built.

`subAgentRuns` is erased with the conversation (`userKeyedCollections.ts`) and expires after
seven days.
