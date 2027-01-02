/**
 * Messages sent while a chat's reply runs (ADR 0172): they wait here and are sent when the reply
 * ends, as whoever wrote them, through the same `sendMessage` as any send, with ids chosen and
 * stored first so that a repeat after a crash cannot send twice. See docs/dev/public-api-send.md.
 *
 * `deliver` is the one way a waiting message is sent. It is called when a run ends (`afterRun.ts`), when a message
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
import { liveReplies, replyStatus, isUnfinished } from "#lib/server/api/v3/serialize/status.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { usageLimits } from "#lib/server/usageLimits.ts";
import { MAX_OPEN_UPLOADS, MAX_WEB_FILES } from "#lib/api/v3/uploads.ts";
import { MAX_MESSAGE_ATTACHMENTS_BYTES } from "#lib/constants/mime.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import type { Message } from "#lib/types/Message.ts";
import { MAX_WAITING_MESSAGES, type WaitingMessage } from "#lib/types/WaitingMessage.ts";
import { randomUUID } from "#lib/utils/randomUuid.ts";
import { isV4Uuid } from "#lib/utils/tree/isV4Uuid.ts";

export const waitingConfig = {
	leaseMs: 60_000,
	/** How long a withdrawal can be repeated. */
	keptMs: 10 * 60_000,
	sweepMs: 10_000,
	/** A batch whose send keeps failing for no reason of its own is held after this many. */
	maxAttempts: 10,
};

const CLAIM: JobFields = { until: "leaseUntil", owner: "holder", attempts: "attempts" };
/** A message that is still there for its user. */
const OPEN = { $in: ["waiting", "sending", "held"] as WaitingMessage["state"][] };

/**
 * What a caller of `deliver` knows of the sender. `locals` only from the request that has just
 * added the message: a run's own locals may hold a token that expired while it ran.
 */
export interface WaitingSender {
	locals?: App.Locals;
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
	// A marker of `withdrawWaitingMessage` has no content to compare.
	if (row.state === "withdrawn" && !row.fingerprint) throw withdrawn();
	if (row.fingerprint !== fingerprint) {
		throw new ApiProblem("send_mismatch", "Another message was already sent with this id.");
	}
	if (row.state === "withdrawn") throw withdrawn();
	return row;
}

const withdrawn = () => new ApiProblem("gone", "This message was withdrawn.");

const tooMany = () =>
	new ApiProblem(
		"limit_reached",
		`At most ${MAX_WAITING_MESSAGES} messages can wait in one chat. Remove one first.`
	);

/** Whose a row is, and who runs what it sends. */
const ownerOf = async (locals: App.Locals) => ({
	...(locals.user?._id ? { userId: await writeOwnerKey(locals.user._id) } : {}),
	sessionId: locals.sessionId,
	...(locals.authTime ? { authTime: locals.authTime } : {}),
});

/**
 * Stores a message to be sent when `waitsFor` ends, and sends it at once when that reply is
 * already over. The caller has checked that the chat is the sender's.
 */
export async function addWaitingMessage(
	sender: WaitingSender & { locals: App.Locals },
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
	const found = (await collections.conversations.findOne(
		{
			_id: conversationId,
			messages: { $elemMatch: { id: input.waitsFor, from: "assistant" } },
		},
		{ projection: { "messages.id": 1, "messages.from": 1, "messages.children": 1 } }
	)) as Pick<Conversation, "messages"> | null;
	if (!found) throw new ApiProblem("message_not_found", "There is no such reply.");
	// A newer reply of that branch may run already (the client named the one it had on screen):
	// this waits for that one, which can then make way for it.
	const tree = new Map(found.messages.map((message) => [message.id, message]));
	const waitsFor = latestAfter(tree, input.waitsFor)?.id ?? input.waitsFor;
	const count = () => collections.waitingMessages.countDocuments({ conversationId, state: OPEN });
	if ((await count()) >= MAX_WAITING_MESSAGES) throw tooMany();

	const owner = locals.user?._id ?? locals.sessionId;
	const { keepUploads } = await import("#lib/server/uploads/userUploads.ts");
	const uploads = await keepUploads(owner, input.uploads, keeper(where));
	const now = new Date();
	const row: WaitingMessage = {
		_id: new ObjectId(),
		...input,
		waitsFor,
		...where,
		uploads,
		...(await ownerOf(locals)),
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
		// Withdrawn meanwhile: what was just kept for it is let go.
		if (first?.state === "withdrawn") await release([row]);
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
	stopped: "",
	refusal: "",
	reservedUntil: "",
} as const;

/**
 * Takes a message back, giving what it held to exactly one caller. Refused once it is being sent.
 * Its uploads stay an hour, to be read or sent again. A caller that names its `take` gets the same
 * again for ten minutes, should the answer be lost. One that finds nothing leaves a marker, so
 * that an add still on its way is not sent. The caller has checked that the chat is the sender's.
 */
export async function withdrawWaitingMessage(
	locals: App.Locals,
	conversationId: ObjectId,
	id: string,
	take?: string
): Promise<WaitingMessage> {
	const where = { conversationId, id };
	// Looks twice at most: the add may land, or a reply's end change the row, while this looks.
	for (let again = true; ; again = false) {
		const now = new Date();
		const { text, files, ...unkept } = forgotten;
		const row = await collections.waitingMessages.findOneAndUpdate(
			{
				...where,
				// Reserved: a reply is ending for it, so it is as good as on its way.
				$or: [{ state: "held" }, { state: "waiting", reservedUntil: { $not: { $gt: now } } }],
			},
			{
				$set: {
					state: "withdrawn",
					doneAt: now,
					updatedAt: now,
					...(take ? { take, keptUntil: new Date(now.getTime() + waitingConfig.keptMs) } : {}),
				},
				$unset: take ? unkept : { ...unkept, text, files },
			},
			{ returnDocument: "before" }
		);
		if (row) {
			await release([row]);
			await ring(row);
			return row;
		}
		const other = await collections.waitingMessages.findOne(where);
		if (take && other?.take === take && other.keptUntil && other.keptUntil > now) {
			// Does nothing once released: repairs a first call that stopped before it got there.
			await release([other]);
			return other;
		}
		const free =
			other?.state === "held" ||
			(other?.state === "waiting" && !(other.reservedUntil && other.reservedUntil > now));
		if (again && free) continue;
		if (other?.state === "sending" || other?.state === "sent" || other?.state === "waiting") {
			throw new ApiProblem("conflict", "This message is already being sent.");
		}
		if (!other && again && isV4Uuid(id) && !(await markWithdrawn(locals, conversationId, id))) {
			continue;
		}
		throw new ApiProblem("not_found", "No such message is waiting.");
	}
}

/** The row that stops a later add of `id`; false when the message is there after all. */
async function markWithdrawn(locals: App.Locals, conversationId: ObjectId, id: string) {
	const now = new Date();
	try {
		await collections.waitingMessages.insertOne({
			_id: new ObjectId(),
			conversationId,
			id,
			...(await ownerOf(locals)),
			waitsFor: "",
			state: "withdrawn",
			fingerprint: "",
			uploads: [],
			files: [],
			abilities: [],
			doneAt: now,
			createdAt: now,
			updatedAt: now,
		});
		return true;
	} catch (err) {
		if ((err as { code?: number }).code !== 11000) throw err;
		return false;
	}
}

/**
 * The reply was stopped: what waits for it is not sent by itself. A batch already on its way is
 * marked, so that it is held, or the reply it gets is stopped (`send`). `replyId` absent:
 * everything waiting in the chat.
 */
export async function holdWaitingMessages(
	conversationId: ObjectId,
	replyId?: string
): Promise<void> {
	const waiting = {
		conversationId,
		state: "waiting" as const,
		...(replyId ? { waitsFor: replyId } : {}),
	};
	const sending = {
		conversationId,
		state: "sending" as const,
		...(replyId ? { $or: [{ waitsFor: replyId }, { parentId: replyId }] } : {}),
	};
	const first = await collections.waitingMessages.findOne({
		conversationId,
		state: { $in: ["waiting", "sending"] },
	});
	if (!first) return;
	const now = new Date();
	// Waiting first: one that starts to be sent between the two is then marked by the second.
	const held = await collections.waitingMessages.updateMany(waiting, {
		$set: { state: "held", updatedAt: now },
	});
	await collections.waitingMessages.updateMany(sending, { $set: { stopped: true } });
	if (held.modifiedCount) await ring(first);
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
	});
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
	let bytes = 0;
	let text = 0;
	for (const row of rows) {
		if (row.sessionId !== first.sessionId) break;
		files += row.uploads.length + row.files.length;
		bytes += row.uploads.reduce((sum, upload) => sum + upload.size, 0);
		text += (row.text?.length ?? 0) + (row.text && text ? 2 : 0);
		const over = files > maxFiles || bytes > MAX_MESSAGE_ATTACHMENTS_BYTES || text > maxText;
		if (batch.length && over) break;
		batch.push(row);
	}
	return batch;
}

/**
 * The next batch of a chat that is ready, and the reply it follows. `claimed`: the row this call
 * already holds, counted as waiting.
 */
async function plan(
	conversationId: ObjectId,
	claimed?: ObjectId
): Promise<{ batch: WaitingMessage[]; parentId: string } | null> {
	const rows = await collections.waitingMessages
		.find({
			conversationId,
			$or: [{ state: "waiting" }, ...(claimed ? [{ _id: claimed }] : [])],
		})
		.sort({ createdAt: 1, _id: 1 })
		.toArray();
	if (!rows.length) return null;
	const conv = (await collections.conversations.findOne(
		{ _id: conversationId },
		{
			projection: {
				"messages.id": 1,
				"messages.from": 1,
				"messages.ancestors": 1,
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
	let live: ReturnType<typeof liveReplies> | undefined;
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
			// An app's send is refused under a reply that is still live, however far up.
			if (isAppSessionId(row.sessionId)) {
				const running = await (live ??= liveReplies(conversationId));
				if ([...(reply.ancestors ?? []), reply.id].some((id) => running.has(id))) {
					if (ready.length) break;
					continue;
				}
			}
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
	return ready.length && parentId ? { batch: together(ready), parentId } : null;
}

const UNSENT = {
	messageId: "",
	replyId: "",
	parentId: "",
	leader: "",
	holder: "",
	leaseUntil: "",
	attempts: "",
	stopped: "",
	reservedUntil: "",
} as const;

/** Back to waiting, for the next pass to look at again; held where Stop came meanwhile. */
async function requeue(filter: Parameters<typeof collections.waitingMessages.updateMany>[0]) {
	await collections.waitingMessages.updateMany(filter, [
		{
			$set: {
				state: { $cond: [{ $eq: ["$stopped", true] }, "held", "waiting"] },
				updatedAt: new Date(),
			},
		},
		{ $unset: Object.keys(UNSENT) },
	]);
}

/**
 * What waits for a working reply and could be sent as soon as it is over, as one message; null
 * when nothing does, or its sender could not send now.
 */
async function sendableFor(
	conversationId: ObjectId,
	replyId: string,
	run: WaitingSender
): Promise<WaitingMessage[] | null> {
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
				"messages.ancestors": 1,
				"messages.children": 1,
			},
		}
	)) as Pick<Conversation, "messages"> | null;
	if (!conv) return null;
	const messages = new Map(conv.messages.map((message) => [message.id, message]));
	const own = rows.filter((row) => latestAfter(messages, row.waitsFor)?.id === replyId);
	if (!own.length) return null;
	const batch = together(own);
	const last = batch[batch.length - 1];

	// An app's send is refused under a reply that is still live, however far up.
	if (isAppSessionId(last.sessionId)) {
		const live = await liveReplies(conversationId);
		if ((messages.get(replyId)?.ancestors ?? []).some((id) => live.has(id))) return null;
	}
	const { locals } = run;
	if (!locals) return null;
	const present =
		locals.sessionId === last.sessionId && !locals.scheduledRun && !locals.forSchedule;
	if (!present && typeof (await senderIdentity(last)) === "string") return null;
	const { turnLimitReached } = await import("#lib/server/generation/startTurn.ts");
	const ip = run.ip ?? `waiting:${(last.userId ?? last.sessionId).toString()}`;
	if (await turnLimitReached(locals, ip, conv, 1)) return null;
	return batch;
}

/** Whether a working reply would end for a message now, without ending it (`reserveForReply`). */
export const wouldMakeWay = async (
	conversationId: ObjectId,
	replyId: string,
	run: WaitingSender
): Promise<boolean> => (await sendableFor(conversationId, replyId, run)) !== null;

/**
 * For a working reply: whether it is to end now for a message that waits for it. Yes only where
 * that message can go once the reply is over, and it is then reserved for that in the same step,
 * so that it is not taken back meanwhile. Stop still holds it. The reservation lapses by itself
 * where the run dies before the message goes.
 */
export async function reserveForReply(
	conversationId: ObjectId,
	replyId: string,
	run: WaitingSender
): Promise<boolean> {
	const batch = await sendableFor(conversationId, replyId, run);
	if (!batch) return false;
	const now = new Date();
	const reserved = {
		$set: { reservedUntil: new Date(now.getTime() + waitingConfig.leaseMs), updatedAt: now },
	};
	const { matchedCount } = await collections.waitingMessages.updateOne(
		{ _id: batch[0]._id, state: "waiting" },
		reserved
	);
	// Taken back or held meanwhile.
	if (!matchedCount) return false;
	await collections.waitingMessages.updateMany(
		{ _id: { $in: batch.slice(1).map((row) => row._id) }, state: "waiting" },
		reserved
	);
	return true;
}

/** Claims the next batch of a chat that is ready, with the ids it will be sent with. */
async function claimBatch(conversationId: ObjectId): Promise<WaitingMessage[] | null> {
	const found = await plan(conversationId);
	if (!found) return null;
	await waitingHooks.planned();
	const leader = found.batch[0]._id;
	const now = new Date();
	const sending = {
		state: "sending" as const,
		messageId: randomUUID(),
		replyId: randomUUID(),
		holder: randomUUID(),
		leaseUntil: new Date(now.getTime() + waitingConfig.leaseMs),
		updatedAt: now,
	};
	try {
		const { modifiedCount } = await collections.waitingMessages.updateOne(
			{ _id: leader, state: "waiting" },
			{ $set: { ...sending, parentId: found.parentId, leader: true, attempts: 1 } }
		);
		// Withdrawn or held meanwhile: the next pass looks again.
		if (!modifiedCount) return null;
	} catch (err) {
		// Another call is sending a batch of this chat.
		if ((err as { code?: number }).code === 11000) return null;
		throw err;
	}
	// Looked at again now that no other call can send here: one that has just finished may have
	// moved what these follow.
	const again = await plan(conversationId, leader);
	if (!again?.batch[0]._id.equals(leader)) {
		await requeue({ _id: leader, state: "sending", holder: sending.holder });
		return null;
	}
	const { parentId } = again;
	await collections.waitingMessages.updateOne({ _id: leader }, { $set: { parentId } });
	await collections.waitingMessages.updateMany(
		{ _id: { $in: again.batch.slice(1).map((row) => row._id) }, state: "waiting" },
		{ $set: { ...sending, parentId } }
	);
	return batchOf(conversationId, sending.replyId);
}

/**
 * Rows left `sending` with no row that leads them, which nothing else would look at again: sent
 * when their message is in the chat, waiting again otherwise.
 */
async function recoverLeaderless(conversationId: ObjectId): Promise<void> {
	const rows = await collections.waitingMessages
		.find({
			conversationId,
			state: "sending",
			leader: { $exists: false },
			...lease.expired(CLAIM, new Date()),
		})
		.toArray();
	for (const row of rows) {
		const led = await collections.waitingMessages.countDocuments(
			{ conversationId, replyId: row.replyId, state: "sending", leader: true },
			{ limit: 1 }
		);
		if (led) continue;
		const sent = row.messageId && (await isInChat(conversationId, row.messageId));
		if (!sent) await requeue({ _id: row._id, state: "sending" });
		else {
			const now = new Date();
			await collections.waitingMessages.updateOne(
				{ _id: row._id, state: "sending" },
				{ $set: { state: "sent", doneAt: now, updatedAt: now }, $unset: forgotten }
			);
			await release([row]);
		}
		await ring(row);
	}
}

const isInChat = async (conversationId: ObjectId, messageId: string) =>
	(await collections.conversations.countDocuments(
		{ _id: conversationId, "messages.id": messageId },
		{ limit: 1 }
	)) > 0;

/** Whether that reply ended early for a message (`Message.madeWay`). */
const madeWay = async (conversationId: ObjectId, replyId: string) =>
	(await collections.conversations.countDocuments(
		{ _id: conversationId, messages: { $elemMatch: { id: replyId, madeWay: true } } },
		{ limit: 1 }
	)) > 0;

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

/**
 * For specs: `planned` between choosing a batch and claiming it, `claimed` between choosing the
 * ids and sending, so that one can die there.
 */
export const waitingHooks = {
	planned: async (): Promise<void> => {},
	claimed: async (): Promise<void> => {},
};

/** The rows of a batch this call still holds, the leader last: none is left without one. */
function held(rows: WaitingMessage[]) {
	const leader = rows.find((row) => row.leader) ?? rows[0];
	const mine = { state: "sending" as const, holder: leader.holder };
	return {
		leader,
		followers: { _id: { $in: rows.filter((r) => r !== leader).map((r) => r._id) }, ...mine },
		lead: { _id: leader._id, ...mine },
	};
}

/** Holds a batch, unless the call it was taken over from did get its message into the chat. */
async function holdBatch(rows: WaitingMessage[], refusal?: WaitingMessage["refusal"]) {
	const { conversationId, messageId } = held(rows).leader;
	if (messageId && (await isInChat(conversationId, messageId))) return finishSent(rows);
	const { followers, lead } = held(rows);
	const update = {
		$set: { state: "held" as const, updatedAt: new Date(), ...(refusal ? { refusal } : {}) },
		$unset: UNSENT,
	};
	await collections.waitingMessages.updateMany(followers, update);
	await collections.waitingMessages.updateOne(lead, update);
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
	if (identity === "none") return holdBatch(rows, { code: "unauthenticated" });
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
		// Stopped since it was chosen.
		const stopped = await collections.waitingMessages.countDocuments(
			{ _id: leader._id, stopped: true },
			{ limit: 1 }
		);
		if (stopped) return await holdBatch(rows);
		const sentWhileWorking = await madeWay(conversationId, parentId as string);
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
				},
				{ sentWhileWorking }
			)
		);
	} catch (err) {
		if (passing(err)) {
			logger.warn({ err, conversationId: conversationId.toString() }, "waiting_send_failed");
			return;
		}
		const { code, message: detail } = err as ApiProblem;
		// The reply it follows, or the one it made, was deleted.
		if (code === "gone" || code === "message_not_found") return drop(rows);
		// A reply above it came back to life: it waits for that one too.
		if (code === "reply_running") {
			const { followers, lead } = held(rows);
			await requeue(followers);
			await requeue(lead);
			await ring(leader);
			return;
		}
		logger.info({ conversationId: conversationId.toString(), code }, "waiting_send_refused: held");
		return holdBatch(rows, { code, detail });
	} finally {
		stopBeat();
	}
	await finishSent(rows);
}

/** A batch whose message is in the chat: says so, and lets what waited behind it follow. */
async function finishSent(rows: WaitingMessage[]): Promise<void> {
	const { leader } = held(rows);
	const { conversationId, replyId, parentId } = leader;
	const now = new Date();
	const sent = {
		$set: { state: "sent" as const, doneAt: now, updatedAt: now },
		$unset: forgotten,
	};
	const { followers, lead } = held(rows);
	await collections.waitingMessages.updateMany(followers, sent);
	const before = await collections.waitingMessages.findOneAndUpdate(lead, sent, {
		returnDocument: "before",
	});
	// Taken over meanwhile: the call that has it says it was sent.
	if (!before) return;
	// Stop came while it was on its way: the reply it got is stopped too.
	if (before.stopped) await stopSent(conversationId, replyId as string);
	// The others wait for the reply this one got.
	await collections.waitingMessages.updateMany(
		{ conversationId, state: "waiting", waitsFor: parentId },
		{ $set: { waitsFor: replyId } }
	);
	await release(rows);
	await ring(leader);
}

async function stopSent(conversationId: ObjectId, replyId: string): Promise<void> {
	const conv = await collections.conversations.findOne({ _id: conversationId });
	const reply = conv?.messages.find((message) => message.id === replyId);
	if (!reply) return;
	const { stopReply } = await import("#lib/server/generation/stopReply.ts");
	await stopReply(conversationId, reply);
}

/**
 * Sends what is ready to be sent in a chat: nothing while the reply is running, parked or waiting,
 * and one batch at a time however many call it. Never throws.
 */
export async function deliver(conversationId: ObjectId, sender?: WaitingSender): Promise<void> {
	try {
		await recoverLeaderless(conversationId);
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
	// What was kept to repeat a withdrawal; the row stays until its `doneAt` is 30 days old.
	await collections.waitingMessages.updateMany(
		{ keptUntil: { $lte: new Date() } },
		{ $unset: { text: "", files: "", uploads: "", dictated: "", take: "", keptUntil: "" } }
	);
	const ids = await collections.waitingMessages.distinct("conversationId", {
		$or: [{ state: "waiting" }, { state: "sending", ...lease.expired(CLAIM, new Date()) }],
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
