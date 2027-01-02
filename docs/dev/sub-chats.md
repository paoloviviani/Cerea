# Sub-chats

A sub-chat is a chat with a parent, `Conversation.parentConversationId`: the chat that started it
(ADR 0174). Nothing in the app creates one or queues work for one yet; there is no UI, tool or
route for them.

## Rules

- One level: a sub-chat has no sub-chats. The parent has the same owner.
- A sub-chat is in no list, search or count of chats, and does not count towards the chat limit.
- It is moved between projects and deleted with its parent, and cannot be moved on its own.
  Deleting the parent treats the sub-chat's agent sessions like the parent's.
- It is archived and unarchived on its own, and stays in the project. Its `archivedAt` never says
  that the parent is archived: an archived parent hides its sub-chats because they show only under
  it. A reader of `archivedAt` that reaches a sub-chat by id has to look at the parent too.
- `createSubChat`, `listSubChats` and `keepAsOwnChat` are in `server/subChats/index.ts`.
  `keepAsOwnChat` removes the parent and copies the parent's `approvedTools`; an archived sub-chat
  leaves its project then, as an archived chat is in none.

## The queue that runs them

One row of `subChatRuns` (`types/SubChatRun.ts`) for each task or follow-up: the parent's reply and
call (`toolUuid` is unique), the sub-chat, the identity, the task, and the ids of the two messages,
made with the row. Owner-keyed, deleted with either chat, in the data export.

| State     | Meaning                                                                     |
| --------- | --------------------------------------------------------------------------- |
| `queued`  | Waits for a place, a turn slot, its sub-chat to be idle, or `retryAt`       |
| `running` | Being started or answered, or parked, or something under the sub-chat works |
| `ended`   | `outcome`: `finished`, `failed` (with `error`), `stopped`, `interrupted`    |

- `queueRun`, the runner (`subChats/runner.ts`, started in `hooks/init.ts`), `settleSubChat`,
  `runResult`, `stopRuns` and `releaseRuns` are in `server/subChats/`.
- **Limits.** Six places for each user (`maxRunningSubChatsPerUser`), held by a row being started or
  run and by a sub-chat with a reply being written. A parked one holds none, so a reply that resumes
  can make it seven: the limit is on starts. The process's turn slots (`takeTurnSlot`) count too.
  One running row for each sub-chat (a unique index), so a follow-up waits in the queue.
- **Identity** is rebuilt as a parked turn's is (`rebuildIdentity`); no background grant is needed.
- **Put back, not failed:** no token for now or the model not checkable (`tokenWaits`, as a parked
  turn's, then `failed`), the user's messages a minute used up, the reply the task would follow gone
  (`parent_gone`), and a sub-chat found busy again just before the send. Sign-in gone or any other
  refusal: `failed`, worded in the owner's language.
- **The turn** is `driveTurn` under the row's ids. The message has `origin: "chat"`, which is never
  the user's words (reviewer, fetchable addresses, link check). It parks approvals like a woken
  chat, or follows `unattended` without parking.
- **After a restart** a task whose message is stored is never sent again.
- **Ended** means nothing under the sub-chat is at work (`atWork.ts`), read in the order work moves:
  replies running or parked, agent sessions, background tasks, wakes (queued ones only while
  schedules are on), messages of the user's waiting, then the chat and its replies again.
  `afterRun` asks at once, the runner's tick catches the rest.
- **Agent sessions** are read from `agentSessionChats`, unlike the wake's delay, which only knows
  what this process hears. One that is not `stopped` counts while its computer says it runs or
  waits for the user, and until its end was told (`answered`). A computer that says idle is believed
  after 30 seconds. One that cannot be heard is waited for `wakeConfig.maxWaitMs` (six hours, since
  first missed), then the row ends and its result says the outcome was not read. Without coding
  agents or schedules, sessions are not waited for. The same holds for a queued follow-up.
- **The result** is judged by one reply (`resultMessageId`): its text without thinking, cut to
  `SUB_CHAT_RESULT_CHARS`, and the names and ids of the files made up to it. What the chat grows
  later does not change it.
- **Stop** (`stopRuns`) ends the rows, and for one that was running holds the sub-chat's waiting
  messages, forgets its agent sessions (one may go on working on its computer, but no longer wakes
  the chat), cancels its background tasks, drops its wakes and stops its replies. Only where the
  chat still has that parent.
- **Keep as own chat** ends the rows first (`releaseRuns`); a reply being written goes on.
- **Deleted chats** take their rows with them; a row left behind is deleted, not ended.

Not wired yet: nothing calls `queueRun`, `stopRuns` or `runResult`; Stop does not reach sub-chats;
no result is delivered (`deliveredAt`); the parent does not wait; a sub-chat's files and the
addresses the parent may fetch are not shared with it; the reviewer is not shown the task as the
parent's.

## Leaving sub-chats out

`server/subChats/listed.ts` is the one way to say it:

- `NOT_SUB_CHAT` in a filter, for a read that fetches documents anyway;
- `isListedChat` on rows already read, for a read an index answers alone: project
  `parentConversationId` and have it in the index. A `null` filter fetches every document, messages
  and all, even when the field is indexed;
- `countListedChats` for counts: all matches minus the sub-chats, which a partial index holds.

The covering indexes (`database.ts`) carry the field: the event stream's, and the project one, which
also answers the ids of a user's past chats. `subChats/explain.spec.ts` measures both, and that the
other lists read no more documents than without the rule when there are no sub-chats. One exception:
the archived list and its search skip rows inside their index, so a later page now fetches the rows
it skips.

A new list, search or count of chats must use one of the three, and get a row in
`subChats/listing.spec.ts`.

## Races

A sub-chat can be created while its parent is deleted or moved. Whoever changes a parent
writes the parent first, then looks for sub-chats; `createSubChat` inserts, then reads the parent
again and follows it. Deleting removes the sub-chats, then the parent, then looks once more
(`removeLateSubChats`). A sub-chat kept as its own chat while its parent is deleted stays.

## Every read of `conversations`

237 places in the code (specs not counted) when the rule was added.

### Left out

| File                                                                                     | What it does                                                   | Why                                                              |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------- |
| `server/conversation/list.ts`                                                            | Chat list, archived list, title and content search (v2 and v3) | A list of chats                                                  |
| `server/api/v3/events.ts`                                                                | The event stream's conversation list                           | Says chats appeared, changed or went; filtered in code           |
| `server/conversationProject.ts` (`ownProjectChats`)                                      | A project's chats (v2 and v3)                                  | A list of chats                                                  |
| `routes/api/v2/projects/[id]/conversations`, `routes/api/v3/projects/[id]/conversations` | `othersCount` and the user's own count                         | A count of chats                                                 |
| `server/projects.ts` (`projectView`)                                                     | A project's chat counts                                        | A count of chats                                                 |
| `server/projects.ts` (`searchPastChats`)                                                 | Past-chat search                                               | A search of chats                                                |
| `server/projects.ts` (`indexConversation`)                                               | Project memory indexing                                        | Never indexed, so never found                                    |
| `server/conversation/create.ts`                                                          | The chat-number limit                                          | Sub-chats do not count                                           |
| `server/abandonedFirstChats.ts`                                                          | Removes failed first chats                                     | A failed sub-chat is its parent's; a chat with sub-chats is kept |
| `server/conversation/manage.ts` (`deleteAllConversations`)                               | The number returned                                            | Deletes sub-chats too, counts chats                              |

### Follow the parent

| File                                                                 | What it does                                                                       |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `server/conversation/manage.ts`, `routes/conversation/[id]` (DELETE) | Delete, with sub-chats, their stored things and sessions                           |
| `server/projectManage.ts`                                            | Project deletion: sub-chats are deleted or detached as their parents are           |
| `server/conversationProject.ts`                                      | Move, remove and detach (also when the parent is archived); refused for a sub-chat |
| `server/code/panel/sessionChats.ts`                                  | A session of an archived chat's sub-chat is put away with it                       |

### Kept in

| File                                                                                                       | What it does                                | Why                                                     |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------- |
| `routes/api/v2/export`                                                                                     | Data export                                 | The user's data; each sub-chat carries its parent's id  |
| `server/identity/erasure.ts`, `userKeyedCollections.ts`                                                    | Erasure and account merge                   | Owner-wide                                              |
| `server/knowledge/orphanSweep.ts`, `server/files/orphanAttachments.ts`, `server/artifactVersions/prune.ts` | Sweeps                                      | Housekeeping of stored things                           |
| `server/customModelWrites.ts`                                                                              | Moves chats off a deleted custom model      | Every chat of the user needs it                         |
| `jobs/refresh-conversation-stats.ts`, `migrations/routines/*`                                              | Statistics and migrations                   | About the data, not a list                              |
| `server/knowledge/transcripts.ts`                                                                          | Which transcripts are the reader's own      | An ownership check; no sub-chat has one                 |
| `server/code/panel/startedSessions.ts`                                                                     | Sessions the delete dialog offers to delete | They go with the parent; reported under the parent's id |

### Lookups by id

The other places (about 180) read or write one chat, or a given set, by id: the chat page's
routes, the generation pipeline, `/api/v3` for one conversation, files and editors, wake-ups and
session bookkeeping, and the queue above (the sub-chat of a row, its parent's one reply). They are
unchanged: a sub-chat is a full chat.

## Open

For when sub-chats get a UI; all unchanged for now, so a sub-chat would show in them:

- The Artifacts pages (`server/artifactsList.ts`, `server/api/v3/artifacts.ts`) list a sub-chat's
  files under its title, also when its parent is archived.
- `GET /api/v3/agents/conversations` (`code/panel/sessionChats.ts`) links a session to the sub-chat
  that started it, a chat the sidebar does not list.
- Waiting cards (`/api/v3/approvals`, `/api/v2/browse/approvals`) and the live feed
  (`/api/v2/generations/live`, and the reply, approval and waiting events of `/api/v3/events`) name a
  sub-chat like any chat. Leaving it out would leave a card with nowhere to answer it.
- A schedule can be pointed at a sub-chat by its id; the picker does not offer it.
- The public API's view of one conversation does not say it has a parent.
- `keepAsOwnChat` does not check the chat number limit, although the kept chat counts towards it
  from then on. Decide what happens at the limit when the action gets a UI.
