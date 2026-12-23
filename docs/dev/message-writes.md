# Writing messages

A conversation is one MongoDB document with its messages in an array, linked into a tree by
`ancestors` and `children`. Several writers share it: two tabs or devices, a turn the parked
sweeper resumes, a delete, background notes. **None of them writes back an array it read
earlier**: the write would drop or bring back whatever another one did in between. Each write is
one atomic update of what that writer owns, addressed by message id, never by position.

The writers of a turn are in `src/lib/server/conversation/messageStore.ts`.

## A turn

1. **Send** (`appendTurnMessages`): one update pushes the new user and assistant messages at the
   end of the array and adds their ids to the stored parent's `children` (which may be missing).
   It applies only while none of the ids exists and the parent still does. Otherwise nothing is
   written and the send answers 409 (id in use, or parent gone: the client reads the conversation
   again) or 404 (conversation gone). The first messages of an empty conversation require it to
   be still empty. The same update sets `updatedAt` and `lastActivityAt` and unarchives.
   Answering a parked prompt creates no message (`startResumedTurn`, which also sets or clears
   the answer's `scheduledTurn`).
2. **While it runs**, the generation writer materialises the answer every few seconds
   (`generation/writer.ts`).
3. **Saves** (`saveTurnMessage`), on a detached client, at the end, and again once the end is on
   the message: only the answer, only the fields a turn owns: `content`, `reasoning`, `files`,
   `routerMetadata`, `stats`, `interrupted`, `updates`, `materializedSeq`, `updatedAt`. A field the
   turn never held stays as stored; one it holds as `undefined` is removed. `children`, `score`
   and `generationId` are not the save's to write. A deleted message or conversation matches
   nothing, so nothing is recreated.
4. **Project memory** (`indexConversation`) reads the messages from the database, not from the
   turn, together with the chat's `projectId`: at the end of a turn it is the current one that
   counts. An answer whose run is still going is left out; that run's own end indexes it. After
   writing it reads again: a delete or another branch's answer in between means writing again
   (at most three times), and after a delete what is left is always written again, also
   when the deleted answer was still being written. A chat that
   moved or went meanwhile has its transcript removed from that project only.
5. **The title** is written only where it is generated (`saveGeneratedTitle`, which never
   replaces one the user typed), not by the saves.

One limit: `updates` is replaced as a whole. A background writer that pushes an entry onto the
answer of a turn that is still running (a stopped helper's card, say) can have it overwritten.

MongoDB 4.4 refuses a `$set` whose value has a key starting with `$` inside a message (a tool
argument, a JSON schema in a tool's output). The end save and the periodic one then write it
again with `＄` in its place (`conversation/dollarKeys.ts`); newer servers keep the key as is.

## Other writers

- **Delete** (`deleteMessageSubtree`): one update removes the message and its descendants.
- **Older conversations** without `rootMessageId` are converted by `storeAsTree`, conditional on
  still having none, and then read again.
- **Compaction summary** (`saveCompaction`): one update sets `compaction` on the last covered
  message, by id ([chat-compaction.md](chat-compaction.md)). It is not a turn field.
- Settled cost, cut tool calls, reaper and sweeper notes, chat wake cards and withheld files
  each update single fields by message id or file hash.

`conversationSettings.ts` also maps over the array (a model switch), inside one update pipeline,
so it is atomic too.
