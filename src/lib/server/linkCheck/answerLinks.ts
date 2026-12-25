/**
 * The links the chat page draws in an answer, read by one linear pass: lexing the Markdown takes
 * superlinear time on hostile text. It need not agree with the page in every case: where they
 * differ, a mark must at worst be lost. `answerLinks.spec.ts` compares the two.
 */
import { splitArtifactSegments } from "#lib/utils/artifacts.ts";
import { chipUrl, linkKey } from "#lib/utils/linkKey.ts";
import { stripThink } from "#lib/utils/stripThink.ts";

const MAX_CONTENT = 500_000;
/** `splitArtifactSegments` takes quadratic time in unclosed opening tags. */
const MAX_ARTIFACT_TAGS = 200;

const FENCE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/;
const FENCE_END = /^[ \t>]*(`{3,}|~{3,})[ \t\r]*$/;

/** Without inline code spans: a run of backticks closes at the next run of the same length. */
function withoutSpans(paragraph: string): string {
	const runs = [...paragraph.matchAll(/`+/g)];
	const byLength = new Map<number, { at: number[]; next: number }>();
	runs.forEach((run, i) => {
		const same = byLength.get(run[0].length) ?? { at: [], next: 0 };
		same.at.push(i);
		byLength.set(run[0].length, same);
	});
	let out = "";
	let copied = 0;
	for (let i = 0; i < runs.length; i += 1) {
		const same = byLength.get(runs[i][0].length);
		if (!same || paragraph[runs[i].index - 1] === "\\") continue;
		while (same.next < same.at.length && same.at[same.next] <= i) same.next += 1;
		const close = same.at[same.next];
		if (close === undefined) continue;
		out += `${paragraph.slice(copied, runs[i].index)} `;
		copied = runs[close].index + runs[close][0].length;
		i = close;
	}
	return out + paragraph.slice(copied);
}

function withoutCode(text: string): string {
	let fence = "";
	const lines = text.split("\n").map((line) => {
		if (fence) {
			const end = FENCE_END.exec(line)?.[1];
			if (end?.startsWith(fence)) fence = "";
			return "";
		}
		const open = FENCE.exec(line);
		// Backticks further on the line make it an inline span, not a fence.
		if (!open || (open[1][0] === "`" && line.includes("`", open[0].length))) return line;
		fence = open[1];
		return "";
	});
	return lines
		.join("\n")
		.split(/\n[ \t\r]*\n/)
		.map(withoutSpans)
		.join("\n\n");
}

/** Where the `]` of each image's label stands. */
function imageLabelEnds(text: string): Set<number> {
	const open: boolean[] = [];
	const ends = new Set<number>();
	for (const { 0: char, index } of text.matchAll(/[[\]]/g)) {
		if (text[index - 1] === "\\") continue;
		if (char === "[") open.push(text[index - 1] === "!");
		else if (open.pop()) ends.add(index);
	}
	return ends;
}

/** The end of a Markdown target: balanced brackets, no blank. */
function targetEnd(text: string, from: number): number {
	let depth = 0;
	let at = from;
	for (; at < text.length && !/\s/.test(text[at]); at += 1) {
		if (text[at] === "(") depth += 1;
		else if (text[at] === ")" && --depth < 0) break;
	}
	return at;
}

/** `label`: stop at `](` too. Reading past it would read the rest of the run once per link. */
function runEnd(text: string, from: number, stop: RegExp, label = false): number {
	let at = from;
	while (at < text.length && !stop.test(text[at]) && !(label && text.startsWith("](", at))) {
		at += 1;
	}
	return at;
}

/** Where a bare address ends, by GFM's rules: not at punctuation, an extra `)` or an entity. */
function trimmedEnd(url: string): number {
	let opened = 0;
	let closed = 0;
	for (const char of url) {
		if (char === "(") opened += 1;
		else if (char === ")") closed += 1;
	}
	let end = url.length;
	while (end > 0) {
		const char = url[end - 1];
		if (char === ";") {
			let at = end - 2;
			while (at >= 0 && /[a-z0-9]/i.test(url[at])) at -= 1;
			end = url[at] === "&" && at < end - 2 ? at : end - 1;
		} else if ("?!.,:*_'\"~".includes(char)) end -= 1;
		else if (char === ")" && closed > opened) {
			closed -= 1;
			end -= 1;
		} else break;
	}
	return end;
}

/**
 * A bare address as far as its first character beyond ASCII: text glued to it, such as `»` or `。`,
 * is drawn as part of the link. Not where an accented, Greek or Cyrillic letter stands there, nor
 * where that would leave a path or a parameter without its value: those belong to the address.
 */
function unglued(href: string): string | undefined {
	const at = href.search(/[\u0080-\uffff]/);
	if (at < 0 || /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u.test(href.slice(at))) {
		return undefined;
	}
	const cut = href.slice(0, at);
	const kept = cut.slice(0, trimmedEnd(cut));
	// Before trimming, for a `_`.
	const open =
		/[=\-_]$/.test(cut) || (kept.endsWith("/") && !/^(?:https?:\/\/)?[^/?#]+\/$/i.test(kept));
	return open ? undefined : kept;
}

function scan(prose: string, keys: Set<string>, interrupted: boolean, cuts?: Map<string, string>) {
	const images = imageLabelEnds(prose);
	const starts = /https?:\/\/|www\./gi;
	for (let match = starts.exec(prose); match; match = starts.exec(prose)) {
		const at = match.index;
		const before = prose.slice(Math.max(0, at - 200), at);
		const line = before.slice(before.lastIndexOf("\n") + 1);
		const inline = /\]\([ \t\n]{0,4}<?$/.exec(before);
		const definition = /^ {0,3}\[[^\]]*\]:[ \t]*<?$/.test(line);
		const angle = prose[at - 1] === "<";
		let end: number;
		let href: string;
		let short: string | undefined;
		/** A link that stops where an interrupted answer does may be half of one. */
		let cut = false;
		if (inline || definition) {
			end = angle ? runEnd(prose, at, /[>\n]/) : targetEnd(prose, at);
			cut = end === prose.length;
			// Markdown's backslash escapes.
			href = prose.slice(at, end).replace(/\\([!-/:-@[-`{-~])/g, "$1");
			if (inline && images.has(at - inline[0].length)) href = "";
		} else {
			const stop = angle ? /[\s<>]/ : line.startsWith("|") ? /[\s<|]/ : /[\s<]/;
			end = runEnd(prose, at, stop, true);
			// `[https://a](https://b)`: a link's label is not a link of its own.
			const label = prose.startsWith("](", end);
			const complete = angle && prose[end] === ">";
			cut = !complete && end === prose.length;
			href = label ? "" : prose.slice(at, end);
			if (!complete) {
				href = href.slice(0, trimmedEnd(href));
				short = unglued(href);
			}
			if (/^www\./i.test(href)) href = `http://${href}`;
			if (short && /^www\./i.test(short)) short = `http://${short}`;
		}
		starts.lastIndex = Math.max(end, at + match[0].length);
		const key = interrupted && cut ? null : linkKey(href);
		if (key) keys.add(key);
		const other = key && short ? linkKey(short) : null;
		if (key && other && other !== key) cuts?.set(key, other);
	}
}

/**
 * The links of an answer, as `linkKey` forms; `undefined` when the answer is too large to read.
 * `interrupted`: the answer was stopped or cut. `cuts` takes, by key, the other key a bare link may
 * stand for when text is glued to it.
 */
export function answerLinks(
	content: string,
	interrupted = false,
	cuts?: Map<string, string>
): string[] | undefined {
	if (!/https?:\/\/|www\./i.test(content)) return [];
	if (content.length > MAX_CONTENT) return undefined;
	if (content.split(/<artifact/i, MAX_ARTIFACT_TAGS + 2).length > MAX_ARTIFACT_TAGS + 1) {
		return undefined;
	}
	const segments = splitArtifactSegments(stripThink(content));
	const prose = withoutCode(
		segments.map((segment) => (segment.type === "text" ? segment.content : "")).join("\n\n")
	);
	const keys = new Set<string>();
	// The page draws `【https://…】` as a source chip.
	const rest = prose.replace(/【([^【】\n]*)】/g, (_, inner: string) => {
		const url = chipUrl(inner);
		const key = url && linkKey(url);
		if (key) keys.add(key);
		return " ";
	});
	scan(rest, keys, interrupted && segments.at(-1)?.type !== "artifact", cuts);
	return [...keys];
}
