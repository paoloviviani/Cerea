import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
import { codeAsks, refreshCodeAsks, useCodeAsks, watchCodeAsks } from "./codeAsks.svelte.ts";

const fake = vi.hoisted(() => ({
	pending: [] as string[],
	/** The streams open now, by session, and whether each was marked background. */
	open: new Map<string, boolean>(),
}));

vi.mock("#lib/codeApi.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/codeApi.ts")>()),
	listPendingApprovals: async () => ({
		permissions: fake.pending.map((id) => ({
			sessionId: id,
			sessionTitle: id,
			workspaceId: "w1",
			request: { id: `perm-${id}`, tool: "bash", patterns: [], always: [] },
		})),
		questions: [],
	}),
}));

vi.mock("#lib/codeAgentStream.ts", () => ({
	async *codeAgentStream(
		_device: string,
		session: string,
		signal: AbortSignal,
		options?: { background?: boolean }
	) {
		fake.open.set(session, options?.background === true);
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
		fake.open.delete(session);
		yield* [];
	},
}));

let hidden = false;
const show = (value: boolean) => {
	hidden = !value;
	document.dispatchEvent(new Event("visibilitychange"));
};
let release: () => void;

beforeEach(async () => {
	Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
	hidden = false;
	fake.pending = Array.from({ length: 10 }, (_, i) => `s${i}`);
	fake.open.clear();
	codeDeviceList.devices = [
		{ id: "d1", name: "Box", status: "paired", online: true },
	] as typeof codeDeviceList.devices;
	release = useCodeAsks();
	await refreshCodeAsks();
});

afterEach(() => {
	release();
	codeDeviceList.devices = [];
	Reflect.deleteProperty(document, "hidden");
});

describe("the streams of waiting sessions", () => {
	it("are at most two of ten, each marked as followed out of sight", async () => {
		expect(codeAsks.items).toHaveLength(10);
		await vi.waitFor(() => expect(fake.open.size).toBe(2));
		expect([...fake.open.values()]).toEqual([true, true]);
	});

	it("are none in a hidden tab, and come back when it is shown", async () => {
		await vi.waitFor(() => expect(fake.open.size).toBe(2));
		show(false);
		await vi.waitFor(() => expect(fake.open.size).toBe(0));
		show(true);
		await vi.waitFor(() => expect(fake.open.size).toBe(2));
	});

	it("never include a session whose stream the open view already reads", async () => {
		await vi.waitFor(() => expect(fake.open.size).toBe(2));
		let end = () => {};
		const view = watchCodeAsks(
			"d1",
			"s0",
			(async function* () {
				await new Promise<void>((resolve) => (end = resolve));
				yield* [];
			})()
		);
		const reading = view.next();
		await vi.waitFor(() => expect([...fake.open.keys()].sort()).toEqual(["s1", "s2"]));
		end();
		await reading;
	});
});
