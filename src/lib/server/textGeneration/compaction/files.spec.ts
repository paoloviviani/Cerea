import { beforeAll, describe, expect, it } from "vitest";
import { ready } from "#lib/server/database.ts";
import type { Message } from "#lib/types/Message.ts";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import { buildImageRefResolver } from "../mcp/fileRefs";
import { withoutCoveredFiles } from "./index";

// The modules under test reach the database, which must be up before the worker ends.
beforeAll(async () => {
	await ready;
}, 30000);

const file = (name: string, mime: string) => ({
	type: "hash" as const,
	name,
	mime,
	value: name,
});

const stored: Message[] = [
	{
		id: "u1",
		from: "user",
		content: "q",
		files: [file("one.png", "image/png"), file("a.pdf", "application/pdf")],
	},
	{ id: "a1", from: "assistant", content: "a", compaction: { summary: "s", at: 1 } },
	{ id: "u2", from: "user", content: "q", files: [file("two.png", "image/png")] },
];

describe("files of covered messages", () => {
	it("are not loaded again, except pictures, and only theirs", () => {
		expect(withoutCoveredFiles(stored).map((m) => m.files?.length ?? 0)).toEqual([1, 0, 1]);
		expect(stored[0].files).toHaveLength(2);
	});

	it("leaves every picture to the tools, under its number", () => {
		const processed: EndpointMessage[] = withoutCoveredFiles(stored).map((m) => ({
			...m,
			files: m.files?.map((f) => ({ ...f, type: "base64" as const, value: "Ynl0ZXM=" })),
		}));
		const resolve = buildImageRefResolver(processed);
		expect(resolve?.("image_1")?.name).toBe("one.png");
		expect(resolve?.("image_2")?.name).toBe("two.png");
	});
});
