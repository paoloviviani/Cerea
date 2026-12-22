import { afterEach, describe, expect, it, vi } from "vitest";

const cursor = (rows: unknown[]) => ({ toArray: async () => rows });

vi.mock("#lib/server/database.ts", () => ({
	collections: {
		generations: { find: vi.fn(() => cursor([])), findOne: vi.fn(async () => null) },
		turnStates: { find: vi.fn(() => cursor([])) },
		conversations: { find: vi.fn(() => cursor([])) },
	},
}));
vi.mock("#lib/server/auth.ts", () => ({ authCondition: () => ({}) }));

import { GET } from "./+server.ts";

describe("generations live feed (bytes)", () => {
	afterEach(() => vi.useRealTimers());

	it("sends a sync frame each tick, then idle after 4 s with nothing running, and closes", async () => {
		vi.useFakeTimers();
		const request = new Request("http://x/api/v2/generations/live");
		const res = (await GET({
			locals: {},
			request,
			url: new URL(request.url),
		} as never)) as Response;
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		const text = res.text();
		await vi.advanceTimersByTimeAsync(4_500);
		const sync = 'event: sync\ndata: {"running":[],"ended":[],"parked":[]}\n\n';
		expect(await text).toBe(`${sync}${sync}${sync}event: idle\ndata: {}\n\n`);
	});

	it("answers 401 when the caller has no auth condition", async () => {
		vi.resetModules();
		vi.doMock("#lib/server/auth.ts", () => ({
			authCondition: () => {
				throw new Error("no");
			},
		}));
		const { GET: guarded } = await import("./+server.ts");
		const request = new Request("http://x/api/v2/generations/live");
		const res = (await guarded({
			locals: {},
			request,
			url: new URL(request.url),
		} as never)) as Response;
		expect(res.status).toBe(401);
	});
});
