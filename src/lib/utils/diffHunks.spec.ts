import { describe, expect, it } from "vitest";
import { applyReverts, computeHunks, pairKey, quoteBlock, splitLines } from "./diffHunks";

const OLD = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"].join("\n") + "\n";
const NEW = ["a", "B", "c", "d", "e", "f", "g", "h", "i", "j", "k", "L", "m"].join("\n") + "\n";

describe("computeHunks", () => {
	it("splits distant changes into hunks with line numbers and context", () => {
		const hunks = computeHunks(OLD, NEW);
		expect(hunks).toHaveLength(2);
		expect(hunks[0]).toMatchObject({
			index: 0,
			newStart: 2,
			newEnd: 2,
			oldStart: 2,
			added: 1,
			removed: 1,
		});
		expect(hunks[1]).toMatchObject({ index: 1, newStart: 12, newEnd: 13, added: 2, removed: 1 });
		expect(hunks[0].lines.map((l) => l.type)).toEqual([
			"context",
			"del",
			"add",
			"context",
			"context",
			"context",
		]);
	});

	it("is empty when only the trailing newline differs or nothing changed", () => {
		expect(computeHunks("a\n", "a\n")).toEqual([]);
		expect(computeHunks("a", "a\n")).toEqual([]);
	});

	it("treats an empty side as all added or all removed", () => {
		const added = computeHunks("", "x\ny\n");
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({ added: 2, removed: 0, newStart: 1, newEnd: 2 });
		const removed = computeHunks("x\ny\n", "");
		expect(removed[0]).toMatchObject({ added: 0, removed: 2 });
	});

	it("places a pure deletion after the line before it", () => {
		const [hunk] = computeHunks("a\nb\nc\n", "a\nc\n");
		expect(hunk).toMatchObject({
			newStart: 1,
			newEnd: 1,
			oldStart: 2,
			oldEnd: 2,
			removed: 1,
			added: 0,
		});
	});
});

describe("hunk keys", () => {
	it("are stable for the same change and differ for a different one", () => {
		const a = computeHunks(OLD, NEW);
		const again = computeHunks(OLD, NEW);
		expect(a.map((h) => h.key)).toEqual(again.map((h) => h.key));
		expect(new Set(a.map((h) => h.key)).size).toBe(2);
		// Same place, different new text: not the same hunk.
		const other = computeHunks(OLD, NEW.replace("B", "BEE"));
		expect(other[0].key).not.toBe(a[0].key);
		// The untouched hunk keeps its key.
		expect(other[1].key).toBe(a[1].key);
	});
});

describe("applyReverts", () => {
	it("reverts one hunk and keeps the other", () => {
		expect(applyReverts(OLD, NEW, new Set([0]))).toBe(
			["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "L", "m"].join("\n") + "\n"
		);
		expect(applyReverts(OLD, NEW, new Set([1]))).toBe(
			["a", "B", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"].join("\n") + "\n"
		);
	});

	it("gives back the old text exactly when every hunk is reverted, and the new with none", () => {
		expect(applyReverts(OLD, NEW, new Set([0, 1]))).toBe(OLD);
		expect(applyReverts(OLD, NEW, new Set())).toBe(NEW);
		// An old file with no trailing newline comes back without one.
		expect(applyReverts("a\nb", "a\nB\n", new Set([0]))).toBe("a\nb");
	});

	it("keeps the new file's ending on a partial revert and handles CRLF lines", () => {
		const before = "one\r\ntwo\r\nthree\r\n";
		const after = "one\r\nTWO\r\nthree\r\nfour\r\n";
		expect(applyReverts(before, after, new Set([0]))).toBe("one\r\ntwo\r\nthree\r\nfour\r\n");
	});
});

describe("helpers", () => {
	it("splitLines ignores a trailing newline", () => {
		expect(splitLines("a\nb\n")).toEqual(["a", "b"]);
		expect(splitLines("")).toEqual([]);
	});
	it("pairKey tells different changes apart", () => {
		expect(pairKey("a", "b")).toBe(pairKey("a", "b"));
		expect(pairKey("a", "b")).not.toBe(pairKey("a", "c"));
	});
	it("quoteBlock names the file and range and fences longer than the text's backticks", () => {
		expect(quoteBlock("src/a.ts", 3, 3, "x\n")).toBe("`src/a.ts:3`\n```\nx\n```\n\n");
		expect(quoteBlock("a.md", 1, 4, "use ``` here", "added in this turn")).toBe(
			"`a.md:1-4` (added in this turn)\n````\nuse ``` here\n````\n\n"
		);
	});
});
