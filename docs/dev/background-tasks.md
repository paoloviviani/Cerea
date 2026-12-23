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
  reviewer ask for a current one from the same grant ([plan-and-subagents.md](plan-and-subagents.md)). `BackgroundTaskRunner` (in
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

**Continue in background.** `delegate` and `research` take a `background` argument (offered
where tasks are): it starts a task at once (`handoff.ts`, `startBackgroundTask`). A call that is
already working registers in `liveSubAgents.ts` under its card id; the card's button
(`POST /api/v3/conversations/:id/subagents/:uuid/background`) asks it to move: the loop is
stopped (it runs on its own abort signal, which a Stop of the turn also ends, so a task never
inherits a turn's stop), its thread so far plus a note that it was moved becomes the task's thread,
the call returns a note to the model, and the card reads "Continues in background". Only a
round that finished is kept: the call in flight when the user clicks is redone by the task. The
registry is per process: a click that reaches another instance finds nothing and says it has
already finished.

**Routing eval.** `scripts/routing-eval.ts` has nine cases for the choice between a background task and
the turn (`routingEval/cases.ts`, `withTasks`): three long requests that should start a task, three
quick ones that should stay in the turn (`none`: no task call), two follow-ups that should resume the
earlier task with `task_send`, and one unrelated question after a task started. The five cases about
tidying helpers and deleting coding sessions are `withTasks` too. The model is shown the
real tool wording and preprompts (`builtinTools/backgroundTaskPrompt.ts`). Run it locally and on demand,
like the rest of the eval; it is never in CI.
