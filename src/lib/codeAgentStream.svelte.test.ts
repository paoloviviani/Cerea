import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { codeAgentStream } from "./codeAgentStream";
import { meResponse, signedOutResponse } from "#lib/code/__tests__/me.ts";
import type { AgentStreamUpdate } from "#lib/types/CodeAgent.ts";
import { resetAppResume } from "#lib/utils/appResume.ts";
import { codeReauth, resetCodeReauth, signOutRedirect } from "#lib/stores/codeReauth.svelte.ts";

const AT = "2026-01-01T00:00:00.000Z";
const user = (id: string, text: string) => ({
	message: {
		id,
		role: "user",
		createdAt: AT,
		parts: [{ id: `${id}-p`, type: "text", text, complete: true }],
		files: [],
		updates: [],
	},
});

/** The server's side of the stream: each open is a `Connection` the test writes into. */
class Connection {
	closed = false;
	private controller!: ReadableStreamDefaultController<Uint8Array>;
	readonly response: Response;
	constructor(
		readonly url: string,
		readonly headers: Record<string, string>,
		signal: AbortSignal
	) {
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => void (this.controller = controller),
		});
		signal.addEventListener("abort", () => {
			this.closed = true;
			this.controller.error(new DOMException("aborted", "AbortError"));
		});
		this.response = new Response(body);
	}
	raw(text: string) {
		this.controller.enqueue(new TextEncoder().encode(text));
	}
	send(event: string, data: object, id?: string) {
		const line = id === undefined ? "" : `id: ${id}\n`;
		this.raw(`${line}event: ${event}\ndata: ${JSON.stringify({ ...data, pad: "xx" })}\n\n`);
	}
	end() {
		this.controller.close();
	}
}

const connections: Connection[] = [];
let refusals: Response[] = [];
let me: () => Response = () => meResponse();
let meAsked = 0;
/** The server has not answered yet: each open waits for `answer()`. */
let slow = false;
const answers: Array<() => void> = [];

beforeEach(() => {
	resetCodeReauth();
	resetAppResume();
	connections.length = 0;
	refusals = [];
	me = () => meResponse();
	meAsked = 0;
	slow = false;
	answers.length = 0;
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.includes("/api/v3/me")) {
			meAsked++;
			return me();
		}
		const connection = new Connection(
			url,
			(init?.headers ?? {}) as Record<string, string>,
			init?.signal as AbortSignal
		);
		connections.push(connection);
		if (slow) {
			return new Promise<Response>((resolve, reject) => {
				answers.push(() => resolve(connection.response));
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError"))
				);
			});
		}
		return refusals.shift() ?? connection.response;
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	resetCodeReauth();
});

const refusal = (status: number, code: string, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify({ status, code, detail: `Refused: ${code}.` }), { status, headers });

function follow() {
	const abort = new AbortController();
	const frames: AgentStreamUpdate[] = [];
	const done = (async () => {
		for await (const frame of codeAgentStream("d1", "a1", abort.signal)) frames.push(frame);
	})();
	return {
		frames,
		done,
		types: () => frames.map((frame) => frame.type),
		async open(n = 1) {
			await vi.waitFor(() => expect(connections).toHaveLength(n), { timeout: 8000 });
			return connections[n - 1];
		},
		stop() {
			abort.abort();
			return done;
		},
	};
}

describe("codeAgentStream", () => {
	it("opens one stream of the session, and passes a snapshot on whole", async () => {
		const s = follow();
		const first = await s.open();
		expect(first.url).toContain("/api/v3/agents/events?computerId=d1&agentId=a1");
		expect(first.headers["last-event-id"]).toBeUndefined();
		first.send("reset", {}, "e:-1");
		first.send("message", user("u1", "hi"));
		first.send("queued", { queued: [] });
		first.send("ready", { hasMore: false }, "e:3");
		await vi.waitFor(() => expect(s.types()).toContain("historyDone"));
		// Nothing to drop on a first connect, so no reset.
		expect(s.types()).toEqual(["transcript", "queued", "historyMeta", "historyDone"]);
		await s.stop();
		expect(first.closed).toBe(true);
	});

	it("reads an event that arrives in pieces", async () => {
		const s = follow();
		const first = await s.open();
		first.raw(": keep-alive\n\nevent: que");
		first.raw('ued\ndata: {"queued":[{"messageId":"c1","text":"steer me"}]}\n');
		first.raw("\n");
		await vi.waitFor(() =>
			expect(s.frames).toEqual([{ type: "queued", queued: [{ id: "c1", text: "steer me" }] }])
		);
		await s.stop();
	});

	it("resumes after the last event that had an id", async () => {
		const s = follow();
		const first = await s.open();
		first.send("ready", {}, "e:4");
		first.send("queued", { queued: [] });
		await vi.waitFor(() => expect(s.types()).toContain("queued"));
		first.end();
		window.dispatchEvent(new Event("online"));
		const second = await s.open(2);
		expect(second.headers["last-event-id"]).toBe("e:4");
		await s.stop();
	});

	it("flips the flag on the closing reauth_required event, and ends", async () => {
		const s = follow();
		(await s.open()).send("reauth_required", { code: "reauth_required" });
		await s.done;
		expect(codeReauth.required).toBe(true);
	});

	it("ends at a refusal for a stale sign-in", async () => {
		refusals = [refusal(401, "reauth_required")];
		const s = follow();
		await s.done;
		expect(codeReauth.required).toBe(true);
		expect(connections).toHaveLength(1);
	});

	it("ends at a session locked by a terminal, and says so once", async () => {
		refusals = [refusal(409, "open_elsewhere")];
		const s = follow();
		await s.done;
		expect(s.frames).toEqual([{ type: "openElsewhere", message: expect.any(String) }]);
		expect(connections).toHaveLength(1);
	});

	it("asks /me about a refusal; a signed-out answer hides the panel", async () => {
		vi.spyOn(signOutRedirect, "go").mockImplementation(() => {});
		refusals = [refusal(401, "unauthenticated")];
		me = () => signedOutResponse();
		const s = follow();
		await s.done;
		expect(meAsked).toBe(1);
		expect(codeReauth.signedOut).toBe(true);
	});

	it("tries again after a refusal that is not the sign-in, without a reset", async () => {
		refusals = [refusal(502, "computer_offline")];
		const s = follow();
		const second = await s.open(2);
		expect(second.headers["last-event-id"]).toBeUndefined();
		expect(s.frames).toEqual([]);
		await s.stop();
	});

	it("retries at once when the app comes back, instead of waiting out the backoff", async () => {
		refusals = [refusal(502, "computer_offline")];
		const s = follow();
		const started = Date.now();
		await vi.waitFor(() => {
			resetAppResume();
			window.dispatchEvent(new Event("online"));
			expect(connections.length).toBeGreaterThan(1);
		});
		expect(Date.now() - started).toBeLessThan(900);
		await s.stop();
	});

	it("gives a session that is slow to open its time, then drops it once silent", async () => {
		vi.useFakeTimers();
		try {
			slow = true;
			const s = follow();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(connections).toHaveLength(1);
			expect(connections[0].closed).toBe(false);
			answers[0]();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(connections[0].closed).toBe(false);
			await vi.advanceTimersByTimeAsync(6_000);
			expect(connections[0].closed).toBe(true);
			await s.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("says so when a connection is never answered, and tries again", async () => {
		vi.useFakeTimers();
		try {
			slow = true;
			const s = follow();
			await vi.advanceTimersByTimeAsync(95_000);
			expect(s.frames).toEqual([
				{ type: "streamNotice", message: "Lost the live connection to this session." },
			]);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(connections.length).toBe(2);
			await s.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	it("waits as long as a 429 says, and says why", async () => {
		refusals = [refusal(429, "rate_limited", { "retry-after": "2" })];
		const s = follow();
		await vi.waitFor(() => expect(s.types()).toEqual(["streamNotice"]));
		const started = Date.now();
		resetAppResume();
		window.dispatchEvent(new Event("online"));
		await s.open(2);
		expect(Date.now() - started).toBeGreaterThan(1500);
		await vi.waitFor(() => expect(s.types()).toEqual(["streamNotice", "streamNotice"]));
		expect(s.frames[1]).toEqual({ type: "streamNotice" });
		expect(meAsked).toBe(0);
		await s.stop();
	});

	it("says reset when the server starts over", async () => {
		const s = follow();
		const first = await s.open();
		first.send("message", user("u1", "hi"));
		first.send("ready", {}, "e:1");
		first.send("reset", {}, "f:-1");
		await vi.waitFor(() => expect(s.types()).toContain("reset"));
		await s.stop();
	});
});
