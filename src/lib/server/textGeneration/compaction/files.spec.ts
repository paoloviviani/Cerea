import { beforeAll, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { createHash } from "node:crypto";
import { collections, ready } from "#lib/server/database.ts";
import type { Message } from "#lib/types/Message.ts";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import { buildImageRefResolver } from "../mcp/fileRefs";
import { storeDeliverable, withholdDeliverable } from "#lib/server/execution/deliverables.ts";
import { APP_EDIT_TOOL } from "#lib/utils/appEditTool.ts";
import type { TextGenerationContext } from "../types";
import { attachedFiles, withoutCoveredFiles } from "./index";

const state = vi.hoisted(() => ({ kind: "browser" }));
vi.mock("#lib/server/codeExecution/backend.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("#lib/server/codeExecution/backend.ts")>()),
	executionBackend: () => ({ kind: state.kind }),
}));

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

describe("the paths a summary lists", () => {
	it("are those of what a server sandbox holds", async () => {
		const conversationId = new ObjectId();
		const sha256 = createHash("sha256").update("old").digest("hex");
		await collections.blobStore.put(
			"files",
			{
				filename: `${conversationId}-${sha256}`,
				metadata: { conversation: conversationId.toString(), mime: "text/csv" },
			},
			Buffer.from("old")
		);
		const messages: Message[] = [
			{
				id: "u1",
				from: "user",
				content: "q",
				createdAt: new Date(Date.now() - 60_000),
				files: [{ type: "hash", name: "data.csv", value: sha256, mime: "text/csv" }],
			},
		];
		const conv = { _id: conversationId, messages };
		await collections.conversations.insertOne({
			...conv,
			title: "t",
			model: "m",
			createdAt: new Date(),
			updatedAt: new Date(),
			sessionId: "s",
		} as never);
		// The attachment's newer version is withheld, so the sandbox holds nothing under its name.
		await storeDeliverable({
			conversationId,
			name: "data.csv",
			mime: "text/csv",
			bytes: Buffer.from("saved"),
			tool: APP_EDIT_TOOL,
			author: "user",
		});
		await withholdDeliverable(conversationId, createHash("sha256").update("saved").digest("hex"), {
			rule: "r",
		});
		const ctx = { conv } as unknown as TextGenerationContext;

		state.kind = "browser";
		expect(await attachedFiles(ctx, messages, [])).toEqual([
			"data.csv (sandbox: /mnt/data/data.csv)",
		]);
		state.kind = "server";
		expect(await attachedFiles(ctx, messages, [])).toEqual(["data.csv"]);
	});
});
