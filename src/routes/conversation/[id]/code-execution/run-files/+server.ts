import type { RequestHandler } from "./$types";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { collections } from "#lib/server/database.ts";
import { error, json } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import {
	MessageCodeExecutionUpdateType,
	MessageUpdateType,
	type MessageCodeExecutionOutputsUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import {
	MAX_DELIVERABLES_PER_CONVERSATION,
	markStoredRefs,
	noteRunProducer,
} from "#lib/server/execution/deliverables.ts";
import { MAX_CODE_RUN_FILES_PER_CONVERSATION } from "#lib/server/execution/runFiles.ts";

/**
 * Record a browser-started run's output files on the assistant message its
 * code belongs to — a chat code block (auto-run or Run) or an artifact cell.
 *
 * The files themselves were already uploaded through `../output` (the same
 * store, caps and retention period an `execute_code` run uses); this only records
 * which message they belong to, in `codeRunFiles`. The conversation loader
 * serves that as a `CodeExecution/Outputs` update on the message, so the file
 * artifacts, the sidebar and a replayed block all find the files after a
 * reload and on another device. That is the whole point of it: a file is kept
 * and shown the same way whichever path produced it. (A record, not a push
 * onto the message: see CodeRunFiles.ts for why.)
 *
 * Nothing the client says about a file is trusted but its hash. Each ref is
 * rebuilt from this conversation's own store row, so a request can only name
 * bytes this conversation's owner already uploaded here. Same ownership check
 * as the upload (`authCondition`): nobody writes into somebody else's chat.
 */

const sha = z.string().regex(/^[0-9a-f]{64}$/);

const body = z
	.object({
		messageId: z.string().min(1).max(128),
		runKey: z.string().min(1).max(512),
		/**
		 * What the run produced, as the browser fingerprinted it. Recorded even
		 * when the upload failed (then as `uploaded: false`); the server marks
		 * which bytes it really holds.
		 */
		files: z
			.array(
				z.object({
					name: z.string().min(1).max(512),
					size: z.number().int().nonnegative(),
					sha256: sha,
				})
			)
			.min(1)
			.max(MAX_DELIVERABLES_PER_CONVERSATION)
			.optional(),
		/** The earlier shape: hashes only, each rebuilt from a stored row. */
		sha256: z.array(sha).min(1).max(MAX_DELIVERABLES_PER_CONVERSATION).optional(),
	})
	.refine((value) => value.files || value.sha256);

export const POST: RequestHandler = async ({ params, locals, request }) => {
	if (!locals.user && !locals.sessionId) error(401, "Unauthorized");
	if (!ObjectId.isValid(params.id)) error(404, "Conversation not found");
	const conversationId = new ObjectId(params.id);

	const parsed = body.safeParse(await request.json().catch(() => null));
	if (!parsed.success) error(400, "Invalid request");
	const { messageId, runKey } = parsed.data;

	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...ownerCondition(locals) },
		{ projection: { _id: 1, messages: { $elemMatch: { id: messageId } } } }
	);
	if (!conversation) error(404, "Conversation not found");
	// The message may not be saved yet: an auto-run fires as soon as its fence
	// closes, while the turn is still streaming, under the client-minted id the
	// page swaps out for the server's own once the turn's save round-trips and
	// the page re-syncs. A record made under that stale id would never be
	// served back (the loader only decorates messages that are actually on the
	// conversation), so it is refused rather than silently kept as an orphan;
	// the caller retries once its context carries the real id (see
	// runFiles.svelte.ts's release + CodeBlock/ArtifactPanel's claim key).
	const message = conversation.messages?.[0];
	if (!message) error(409, "message not saved yet");
	if (message.from !== "assistant") error(400, "Not an assistant message");

	let files: PersistedDeliverableRef[];
	if (parsed.data.files) {
		// Several names for identical bytes stay several files; the same name and
		// bytes listed twice is one.
		const seen = new Set<string>();
		const unique = parsed.data.files.filter((f) => {
			const key = `${f.name}\0${f.sha256}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		files = await markStoredRefs(conversationId, unique);
	} else {
		const hashes = [...new Set(parsed.data.sha256 ?? [])];
		const rows = await collections.codeExecutionOutputs
			.find({ conversationId, sha256: { $in: hashes } })
			.project<{ name: string; size: number; sha256: string }>({ name: 1, size: 1, sha256: 1 })
			.toArray();
		const bySha = new Map(rows.map((row) => [row.sha256, row]));
		// In the order the run listed them; a hash this conversation never stored is dropped.
		files = hashes.flatMap((sha256) => {
			const row = bySha.get(sha256);
			return row ? [{ name: row.name, size: row.size, sha256, uploaded: true }] : [];
		});
		if (files.length === 0) error(400, "None of those files are stored for this conversation");
	}

	// The run's files were made on this message's branch of the conversation.
	await noteRunProducer(
		conversationId,
		files.filter((f) => f.uploaded !== false),
		messageId
	).catch(() => undefined);

	const update: MessageCodeExecutionOutputsUpdate = {
		type: MessageUpdateType.CodeExecution,
		subtype: MessageCodeExecutionUpdateType.Outputs,
		runKey,
		files,
	};

	// Idempotent: the same run's same files recorded twice (a remount, a retry
	// after a dropped response) leave one record — the unique index answers the
	// race too. A re-run that produced different bytes is a new record, and so
	// a new version of the file artifact.
	const fingerprint = files.map((f) => f.sha256).join(",");

	// A runaway loop that keeps producing "new" run-file records would
	// otherwise grow this collection without limit. Re-recording an existing
	// record (the idempotent case above) never counts against the cap; only a
	// genuinely new record does.
	const existing = await collections.codeRunFiles.findOne({
		conversationId,
		messageId,
		runKey,
		fingerprint,
	});
	if (!existing) {
		const count = await collections.codeRunFiles.countDocuments({ conversationId });
		if (count >= MAX_CODE_RUN_FILES_PER_CONVERSATION) {
			error(429, "This conversation has reached its limit of recorded run outputs.");
		}
	}

	await collections.codeRunFiles
		.updateOne(
			{ conversationId, messageId, runKey, fingerprint },
			{
				// `files` is rewritten on every call: a retried upload turns an
				// `uploaded: false` record into a stored one under the same key.
				$set: { files },
				$setOnInsert: {
					conversationId,
					messageId,
					runKey,
					fingerprint,
					createdAt: new Date(),
				},
			},
			{ upsert: true }
		)
		.catch((err: { code?: number }) => {
			// Two concurrent upserts of the same record: the other one won.
			if (err?.code !== 11000) throw err;
		});

	return json({ update });
};
