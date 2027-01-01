/**
 * The file registry (ADR 0152, step 1: agent sessions). One row per owner, scope and path, with a
 * list of versions; the registry holds the references to the content-addressed blobs (by owner
 * and sha256), so deleting a version releases its blob unless another version of the owner
 * still uses it, and `sweepOrphanContentBlobs` collects what no row names.
 *
 * Caps (copies per session, bytes per session) are the caller's policy (ADR 0150), enforced
 * before it registers; the registry only keeps `MAX_VERSIONS_PER_FILE`, dropping the oldest.
 */
import { ObjectId } from "mongodb";

import type { User } from "#lib/types/User.ts";

import { collections } from "#lib/server/database.ts";
import {
	hasOwnerKey,
	ownerFilterValue,
	ownerKeysFor,
	ownerMatch,
	ownerToStore,
	personKeyMigrationEnabled,
	personKeyWindowOpen,
	writeOwnerKey,
} from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import {
	CAS_BUCKET,
	CAS_PENDING_GRACE_MS,
	deleteContentBlobIfIdle,
	eraseContentBlobs,
	mergeContentBlobs,
	ownerKey,
	SHA256_HEX,
} from "#lib/server/blobs/contentAddressed.ts";
import {
	MANIFEST_MAX_BYTES,
	MANIFEST_MAX_FILES,
	scopeKey,
	type FileManifestEntry,
	type FileProvenance,
	type FileScope,
	type FileVersion,
	type RegisteredFile,
} from "#lib/types/FileRegistry.ts";
import { mergeCallIds } from "#lib/utils/agentCopy.ts";
import { deleteAgentShares, repointAgentShares } from "#lib/server/sharing/agentShares.ts";
import { agentVersionId } from "./agentVersionId.ts";
import { isReferenced, releaseDigests } from "./blobRefs";

export const MAX_VERSIONS_PER_FILE = 20;

export class InvalidManifestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InvalidManifestError";
	}
}

/** A relative, "/"-separated path with no empty, `.` or `..` segment, no backslash, no control character. */
export function validRelPath(p: string): boolean {
	if (!p || p.length > 512 || p.startsWith("/") || p.includes("\\")) return false;
	// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
	if (/[\u0000-\u001f\u007f]/.test(p)) return false;
	return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/**
 * Check a version's manifest (pages: at most `MANIFEST_MAX_FILES` files and `MANIFEST_MAX_BYTES`
 * bytes in all, the main file counted). Throws `InvalidManifestError`; an absent manifest is fine.
 */
export function validateManifest(version: Pick<FileVersion, "size" | "files">): void {
	const files = version.files;
	if (files === undefined) return;
	if (!Array.isArray(files)) throw new InvalidManifestError("The manifest is not a list.");
	if (files.length > MANIFEST_MAX_FILES)
		throw new InvalidManifestError(`A manifest holds at most ${MANIFEST_MAX_FILES} files.`);
	const seen = new Set<string>();
	let total = version.size;
	for (const f of files) {
		if (!f || typeof f.relPath !== "string" || !validRelPath(f.relPath))
			throw new InvalidManifestError("A manifest path is not a plain relative path.");
		if (seen.has(f.relPath)) throw new InvalidManifestError("A manifest path is listed twice.");
		seen.add(f.relPath);
		if (typeof f.sha256 !== "string" || !SHA256_HEX.test(f.sha256))
			throw new InvalidManifestError("A manifest digest is not a lower-case sha256.");
		if (!Number.isSafeInteger(f.size) || f.size < 0)
			throw new InvalidManifestError("A manifest size is not a whole number of bytes.");
		total += f.size;
	}
	if (total > MANIFEST_MAX_BYTES)
		throw new InvalidManifestError(`A manifest holds at most ${MANIFEST_MAX_BYTES} bytes.`);
}

/** Every digest a version references: its own and its manifest's. */
export function versionDigests(v: Pick<FileVersion, "sha256" | "files">): string[] {
	return [v.sha256, ...(v.files ?? []).map((f: FileManifestEntry) => f.sha256)];
}

/** What makes two versions the same content: the main digest and the manifest. */
function contentKey(v: Pick<FileVersion, "sha256" | "files">): string {
	const files = [...(v.files ?? [])]
		.sort((a, b) => (a.relPath < b.relPath ? -1 : 1))
		.map((f) => `${f.relPath}:${f.sha256}`);
	return [v.sha256, ...files].join("\n");
}

/**
 * Two rows' versions of one file as one list: the first's, then the second's that it lacks (by
 * content), in date order, the newest `MAX_VERSIONS_PER_FILE` kept. Shared by the merge and the
 * person-key re-key, so a collision of two owners' entries loses no version either way.
 */
export function foldVersions(mine: FileVersion[], other: FileVersion[]): FileVersion[] {
	const have = new Set(mine.map(contentKey));
	return [...mine, ...other.filter((v) => !have.has(contentKey(v)))]
		.sort((a, b) => a.at.getTime() - b.at.getTime())
		.slice(-MAX_VERSIONS_PER_FILE);
}

/**
 * The share clean-up of folding one entry's versions into another's (what `mergeFileRegistry` does,
 * shared with the person-key re-key's `fold-versions` collision): the links of the surviving entry
 * to a version that `foldVersions` trimmed go (unless a kept version has the same main file), and
 * the links of the folded entry, which is deleted, go with it, under whichever owner key holds them.
 * Call it after the surviving entry holds `folded` and the old one is deleted.
 */
export async function deleteFoldedShares(args: {
	/** The keys the folded entry's and the surviving entry's links may sit under. */
	owners: OwnerKey[];
	survivorId: ObjectId;
	foldedId: ObjectId;
	/** What `foldVersions(mine, other)` returned, and its inputs. */
	versions: FileVersion[];
	mine: FileVersion[];
	other: FileVersion[];
}): Promise<void> {
	const kept = new Set(args.versions.map((v) => v.sha256));
	const keptContent = new Set(args.versions.map(contentKey));
	const trimmed = [...args.mine, ...args.other]
		.filter((v) => !keptContent.has(contentKey(v)) && !kept.has(v.sha256))
		.map((v) => v.sha256);
	const stayed = new Set(args.versions.map(agentVersionId));
	const trimmedIds = args.mine.map(agentVersionId).filter((id) => !stayed.has(id));
	for (const owner of args.owners) {
		await deleteAgentShares(owner, [args.survivorId], trimmed, trimmedIds);
		await deleteAgentShares(owner, [args.foldedId]);
	}
}

export interface RegisterVersionInput {
	userId: OwnerKey;
	scope: FileScope;
	path: string;
	provenance: FileProvenance;
	version: FileVersion;
	/**
	 * One version per turn (ADR 0135 decision 3): when the latest version has the same `turn` and
	 * author as the new one, the new one takes its place instead of being appended, and the old
	 * bytes are released unless another version still names them.
	 */
	replaceSameTurn?: boolean;
}

function firstCallIds(v: FileVersion): FileVersion {
	const callIds = mergeCallIds(v);
	return callIds.length ? { ...v, callIds } : v;
}

/**
 * The next `updatedAt` of a row: now, and always later than the one read. A write is made
 * conditional on the `updatedAt` it read, so two writes in the same millisecond must not leave the
 * same value behind, or the second would pass the check over the first's change.
 */
export function nextUpdatedAt(read: Date): Date {
	return new Date(Math.max(Date.now(), read.getTime() + 1));
}

function isDuplicateKey(err: unknown): boolean {
	return (err as { code?: number })?.code === 11000;
}

/**
 * The row of an owner for a query, preferring the one already under the write key. While the re-key
 * can run, an `ObjectId` row and a person-key row may both exist for one unique key (scope, path);
 * writing `userId: <write key>` onto the old-key one would then raise E11000, so the write goes to the
 * row that already has the key, and the old-key row is left for the migration's collision rule.
 */
async function findPreferringWriteKey(
	userId: OwnerKey,
	rest: Record<string, unknown>
): Promise<RegisteredFile | null> {
	const owner = await writeOwnerKey(userId);
	const mine = await collections.fileRegistry.findOne({ ...rest, userId: owner } as never);
	if (mine) return mine;
	return collections.fileRegistry.findOne({
		...rest,
		userId: await ownerFilterValue(userId),
	} as never);
}

/** Tries of `registerVersion` before it gives up: more than the writers of one path at one moment. */
const REGISTER_ATTEMPTS = 25;

/**
 * Add a version to the file at (owner, scope, path), creating the entry on first use. A version
 * whose digest equals the latest one is not added again (the same bytes shown twice are one
 * version); the entry is touched. Returns the entry and whether a version was added.
 */
export async function registerVersion(
	input: RegisterVersionInput
): Promise<{ file: RegisteredFile; added: boolean }> {
	validateManifest(input.version);
	const key = scopeKey(input.scope);
	// Reads match the owner under either key while the re-key can run (`ownerMatch` is the key
	// itself, so the query is unchanged, when there is only one); a row created or written takes the
	// person key.
	const owner = await writeOwnerKey(input.userId);
	const rest = { scopeKey: key, path: input.path };
	for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt++) {
		const existing = await findPreferringWriteKey(input.userId, rest);
		if (!existing) {
			const now = new Date();
			const row: RegisteredFile = {
				_id: new ObjectId(),
				userId: owner,
				scope: input.scope,
				scopeKey: key,
				path: input.path,
				provenance: input.provenance,
				versions: [firstCallIds(input.version)],
				createdAt: now,
				updatedAt: now,
			};
			try {
				await collections.fileRegistry.insertOne(row);
				return { file: row, added: true };
			} catch (err) {
				if (isDuplicateKey(err)) continue; // a concurrent first registration: fold into it
				throw err;
			}
		}
		const latest = existing.versions.at(-1);
		if (latest && contentKey(latest) === contentKey(input.version)) {
			// The same bytes shown again are no new version, but the show is remembered on it, so
			// a card for that call finds its copy.
			const now = nextUpdatedAt(existing.updatedAt);
			const callIds = mergeCallIds(latest, input.version);
			const index = existing.versions.length - 1;
			let touched: RegisteredFile | null;
			try {
				touched = await collections.fileRegistry.findOneAndUpdate(
					// The owner too: a merge or the re-key may have moved the row since it was read.
					{ _id: existing._id, updatedAt: existing.updatedAt, userId: existing.userId },
					{
						$set: {
							updatedAt: now,
							userId: owner,
							...(callIds.length ? { [`versions.${index}.callIds`]: callIds } : {}),
						},
					},
					{ returnDocument: "after" }
				);
			} catch (err) {
				// The old-key row would take the key a row already holds: retry against that row.
				if (isDuplicateKey(err)) continue;
				throw err;
			}
			if (!touched) continue; // lost a race with another registration: re-read and retry
			return { file: touched, added: false };
		}
		const sameTurn =
			input.replaceSameTurn === true &&
			latest !== undefined &&
			latest.turn !== undefined &&
			latest.turn === input.version.turn &&
			latest.author === input.version.author;
		// A version that replaces one of its turn answers for the shows of both.
		const callIds = mergeCallIds(...(sameTurn && latest ? [latest] : []), input.version);
		const next: FileVersion = callIds.length ? { ...input.version, callIds } : input.version;
		const versions = [...(sameTurn ? existing.versions.slice(0, -1) : existing.versions), next];
		const dropped = versions.splice(0, Math.max(versions.length - MAX_VERSIONS_PER_FILE, 0));
		if (sameTurn && latest) dropped.push(latest);
		let updated: RegisteredFile | null;
		try {
			updated = await collections.fileRegistry.findOneAndUpdate(
				{ _id: existing._id, updatedAt: existing.updatedAt, userId: existing.userId },
				{
					$set: {
						versions,
						provenance: input.provenance,
						updatedAt: nextUpdatedAt(existing.updatedAt),
						// A row found under the old key is re-keyed by being written.
						userId: owner,
					},
				},
				{ returnDocument: "after" }
			);
		} catch (err) {
			// The old-key row would take the key a row already holds: retry against that row.
			if (isDuplicateKey(err)) continue;
			throw err;
		}
		if (!updated) continue; // lost a race with another registration: re-read and retry
		// Share links (ADR 0150 item 3): a turn's replaced version hands its links to the new one;
		// a version dropped for room takes its links with it.
		const kept = new Set(versions.map((v) => v.sha256));
		if (sameTurn && latest) {
			await repointAgentShares(
				input.userId,
				updated,
				{
					sha256: latest.sha256,
					versionId: agentVersionId(latest),
					gone: !kept.has(latest.sha256),
				},
				{
					sha256: next.sha256,
					size: next.size,
					mime: next.mime,
					files: next.files,
					at: next.at,
					version: versions.length,
				}
			);
		}
		await deleteAgentShares(
			input.userId,
			[existing._id],
			dropped.map((v) => v.sha256).filter((sha) => !kept.has(sha) && sha !== latest?.sha256),
			dropped.filter((v) => !(sameTurn && v === latest)).map(agentVersionId)
		);
		await releaseDigests(input.userId, dropped.flatMap(versionDigests));
		return { file: updated, added: true };
	}
	throw new Error("Could not register the file version: too much contention");
}

export async function getFile(userId: OwnerKey, fileId: ObjectId): Promise<RegisteredFile | null> {
	return collections.fileRegistry.findOne({ _id: fileId, userId: await ownerFilterValue(userId) });
}

export async function findFile(
	userId: OwnerKey,
	scope: FileScope,
	path: string
): Promise<RegisteredFile | null> {
	return collections.fileRegistry.findOne({
		userId: await ownerFilterValue(userId),
		scopeKey: scopeKey(scope),
		path,
	});
}

export async function listScopeFiles(
	userId: OwnerKey,
	scope: FileScope
): Promise<RegisteredFile[]> {
	return collections.fileRegistry
		.find({ userId: await ownerFilterValue(userId), scopeKey: scopeKey(scope) })
		.sort({ path: 1 })
		.toArray();
}

/** Delete one file entry, releasing its blobs. */
export async function deleteFile(userId: OwnerKey, fileId: ObjectId): Promise<boolean> {
	const row = await collections.fileRegistry.findOneAndDelete({
		_id: fileId,
		userId: await ownerFilterValue(userId),
	});
	if (!row) return false;
	await releaseRow(userId, row);
	return true;
}

/** What a deleted entry leaves behind: its links and its blob references. */
async function releaseRow(userId: OwnerKey, row: RegisteredFile): Promise<void> {
	await deleteAgentShares(userId, [row._id]);
	await releaseDigests(userId, row.versions.flatMap(versionDigests));
}

/**
 * Delete versions of a file by digest ("delete older versions"); the entry goes with its last
 * version. With `keepLatest`, the latest version of the entry as it is when written stays,
 * whatever was asked.
 */
export async function deleteVersions(
	userId: OwnerKey,
	fileId: ObjectId,
	sha256s: string[],
	{ keepLatest = false }: { keepLatest?: boolean } = {}
): Promise<boolean> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const row = await getFile(userId, fileId);
		if (!row) return false;
		const drop = new Set(sha256s);
		const latest = row.versions.at(-1);
		if (keepLatest && latest) drop.delete(latest.sha256);
		const kept = row.versions.filter((v) => !drop.has(v.sha256));
		if (kept.length === 0) {
			// Only the entry as read: a version registered meanwhile must not go with it.
			const deleted = await collections.fileRegistry.findOneAndDelete({
				_id: fileId,
				userId: await ownerFilterValue(userId),
				updatedAt: row.updatedAt,
			});
			if (!deleted) continue;
			await releaseRow(userId, deleted);
			return true;
		}
		// Conditional on what was read: a version registered meanwhile must not be written away.
		const where = {
			_id: fileId,
			userId: await ownerFilterValue(userId),
			updatedAt: row.updatedAt,
		};
		const set = { versions: kept, updatedAt: nextUpdatedAt(row.updatedAt) };
		let matched: number;
		try {
			({ matchedCount: matched } = await collections.fileRegistry.updateOne(where, {
				$set: { ...set, userId: await writeOwnerKey(userId) },
			}));
		} catch (err) {
			if (!isDuplicateKey(err)) throw err;
			// A row under the person key already holds this path: leave this one under its old key
			// (the re-key's collision rule folds it) and write the versions only.
			({ matchedCount: matched } = await collections.fileRegistry.updateOne(where, { $set: set }));
		}
		if (matched === 0) continue;
		await deleteAgentShares(userId, [fileId], [...drop]);
		await releaseDigests(
			userId,
			row.versions.filter((v) => drop.has(v.sha256)).flatMap(versionDigests)
		);
		return true;
	}
	throw new Error("Could not delete the file versions: too much contention");
}

/** Erasure (ahead of the blob cleanup, which it then performs): the owner's rows, then their blobs. */
export async function eraseFileRegistry(userId: OwnerKey): Promise<number> {
	// Under every key the person's rows may carry.
	const keys = await ownerKeysFor(userId);
	const { deletedCount } = await collections.fileRegistry.deleteMany({ userId: ownerMatch(keys) });
	// The links go with the account in `sharedArtifacts`' own entry; this keeps none dangling.
	await collections.sharedArtifacts.deleteMany({
		ownerId: ownerMatch(keys),
		agent: { $exists: true },
	});
	for (const key of keys) await eraseContentBlobs(collections.blobStore, key);
	return deletedCount;
}

/**
 * Merge: move the stray's entries onto the target. An entry that collides on scope and path with
 * one the target holds is folded into it: the stray's versions the target lacks (by digest) are
 * added in date order, the stray's row is dropped. Blobs follow (`mergeContentBlobs`).
 */
export async function mergeFileRegistry(
	stray: OwnerKey,
	target: OwnerKey,
	/** Hooks between a read and the write that depends on it; specs write from them. */
	options: { beforeFoldWrite?: () => unknown; beforeFoldDelete?: () => unknown } = {}
): Promise<number> {
	// Every key either account's rows may carry (ADR 0161); one each while the re-key is off.
	const write = await writeOwnerKey(target);
	const targetKeys = await ownerKeysFor(target);
	const strayKeys = (await ownerKeysFor(stray)).filter((k) => !hasOwnerKey(targetKeys, k));
	// Blobs first: a row is never moved to an owner whose blob it names is still the stray's. A
	// crash in between leaves rows naming blobs the target now holds, which the next run finishes.
	// A blob names its owner as a string, so an id and its hex are one owner there.
	for (const from of new Set(strayKeys.map(String))) {
		if (from !== String(write)) await mergeContentBlobs(collections.blobStore, from, write);
	}
	const rows = await collections.fileRegistry.find({ userId: ownerMatch(strayKeys) }).toArray();
	const dropShares = async (
		owners: OwnerKey[],
		ids: ObjectId[],
		shas?: string[],
		versionIds?: string[]
	) => {
		for (const owner of owners) await deleteAgentShares(owner, ids, shas, versionIds);
	};
	let moved = 0;
	for (const scanned of rows) {
		for (;;) {
			// Read again on every attempt: a version may have been registered on either row.
			const row = await collections.fileRegistry.findOne({
				_id: scanned._id,
				userId: ownerMatch(strayKeys),
			});
			if (!row) break;
			const at = { scopeKey: row.scopeKey, path: row.path };
			const mine =
				(await collections.fileRegistry.findOne({ userId: write, ...at })) ??
				(await collections.fileRegistry.findOne({ userId: ownerMatch(targetKeys), ...at }));
			if (!mine) {
				try {
					// `updatedAt` moves with it, so a write made from the row as read is refused.
					await collections.fileRegistry.updateOne(
						{ _id: row._id },
						{ $set: { userId: write, updatedAt: nextUpdatedAt(row.updatedAt) } }
					);
				} catch (err) {
					// A first registration took the path since: fold into it.
					if (isDuplicateKey(err)) continue;
					throw err;
				}
				moved += 1;
				break;
			}
			const have = new Set(mine.versions.map(contentKey));
			const merged = [
				...mine.versions,
				...row.versions.filter((v) => !have.has(contentKey(v))),
			].sort((a, b) => a.at.getTime() - b.at.getTime());
			const versions = merged.slice(-MAX_VERSIONS_PER_FILE);
			await options.beforeFoldWrite?.();
			const written = await collections.fileRegistry.updateOne(
				{ _id: mine._id, updatedAt: mine.updatedAt },
				{ $set: { versions, updatedAt: nextUpdatedAt(mine.updatedAt) } }
			);
			if (written.matchedCount === 0) continue;
			// The target's own versions the trim dropped take their links with them (a link points at
			// a version that must exist), unless another kept version has the same main file.
			const kept = new Set(versions.map((v) => v.sha256));
			await dropShares(
				targetKeys,
				[mine._id],
				merged
					.slice(0, merged.length - versions.length)
					.flatMap((v) => (kept.has(v.sha256) ? [] : [v.sha256])),
				merged.slice(0, merged.length - versions.length).map(agentVersionId)
			);
			await options.beforeFoldDelete?.();
			// Only the row as folded: a version added to it since is folded on the next round.
			const deleted = await collections.fileRegistry.deleteOne({
				_id: row._id,
				updatedAt: row.updatedAt,
			});
			if (deleted.deletedCount === 0) continue;
			// The folded entry's links point at a row that is gone: they stop working (their versions
			// the target already holds would need a new link of their own).
			// (Whichever of the two owns the link by now: the merge moves them in its own order.)
			await dropShares([...strayKeys, ...targetKeys], [row._id]);
			moved += 1;
			break;
		}
	}
	return moved;
}

/**
 * One mark-and-sweep: content-addressed blobs that no registry version names (older than the
 * grace period, so a blob just stored and not yet registered is safe), rows still `pending`
 * after the grace period (a crash mid-write), and expired tickets with their staged chunks.
 */
export async function sweepTransfer(now = new Date()): Promise<{
	blobs: number;
	pending: number;
	tickets: number;
}> {
	const cutoff = new Date(now.getTime() - CAS_PENDING_GRACE_MS);
	const store = collections.blobStore;
	let blobs = 0;
	// While the person-key re-key runs, a blob and the registry row that names it may sit under
	// different owner keys for a moment (blobs are re-keyed first): marking now would delete live
	// content. Tickets still expire below.
	if (await personKeyWindowOpen()) return { blobs, pending: 0, tickets: await sweepTickets(now) };
	// A user flagged `personKeyPending` may be half re-keyed (their login ran the blob step, a later
	// step failed, the flag is cleared only at the end): their blobs and registry rows can sit under
	// different keys, so their blobs, under either key, are left alone until the flag is gone.
	const halfMoved = new Set<string>();
	for await (const u of collections.users
		.find({ personKeyPending: true })
		.project<Pick<User, "_id" | "gatewayUserId" | "personKeyFormer">>({
			gatewayUserId: 1,
			personKeyFormer: 1,
		})) {
		halfMoved.add(u._id.toHexString());
		if (u.gatewayUserId) halfMoved.add(u.gatewayUserId);
		for (const id of u.personKeyFormer ?? []) halfMoved.add(id);
	}
	for await (const blob of store.iterate(CAS_BUCKET, {
		"metadata.cas.sha256": { $exists: true },
		uploadDate: { $lt: cutoff },
		// A blob a dedupe touched within the grace period is waiting for its registration.
		"metadata.cas.touchedAt": { $not: { $gte: cutoff } },
	})) {
		const cas = blob.metadata.cas as { owner: string; sha256: string };
		if (halfMoved.has(cas.owner)) continue;
		if (await isReferenced(cas.owner, cas.sha256, now)) continue;
		if (await deleteContentBlobIfIdle(store, blob.id, cutoff)) blobs += 1;
	}
	// A claim whose delete never ran (a crash between the two).
	const claimed = await store.find(CAS_BUCKET, {
		"metadata.casDeleting": { $exists: true },
		uploadDate: { $lt: cutoff },
	});
	if (claimed.length)
		blobs += (
			await store.deleteMany(
				CAS_BUCKET,
				claimed.map((b) => b.id)
			)
		).deleted;
	const stale = await store.find(CAS_BUCKET, {
		"metadata.pending": true,
		"metadata.casPending": { $exists: true },
		uploadDate: { $lt: cutoff },
	});
	const pending = stale.length
		? (
				await store.deleteMany(
					CAS_BUCKET,
					stale.map((b) => b.id)
				)
			).deleted
		: 0;
	return { blobs, pending, tickets: await sweepTickets(now) };
}

/** Expired tickets with their staged chunks. */
async function sweepTickets(now: Date): Promise<number> {
	const expired = await collections.transferTickets
		.find({ expiresAt: { $lt: now } })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	let tickets = 0;
	if (expired.length) {
		const expiredIds = expired.map((t) => t._id);
		await collections.transferChunks.deleteMany({ uploadId: { $in: expiredIds } });
		tickets = (await collections.transferTickets.deleteMany({ _id: { $in: expiredIds } }))
			.deletedCount;
	}
	return tickets;
}

// --- per-scope usage, for the caller's caps (ADR 0150) ------------------------------------------

/** What a scope has copied so far: a counter that deleting a copy does not hand back. */
export async function scopeUsage(
	userId: OwnerKey,
	scope: FileScope
): Promise<{ copies: number; bytes: number }> {
	const row = await collections.fileScopeUsage.findOne({
		userId: await ownerFilterValue(userId),
		scopeKey: scopeKey(scope),
	});
	return { copies: row?.copies ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * Reserve room for a copy before it is made: one conditional update that adds `want` to the scope's
 * counter only if the result stays within `limits`, so two concurrent copies cannot both slip under
 * the cap. True when reserved; the caller gives the reservation back with `releaseScopeUsage` when
 * the copy then fails.
 */
export async function reserveScopeUsage(
	userId: OwnerKey,
	scope: FileScope,
	want: { copies: number; bytes: number },
	limits: { copies: number; bytes: number }
): Promise<boolean> {
	if (want.copies < 0 || want.bytes < 0) throw new RangeError("A reservation cannot be negative");
	if (want.copies > limits.copies || want.bytes > limits.bytes) return false;
	const key = scopeKey(scope);
	// The counter of a person whose rows may sit under either key is matched under both, and
	// takes the person key by being written (an upsert does not inherit it from a `$in`).
	const keys = await ownerKeysFor(userId);
	// Decided on the re-key being enabled, not on how many keys the owner has: with it off, the
	// row keeps the owner as given and is never re-keyed.
	const rekey = personKeyMigrationEnabled();
	const owner = await ownerToStore(userId);
	let filter: Record<string, unknown> = { userId: ownerMatch(keys), scopeKey: key };
	// Prefer the counter already under the write key: writing it onto an old-key counter beside it
	// would raise E11000 on the unique (owner, scope).
	if (
		rekey &&
		(await collections.fileScopeUsage.countDocuments({ userId: owner, scopeKey: key }))
	) {
		filter = { userId: owner, scopeKey: key };
	}
	await collections.fileScopeUsage
		.updateOne(
			filter as never,
			{
				$setOnInsert: {
					scope,
					copies: 0,
					bytes: 0,
					updatedAt: new Date(),
					userId: owner,
				},
			},
			{ upsert: true }
		)
		.catch((err) => {
			if (!isDuplicateKey(err)) throw err; // a concurrent first use: the row is there
		});
	const limit = {
		copies: { $lte: limits.copies - want.copies },
		bytes: { $lte: limits.bytes - want.bytes },
	};
	const reserve = (where: Record<string, unknown>, setOwner: boolean) =>
		collections.fileScopeUsage.updateOne(where as never, {
			$inc: { copies: want.copies, bytes: want.bytes },
			$set: { updatedAt: new Date(), ...(setOwner ? { userId: owner } : {}) },
		});
	let reserved;
	try {
		reserved = await reserve({ ...filter, ...limit }, rekey);
	} catch (err) {
		if (!isDuplicateKey(err)) throw err;
		// An old-key counter would take the key a counter already holds (one made just now):
		// reserve against that one.
		reserved = await reserve({ userId: owner, scopeKey: key, ...limit }, false);
	}
	return reserved.modifiedCount === 1;
}

/** Give back a reservation (the copy failed). The counter never goes below zero. */
export async function releaseScopeUsage(
	userId: OwnerKey,
	scope: FileScope,
	amount: { copies: number; bytes: number }
): Promise<void> {
	const filter = { userId: await ownerFilterValue(userId), scopeKey: scopeKey(scope) };
	await collections.fileScopeUsage.updateOne(
		{ ...filter, copies: { $gte: amount.copies }, bytes: { $gte: amount.bytes } },
		{ $inc: { copies: -amount.copies, bytes: -amount.bytes } }
	);
}

// --- deleting a scope --------------------------------------------------------------------------

async function deleteRows(userId: OwnerKey, rows: RegisteredFile[]): Promise<void> {
	if (rows.length === 0) return;
	await collections.fileRegistry.deleteMany({
		userId: await ownerFilterValue(userId),
		_id: { $in: rows.map((r) => r._id) },
	});
	await deleteAgentShares(
		userId,
		rows.map((r) => r._id)
	);
	await releaseDigests(
		userId,
		rows.flatMap((r) => r.versions.flatMap(versionDigests))
	);
}

/** Delete every entry of a scope (a session that ended) with its blobs, and its usage counter. Returns the entries removed. */
export async function deleteScope(userId: OwnerKey, scope: FileScope): Promise<number> {
	const key = scopeKey(scope);
	const match = await ownerFilterValue(userId);
	const rows = await collections.fileRegistry.find({ userId: match, scopeKey: key }).toArray();
	await deleteRows(userId, rows);
	await collections.fileScopeUsage.deleteMany({ userId: match, scopeKey: key });
	await collections.agentScopeMissing.deleteMany({ userId: match, scopeKey: key });
	return rows.length;
}

/** Delete every scope of a machine (it was unpaired or removed), with blobs and counters. Returns the entries removed. */
export async function deleteDeviceScopes(userId: OwnerKey, deviceId: string): Promise<number> {
	const match = await ownerFilterValue(userId);
	const rows = await collections.fileRegistry
		.find({ userId: match, "scope.deviceId": deviceId })
		.toArray();
	await deleteRows(userId, rows);
	await collections.fileScopeUsage.deleteMany({ userId: match, "scope.deviceId": deviceId });
	await collections.agentScopeMissing.deleteMany({ userId: match, "scope.deviceId": deviceId });
	return rows.length;
}

// --- the 7-day sweep of sessions gone from their machine (ADR 0150 item 3) -------------------------

/**
 * Every agent-session scope that holds copies (the registry's own scopes, not the usage counters),
 * with when it was first found missing.
 */
export async function listAgentScopes(): Promise<
	{ userId: OwnerKey; deviceId: string; sessionId: string; missingSince?: Date; backend?: string }[]
> {
	const scopes = await collections.fileRegistry
		.aggregate<{ _id: { userId: OwnerKey; deviceId: string; sessionId: string } }>([
			{ $match: { "scope.kind": "agentSession" } },
			{
				$group: {
					_id: {
						userId: "$userId",
						deviceId: "$scope.deviceId",
						sessionId: "$scope.sessionId",
					},
				},
			},
		])
		.toArray();
	const missing = new Map<string, Date>();
	for (const m of await collections.agentScopeMissing.find({}).toArray())
		missing.set(`${ownerKey(m.userId)}:${m.scopeKey}`, m.missingSince);
	const agents = new Map<string, string>();
	for (const u of await collections.fileScopeUsage.find({ backend: { $exists: true } }).toArray())
		agents.set(`${ownerKey(u.userId)}:${u.scopeKey}`, u.backend as string);
	return scopes.map(({ _id }) => {
		const key = scopeKey({
			kind: "agentSession",
			deviceId: _id.deviceId,
			sessionId: _id.sessionId,
		});
		const since = missing.get(`${ownerKey(_id.userId)}:${key}`);
		const backend = agents.get(`${ownerKey(_id.userId)}:${key}`);
		return {
			..._id,
			...(since ? { missingSince: since } : {}),
			...(backend ? { backend } : {}),
		};
	});
}

/** The agent a session's scope was last listed under, kept on its usage counter. */
export async function setScopeAgent(
	userId: OwnerKey,
	scope: FileScope,
	backend: string
): Promise<void> {
	await collections.fileScopeUsage.updateMany(
		{ userId: await ownerFilterValue(userId), scopeKey: scopeKey(scope) },
		{ $set: { backend } }
	);
}

/**
 * Drop the clocks of scopes that no longer hold any files (their copies were deleted by hand, so
 * nothing is left to sweep). `live` is what `listAgentScopes` returned.
 */
export async function pruneScopeMissing(
	live: { userId: OwnerKey; deviceId: string; sessionId: string }[]
): Promise<number> {
	const held = new Set(
		live.map(
			(r) =>
				`${ownerKey(r.userId)}:${scopeKey({ kind: "agentSession", deviceId: r.deviceId, sessionId: r.sessionId })}`
		)
	);
	// A mark is held when a live scope exists under any key of its owner: a mark under the
	// `ObjectId` and a scope under the person key (or the reverse) are one session.
	const keysOf = new Map<string, string[]>();
	const isHeld = async (m: { userId: OwnerKey; scopeKey: string }) => {
		const id = ownerKey(m.userId);
		let keys = keysOf.get(id);
		if (!keys) {
			keys = (await ownerKeysFor(m.userId)).map(ownerKey);
			keysOf.set(id, keys);
		}
		return keys.some((k) => held.has(`${k}:${m.scopeKey}`));
	};
	const orphans = [];
	for (const m of await collections.agentScopeMissing.find({}).toArray()) {
		if (!(await isHeld(m))) orphans.push(m);
	}
	if (orphans.length === 0) return 0;
	return (
		await collections.agentScopeMissing.deleteMany({ _id: { $in: orphans.map((m) => m._id) } })
	).deletedCount;
}

/** Record that the session was not listed (first time only: an earlier mark stands). */
export async function markScopeMissing(
	userId: OwnerKey,
	scope: FileScope,
	now = new Date()
): Promise<void> {
	const keys = await ownerKeysFor(userId);
	await collections.agentScopeMissing
		.updateOne(
			{ userId: ownerMatch(keys), scopeKey: scopeKey(scope) },
			{
				$setOnInsert: {
					scope,
					missingSince: now,
					// An upsert does not take the owner from a `$in`. Decided on the re-key being
					// enabled, not on the key count: with it off the owner is kept as given.
					userId: await ownerToStore(userId),
				},
			},
			{ upsert: true }
		)
		.catch((err) => {
			if (!isDuplicateKey(err)) throw err; // a concurrent first mark: its clock stands
		});
}

/** The session is listed again (or still exists): its clock starts over. */
export async function clearScopeMissing(userId: OwnerKey, scope: FileScope): Promise<void> {
	await collections.agentScopeMissing.deleteMany({
		userId: await ownerFilterValue(userId),
		scopeKey: scopeKey(scope),
	});
}
