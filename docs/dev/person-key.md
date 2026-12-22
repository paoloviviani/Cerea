# The person key: keying per-user data on the gateway person id

ADR 0161 (ai-stack), backlog C343. Read it before touching any of this. This page is what the
code does and what the upgrade needs; the reasons are in the ADR.

## State of the change

The migration and its window machinery are built and tested, and **switched off in code**:
`PERSON_KEY_MIGRATION_ENABLED` in `src/lib/server/identity/personKey.ts` is `false`. The
application is only **partly retyped** (ADR 0161 step 1). What is done is listed below, and what is
left under "Not done yet". Running the migration before the rest is done would orphan the rows of the
collections not done yet, so with the constant false the runner entry returns at once, the window
never opens, merges are not paused, and `ownerKeysFor` answers the owner as given (an `ObjectId`
alone). **The change that finishes the retype is the one that flips the constant.** Specs flip it
with `setPersonKeyMigrationEnabledForTests`.

**Retyped to `OwnerKey` (`ObjectId | PersonId`, `src/lib/types/OwnerKey.ts`), reading both keys:**

- the file registry and transfer collections (ADR 0152): `fileRegistry`, `fileScopeUsage`,
  `agentScopeMissing`, `transferTickets`, `transferChunks`, and the content-addressed blobs
  (`blobRefs`, `findOwnedBlob`);
- `sharedArtifacts.ownerId`: the owner's own-share paths (`listOwnShares`, `updateShare`,
  `revokeShare`, `createAgentShare`, the artifact prune route) and the links of agent files;
- `toolRuns` (and its GridFS files, found by `toolRunTags`) and `agentSessionChats`;
- the machine hello's `codeDevices` lookup, which reads either key;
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

**`codeDevices` writes are not retyped:** a machine's row stays keyed by `users._id`. Code that holds
a person key and needs the machine (`deviceIsUsable` in the agent-session sweep, `agentLabel`) looks
it up under `deviceOwnerKeys` (the owner's keys and the user id behind them). When the owner maps to
no user, the sweep keeps the copies instead of deleting them.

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
  `failed`, and per target (`<collection>:<field>`) the last finished row `_id` and counts. The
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
  with `mergedInto` are skipped. A flagged user may already have a gateway id (their per-user run
  failed, or has not run): reads match it as well as the old keys, since new rows take it.
- **An account adopted under a new gateway id** (a login whose gateway id was merged into another
  and that has no account under the new one, `resolveGatewayLogin`) records the old id in
  `users.personKeyFormer` and is flagged `personKeyPending`. Reads, erasure and the orphan sweeps
  match the old id until `rekeyUser`, at that login or a later one, has moved its rows to the new
  id and cleared both fields. The deployment-wide run does not move those rows and leaves the flag.
- **The window** is "enabled, on a gateway, and the record is not `done`" (`personKeyWindowOpen`).
  In it, reads match both keys (`ownerKeys`), writes match both and set the new one
  (`windowedFilter`, `windowedSet`), `mergeStrays`, `foldPendingStrays` and the session check's
  background fold do nothing (`lastMergeSyncAt` stays unstamped so the first check after folds), and
  the machine hello (`code/machines.ts`) looks for its `codeDevices` row under either key, takes the
  new-key row when both exist, treats a revoked row under either key as revoked, and never inserts a
  second row.

## Upgrade note (for the release that flips the constant)

1. **Back up Mongo first.** `cerea-backup now` where the backup sidecar runs (`kit/tools/backup`),
   `mongodump` otherwise. Nothing in the migration checks that a backup exists. Rollback is
   restoring the backup and the previous image: the migration is forward only.
2. The first start with the new version runs the migration at boot while the chat serves. A hello
   that races the rewrite of its row retries, and after four attempts closes with 1013 ("try
   again"); galopin reconnects.
3. Duration: not measured yet. Measure per million rows on a copy of the owner's data before the
   live upgrade, and write it here.
4. After it: `db.personKeyMigration.findOne()` says `done` and `pendingUsers`;
   `db.users.countDocuments({personKeyPending: true})` is how many accounts still wait for their
   next login.
5. **No rolling upgrade: stop all replicas before the release that turns the migration on.** A
   replica of the previous version keeps writing `ObjectId` owners and knows nothing of the window,
   the flag or the sweep's pause, and a mixed fleet can create rows the re-key then misses.

## Not done yet (ADR 0161 steps 1 and 5, decision 2)

**Do not flip `PERSON_KEY_MIGRATION_ENABLED` before the first item is done.**

- **The rest of the retype to `PersonId` and the dual-key read/write paths.** Still `ObjectId` only:
  every other entry of `personKeyPlan.ts` not listed under "State of the change", among them
  `customModels`, `skills`, `memories`, the connector collections, `codeMessageOrigins`
  (`code/messageOrigins.ts`, reads and writes), `codeDevices` writes, the cloud,
  relay and schedule collections, `settings`, the live-inference rows and the retired ones. A link's
  public view and the conversation-side share code still resolve the owner as a Cerea user id
  (`userIdOfOwner`: the gateway outcome caches are keyed by it). The orphan sweeps were searched
  for comparisons of an owner with `users._id`: none is left beyond `sweepOrphanToolRuns`, which
  uses `existingOwnerKeys`. A new one must use it too.
- **Rows under both keys for one unique key.** Writes that could re-key an old-key row onto a key a
  row already holds now prefer the row under the write key and fold or retry on E11000
  (`registerVersion`, `deleteVersions`, `reserveScopeUsage`, `rememberChat`); the old-key row is left
  for the migration's collision rule. The other collections' window-time writes (decision 5) are not
  done with the rest of the retype.
- `personAliases` and turning `mergeChatUsers` into alias writing (the merge still moves rows
  between `ObjectId`s, and `mergeFileRegistry` takes the stray and the target as given). The retyped
  entries' merges match the stray under both keys and move rows to the target's write key, but
  detect a collision only on that key: a target row left under its other key is folded by the
  re-key, not by the merge.
- Mid-merge strays (`mergedInto` with `mergeState: "moving"`) are skipped by the migration; a merge
  resumed after it would use `ObjectId`s against rows keyed by string.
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
