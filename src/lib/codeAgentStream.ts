import { AgentTimeline } from "#lib/code/agentTimeline.ts";
import { codeError, where } from "#lib/code/v3.ts";
import { loadCodeStatus } from "#lib/codeApi.ts";
import { m } from "#lib/paraglide/messages.js";
import { codeReauth, flagCodeReauth } from "#lib/stores/codeReauth.svelte.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import { ApiV3Error } from "#lib/utils/apiV3.ts";
import { onAppResume } from "#lib/utils/appResume.ts";
import { base } from "#lib/utils/base.ts";
import { createPushQueue } from "#lib/utils/pushQueue.ts";

/**
 * A session's transcript and its live tail (`/api/v3/agents/events`) as the frames
 * `consumeAgentUpdates` folds. The stream is read with `fetch`, not `EventSource`, which hides why
 * it was refused and how long to wait. It resumes after the last event it has whole; the server
 * says `reset` when it cannot.
 */

export function agentStreamUrl(deviceId: string, agentId: string, background = false): string {
	const query = where(deviceId, { agentId, ...(background ? { background: "true" } : {}) });
	return `${base}/api/v3/agents/events?${query}`;
}

/** Consecutive refused connects before the stream gives up and ends; the person can reopen it. */
const MAX_REFUSALS = 8;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
/** After a connection ends or drops, as `EventSource` waits. */
const REOPEN_MS = 3000;
/** How long a connection may take to answer: the server reads the session from the computer
 * first, which may take most of a minute. */
const CONNECT_MS = 90_000;
/** Once open, the server sends something every 2 s: this long without a byte, the connection is
 * gone. */
const SILENCE_MS = 15_000;
/** When told to wait without being told how long. */
const RATE_WAIT_S = 10;
/** A changed transcript reaches the view once per paint, or this long after in a hidden tab. */
const FLUSH_MS = 48;

export async function* codeAgentStream(
	deviceId: string,
	agentId: string,
	signal: AbortSignal,
	/** Followed for its asks only, with nothing of it on screen. */
	{ background = false }: { background?: boolean } = {}
): AsyncGenerator<AgentStreamUpdate> {
	const queue = createPushQueue<AgentStreamUpdate>();
	const timeline = new AgentTimeline();
	const stop = new AbortController();
	let lastEventId = "";
	let refusals = 0;
	let reopenMs = REOPEN_MS;
	let noticed = false;
	let scheduled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const push = (frames: AgentStreamUpdate[]) => frames.forEach((frame) => queue.push(frame));
	const flush = () => {
		clearTimeout(timer);
		scheduled = false;
		push(timeline.flush());
	};
	const schedule = () => {
		if (scheduled || !timeline.changed) return;
		scheduled = true;
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => flush());
		timer = setTimeout(flush, FLUSH_MS);
	};

	/** Waits, or until stopped; with `wakes`, also until the app comes back. */
	const wait = (ms: number, wakes = true) =>
		new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(pause);
				off?.();
				stop.signal.removeEventListener("abort", done);
				resolve();
			};
			const pause = setTimeout(done, ms);
			const off = wakes ? onAppResume(done) : undefined;
			stop.signal.addEventListener("abort", done);
			if (stop.signal.aborted) done();
		});

	/** One event. Answers false when the stream must not be opened again. */
	const take = (raw: string, open: { whole: boolean }): boolean => {
		let id: string | undefined;
		let event = "";
		let text = "";
		for (const line of raw.split("\n")) {
			if (line.startsWith("id: ")) id = line.slice(4);
			else if (line.startsWith("event: ")) event = line.slice(7);
			else if (line.startsWith("data: ")) text += line.slice(6);
			else if (line.startsWith("retry: ")) reopenMs = Number(line.slice(7)) || reopenMs;
		}
		if (!event) return true;
		if (event === "reauth_required") {
			flagCodeReauth();
			return false;
		}
		try {
			const data = JSON.parse(text) as Record<string, unknown>;
			// `pad` only evens out the frame's size on the wire.
			delete data.pad;
			if (event === "reset") open.whole = false;
			const side = timeline.apply(event, data);
			if (event === "ready") open.whole = true;
			if (side.length) {
				flush();
				push(side);
			}
		} catch {
			// A malformed event must not take the transcript down.
		}
		if (id !== undefined) lastEventId = id;
		return true;
	};

	/** Reads one connection to its end. Answers false when the stream is over. */
	const read = async (body: ReadableStream<Uint8Array>, silence: () => void): Promise<boolean> => {
		const reader = body.getReader();
		const decoder = new TextDecoder();
		/** Until `ready`, what arrives is a history still coming: it is passed on whole. */
		const open = { whole: false };
		let buffer = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return true;
			silence();
			buffer += decoder.decode(value, { stream: true });
			let start = 0;
			for (let end; (end = buffer.indexOf("\n\n", start)) !== -1; start = end + 2) {
				if (!take(buffer.slice(start, end), open)) return false;
			}
			buffer = buffer.slice(start);
			if (open.whole) schedule();
		}
	};

	/** After a connection that failed: waits and says whether to try again. Asks `/me`, the one
	 * call a stale session may make, whether the sign-in is the reason; otherwise the server or the
	 * computer was only away. */
	const backOff = async (): Promise<boolean> => {
		await loadCodeStatus(true);
		if (stop.signal.aborted || codeReauth.required) return false;
		refusals += 1;
		if (refusals > MAX_REFUSALS) return false;
		await wait(Math.min(RECONNECT_BASE_MS * 2 ** (refusals - 1), RECONNECT_MAX_MS));
		return true;
	};

	const run = async () => {
		while (!stop.signal.aborted) {
			const connection = new AbortController();
			const drop = () => connection.abort();
			stop.signal.addEventListener("abort", drop);
			let quiet: ReturnType<typeof setTimeout> | undefined;
			const silence = () => {
				clearTimeout(quiet);
				quiet = setTimeout(drop, SILENCE_MS);
			};
			let refused: Response | undefined;
			let unopened = false;
			try {
				quiet = setTimeout(() => {
					unopened = true;
					drop();
				}, CONNECT_MS);
				const response = await fetch(agentStreamUrl(deviceId, agentId, background), {
					headers: {
						accept: "text/event-stream",
						...(lastEventId ? { "last-event-id": lastEventId } : {}),
					},
					cache: "no-store",
					signal: connection.signal,
				});
				silence();
				if (!response.ok || !response.body) refused = response;
				else {
					refusals = 0;
					if (noticed) queue.push({ type: "streamNotice" });
					noticed = false;
					if (!(await read(response.body, silence))) break;
				}
			} catch {
				// The network, or a silent connection dropped: open it again.
			} finally {
				clearTimeout(quiet);
				stop.signal.removeEventListener("abort", drop);
			}
			if (stop.signal.aborted) break;
			// What folded before the connection ended is shown.
			flush();
			if (unopened) {
				noticed = true;
				queue.push({ type: "streamNotice", message: m["code.view.stream_failed"]() });
				if (!(await backOff())) break;
				continue;
			}
			if (!refused) {
				await wait(reopenMs);
				continue;
			}
			const problem = await refused.json().catch(() => null);
			const error = codeError(new ApiV3Error(refused.status, problem, refused.statusText)) as Error;
			if (codeReauth.required) break;
			// Asking again by itself would not help: the user closes it in the terminal first.
			if (problem?.code === "open_elsewhere") {
				queue.push({ type: "openElsewhere", message: error.message });
				break;
			}
			if (refused.status === 429) {
				// Told how long to wait: coming back to the tab does not shorten it.
				noticed = true;
				queue.push({ type: "streamNotice", message: error.message });
				const seconds = Number(refused.headers.get("retry-after")) || RATE_WAIT_S;
				await wait(seconds * 1000, false);
				continue;
			}
			if (!(await backOff())) break;
		}
		flush();
		queue.end();
	};

	const abort = () => {
		stop.abort();
		queue.end();
	};
	signal.addEventListener("abort", abort);
	if (signal.aborted) abort();
	try {
		void run();
		yield* queue.drain();
	} finally {
		signal.removeEventListener("abort", abort);
		stop.abort();
		clearTimeout(timer);
	}
}
