import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import { liveReply } from "#lib/utils/apiReply.ts";
import { base } from "#lib/utils/base.ts";
import { createPushQueue } from "./pushQueue.ts";

/**
 * How following a reply ended: the reply did (`end`), its log is gone (`expired`: read the chat
 * again), the server would not open the stream (`refused`), or the page gave it up (`aborted`).
 */
export type FollowEnd = "end" | "expired" | "refused" | "aborted";

/** Every event the stream sends (docs/dev/public-api-stream.md); an update is named as its type. */
const EVENTS = [
	"partReset",
	"partStart",
	"partDelta",
	"partEdit",
	"partEnd",
	"draft",
	"end",
	"events_expired",
	...Object.values(MessageUpdateType),
];

/**
 * Follow a reply (`/api/v3`) as an async iterator of MessageUpdates for
 * {@link consumeMessageUpdates}, from the number `message` holds its content up to. EventSource
 * reconnects by itself and sends the last number back, so a lost connection needs nothing here.
 */
export async function* reattachStream(
	conversationId: string,
	message: Message,
	signal: AbortSignal,
	onEnd: (end: FollowEnd) => void = () => {}
): AsyncGenerator<MessageUpdate> {
	const live = liveReply(message);
	const source = new EventSource(
		`${base}/api/v3/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(message.id)}/events?after=${message.materializedSeq ?? 0}`
	);
	const queue = createPushQueue<MessageUpdate>();

	// Close ourselves so EventSource does not auto-reconnect after a deliberate end.
	let ended = false;
	const finish = (end: FollowEnd) => {
		if (ended) return;
		ended = true;
		source.close();
		onEnd(end);
		queue.end();
	};

	// An event without a number of its own is given the one before it again.
	let lastId = "";
	const read = (event: MessageEvent) => {
		let data: unknown;
		try {
			data = JSON.parse(event.data);
		} catch {
			return; // a malformed frame must not tear down the stream
		}
		const numbered = event.lastEventId && event.lastEventId !== lastId;
		lastId = event.lastEventId;
		const seq = numbered ? Number(event.lastEventId) : undefined;
		for (const { update } of live.push(event.type, data, seq)) queue.push(update);
		if (event.type === "end") finish("end");
		else if (event.type === "events_expired") finish("expired");
	};
	for (const name of EVENTS) source.addEventListener(name, read);
	// A lost connection is retried (CONNECTING). A refusal closes the source for good, and its
	// status cannot be read: too many streams, a sign-in that ended, a deleted reply.
	source.addEventListener("error", () => {
		if (source.readyState === EventSource.CLOSED) finish("refused");
	});
	signal.addEventListener("abort", () => finish("aborted"), { once: true });

	try {
		yield* queue.drain();
	} finally {
		source.close();
	}
}
