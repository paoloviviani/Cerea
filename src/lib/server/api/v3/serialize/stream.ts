/**
 * A reply as a stream of published events (ADR 0169, section 7), numbered with the numbers of the
 * turn's log. One stored event can become several published ones; only the last of them carries
 * its number, so a connection cut anywhere resumes from a number whose events all arrived. The
 * events up to that number are read again to rebuild the reply, which is then given from the
 * start of its parts, followed by what is new.
 *
 * Previews of a tool call or an artifact being written are not in the log. When they are kept
 * beside it, they are sent here, unnumbered, between a log event and the next.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { streamEvents } from "#lib/api/v3/replyEvents.ts";
import { isTurnAlive, turnEventsAfter } from "#lib/server/generation/turnLog.ts";
import { tailTurn } from "#lib/server/generation/turnTail.ts";
import type { SseWriter } from "#lib/server/sse.ts";
import type { Message } from "#lib/types/Message.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { conversationFileRefs } from "./files.ts";
import { padded } from "./pad.ts";
import { ReplyBuilder, type PartFrame } from "./reply.ts";
import { replyStatus } from "./status.ts";
import { usableMessage } from "./tolerant.ts";
import { publishUpdate } from "./updates.ts";

export async function storedReply(
	conversationId: ObjectId,
	messageId: string
): Promise<Message | undefined> {
	const found = await collections.conversations.findOne(
		{ _id: conversationId },
		{ projection: { messages: { $elemMatch: { id: messageId } } } }
	);
	const message = found?.messages?.[0];
	return message && usableMessage(message);
}

async function startLength(generationId: string): Promise<number | undefined> {
	const run = await collections.generations.findOne(
		{ generationId },
		{ projection: { initialContentLength: 1 } }
	);
	return run?.initialContentLength;
}

type Name = keyof typeof streamEvents;

export async function streamReply(
	sse: SseWriter,
	conversationId: ObjectId,
	message: Message,
	after: number
): Promise<void> {
	const send = (name: Name, data: object, id?: number) => {
		const parsed = streamEvents[name].parse(data);
		sse.send(name, padded(parsed as object), id);
	};
	const sendParts = (frames: PartFrame[], id?: number) => {
		frames.forEach((frame, i) =>
			send(frame.event, frame.data, i === frames.length - 1 ? id : undefined)
		);
	};
	const expired = () => send("events_expired", {});

	// The log is kept for a day. A reply older than that, or one that waited longer and went on,
	// is read from what is stored up to there.
	const [head] = await turnEventsAfter(conversationId, message.id, 0, 1);
	const stored = message.materializedSeq ?? 0;
	const { alive } = await isTurnAlive(conversationId, message.id);
	const whole = head ? head.seq === 1 : alive && stored === 0;
	let reply = new ReplyBuilder();
	let from = 0;
	if (!whole) {
		// The client needs every update up to `stored` already, and the log must go on from it.
		const joins = head ? head.seq <= stored + 1 : alive;
		if (stored === 0 || after < stored || !joins) return expired();
		reply = ReplyBuilder.fromStored(usableMessage(message));
		from = stored;
	}

	const files = conversationFileRefs({ _id: conversationId });
	let last = from;
	/** The last event applied whose parts are not sent yet. */
	let gathered: number | undefined;
	const flush = () => {
		if (gathered === undefined) return;
		sendParts(reply.frames(), gathered);
		gathered = undefined;
	};
	/** The producers met after a reply was rebuilt from what is stored. */
	const met = new Set<string>();
	let started = false;
	const start = () => {
		if (started) return;
		started = true;
		sendParts(reply.restart());
	};

	await tailTurn(sse, conversationId, message.id, from, {
		async event({ seq, event, generationId }) {
			if (seq > after) start();
			if (!whole && !met.has(generationId)) {
				met.add(generationId);
				reply.startedAt(generationId, await startLength(generationId));
			}
			reply.apply(event, generationId);
			last = seq;
			if (!started) return;
			const update =
				event.type === MessageUpdateType.ArtifactDraft || event.type === MessageUpdateType.ToolDraft
					? null
					: await publishUpdate(event, reply.partCount, files);
			if (!update) {
				gathered = seq;
				return;
			}
			// What is not a part goes after the parts before it, and carries the number.
			gathered = undefined;
			sendParts(reply.frames());
			send(update.type as Name, update, seq);
		},
		batch: flush,
		caughtUp(seq) {
			if (seq >= after) start();
		},
		async end() {
			start();
			const now = await storedReply(conversationId, message.id);
			if (!now) return;
			const status = await replyStatus(conversationId, now);
			const cut = status === "stopped" || status === "failed";
			reply.finish(cut);
			sendParts(reply.frames());
			// What is stored is the reply: where it covers all that was read, end on its parts.
			if ((now.materializedSeq ?? 0) >= last) {
				const rest = ReplyBuilder.fromStored(now);
				rest.finish(cut);
				sendParts(reply.framesToward(rest));
			}
			send("end", { status: cut ? status : "done" });
		},
	});
}
