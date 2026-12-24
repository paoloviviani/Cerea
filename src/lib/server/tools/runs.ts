/**
 * The Tools history: one entry per upload to Transcription or Document extraction, owning the file
 * and its results (`#lib/types/ToolRun.ts`), kept by the same rule as a chat's attachments: until the
 * user deletes the entry, or the account goes.
 *
 * Bytes live in the chat blob store, tagged `metadata.conversation = tool:<id>` so that
 * `deleteConversationAttachments` removes them by tag and the orphan sweep (`orphanAttachments.ts`)
 * finds a tag with no entry. The file is `tool:<id>:file`, each result `tool:<id>:result:<key>`
 * (JSON), neither a name any attachment route resolves. Everything here takes the owner and answers
 * "not found" for another user's entry, so a caller cannot tell which ids exist.
 */
import { createHash, randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { deleteConversationAttachments } from "#lib/server/files/deleteConversationAttachments.ts";
import { logger } from "#lib/server/logger.ts";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type {
	ToolRun,
	ToolRunKind,
	ToolRunOptions,
	ToolRunResultRow,
	ToolRunView,
} from "#lib/types/ToolRun.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

/** How many entries a list answers at once; the rest are one "Show more" away (newest first). */
export const TOOL_RUNS_PAGE_SIZE = 20;
/** Results one entry keeps (one per option combination); the oldest go past it. */
export const TOOL_RUN_MAX_RESULTS = 20;
/** A claim on a result that was not refreshed for this long is free again. */
const CLAIM_STALE_MS = 2 * 60 * 1000;
const CLAIM_BEAT_MS = 30 * 1000;

export function toolRunOwnerKey(id: ObjectId | string): string {
	return `tool:${id.toString()}`;
}

/** `tool:<24 hex>` -> the id, for the orphan sweep. */
export function parseToolRunOwnerKey(key: string): string | null {
	return /^tool:([0-9a-f]{24})$/.exec(key)?.[1] ?? null;
}

export function normalizeOptions(options: Partial<ToolRunOptions>): ToolRunOptions {
	return {
		model: (options.model ?? "").trim(),
		language: (options.language ?? "").trim(),
		pages: (options.pages ?? "").trim(),
	};
}

export function resultKey(options: ToolRunOptions): string {
	return createHash("sha256")
		.update(`${options.model}|${options.language}|${options.pages}`)
		.digest("hex")
		.slice(0, 24);
}

export function toView(run: ToolRun): ToolRunView {
	const latest = run.results.at(-1);
	return {
		id: run._id.toString(),
		tool: run.tool,
		name: run.name,
		mime: run.mime,
		size: run.size,
		createdAt: run.createdAt.toISOString(),
		updatedAt: run.updatedAt.toISOString(),
		...(latest?.producedBy ? { producedBy: latest.producedBy } : {}),
		results: run.results.map((r) => ({
			key: r.key,
			options: r.options,
			...(r.producedBy ? { producedBy: r.producedBy } : {}),
			chars: r.chars,
			createdAt: r.createdAt.toISOString(),
		})),
	};
}

async function putBlob(
	id: ObjectId,
	filename: string,
	bytes: Uint8Array,
	extra: Record<string, unknown>
): Promise<ObjectId> {
	const blob = await collections.blobStore.put(
		"files",
		{ filename, metadata: { conversation: toolRunOwnerKey(id), toolRun: true, ...extra } },
		bytes
	);
	return blob.id;
}

function resultFilename(id: ObjectId, key: string): string {
	return `${toolRunOwnerKey(id)}:result:${key}`;
}

/**
 * Store a new entry: the file and its first result. Returns the entry. Where one of this user's
 * already has the chosen id (two calls on one upload), the result goes to that one.
 */
export async function createToolRun(input: {
	/** Chosen by a caller that must find the entry again; else a new one. */
	id?: ObjectId;
	userId: OwnerKey;
	tool: ToolRunKind;
	name: string;
	mime: string;
	bytes: Uint8Array;
	options: Partial<ToolRunOptions>;
	producedBy?: string;
	payload: Record<string, unknown>;
}): Promise<ToolRun> {
	const _id = input.id ?? new ObjectId();
	const options = normalizeOptions(input.options);
	const key = resultKey(options);
	const body = Buffer.from(JSON.stringify(input.payload), "utf-8");
	const now = new Date();
	// What this call wrote: another entry may hold the same tag, so a cleanup goes by blob id.
	const written: ObjectId[] = [];
	try {
		written.push(
			await putBlob(_id, `${toolRunOwnerKey(_id)}:file`, input.bytes, {
				kind: "file",
				mime: input.mime,
			})
		);
		written.push(
			await putBlob(_id, resultFilename(_id, key), body, { kind: "result", resultKey: key })
		);
		const run: ToolRun = {
			_id,
			userId: await writeOwnerKey(input.userId),
			tool: input.tool,
			name: safeSlice(input.name, 0, 255),
			mime: input.mime,
			size: input.bytes.byteLength,
			sha256: createHash("sha256").update(input.bytes).digest("hex"),
			results: [
				{
					key,
					options,
					...(input.producedBy ? { producedBy: input.producedBy } : {}),
					chars: typeof input.payload.text === "string" ? input.payload.text.length : 0,
					createdAt: now,
				},
			],
			createdAt: now,
			updatedAt: now,
		};
		await collections.toolRuns.insertOne(run);
		return run;
	} catch (err) {
		await collections.blobStore.deleteMany("files", written).catch(() => undefined);
		if ((err as { code?: number }).code !== 11000) throw err;
		const existing = await getToolRun(input.userId, _id.toString(), input.tool);
		if (!existing) throw err;
		return existing.results.some((r) => r.key === key)
			? existing
			: addToolRunResult(existing, input);
	}
}

async function resultBlobIds(id: ObjectId, key: string): Promise<ObjectId[]> {
	const blobs = await collections.blobStore.find("files", {
		filename: resultFilename(id, key),
		"metadata.conversation": toolRunOwnerKey(id),
	});
	return blobs.map((blob) => blob.id);
}

/** Add (or replace) the result for these options on an existing entry. */
export async function addToolRunResult(
	run: ToolRun,
	input: { options: Partial<ToolRunOptions>; producedBy?: string; payload: Record<string, unknown> }
): Promise<ToolRun> {
	const options = normalizeOptions(input.options);
	const key = resultKey(options);
	// Listed before the new one is written, so that two writers never remove each other's.
	const replaced = await resultBlobIds(run._id, key);
	await putBlob(
		run._id,
		resultFilename(run._id, key),
		Buffer.from(JSON.stringify(input.payload), "utf-8"),
		{ kind: "result", resultKey: key }
	);
	const row: ToolRunResultRow = {
		key,
		options,
		...(input.producedBy ? { producedBy: input.producedBy } : {}),
		chars: typeof input.payload.text === "string" ? input.payload.text.length : 0,
		createdAt: new Date(),
	};
	const updatedAt = new Date();
	// Made from the results as they are now, not as the caller read them: others may have added some.
	const found = await collections.toolRuns.findOneAndUpdate(
		{ _id: run._id },
		[
			{
				$set: {
					results: {
						$slice: [
							{
								$concatArrays: [
									{ $filter: { input: "$results", cond: { $ne: ["$$this.key", key] } } },
									[{ $literal: row }],
								],
							},
							-TOOL_RUN_MAX_RESULTS,
						],
					},
					updatedAt,
				},
			},
		],
		{ returnDocument: "before" }
	);
	const all = [...(found ?? run).results.filter((r) => r.key !== key), row];
	const past = Math.max(0, all.length - TOOL_RUN_MAX_RESULTS);
	const stale = [...replaced];
	for (const old of all.slice(0, past)) stale.push(...(await resultBlobIds(run._id, old.key)));
	await collections.blobStore.deleteMany("files", stale).catch(() => undefined);
	return { ...run, results: all.slice(past), updatedAt };
}

/**
 * Holds one result of an entry while it is being made, so that the same one is not made twice at
 * once. Null when another call holds it, else what frees it.
 */
export async function claimToolResult(
	run: ToolRun,
	key: string
): Promise<(() => Promise<void>) | null> {
	const token = randomUUID();
	const claim = `running.${key}`;
	const { matchedCount } = await collections.toolRuns.updateOne(
		{ _id: run._id, [`${claim}.at`]: { $not: { $gt: new Date(Date.now() - CLAIM_STALE_MS) } } },
		{ $set: { [claim]: { token, at: new Date() } } }
	);
	if (!matchedCount) return null;
	const mine = { _id: run._id, [`${claim}.token`]: token };
	const beat = setInterval(() => {
		void collections.toolRuns
			.updateOne(mine, { $set: { [`${claim}.at`]: new Date() } })
			.catch((err) => logger.warn({ err }, "tool_claim_refresh_failed"));
	}, CLAIM_BEAT_MS);
	return async () => {
		clearInterval(beat);
		await collections.toolRuns
			.updateOne(mine, { $unset: { [claim]: "" } })
			.catch((err) => logger.warn({ err }, "tool_claim_release_failed"));
	};
}

/** An entry of this user, or null (also for somebody else's, or a malformed id). */
export async function getToolRun(
	userId: OwnerKey,
	id: string,
	tool?: ToolRunKind
): Promise<ToolRun | null> {
	if (!/^[0-9a-f]{24}$/.test(id)) return null;
	return collections.toolRuns.findOne({
		_id: new ObjectId(id),
		userId: await ownerFilterValue(userId),
		...(tool ? { tool } : {}),
	});
}

/** The user's entries of one tool, newest first; `before` is the id of the last one already shown. */
export async function listToolRuns(
	userId: OwnerKey,
	tool: ToolRunKind,
	options: { before?: string; limit?: number } = {}
): Promise<{ runs: ToolRunView[]; hasMore: boolean }> {
	const limit = Math.min(Math.max(options.limit ?? TOOL_RUNS_PAGE_SIZE, 1), 100);
	const before =
		options.before && /^[0-9a-f]{24}$/.test(options.before) ? new ObjectId(options.before) : null;
	const rows = await collections.toolRuns
		.find({
			userId: await ownerFilterValue(userId),
			tool,
			...(before ? { _id: { $lt: before } } : {}),
		})
		.sort({ _id: -1 })
		.limit(limit + 1)
		.toArray();
	return { runs: rows.slice(0, limit).map(toView), hasMore: rows.length > limit };
}

/** The stored file of an entry. */
export async function readToolRunFile(run: ToolRun): Promise<Buffer | null> {
	const blob = await collections.blobStore.findOne("files", {
		filename: `${toolRunOwnerKey(run._id)}:file`,
		"metadata.conversation": toolRunOwnerKey(run._id),
	});
	return blob ? collections.blobStore.read("files", blob.id).catch(() => null) : null;
}

/** The stored result for these options (or the latest when `key` is absent), or null. */
export async function readToolRunResult(
	run: ToolRun,
	key?: string
): Promise<{ key: string; payload: Record<string, unknown> } | null> {
	const row = key ? run.results.find((r) => r.key === key) : run.results.at(-1);
	if (!row) return null;
	const blob = await collections.blobStore.findOne("files", {
		filename: resultFilename(run._id, row.key),
		"metadata.conversation": toolRunOwnerKey(run._id),
	});
	if (!blob) return null;
	try {
		const payload = JSON.parse(
			(await collections.blobStore.read("files", blob.id)).toString("utf-8")
		) as Record<string, unknown>;
		return typeof payload.text === "string" ? { key: row.key, payload } : null;
	} catch {
		// An unreadable result is a miss: the run is made again, not failed.
		return null;
	}
}

/** Delete entries and everything they own: row first (the user's intent is immediate), then bytes. */
export async function deleteToolRunsById(ids: ObjectId[]): Promise<number> {
	if (ids.length === 0) return 0;
	const { deletedCount } = await collections.toolRuns.deleteMany({ _id: { $in: ids } });
	await deleteConversationAttachments(ids.map(toolRunOwnerKey)).catch((err) =>
		logger.error({ err }, "failed to delete tool run files; the orphan sweep will")
	);
	return deletedCount;
}

/** Delete one entry of this user. False when there is no such entry of theirs. */
export async function deleteToolRun(userId: OwnerKey, id: string): Promise<boolean> {
	const run = await getToolRun(userId, id);
	if (!run) return false;
	await deleteToolRunsById([run._id]);
	return true;
}

/** Every entry of a user, with its files: account erasure. Returns how many entries went. */
export async function deleteToolRunsOfUser(userId: OwnerKey): Promise<number> {
	const ids = (
		await collections.toolRuns
			.find({ userId: await ownerFilterValue(userId) })
			.project<{ _id: ObjectId }>({ _id: 1 })
			.toArray()
	).map((row) => row._id);
	return deleteToolRunsById(ids);
}
