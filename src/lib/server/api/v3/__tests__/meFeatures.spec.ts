/** `me.features`: one part that cannot be read does not take the whole answer with it. */
import { describe, expect, it, vi } from "vitest";

const unreadable = async () => {
	throw new Error("unreadable");
};
vi.mock("#lib/server/sharing/settings.ts", async (original) => ({
	...(await original<typeof import("#lib/server/sharing/settings.ts")>()),
	sharingEnabled: unreadable,
}));
vi.mock("#lib/server/imageGeneration.ts", async (original) => ({
	...(await original<typeof import("#lib/server/imageGeneration.ts")>()),
	resolveImageModel: unreadable,
}));
vi.mock("#lib/server/transcription.ts", async (original) => ({
	...(await original<typeof import("#lib/server/transcription.ts")>()),
	resolveTranscriptionModel: unreadable,
	resolveLiveTranscriptionModel: unreadable,
}));
vi.mock("#lib/server/codeEnabled.ts", async (original) => ({
	...(await original<typeof import("#lib/server/codeEnabled.ts")>()),
	codeAgentsAllowedFor: async () => true,
	consoleAllowedFor: unreadable,
}));
const ownModels = vi.hoisted(() => ({ allowed: async () => true }));
vi.mock("#lib/server/code/ownModels.ts", async (original) => ({
	...(await original<typeof import("#lib/server/code/ownModels.ts")>()),
	ownModelsAllowed: () => ownModels.allowed(),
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
const { knowledgeEnabled } = await import("#lib/server/knowledgeEnabled.ts");

describe("apiFeatures", () => {
	it("reports what it could not read as off, and the rest as it is", async () => {
		const features = await apiFeatures({ sessionId: "s", token: "t" } as App.Locals);

		expect(features).toMatchObject({
			artifactSharing: false,
			imageGeneration: false,
			transcription: false,
			agents: true,
			knowledge: knowledgeEnabled(),
			slidesPptx: false,
			tableXlsx: true,
		});
	});

	it("says whether agents may use models outside Pystino, and no when it cannot be read", async () => {
		const said = async () =>
			(await apiFeatures({ sessionId: "s", token: "t" } as App.Locals)).agentOwnModels;
		expect(await said()).toBe(true);
		ownModels.allowed = async () => false;
		expect(await said()).toBe(false);
		ownModels.allowed = unreadable;
		expect(await said()).toBe(false);
	});
});
