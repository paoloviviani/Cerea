# Background tasks: chat sub-agents that outlive the turn

ADR 0143 (ai-stack). A background task is the `delegate` sub-agent's loop
(`textGeneration/builtinTools/nestedAgent.ts`) run off the request, with a
durable record. Files:

- `src/lib/types/BackgroundTask.ts`: the record. One row in `backgroundTasks`
  per task: conversation, `originMessageId` (the branch the result goes to),
  title, brief, model, tool allowlist, state, result, `thread`
  (the sub-agent's messages without its system message), `runs`, and the live
  run's `runId` and heartbeat. Owner-keyed (`identity/userKeyedCollections.ts`),
  deleted with the conversation (`conversationStorage.ts`), in the data export.
- `server/backgroundTasks/store.ts`: owner-scoped reads and writes. Only the
  run holding `runId` may write the outcome; a cancelled, swept or deleted task
  cannot be brought back by a run that lost it. The per-user running cap
  (`BACKGROUND_TASKS_MAX_PER_USER`, default 3, `limits.ts`) is settled after the
  insert, like schedules.
- `server/backgroundTasks/runner.ts`: `startRun` runs `runNestedAgent` detached
  from the turn, saves the thread after each round (`onThread`), beats a
  heartbeat, takes messages queued for it (`pullMessages`), and on its end writes
  the outcome and calls `onBackgroundTaskEnded`. A run asks the background grant
  for a fresh token first (the turn's may expire), and during the run its requests, tools and
  approval model ask for a current one from the same grant ([plan-and-subagents.md](plan-and-subagents.md)). `BackgroundTaskRunner` (in
  `hooks/init.ts`) marks every running task interrupted at start-up and sweeps
  those whose heartbeat stopped (another instance died).
  Every run, a resumed one included, has the sub-agent's current limits
  ([plan-and-subagents.md](plan-and-subagents.md)); tasks stored with older `budgets` ignore them.
- `builtinTools/backgroundTaskTools.ts`: `task_start`, `task_read`, `tasks`,
  `task_send`, `task_cancel`. They are bound to the turn's request plumbing like `delegate`
  (`NestedAgentBuiltinTool`): the run keeps using that turn's model client and tool
  list after the turn ends. Offered where `delegate` is, and in woken and
  scheduled turns too.
- `code/chatWake.ts`: the wake queue carries `tasks` next to `sessions`. The
  wake turn's header names each task and never its text (the model reads it with
  `task_read`, untrusted) and tells the model to present it in the conversation's
  current context. The turn continues the branch holding the task's origin
  (`wakeParent`). Same cap (20 per chat per hour) and same background-grant check.
  **When it runs:** 2 s after the end (`aloneMs`) when nothing else of the chat's is at work, 20 s
  (`debounceMs`) while a session or task of the chat still is, so that ends close together make one
  turn; never later than 60 s after the first. A timer in the process that queued it runs it then,
  and the 10 s tick finds what no timer ran (a restart). While a reply runs it waits, and
  `generation/afterRun.ts` makes it due when the reply ends: after the user's own waiting messages,
  and not after a Stop or when the reply only parked, where it looks again every 15 s.

**Side view.** `GET .../tasks/:taskId` turns the stored raw thread into transcript entries on
read (`view.ts`, the builder described in
[plan-and-subagents.md](plan-and-subagents.md#transcripts)), so it shows each call's
arguments and result, redacted. A call moved to the background leaves its own transcript row
behind with status `background`; the task's thread is what carries on.

**Archive and delete.** `PATCH /api/v3/conversations/:id/tasks/:taskId { archived }` sets `archivedAt` (the panel lists it
under Archived; `claimResume` clears it) and `DELETE` removes the row. Both refuse a running task with 409. A task moved from a sub-agent's call names it in `movedFrom`, and deleting the task deletes the
transcript that call left and marks its card (`deletedSubAgents`); older tasks match it by message and title. A queued wake for a deleted
task is dropped (`stillEndedTasks`). A result the chat already read with `task_read` is part of the
message and stays.
The chat does the same on the user's request with the `helpers` tool
([plan-and-subagents.md](plan-and-subagents.md#the-helpers-tool)); `tasks` lists tasks only, and says so
when there is none. The panel reads its tasks again when a turn starts or ends.

**Approvals.** (Auto, ADR 0147: the turn's `toolApproval.reviewer` also stands in front of a task's writing call, in `runNestedAgent`; a call it allows runs, one it sends on is refused as below. Its context (ADR 0156) is built the same way as a sub-agent's: the user's words are `deps.reviewUserMessages` of the turn whose deps started or resumed the run, the task's brief is labelled as written by a model.) A background task has no turn to park (a turn's sub-agent does:
[plan-and-subagents.md](plan-and-subagents.md#approvals), ADR 0147), so its
`NestedAgentSpec` carries no `relay`. A tool that needs the user's approval is
refused inside the run
(`createSubAgentApprovalGuard`); a run that was refused something ends
`needs_user` with the tools named in `blocked`. The woken chat can ask for them
on its own card, and `task_send` continues the task once they are approved.

**Test knobs** (e2e only): `BACKGROUND_TASKS_SWEEP_MS`, `BACKGROUND_TASKS_STALE_MS`.

**`task_send` and resume.** A running task takes the message at its next round
(`pending`, `takePending`); a message that arrives as the run ends starts the
next run itself. Any other state is claimed atomically (`claimResume`): the
thread keeps its messages, `runs` goes up, the last outcome is cleared, the
per-user cap is settled after the claim (past it the task goes back as it was).
The stored tool allowlist is intersected with what the resuming turn offers. A
large thread is compacted first (`compact.ts`: older tool results cut short,
then the oldest rounds replaced by one note, never splitting a call from its
result).

**Moving to the background.** `delegate` and `research` take a `background` argument (offered
where tasks are): it starts a task at once (`handoff.ts`, `startBackgroundTask`). A call that is
already working, also one that carries on after an approval, moves in two ways:

- **A message of the user** (`moveForMessage.ts`). The helpers of one reply watch for a waiting
  message ([public-api-send.md](public-api-send.md#messages-sent-while-a-reply-runs)) that names
  their reply. They look when they start or end, at each ring of the owner's `live` doorbell and every 10 seconds. They stay when
  the message could not be sent now (`wouldMakeWay`). All
  move or none: one left behind would hold the reply anyway. None moves when they do not all fit under
  the per-user cap (they look again when a task ends), or when there is no background access for
  their later run; each card's `activity` then says why the message waits. Once moved, the round
  ends and the reply makes way for the message. A message taken back afterwards changes nothing.
- **An app's request**, `POST /api/v3/conversations/:id/subagents/:uuid/background`, found by card
  id in `liveSubAgents.ts`. The web had a button for it until 0.102.0. Both registries are per process.

`NestedAgentSpec.move` stops the loop: a model request, or a round of Cerea's own reads, is cut off and
made again by the task. A round with a connector's call finishes first and is kept, as the call may
have acted; a call in it that would still need an approval is answered "not run" instead of asked
about. A Stop of the turn wins over a move, and does not reach the task afterwards. The thread so far
plus a note that it was moved becomes the task's, the call returns a note to the model (`movedText`:
answer the message, or say that the work carries on), and the card reads "Continues in
background". Room under the cap is reserved before the loop is stopped (`reserveTaskRoom`, per process): other
starts and resumes count it as taken, and the move is not refused, so no helper loses its work to the cap.

A helper that is paused for an approval is not working: the reply waits for the answer, and the message
with it. Its working siblings move all the same, so that nothing but the answer is left to wait for; the
answered helper then moves too.

**Routing eval.** `scripts/routing-eval.ts` has nine cases for the choice between a background task and
the turn (`routingEval/cases.ts`, `withTasks`): three long requests that should start a task, three
quick ones that should stay in the turn (`none`: no task call), two follow-ups that should resume the
earlier task with `task_send`, and one unrelated question after a task started. The five cases about
tidying helpers and deleting coding sessions are `withTasks` too. The model is shown the
real tool wording and preprompts (`builtinTools/backgroundTaskPrompt.ts`). Run it locally and on demand,
like the rest of the eval; it is never in CI.

**Hand-off eval.** `scripts/handoff-eval.ts` measures whether a chat's model hands work to a
sub-agent when it should and keeps it when it should not, with no hint in the request (ADR 0174 in
ai-stack). 40 cases (`textGeneration/handoffEval/cases.ts`): 20 that should hand off, 20 that should
stay. Twelve of them are held out (`heldOut`): they were written without sight of the second wording,
but that wording was finished after its author had seen them, so they test new subjects and are not a
fully blind test. The same kinds of request recur in both sets. The summary shows earlier and held-out
cases side by side, and `CASE=held-out` runs the held-out ones alone. On demand only, never in CI. It
needs a checkout and node 22, no `npm install`:

```bash
node scripts/handoff-eval.ts --dry-run        # cases, runs, the most requests; sends nothing
OPENAI_BASE_URL=https://example.com/v1 OPENAI_API_KEY_FILE=/path/to/key MODEL=<model> \
  node scripts/handoff-eval.ts
```

`REPEAT` (5), `CONCURRENCY` (2), `CASE` (ids, or `held-out`), `VARIANT` (today, sub-chats, sub-chats-2), `OUT` (`eval-output/handoff`);
`--list` shows the cases and `--summary` rewrites the summary without sending. Behind an HTTP proxy,
set `NODE_USE_ENV_PROXY=1`. Each finished run is appended to `<OUT>/<variant>-<model>.jsonl` and
skipped on the next start, so a stopped evaluation is resumed by starting it again; an errored run is
tried again and counts neither way. A run ends at the first round that hands off (recorded whole), at
a question, at a final answer, at a reply cut off by the token limit before any tool call, or after 8
rounds. A run that uses up its rounds without handing off is a miss on a hand-off case and is not
scored on a stay case; cut-off and errored runs are not scored. `<variant>-<model>.md` holds the hit
rates of the two kinds, to be read side by side, over everything recorded in the `.jsonl`, also when
`CASE` or `REPEAT` narrowed the latest start. Neither file holds the key or the endpoint.

The model sees the committed snapshot `handoffEval/prompts/<variant>.json` (system prompt and tool
definitions of an ordinary chat with delegate, research, background tasks and helpers), and simulated
tools over each case's fake web. It does not see what the app adds for one conversation: the time on
the latest message, memory, projects or connectors. A question written as plain text is not counted
as asking.

`VARIANT=sub-chats` tries one `hand_off` tool and a `sub_chats` tool in place of delegate, research,
background tasks and helpers; the live chat has neither. `sub-chats-2` is a second wording of the same
two tools. Their snapshots are derived from `today.json` (`handoffEval/subChatsVariant.ts`, which holds
each wording), and `subChatsVariant.spec.ts` checks that the files still match.
A variant is one entry in `VARIANTS` (which tools hand off) and one snapshot. To write them:

```bash
# today: captured from the live chat
HANDOFF_PROMPT_OUT=$PWD/src/lib/server/textGeneration/handoffEval/prompts/today.json \
  npx vitest run src/lib/server/textGeneration/handoffEval/emit.spec.ts
# sub-chats and sub-chats-2: derived from today.json; the file name says which one is written
HANDOFF_SUB_CHATS_OUT=$PWD/src/lib/server/textGeneration/handoffEval/prompts/sub-chats-2.json \
  npx vitest run src/lib/server/textGeneration/handoffEval/subChatsVariant.spec.ts
npx prettier --write src/lib/server/textGeneration/handoffEval/prompts
```
