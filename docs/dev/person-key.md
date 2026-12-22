# The person key: keying per-user data on the gateway person id

ADR 0161 (ai-stack), backlog C343. Read it before touching any of this. This page is what the
code does and what the upgrade needs; the reasons are in the ADR.

## State of the change

**On.** `PERSON_KEY_MIGRATION_ENABLED` in `src/lib/server/identity/personKey.ts` is `true`: the
migration runs at the first boot of this version on a gateway preset, and it is forward only ("Operating
the upgrade"). The application is retyped (ADR 0161 step 1): the collections of `personKeyPlan.ts` are
read under both keys and written under the write key; what is left out is under "Not done yet". Specs of
the off state switch it off with `setPersonKeyMigrationEnabledForTests(false)`; with it off the runner
entry returns at once, the window never opens, merges are not paused, and `ownerKeysFor` answers the
owner as given (an `ObjectId` alone).

**Retyped to `OwnerKey` (`ObjectId | PersonId`, `src/lib/types/OwnerKey.ts`), reading both keys:**

- the file registry and transfer collections (ADR 0152): `fileRegistry`, `fileScopeUsage`,
  `agentScopeMissing`, `transferTickets`, `transferChunks`, and the content-addressed blobs
  (`blobRefs`, `findOwnedBlob`);
- `sharedArtifacts.ownerId`: the owner's own-share paths (`listOwnShares`, `updateShare`,
  `revokeShare`, `createAgentShare`, the artifact prune route) and the links of agent files;
- `toolRuns` (and its GridFS files, found by `toolRunTags`) and `agentSessionChats`;
- `codeDevices` (listing, pairing confirmation, revocation, the machine hello, the browser and
  connector machine choices); a request arriving over a machine's link acts as
  `userIdOfOwner(device.userId)`;
- `settings` (`settingsStore.ts`), `customModels`, `skills`, `memories`, the connector collections
  (`mcpConnectors`, `mcpTokens`, `connectorSwitches`, `codeSessionConnectors`, `codeReviewMarks`);
- `codeMessageOrigins` (`code/messageOrigins.ts`), which tells the reviewer which of a session's
  messages are the user's own words: read, copied and deleted under every key of the owner, written
  under the person key, the newest record winning where two keys hold one message;
- the cloud, audit, pairing and relay collections; the schedule, push and review collections and
  `codeExecutionOutputs`;
- the live-inference rows that name a user (`generations`, `turnStates`, `liveDocuments`,
  `webFetchCache`, `parkedCalls`, `subAgentRuns`, `mcpElicitations.userId`), `messageEvents`, the
  two OAuth pending collections, `withheldDownloadTokens` and the retired collections. A resumed
  turn or helper acts as `userIdOfOwner(row.userId)`;
- `conversations`: every read and write by user, the message search, the anonymous claim at
  login, project chat ownership, erasure's conversation ids, and its erase, merge and preview
  entries;
- who wrote it: `projectMemories.authorUserId`, `projectDocuments.addedByUserId`,
  `knowledgeDocuments.projectFile.addedByUserId` and `assistantAdded.userId`, with their merge
  entries. Names come from `usersByOwnerKey`; "mine" and "may manage" from `ownerKeysFor`
  (`mayManageFile` takes the viewer's keys);
- `chatWakes` and `backgroundTasks` (every store read and write; the runner and the wake act as
  `userIdOfOwner(row.userId)`);
- `projects.userId` and `vectorStores.ownerId`: access, listing, creation, and the reach checks of
  the knowledge service. A `Caller` carries `ownerKeys` (`ownedBy` compares a row with it);
  `ownerCaller` builds the one that acts in an owner's name;
- the `metadata.owner` of knowledge uploads: written as the person key, matched under either key
  (as a string), with the `bucket:knowledgeBlobs` erase, merge and preview;
- `sessions.userId`: written as the person key at sign-in; the request, the gateway check, the
  terminal and the sign-in freshness checks resolve either key (`userIdOfOwner` prefers the
  surviving account when two carry one gateway id);
- the account **erase and merge** entries of all of the above in `userKeyedCollections.ts`
  (`ownerKeysFor`/`ownerMatch`; the tool-run entry calls `deleteToolRunsOfUser`, so the files go too),
  and their erasure-preview counts.

`download.ts` and the staging store did not change: they use the owner a ticket names, and the ticket
names the key the blob was found under. **Two blob reads that were single-key are now dual-key:** the
agent artifact download route (`api/v2/code/artifacts/[id]/[sha256]`) and a public link's file
download (`s/[token]/file/[...name]`), both through `findOwnedBlob`.

**Rows under a unique key that holds the owner** are read and written through
`identity/ownedRow.ts` (`findOwnedRow`, `writeOwnedRow`): the row under the write key is preferred
and a duplicate key is retried. An update by `_id` does not re-key its row; that is left to the
migration. A `codeDevices` row is looked up under `deviceOwnerKeys` where the caller holds a person
key (`deviceIsUsable`, `agentLabel`).

`planCoverage.spec.ts` walks the plan and merges each collection under both keys; it lists the
targets a merge does not move.

**Conversations, specifically.**

- A request filters with `ownerCondition(locals)` (`identity/ownerCondition.ts`): `authCondition`
  while the re-key is off, every key of `locals.user` once it is on. It reads no database
  (`keysOfUser`). Never spread it into an insert or an upsert.
- Compare an owner with a user with `isKeyOfUser`, not `.equals`.
- The text index leads with `userId`, and MongoDB needs an equality on it, so the content search
  runs once per key and ranks the hits together.
- Per-user state that is still keyed by `users._id` takes `userIdOfOwner(conversation.userId)`.
- `conversationOwnerFilter` is async: it reads `customModels` under every key of the owner.
- `refresh-conversation-stats` groups by the stored owner, so while rows sit under two keys one
  user can count twice in the distinct-user figures.

**How a retyped path reads and writes** (helpers in `identity/personKey.ts`):

- Read: `await ownerFilterValue(owner)` is the owner field of the filter: the key itself when there
  is one (the query is then byte for byte the one it was), `{ $in: [...] }` when the person's rows
  may sit under both keys (`ownerKeysFor`). It accepts an `ObjectId` or a person key.
- Write: `await writeOwnerKey(owner)` is the key a new or touched row takes (the person key once the
  re-key is enabled and the user has one). An upsert whose filter is a `$in` does not inherit the
  owner, so it sets it itself (`reserveScopeUsage`, `markScopeMissing`, `rememberChat`).
- A blob is found under whichever key holds it (`findOwnedBlob`); a download ticket names the key
  it was found under.
- Code that holds per-user state keyed by `users._id` (the gateway outcome caches) uses
  `userIdOfOwner`; an orphan sweep asks `existingOwnerKeys` whether an owner's user exists, so a person
  key is not taken for an unknown owner.

## What it does

- **Key.** On a gateway preset (`isGatewayPreset()`), the gateway user id (`users.gatewayUserId`),
  a string. Without a gateway nothing is re-keyed: the progress record is written as done.
- **One migration** (`migrations/routines/rekeyPersonKey.ts`, registered last, `runEveryTime`)
  runs `runPersonKeyMigration` (`identity/rekeyPersonKey.ts`). It keeps its own progress record,
  the `personKeyMigration` collection, document `person-key-v1`: state `running` / `done` /
  `incomplete` / `failed`, and per target (`<collection>:<field>`) the last finished row `_id` and counts. The
  runner never retries a migration with a `migrationResults` row, so this one decides for itself,
  from the record, whether anything is left. A failure throws, the runner logs it, the next start
  resumes after the last finished batch.
- **What it rewrites** is `identity/personKeyPlan.ts`: one entry per `USER_KEYED_COLLECTIONS`
  entry, with the field(s) and the collision rule. A registry entry with no plan entry fails
  `rekeyPersonKey.spec.ts`; so does a collection with a unique index on its owner field and no
  collision rule. **A new per-user collection needs an entry in both.**
- **Each rewrite is conditional on the old key** (`updateOne({_id, field: old}, {$set: new})`, in
  unordered `bulkWrite` batches), so a row already rewritten, by an earlier run or by a write in the
  window, matches nothing: idempotent without remembering what was done. No transactions (the
  kit's Mongo is standalone). MongoDB 4.4 only.
- **A duplicate key is a merge** (decision 3), only when the index that raised it holds the owner
  field. The old-key row is the stray, the new-key row the target: `keep-target` (the old row is
  dropped), `delete-stray` (same; a dropped schedule grant is revoked at the identity provider
  first), `rename` (skills, custom models: the old row is renamed `… (merged)` until unique, then
  re-keyed), `scheduleCounts` (upsert under the new `_id`, then delete the old; the count is reset
  to the number of schedules). **One departure:** a cloud environment that collides on
  `{userId, slot}` takes the next free slot instead of being deleted, because the registry's
  `delete-stray` would remove the environment that holds the person's work.
- **Users it cannot map** (a gateway preset and no `gatewayUserId` yet) are flagged
  `users.personKeyPending`, counted in `pendingUsers`, and re-keyed one at a time by `rekeyUser`
  at their next gateway login (`routes/login/callback/updateUser.ts`), under a per-user lock. Users
  with `mergedInto` are skipped by the rewrite (see the next item). A flagged user may already have a gateway id (their per-user run
  failed, or has not run): reads match it as well as the old keys, since new rows take it.
- **A merge that stopped midway** (`mergeState: "moving"`) is finished by the migration, after the
  rewrite, so that the target's rows already hold the person key when the stray's meet them, and at
  every later start once the record says `done`. A chain is followed to the account that survives.
  A stray with no surviving target is left as it is, counted in the record (`orphanMerges`) and
  logged; the others are finished and the record can still be `done`, because no live account reads
  those rows under either key, and an open window would pause merges for everyone. A merge that
  fails does fail the run, after the others have run.
- **A record written without a gateway** (`mode: "generic"`, `done`) does not count on a gateway:
  the window is open and the migration starts afresh.
- **It counts what is left.** After the rewrite, the rows of mapped users still under an `ObjectId`
  are counted per target (`countUnmigrated`). Targets with rows left are run again, up to three
  passes. If rows are still left the record is `incomplete`, with `leftovers` (counts per target, no
  ids), the window stays open and the next start tries again. A record that says `done` is counted
  again at each start and reopened if a row is found. The per-user run does the same and keeps
  `personKeyPending` while rows are left.
- **An account adopted under a new gateway id** (a login whose gateway id was merged into another
  and that has no account under the new one, `resolveGatewayLogin`) records the old id in
  `users.personKeyFormer` and is flagged `personKeyPending`. Reads, erasure and the orphan sweeps
  match the old id until `rekeyUser`, at that login or a later one, has moved its rows to the new
  id and cleared both fields. The deployment-wide run does not move those rows and leaves the flag.
  The clearing is conditional on the gateway id and former ids the run read, so an adoption made
  during it starts it over. A former id that is another account's gateway id is never matched or
  moved for this one, and one that two accounts hold is matched and moved for neither: it stays on
  both records, both stay flagged (`person_key_former_id_contested` in the log), and an operator
  decides whose the rows are.
- **The window** is "enabled, on a gateway, and the record is not `done`" (`personKeyWindowOpen`).
  In it, reads match both keys (`ownerKeys`), writes match both and set the new one
  (`windowedFilter`, `windowedSet`), `mergeStrays`, `foldPendingStrays` and the session check's
  background fold do nothing (`lastMergeSyncAt` stays unstamped so the first check after folds), and
  the machine hello (`code/machines.ts`) looks for its `codeDevices` row under either key, takes the
  new-key row when both exist, treats a revoked row under either key as revoked, and never inserts a
  second row.

## Operating the upgrade

For the first upgrade to the version that turns the re-key on. The short form, for an operator, is in
`kit/README.md` "Upgrading". On a deployment without a gateway nothing is rewritten.

The commands are for the kit (database `chat-ui`, services `chat`, `chat-mongo` and, with the
backup sidecar, `backup`). Elsewhere use your own names for them.

**Before**

1. Look for unfinished merges with no surviving target (below). They do not stop the upgrade.
2. **Stop all replicas of the chat**, on every host, and leave Mongo running:
   `docker compose stop chat`. No rolling upgrade: the previous version keeps writing `ObjectId`
   owners and knows nothing of the window.
3. **Then back up**, so that nothing is written after it. Files are included (they are GridFS):

   ```sh
   docker compose exec backup cerea-backup now        # with the backup sidecar (kit/tools/backup)
   # without it:
   docker compose exec -T chat-mongo mongodump --quiet --archive --gzip > chat-mongo.archive.gz
   ```

   With the files in S3 (`CHAT_BLOB_STORE=s3`) the bucket is part of the backup: the sidecar copies
   it, `mongodump` does not. Nothing checks that a backup exists. With the sidecar, fetch the files
   out of the repository before upgrading (`kit/README.md` has the command): its default retention
   keeps one snapshot a day, so a later backup of the same day replaces this one.

**During.** Start the new version. The migration runs at boot while the chat serves; reads match
both keys, account merges are paused, and the orphan sweep leaves blobs alone. **A user whose
accounts were merged may see only part of their data until it finishes.** A machine's hello that
races the rewrite closes with 1013 and galopin reconnects. Stopping the process is safe: the next
start waits for the old lock to expire (three to four minutes) and resumes.

The log (`docker compose logs chat | grep -E 'person_key|MIGRATIONS'`):

| Line                                             | Meaning                                                                                                                                                                |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `person_key_rekey_started`                       | The run began: accounts mapped, pending and mid-merge.                                                                                                                 |
| `person_key_rekey_target_start`, `…_target_done` | One collection begins (with its row count) and ends. `notMoved` counts rows whose owner is no account, such as the built-in skills; that is normal and not a leftover. |
| `person_key_rekey_done`                          | Finished.                                                                                                                                                              |
| `person_key_rekey_incomplete`                    | Ended with rows left; the window stays open.                                                                                                                           |
| `person_key_rekey_reopened`                      | A later start found rows under an old key and is running again.                                                                                                        |
| `person_key_rekey_merges_finished`               | Unfinished account merges were completed.                                                                                                                              |
| `person_key_rekey_merge_failed`                  | One merge raised an error; it is tried again at the next start.                                                                                                        |
| `person_key_rekey_merge_without_target`          | Unfinished merges with no surviving account (`strays`).                                                                                                                |
| `person_key_rekey_user_done`                     | One user's own run at sign-in finished.                                                                                                                                |
| `person_key_rekey_user_incomplete`               | It left rows behind; it is retried at their next sign-in.                                                                                                              |
| `person_key_rekey_user_failed`                   | It raised an error. The sign-in goes on; it is retried at the next one.                                                                                                |
| `person_key_rekey_user_kept_changing`            | The account changed under every attempt; retried at the next sign-in.                                                                                                  |
| `person_key_merge_paused`                        | A merge was held back because the window is open. It runs once it closes.                                                                                              |
| `person_key_former_id_contested`                 | An account's former id is claimed by another account too (below). Once per account per process.                                                                        |
| `gateway_login_account_kept_changing`            | A sign-in gave up because the account it was taking over changed under every attempt. The user sees "not available" and can try again.                                 |
| `[MIGRATIONS]  "Key per-user data…" failed!`     | The runner caught the error of a run; the next start resumes.                                                                                                          |

**After: is it finished?** The log has `person_key_rekey_done`, and in the database:

```sh
docker compose exec chat-mongo mongosh chat-ui --quiet --eval '
  printjson(db.personKeyMigration.findOne({ _id: "person-key-v1" },
    { state: 1, finishedAt: 1, leftovers: 1, pendingUsers: 1, orphanMerges: 1, error: 1 }));
  printjson(db.users.countDocuments({ personKeyPending: true }));'
```

(On MongoDB 4.4 the shell is `mongo`.) Finished is `state: "done"`. A non-zero count of pending
users is expected and does not keep the window open. They are accounts with no gateway id yet, and
accounts that still have rows under a former id (`personKeyFormer`); each is re-keyed at its next
sign-in. The exception is a former id that two accounts hold: both stay flagged until an operator
resolves it (below).

**A contested former id.** Two accounts carried the same earlier gateway id, so nobody can tell from
the chat's data whose the rows are, and they are matched and moved for neither
(`person_key_former_id_contested`). Find them (in `mongosh chat-ui`):

```js
db.users.aggregate([
	{ $match: { mergedInto: { $exists: false }, personKeyFormer: { $exists: true } } },
	{ $unwind: "$personKeyFormer" },
	{
		$group: {
			_id: "$personKeyFormer",
			accounts: {
				$push: { _id: "$_id", email: "$email", username: "$username", gateway: "$gatewayUserId" },
			},
			holders: { $sum: 1 },
		},
	},
	{ $match: { holders: { $gt: 1 } } },
]);
```

Each result is one contested id (`_id`) and the accounts that hold it. The owner is the account the
gateway merged that id into: in the gateway's database, `user_merges` has the row with
`source_user_id` equal to the id; follow `target_user_id` (through further merges, if it was merged
again) to the account whose `gateway` it is. If the gateway has no such row, ask the users. Then
take the id off **every other** account, and leave it on the owner:

```js
db.users.updateOne(
	{ _id: ObjectId("<account that does not own the rows>") },
	{ $pull: { personKeyFormer: "<contested id>" } }
);
```

The owner's next sign-in moves the rows and clears the flag; the others clear theirs at their next
sign-in. If the rows are nobody's, leave the id where it is: it keeps them out of every user's reach.
A former id that is another account's _current_ gateway id is logged the same way and needs no
action: those rows are that account's, and the next run of the other one drops the id.

**When it is not `done`.** The chat keeps working in the window, and rows under either key stay
visible. Do not downgrade.

- `incomplete`: `leftovers` says which `collection:field` still has rows. Restart once. If the same
  counts come back, something is still writing `ObjectId`s: check that no replica of the previous
  version is running, then treat it as a bug.
- `failed`: `error` and the log say why. Fix the cause (disk space, a duplicate key on a collection
  with no collision rule) and restart; it resumes.
- `running` with no process working on it: it was stopped. Restart.
- `null` (no record): the re-key has not begun. Just after a start, wait a moment. Otherwise the log
  says why (a database error before it began ends the attempt until the next start). Restart.

**A merge with no surviving target.** The account was being merged into one that no longer exists.
List them (in `mongosh chat-ui`):

```js
db.users.aggregate([
	{ $match: { mergeState: "moving" } },
	{ $lookup: { from: "users", localField: "mergedInto", foreignField: "_id", as: "target" } },
	{ $match: { target: { $size: 0 } } },
	{ $project: { email: 1, username: 1, gatewayUserId: 1, mergedInto: 1 } },
]);
```

The query finds missing targets; accounts that name each other in a loop show only in the log line.
A merge made by this version repoints such an account before it deletes the one it named, so this
is left from earlier. To find the account the target (`mergedInto`) was merged into:

- the log of that merge, if you still have it:
  `docker compose logs chat | grep chat_user_merged | grep '"stray":"<mergedInto id>"'`; its
  `target` is the next account (repeat if that one is gone too);
- else the missing account in a backup (`users`, by `_id`) gives its `gatewayUserId`, and the
  gateway's `user_merges` table says which user that one was merged into; the chat account with that
  `gatewayUserId` is the one.

If the data belongs to an account that exists, name that account and restart the chat, which
finishes the merge:

```js
db.users.updateOne(
	{ _id: ObjectId("<stray _id>"), mergeState: "moving" },
	{ $set: { mergedInto: ObjectId("<surviving _id>") } }
);
```

If it belongs to nobody, leave it: it is out of every user's reach and only the log line and
`orphanMerges` mention it. Do not delete the `users` document alone, which leaves its rows behind
with nothing naming them.

**Rollback.** Forward only. Once the migration has started, the previous version does not work
against the database: it looks rows up by `ObjectId` and would not see the rewritten ones. To go
back, stop all replicas, restore the backup **into empty Mongo and Postgres volumes** and start the
previous release; what was written after the backup is lost. The commands are in `kit/README.md`,
"Upgrading to the release that moves to the gateway's user ids". (`pg_dumpall` output replayed over
a populated Postgres leaves the newer rows in place, and `psql` still exits 0.)

**Duration.** Most of it is conversations: the owner leads the text index, so rewriting one
re-indexes its text. In the rehearsal on a 4-core development machine with a throwaway local Mongo
(7.0), 20,000 conversations of 31 KB and about 1,200 different words each took 289 seconds: about
**14 seconds per 1,000 conversations, or 25 minutes per 100,000**. The other 80,000 rows took a few
seconds, and counting what is left, which each later start repeats, took 0.1 second. Longer
conversations, or text with more different words, take longer (a run with some 2,500 different words
each was about three times slower). These are synthetic rows: time it on a copy of the real data
before the live upgrade.

### Testing it

- `PERSON_KEY_FORCE=running npx vitest run --project=server src/lib/server src/routes`, and `=done`:
  the server specs with the re-key forced on (`scripts/setups/personKeyForced.ts`). The switches
  refuse outside a test run.
- `PERSON_KEY_REHEARSAL=1 npx vitest run --project=server src/lib/server/identity/rekeyRehearsal`:
  a seeded database, a crash halfway, a resume and a second run.

## Not done yet (ADR 0161 steps 1 and 5, decision 2)

- A link's public view and the conversation-side share code still resolve the owner as a Cerea user
  id (`userIdOfOwner`: the gateway outcome caches are keyed by it). The orphan sweeps were searched
  for comparisons of an owner with `users._id`: none is left beyond `sweepOrphanToolRuns`, which
  uses `existingOwnerKeys`. A new one must use it too.
- **Rows under both keys for one unique key.** A write prefers the row under the write key and
  folds or retries on E11000; the old-key row is left for the migration's collision rule.
- A merge does not move the follows-conversation `userId` fields (`mcpElicitations`,
  `subAgentRuns`, `liveDocuments` and the like), `codeRelayTickets.approvedBy` or
  `knowledgeDocuments.assistantAdded.userId`, as before the re-key. The owner stored inside an
  elicitation's `pending` is not in the plan: it is the account id a resume acts as.
- **`personAliases`** (decision 2) is not built, and `mergeChatUsers` still moves rows rather than
  writing an alias. It is not needed to turn the migration on: every merge entry matches the stray
  under both keys and moves its rows to the target's write key. It can follow (step 5). Until then a
  row the target holds under its old key only, during the window, is folded by the re-key and not by
  the merge (merges from a login are paused then anyway).
- Removing the dual-key reads once `personKeyPending` is zero (ADR 0161 step 5).
- **File registry and transfer, what stays true of the window** (the retype itself is done):
  - `sweepTransfer` skips its blob phases while the re-key's window is open (it cannot match a blob
    to its entry while one has the new key and the other the old). A user re-keyed at their login
    after that has their blobs touched (all of them, before the move) and, while `personKeyPending`
    is still set (it is cleared only when every target is done), the sweep skips their blobs under
    either key, so a per-user run that stops partway cannot lose them. It reads a blob's owner as
    stored (a person key or a hex id) and matches its registry rows under every key of that owner.
  - An upload that finalises (`finalizeUpload`) while its owner's own per-user re-key runs can
    store its blob under the old key after the blob step has passed. Nothing is deleted, but the file
    stays invisible under the person key until a later run moves it.
  - Tickets and chunks of a mapped user are dropped by the re-key, not re-keyed. A ticket of a
    user not mapped yet stays until it expires, or until the per-user run at their login drops it.
  - A `fold-versions` collision now runs the share clean-up of `mergeFileRegistry`
    (`deleteFoldedShares`): links to a trimmed version and to the folded entry are deleted.
