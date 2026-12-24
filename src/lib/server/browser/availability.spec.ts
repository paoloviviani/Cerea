import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

const ids = vi.hoisted(() => ({ old: "0".repeat(23) + "1", current: "0".repeat(23) + "2" }));

vi.mock("#lib/server/mcp/local.ts", async () => {
	const { ObjectId } = await import("mongodb");
	return {
		localDevicesOf: async () => [
			{ _id: new ObjectId(ids.old), name: "Old" },
			{ _id: new ObjectId(ids.current), name: "Current" },
		],
		serversOf: async (device: { name: string }) => ({
			live: true,
			servers: [
				{
					name: "cerea-playwright",
					state: "ready",
					description:
						device.name === "Old"
							? "Playwright MCP (managed by 'galopin browser'); the browser runs without a window"
							: "Playwright MCP in the Cerea desktop app",
				},
			],
		}),
	};
});
vi.mock("./settings", () => ({ browserEnabled: () => true }));
vi.mock("#lib/server/codeEnabled.ts", () => ({
	localConnectorsEnabled: () => true,
	localConnectorsAccessFor: async () => "ok",
}));
vi.mock("#lib/server/code/machines.ts", () => ({ isMachineOnline: () => true }));

const { browseMachinesFor } = await import("./availability");

describe("browseMachinesFor", () => {
	it("marks a browser with no window, as a galopin not yet updated describes its own", async () => {
		expect(await browseMachinesFor({ user: { _id: new ObjectId() } } as App.Locals)).toEqual([
			{ id: ids.old, name: "Old", headless: true },
			{ id: ids.current, name: "Current" },
		]);
	});
});
