/** `me.features`: one part that cannot be read does not take the whole answer with it. */
import { describe, expect, it, vi } from "vitest";

vi.mock("#lib/server/featureFlags.ts", () => ({
	featureFlagsFor: async () => {
		throw new Error("no settings");
	},
}));
vi.mock("#lib/server/documents/client.ts", async (original) => ({
	...(await original<typeof import("#lib/server/documents/client.ts")>()),
	canCreateFormat: async (format: string) => {
		if (format === "pptx") throw new Error("no capabilities");
		return true;
	},
}));

const database = await import("#lib/server/database.ts");
await database.ready;
const { apiFeatures } = await import("../me.ts");

describe("apiFeatures", () => {
	it("reports what it could not read as off, and the rest as it is", async () => {
		const features = await apiFeatures({ sessionId: "s" } as App.Locals);

		expect(features).toMatchObject({
			knowledge: false,
			agents: false,
			slidesPptx: false,
			tableXlsx: true,
		});
	});
});
