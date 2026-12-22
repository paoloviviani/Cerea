import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
	filesWatch: vi.fn(async () => ({ watchId: "w1" })),
	filesUnwatch: vi.fn(async () => undefined),
	noticeListener: undefined as undefined | ((n: unknown) => void),
	unsubscribeNotices: vi.fn(),
	unsubscribeConnection: vi.fn(),
}));

vi.mock("#lib/server/code/machines.ts", () => ({
	MachineLink: class {
		filesWatch = m.filesWatch;
		filesUnwatch = m.filesUnwatch;
	},
	subscribeWorkspaceNotices: (_d: string, _w: string, fn: (n: unknown) => void) => {
		m.noticeListener = fn;
		return m.unsubscribeNotices;
	},
	subscribeDeviceConnection: () => m.unsubscribeConnection,
}));
vi.mock("#lib/server/codeDevices.ts", () => ({
	requireCodeAgents: vi.fn(async () => undefined),
	getPairedDevice: vi.fn(async () => ({
		_id: "dev1",
		policy: {},
		machine: { capabilities: { fileWatch: true } },
	})),
}));
vi.mock("#lib/server/codeEnabled.ts", () => ({ codeFilesEnabled: () => true }));
vi.mock("#lib/server/code/audit.ts", () => ({ recordCodeAudit: vi.fn() }));
vi.mock("#lib/server/logger.ts", () => ({
	logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { GET } from "./+server.ts";

describe("files-events stream (bytes)", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("sends ready, relays a change, renews with a comment, and releases the lease on close", async () => {
		vi.useFakeTimers();
		const ac = new AbortController();
		const request = new Request("http://x/files-events?device=dev1&path=a", {
			signal: ac.signal,
		});
		const res = (await GET({
			params: { id: "ws1" },
			locals: {},
			url: new URL(request.url),
			request,
		} as never)) as Response;
		expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
		const text = res.text();
		m.noticeListener?.({ kind: "files.changed", paths: ["a"] });
		await vi.advanceTimersByTimeAsync(20_000);
		ac.abort();
		expect(await text).toBe(
			'event: ready\ndata: {"ttlSeconds":60}\n\n' +
				'event: changed\ndata: {"paths":["a"],"overflow":false}\n\n' +
				": renew\n\n"
		);
		expect(m.unsubscribeNotices).toHaveBeenCalledTimes(1);
		expect(m.unsubscribeConnection).toHaveBeenCalledTimes(1);
		expect(m.filesUnwatch).toHaveBeenCalledWith({ watchId: "w1" });
	});
});
