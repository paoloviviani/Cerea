import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/paths", () => ({ base: "/chat" }));
const recordRunFiles = vi.fn();
const noteLiveRunFiles = vi.fn();
vi.mock("$lib/utils/execution/runFiles", () => ({
	recordRunFiles: (...a: unknown[]) => recordRunFiles(...a),
	noteLiveRunFiles: (...a: unknown[]) => noteLiveRunFiles(...a),
}));
const add = vi.fn();
vi.mock("$lib/stores/runFiles.svelte", () => ({
	runFiles: { add: (...a: unknown[]) => add(...a) },
}));

import { saveEditedDocx } from "./docxEdit";

const bytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);

describe("saveEditedDocx", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		recordRunFiles.mockReset();
		noteLiveRunFiles.mockReset();
		add.mockReset();
	});

	it("uploads under the file's own name, then records it on the message", async () => {
		const seen: { url: string; name: string }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: { body: FormData }) => {
				seen.push({ url, name: (init.body.get("file") as File).name });
				return new Response(
					JSON.stringify({ files: [{ name: "report.docx", size: 7, sha256: "a".repeat(64) }] }),
					{ status: 200 }
				);
			})
		);
		const update = { type: "x" };
		recordRunFiles.mockResolvedValue(update);
		const ref = await saveEditedDocx({
			conversationId: "c1",
			messageId: "m1",
			name: "report.docx",
			bytes,
		});
		expect(ref.name).toBe("report.docx");
		expect(seen).toEqual([
			{ url: "/chat/conversation/c1/code-execution/output", name: "report.docx" },
		]);
		expect(recordRunFiles).toHaveBeenCalledOnce();
		expect(add).toHaveBeenCalledWith("m1", update);
	});

	it("keeps the new version visible when the record is refused", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ files: [{ name: "r.docx", size: 7, sha256: "b".repeat(64) }] }),
						{
							status: 200,
						}
					)
			)
		);
		recordRunFiles.mockResolvedValue(undefined);
		await saveEditedDocx({ conversationId: "c1", messageId: "m1", name: "r.docx", bytes });
		expect(noteLiveRunFiles).toHaveBeenCalledOnce();
		expect(add).not.toHaveBeenCalled();
	});

	it("fails when the upload fails, so the editor keeps the changes", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("no", { status: 500 }))
		);
		await expect(
			saveEditedDocx({ conversationId: "c1", messageId: "m1", name: "r.docx", bytes })
		).rejects.toThrow();
	});
});
