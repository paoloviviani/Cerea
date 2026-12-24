/**
 * Messages sent while a chat's reply runs (ADR 0172): they wait here and are sent when the reply
 * ends, as whoever wrote them, through the same `sendMessage` as any send, with ids chosen and
 * stored first so that a repeat after a crash cannot send twice. See docs/dev/public-api-send.md.
 *
 * `deliver` is the one way a waiting message is sent. It is called when a run ends, when a message
 * is added (its reply may just have ended), and by a sweeper that finds what nobody delivered. It
 * reads where the reply stands from the records, so a caller never has to say how a run ended.
 */
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { ringLive } from "#lib/server/bus/channels.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { claim, every, keepAlive, lease, type JobFields } from "#lib/server/jobs/index.ts";
import { withTurnSignIn } from "#lib/server/code/stepUp.ts";
import { APP_SESSION_PREFIX, isAppSessionId } from "#lib/server/appSignIn/sessionId.ts";
import { runSignIn } from "#lib/server/appSignIn/runSignIn.ts";
import { userIdOfOwner, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { releaseKeptUploads } from "#lib/server/uploads/userUploads.ts";
import { replyStatus, isUnfinished } from "#lib/server/api/v3/serialize/status.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { usageLimits } from "#lib/server/usageLimits.ts";
import { MAX_OPEN_UPLOADS, MAX_WEB_FILES } from "#lib/api/v3/uploads.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import { MAX_WAITING_MESSAGES, type WaitingMessage } from "#lib/types/WaitingMessage.ts";
import { randomUUID } from "#lib/utils/randomUuid.ts";

export const waitingConfig = {
	leaseMs: 60_000,
	sweepMs: 10_000,
	/** A batch whose send keeps failing for no reason of its own is held after this many. */
	maxAttempts: 10,
};

const CLAIM: JobFields = { until: "leaseUntil", owner: "holder", attempts: "attempts" };
/** A message that is still there for its user. */
const OPEN = { $in: ["waiting", "sending", "held"] as WaitingMessage["state"][] };

/** A request of the sender's that just ran or added: its identity is used as it is. */
export interface WaitingSender {
	locals: App.Locals;
	ip?: string;
}

const keeper = (row: Pick<WaitingMessage, "conversationId" | "id">) =>
	`${row.conversationId.toString()}:${row.id}`;

const release = (rows: WaitingMessage[]) =>
	Promise.all(
		rows.map((row) =>
			releaseKeptUploads(
				(row.uploads ?? []).map((upload) => upload.id),
				keeper(row)
			)
		)
	);

/** Tells the owner's open pages and apps that a chat's waiting messages changed. */
async function ring(row: Pick<WaitingMessage, "userId" | "sessionId">): Promise<void> {
	if (!row.userId) return ringLive({ sessionId: row.sessionId });
	ringLive({ userId: row.userId });
	const account = await userIdOfOwner(row.userId).catch(() => null);
	if (account && account.toString() !== row.userId.toString()) ringLive({ userId: account });
}

export function listWaitingMessages(conversationId: ObjectId): Promise<WaitingMessage[]> {
	return collections.waitingMessages
		.find({ conversationId, state: OPEN })
		.sort({ createdAt: 1, _id: 1 })
		.toArray();
}

/** The seam for steering: whether a message waits for this reply. */
export async function hasWaitingMessage(
	conversationId: ObjectId,
	replyId: string
): Promise<boolean> {
	return (
		(await collections.waitingMessages.countDocuments(
			{ conversationId, waitsFor: replyId, state: "waiting" },
			{ limit: 1 }
		)) > 0
	);
}

export type NewWaitingMessage = Pick<
	WaitingMessage,
	"id" | "waitsFor" | "text" | "files" | "dictated" | "timezone" | "location" | "abilities"
> & { uploads: string[] };

const fingerprintOf = ({ waitsFor, text, uploads, files, dictated }: NewWaitingMessage) =>
	createHash("sha256")
		.update(JSON.stringify({ waitsFor, text, uploads, files, dictated: dictated === true }))
		.digest("hex");

/** What a repeat of an add is answered: the row, unless it says something else now. */
function repeated(row: WaitingMessage, fingerprint: string): WaitingMessage {
	if (row.fingerprint !== fingerprint) {
		throw new ApiProblem("send_mismatch", "Another message was already sent with this id.");
	}
	if (row.state === "withdrawn") throw new ApiProblem("gone", "This message was withdrawn.");
	return row;
}

const tooMany = () =>
	new ApiProblem(
		"limit_reached",
		`At most ${MAX_WAITING_MESSAGES} messages can wait in one chat. Remove one first.`
	);

/**
 * Stores a message to be sent when `waitsFor` ends, and sends it at once when that reply is
 * already over. The caller has checked that the chat is the sender's.
 */
export async function addWaitingMessage(
	sender: WaitingSender,
	conversationId: ObjectId,
	input: NewWaitingMessage
): Promise<WaitingMessage> {
	const { locals } = sender;
	const fingerprint = fingerprintOf(input);
	const where = { conversationId, id: input.id };
	const existing = await collections.waitingMessages.findOne(where);
	if (existing) return repeated(existing, fingerprint);

	const limit = usageLimits?.messageLength;
	if (limit && (input.text?.length ?? 0) > limit) {
		throw new ApiProblem("invalid_request", "Message too long.", { fields: ["body.text"] });
	}
	const found = await collections.conversations.countDocuments(
		{
			_id: conversationId,
			messages: { $elemMatch: { id: input.waitsFor, from: "assistant" } },
		},
		{ limit: 1 }
	);
	if (!found) throw new ApiProblem("message_not_found", "There is no such reply.");
	const count = () => collections.waitingMessages.countDocuments({ conversationId, state: OPEN });
	if ((await count()) >= MAX_WAITING_MESSAGES) throw tooMany();

	const owner = locals.user?._id ?? locals.sessionId;
	const { keepUploads } = await import("#lib/server/uploads/userUploads.ts");
	const uploads = await keepUploads(owner, input.uploads, keeper(where));
	const now = new Date();
	const row: WaitingMessage = {
		_id: new ObjectId(),
		...input,
		...where,
		uploads,
		...(locals.user?._id ? { userId: await writeOwnerKey(locals.user._id) } : {}),
		sessionId: locals.sessionId,
		...(locals.authTime ? { authTime: locals.authTime } : {}),
		state: "waiting",
		fingerprint,
		createdAt: now,
		updatedAt: now,
	};
	try {
		await collections.waitingMessages.insertOne(row);
	} catch (err) {
		if ((err as { code?: number }).code !== 11000) throw err;
		const first = await collections.waitingMessages.findOne(where);
		if (first) return repeated(first, fingerprint);
		throw err;
	}
	// Counted with the new row in, so that adds at once cannot pass the limit together.
	if ((await count()) > MAX_WAITING_MESSAGES) {
		await collections.waitingMessages.deleteOne({ _id: row._id });
		await release([row]);
		throw tooMany();
	}
	await ring(row);
	void deliver(conversationId, sender);
	return row;
}

const forgotten = {
	text: "",
	files: "",
	location: "",
	leader: "",
	holder: "",
	leaseUntil: "",
} as const;

/**
 * Takes a message back, giving what it held to exactly one caller. Refused once it is being sent.
 * Its uploads stay an hour, to be read or sent again.
 */
export async function withdrawWaitingMessage(
	conversationId: ObjectId,
	id: string
): Promise<WaitingMessage> {
	const now = new Date();
	const row = await collections.waitingMessages.findOneAndUpdate(
		{ conversationId, id, state: { $in: ["waiting", "held"] } },
		{ $set: { state: "withdrawn", doneAt: now, updatedAt: now }, $unset: forgotten },
		{ returnDocument: "before" }
	);
	if (!row) {
		const other = await collections.waitingMessages.findOne({ conversationId, id });
		if (other?.state === "sending" || other?.state === "sent") {
			throw new ApiProblem("conflict", "This message is already being sent.");
		}
		throw new ApiProblem("not_found", "No such message is waiting.");
	}
	await release([row]);
	await ring(row);
	return row;
}

/**
 * The reply was stopped, or its send refused: what waits for it is not sent by itself. `replyId`
 * absent: everything waiting in the chat.
 */
export async function holdWaitingMessages(
	conversationId: ObjectId,
	replyId?: string
): Promise<void> {
	const filter = {
		conversationId,
		state: "waiting" as const,
		...(replyId ? { waitsFor: replyId } : {}),
	};
	const rows = await collections.waitingMessages.find(filter).toArray();
	if (!rows.length) return;
	await collections.waitingMessages.updateMany(filter, {
		$set: { state: "held", updatedAt: new Date() },
	});
	await ring(rows[0]);
}

async function drop(rows: WaitingMessage[]): Promise<void> {
	if (!rows.length) return;
	await collections.waitingMessages.deleteMany({ _id: { $in: rows.map((row) => row._id) } });
	await release(rows);
	await ring(rows[0]);
}

/** A deleted chat takes its waiting messages with it. */
export async function dropWaitingMessages(conversationId: ObjectId | ObjectId[]): Promise<void> {
	const ids = Array.isArray(conversationId) ? { $in: conversationId } : conversationId;
	await release(
		await collections.waitingMessages.find({ conversationId: ids, state: OPEN }).toArray()
	);
	await collections.waitingMessages.deleteMany({ conversationId: ids });
}

/** After messages were deleted: what waited for one of them goes too. */
export async function dropOrphanedWaitingMessages(conversationId: ObjectId): Promise<void> {
	const rows = await collections.waitingMessages
		.find({ conversationId, state: { $in: ["waiting", "held"] } })
		.toArray();
	if (!rows.length) return;
	const conv = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { "messages.id": 1 } }
	);
	const kept = new Set(conv?.messages.map((message) => message.id));
	await drop(rows.filter((row) => !kept.has(row.waitsFor)));
}

/**
 * The newest reply that follows `replyId`, or itself: a message that waited behind another goes
 * after the reply that one got, not beside it.
 */
function latestAfter(messages: Map<string, Message>, replyId: string): Message | undefined {
	let node = messages.get(replyId);
	let reply = node;
	while (node?.children?.length) {
		node = messages.get(node.children.at(-1) as string);
		if (node?.from === "assistant") reply = node;
	}
	return reply;
}

type Identity = { locals: App.Locals; signIn?: { sessionId: string; authTime?: Date } };

/**
 * Who the turn runs as: the sender, never the run it waited for. The ended request's own locals
 * serve only where they are the same session's and somebody was there; otherwise they are built
 * from the session and the background grant, as a resumed turn's are. `later`: no token can be had
 * now. `none`: the sender cannot act.
 */
export async function senderIdentity(
	row: WaitingMessage,
	sender?: WaitingSender
): Promise<Identity | "later" | "none"> {
	const account = row.userId ? await userIdOfOwner(row.userId) : null;
	if (row.userId && !account) return "none";
	const app = isAppSessionId(row.sessionId);
	const signIn = app && account ? await runSignIn(account, row.sessionId) : null;
	if (app && !signIn) return "none";

	const own = sender?.locals;
	if (
		own &&
		own.sessionId === row.sessionId &&
		!own.scheduledRun &&
		!own.forSchedule &&
		(own.webSession || own.appSignIn) &&
		(!account || own.user?._id.equals(account))
	) {
		return { locals: { ...own, mcp: undefined, timezone: undefined, location: undefined } };
	}

	const { rebuildIdentity } = await import("#lib/server/generation/parkedSweeper.ts");
	const { locals, unavailable } = await rebuildIdentity({
		userId: row.userId,
		sessionId: row.sessionId,
	} as Parameters<typeof rebuildIdentity>[0]);
	if (unavailable === "later") return "later";
	if (unavailable || (appConfig.USE_USER_TOKEN && account && !locals.token)) return "none";
	if (signIn) {
		locals.appSignIn = {
			id: row.sessionId.slice(APP_SESSION_PREFIX.length),
			appName: signIn.appName,
			deviceName: signIn.deviceName,
		};
		locals.authTime = signIn.authTime;
	} else {
		locals.webSession = true;
		if (row.authTime) locals.authTime = row.authTime;
	}
	return { locals, signIn: { sessionId: row.sessionId, authTime: locals.authTime } };
}

/** The consecutive messages of one session, as far as one message can hold them. */
function together(rows: WaitingMessage[]): WaitingMessage[] {
	const [first] = rows;
	const maxFiles = isAppSessionId(first.sessionId) ? MAX_OPEN_UPLOADS : MAX_WEB_FILES;
	const maxText = usageLimits?.messageLength || Infinity;
	const batch: WaitingMessage[] = [];
	let files = 0;
	let text = 0;
	for (const row of rows) {
		if (row.sessionId !== first.sessionId) break;
		files += row.uploads.length + row.files.length;
		text += (row.text?.length ?? 0) + (row.text && text ? 2 : 0);
		if (batch.length && (files > maxFiles || text > maxText)) break;
		batch.push(row);
	}
	return batch;
}

/** Claims the next batch of a chat that is ready, with the ids it will be sent with. */
async function claimBatch(conversationId: ObjectId): Promise<WaitingMessage[] | null> {
	const rows = await collections.waitingMessages
		.find({ conversationId, state: "waiting" })
		.sort({ createdAt: 1, _id: 1 })
		.toArray();
	if (!rows.length) return null;
	const conv = (await collections.conversations.findOne(
		{ _id: conversationId },
		{
			projection: {
				"messages.id": 1,
				"messages.from": 1,
				"messages.children": 1,
				"messages.interrupted": 1,
				"messages.updates": 1,
			},
		}
	)) as Pick<Conversation, "messages"> | null;
	if (!conv) {
		await dropWaitingMessages(conversationId);
		return null;
	}
	const messages = new Map(conv.messages.map((message) => [message.id, message]));
	const statuses = new Map<string, ReturnType<typeof replyStatus>>();
	const ready: WaitingMessage[] = [];
	const gone: WaitingMessage[] = [];
	const ended: WaitingMessage[] = [];
	let parentId: string | undefined;
	for (const row of rows) {
		const reply = latestAfter(messages, row.waitsFor);
		if (!reply) {
			gone.push(row);
			continue;
		}
		let status = statuses.get(reply.id);
		if (!status) statuses.set(reply.id, (status = replyStatus(conversationId, reply)));
		const is = await status;
		if (is === "stopped" || is === "failed") ended.push(row);
		else if (!isUnfinished(is) && (parentId ?? reply.id) === reply.id) {
			parentId = reply.id;
			ready.push(row);
		} else if (ready.length) break;
	}
	await drop(gone);
	if (ended.length) {
		await collections.waitingMessages.updateMany(
			{ _id: { $in: ended.map((row) => row._id) }, state: "waiting" },
			{ $set: { state: "held", updatedAt: new Date() } }
		);
		await ring(ended[0]);
	}
	if (!ready.length || !parentId) return null;

	const batch = together(ready);
	const now = new Date();
	const sending = {
		state: "sending" as const,
		messageId: randomUUID(),
		replyId: randomUUID(),
		parentId,
		holder: randomUUID(),
		leaseUntil: new Date(now.getTime() + waitingConfig.leaseMs),
		updatedAt: now,
	};
	try {
		const { modifiedCount } = await collections.waitingMessages.updateOne(
			{ _id: batch[0]._id, state: "waiting" },
			{ $set: { ...sending, leader: true, attempts: 1 } }
		);
		// Withdrawn or held meanwhile: the next pass looks again.
		if (!modifiedCount) return null;
	} catch (err) {
		// Another call is sending a batch of this chat.
		if ((err as { code?: number }).code === 11000) return null;
		throw err;
	}
	await collections.waitingMessages.updateMany(
		{ _id: { $in: batch.slice(1).map((row) => row._id) }, state: "waiting" },
		{ $set: sending }
	);
	return batchOf(conversationId, sending.replyId);
}

const batchOf = (conversationId: ObjectId, replyId: string) =>
	collections.waitingMessages
		.find({ conversationId, replyId, state: "sending" })
		.sort({ createdAt: 1, _id: 1 })
		.toArray();

/** A batch left `sending` by a call that died or could not finish: taken over, same ids. */
async function claimStale(conversationId: ObjectId): Promise<WaitingMessage[] | null | "busy"> {
	const leader = await collections.waitingMessages.findOne({
		conversationId,
		state: "sending",
		leader: true,
	});
	if (!leader?.replyId) return null;
	const now = new Date();
	const taken = await claim(collections.waitingMessages, CLAIM, {
		filter: { _id: leader._id, state: "sending", ...lease.expired(CLAIM, now) },
		owner: randomUUID(),
		ttlMs: waitingConfig.leaseMs,
		now,
	});
	if (!taken) return "busy";
	await collections.waitingMessages.updateMany(
		{ conversationId, replyId: leader.replyId, state: "sending" },
		{ $set: { holder: taken.holder } }
	);
	return batchOf(conversationId, leader.replyId);
}

/** For specs: called between choosing the ids and sending, so that one can die there. */
export const waitingHooks = {
	claimed: async (): Promise<void> => {},
};

async function holdBatch(rows: WaitingMessage[]): Promise<void> {
	await collections.waitingMessages.updateMany(
		{ _id: { $in: rows.map((row) => row._id) }, state: "sending" },
		{
			$set: { state: "held", updatedAt: new Date() },
			$unset: { messageId: "", replyId: "", parentId: "", leader: "", holder: "", leaseUntil: "" },
		}
	);
	await ring(rows[0]);
}

/** What the send refusals that say nothing about this message have in common: try again. */
const passing = (err: unknown) =>
	!(err instanceof ApiProblem) ||
	["unavailable", "gateway_unavailable", "internal"].includes(err.code);

async function send(rows: WaitingMessage[], sender?: WaitingSender): Promise<void> {
	const leader = rows.find((row) => row.leader) ?? rows[0];
	const last = rows[rows.length - 1];
	const { conversationId, messageId, replyId, parentId, holder } = leader;
	if ((leader.attempts ?? 0) > waitingConfig.maxAttempts) return holdBatch(rows);
	const identity = await senderIdentity(last, sender);
	if (identity === "none") return holdBatch(rows);
	// Stays `sending`: the sweeper takes it again once the lease runs out.
	if (identity === "later") return;

	const { sendMessage } = await import("#lib/server/api/v3/send.ts");
	const stopBeat = keepAlive(waitingConfig.leaseMs / 3, () =>
		lease.renew(
			collections.waitingMessages,
			CLAIM,
			{ _id: leader._id, state: "sending" },
			{
				owner: holder,
				ttlMs: waitingConfig.leaseMs,
			}
		)
	);
	try {
		const uploads = rows.flatMap((row) => row.uploads.map((upload) => upload.id));
		const files = rows.flatMap((row) => row.files);
		const text = rows.flatMap((row) => row.text ?? []).join("\n\n");
		await withTurnSignIn(identity.signIn, () =>
			sendMessage(
				identity.locals,
				sender?.ip ?? `waiting:${(leader.userId ?? leader.sessionId).toString()}`,
				conversationId.toString(),
				{
					mode: "send",
					messageId,
					replyId: replyId as string,
					parentId,
					...(text ? { text } : {}),
					...(uploads.length ? { uploads } : {}),
					...(files.length ? { files } : {}),
					...(rows.some((row) => row.dictated) ? { dictated: true } : {}),
					...(last.timezone ? { timezone: last.timezone } : {}),
					...(last.location ? { location: last.location } : {}),
					abilities: last.abilities as "python"[],
				}
			)
		);
	} catch (err) {
		if (passing(err)) {
			logger.warn({ err, conversationId: conversationId.toString() }, "waiting_send_failed");
			return;
		}
		const code = (err as ApiProblem).code;
		// The reply it follows, or the one it made, was deleted.
		if (code === "gone" || code === "message_not_found") return drop(rows);
		logger.info({ conversationId: conversationId.toString(), code }, "waiting_send_refused: held");
		return holdBatch(rows);
	} finally {
		stopBeat();
	}
	const now = new Date();
	await collections.waitingMessages.updateMany(
		{ _id: { $in: rows.map((row) => row._id) }, state: "sending" },
		{ $set: { state: "sent", doneAt: now, updatedAt: now }, $unset: forgotten }
	);
	// The others wait for the reply this one got.
	await collections.waitingMessages.updateMany(
		{ conversationId, state: "waiting", waitsFor: parentId },
		{ $set: { waitsFor: replyId } }
	);
	await release(rows);
	await ring(leader);
}

/**
 * Sends what is ready to be sent in a chat: nothing while the reply is running, parked or waiting,
 * and one batch at a time however many call it. Never throws.
 */
export async function deliver(conversationId: ObjectId, sender?: WaitingSender): Promise<void> {
	try {
		const stale = await claimStale(conversationId);
		if (stale === "busy") return;
		const rows = stale ?? (await claimBatch(conversationId));
		if (!rows?.length) return;
		await waitingHooks.claimed();
		await send(rows, sender);
	} catch (err) {
		logger.error({ err, conversationId: conversationId.toString() }, "waiting_deliver_failed");
	}
}

/** What nobody delivered: a restart, or a reply that ended where no run called. */
export async function sweepWaitingMessages(): Promise<void> {
	const ids = await collections.waitingMessages.distinct("conversationId", {
		$or: [
			{ state: "waiting" },
			{ state: "sending", leader: true, ...lease.expired(CLAIM, new Date()) },
		],
	});
	for (const id of ids) await deliver(id);
}

export class WaitingMessageSweeper {
	private static instance: WaitingMessageSweeper;

	private constructor() {
		every(waitingConfig.sweepMs, sweepWaitingMessages, "[waiting] sweep failed");
	}

	public static getInstance(): WaitingMessageSweeper {
		if (!WaitingMessageSweeper.instance)
			WaitingMessageSweeper.instance = new WaitingMessageSweeper();
		return WaitingMessageSweeper.instance;
	}
}

/** For the event stream: the owner's chats with something waiting. */
export async function waitingStatesOf(
	condition: Record<string, unknown>
): Promise<Array<Pick<WaitingMessage, "conversationId" | "id" | "state">>> {
	return collections.waitingMessages
		.find(
			{ ...condition, state: OPEN },
			{ projection: { conversationId: 1, id: 1, state: 1 }, sort: { createdAt: 1, _id: 1 } }
		)
		.toArray();
}
