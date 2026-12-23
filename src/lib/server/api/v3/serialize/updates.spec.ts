import { describe, expect, it, vi } from "vitest";
import { logger } from "#lib/server/logger.ts";
import { MessageUpdateType, type MessageUpdate } from "#lib/types/MessageUpdate.ts";
import type { FileRefs } from "./files.ts";
import { publishUpdate } from "./updates.ts";
import { isWebSession } from "./web.ts";

describe("publishUpdate", () => {
	it("publishes a compaction, which the web and apps both show", async () => {
		const warn = vi.spyOn(logger, "warn");

		const published = await publishUpdate(
			{ type: MessageUpdateType.Compaction, status: "done", summary: "So far" },
			0,
			{} as FileRefs
		);

		expect(published).toMatchObject({
			type: "compaction",
			compaction: { status: "done", summary: "So far" },
		});
		expect(warn).not.toHaveBeenCalled();
	});

	it("says which tool call is Cerea's own", async () => {
		const update = {
			type: MessageUpdateType.Tool,
			subtype: "call",
			uuid: "u1",
			call: { name: "load_tools", parameters: {} },
			builtin: true,
		} as unknown as MessageUpdate;
		expect(await publishUpdate(update, 0, {} as FileRefs)).toMatchObject({
			tool: { builtin: true },
		});
	});

	it("publishes nothing of a kind it has no schema for, to the web either", async () => {
		for (const type of ["somethingNew", "constructor"]) {
			const update = { type, note: "x" } as unknown as MessageUpdate;
			expect(await publishUpdate(update, 0, {} as FileRefs, { web: true })).toBeNull();
		}
	});
});

describe("isWebSession", () => {
	it("needs the cookie's session to be named, not only an app's sign-in to be absent", () => {
		expect(isWebSession({ sessionId: "s" } as App.Locals)).toBe(false);
		expect(isWebSession({ sessionId: "s", webSession: true } as App.Locals)).toBe(true);
		const app = { id: "1", appName: "a", deviceName: "d" };
		expect(isWebSession({ webSession: true, appSignIn: app } as App.Locals)).toBe(false);
	});
});
