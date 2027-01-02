/**
 * What the chat's message rail shows (ChatRail.svelte): which messages get a
 * tick, and the text of a tick's preview.
 */

import { notTheUsers } from "#lib/utils/messageOrigin.ts";
import type { Message } from "#lib/types/Message.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";

/** Fewer ticks than this and there is nothing to jump around. */
export const RAIL_MIN_TICKS = 3;

/** How much of a message the preview looks at: far more than three lines. */
const EXCERPT_CHARS = 1000;
const LABEL_CHARS = 80;

/** Every message the user wrote, of the whole path. `wake` and `chat` are not their writing. */
export function railTickMessages(messages: Message[]): Message[] {
	return messages.filter((message) => message.from === "user" && !notTheUsers(message.origin));
}

/** The start of the text without its think blocks, reading no further than needed. */
function excerpt(content: string): string {
	let out = "";
	let at = 0;
	let cut = false;
	while (at < content.length && out.length < EXCERPT_CHARS) {
		const open = content.indexOf(THINK_OPEN, at);
		const end = open < 0 ? content.length : open;
		const stop = at + EXCERPT_CHARS - out.length;
		cut = stop < end;
		out += content.slice(at, Math.min(end, stop));
		if (open < 0) break;
		const close = content.indexOf(THINK_CLOSE, open);
		if (close < 0) break;
		at = close + THINK_CLOSE.length;
	}
	// A link or picture cut short would show its address, or a picture's data.
	return cut ? out.replace(/!?\[([^\]\n]*)\]\([^)\n]*$/, "$1") : out;
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** One line of prose without its Markdown marks. */
function inlineText(line: string): string {
	// What is in backticks is code: set aside, so that no mark in it is touched.
	const code: string[] = [];
	return (
		line
			.replace(/\0/g, "")
			.replace(/`+([^`]*)`+/g, (_, inner) => `\0${code.push(inner) - 1}\0`)
			.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
			// Emphasis marks go only in pairs that hug words, so that `2 * 3`,
			// `x ** 2`, `__init__` and `MPI_Isend` stay.
			.replace(/(?<![\w*])\*(?=[^\s*])([^*\n]*[^\s*])\*(?![\w*])/g, "$1")
			.replace(/(?<![\w*])\*\*(?=[^\s*])([^*\n]*[^\s*])\*\*(?![\w*])/g, "$1")
			// Underscores only around several words: one word is a name in code.
			.replace(/(?<![\w/])__(?=[^\s_])([^_\n]*\s[^_\n]*[^\s_])__(?![\w.])/g, "$1")
			.replace(/(?<![\w~])~~(?=[^\s~])([^~\n]*[^\s~])~~(?![\w~])/g, "$1")
			// eslint-disable-next-line no-control-regex
			.replace(/\0(\d+)\0/g, (_, i) => code[Number(i)])
	);
}

/** The rule under a table's header, or across the page. */
const isRule = (line: string) => line.includes("---") && /^[ \t\r:|-]*$/.test(line);

/** A message as one run of plain words. It works line by line, and none of its
 * patterns crosses a line, so it stays quick on any input. */
export function previewText(content: string): string {
	const lines = excerpt(content).split("\n");
	const words: string[] = [];
	let inCode = false;
	let inTable = false;
	lines.forEach((line, i) => {
		if (/^[ \t]*(?:```|~~~)/.test(line)) {
			inCode = !inCode;
		} else if (inCode) {
			words.push(line);
		} else if (!isRule(line)) {
			// A table's rows start with a pipe, or follow the header's rule.
			const next = lines[i + 1] ?? "";
			inTable =
				line.includes("|") &&
				(inTable || /^[ \t]*\|/.test(line) || (isRule(next) && next.includes("|")));
			const text = line.replace(/^[ \t]{0,3}(?:(?:#{1,6}|>|[-*+]|\d{1,9}[.)])[ \t]+)+/, "");
			words.push(inlineText(inTable ? text.replace(/\|/g, " ") : text));
		}
	});
	return collapse(words.join(" "));
}

/** The question of a tick: what the user typed, as they see it in the chat, or
 * else the names of its files. */
export function questionText(message: Message): string {
	return (
		collapse(message.content.slice(0, EXCERPT_CHARS)) ||
		(message.files ?? []).map((file) => file.name).join(", ")
	);
}

/** The question cut to the length of a button's label. */
export function labelText(question: string): string {
	return question.length > LABEL_CHARS ? `${question.slice(0, LABEL_CHARS).trimEnd()}…` : question;
}

/** The start of the answer to the message `id`: the first answer of its turn
 * that has words. Empty while there are none. */
export function answerText(messages: Message[], id: Message["id"]): string {
	const at = messages.findIndex((message) => message.id === id);
	if (at < 0) return "";
	for (let i = at + 1; i < messages.length && messages[i].from !== "user"; i++) {
		if (messages[i].from !== "assistant") continue;
		const text = previewText(messages[i].content);
		if (text) return text;
	}
	return "";
}

/** The last of `count` elements, in vertical order, whose top is at or above
 * `line`, or -1. Measures only a handful of them. */
export function lastAtOrAbove(count: number, topOf: (i: number) => number, line: number): number {
	let low = 0;
	let high = count;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (topOf(mid) <= line) low = mid + 1;
		else high = mid;
	}
	return low - 1;
}

/**
 * The tick of the turn being read, as an index into `ticks`. `drawn` are the ids
 * of the user messages on the page, in order, and `last` the index in it of the
 * last one at or above the reading line. With none there, it is the tick before
 * the first one drawn.
 */
export function currentTick(ticks: Message["id"][], drawn: Message["id"][], last: number): number {
	const tickOf = new Map(ticks.map((id, i) => [id, i]));
	for (let i = last; i >= 0; i--) {
		const tick = tickOf.get(drawn[i]);
		if (tick !== undefined) return tick;
	}
	for (const id of drawn) {
		const tick = tickOf.get(id);
		if (tick !== undefined) return Math.max(0, tick - 1);
	}
	return ticks.length - 1;
}
