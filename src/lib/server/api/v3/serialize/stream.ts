/**
 * A reply as a stream of published events (ADR 0169, section 7), numbered with the numbers of the
 * turn's log. One stored event can become several published ones; only the last of them carries
 * its number, so a connection cut anywhere resumes from a number whose events all arrived. The
 * events up to that number are read again to rebuild the reply, which is then given from the
 * start of its parts, followed by what is new.
 *
 * Previews of a tool call or an artifact being written are not in the log. They are kept beside it
 * (`generation/drafts.ts`) and sent here, unnumbered, between a log event and the next.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { streamEvents } from "#lib/api/v3/replyEvents.ts";
import { getBus } from "#lib/server/bus/index.ts";
import { draftChannel } from "#lib/server/bus/channels.ts";
import { followDrafts, readDrafts, type StoredDraft } from "#lib/server/generation/drafts.ts";
import { isTurnAlive, turnEventsAfter } from "#lib/server/generation/turnLog.ts";
import { tailTurn } from "#lib/server/generation/turnTail.ts";
import type { SseWriter } from "#lib/server/sse.ts";
import type { Message } from "#lib/types/Message.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { conversationFileRefs } from "./files.ts";
import { padded } from "#lib/server/ssePad.ts";
import { ReplyBuilder, type PartFrame } from "./reply.ts";
import { replyStatus } from "./status.ts";
import { usableMessage } from "./tolerant.ts";
import { callArguments, noteCall, publishUpdate } from "./updates.ts";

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

function draftEvent({ type, at: _at, ...rest }: StoredDraft) {
	return { type, id: rest.toolCallId, [type]: rest };
}

/**
 * Sends a reply's drafts as they change, from `open()` on. A draft read before a finished item was
 * sent is read again, so that one never follows the item that replaced it. A reader that is behind
 * is sent none until it catches up, and then the newest: each holds all of its item.
 */
function draftFeed(
	sse: SseWriter,
	conversationId: ObjectId,
	messageId: string,
	send: (draft: StoredDraft) => void
) {
	/** What each item's draft said when it was last sent. */
	const sent = new Map<string, string>();
	let opened = false;
	let stopped = false;
	let reading = false;
	let again = false;
	let finished = 0;
	/** When the last tool call was logged: a draft made before it is of an earlier round. */
	let calledAt = 0;
	let unfollow: (() => void) | undefined;
	let draining = false;
	const later = () => {
		if (draining) return;
		draining = true;
		sse.onDrain(() => {
			draining = false;
			void pump().catch(() => undefined);
		});
	};
	const pump = async () => {
		again = true;
		if (reading) return;
		reading = true;
		try {
			while (again && !stopped && !sse.closed) {
				if (sse.behind) return later();
				again = false;
				const before = finished;
				const drafts = await readDrafts({ conversationId, messageId });
				if (stopped || sse.closed) return;
				if (before !== finished) {
					again = true;
					continue;
				}
				for (const draft of drafts) {
					// One left behind by a failed delete.
					if (draft.at < calledAt) continue;
					const key = `${draft.type}:${draft.toolCallId}`;
					// The same words again are not a change, whenever they were made.
					const value = JSON.stringify({ ...draft, at: 0 });
					if (sent.get(key) === value) continue;
					if (sse.behind) return later();
					sent.set(key, value);
					send(draft);
				}
			}
		} finally {
			reading = false;
		}
	};
	const off = getBus().subscribe(draftChannel(conversationId, messageId), () => {
		if (opened) void pump().catch(() => undefined);
	});
	const stop = () => {
		stopped = true;
		off();
		unfollow?.();
	};
	sse.onClose(stop);
	return {
		open() {
			if (opened || stopped) return;
			opened = true;
			unfollow = followDrafts({ conversationId, messageId });
			void pump().catch(() => undefined);
		},
		/**
		 * A finished item went out: whatever was read before this may be its draft. The next round
		 * uses the same ids again, and its draft may say what the last one said.
		 */
		itemSent() {
			finished++;
			sent.clear();
		},
		/** A tool call logged at this time. */
		called(at: Date) {
			calledAt = at.getTime();
		},
		stop,
	};
}

export async function streamReply(
	sse: SseWriter,
	conversationId: ObjectId,
	message: Message,
	after: number,
	{ web = false }: { web?: boolean } = {}
): Promise<void> {
	const send = (name: Name, data: object, id?: number) => {
		const parsed = streamEvents[name].parse(data);
		sse.send(name, padded(parsed as object), id);
	};
	const drafts = draftFeed(sse, conversationId, message.id, (draft) =>
		send("draft", draftEvent(draft))
	);
	const sendParts = (frames: PartFrame[], id?: number) => {
		if (frames.some((frame) => frame.event === "partStart")) drafts.itemSent();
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
	// A result may come after its call was stored, or before the client's place in the log.
	const calls = callArguments(message.updates);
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
	let caughtUp = false;
	const sayCaughtUp = () => {
		if (caughtUp) return;
		caughtUp = true;
		send("caughtUp", {});
	};

	await tailTurn(sse, conversationId, message.id, from, {
		async event({ seq, event, generationId, createdAt }) {
			if (seq > after) start();
			if (!whole && !met.has(generationId)) {
				met.add(generationId);
				reply.startedAt(generationId, await startLength(generationId));
			}
			reply.apply(event, generationId);
			noteCall(calls, event);
			last = seq;
			if (event.type === MessageUpdateType.Tool && event.subtype === MessageToolUpdateType.Call) {
				drafts.called(createdAt);
				drafts.itemSent();
			}
			if (!started) return;
			const update =
				event.type === MessageUpdateType.ArtifactDraft || event.type === MessageUpdateType.ToolDraft
					? null
					: await publishUpdate(event, reply.partCount, files, { web, calls });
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
			// The first time the log has been read to its end: a client can tell old from new. Of a
			// reply already over, more old text may follow, so that one says it last.
			if (started && alive) sayCaughtUp();
			// A reply whose turn is over has nothing being written.
			if (started && alive) drafts.open();
		},
		async end() {
			drafts.stop();
			start();
			if (alive) sayCaughtUp();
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
			sayCaughtUp();
			send("end", { status: cut ? status : "done" });
		},
	});
}
