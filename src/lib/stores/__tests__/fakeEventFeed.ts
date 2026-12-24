/** A server for `GET /api/v3/events` that a test drives, answering the page's `fetch`. */
import { vi } from "vitest";

const encoder = new TextEncoder();

/** What the browser says of how the page came: the stream opens over HTTP/2 and later only. */
export function cameOver(protocol: string) {
	vi.spyOn(performance, "getEntriesByType").mockImplementation((type) =>
		type === "navigation"
			? [{ entryType: type, name: location.href, nextHopProtocol: protocol } as never]
			: []
	);
}

/** `elsewhere` answers every other address. */
export function fakeEventFeed(elsewhere?: (url: string) => Response) {
	const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
	const signals: AbortSignal[] = [];
	const state = {
		/** Answers the next connections with this instead of a stream. */
		refuse: null as null | { status: number; headers?: Record<string, string> },
		/** Each attempt, refused or not. */
		attempts: 0,
	};
	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		if (elsewhere && !String(input).endsWith("/api/v3/events")) return elsewhere(String(input));
		state.attempts += 1;
		if (state.refuse) return new Response("", state.refuse);
		const signal = init?.signal as AbortSignal;
		signals.push(signal);
		return new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					streams.push(controller);
					signal.addEventListener("abort", () =>
						controller.error(new DOMException("aborted", "AbortError"))
					);
				},
			})
		);
	});
	vi.stubGlobal("fetch", fetch);
	cameOver("h2");
	const write = (text: string) => streams.at(-1)?.enqueue(encoder.encode(text));
	const send = (event: string, data: object = {}) =>
		write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	return {
		state,
		send,
		snapshot: (agents: { computerId: string; agentId: string; state: string }[] = []) =>
			send("snapshot", { replies: [], approvals: [], tasks: [], agents, agentApprovals: [] }),
		heartbeat: () => write(": heartbeat\n\n"),
		end: () => streams.at(-1)?.close(),
		/** Connections made and not yet aborted. */
		open: () => signals.filter((s) => !s.aborted).length,
	};
}
