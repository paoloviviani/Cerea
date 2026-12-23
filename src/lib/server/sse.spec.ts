import { afterEach, describe, expect, it, vi } from "vitest";
import {
	SSE_BEHIND_BYTES,
	SSE_MAX_QUEUED_BYTES,
	sseComment,
	sseFrame,
	sseResponse,
	type SseWriter,
} from "./sse.ts";

const onExitMock = vi.hoisted(() => vi.fn((_cb: () => void, _opts?: object) => () => undefined));
vi.mock("#lib/server/exitHandler.ts", () => ({ onExit: onExitMock }));

async function readAll(res: Response): Promise<string> {
	return await res.text();
}

describe("sseFrame", () => {
	it("orders id, event, data and ends with a blank line", () => {
		expect(sseFrame({ id: 7, event: "update", data: { a: 1 } })).toBe(
			'id: 7\nevent: update\ndata: {"a":1}\n\n'
		);
	});
	it("omits what is not given", () => {
		expect(sseFrame({ event: "end", data: { status: "done" } })).toBe(
			'event: end\ndata: {"status":"done"}\n\n'
		);
		expect(sseFrame({ id: "1:2", data: 3 })).toBe("id: 1:2\ndata: 3\n\n");
	});
	it("JSON-encodes a string too, so the client can always parse it", () => {
		expect(sseFrame({ event: "x", data: "a\nb" })).toBe('event: x\ndata: "a\\nb"\n\n');
	});
	it("sends a multi-line string as one data line per line only when raw", () => {
		expect(sseFrame({ event: "x", data: "a\nb\r\nc", raw: true })).toBe(
			"event: x\ndata: a\ndata: b\ndata: c\n\n"
		);
	});
	it("keeps a JSON payload with line breaks on one line", () => {
		const frame = sseFrame({ data: { t: "a\nb" } });
		expect(frame).toBe('data: {"t":"a\\nb"}\n\n');
	});
	it("never lets an event name or id break the frame", () => {
		expect(sseFrame({ event: "a\nevent: evil", id: "1\n2", data: 1 })).toBe(
			"id: 1 2\nevent: a event: evil\ndata: 1\n\n"
		);
	});
	it("writes a comment", () => {
		expect(sseComment("heartbeat")).toBe(": heartbeat\n\n");
	});
});

describe("sseResponse", () => {
	afterEach(() => vi.useRealTimers());

	it("sets the SSE headers, and a different cache-control on request", () => {
		const res = sseResponse(new AbortController().signal, (sse) => sse.close(), {
			lifetimeMs: 1000,
		});
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
		expect(res.headers.get("x-accel-buffering")).toBe("no");
		expect(res.headers.get("connection")).toBe("keep-alive");
		const other = sseResponse(new AbortController().signal, (sse) => sse.close(), {
			lifetimeMs: 1000,
			cacheControl: "no-store, no-transform",
		});
		expect(other.headers.get("cache-control")).toBe("no-store, no-transform");
	});

	it("send never throws: an unencodable payload closes the stream", async () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		let threw = false;
		const res = sseResponse(
			new AbortController().signal,
			async (sse) => {
				sse.send("ok", { n: 1 });
				try {
					sse.send("big", { n: BigInt(1) });
					sse.send("cycle", cyclic);
				} catch {
					threw = true;
				}
				expect(sse.closed).toBe(true);
			},
			{ lifetimeMs: 10_000 }
		);
		expect(await readAll(res)).toBe('event: ok\ndata: {"n":1}\n\n');
		expect(threw).toBe(false);
	});

	it("sends null for a payload JSON cannot represent", async () => {
		const res = sseResponse(
			new AbortController().signal,
			async (sse) => {
				sse.sendFrame({ event: "f", data: () => 1 });
			},
			{ lifetimeMs: 10_000 }
		);
		expect(await readAll(res)).toBe("event: f\ndata: null\n\n");
	});

	it("closes, without an unhandled rejection, when a closeOnReturn:false run rejects", async () => {
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		try {
			const res = sseResponse(
				new AbortController().signal,
				async () => {
					throw new Error("boom");
				},
				{ lifetimeMs: 10_000, closeOnReturn: false }
			);
			expect(await readAll(res)).toBe("");
			await new Promise((r) => setTimeout(r, 10));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
		}
	});

	it("closes when a loop returns", async () => {
		const res = sseResponse(
			new AbortController().signal,
			async (sse) => {
				sse.send("update", { n: 1 }, 1);
				sse.heartbeat();
				sse.send("end", { status: "done" });
			},
			{ lifetimeMs: 10_000 }
		);
		expect(await readAll(res)).toBe(
			'id: 1\nevent: update\ndata: {"n":1}\n\n: heartbeat\n\nevent: end\ndata: {"status":"done"}\n\n'
		);
	});

	it("closes on abort, resolves sleeps and runs teardown once", async () => {
		const ac = new AbortController();
		const closed = vi.fn();
		let writer!: SseWriter;
		const res = sseResponse(
			ac.signal,
			async (sse) => {
				writer = sse;
				sse.onClose(closed);
				await sse.sleep(60_000);
			},
			{ lifetimeMs: 10_000 }
		);
		const done = readAll(res);
		ac.abort();
		await done;
		expect(writer.closed).toBe(true);
		expect(closed).toHaveBeenCalledTimes(1);
		writer.close();
		expect(closed).toHaveBeenCalledTimes(1);
		// a write after close is dropped, not thrown
		expect(() => writer.send("update", 1)).not.toThrow();
	});

	it("runs run() on an already aborted signal, with a closed writer", async () => {
		const ac = new AbortController();
		ac.abort();
		const seen: boolean[] = [];
		const closed = vi.fn();
		const res = sseResponse(
			ac.signal,
			(sse) => {
				seen.push(sse.closed);
				sse.onClose(closed);
			},
			{ lifetimeMs: 1000 }
		);
		await readAll(res);
		expect(seen).toEqual([true]);
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it("caps the lifetime", async () => {
		vi.useFakeTimers();
		const res = sseResponse(
			new AbortController().signal,
			(sse) => {
				sse.send("ready", {});
			},
			{ lifetimeMs: 5000, closeOnReturn: false }
		);
		const done = readAll(res);
		await vi.advanceTimersByTimeAsync(4999);
		let settled = false;
		void done.then(() => (settled = true));
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(2);
		expect(await done).toBe("event: ready\ndata: {}\n\n");
	});

	it("heartbeats only after an idle stretch, and a write resets it", async () => {
		vi.useFakeTimers();
		let writer!: SseWriter;
		const res = sseResponse(
			new AbortController().signal,
			(sse) => {
				writer = sse;
			},
			{ lifetimeMs: 60_000, closeOnReturn: false, idleHeartbeat: { afterMs: 15_000 } }
		);
		const done = readAll(res);
		await vi.advanceTimersByTimeAsync(10_000);
		writer.send("update", 1);
		await vi.advanceTimersByTimeAsync(10_000); // 10 s since the write: quiet
		await vi.advanceTimersByTimeAsync(6_000); // 16 s: one heartbeat
		writer.close();
		expect(await done).toBe("event: update\ndata: 1\n\n: heartbeat\n\n");
	});

	it("timeout() timers are cleared on close", async () => {
		vi.useFakeTimers();
		const fn = vi.fn();
		let writer!: SseWriter;
		const res = sseResponse(
			new AbortController().signal,
			(sse) => {
				writer = sse;
				sse.timeout(1000, fn);
			},
			{ lifetimeMs: 60_000, closeOnReturn: false }
		);
		const done = readAll(res);
		writer.close();
		await vi.advanceTimersByTimeAsync(5000);
		await done;
		expect(fn).not.toHaveBeenCalled();
	});

	it("closes the stream when the consumer cancels it", async () => {
		const closed = vi.fn();
		const res = sseResponse(
			new AbortController().signal,
			(sse) => {
				sse.onClose(closed);
				sse.send("ready", {});
			},
			{ lifetimeMs: 60_000, closeOnReturn: false }
		);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		await reader.read();
		await reader.cancel();
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it("send() always JSON-encodes its data: a string, and undefined as null", async () => {
		const res = sseResponse(
			new AbortController().signal,
			(sse) => {
				sse.send("a", "text");
				sse.send("b", undefined);
				sse.sendFrame({ event: "c", data: "x\ny", raw: true });
			},
			{ lifetimeMs: 1000 }
		);
		expect(await readAll(res)).toBe(
			'event: a\ndata: "text"\n\nevent: b\ndata: null\n\nevent: c\ndata: x\ndata: y\n\n'
		);
	});

	it("drops a write after the consumer cancelled, without throwing", async () => {
		let writer!: SseWriter;
		const res = sseResponse(
			new AbortController().signal,
			(sse) => {
				writer = sse;
			},
			{ lifetimeMs: 60_000, closeOnReturn: false }
		);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		await reader.cancel();
		expect(writer.closed).toBe(true);
		expect(() => {
			writer.send("update", 1);
			writer.comment("x");
			writer.heartbeat();
		}).not.toThrow();
	});

	it("runs the teardowns and surfaces the error when run() throws synchronously", () => {
		const closed = vi.fn();
		expect(() =>
			sseResponse(
				new AbortController().signal,
				(sse) => {
					sse.onClose(closed);
					throw new Error("boom");
				},
				{ lifetimeMs: 1000 }
			)
		).toThrow("boom");
		expect(closed).toHaveBeenCalledTimes(1);
	});

	it("closes when an async run() rejects", async () => {
		const res = sseResponse(
			new AbortController().signal,
			async (sse) => {
				sse.send("a", 1);
				throw new Error("later");
			},
			{ lifetimeMs: 1000 }
		);
		expect(await readAll(res)).toBe("event: a\ndata: 1\n\n");
	});

	it("closes when the server stops, and leaves no handler behind when it closed before", async () => {
		const handlers: (() => void)[] = [];
		const forget = vi.fn();
		onExitMock.mockImplementationOnce((cb) => {
			handlers.push(cb);
			return forget;
		});
		let writer!: SseWriter;
		sseResponse(
			new AbortController().signal,
			(sse) => {
				writer = sse;
			},
			{ lifetimeMs: 60_000, closeOnReturn: false }
		);
		expect(handlers).toHaveLength(1);
		expect(writer.closed).toBe(false);
		handlers[0]();
		expect(writer.closed).toBe(true);
		expect(forget).toHaveBeenCalledTimes(1);
	});
});

describe("a reader that falls behind", () => {
	function open() {
		let writer: SseWriter | undefined;
		const res = sseResponse(
			new AbortController().signal,
			(sse) => {
				writer = sse;
				// A loop, as a reply's stream is: `start` must not wait for it.
				return new Promise<void>((resolve) => sse.onClose(resolve));
			},
			{ lifetimeMs: 60_000 }
		);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		return { sse: writer as SseWriter, reader };
	}
	const big = "x".repeat(SSE_BEHIND_BYTES);

	it("is said to be behind, and said to have caught up once it read", async () => {
		const { sse, reader } = open();
		expect(sse.behind).toBe(false);
		sse.send("a", big);
		expect(sse.behind).toBe(true);
		const drained = vi.fn();
		sse.onDrain(drained);
		await Promise.resolve();
		expect(drained).not.toHaveBeenCalled();
		await reader.read();
		await vi.waitFor(() => expect(drained).toHaveBeenCalledTimes(1));
		expect(sse.behind).toBe(false);
		sse.close();
	});

	it("is dropped once too much is queued for it", async () => {
		const { sse, reader } = open();
		const piece = "x".repeat(1024 * 1024);
		for (let i = 0; i <= SSE_MAX_QUEUED_BYTES / piece.length + 1 && !sse.closed; i++) {
			sse.send("a", piece);
		}
		expect(sse.closed).toBe(true);
		await expect(reader.read()).rejects.toThrow("fell too far behind");
	});

	it("still gets one frame larger than the bound", async () => {
		const { sse, reader } = open();
		sse.send("a", "x".repeat(SSE_MAX_QUEUED_BYTES + 1));
		expect(sse.closed).toBe(false);
		expect((await reader.read()).value?.byteLength).toBeGreaterThan(SSE_MAX_QUEUED_BYTES);
		sse.close();
	});
});
