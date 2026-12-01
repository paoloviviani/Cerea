import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { MessageFile } from "$lib/types/Message";
import type { MessageFileUpdate } from "$lib/types/MessageUpdate";
import { saveBrowserDownloads } from "./downloads";
import { createHash } from "node:crypto";

const conversationId = new ObjectId();
const b64 = (text: string) => Buffer.from(text).toString("base64");
const MB = 1024 * 1024;
const listed = (name: string, bytes: Buffer, mime = "text/plain") => ({
	name,
	mime,
	size: bytes.length,
	id: "a".repeat(32),
	sha256: createHash("sha256").update(bytes).digest("hex"),
});

function seams(options: { withheld?: boolean; attachFails?: boolean } = {}) {
	const attach = vi.fn(
		async (
			file: { name: string; type: string },
			_bytes: ArrayBuffer,
			_owner?: string,
			_token?: string,
			_tag?: unknown,
			_opts?: unknown
		): Promise<MessageFile> => {
			if (options.attachFails) throw new Error("gateway down");
			return {
				type: "hash",
				value: "sha-of-" + file.name,
				mime: file.type,
				name: file.name,
				...(options.withheld ? { withheld: { rule: "no-health-data", pipeline: "strict" } } : {}),
			};
		}
	);
	const files: MessageFileUpdate[] = [];
	return { attach, files, emitFile: (u: MessageFileUpdate) => void files.push(u) };
}

describe("saveBrowserDownloads (stored once, as an attachment)", () => {
	it("writes the attachment the way a user's is (token, no transcription) and lists it on the message", async () => {
		const s = seams();
		const [saved] = await saveBrowserDownloads(
			[{ name: "report.pdf", mime: "application/pdf", size: 5, base64: b64("%PDF-") }],
			{ conversationId, token: "user-token", attach: s.attach as never, emitFile: s.emitFile }
		);
		expect(s.attach).toHaveBeenCalledTimes(1);
		const call = s.attach.mock.calls[0];
		expect(call[2]).toBe(conversationId.toString());
		expect(call[3]).toBe("user-token");
		expect(call[5]).toEqual({ skipTranscription: true, maxBytes: 100 * MB });
		expect(s.files).toEqual([
			{ type: "file", name: "report.pdf", sha: "sha-of-report.pdf", mime: "application/pdf" },
		]);
		expect(saved).toMatchObject({ name: "report.pdf", size: 5, saved: true });
		expect(saved.note).toContain("file saved to this conversation: report.pdf");
	});

	it("never stores a second copy: there is one write per file", async () => {
		const s = seams();
		await saveBrowserDownloads(
			[
				{ name: "a.txt", mime: "text/plain", size: 1, base64: b64("a") },
				{ name: "b.txt", mime: "text/plain", size: 1, base64: b64("b") },
			],
			{ conversationId, attach: s.attach as never, emitFile: s.emitFile }
		);
		expect(s.attach).toHaveBeenCalledTimes(2);
		expect(s.files).toHaveLength(2);
	});

	it("keeps a withheld file withheld: listed with its mark, reported as withheld, never as saved", async () => {
		const s = seams({ withheld: true });
		const [saved] = await saveBrowserDownloads(
			[{ name: "results.pdf", mime: "application/pdf", size: 5, base64: b64("%PDF-") }],
			{ conversationId, attach: s.attach as never, emitFile: s.emitFile }
		);
		expect(s.files[0].withheld).toEqual({ rule: "no-health-data", pipeline: "strict" });
		expect(saved).toMatchObject({ name: "results.pdf", saved: false });
		expect(saved.note).toContain("withheld by the privacy rule 'no-health-data'");
		expect(saved.note).toContain("must not be read");
	});

	it("reports a file the runtime left out, without bytes", async () => {
		const s = seams();
		const [saved] = await saveBrowserDownloads(
			[{ name: "big.zip", mime: "application/zip", size: 99, skipped: "larger than the limit" }],
			{ conversationId, attach: s.attach as never }
		);
		expect(s.attach).not.toHaveBeenCalled();
		expect(saved).toMatchObject({ saved: false });
		expect(saved.note).toContain("larger than the limit");
	});

	it("pulls a listed file, one at a time, and stores it with the deployment's limit", async () => {
		const s = seams();
		const bytes = Buffer.alloc(3 * MB + 5, 1);
		const inMemory: number[] = [];
		let open = 0;
		let peak = 0;
		const pull = vi.fn(async () => {
			open += 1;
			peak = Math.max(peak, open);
			inMemory.push(bytes.length);
			return bytes;
		});
		const attach = vi.fn(async (...args: Parameters<typeof s.attach>) => {
			const out = await s.attach(...args);
			open -= 1;
			return out;
		});
		const out = await saveBrowserDownloads(
			[listed("a.bin", bytes), listed("b.bin", bytes)],
			{ conversationId, attach: attach as never, maxBytes: 7 * MB },
			pull
		);
		expect(out.map((f) => f.saved)).toEqual([true, true]);
		expect(pull).toHaveBeenCalledTimes(2);
		expect(peak).toBe(1);
		expect(s.attach.mock.calls[0][5]).toEqual({ skipTranscription: true, maxBytes: 7 * MB });
		// The buffer is handed over as it is: one copy of the file, not a copy of it.
		expect((s.attach.mock.calls[0][1] as ArrayBuffer).byteLength).toBe(bytes.length);
	});

	it("says how big a file is and what the limit is, before a byte is pulled", async () => {
		const s = seams();
		const pull = vi.fn();
		const [saved] = await saveBrowserDownloads(
			[
				{
					name: "huge.bin",
					mime: "application/octet-stream",
					size: 100 * MB + 1,
					id: "b".repeat(32),
					sha256: "0".repeat(64),
				},
			],
			{ conversationId, attach: s.attach as never },
			pull
		);
		expect(pull).not.toHaveBeenCalled();
		expect(s.attach).not.toHaveBeenCalled();
		expect(saved.saved).toBe(false);
		expect(saved.note).toContain("100.1 MB is over this deployment's 100 MB limit");
	});

	it("reports a file that did not arrive intact as not saved", async () => {
		const s = seams();
		const bytes = Buffer.from("abc");
		const pull = vi.fn(async () => {
			throw new Error("the file did not arrive intact (its sha256 is not the one listed)");
		});
		const [saved] = await saveBrowserDownloads(
			[listed("x.txt", bytes)],
			{ conversationId, attach: s.attach as never },
			pull
		);
		expect(s.attach).not.toHaveBeenCalled();
		expect(saved).toMatchObject({ saved: false });
		expect(saved.note).toContain("did not arrive intact");
	});

	it("an inline file from a runtime older than ADR 0133 is still stored, under the same limit", async () => {
		const s = seams();
		const huge = "A".repeat(Math.ceil((101 * MB * 4) / 3));
		const [over] = await saveBrowserDownloads(
			[{ name: "huge.bin", mime: "application/octet-stream", size: 101 * MB, base64: huge }],
			{ conversationId, attach: s.attach as never }
		);
		expect(s.attach).not.toHaveBeenCalled();
		expect(over.note).toContain("limit");
	});

	it("reports a failure as not saved", async () => {
		const s = seams({ attachFails: true });
		const [saved] = await saveBrowserDownloads(
			[{ name: "b.txt", mime: "text/plain", size: 1, base64: b64("b") }],
			{ conversationId, attach: s.attach as never, emitFile: s.emitFile }
		);
		expect(saved.saved).toBe(false);
		expect(saved.note).toContain("gateway down");
		expect(s.files).toEqual([]);
	});

	it("cleans a file name from the web", async () => {
		const s = seams();
		const [saved] = await saveBrowserDownloads(
			[{ name: "../../etc/passwd", mime: "text/plain", size: 1, base64: b64("x") }],
			{ conversationId, attach: s.attach as never }
		);
		expect(saved.name).toBe("passwd");
	});
});
