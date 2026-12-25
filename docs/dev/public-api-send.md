# Sending, stopping and waking (`/api/v3`)

ADR 0169, section 7. Reading and following: [public-api-stream.md](public-api-stream.md).

| Where                                    | What                                             |
| ---------------------------------------- | ------------------------------------------------ |
| `src/lib/api/v3/send.ts`                 | Schemas                                          |
| `src/lib/server/api/v3/send.ts`          | The claim, the order of storing, undoing         |
| `src/lib/server/generation/startTurn.ts` | A turn's checks and storing, shared with the web |
| `src/lib/server/generation/runTurn.ts`   | The run, shared with the web                     |
| `src/lib/server/generation/stopReply.ts` | The stop of one reply                            |
| `src/lib/server/generation/replyStop.ts` | What a run reads to know it was stopped          |

The web's chat page sends here too, then follows the reply's events. The older
`POST /conversation/{id}` uses the same two modules, with a sink that writes the run's updates as
JSON lines; `/api/v3` passes a sink that does nothing, and the run goes on after the answer. A
scheduled or woken turn (`schedules/chatTurn.ts`) passes a sink that only notes how the turn ended.

## Sending

`POST /api/v3/conversations/{id}/messages` answers 202 `{messageId, replyId, eventNumber}`.

| `mode`  | Needs                                                                            |
| ------- | -------------------------------------------------------------------------------- |
| `send`  | `messageId`, `replyId`, `parentId` (absent only in an empty chat), text or files |
| `edit`  | `messageId`, `replyId`, `targetId` (a user message), `text`                      |
| `retry` | `replyId`, `targetId` (a reply)                                                  |

Files are `uploads` (ids from `/uploads`, [uploads.md](uploads.md)) or `files` the chat already has,
by `fileId` and `versionId`. `abilities` is what the client can run itself (`python`); it is kept on
the reply as `clientAbilities`, so a reply that parks goes on with them. The web marks its replies
`["python"]`; a scheduled or woken turn has no browser and is left unmarked.

A reply keeps the abilities of the client that asked for it (ADR 0169 section 9), also when another
client answers its approval: a reply asked for by an app without `python` runs no code in a browser
because the web allowed the call.

## Refusals

A client reacts to some by their code:

| `code`              | What it means                                  | What to do                        |
| ------------------- | ---------------------------------------------- | --------------------------------- |
| `message_not_found` | 404: `parentId` or `targetId` is not there     | Read the chat again, then send    |
| `model_gone`        | 410: the chat's model is no longer there       | Change the chat's model           |
| `gone`              | 410: this send's reply was stored, then erased | Do not repeat; new ids send again |

The web's own session differs from an app in two ways: a `send` is not refused with
`reply_running`, and one with neither text nor files is taken (its empty files are dropped). Both
are what the page's older send did. Sentences come in the user's language.

`reply_running` (409): the branch a `send` continues has a reply that is running, waiting or
awaiting input. An `edit` and a `retry` make a new branch and are allowed. Two sends at once on one
parent may both become branches.

### What is stored before the answer

The user message and the reply (one update), the uploads marked as used, the generation row, the
turn state `running` and the log's first event. So a client can follow the reply and stop it as
soon as it has the answer. Any failure removes what was stored and frees the claim: a repeat starts
over (but see "A call that was only slow" for a call that had taken over). A run of `/api/v3` never
goes on without its log.

A chat on the user's own model (or a custom model based on one) whose list cannot be read from the
gateway is refused with 503 `gateway_unavailable` and nothing is stored: no other model stands in.

### Repeats

The client chooses the ids. `messageSendClaims` has one row per (conversation, `replyId`), with a
SHA-256 of the normalised input, `starting` or `started`, a lease and the run ids it gave the reply.
The hash covers `mode`, the ids, `text`, `uploads`, `files` and `dictated`. `timezone`, `location`
and `abilities` say where the client is, not what it sends: a repeat that differs there is the same
send, and what the first call stored stands.

- Same ids and content: the first answer, or 410 `gone` once the reply was deleted. While the first
  call is still storing, the repeat waits a few seconds, then answers 503 with `Retry-After`.
- Same `replyId`, other content: 409 `send_mismatch` (but see "A call that was only slow").
- A call that stops renewing its lease (30 s) is taken over by the next repeat. Messages that carry
  one of the claim's run ids are its own: they are not added again, the old run's records are removed
  (nothing ran) and a new run is started. Uploads are taken and confirmed again.
- A claim expires after 30 days, and goes with its conversation. After that a repeat is 409
  `id_in_use`.

A process that dies after `started` leaves a run that never began: the reaper ends it like any
interrupted run.

### A call that was only slow

The call that lost its claim may go on. It must not write:

- A run id is recorded on the claim only while the call holds it.
- The claim is checked right before the messages are stored. A repeat that finds them stored
  meanwhile goes on with them.
- Before and after the generation row, the turn state and the first event, the run checks that the
  call holds the claim and that the reply still carries its run id. Failing that, it removes its own
  rows only.
- A turn state records when its run id was made (`producerAt`): an older run cannot take it back.
  Likewise the generation row carries that time, so it never counts as newer than the run that took
  over.
- Undoing deletes the messages only while the reply carries one of its run ids, in the same write.

It then answers what the other call answered, or 503. A chat deleted during a send answers 404 and
keeps no turn record.

A call that took over and then fails does not delete the claim, because the earlier call may still
store its messages. It leaves the claim with no holder: the next repeat takes it at once, knows any
such messages as its own and goes on with them instead of answering `id_in_use`. Other content with
that `replyId` is not held to it, since nothing was sent: it deletes the claim and is a new send, and the
earlier call, if it goes on, removes only its own messages and answers `send_mismatch`. Where the
earlier call's messages are already there, the new send is 409 `id_in_use`: new ids send it.

## Stopping

`POST .../messages/{messageId}/stop`, body `{}` or `{"lastEvent": n}`; 200, safe to repeat. It
stops that reply only. The web's Stop calls it for each reply of the chat that runs or waits. The
older `stop-generating` is for the whole conversation and works as before, on these replies too. A run that honoured a stop also removes the web's stop marker, unless its own reply was
stopped and another run of the chat is going.

The stop is written on the reply's running generation, which the run polls every 300 ms in whatever
process it is, and also before it first asks the model. A run in the same process is aborted at
once. What the reply had parked (a timer, a code run, an approval, a helper, a question) is closed
(`endRoundOnStop` with the message). With `lastEvent` the text is cut to what the events up to that
number had given. A reply that has ended is not touched.

A stop may name a reply whose send is not answered yet (a claim still `starting`): it is kept on the
claim and answered 200, and the run reads it before it asks the model. Before the send is claimed the
reply does not exist: 404. A stop kept this way ends with a send that fails, so do not repeat a send
that was stopped. The web sends it with `keepalive` when the page is closed or reloaded
while a stopped send is unanswered.

## Messages sent while a reply runs

A second send is still refused with `reply_running`. Instead, `POST
/conversations/{id}/waiting-messages` stores the message on the server, which sends it when the reply
named in `waitsFor` ends, whether or not the sender is still there (ADR 0172,
`generation/waitingMessages.ts`). `GET` lists what waits; `DELETE .../{messageId}` takes one back.

- **Repeats.** The client chooses `messageId` (a version 4 UUID). The same id and content again is
  answered with the same message (`state: "sent"` once it went); other content is `send_mismatch`,
  and a withdrawn one `gone`. A sent or withdrawn id is remembered for 30 days, without its content
  but for the ten minutes below.
- **Withdrawing.** The content goes to one caller. It names its withdrawal with `?take=` (a version 4
  UUID); the same `take` within ten minutes is answered the same content, so a lost answer loses
  nothing. Another `take`, or none, is `not_found`. The row keeps text, files and uploads for that,
  never the location; the sweeper removes them after `keptUntil`, and an expired one is not answered
  before it does. A repeat releases the uploads only if the first call did not get to it. The web
  page keeps one `take` per message with what it was for (cancel, or give back) and repeats an
  unanswered `DELETE` with it, a 500 included: a few times at once, then at each reading of the
  list. The line stays until it is answered; a refusal ends it.
- **Withdrawn before it arrived.** A `DELETE` that finds no row for a version 4 id leaves a
  `withdrawn` marker (no content, no fingerprint) and answers `not_found`. The `POST` that follows,
  or that was still being processed, answers `gone` whatever it says, and lets its uploads go.
- **What it takes.** Text, `uploads` and `files`, as a send does; at most 10 per chat. Its uploads are
  kept while it waits, and `GET /uploads/{id}/content` reads their bytes back.
- **When it goes.** When that reply ends, never while it runs or waits on a timer, an approval, a
  question or code; at once if it has ended. A message that waited behind another follows the reply
  that one got. It goes as an ordinary send with `parentId` that reply, so the user's model, spend and
  limits are checked then. An app's message also waits while any reply above that one is live, as
  its send would be refused (`reply_running`).
- **Steering.** A message that waits for a reply working with tools ends that reply when its current
  round of calls is done. An app sees nothing new: the reply ends `done` (never `stopped` or
  `failed`), with the text and tool results it had and possibly no text at all, then the message is
  sent and the next reply starts under it and carries on. A reply that has run no tool yet, or is
  only writing, goes to its end first; a parked one ends once it is resumed. The model is told with
  that message that it came while it was working. `/api/v3` publishes neither mark (`madeWay` on the
  reply, `sentWhileWorking` on the message).
- **Only for a message that can go** (`reserveForReply`). The reply goes on, and the message follows
  it, when the sender could not send now: no usable sign-in, a message limit reached, or for an app a
  live reply further up. Otherwise the message is reserved in the same step: it still reads
  `waiting`, but a withdrawal answers `conflict`; either Stop still holds it, and the reservation
  lapses after a minute if the run dies. A reply past the history budget keeps a line naming the
  calls it ran, so that it never drops out of the thread.
- **Which reply.** A message naming an older reply of a branch is stored as waiting for the newest
  one there (`waitsFor` in the answer).
- **Merging.** Consecutive messages of one session go as one, texts joined by a blank line. Another
  session's go in the turn after, as does what would not fit one message (files, their total size,
  text).
- **Who it runs as.** The sender, never the run it waited for: after a scheduled or woken run it is
  still a typed message, under the chat's approvals. Only a delivery made by the request that added it
  uses that request's token; any later one takes a current one from the sender's sign-in while there
  is one, and from the background grant otherwise. No token is stored with it.
- **States.** `waiting`; `sending` (with `sentMessageId` and `replyId`, chosen and stored before the
  send, so a restart repeats it with the same ids; it can no longer be withdrawn, `conflict`);
  `held`: the reply was stopped (either stop, also one that reaches a reply as it ends) or failed, or
  the send was refused, then with `refusal` (`code`, `detail`). A held message is never sent by
  itself: withdraw it and give it back to the user. A Stop that comes while it is `sending` holds it,
  or stops the reply it gets.
- **Following.** `waiting_messages` on `GET /events` ([public-api-feed.md](public-api-feed.md)).
- **Removal.** Deleting the chat, or the reply a message waits for, deletes the message.
- **One batch per chat** is sent at a time (the unique index on its leader). The batch is read again
  once claimed, and only its holder marks it sent or held. Rows left `sending` with no leader are
  settled by the sweeper.
- **The web page** takes held messages back into the box in one tab: the one that pressed Stop, else
  a visible one that gets the oldest first. A message not yet stored is kept in the chat's draft when
  the user leaves or reloads.

## Waking

`POST .../messages/{messageId}/wake` ends the timer of a waiting reply, as the web's wake does
(`wakeTurn`). 409 `no_longer_waiting` when it is not waiting on a timer; a wait for code ends only
with its result.

## An app's sign-in during a run

A run renews its gateway token from the background grant (`textGeneration/utils/freshAuth.ts`). For an
app's run it asks only while the app's sign-in is active, and of the grant that sign-in was allowed
over. A removed app's running reply goes on with the token it has and gets no new one.

A background task that an app started is held to that app's `sessionId` (`appSession`, with
`appStarted`) from then on: the app's reply that called for it, or the app that moved a web reply's
sub-agent to the background. A task the web started is held to whoever last sent it a message
(`task_send`): an app's reply gives it that app, at once when the task is not running and otherwise
when the message is taken up; a web reply ends the hold, at once, and is never refused. A coding-agent
session keeps the `appSession` of the reply that last started or prompted it (`agent_start`,
`agent_send`); a prompt from the web, by a reply or typed in the session's own page, removes it. An approved call counts as made by whoever answered the approval. A sign-in
ends when the app is removed, lapses, or the grant it was allowed over is gone
(`appSignIn/runSignIn.ts`).

- Every run of the task checks the sign-in before it takes a token, also a follow-up (`task_send`,
  which is refused outright for a task an app started). Once it has ended the task fails with "The app that started this task
  is no longer signed in." and takes no token. A run already going renews as before.
- The turn that an end starts (`code/chatWake.ts`), of a task or of a session, runs under the app's
  `sessionId`. With the sign-in ended there is no turn: the chat is marked unread and the user is
  notified. Tasks and sessions of ended sign-ins are left out of a wake that reports others.
- A wake that mixes web and app work runs as the user's own turn.

Not held to any sign-in: tasks and sessions started on the web or by a schedule that no app's reply
sent anything to since the web last did.

What removing an app does not stop:

- A schedule made in an app's reply (confirmed there, or made at once under Allow) is the user's own. It keeps running after the
  app is removed, and it is listed under Schedules.
- An agent session that is already running on a computer goes on. Removing the app only stops the
  chat turn that its end would have started.
