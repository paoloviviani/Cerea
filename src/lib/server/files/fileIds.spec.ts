import { describe, expect, it } from "vitest";
import {
	attachmentVersionId,
	conversationFileId,
	isFileId,
	isVersionId,
	outputVersionId,
	pastedFileId,
} from "./fileIds";

const CID = "507f1f77bcf86cd799439011";
const OTHER = "507f1f77bcf86cd799439012";

describe("file and version ids", () => {
	// Fixed values: nothing about the process (a restart, a deploy) may move an id a client holds.
	it("are the same in every process", () => {
		expect(conversationFileId(CID, "report.docx")).toMatchInlineSnapshot(
			`"file_WUc6QjZuqFNnkC6Gn_ns3ghA7yWVXiwn"`
		);
		expect(attachmentVersionId(CID, "m1", "report.docx", "a".repeat(64), 0)).toMatchInlineSnapshot(
			`"fver_3-ZMb7cY4w2VsTRxKCbkn73k2fONILuO"`
		);
		expect(outputVersionId("507f191e810c19729de860ea")).toBe("fver_507f191e810c19729de860ea");
	});

	it("are prefixed, URL-safe, bounded and recognised", () => {
		const file = conversationFileId(CID, "a/b ?#&.txt".repeat(500));
		const version = attachmentVersionId(CID, "m1", "x", "y", 0);
		expect(file).toMatch(/^file_[A-Za-z0-9_-]{32}$/);
		expect(version).toMatch(/^fver_[A-Za-z0-9_-]{32}$/);
		expect([isFileId(file), isVersionId(version), isVersionId(outputVersionId(CID))]).toEqual([
			true,
			true,
			true,
		]);
		expect([isFileId(version), isVersionId(file), isFileId("file_../x")]).toEqual([
			false,
			false,
			false,
		]);
	});

	it("differ between conversations, names, messages and duplicates", () => {
		expect(conversationFileId(CID, "a.txt")).not.toBe(conversationFileId(OTHER, "a.txt"));
		const base = attachmentVersionId(CID, "m1", "a.txt", "h", 0);
		for (const other of [
			attachmentVersionId(OTHER, "m1", "a.txt", "h", 0),
			attachmentVersionId(CID, "m2", "a.txt", "h", 0),
			attachmentVersionId(CID, "m1", "b.txt", "h", 0),
			attachmentVersionId(CID, "m1", "a.txt", "i", 0),
			attachmentVersionId(CID, "m1", "a.txt", "h", 1),
		]) {
			expect(other).not.toBe(base);
		}
	});

	it("keep case, Unicode form and unpaired surrogates apart", () => {
		const ids = ["a.txt", "A.txt", "é.txt", "e\u0301.txt", "\ud800.txt", "\udc00.txt"].map((name) =>
			conversationFileId(CID, name)
		);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

describe("pastedFileId", () => {
	it("is a file id that no name has, fixed by the chat, the message and the content", () => {
		const id = pastedFileId("c", "m", "k");
		expect(isFileId(id)).toBe(true);
		expect(pastedFileId("c", "m", "k")).toBe(id);
		expect(
			new Set([
				id,
				pastedFileId("d", "m", "k"),
				pastedFileId("c", "n", "k"),
				pastedFileId("c", "m", "l"),
				conversationFileId("c", "pasted-1.txt"),
			]).size
		).toBe(5);
	});
});
