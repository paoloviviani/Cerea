/**
 * `POST /api/v3/conversations/{id}/messages` (ADR 0169, section 7): the web's checks and storing
 * (`generation/startTurn.ts`), a claim that makes a repeat safe, and a run that goes on after the
 * answer (`generation/runTurn.ts`). Everything a client needs to follow or stop the reply is stored
 * before it is answered; see docs/dev/public-api-send.md.
 */
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import type { SendBody } from "#lib/api/v3/send.ts";
import { collections } from "#lib/server/database.ts";
import { deleteMessageSubtree } from "#lib/server/conversation/messageStore.ts";
import {
	findVersionContent,
	messageAttachmentVersions,
} from "#lib/server/files/conversationFiles.ts";
import { uploadMessageFiles } from "#lib/server/files/messageAttachments.ts";
import { resolveHashFiles } from "#lib/server/files/resolveHashFiles.ts";
import { userDocumentReader } from "#lib/server/files/userReader.ts";
import {
	AttachmentTooLargeError,
	UnsupportedAttachmentError,
} from "#lib/server/files/uploadFile.ts";
import {
	openTurnConversation,
	prepareTurn,
	refuseTooLong,
	resolveTurnModel,
	storeTurn,
	type PreparedTurn,
	type Refuse,
	type TurnRefusal,
} from "#lib/server/generation/startTurn.ts";
import { createTurnRun, type TurnRun } from "#lib/server/generation/runTurn.ts";
import { logger } from "#lib/server/logger.ts";
import { ALREADY_BEING_SENT, takeUploads } from "#lib/server/uploads/userUploads.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import type { MessageSendClaim, SendAnswer } from "#lib/types/MessageSendClaim.ts";
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { buildSubtree } from "#lib/utils/tree/buildSubtree.ts";
import { isV4Uuid } from "#lib/utils/tree/isV4Uuid.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { noConversation, ownedConversationId } from "./owned.ts";
import { ApiProblem } from "./problem.ts";
import { liveReplies } from "./serialize/status.ts";

/** The abilities this server knows. */
const ABILITIES = ["python"];

/** A claim whose holder has not spoken for this long was left by a process that died. */
export const SEND_LEASE_MS = 30_000;
const SEND_BEAT_MS = 5_000;
/** How long a repeat waits for the first call before it is told to come back. */
export const sendWait = { ms: 5_000, pollMs: 100 };

export type SendStep =
	"claimed" | "uploaded" | "stored" | "confirmed" | "generation" | "running" | "logged" | "started";

/** For specs: called after each thing a send stores, so that one can end there. */
export const sendHooks = {
	reached: async (_step: SendStep): Promise<void> => {},
};

const busy = () =>
	new ApiProblem("unavailable", "This message is still being sent. Try again.", {
		headers: { "retry-after": "5" },
	});

const invalid = (field: string, detail: string) =>
	new ApiProblem("invalid_request", detail, { fields: [`body.${field}`] });

const REFUSALS: Record<TurnRefusal, ErrorCode> = {
	parent_missing: "invalid_request",
	parent_gone: "not_found",
	id_invalid: "invalid_request",
	id_in_use: "id_in_use",
	rate_limited: "rate_limited",
	too_many_messages: "limit_reached",
	model_gone: "gone",
	no_parked_message: "not_found",
	server_resumed: "conflict",
	message_not_found: "not_found",
	message_too_long: "invalid_request",
	conversation_gone: "not_found",
	failed: "internal",
};

const refuse: Refuse = (reason, _status, message) => {
	throw new ApiProblem(
		REFUSALS[reason],
		reason === "parent_gone" ? "There is no such message." : message,
		reason === "message_too_long" ? { fields: ["body.text"] } : {}
	);
};

/** The request as it is claimed and run: the same content always reads the same. */
function normalise(body: SendBody) {
	const { mode, replyId, messageId, targetId } = body;
	const parentId = body.parentId ?? undefined;
	const text = body.text?.replace(/\r\n/g, "\n") || undefined;
	const uploads = body.uploads ?? [];
	const files = (body.files ?? []).map(({ fileId, versionId }) => ({ fileId, versionId }));

	if (!isV4Uuid(replyId)) throw invalid("replyId", "replyId must be a version 4 UUID.");
	if (mode === "retry") {
		for (const [field, given] of Object.entries({ messageId, parentId, text })) {
			if (given !== undefined) throw invalid(field, `A retry takes no ${field}.`);
		}
		if (uploads.length || files.length) throw invalid("uploads", "A retry takes no files.");
	} else {
		if (!messageId || !isV4Uuid(messageId)) {
			throw invalid("messageId", "messageId must be a version 4 UUID.");
		}
		if (messageId === replyId) throw invalid("messageId", "The two ids must differ.");
	}
	if (mode === "send") {
		if (targetId !== undefined) throw invalid("targetId", "A send takes no targetId.");
		if (!text && !uploads.length && !files.length) {
			throw invalid("text", "A message needs text or a file.");
		}
	} else {
		if (!targetId) throw invalid("targetId", "targetId is missing.");
		if (parentId !== undefined) throw invalid("parentId", `An ${mode} takes no parentId.`);
		if (mode === "edit" && !text) throw invalid("text", "An edit needs the new text.");
	}
	return {
		mode,
		replyId,
		messageId,
		parentId,
		targetId,
		text,
		uploads,
		files,
		dictated: body.dictated === true,
		timezone: body.timezone,
		location: body.location,
		abilities: [...new Set(body.abilities ?? [])].sort(),
	};
}

type Send = ReturnType<typeof normalise>;

const fingerprintOf = (send: Send) =>
	createHash("sha256").update(JSON.stringify(send)).digest("hex");

type Claimed = { answer: SendAnswer } | { claim: MessageSendClaim };

/** Takes the reply id, or finds what became of the call that has it. */
async function claimSend(
	conversationId: ObjectId,
	replyId: string,
	fingerprint: string
): Promise<Claimed> {
	const deadline = Date.now() + sendWait.ms;
	for (;;) {
		const holder = randomUUID();
		const claim: MessageSendClaim = {
			_id: new ObjectId(),
			conversationId,
			replyId,
			fingerprint,
			state: "starting",
			holder,
			leaseAt: new Date(),
			generationIds: [],
			createdAt: new Date(),
		};
		try {
			await collections.messageSendClaims.insertOne(claim);
			return { claim };
		} catch (err) {
			if ((err as { code?: number }).code !== 11000) throw err;
		}
		const held = await collections.messageSendClaims.findOne({ conversationId, replyId });
		// Freed by a send that failed: take it.
		if (!held) continue;
		if (held.fingerprint !== fingerprint) {
			throw new ApiProblem("send_mismatch", "Another message was already sent with this id.");
		}
		if (held.state === "started" && held.answer) return { answer: held.answer };
		if (held.leaseAt.getTime() < Date.now() - SEND_LEASE_MS) {
			const taken = await collections.messageSendClaims.findOneAndUpdate(
				{ _id: held._id, holder: held.holder, state: "starting" },
				{ $set: { holder, leaseAt: new Date() } },
				{ returnDocument: "after" }
			);
			if (taken) return { claim: taken };
			continue;
		}
		if (Date.now() > deadline) throw busy();
		await new Promise((resolve) => setTimeout(resolve, sendWait.pollMs));
	}
}

/** Whether this call still has the claim; it renews the lease where it does. */
async function stillHeld({ _id, holder }: MessageSendClaim): Promise<boolean> {
	const { matchedCount } = await collections.messageSendClaims.updateOne(
		{ _id, holder },
		{ $set: { leaseAt: new Date() } }
	);
	return matchedCount > 0;
}

/** A new run id for the reply, recorded on the claim before anything carries it. */
async function newRunId(claim: MessageSendClaim): Promise<string> {
	const generationId = randomUUID();
	await collections.messageSendClaims.updateOne(
		{ _id: claim._id, holder: claim.holder },
		{ $push: { generationIds: generationId } }
	);
	claim.generationIds.push(generationId);
	return generationId;
}

/** The records of a reply no run was ever started for. */
async function deleteRunRecords(conversationId: ObjectId, messageId: string): Promise<void> {
	const key = { conversationId, messageId };
	await Promise.all([
		collections.generations.deleteMany(key),
		collections.generationEvents.deleteMany(key),
		collections.turnStates.deleteMany(key),
	]);
}

/** Where a `send`, `edit` or `retry` hangs in the chat, checked. */
async function place(conv: Conversation, send: Send) {
	const byId = (id: string) => conv.messages.find((message) => message.id === id);
	const missing = () => new ApiProblem("not_found", "There is no such message.");
	if (send.mode === "send") {
		let parentId = send.parentId;
		// An empty chat holds at most its system message.
		if (parentId === undefined) {
			if (conv.messages.some((message) => message.from !== "system")) {
				throw invalid("parentId", "Say which message this one replies to.");
			}
			parentId = conv.messages.at(-1)?.id;
		}
		const parent = parentId === undefined ? undefined : byId(parentId);
		if (parentId !== undefined && !parent) throw missing();
		if (parent) {
			const live = await liveReplies(conv._id);
			if ([...(parent.ancestors ?? []), parent.id].some((id) => live.has(id))) {
				throw new ApiProblem(
					"reply_running",
					"A reply is still running here. Wait for it, or stop it."
				);
			}
		}
		return { parentId };
	}
	const target = byId(send.targetId ?? "");
	if (!target) throw missing();
	const wanted = send.mode === "edit" ? "user" : "assistant";
	if (target.from !== wanted || !target.ancestors?.length) {
		throw invalid("targetId", send.mode === "edit" ? "Not a message of yours." : "Not a reply.");
	}
	return { parentId: target.id };
}

/** Files of this chat, attached again: the same privacy rules as the web's resend. */
async function filesAgain(
	locals: App.Locals,
	conv: Conversation,
	refs: Send["files"]
): Promise<NonNullable<Message["files"]>> {
	if (refs.length === 0) return [];
	const conversationId = conv._id.toString();
	const attached = conv.messages.flatMap((message) =>
		messageAttachmentVersions(conversationId, message)
	);
	const reader = await userDocumentReader(locals);
	const files: NonNullable<Message["files"]> = [];
	for (const { fileId, versionId } of refs) {
		const found = await findVersionContent(conv, fileId, versionId);
		if (!found) throw new ApiProblem("not_found", "This chat has no such file.");
		const { version } = found;
		const stored = attached.find((entry) => entry.versionId === versionId)?.file;
		if (stored) {
			// As the web's resend: the record of the same bytes, never read again when withheld.
			const file =
				stored.type === "hash"
					? (await resolveHashFiles([stored], conv, locals.token, reader))[0]
					: stored;
			files.push({
				...file,
				name: stored.name,
				...(version.withheld ? { withheld: version.withheld } : {}),
			});
			continue;
		}
		// A file the assistant made: its bytes, stored as an upload is.
		const opened = await found.open();
		if (opened.status === "withheld") throw new ApiProblem("file_withheld", opened.message);
		if (opened.status !== "ok") {
			throw new ApiProblem("gone", `${version.name} is no longer kept.`);
		}
		const chunks: Buffer[] = [];
		for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
		const source = new File([new Uint8Array(Buffer.concat(chunks))], version.name, {
			type: version.mime,
		});
		try {
			files.push(...(await uploadMessageFiles([source], conv, locals.token, reader)));
		} catch (err) {
			if (err instanceof AttachmentTooLargeError) {
				throw new ApiProblem("file_too_large", err.message);
			}
			if (err instanceof UnsupportedAttachmentError) {
				throw new ApiProblem("unsupported_file_type", err.message);
			}
			throw err;
		}
	}
	return files;
}

type Taken = Awaited<ReturnType<typeof takeUploads>>;

/** The uploads of the message, claimed for it. */
async function take(
	locals: App.Locals,
	conv: Conversation,
	uploads: string[],
	messageId: string
): Promise<Taken> {
	const owner = locals.user?._id ?? locals.sessionId;
	try {
		return await takeUploads(owner, uploads, conv, { messageId, locals });
	} catch (err) {
		// A call that died while reading them holds them for a moment longer.
		if (err instanceof ApiProblem && err.message === ALREADY_BEING_SENT) throw busy();
		throw err;
	}
}

/** What this call has stored or holds, for undoing it. */
interface Progress {
	taken?: Taken;
	run?: TurnRun;
}

/**
 * A repeat whose first call died after the messages were stored: nothing ran, so the reply is
 * brought back to empty and given a new run.
 */
async function resumeStored(
	locals: App.Locals,
	conv: Conversation,
	send: Send,
	claim: MessageSendClaim,
	reply: Message,
	progress: Progress
): Promise<{ turn: PreparedTurn; stop: boolean }> {
	const userMessageId = reply.ancestors?.at(-1) ?? "";
	const generationId = await newRunId(claim);
	const stopped = await collections.generations.countDocuments({
		conversationId: conv._id,
		messageId: reply.id,
		stop: { $exists: true },
	});
	await deleteRunRecords(conv._id, reply.id);
	await collections.conversations.updateOne(
		{ _id: conv._id, "messages.id": reply.id },
		{
			$set: {
				"messages.$.generationId": generationId,
				"messages.$.content": "",
				"messages.$.updates": [],
			},
			$unset: {
				"messages.$.interrupted": "",
				"messages.$.materializedSeq": "",
				"messages.$.reasoning": "",
			},
		}
	);
	if (send.uploads.length) {
		// The message has its files; this only marks the uploads as used.
		try {
			progress.taken = await take(locals, conv, send.uploads, userMessageId);
			await progress.taken.confirm();
		} catch (err) {
			logger.warn({ err, messageId: userMessageId }, "send_repeat_upload_confirm_failed");
		}
	}
	const fresh = await openTurnConversation(locals, conv._id);
	const message = fresh.messages.find((m) => m.id === reply.id);
	if (!message) throw noConversation();
	const model = await resolveTurnModel(locals, fresh, send, refuse);
	return {
		turn: {
			conv: fresh,
			model,
			message,
			messagesForPrompt: buildSubtree(fresh, message.id).slice(0, -1),
			generationId,
		},
		stop: stopped > 0,
	};
}

async function prepare(
	locals: App.Locals,
	ip: string,
	conv: Conversation,
	send: Send,
	claim: MessageSendClaim,
	progress: Progress
): Promise<PreparedTurn> {
	// First: a repeat whose claim has expired must hear that its ids are used, whatever else
	// about it no longer holds.
	const ids = [send.messageId, send.replyId];
	if (conv.messages.some((message) => ids.includes(message.id))) {
		throw new ApiProblem("id_in_use", "Message id in use.");
	}
	const { parentId } = await place(conv, send);
	refuseTooLong(send.text, refuse);
	const storedCount = conv.messages.length;
	const turn = await prepareTurn({
		locals,
		ip,
		conv,
		input: {
			parentId,
			isRetry: send.mode !== "send",
			prompt: send.text,
			dictated: send.dictated,
			userMessageId: send.messageId,
			assistantMessageId: send.replyId,
			generationId: await newRunId(claim),
			timezone: send.timezone,
			location: send.location,
			clientAbilities: send.abilities.filter((ability) => ABILITIES.includes(ability)),
		},
		attachments: async () => {
			const again = await filesAgain(locals, conv, send.files);
			if (!send.uploads.length || !send.messageId) return again;
			progress.taken = await take(locals, conv, send.uploads, send.messageId);
			await sendHooks.reached("uploaded");
			return [...progress.taken.files, ...again];
		},
		refuse,
	});
	await storeTurn(turn, storedCount, refuse);
	await sendHooks.reached("stored");
	await progress.taken?.confirm();
	await sendHooks.reached("confirmed");
	return turn;
}

/** Leaves nothing that would block a repeat. The claim goes last: while it stays, a repeat takes over. */
async function undo(
	conversationId: ObjectId,
	send: Send,
	claim: MessageSendClaim,
	progress: Progress
) {
	progress.run?.discard();
	// Taken over while this call stalled: what is stored is the other call's now.
	if (!(await stillHeld(claim))) return;
	const conv = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { messages: 1 } }
	);
	const reply = conv?.messages.find((message) => message.id === claim.replyId);
	if (reply?.generationId && claim.generationIds.includes(reply.generationId)) {
		await deleteRunRecords(conversationId, reply.id);
		// A send or an edit also made the user message the reply answers.
		const made = send.mode === "retry" ? reply.id : (send.messageId ?? reply.id);
		await deleteMessageSubtree(conversationId, made);
	}
	await progress.taken?.release();
	await collections.messageSendClaims.deleteOne({ _id: claim._id, holder: claim.holder });
}

async function start(
	locals: App.Locals,
	ip: string,
	conversationId: ObjectId,
	send: Send,
	claim: MessageSendClaim
): Promise<SendAnswer> {
	const promptedAt = new Date();
	const progress: Progress = {};
	const beat = setInterval(() => {
		void stillHeld(claim).catch((err) => logger.warn({ err }, "send_claim_refresh_failed"));
	}, SEND_BEAT_MS);
	beat.unref?.();
	try {
		await sendHooks.reached("claimed");
		const conv = await openTurnConversation(locals, conversationId);
		const reply = conv.messages.find((message) => message.id === claim.replyId);
		// Stored by an earlier holder of this claim, or by someone else (then refused as in use).
		const repeat =
			reply?.generationId && claim.generationIds.includes(reply.generationId)
				? await resumeStored(locals, conv, send, claim, reply, progress)
				: undefined;
		const turn = repeat?.turn ?? (await prepare(locals, ip, conv, send, claim, progress));

		const run = createTurnRun(turn, {
			locals,
			ip,
			promptedAt,
			// Nobody is on this request's stream: a follower reads the log.
			sink: { event: () => {} },
			requireLog: true,
			stored: (step) => sendHooks.reached(step),
		});
		progress.run = run;
		await run.begin();
		if (repeat?.stop) {
			await collections.generations.updateOne(
				{ generationId: turn.generationId },
				{ $set: { stop: { at: new Date() } } }
			);
		}
		const answer: SendAnswer = {
			messageId: turn.message.ancestors?.at(-1) ?? "",
			replyId: claim.replyId,
			eventNumber: 0,
		};
		const { matchedCount } = await collections.messageSendClaims.updateOne(
			{ _id: claim._id, holder: claim.holder, state: "starting" },
			{ $set: { state: "started", answer } }
		);
		if (!matchedCount) throw busy();
		await sendHooks.reached("started");
		void run.run().catch((err) => {
			logger.error(
				{ err, conversationId: conversationId.toString(), messageId: claim.replyId },
				"send_run_failed"
			);
		});
		return answer;
	} catch (err) {
		await undo(conversationId, send, claim, progress).catch((undoErr) =>
			logger.error({ err: undoErr }, "send_undo_failed: a repeat takes over")
		);
		throw err;
	} finally {
		clearInterval(beat);
	}
}

export async function sendMessage(
	locals: App.Locals,
	ip: string,
	id: string,
	body: SendBody
): Promise<SendAnswer> {
	const send = normalise(body);
	const conversationId = await ownedConversationId(locals, id);
	const claimed = await claimSend(conversationId, send.replyId, fingerprintOf(send));
	if ("answer" in claimed) return claimed.answer;
	return start(locals, ip, conversationId, send, claimed.claim);
}

/** A reply of the caller's chat: anything else is a 404. */
export async function ownedReply(locals: App.Locals, id: string, messageId: string) {
	const conversationId = await ownedConversationId(locals, id);
	const found = await collections.conversations.findOne(
		{ _id: conversationId, "messages.id": messageId },
		{ projection: { "messages.$": 1 } }
	);
	const message = found?.messages[0];
	if (!message || message.from !== "assistant") {
		throw new ApiProblem("not_found", "There is no such reply.");
	}
	return { conversationId, message };
}
