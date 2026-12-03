/**
 * Hunks of a before/after pair, for the /code change review: where each
 * change sits, the context around it, and how to rebuild a file with some of
 * the hunks reverted. Pure: the alignment is `artifactDiff`'s `diffLines`,
 * the same one every diff in the app shows.
 *
 * A file is a list of lines; a trailing newline is presentation (as in
 * `diffLines`) and is carried separately, so a revert keeps the file's own
 * ending.
 */
import { diffLines, type DiffLine } from "./artifactDiff";

/** Lines of unchanged text shown around a hunk. */
export const CONTEXT_LINES = 3;

export interface HunkLine {
	type: "context" | "add" | "del";
	text: string;
	/** 1-based line number in the new file (context and add lines). */
	newLine?: number;
	/** 1-based line number in the old file (context and del lines). */
	oldLine?: number;
}

export interface Hunk {
	/** Stable within one before/after pair: the hunk's position among the changes. */
	index: number;
	/** Names the hunk across reloads and browsers: a hash of its position and changed lines. A
	 * different change, even at the same place, has a different key. */
	key: string;
	/** First and last changed line in the NEW file (1-based); a pure deletion
	 * sits between two lines and reports the line before it as both. */
	newStart: number;
	newEnd: number;
	oldStart: number;
	oldEnd: number;
	added: number;
	removed: number;
	/** The changed lines with up to CONTEXT_LINES of context either side. */
	lines: HunkLine[];
}

interface Aligned {
	lines: DiffLine[];
}

export function splitLines(text: string): string[] {
	if (text === "") return [];
	return text.replace(/\n$/, "").split("\n");
}

function align(oldText: string, newText: string): Aligned {
	if (oldText === "") return { lines: splitLines(newText).map((t) => ({ type: "add", text: t })) };
	if (newText === "") return { lines: splitLines(oldText).map((t) => ({ type: "del", text: t })) };
	return { lines: diffLines(oldText, newText) };
}

/** A change block in the aligned stream: lines[from, to) are all add/del. */
function changeBlocks(lines: DiffLine[]): Array<[number, number]> {
	const blocks: Array<[number, number]> = [];
	let i = 0;
	while (i < lines.length) {
		if (lines[i].type === "context") {
			i += 1;
			continue;
		}
		let j = i;
		while (j < lines.length && lines[j].type !== "context") j += 1;
		blocks.push([i, j]);
		i = j;
	}
	return blocks;
}

/** The hunks of `oldText` → `newText`, in file order. Changes closer than
 * twice the context are separate hunks, so each can be reverted alone. */
export function computeHunks(oldText: string, newText: string): Hunk[] {
	const { lines } = align(oldText, newText);
	const numbered: HunkLine[] = [];
	let o = 0;
	let n = 0;
	for (const line of lines) {
		if (line.type === "context") {
			o += 1;
			n += 1;
			numbered.push({ ...line, oldLine: o, newLine: n });
		} else if (line.type === "add") {
			n += 1;
			numbered.push({ ...line, newLine: n });
		} else {
			o += 1;
			numbered.push({ ...line, oldLine: o });
		}
	}
	return changeBlocks(lines).map(([from, to], index) => {
		const slice = numbered.slice(from, to);
		const adds = slice.filter((l) => l.type === "add");
		const dels = slice.filter((l) => l.type === "del");
		const before = numbered.slice(Math.max(0, from - CONTEXT_LINES), from);
		const after = numbered.slice(to, to + CONTEXT_LINES);
		const newFirst = adds[0]?.newLine ?? before.at(-1)?.newLine ?? 0;
		const newLast = adds.at(-1)?.newLine ?? newFirst;
		const oldFirst = dels[0]?.oldLine ?? before.at(-1)?.oldLine ?? 0;
		const oldLast = dels.at(-1)?.oldLine ?? oldFirst;
		return {
			index,
			key: hashText(
				`${oldFirst}:${newFirst}\u0000${slice.map((l) => (l.type === "add" ? "+" : "-") + l.text).join("\n")}`
			),
			newStart: newFirst,
			newEnd: newLast,
			oldStart: oldFirst,
			oldEnd: oldLast,
			added: adds.length,
			removed: dels.length,
			lines: [...before, ...slice, ...after],
		};
	});
}

/**
 * The file as it stands when the hunks in `reverted` are put back to their
 * old text and the others keep the new one. With every hunk reverted that is
 * exactly `oldText`; with none, exactly `newText`.
 */
export function applyReverts(
	oldText: string,
	newText: string,
	reverted: ReadonlySet<number>
): string {
	if (reverted.size === 0) return newText;
	const { lines } = align(oldText, newText);
	const blocks = changeBlocks(lines);
	if (blocks.every((_, i) => reverted.has(i))) return oldText;
	const out: string[] = [];
	let block = 0;
	let i = 0;
	while (i < lines.length) {
		if (lines[i].type === "context") {
			out.push(lines[i].text);
			i += 1;
			continue;
		}
		const [, to] = blocks[block];
		const undo = reverted.has(block);
		for (; i < to; i += 1) {
			const line = lines[i];
			if (undo ? line.type === "del" : line.type === "add") out.push(line.text);
		}
		block += 1;
	}
	if (out.length === 0) return "";
	return out.join("\n") + (newText.endsWith("\n") ? "\n" : "");
}

/** A short stable hash (FNV-1a) of a text. */
export function hashText(text: string): string {
	let h = 0x811c9dc5;
	for (const ch of text) {
		h ^= ch.codePointAt(0) ?? 0;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(36);
}

/** A short stable hash of a before/after pair, to tell whether stored review
 * marks still describe the same change. */
export function pairKey(oldText: string, newText: string): string {
	return hashText(`${oldText}\u0000${newText}`);
}

/** The text `Ask about this` puts in the composer: the file and line range, then
 * the lines as a fenced block (a fence longer than any backtick run inside). The
 * message ends with a blank line, so the question follows. */
export function quoteBlock(
	path: string,
	from: number,
	to: number,
	text: string,
	note?: string
): string {
	const range = from === to ? `${from}` : `${from}-${to}`;
	let longest = 2;
	for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
	const fence = "`".repeat(longest + 1);
	const head = `\`${path}:${range}\`${note ? ` (${note})` : ""}`;
	return `${head}\n${fence}\n${text.replace(/\n$/, "")}\n${fence}\n\n`;
}
