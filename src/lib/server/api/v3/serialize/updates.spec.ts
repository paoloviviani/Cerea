import { describe, expect, it, vi } from "vitest";
import { logger } from "#lib/server/logger.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { FileRefs } from "./files.ts";
import { publishUpdate } from "./updates.ts";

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
});
