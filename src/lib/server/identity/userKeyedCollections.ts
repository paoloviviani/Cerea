/**
 * Every collection (and GridFS bucket) that belongs to one chat account
 * (ADR 0093 §3.3, §7.2, §9.2) — the one registry `mergeChatUsers` (§7.2) and
 * the erasure endpoint (§9.3) both walk, so a person's data is moved or
 * removed in exactly one place rather than by two hand-kept lists that drift.
 *
 * **Ordering is load-bearing.** A GridFS entry that resolves ownership
 * through another collection (a conversation's attachments, a device's
 * `/code` attachment keys) must run before that collection's own entry
 * deletes the rows it reads to find its files — `USER_KEYED_COLLECTIONS` is
 * declared in the order an erasure run must use, and `userKeyedCollections`
 * exports it as a plain array rather than a map for exactly that reason.
 *
 * **Merge is not erasure.** A `merge` moves the stray's rows onto the
 * target and never touches a row already there; an `erase` removes every
 * row belonging to one person and nothing else's.
 *
 * **Every entry carries an explicit rule kind**, on both sides, so the guard
 * spec can fail loudly on a collection that has a function but no declared
 * intent (a copy-paste of the wrong helper) rather than only on a collection
 * with no entry at all:
 *
 * - `merge`: `reassign` (a plain field move), `reassign-unique-keep-target`
 *   (same, but the owner field is part of a unique index — a colliding
 *   stray row is dropped, the target's kept), `reassign-unique-rename`
 *   (same conflict, but the row is content that must not be lost — renamed
 *   until unique instead of dropped), `keep-target-delete-stray` (one row
 *   per account; the target's survives), `delete-stray` (the stray's rows
 *   are discarded outright, nothing to keep), `follows-conversation` (the
 *   rows are keyed by `conversationId`, which a merge never changes — the
 *   conversation's own reassignment is the whole move), `no-op` (ownership
 *   is inherited from some other reassigned parent — a knowledge store, a
 *   device row — for a reason `follows-conversation` doesn't name).
 * - `erase`: `by-owner` (delete by the direct field), `by-conversation`
 *   (delete using the erased person's conversation ids, supplied by the
 *   caller via `EraseContext` — see below), `by-owner-or-conversation`
 *   (both signals are checked, for a collection where the owner field is
 *   optional but the conversation link is not, or vice versa), `custom`
 *   (the GridFS entries and `knowledgeDocuments`, whose ownership is
 *   indirect enough that neither of the above says anything on its own).
 *
 * **`EraseContext.conversationIds`.** A `by-conversation` (or
 * `by-owner-or-conversation`) entry cannot look up "this person's
 * conversations" itself once the `conversations` entry has already run —
 * the erasure endpoint (§9.3) records the id list in the `erasures`
 * document *before* deleting anything, then passes it to every entry's
 * `erase`, so a resumed run still knows what to sweep even after the
 * conversations themselves are gone. `mergeChatUsers` never calls `erase`
 * at all, so this only matters for the (not yet built) erasure endpoint.
 */

import { deleteAppSignInsOfUser } from "#lib/server/appSignIn/store.ts";
import { dropGrant } from "#lib/server/schedules/grants.ts";
import { dropScheduleCount } from "#lib/server/schedules/slots.ts";
import type { Collection, Document, ObjectId } from "mongodb";

import { collections, Database } from "#lib/server/database.ts";
import { deleteConversationAttachments } from "#lib/server/files/deleteConversationAttachments.ts";
import { conversationSourceRef, deleteDerived } from "#lib/server/knowledge/deleteDerived.ts";
import { deleteAttachmentsByPrefix } from "#lib/server/files/attachmentStore.ts";
import { deleteProjectDocuments } from "#lib/server/projectDocuments.ts";
import {
	releasePreviewOwners,
	releasePreviewOwnerStrings,
} from "#lib/server/office/previewStore.ts";
import { legacyShares } from "#lib/server/legacyShares.ts";
import { deleteToolRunsOfUser, toolRunOwnerKey } from "#lib/server/tools/runs.ts";
import { ownerFilterValue, ownerKeysFor, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { eraseFileRegistry, mergeFileRegistry } from "#lib/server/transfer/fileRegistry.ts";

export type MergeRuleKind =
	| "reassign"
	| "reassign-unique-keep-target"
	| "reassign-unique-rename"
	| "keep-target-delete-stray"
	| "delete-stray"
	| "follows-conversation"
	| "no-op";

export type EraseRuleKind = "by-owner" | "by-conversation" | "by-owner-or-conversation" | "custom";

export interface EraseContext {
	/** The erased person's own conversation ids, resolved once by the caller
	 * before anything is deleted (§9.3). Entries whose `eraseRule` is
	 * `by-conversation` or `by-owner-or-conversation` use this instead of
	 * querying `conversations` themselves. */
	conversationIds: ObjectId[];
}

export interface UserKeyedCollectionEntry {
	/** The collection name as declared in `database.ts`'s `getCollections()`,
	 * or a `bucket:` pseudo-name for a GridFS-only entry that carries no
	 * collection of its own. */
	name: string;
	/** The field ownership hangs on, or how it's resolved when the
	 * collection (or bucket) carries none directly — documentation, read by
	 * the guard spec's failure messages. */
	owner: string;
	mergeRule: MergeRuleKind;
	eraseRule: EraseRuleKind;
	/** The Mongo field `eraseRule: "by-owner"`/`"by-owner-or-conversation"`
	 * matches on — set on exactly those entries, and read generically by
	 * `previewErasureCounts` so a dry run needs no per-entry duplication. */
	ownerField?: string;
	/** §7.2: move the stray's rows onto the target. Returns how many moved
	 * (a conflict that was dropped rather than moved is not counted;
	 * renamed-and-moved is counted). */
	merge(stray: ObjectId, target: ObjectId): Promise<number>;
	/** §9.2: remove everything belonging to `userId`. Returns how many rows
	 * (or files) were removed. */
	erase(userId: ObjectId, ctx: EraseContext): Promise<number>;
	/** A non-destructive count of what `erase` would remove, for the erasure
	 * preview (§9.3's "dry run"). Required only for `eraseRule: "custom"` —
	 * `previewErasureCounts` derives the rest generically from `eraseRule`
	 * and `ownerField`. */
	count?: (userId: ObjectId, ctx: EraseContext) => Promise<number>;
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isDuplicateKeyError(err: unknown): boolean {
	return err instanceof Error && /duplicate key/i.test(err.message);
}

/** The same move, one row at a time, for a collection where the colliding
 * row is content the merge must not lose (`skills`): rather than dropping
 * the stray's row on a unique-index conflict, its `nameField` is suffixed
 * " (merged)", then " (merged 2)" and so on until the move succeeds. */
async function reassignWithRenameOnConflict<T extends Document>(
	collection: Pick<Collection<T>, "find" | "updateOne">,
	field: string,
	nameField: string,
	stray: ObjectId,
	target: ObjectId
): Promise<number> {
	const rows = await collection.find({ [field]: await ownerFilterValue(stray) } as never).toArray();
	const key = await writeOwnerKey(target);
	let moved = 0;
	for (const row of rows) {
		const baseName = (row as Record<string, unknown>)[nameField] as string;
		let name = baseName;
		let suffix = 0;
		for (;;) {
			try {
				await collection.updateOne(
					{ _id: row._id } as never,
					{ $set: { [field]: key, [nameField]: name } } as never
				);
				moved++;
				break;
			} catch (err) {
				if (!isDuplicateKeyError(err)) throw err;
				suffix++;
				if (suffix > 1000) {
					throw new Error(
						`reassignWithRenameOnConflict: no unique name for "${baseName}" after 1000 attempts`
					);
				}
				name = suffix === 1 ? `${baseName} (merged)` : `${baseName} (merged ${suffix})`;
			}
		}
	}
	return moved;
}

/** `customModels`: the unique key is `{userId, nameKey}`, so a rename has to
 * move `nameKey` with `name` (`reassignWithRenameOnConflict` only moves one
 * field). Content, so a clash is renamed " (merged)", " (merged 2)"… and never
 * dropped. */
async function reassignCustomModels(stray: ObjectId, target: ObjectId): Promise<number> {
	const rows = await collections.customModels
		.find({ userId: await ownerFilterValue(stray) })
		.toArray();
	const key = await writeOwnerKey(target);
	let moved = 0;
	for (const row of rows) {
		for (let suffix = 0; ; suffix++) {
			const name =
				suffix === 0
					? row.name
					: suffix === 1
						? `${row.name} (merged)`
						: `${row.name} (merged ${suffix})`;
			try {
				await collections.customModels.updateOne(
					{ _id: row._id },
					{ $set: { userId: key, name, nameKey: name.toLowerCase() } }
				);
				moved++;
				break;
			} catch (err) {
				if (!isDuplicateKeyError(err)) throw err;
				if (suffix > 1000) {
					throw new Error(
						`reassignCustomModels: no unique name for "${row.name}" after 1000 attempts`
					);
				}
			}
		}
	}
	return moved;
}

async function ownedProjectIds(userId: ObjectId): Promise<ObjectId[]> {
	const rows = await collections.projects
		.find({ userId: await ownerFilterValue(userId) })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	return rows.map((row) => row._id);
}

/**
 * The dual-key forms (ADR 0161) for a collection whose owner field is retyped to an `OwnerKey`: the
 * stray or the erased person is matched under every key their rows may carry (an `ObjectId` and the
 * person key), and a moved row takes the target's write key. With the re-key off, `ownerFilterValue`
 * answers the `ObjectId` itself and `writeOwnerKey` the target as given, so these do what the plain
 * forms above do.
 */
async function eraseByOwnerKeys<T extends Document>(
	collection: Pick<Collection<T>, "deleteMany">,
	field: string,
	userId: ObjectId
): Promise<number> {
	const { deletedCount } = await collection.deleteMany({
		[field]: await ownerFilterValue(userId),
	} as never);
	return deletedCount;
}

async function countByOwnerKeys<T extends Document>(
	collection: Pick<Collection<T>, "countDocuments">,
	field: string,
	userId: ObjectId
): Promise<number> {
	return collection.countDocuments({ [field]: await ownerFilterValue(userId) } as never);
}

async function reassignSimpleOwned<T extends Document>(
	collection: Pick<Collection<T>, "updateMany">,
	field: string,
	stray: ObjectId,
	target: ObjectId
): Promise<number> {
	const { modifiedCount } = await collection.updateMany(
		{ [field]: await ownerFilterValue(stray) } as never,
		{ $set: { [field]: await writeOwnerKey(target) } } as never
	);
	return modifiedCount;
}

async function reassignWithUniqueConflictOwned<T extends Document>(
	collection: Pick<Collection<T>, "find" | "updateOne" | "deleteOne">,
	field: string,
	stray: ObjectId,
	target: ObjectId
): Promise<number> {
	const rows = await collection.find({ [field]: await ownerFilterValue(stray) } as never).toArray();
	const key = await writeOwnerKey(target);
	let moved = 0;
	for (const row of rows) {
		try {
			await collection.updateOne({ _id: row._id } as never, { $set: { [field]: key } } as never);
			moved++;
		} catch (err) {
			if (!isDuplicateKeyError(err)) throw err;
			await collection.deleteOne({ _id: row._id } as never);
		}
	}
	return moved;
}

async function deleteStrayRowsOwned<T extends Document>(
	collection: Pick<Collection<T>, "deleteMany">,
	field: string,
	stray: ObjectId
): Promise<number> {
	return eraseByOwnerKeys(collection, field, stray);
}

/** Erase a collection keyed by `conversationId`, using the caller-supplied
 * id list rather than looking accounts up itself (see `EraseContext`). */
async function eraseByConversation<T extends Document>(
	collection: Pick<Collection<T>, "deleteMany">,
	ctx: EraseContext
): Promise<number> {
	if (ctx.conversationIds.length === 0) return 0;
	const { deletedCount } = await collection.deleteMany({
		conversationId: { $in: ctx.conversationIds },
	} as never);
	return deletedCount;
}

/** Both signals checked, for a collection where the owner field is only
 * sometimes present (turnStates, parkedCalls: denormalised for a
 * user-scoped query, but not written for a session-only chat) while
 * `conversationId` always is. A row can never legitimately match one but
 * not the other for a *different* person's data: a merge reassigns both
 * together (see `reassign` below), so this is belt-and-suspenders
 * completeness, not two independent sources of truth. */
async function eraseByOwnerOrConversation<T extends Document>(
	collection: Pick<Collection<T>, "deleteMany">,
	field: string,
	userId: ObjectId,
	ctx: EraseContext
): Promise<number> {
	const or: Record<string, unknown>[] = [{ [field]: await ownerFilterValue(userId) }];
	if (ctx.conversationIds.length > 0) {
		or.push({ conversationId: { $in: ctx.conversationIds } });
	}
	const { deletedCount } = await collection.deleteMany({ $or: or } as never);
	return deletedCount;
}

/** Delete every stored file (bytes and index row) matching a bucket filter, one
 * at a time so a single failure doesn't strand the rest — the same
 * discipline `attachmentStore.ts`'s `deleteMatching` and
 * `deleteConversationAttachments` use. */
async function eraseBucketMatching(filter: Record<string, unknown>): Promise<number> {
	const files = await collections.blobStore.find("files", filter);
	const { deleted } = await collections.blobStore.deleteMany(
		"files",
		files.map((file) => file.id)
	);
	return deleted;
}

/** A field holding an owner key as a string: either of them (ADR 0161). */
async function ownerStringFilter(userId: ObjectId): Promise<string | { $in: string[] }> {
	const keys = [...new Set((await ownerKeysFor(userId)).map((key) => key.toString()))];
	return keys.length === 1 ? keys[0] : { $in: keys };
}

/** A user's knowledge uploads: `metadata.owner` holds a key as a string, either of them (ADR 0161). */
async function uploadOwnerFilter(userId: ObjectId): Promise<Record<string, unknown>> {
	return { "metadata.owner": await ownerStringFilter(userId) };
}

/** The ids of a person's legacy share rows (the tags of their copied files). */
async function legacyShareIds(userId: ObjectId): Promise<string[]> {
	const rows = await (
		await legacyShares()
	)
		.find({ userId: await ownerFilterValue(userId) })
		.project<{ _id: unknown }>({ _id: 1 })
		.toArray();
	return rows.map((r) => String(r._id));
}

/** The owner tags (`tool:<id>`) of a user's Tools history entries. */
async function toolRunTags(userId: ObjectId): Promise<string[]> {
	const rows = await collections.toolRuns
		.find({ userId: await ownerFilterValue(userId) })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	return rows.map((row) => toolRunOwnerKey(row._id));
}

export const USER_KEYED_COLLECTIONS: UserKeyedCollectionEntry[] = [
	// GridFS entries first, in every case where they resolve ownership
	// through a collection whose own entry (below) deletes the rows they
	// need to read.
	{
		name: "bucket:conversationFiles",
		owner:
			"conversations.userId (and the legacy sharedConversations.userId, both via metadata.conversation)",
		mergeRule: "follows-conversation",
		eraseRule: "custom",
		// Files are tagged by conversation id, which a merge never changes —
		// the conversation's own `userId` reassignment (below) is the whole
		// move.
		merge: async () => 0,
		erase: async (userId, ctx) => {
			// A legacy shared-conversation copy is tagged with the share's own
			// nanoid id, not the original conversation's — a second id space
			// in the same `metadata.conversation` field, folded into this one
			// entry rather than a fourth bucket, since the tag shape is
			// identical. Still self-queried (not from `ctx`): the retired
			// `sharedConversations` entry runs after this one and isn't erased
			// yet.
			const sharedIds = await legacyShareIds(userId);
			const tags = [...ctx.conversationIds.map((id) => id.toString()), ...sharedIds];
			if (tags.length === 0) return 0;
			const count = await collections.blobStore.count("files", {
				"metadata.conversation": { $in: tags },
			});
			await deleteConversationAttachments(ctx.conversationIds);
			if (sharedIds.length > 0) {
				await eraseBucketMatching({ "metadata.conversation": { $in: sharedIds } });
				await releasePreviewOwners("att", sharedIds);
			}
			return count;
		},
		count: async (userId, ctx) => {
			const sharedIds = await legacyShareIds(userId);
			const tags = [...ctx.conversationIds.map((id) => id.toString()), ...sharedIds];
			if (tags.length === 0) return 0;
			return collections.blobStore.count("files", { "metadata.conversation": { $in: tags } });
		},
	},
	{
		name: "bucket:knowledgeBlobs",
		owner: "metadata.owner (a stringified userId, direct)",
		mergeRule: "reassign",
		eraseRule: "custom",
		merge: async (stray, target) =>
			collections.blobStore.update("files", await uploadOwnerFilter(stray), {
				$set: { "metadata.owner": (await writeOwnerKey(target)).toString() },
			}),
		erase: async (userId) => eraseBucketMatching(await uploadOwnerFilter(userId)),
		count: async (userId) => collections.blobStore.count("files", await uploadOwnerFilter(userId)),
	},
	{
		name: "bucket:toolRunFiles",
		owner: "toolRuns.userId (via metadata.conversation = tool:<run id>)",
		mergeRule: "follows-conversation",
		eraseRule: "custom",
		// Files are tagged by the entry's id, which a merge never changes: the `toolRuns` entry's own
		// `userId` reassignment (below) is the whole move.
		merge: async () => 0,
		// Before `toolRuns` deletes the rows this reads to find them, as the conversation files do.
		erase: async (userId) => {
			const tags = await toolRunTags(userId);
			if (tags.length === 0) return 0;
			const count = await collections.blobStore.count("files", {
				"metadata.conversation": { $in: tags },
			});
			await deleteConversationAttachments(tags);
			return count;
		},
		count: async (userId) => {
			const tags = await toolRunTags(userId);
			return tags.length === 0
				? 0
				: collections.blobStore.count("files", { "metadata.conversation": { $in: tags } });
		},
	},
	{
		name: "bucket:codeAttachmentKeys",
		owner: "codeDevices.userId, via the code:<deviceId>:<sessionId> owner key",
		mergeRule: "no-op",
		eraseRule: "custom",
		// The key's deviceId doesn't change in a merge, so nothing here moves;
		// the device row's own reassignment (below) is the whole move.
		merge: async () => 0,
		erase: async (userId) => {
			const deviceIds = await collections.codeDevices
				.find({ userId: await ownerFilterValue(userId) })
				.project<{ _id: ObjectId }>({ _id: 1 })
				.toArray()
				.then((rows) => rows.map((r) => r._id.toString()));
			let count = 0;
			for (const deviceId of deviceIds) {
				count += await deleteAttachmentsByPrefix(`code:${deviceId}:`);
			}
			return count;
		},
		count: async (userId) => {
			const deviceIds = await collections.codeDevices
				.find({ userId: await ownerFilterValue(userId) })
				.project<{ _id: ObjectId }>({ _id: 1 })
				.toArray()
				.then((rows) => rows.map((r) => r._id.toString()));
			let count = 0;
			for (const deviceId of deviceIds) {
				const prefix = `code:${deviceId}:`;
				count += await collections.blobStore.count("files", {
					"metadata.conversation": { $regex: `^${escapeRegExp(prefix)}` },
				});
			}
			return count;
		},
	},
	{
		name: "conversations",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.conversations, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.conversations, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.conversations, "userId", userId),
	},
	{
		name: "projectMemories",
		owner: "authorUserId (erase: the owning project's userId)",
		// A merge moves the stray's authorship onto the target. The notes in
		// projects the stray *owned* need nothing: `projects` reassigns the
		// project and its notes follow by `projectId`.
		mergeRule: "reassign",
		eraseRule: "custom",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.projectMemories, "authorUserId", stray, target),
		// Notes in projects this person owns go with the project (user decision
		// 2). Notes they wrote in projects owned by somebody else are the
		// project's knowledge by now and stay; the author then reads as "deleted
		// user" because the account row is gone (see `projectMemoryViews`). That
		// is why this is not `by-owner` on `authorUserId`, and why it must run
		// *before* the `projects` entry below deletes the rows it reads.
		erase: async (userId) => {
			const owned = await ownedProjectIds(userId);
			if (owned.length === 0) return 0;
			const { deletedCount } = await collections.projectMemories.deleteMany({
				projectId: { $in: owned },
			});
			return deletedCount;
		},
		count: async (userId) => {
			const owned = await ownedProjectIds(userId);
			return owned.length === 0
				? 0
				: collections.projectMemories.countDocuments({ projectId: { $in: owned } });
		},
	},
	{
		name: "toolRuns",
		owner: "userId",
		// An entry is the user's, like a conversation: it moves to the surviving account on a merge
		// (its stored files are keyed by its own id and follow).
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) => reassignSimpleOwned(collections.toolRuns, "userId", stray, target),
		// Rows under either key, and their GridFS files (the `bucket:toolRunFiles` entry above has
		// already taken them by tag; this takes any that came after).
		erase: (userId) => deleteToolRunsOfUser(userId),
		count: (userId) => countByOwnerKeys(collections.toolRuns, "userId", userId),
	},
	{
		name: "projectDocuments",
		owner: "addedByUserId (erase: the owning project's userId)",
		// Authorship moves onto the target, as a note's does. A project the
		// stray *owned* moves with `projects`, and its documents follow by
		// `projectId` (the stored files are keyed `project:<id>`, which a merge
		// never changes).
		mergeRule: "reassign",
		eraseRule: "custom",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.projectDocuments, "addedByUserId", stray, target),
		// As the notes: documents in projects this person owns go with the
		// project — rows *and* the stored original and text, which are the part
		// no collection scan would find — while the ones they added to somebody
		// else's project are that project's by now and stay, the uploader then
		// reading "deleted user". Runs before `projects` for the same reason.
		erase: async (userId) => {
			const owned = await ownedProjectIds(userId);
			let count = 0;
			for (const projectId of owned) count += await deleteProjectDocuments(projectId);
			return count;
		},
		count: async (userId) => {
			const owned = await ownedProjectIds(userId);
			return owned.length === 0
				? 0
				: collections.projectDocuments.countDocuments({ projectId: { $in: owned } });
		},
	},
	{
		name: "agentSessionChats",
		owner: "userId",
		// Unique on (userId, deviceId, sessionId): a collision means both accounts kept a row for one
		// session id of one machine, which only one of them can own; the target's stays.
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.agentSessionChats, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.agentSessionChats, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.agentSessionChats, "userId", userId),
	},
	{
		// Sessions of deleted chats still to be deleted. Unique on (userId, deviceId, sessionId), as
		// the links they come from. Erased with the account: its computers go with it.
		name: "agentSessionRemovals",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.agentSessionRemovals, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.agentSessionRemovals, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.agentSessionRemovals, "userId", userId),
	},
	{
		// What scheduled runs have still to put back. Unique on (userId, deviceId, sessionId).
		name: "scheduleStepRestores",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.scheduleStepRestores, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.scheduleStepRestores, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.scheduleStepRestores, "userId", userId),
	},
	{
		// ADR 0152: the registry of kept files, and the owner's content-addressed blobs it names.
		// Unique on (userId, scopeKey, path): a collision means both accounts kept an entry for one
		// path of one session, which only one can own. The target's stays and the stray's versions
		// it lacks are folded into it (by digest), so nothing the stray kept is lost; blobs follow.
		// Erasure removes the rows first, then every blob the owner holds.
		name: "fileRegistry",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) => mergeFileRegistry(stray, target),
		erase: (userId) => eraseFileRegistry(userId),
	},
	{
		// What a session has copied (the caller's caps): a counter, rebuilt by use. A merge drops the
		// stray's; the target's own counter stands.
		name: "fileScopeUsage",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray) => deleteStrayRowsOwned(collections.fileScopeUsage, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.fileScopeUsage, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.fileScopeUsage, "userId", userId),
	},
	{
		// The clock of the 7-day sweep of agent sessions gone from their computer: one small row per
		// session. A merge drops the stray's (the clock starts over); erased with the account.
		name: "agentScopeMissing",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray) => deleteStrayRowsOwned(collections.agentScopeMissing, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.agentScopeMissing, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.agentScopeMissing, "userId", userId),
	},
	{
		// A transfer ticket (and its staged upload): minutes long, never carried over a merge.
		name: "transferTickets",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray) => deleteStrayRowsOwned(collections.transferTickets, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.transferTickets, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.transferTickets, "userId", userId),
	},
	{
		// The staged bytes of an open upload: same life as its ticket.
		name: "transferChunks",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray) => deleteStrayRowsOwned(collections.transferChunks, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.transferChunks, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.transferChunks, "userId", userId),
	},
	{
		name: "chatWakes",
		owner: "userId",
		// A pick-up queued for a chat that moves with the account (its conversation is reassigned).
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) => reassignSimpleOwned(collections.chatWakes, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.chatWakes, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.chatWakes, "userId", userId),
	},
	{
		name: "subChatRuns",
		owner: "userId",
		// Work handed to sub-chats (ADR 0174), with the task's text; both chats move with the account.
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) => reassignSimpleOwned(collections.subChatRuns, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.subChatRuns, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.subChatRuns, "userId", userId),
	},
	{
		name: "backgroundTasks",
		owner: "userId",
		// A chat's sub-agents with their threads (ADR 0143); the chat moves with the account.
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.backgroundTasks, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.backgroundTasks, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.backgroundTasks, "userId", userId),
	},
	{
		name: "projects",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) => reassignSimpleOwned(collections.projects, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.projects, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.projects, "userId", userId),
	},
	{
		name: "knowledgeDocuments",
		owner:
			"storeId, via vectorStores.ownerId (indirect: this collection carries no owner field of its own); projectFile.addedByUserId names who added a project file (ADR 0137)",
		mergeRule: "reassign",
		eraseRule: "custom",
		// A document belongs to its store, and the store's own reassignment
		// (below) is the move — except who *added* a project file, which stays
		// accountable (it may remove the file) and so follows the account onto
		// the target. Files a member added to somebody else's project outlive an
		// erasure and read "deleted user": nothing to do for them here.
		merge: (stray, target) =>
			reassignSimpleOwned(
				collections.knowledgeDocuments,
				"projectFile.addedByUserId",
				stray,
				target
			),
		// Through `deleteDerived`, which clears the Postgres passages (text and
		// vectors — the erasure promise covers them, not just their
		// retrievability), then the GridFS bytes, then the rows. It runs here,
		// before the `vectorStores` entry below: the store ids it needs are
		// that entry's rows. The erased person's own conversations are swept
		// too, for transcripts of theirs written into a base somebody else owns.
		erase: async (userId, ctx) => {
			const storeIds = await collections.vectorStores
				.find({ ownerId: await ownerFilterValue(userId) })
				.project<{ _id: ObjectId }>({ _id: 1 })
				.toArray()
				.then((rows) => rows.map((r) => r._id));
			const { documents } = await deleteDerived({
				storeIds,
				conversationId: ctx.conversationIds,
			});
			return documents;
		},
		count: async (userId, ctx) => {
			const storeIds = await collections.vectorStores
				.find({ ownerId: await ownerFilterValue(userId) })
				.project<{ _id: ObjectId }>({ _id: 1 })
				.toArray()
				.then((rows) => rows.map((r) => r._id));
			const refs = ctx.conversationIds.map(conversationSourceRef);
			const clauses: Record<string, unknown>[] = [];
			if (storeIds.length > 0) clauses.push({ storeId: { $in: storeIds } });
			if (refs.length > 0) clauses.push({ sourceRef: { $in: refs } });
			if (clauses.length === 0) return 0;
			return collections.knowledgeDocuments.countDocuments({ $or: clauses });
		},
	},
	{
		name: "vectorStores",
		owner: "ownerId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "ownerId",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.vectorStores, "ownerId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.vectorStores, "ownerId", userId),
		count: (userId) => countByOwnerKeys(collections.vectorStores, "ownerId", userId),
	},
	{
		name: "customModels",
		owner: "userId (anonymous sessions: sessionId, never merged)",
		mergeRule: "reassign-unique-rename",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on {userId, nameKey}: a stray's model can share a name with one
		// the target already has. Content, like a skill, so renamed not dropped.
		merge: (stray, target) => reassignCustomModels(stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.customModels, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.customModels, "userId", userId),
	},
	{
		name: "skills",
		owner: "userId",
		mergeRule: "reassign-unique-rename",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on {scope, userId, name}: a stray's skill can share a name,
		// in the same scope, with one the target already has. Unlike
		// mcpTokens/codeDevices this is content, not a credential or a
		// pairing record, so a conflict is resolved by renaming rather than
		// dropping (the orchestrator's decision).
		merge: (stray, target) =>
			reassignWithRenameOnConflict(collections.skills, "userId", "name", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.skills, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.skills, "userId", userId),
	},
	{
		name: "memories",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) => reassignSimpleOwned(collections.memories, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.memories, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.memories, "userId", userId),
	},
	{
		name: "mcpConnectors",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.mcpConnectors, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.mcpConnectors, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.mcpConnectors, "userId", userId),
	},
	{
		name: "connectorSwitches",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		// One row per person (unique on userId): preferences, not content. The
		// target's own switches stay; the stray's row is dropped on a collision.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.connectorSwitches, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.connectorSwitches, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.connectorSwitches, "userId", userId),
	},
	{
		name: "codeSessionConnectors",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on (userId, deviceId, sessionId): a device is one user's, so a collision is
		// two accounts that each kept an opt-in for the same session; the target's stays.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.codeSessionConnectors, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.codeSessionConnectors, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeSessionConnectors, "userId", userId),
	},
	{
		name: "codeRunTokens",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Ten-minute bearers (ADR 0166): the machine asks for a new one, under the target.
		merge: (stray) => deleteStrayRowsOwned(collections.codeRunTokens, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.codeRunTokens, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeRunTokens, "userId", userId),
	},
	{
		name: "codeReviewMarks",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on (userId, deviceId, sessionId, turn, path): a device is one user's, so a
		// collision is two accounts that each reviewed the same file; the target's stays.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.codeReviewMarks, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.codeReviewMarks, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeReviewMarks, "userId", userId),
	},
	{
		name: "codeMessageOrigins",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on (userId, deviceId, sessionId, clientMessageId): a device is one user's, so a
		// collision is two accounts that each recorded the same message id; the target's stays.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.codeMessageOrigins, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.codeMessageOrigins, "userId", userId),
	},
	{
		name: "codeApprovals",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on (userId, deviceId, sessionId, requestId): a device is one user's, so a
		// collision is two accounts that each recorded the same ask; the target's stays.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.codeApprovals, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.codeApprovals, "userId", userId),
	},
	{
		name: "mcpTokens",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on {connectorId, userId}: the stray and the target can each
		// already hold a token for the same connector. A credential, not
		// content — the target's stays, the stray's duplicate is dropped.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.mcpTokens, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.mcpTokens, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.mcpTokens, "userId", userId),
	},
	{
		name: "codeDevices",
		owner: "userId",
		mergeRule: "reassign-unique-keep-target",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Unique on {userId, machineId}: a fresh `machineId` is minted per
		// enroll, so a real collision is unlikely rather than impossible. A
		// pairing record, not content — the device simply re-links.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.codeDevices, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.codeDevices, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeDevices, "userId", userId),
	},
	{
		name: "cloudEnvironments",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// One per user (ADR 0130). The stray's environment is dropped on a merge and the target's kept;
		// `deleteCloudEnvironmentFor` has the manager remove the container and volume, and keeps trying.
		merge: async (stray) => {
			const { deleteCloudEnvironmentFor } = await import("#lib/server/code/cloud/environments.ts");
			return deleteCloudEnvironmentFor(stray);
		},
		erase: async (userId) => {
			const { deleteCloudEnvironmentFor } = await import("#lib/server/code/cloud/environments.ts");
			return deleteCloudEnvironmentFor(userId);
		},
		count: (userId) => countByOwnerKeys(collections.cloudEnvironments, "userId", userId),
	},
	{
		name: "cloudEnvTokens",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: async (stray) => deleteStrayRowsOwned(collections.cloudEnvTokens, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.cloudEnvTokens, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.cloudEnvTokens, "userId", userId),
	},
	{
		name: "codeAudit",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) => reassignSimpleOwned(collections.codeAudit, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.codeAudit, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeAudit, "userId", userId),
	},
	{
		name: "codeAppPairings",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// A ten-minute expectation of the desktop app's own galopin (appPairing.ts), bound to the
		// stray's session: carrying it to the target would let the target's account take in a machine
		// it never asked for. Erased with the account.
		merge: (stray) => deleteStrayRowsOwned(collections.codeAppPairings, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.codeAppPairings, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeAppPairings, "userId", userId),
	},
	{
		name: "codePairingCodes",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// A fifteen-minute pairing code (pairingCodes.ts), minted by the stray's session: carried to
		// the target it would let that session pair a computer into the target's account.
		merge: (stray) => deleteStrayRowsOwned(collections.codePairingCodes, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.codePairingCodes, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codePairingCodes, "userId", userId),
	},
	{
		name: "codeRelayTickets",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// An approval in flight (ADR 0121), bound to the stray's own card: carrying it to the
		// target would let the target approve a call it never saw. Erased with the account.
		merge: (stray) => deleteStrayRowsOwned(collections.codeRelayTickets, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.codeRelayTickets, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeRelayTickets, "userId", userId),
	},
	{
		name: "codeRelayLedger",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Hop and depth of sessions on the stray's computers, 24 hours at most: dropped, not moved.
		merge: (stray) => deleteStrayRowsOwned(collections.codeRelayLedger, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.codeRelayLedger, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeRelayLedger, "userId", userId),
	},
	{
		name: "codeRelayEvents",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Counters of calls and cards, two hours at most: dropped, not moved.
		merge: (stray) => deleteStrayRowsOwned(collections.codeRelayEvents, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.codeRelayEvents, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.codeRelayEvents, "userId", userId),
	},
	{
		name: "schedules",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		// No unique index on a person's schedules (a name may repeat), so a merge
		// is a plain move; their devices move with them, so the targets still resolve.
		// A merge moves the rows, not the stray's background grant (it is the stray identity's
		// authorization): the grant is dropped. The schedules move enabled and run on the target's own
		// grant; without one they skip and show the sign-in warning until the target has given it.
		merge: async (stray, target) => {
			await dropGrant(stray);
			const moved = await reassignSimpleOwned(collections.schedules, "userId", stray, target);
			// The rows moved, so the target's count is now too low: drop both counters and let the
			// next create reseed from the rows (an upward correction is not safe to do blindly).
			await dropScheduleCount(stray);
			await dropScheduleCount(target);
			return moved;
		},
		erase: (userId) => eraseByOwnerKeys(collections.schedules, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.schedules, "userId", userId),
	},
	{
		name: "scheduleCounts",
		owner: "_id",
		mergeRule: "no-op",
		eraseRule: "by-owner",
		ownerField: "_id",
		// The cap counter, keyed by the user's id. The schedules merge above drops the stray's and
		// rebuilds the target's, so there is nothing to move here; it goes with the account.
		merge: async () => 0,
		erase: (userId) => eraseByOwnerKeys(collections.scheduleCounts, "_id", userId),
		count: (userId) => countByOwnerKeys(collections.scheduleCounts, "_id", userId),
	},
	{
		name: "scheduleGrants",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// The grant is revoked at the identity provider (best effort) before the row goes.
		merge: async (stray) => ((await dropGrant(stray)) ? 1 : 0),
		erase: async (userId) => ((await dropGrant(userId)) ? 1 : 0),
		count: (userId) => countByOwnerKeys(collections.scheduleGrants, "userId", userId),
	},
	{
		name: "pushSubscriptions",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		// The unique key is the push endpoint, not the owner, so a merge is a
		// plain move: the browsers keep notifying, now the target.
		merge: (stray, target) =>
			reassignSimpleOwned(collections.pushSubscriptions, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.pushSubscriptions, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.pushSubscriptions, "userId", userId),
	},
	{
		name: "agentReviewLog",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		// What the reviewer decided for a person's machines stays with that person.
		merge: (stray, target) =>
			reassignSimpleOwned(collections.agentReviewLog, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.agentReviewLog, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.agentReviewLog, "userId", userId),
	},
	{
		name: "agentReviewUserSettings",
		owner: "userId",
		mergeRule: "keep-target-delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// One document per account (ADR 0109): the target's own survives, the stray's is dropped.
		merge: async (stray, target) => {
			const has = await countByOwnerKeys(collections.agentReviewUserSettings, "userId", target);
			if (has > 0) {
				return deleteStrayRowsOwned(collections.agentReviewUserSettings, "userId", stray);
			}
			return reassignWithUniqueConflictOwned(
				collections.agentReviewUserSettings,
				"userId",
				stray,
				target
			);
		},
		erase: (userId) => eraseByOwnerKeys(collections.agentReviewUserSettings, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.agentReviewUserSettings, "userId", userId),
	},
	{
		name: "scheduleRuns",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		// The record of what a schedule did stays with the person it ran for.
		merge: (stray, target) =>
			reassignSimpleOwned(collections.scheduleRuns, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.scheduleRuns, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.scheduleRuns, "userId", userId),
	},
	{
		name: "codeExecutionOutputs",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.codeExecutionOutputs, "userId", stray, target),
		erase: async (userId) => {
			const owner = await ownerFilterValue(userId);
			const docs = await collections.codeExecutionOutputs.find({ userId: owner }).toArray();
			await collections.blobStore.deleteMany(
				"codeOutputs",
				docs.map((doc) => doc.gridFsId)
			);
			const { deletedCount } = await collections.codeExecutionOutputs.deleteMany({
				userId: owner,
			});
			// The Office previews made from those files go too, unless another
			// account's identical file still uses the same one.
			await releasePreviewOwnerStrings(
				docs.map((doc) => `out:${doc.conversationId.toString()}-${doc.sha256}`)
			);
			return deletedCount;
		},
		count: (userId) => countByOwnerKeys(collections.codeExecutionOutputs, "userId", userId),
	},
	{
		name: "sharedArtifacts",
		owner: "ownerId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "ownerId",
		// The links (and the copies of artifacts they hold) belong to the account: moved with
		// it on a merge, deleted with it. Their conversations are erased by their own entry.
		merge: (stray, target) =>
			reassignSimpleOwned(collections.sharedArtifacts, "ownerId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.sharedArtifacts, "ownerId", userId),
		count: (userId) => countByOwnerKeys(collections.sharedArtifacts, "ownerId", userId),
	},
	{
		name: "settings",
		owner: "userId",
		mergeRule: "keep-target-delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// There is one settings row per account, so the target's stays and the stray's goes.
		merge: (stray) => deleteStrayRowsOwned(collections.settings, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.settings, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.settings, "userId", userId),
	},
	{
		name: "sessions",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray) => deleteStrayRowsOwned(collections.sessions, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.sessions, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.sessions, "userId", userId),
	},
	// Live-inference bookkeeping (ADR 0093 review: not exempt — several hold
	// user content: generationEvents.event is the streamed output,
	// mcpElicitations carries the request and the answer, parkedCalls the
	// code and its outcome, nestedAgentCalls its tool arguments, and
	// generations.error a failure message). TTL indexes still bound how long
	// any of this survives on its own; the registry entries are what make an
	// explicit erasure (and a merge that shouldn't lose an in-flight turn)
	// correct rather than incidental.
	{
		name: "generations",
		owner: "userId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Reassigned, not left behind: an in-flight generation may still be
		// running when a merge lands, and the resumed/heartbeating writer
		// looks it up by conversation, not by owner — but the owner is kept
		// current for the per-user live feed.
		merge: (stray, target) => reassignSimpleOwned(collections.generations, "userId", stray, target),
		erase: (userId) => eraseByOwnerKeys(collections.generations, "userId", userId),
	},
	{
		name: "generationEvents",
		owner: "conversationId (denormalised; carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.generationEvents, ctx),
	},
	{
		name: "turnStates",
		owner: "userId, and conversationId+messageId",
		mergeRule: "reassign",
		eraseRule: "by-owner-or-conversation",
		ownerField: "userId",
		merge: (stray, target) => reassignSimpleOwned(collections.turnStates, "userId", stray, target),
		erase: (userId, ctx) =>
			eraseByOwnerOrConversation(collections.turnStates, "userId", userId, ctx),
	},
	{
		name: "liveDocuments",
		owner: "userId, and conversationId",
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray, target) =>
			reassignSimpleOwned(collections.liveDocuments, "userId", stray, target),
		erase: async (userId) => {
			const owner = await ownerFilterValue(userId);
			const docs = await collections.liveDocuments.find({ userId: owner }).toArray();
			const ids = docs.flatMap((d) => [d.gridFsId, d.previousGridFsId].filter((id) => !!id));
			await collections.blobStore.deleteMany("codeOutputs", ids as never);
			const { deletedCount } = await collections.liveDocuments.deleteMany({ userId: owner });
			return deletedCount;
		},
	},
	{
		name: "codeRunFiles",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		// The records naming a run's files; the bytes are `codeExecutionOutputs`,
		// erased by owner above. Conversation deletion already removes these
		// (`deleteConversationDeliverables`); this is account erasure's half.
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.codeRunFiles, ctx),
	},
	{
		name: "artifactEdits",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		// A user's hand edits of text artifacts. Conversation deletion removes them
		// (`deleteConversationDeliverables`); this is account erasure's half.
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.artifactEdits, ctx),
	},
	{
		name: "artifactEditors",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		// Open editors and the assistant's lock on a document: short-lived (TTL on
		// `beatAt`), conversation-keyed.
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.artifactEditors, ctx),
	},
	{
		name: "webFetchCache",
		owner: "userId, and conversationId",
		mergeRule: "reassign",
		eraseRule: "by-owner-or-conversation",
		ownerField: "userId",
		// Extracted text of pages the person had the model read: theirs, and
		// (an anonymous session has no userId) the conversation's.
		merge: (stray, target) =>
			reassignWithUniqueConflictOwned(collections.webFetchCache, "userId", stray, target),
		erase: (userId, ctx) =>
			eraseByOwnerOrConversation(collections.webFetchCache, "userId", userId, ctx),
	},
	{
		name: "mcpElicitations",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.mcpElicitations, ctx),
	},
	{
		name: "parkedCalls",
		owner: "userId, and conversationId",
		mergeRule: "reassign",
		eraseRule: "by-owner-or-conversation",
		ownerField: "userId",
		// Reassigned like `generations`/`turnStates`: the sweeper that resumes
		// a parked tool call rebuilds the caller's identity from this row.
		merge: (stray, target) => reassignSimpleOwned(collections.parkedCalls, "userId", stray, target),
		erase: (userId, ctx) =>
			eraseByOwnerOrConversation(collections.parkedCalls, "userId", userId, ctx),
	},
	{
		name: "subAgentRuns",
		owner: "conversationId (userId is only the identity a resume acts as)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		// A paused helper's thread (ADR 0147): short-lived (a TTL on `createdAt`), and it only
		// ever resumes as the person whose turn it belongs to.
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.subAgentRuns, ctx),
	},
	{
		name: "subAgentTranscripts",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		// What each sub-agent did, tool results included: kept as long as its conversation.
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.subAgentTranscripts, ctx),
	},
	{
		name: "nestedAgentCalls",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.nestedAgentCalls, ctx),
	},
	{
		name: "messageSendClaims",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		// Which sends were accepted, so that a repeat is answered alike: ids and a fingerprint.
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.messageSendClaims, ctx),
	},
	{
		name: "waitingMessages",
		owner: "userId, and conversationId",
		mergeRule: "reassign",
		eraseRule: "by-owner-or-conversation",
		ownerField: "userId",
		// Messages waiting to be sent: each is sent as the account that wrote it.
		merge: (stray, target) =>
			reassignSimpleOwned(collections.waitingMessages, "userId", stray, target),
		erase: (userId, ctx) =>
			eraseByOwnerOrConversation(collections.waitingMessages, "userId", userId, ctx),
	},
	{
		name: "abortedGenerations",
		owner: "conversationId (carries no owner field of its own)",
		mergeRule: "follows-conversation",
		eraseRule: "by-conversation",
		merge: async () => 0,
		erase: (_userId, ctx) => eraseByConversation(collections.abortedGenerations, ctx),
	},
	{
		name: "messageEvents",
		owner: "userId (sometimes a sessionId string, never a stray's conversation)",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// Rate-limit bookkeeping, not content: the stray's are dropped rather
		// than reassigned, same as sessions.
		merge: (stray) => deleteStrayRowsOwned(collections.messageEvents, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.messageEvents, "userId", userId),
	},
	{
		// Consent pages and one-time codes in flight, minutes long (used codes a day).
		name: "appSignInRequests",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray) => deleteStrayRowsOwned(collections.appSignInRequests, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.appSignInRequests, "userId", userId),
		count: (userId) => countByOwnerKeys(collections.appSignInRequests, "userId", userId),
	},
	{
		// Native apps' sign-ins (ADR 0169). Those of the account that goes away END with it, on a
		// merge as on an erasure: an app must not become another account's without a consent.
		name: "appSignIns",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		merge: (stray) => deleteAppSignInsOfUser(stray),
		erase: (userId) => deleteAppSignInsOfUser(userId),
		count: (userId) => countByOwnerKeys(collections.appSignIns, "userId", userId),
	},
	{
		name: "mcpOauthPending",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// An in-flight OAuth handshake started as the stray; carrying it over
		// to the target would hand the target's browser someone else's
		// callback state.
		merge: (stray) => deleteStrayRowsOwned(collections.mcpOauthPending, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.mcpOauthPending, "userId", userId),
	},
	{
		name: "localConnectorOauth",
		owner: "userId",
		mergeRule: "delete-stray",
		eraseRule: "by-owner",
		ownerField: "userId",
		// A local connector's sign-in in flight (ADR 0102), started as the stray: carrying it to
		// the target would let the target's browser finish a sign-in it did not begin.
		merge: (stray) => deleteStrayRowsOwned(collections.localConnectorOauth, "userId", stray),
		erase: (userId) => eraseByOwnerKeys(collections.localConnectorOauth, "userId", userId),
	},
	{
		name: "withheldDownloadTokens",
		owner: "owner (a stringified userId, or an anonymous sessionId)",
		mergeRule: "delete-stray",
		eraseRule: "custom",
		// A one-time download link for a withheld file, minted for the stray's
		// own conversation: it is short-lived and tied to that owner, so it is
		// dropped rather than handed to the target, who can mint a fresh one.
		merge: async (stray) => {
			const { deletedCount } = await collections.withheldDownloadTokens.deleteMany({
				owner: await ownerStringFilter(stray),
			});
			return deletedCount;
		},
		erase: async (userId) => {
			const { deletedCount } = await collections.withheldDownloadTokens.deleteMany({
				owner: await ownerStringFilter(userId),
			});
			return deletedCount;
		},
		count: async (userId) =>
			collections.withheldDownloadTokens.countDocuments({
				owner: await ownerStringFilter(userId),
			}),
	},
];

/**
 * Collections whose feature is gone from the code (no type, no typed handle,
 * no index) but whose rows may still sit in an existing database. They are
 * read by raw name so an erased person's rows still go, and a merged-away
 * account's rows still move, exactly as when they were typed. A collection
 * that does not exist is a no-op: Mongo counts, updates and deletes nothing in
 * it and creates nothing. `tools` held no owner field and is not listed.
 */
export const RETIRED_COLLECTIONS: ReadonlyArray<{ name: string; ownerField: string }> = [
	{ name: "assistants", ownerField: "createdById" },
	{ name: "reports", ownerField: "createdBy" },
	// Public share links: nothing creates or serves them now. Their copied
	// files are tagged by share id, handled by `bucket:conversationFiles`.
	{ name: "sharedConversations", ownerField: "userId" },
];

async function retired(name: string): Promise<Collection<Document>> {
	return (await Database.getInstance()).rawCollection(name);
}

for (const { name, ownerField } of RETIRED_COLLECTIONS) {
	USER_KEYED_COLLECTIONS.push({
		name,
		owner: ownerField,
		mergeRule: "reassign",
		eraseRule: "by-owner",
		ownerField,
		merge: async (stray, target) =>
			reassignSimpleOwned(await retired(name), ownerField, stray, target),
		erase: async (userId) => eraseByOwnerKeys(await retired(name), ownerField, userId),
		count: async (userId) => countByOwnerKeys(await retired(name), ownerField, userId),
	});
}

/** Every plain (non-`bucket:`) collection this registry names is declared in
 * `database.ts`'s `getCollections()` under this exact key — asserted by the
 * guard spec, not just assumed here. */
function collectionForCount(name: string): Pick<Collection<Document>, "countDocuments"> {
	// Every plain name in the registry is a key of `collections` (asserted by the guard spec).
	return (collections as unknown as Record<string, Collection<Document>>)[name];
}

/**
 * A non-destructive count per registry entry, for the erasure preview (§9.3's
 * "dry run"): derived generically from `eraseRule`/`ownerField` for every
 * entry except the four `custom` ones, which carry their own `count`.
 */
export async function previewErasureCounts(
	userId: ObjectId,
	ctx: EraseContext
): Promise<Record<string, number>> {
	const counts: Record<string, number> = {};
	for (const entry of USER_KEYED_COLLECTIONS) {
		if (entry.count) {
			counts[entry.name] = await entry.count(userId, ctx);
			continue;
		}
		const collection = collectionForCount(entry.name);
		switch (entry.eraseRule) {
			case "by-owner":
				counts[entry.name] = await collection.countDocuments({
					[entry.ownerField as string]: await ownerFilterValue(userId),
				} as never);
				break;
			case "by-conversation":
				counts[entry.name] =
					ctx.conversationIds.length === 0
						? 0
						: await collection.countDocuments({
								conversationId: { $in: ctx.conversationIds },
							} as never);
				break;
			case "by-owner-or-conversation": {
				const or: Record<string, unknown>[] = [
					{ [entry.ownerField as string]: await ownerFilterValue(userId) },
				];
				if (ctx.conversationIds.length > 0) {
					or.push({ conversationId: { $in: ctx.conversationIds } });
				}
				counts[entry.name] = await collection.countDocuments({ $or: or } as never);
				break;
			}
			case "custom":
				// Every `custom` entry must carry its own `count` (checked above);
				// reaching here is a registry bug, not a runtime case to handle.
				throw new Error(`${entry.name}: eraseRule "custom" with no count()`);
		}
	}
	return counts;
}
