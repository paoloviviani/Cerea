# Scheduled actions: the framework and the executor contract

A schedule is a row someone owns that says "at these times, do this". **The core
is kind-agnostic** (`src/lib/server/schedules/`); two kinds exist, `"agent"` and
`"chat"`, each **one executor file plus its registration**. The pieces:

- `recurrence.ts`: presets (every N hours, daily, weekdays, weekly) and a cron
  expression, validated and iterated with **croner** (MIT, no dependencies;
  wall-clock times in an IANA zone, DST: a skipped time runs once at the first
  instant that exists, a repeated one once at the first). The **15-minute floor**
  is enforced here only: a cron expression is sampled and refused if any two of its
  next 400 occurrences are closer, and a seconds field is refused. "Every N hours"
  counts elapsed hours from `anchorAt`, not clock hours.
- `scheduler.ts`: the loop (30s, started in `hooks/init.ts` like the sweepers).
  `claimDue` takes one due row with a single `findOneAndUpdate` whose filter pins
  the `nextRunAt` it read and a free lease, and whose update **advances
  `nextRunAt` first** and sets the lease; two instances cannot both win. Lateness
  past 2 minutes is downtime: one catch-up if under half the interval late (cap
  1h), else a `missed-downtime` row. Three consecutive `failed` runs disable the
  schedule (the core counts, executors do not). `runNow` takes the same lease.
- `again.ts`: what a run may do to its own schedule, `planAgain` and `stopByRun`, and their limits.
  Every write is filtered on the row as read, so a user's switch-off is never undone.
- **Planned checks.** `again: { at, note }` is one extra run; `nextRunAt` stays the one instant the
  scheduler claims: the earlier of the next timetable occurrence (ignored at `maxOccurrences`) and
  `again.at`. `claimDue` says which is due (both: one timetable run, with the note), takes `again` off
  in the same update, and counts `extraRuns` (back to 0 when the timetable fires or the user edits). A check whose run was
  skipped or found the computer offline is planned again (`tryCheckLater`).
  An `again` run does not count towards `maxOccurrences`, is made up if under an hour late, and at the
  cap leaves the schedule off unless it planned another. The cap switch-off is filtered on the row, so
  a check planned during the run survives it; every fault switch-off drops `again`. A schedule off
  only by its cap (`offByCapOnly`) is the one kind a run can switch back on.
- **A run's note** is the previous run's model's text: it goes after the prompt (`noteLine`), and
  such a run's prompt is never counted as the user's words (ADR 0156).
- **Creating from a run**: `createdBy.byRunOf` names the schedule whose run made one. Its runs, and
  every run on Ask, are not offered the chat's `schedule` tool, and the runs of one schedule keep at most 3 running. The chat
  run's tools are `this_schedule` (no gate) and `schedule` (the usual gate); a machine uses the
  `schedule.again` call.
- `store.ts`: owner-scoped CRUD. Another person's id is a 404, never a 403. The
  per-user cap (`CHAT_SCHEDULES_MAX_PER_USER`, 20) is settled after the insert, so
  racing creates cannot exceed it. `limits.ts` holds the kill switch
  (`CHAT_SCHEDULES_ENABLED`, on unless exactly `false`).
- Two collections: `schedules` and `scheduleRuns` (a row per occurrence
  _considered_, fired or not: the audit record, TTL 90 days). Both are in
  `identity/userKeyedCollections.ts` (erased with the account, moved on a merge).

**The executor contract** (header of `executors.ts`, the source of truth):

```ts
registerExecutor({
  kind: "agent",
  available?: () => boolean,          // false: the core leaves its rows alone
  validateTarget(target, { userId }), // -> { ok, target } | { ok: false, error }; check what the CALLER owns
  describeTarget(target, { userId }), // -> short label for a list; cheap, never throws
  run({ schedule, scheduledFor, trigger, previousRun, now }), // -> { status, detail?, result?, disable? }
});
```

The optional hook `precondition(userId)` (a reason the person cannot have a schedule of the kind
running yet, checked on create-enabled and on switch-on) lets a kind that runs with no signed-in
session depend on something of the person's (chat: the background grant); the agent executor sets
none.

`target` is opaque to the core. `run` returns what happened (`sent`,
`skipped-still-running` after looking at `previousRun`'s output, `missed-offline`,
`failed`) and `disable` switches the schedule off with a reason. The core never
imports an executor; `hooks/init.ts` imports the executor files for their
registration.

**The agent executor** (`server/code/scheduleAgentExecutor.ts`) uses `MachineLink`
ops: the panel's own (`session.create`, `session.setMode`/`setModel`,
`session.setPermissionMode`, `session.prompt`). Its target is `{ deviceId,
workspaceId, sessionMode: "new" | "existing", sessionId?, modeId?, modelId?,
permissionMode, step?, labels }`; the device must be the
caller's own, paired. Things that bite:

- **`step` says what `permissionMode` cannot.** A stored `permissionMode: "allow"` means Auto
  (ADR 0109) and always will. `step: "allow"` is Allow; `step: "session"` (existing session only, stored
  beside `ask`) leaves the session's own step and writes no audit row. Beside any other `permissionMode`
  it is ignored. A field of its own, so an older
  Cerea or app still reads the row; a save without it drops it;
- **a run on a reused session is put back** (`code/scheduleStepRestore.ts`, collection
  `scheduleStepRestores`, TTL 90 days). The row is written before anything changes, and holds the step and
  the agent mode as separate halves (before, set), Cerea's recorded step and the session's `createdAt` (a
  reused id is a new session). It is restored when the session ends (`push/watch.ts`, scheduled runs
  included), at once when the run fails before its prompt, and by the executor's `sweep` on the scheduler's
  tick. A busy session waits; a half the user changed, here or in Cerea, is left alone, and a stricter step
  the user chose that did not arrive becomes the one to go back to. A run preparing the session, a restore
  and a user's choice take one lock per session (`migrations/lock.ts`). A user who does not get
  it writes the choice as what comes back, and the run, which checks the row's `rev` before each change
  and the prompt, fails. A run that finds the session busy under the lock is skipped. The restore writes the earlier
  `permission.mode` record again (`ask` when there was none), so `code/relay/policy.ts` reads it. A
  `session` run fails while an earlier run's step cannot be put back;

- a session a schedule starts is titled `<name> · YYYY-MM-DD HH:mm`; the tree
  marks it with a clock by matching that tail (`isScheduledTitle`), not by a wire
  field;
- the permission word is set **before** the prompt; the machine's ceiling caps it as everywhere;
- **coordination is the session's word, not a grant.** There
  are no schedule coordination options and the executor never calls
  `session.grantCoordination` (deprecated, a no-op in galopin). A run's
  `session_list`/`session_read`/`session_send`/`session_spawn` follow its word:
  a stored `allow` without `step` runs as Auto (ADR 0109), where
  coordination inside one workspace runs (another workspace and a subagent's send still ask). A stored `canMessage`/`canSpawn` of an older schedule is read and
  dropped on the next normalisation; the agent tools' retired `coordination`
  argument is accepted and ignored;
- **who wrote the prompt** (ADR 0156): `promptWrittenBy` (`person` | `chat` | `agent`) is stamped by the
  caller of `createSchedule`/`updateSchedule` through `options.promptWrittenBy`, never from the body, on
  every create and every update that changes the prompt (the person's API routes say `person`, the chat's
  schedule tool `chat`, `machineCalls.ts` `agent`). A caller that does not say leaves it unset on a changed
  prompt, which reads as not the user's words; saving the same text again keeps the stamp. A scheduled chat's
  message gets `origin: "schedule"` only when `promptIsPersons` (`schedules/promptAuthor.ts`) says a person
  wrote the current text; a row from before the field counts only if it is a `chat` schedule whose creator is
  absent or a person (an agent can rewrite any `agent` schedule's prompt on its machine), so old `agent`
  rows are never trusted;
- **agents make schedules too**: `server/code/machineCalls.ts` answers the
  machine's `call` frames (`schedule.context|list|create|update|delete|again`) as the
  device's owner, through `createSchedule`/`updateSchedule` and this executor's
  `validateTarget`, with the agent's own refusals on top (mode no looser than the caller's, where another
  session's own step counts as `allow`, and its own session counts as what it goes back to after a run; naming a `permissionMode` drops `step`; `session: "this"` with
  `allow` stores `step: "session"`; 5 running agent-made schedules per
  machine, 10 changes per machine per hour with pause/delete exempt, this
  machine's schedules only). Its `agentMode` is the target's `modeId`
  (default `build`, not bounded by the caller). `createdBy` is passed by the caller of
  `createSchedule`, never read from a body; the welcome advertises
  `features.machineCalls`. Specs: `machineCalls.spec.ts`, and `FakeMachine.call()`
  sends a `call` from tests;
- **every scheduled prompt starts with one header line**
  (`schedules/runHeader.ts`): `[Scheduled run of "<name>", <timetable>
(<timezone>); previous run <ago | none>; [an extra check ...;] you can check again later or stop
this schedule]`, a blank line (then the previous run's note and another, if the run left one), then
  the prompt as written. None of it is stored on the schedule.
  galopin's `delegation` skill (`agent/internal/backend/opencode/skill.go`) has
  a "When you run on a schedule" and a "Scheduling work" section that read it;
  change the header and the skill together;
  **The chat executor** (`schedules/chatScheduleExecutor.ts`; spec beside it). Target
  `{ mode: "continue" | "new", conversationId?, model?, projectId?, billingGroupId?, labels }`;
  "new" copies model and project from the chat it was made from and then does not
  hang on it. Things that bite:

- **A run is a chat message's own turn**: `driveTurn` (`chatTurn.ts`) calls
  `generation/startTurn.ts` and `runTurn.ts`, as the web's send and `/api/v3` do, with a
  `locals` whose `token` is the user's own and `scheduledRun` set; do not write a second
  pipeline. A new chat is made with `conversation/create.ts`. `locals.scheduledRun` is what the pipeline reads: the
  prompt says Python cannot run (`preprompt.executionAvailable`), `getEnabledBuiltinTools`
  drops every `mayPark` tool (the sandbox, questions), offers `this_schedule` and, unless a run made
  the schedule, `schedule`, and
  `executeToolCalls({ toolApproval.unattended })` refuses what would open an approval card
  in the sub-agent's words. Anything new that parks the turn must set `mayPark`.
- **The run returns once the turn ends or after `chatRunConfig.earlyWindowMs` (25 s)**,
  so a long turn is not held against the 2-minute lease. A gateway refusal is fast, so it
  lands in the window; one that ends later is announced (unread mark
  `Conversation.scheduledUnread`, push) and, if it failed, is settled by the core (`settled`). The unread mark is cleared by `GET /api/v2/conversations/[id]`.
- **Unattended.** `locals.scheduledRun = { permissionMode }`; `executeToolCalls({ toolApproval.unattended })`
  refuses whatever would open a card, and an Ask run is given manual policy and no grants first.
- **The background grant** (`schedules/grants.ts`, collection `scheduleGrants`): one sealed OIDC
  refresh token per person, written by `updateUser` on every login (which then strips the
  session's own copy: IdPs rotate refresh tokens, so every holder would go stale). Everything
  that needs an access token (a browser session in `auth.ts` `findUser`, a scheduled run)
  calls `accessTokenFor`, which serialises per person with a DB lock, writes the rotated token
  guarded on the one it replaced, and caches the access token. Only a refusal ends a sign-in or a grant:
  `invalid_grant`, or a 500 `server_error` (a revoked chain); and a changed subject drops the grant. The
  chat schedules stay on and skip until a new login. With no verdict on an expired session, `/login*` and
  `/logout` (with `/healthcheck` and `/.well-known/`) are served with no user and everything else answers
  503, a page load with a link to `/login`, cookie and session kept; a copy of a token stops being used a
  minute before its end, or half of the time left when received if less (`tokenUseEnd`);
  logout keeps it; erase and merge drop it (IdP revocation best effort). Nothing else ends it: it is
  also the sessions' refresh credential, so users cannot switch it off for schedules, and deleting
  schedules leaves it. `/api/v2/user/schedule-grant` and `/api/v3/schedules/access` only say
  whether there is one. No refresh token
  or no `CHAT_SECRET_KEY` leaves the session path exactly as before. `grants.ts` loads `auth.ts`
  lazily (and `auth.ts` loads it lazily): they reach each other through the identity code.
- **Asking for `offline_access`** (`auth.ts` `loginScopes`, `OfflineMode`): Authelia cannot remember a consent
  that includes it, so the first sign-in on a browser asks, then the `hfChat-bgAccess` cookie says "settled" and
  later sign-ins skip it; the callback asks once more (`/login?offline=1`) when the person has no grant. An
  `invalid_scope` for it retries without and remembers per process; `OPENID_OFFLINE_ACCESS=off` disables it.
- **Permission mode** (`schedules/permission.ts`): `ask` | `allow` in the target, never looser than
  the user's approval setting (checked on create, edit and again at run); `approvalStateFor`
  gives an Ask run manual policy and nothing pre-approved.
- **A run that returns `sent` early** carries `outcome.settled`; the core rewrites the run
  to `failed` and counts it when the late result fails. At most `chatRunConfig.maxConcurrent` (100)
  scheduled and woken turns run in a process: a scheduled run past it is skipped, a wake is tried again
  15 seconds later. The model server is meant to be the limit, not this number. Measured 2026-12-29 with a
  stand-in model on 4 cores: 100 turns at once all finished, with one core busy at about 2,900 tokens a
  second in total and 650 MB of memory. A chat waiting in the model server's queue still ends at the silence
  limits and the turn cap: `CHAT_STREAM_IDLE_TIMEOUT_MS` until the response headers come,
  `CHAT_STREAM_TOOLCALL_IDLE_TIMEOUT_MS` after them in a step with tools. Pystino holds the headers back until
  the first byte on an alias with several targets. Such a run, or one refused by `USAGE_LIMITS`, is `failed`
  and counts towards the three in a row that switch a schedule off; a skipped one does not.
- **The `schedule` tool** (`builtinTools/scheduleTool.ts`) is gated by `toolInvocation` like any
  acting tool: Ask a card, Allow runs, Auto the approval model. A grant never covers it
  (`noStandingGrant`), a turn nobody started (`startedByNobody`, from `locals.forSchedule`) always
  asks (`alwaysConfirm`), and a proposal `parseScheduleToolArgs` refuses opens no card. The mode in
  the args is clamped to the gate's policy, and that clamped copy is what is made. A card's click
  runs `createScheduleFromChat` from `mcp/resumeElicitation.ts`; a call the gate let run, or one
  confirmed on a code run's card, runs it from `execute`, which creates nothing without
  `ctx.cleared`. Creations are serialised per user in the process, so parallel calls keep to the
  limits. `ToolApprovalCard` draws the card from the args; no "for the conversation" button.
- **Access**: `requireSchedulesAccess` (`schedules/api.ts`) lets every signed-in user in;
  agent schedules also need the /code panel for them (`agents`), and the routes answer 404
  for the other kind. The page is `/tools/schedules` (Tools, section Schedules; `/schedules` and `/code?view=schedules` redirect to it), the same `SchedulesPanel`,
  whose editor and history the frame titles as items (`offerItem`, `addressed`);
  the editor's chat half is in `ScheduleEditor.svelte` (`kind`).

- API: `/api/v2/code/schedules` (+ `/[id]`, `/[id]/run`, `/[id]/runs`, `/preview`).
  It is under `/api/v2/code/`, so the 7-day sign-in guard covers it by prefix;
  `stale-guard.spec.ts` lists every route file and fails on a new one.
