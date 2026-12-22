import type { MessageUpdate } from "#lib/types/MessageUpdate.ts";
import { createPushQueue } from "./pushQueue.ts";

/**
 * Adapt the reattach SSE endpoint to an async iterator of MessageUpdates for
 * {@link consumeMessageUpdates}. EventSource auto-reconnects and resends the last
 * event id, so this only surfaces `update` frames and stops on `end` or abort.
 */
export async function* reattachStream(
	url: string,
	signal: AbortSignal
): AsyncGenerator<MessageUpdate> {
	const source = new EventSource(url);
	const queue = createPushQueue<MessageUpdate>();

	source.addEventListener("update", (event) => {
		try {
			queue.push(JSON.parse((event as MessageEvent).data) as MessageUpdate);
		} catch {
			// ignore a malformed frame rather than tear down the stream
		}
	});

	// Close ourselves so EventSource does not auto-reconnect after a deliberate end.
	const finish = () => {
		source.close();
		queue.end();
	};
	source.addEventListener("end", finish);
	signal.addEventListener("abort", finish, { once: true });

	try {
		yield* queue.drain();
	} finally {
		source.close();
	}
}
