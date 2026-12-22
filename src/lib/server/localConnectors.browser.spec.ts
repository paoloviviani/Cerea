/** The computer's browser row (ADR 0116, 0144): which engine, and ready / in use / not running. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const state = vi.hoisted(() => ({
	devices: [] as unknown[],
	servers: [] as Array<{ name: string; state: string }>,
	online: true,
}));
vi.mock("#lib/server/database.ts", () => ({
	collections: {
		users: { findOne: async () => null },
		codeDevices: {
			find: () => ({ sort: () => ({ toArray: async () => state.devices }) }),
		},
	},
}));
vi.mock("#lib/server/api/utils/requireAuth.ts", () => ({ requireAuth: vi.fn() }));
vi.mock("#lib/server/code/machines.ts", () => ({ isMachineOnline: () => state.online }));
vi.mock("#lib/server/codeEnabled.ts", () => ({ localConnectorsEnabled: () => true }));
vi.mock("#lib/server/mcp/local.ts", () => ({
	serversOf: async () => ({ servers: state.servers, live: true }),
	servesLocalConnectors: () => true,
}));

const { localMachineViews } = await import("./localConnectors");

function device(extra: Record<string, unknown> = {}) {
	return {
		_id: new ObjectId(),
		userId: new ObjectId(),
		name: "Studio",
		status: "paired",
		machine: { mode: "connectors" },
		createdAt: new Date(),
		...extra,
	};
}
const viewOf = async (d: unknown) => {
	state.devices = [d];
	const [view] = await localMachineViews(new ObjectId());
	return view;
};

beforeEach(() => {
	state.online = true;
	state.servers = [];
});

describe("a computer's browser state", () => {
	it("says which engine: Playwright, or the retired runtime an older galopin still has", async () => {
		state.servers = [{ name: "cerea-playwright", state: "ready" }];
		expect(await viewOf(device())).toMatchObject({ browser: "ready" });
		state.servers = [{ name: "cerea-browser", state: "ready" }];
		// Never "ready": the chat cannot use it until galopin replaces it (`galopin browser setup`).
		expect(await viewOf(device())).toMatchObject({ browser: "problem", browserRetired: true });
	});

	it("is in use while a task holds the lease, and ready again once it has lapsed", async () => {
		state.servers = [{ name: "cerea-playwright", state: "ready" }];
		const held = device({ browserLease: { holder: "pw:1", until: new Date(Date.now() + 30_000) } });
		expect((await viewOf(held)).browser).toBe("busy");
		const lapsed = device({
			browserLease: { holder: "pw:1", until: new Date(Date.now() - 1_000) },
		});
		expect((await viewOf(lapsed)).browser).toBe("ready");
	});

	it("is offline when the computer is, not responding when the browser is not ready, absent with none", async () => {
		state.servers = [{ name: "cerea-playwright", state: "ready" }];
		state.online = false;
		expect(await viewOf(device())).toMatchObject({
			browser: "offline",
		});
		state.online = true;
		state.servers = [{ name: "cerea-playwright", state: "error" }];
		expect((await viewOf(device())).browser).toBe("problem");
		state.servers = [];
		const none = await viewOf(device());
		expect(none.browser).toBeUndefined();
		expect(none.browserRetired).toBeUndefined();
	});

	it("never lists the browser as a connector", async () => {
		state.servers = [
			{ name: "cerea-playwright", state: "ready" },
			{ name: "notes", state: "ready" },
		];
		expect((await viewOf(device())).servers.map((s) => s.name)).toEqual(["notes"]);
	});
});

describe("the user's own browser, connected by the extension (ADR 0149)", () => {
	it("is marked as one, so the tab does not speak of galopin", async () => {
		state.servers = [{ name: "cerea-playwright", state: "ready" }];
		const machine = { mode: "connectors", capabilities: { browserPipe: true } };
		expect(await viewOf(device({ machine }))).toMatchObject({ extension: true, browser: "ready" });
		expect((await viewOf(device())).extension).toBeUndefined();
	});
});
