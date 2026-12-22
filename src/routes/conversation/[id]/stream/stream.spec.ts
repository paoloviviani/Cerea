import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const turnLog = vi.hoisted(() => ({
	latestTurnGeneration: vi.fn(),
	turnEventsAfter: vi.fn(),
	isTurnAlive: vi.fn(),
}));

vi.mock("#lib/server/database.ts", () => ({
	collections: {
		conversations: { findOne: vi.fn(async () => ({ _id: "c" })) },
		generations: { findOne: vi.fn(async () => null) },
	},
}));
vi.mock("#lib/server/auth.ts", () => ({ authCondition: () => ({}) }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("#lib/server/generation/turnLog.ts", async () => ({
	...turnLog,
	createGapTracker: () => ({ blockedAt: () => false, advanced: () => undefined }),
}));

import { GET } from "./+server.ts";

function call(search = "", headers: Record<string, string> = {}, signal?: AbortSignal) {
	const id = new ObjectId().toString();
	const request = new Request(`http://x/conversation/${id}/stream${search}`, {
		headers,
		signal,
	});
	return GET({
		params: { id },
		locals: {},
		url: new URL(request.url),
		request,
	} as never) as Promise<Response>;
}

describe("conversation turn stream (bytes)", () => {
	it("sends update frames as id/event/data, then a terminal end", async () => {
		turnLog.latestTurnGeneration.mockResolvedValue({ messageId: "m" });
		turnLog.turnEventsAfter
			.mockResolvedValueOnce([
				{ seq: 1, event: { type: "stream", token: "a" } },
				{ seq: 2, event: { type: "stream", token: "b" } },
			])
			.mockResolvedValue([]);
		turnLog.isTurnAlive.mockResolvedValue({ alive: false, status: "done" });
		const res = await call("?messageId=m");
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		expect(await res.text()).toBe(
			'id: 1\nevent: update\ndata: {"type":"stream","token":"a"}\n\n' +
				'id: 2\nevent: update\ndata: {"type":"stream","token":"b"}\n\n' +
				'event: end\ndata: {"status":"done"}\n\n'
		);
	});

	it("ends with gone, and nothing else, for a turn that does not exist", async () => {
		turnLog.latestTurnGeneration.mockResolvedValue(null);
		const res = await call("?messageId=m");
		expect(await res.text()).toBe('event: end\ndata: {"status":"gone"}\n\n');
	});

	it("sends a heartbeat comment when a poll finds nothing new, and resumes after Last-Event-ID", async () => {
		turnLog.latestTurnGeneration.mockResolvedValue({ messageId: "m" });
		turnLog.turnEventsAfter.mockReset();
		turnLog.turnEventsAfter.mockResolvedValue([]);
		turnLog.isTurnAlive
			.mockReset()
			.mockResolvedValueOnce({ alive: true, status: "running" })
			.mockResolvedValue({ alive: false, status: "done" });
		const res = await call("?messageId=m", { "last-event-id": "5" });
		expect(await res.text()).toBe(': heartbeat\n\nevent: end\ndata: {"status":"done"}\n\n');
		expect(turnLog.turnEventsAfter.mock.calls[0][2]).toBe(5);
	});

	it("stops paging a replay once the reader has gone", async () => {
		turnLog.latestTurnGeneration.mockResolvedValue({ messageId: "m" });
		turnLog.isTurnAlive.mockReset().mockResolvedValue({ alive: true, status: "running" });
		const ac = new AbortController();
		const full = Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, event: { n: i } }));
		turnLog.turnEventsAfter.mockReset().mockImplementation(async () => {
			ac.abort();
			return full;
		});
		const res = await call("?messageId=m", {}, ac.signal);
		await res.text();
		// One full batch was read; the loop did not ask for the next.
		expect(turnLog.turnEventsAfter).toHaveBeenCalledTimes(1);
	});
});
