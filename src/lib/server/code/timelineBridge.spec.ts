/** A stream that fails to open must leave nothing listening. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Transcript } from "#lib/types/machineProtocol.ts";

const offs = vi.hoisted(() => ({ tree: vi.fn(), link: vi.fn() }));
const sync = vi.hoisted(() => vi.fn());
vi.mock("#lib/server/code/machines.ts", () => ({
	MachineLink: class {
		sessionChildren = async () => ({ sessions: [] });
		sessionSync = sync;
	},
	subscribeSessionTree: () => offs.tree,
	subscribeDeviceConnection: () => offs.link,
}));

const { openTimeline } = await import("./timelineBridge.ts");
const { revertMark } = await import("./reverted.ts");

const DEVICE = "a".repeat(24);
const snapshot: Transcript = {
	messages: [],
	permissions: [],
	status: "idle",
	usage: null,
	todos: [],
};
const open = (over: object = {}) =>
	openTimeline({
		locals: {} as App.Locals,
		device: { backends: [] } as never,
		deviceId: DEVICE,
		sessionId: "s",
		lastEventId: null,
		imageUrl: () => "",
		...over,
	});

beforeEach(() => {
	offs.tree.mockClear();
	offs.link.mockClear();
	sync.mockReset();
});

describe("openTimeline", () => {
	const closed = () => {
		expect(offs.tree).toHaveBeenCalledOnce();
		expect(offs.link).toHaveBeenCalledOnce();
	};

	it("unsubscribes when something after the sync throws", async () => {
		sync.mockResolvedValue({ epoch: "e", seq: 0, snapshot });
		const fail = () => {
			throw new Error("boom");
		};
		await expect(open({ onTranscript: fail })).rejects.toThrow("boom");
		closed();
	});

	it("unsubscribes when the caller's replay of a resume fails", async () => {
		sync
			.mockResolvedValueOnce({ epoch: "e", seq: 1, events: [] })
			.mockResolvedValueOnce({ epoch: "e", seq: 1, snapshot });
		await expect(
			open({
				lastEventId: `e:1:::${revertMark(DEVICE, "s")}`,
				onResume: async () => Promise.reject(new Error("boom")),
			})
		).rejects.toThrow("boom");
		closed();
	});

	it("keeps listening once open", async () => {
		sync.mockResolvedValue({ epoch: "e", seq: 0, snapshot });
		await open();
		expect(offs.tree).not.toHaveBeenCalled();
	});
});
