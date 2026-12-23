/**
 * The typed parts of a reply (text, reasoning, artifact), parsed from text that arrives in pieces.
 * The result is the same however the text is cut, and the same as the web interface makes of the
 * whole text: think blocks first (`thinkTags.ts`), then artifact blocks in what is left
 * (`splitArtifactSegments`). Only what a later piece could still change is held back.
 *
 * The work is linear in the text, whatever it holds and however it is cut: a character is read
 * once, and what is held back is never scanned again. Do not match a pattern against text that
 * grows.
 */
import {
	buildOperation,
	parseAttributes,
	parseUpdatePairs,
	updatePairReader,
	type ArtifactKind,
	type ArtifactUpdatePair,
} from "#lib/utils/artifacts.ts";
import { THINK_CLOSE, THINK_OPEN, thinkClosePattern } from "#lib/utils/thinkTags.ts";

export interface ReplyArtifact {
	identifier: string;
	/** `create` also for a rewrite of a known identifier, as the web interface's parser has it. */
	operation: "create" | "update";
	artifactType?: ArtifactKind;
	title?: string;
	language?: string;
	/** An update's replacements: those completed so far, while its block is still arriving. */
	edits?: ArtifactUpdatePair[];
}

export interface ReplyPart {
	kind: "text" | "reasoning" | "artifact";
	text: string;
	/** No more will be added. */
	ended: boolean;
	/** False when the block's closing mark never came, or the reply was cut off in it. */
	complete: boolean;
	artifact?: ReplyArtifact;
	/** Of reasoning: it came beside the text, not inside it. */
	aside?: true;
}

/** The letters after the `<` of each tag. */
const ARTIFACT = "artifact";
const THINK = THINK_OPEN.slice(1, -1);
const CLOSE = "/" + ARTIFACT;

/**
 * A run of `<` and the letters after it, while they may still be a tag. `run` has brackets only,
 * `attrs` is an opening artifact tag waiting for its `>`.
 */
interface Candidate {
	kind: "run" | "artifact" | "think" | "attrs" | "close";
	brackets: number;
	word: string;
	/** In an artifact: the line break (and blanks) before it, which a closing tag takes with it. */
	before: string;
}

const candidate = (before = ""): Candidate => ({ kind: "run", brackets: 1, word: "", before });

const written = (tag: Candidate) => "<".repeat(tag.brackets) + tag.word;

/**
 * What the web interface hides of a tag cut off where a piece of text ends: the start of an
 * artifact tag, or of its closing tag, but not of a think tag.
 */
const hidden = (tag: Candidate) => tag.kind !== "think";

/**
 * An artifact's content as it arrives: the leading line break is dropped, and a doubled bracket
 * on the first tag is collapsed, as `buildOperation` does. Both are settled by the first
 * character after the leading blanks and brackets.
 */
class ContentStart {
	/** Whether anything at all has arrived. */
	begun = false;
	private phase: "break" | "lead" | "done" = "break";
	private carriage = false;
	private brackets = 0;

	/** What of `piece` can be shown now. */
	push(piece: string): string {
		if (!piece) return "";
		this.begun = true;
		if (this.phase === "done") return piece;
		let rest = piece;
		let out = "";
		if (this.phase === "break") {
			if (this.carriage) {
				if (rest.startsWith("\n")) rest = rest.slice(1);
				else out = "\r";
			} else if (rest === "\r") {
				this.carriage = true;
				return "";
			} else {
				rest = rest.replace(/^\r?\n/, "");
			}
			this.carriage = false;
			this.phase = "lead";
		}
		for (let i = 0; i < rest.length; i++) {
			const char = rest[i];
			if (char === "<") {
				this.brackets++;
			} else if (this.brackets === 0 && /\s/.test(char)) {
				out += char;
			} else {
				const collapse = this.brackets >= 2 && /[!/a-zA-Z]/.test(char);
				out += (collapse ? "<" : "<".repeat(this.brackets)) + rest.slice(i);
				this.brackets = 0;
				this.phase = "done";
				break;
			}
		}
		return out;
	}

	/** No more content: what was still waiting. */
	end(): string {
		const out = (this.carriage ? "\r" : "") + "<".repeat(this.brackets);
		this.carriage = false;
		this.brackets = 0;
		this.phase = "done";
		return out;
	}
}

type State = "text" | "think" | "artifact";

export class ReplyParser {
	readonly parts: ReplyPart[] = [];
	private state: State = "text";
	/** The tag that may be arriving. */
	private tag: Candidate | undefined;
	/** The one before it, when a `<` cut it short: a think tag right after hides it. */
	private previous: Candidate | undefined;
	/** An opening tag's attributes, and the last characters of them. */
	private attrs: string[] = [];
	private attrsTail = "";
	/** In a think block: the start of its closing tag. */
	private thinkHold = "";
	/** In an artifact: the line break that may belong to the closing tag, and whether it has one. */
	private lineBreak = "";
	private newline = false;
	/** The open block: a create's content so far, or an update's whole text. */
	private content = new ContentStart();
	private inner: string[] = [];
	private pairs = updatePairReader();
	private current: ReplyPart | undefined;
	/**
	 * Blank text waiting for something visible: a blank run alone makes no part. The answer's waits
	 * for the next text part, whatever comes between, so that words stay apart; a think block's
	 * goes with the block.
	 */
	private blank = { text: "", reasoning: "" };
	/** The open part of reasoning that arrives beside the text, not inside it. */
	private aside: ReplyPart | undefined;

	/** Text of the answer, think and artifact marks included. */
	push(text: string): void {
		if (!text) return;
		this.endAside();
		let at = 0;
		while (at < text.length) {
			if (this.state === "think") at = this.readThink(text, at);
			else if (this.state === "artifact") at = this.readArtifact(text, at);
			else at = this.readText(text, at);
		}
	}

	/** Reasoning that comes on its own channel. */
	reasoning(text: string): void {
		if (!text) return;
		if (!this.aside) {
			if (this.current?.kind !== "artifact") this.endCurrent(true);
			this.aside = { kind: "reasoning", text: "", ended: false, complete: false, aside: true };
			this.parts.push(this.aside);
		}
		this.aside.text += text;
	}

	/**
	 * Something else happened here (a tool call, a question): text after it is a new part. A think
	 * block left open ends here, unfinished, as the web interface draws it.
	 */
	break(): void {
		this.endAside();
		if (this.state === "artifact") return;
		const thinking = this.state === "think";
		if (thinking) {
			this.append("reasoning", this.thinkHold);
			this.thinkHold = "";
			this.state = "text";
		} else {
			// A tag does not go on across it: the web interface reads each side by itself.
			this.flushTag();
		}
		this.endCurrent(!thinking);
	}

	/** No more text. `cut`: the reply was stopped or failed, so its open part is not complete. */
	finish(cut = false): void {
		this.endAside(!cut);
		if (this.state === "think") {
			this.append("reasoning", this.thinkHold);
			this.endCurrent(false);
		} else {
			this.flushTag();
			if (this.state === "artifact") {
				this.emit(this.lineBreak);
				this.endArtifact(false);
			} else {
				this.endCurrent(!cut);
			}
		}
		this.thinkHold = this.lineBreak = "";
		this.state = "text";
	}

	/** What is shown of a tag cut off where the text stops. */
	private flushTag(): void {
		const { tag, previous } = this;
		if (previous) this.emit(previous.before + written(previous));
		if (tag) this.emit(tag.before + (tag.kind === "attrs" || hidden(tag) ? "" : written(tag)));
		this.tag = this.previous = undefined;
		this.attrs = [];
	}

	/** Reads from `at` in the answer's text; returns where to go on. */
	private readText(text: string, at: number): number {
		const tag = this.tag;
		if (!tag) {
			const next = text.indexOf("<", at);
			this.append("text", text.slice(at, next === -1 ? text.length : next));
			if (next === -1) return text.length;
			this.tag = candidate();
			return next + 1;
		}
		if (tag.kind === "attrs") return this.readAttributes(text, at);
		const char = text[at];
		const lower = char.toLowerCase();
		if (tag.kind === "run") {
			if (char === "<") tag.brackets++;
			else if (lower === ARTIFACT[0]) Object.assign(tag, { kind: "artifact", word: char });
			else if (lower === THINK[0]) Object.assign(tag, { kind: "think", word: char });
			else return this.notATag(at);
			return at + 1;
		}
		if (tag.kind === "artifact" && tag.word.length === ARTIFACT.length) {
			// As `\b` has it: a longer word is not the tag.
			if (/\w/.test(char)) return this.notATag(at);
			// Whatever cut the previous one short, this is not a think tag: it is shown.
			this.showPrevious();
			if (char === ">") {
				this.openArtifact("");
				return at + 1;
			}
			tag.kind = "attrs";
			this.attrs = [];
			this.attrsTail = "";
			return at;
		}
		const word = tag.kind === "think" ? THINK : ARTIFACT;
		if (lower === word[tag.word.length]) {
			tag.word += char;
		} else if (tag.kind === "think" && tag.word.length === THINK.length && char === ">") {
			this.thinkOpens();
		} else if (char === "<") {
			this.cutShort();
		} else {
			return this.notATag(at);
		}
		return at + 1;
	}

	private readAttributes(text: string, at: number): number {
		const end = text.indexOf(">", at);
		const piece = text.slice(at, end === -1 ? text.length : end);
		this.attrs.push(piece);
		this.attrsTail = (this.attrsTail + piece.slice(-THINK_OPEN.length)).slice(
			1 - THINK_OPEN.length
		);
		if (end === -1) return text.length;
		// The think split comes first: a think tag here hides the whole opening tag.
		if (this.attrsTail.toLowerCase() === THINK_OPEN.slice(0, -1)) this.startThink();
		else this.openArtifact(this.attrs.join(""));
		this.attrs = [];
		return end + 1;
	}

	/** The candidate was text after all. It is read again from `at`. */
	private notATag(at: number): number {
		this.showPrevious();
		const tag = this.tag as Candidate;
		this.tag = undefined;
		this.emit(tag.before + written(tag));
		return at;
	}

	/** A `<` after letters: a new candidate, the old one kept until the new one is settled. */
	private cutShort(): void {
		this.showPrevious();
		this.previous = this.tag;
		this.tag = candidate();
	}

	private showPrevious(): void {
		const { previous } = this;
		this.previous = undefined;
		if (previous) this.emit(previous.before + written(previous));
	}

	private emit(text: string): void {
		if (this.state === "artifact") this.addContent(text);
		else this.append("text", text);
	}

	/**
	 * A think tag ends the piece of text before it, where a cut off artifact tag is hidden: the
	 * brackets right before the tag, or else the candidate they cut short.
	 */
	private thinkOpens(): void {
		const tag = this.tag as Candidate;
		const { previous } = this;
		if (tag.brackets === 1 && previous && hidden(previous)) {
			this.previous = undefined;
			this.emit(previous.before);
		} else {
			this.showPrevious();
		}
		this.emit(tag.before);
		if (this.state === "artifact") {
			this.emit(this.lineBreak);
			this.endArtifact(false);
		}
		this.startThink();
	}

	private startThink(): void {
		this.tag = undefined;
		this.endCurrent(true);
		this.state = "think";
	}

	private readThink(text: string, at: number): number {
		const piece = this.thinkHold + text.slice(at);
		const close = thinkClosePattern("i").exec(piece);
		if (close) {
			this.append("reasoning", piece.slice(0, close.index));
			this.endCurrent(true);
			this.state = "text";
			const after = close.index + close[0].length - this.thinkHold.length;
			this.thinkHold = "";
			return at + after;
		}
		const open = piece.lastIndexOf("<");
		const partial =
			open !== -1 &&
			piece.length - open < THINK_CLOSE.length &&
			THINK_CLOSE.startsWith(piece.slice(open).toLowerCase());
		const hold = partial ? open : piece.length;
		this.append("reasoning", piece.slice(0, hold));
		this.thinkHold = piece.slice(hold);
		return text.length;
	}

	private openArtifact(raw: string): void {
		this.endCurrent(true);
		this.tag = undefined;
		this.state = "artifact";
		this.lineBreak = "";
		this.newline = false;
		this.content = new ContentStart();
		this.inner = [];
		this.pairs = updatePairReader();
		const op = buildOperation(parseAttributes(raw), "", false);
		const artifact: ReplyArtifact =
			op.kind === "update"
				? {
						identifier: op.identifier,
						operation: "update",
						...(op.title ? { title: op.title } : {}),
					}
				: {
						identifier: op.identifier,
						operation: "create",
						artifactType: op.type,
						title: op.title,
						...(op.language ? { language: op.language } : {}),
					};
		this.current = { kind: "artifact", text: "", ended: false, complete: false, artifact };
		this.parts.push(this.current);
	}

	private readArtifact(text: string, at: number): number {
		const tag = this.tag;
		const char = text[at];
		if (!tag) {
			if (char === "<") {
				this.tag = candidate(this.lineBreak);
				this.lineBreak = "";
				this.newline = false;
				return at + 1;
			}
			if (char === "\r" || char === "\n") {
				if (char === "\n" && this.lineBreak === "\r") this.lineBreak = "\r\n";
				else {
					this.addContent(this.lineBreak);
					this.lineBreak = char;
				}
				this.newline = char === "\n";
				return at + 1;
			}
			// Not asked of the string itself: reading a character of it copies all of it.
			if ((char === " " || char === "\t") && this.newline) {
				this.lineBreak += char;
				return at + 1;
			}
			this.addContent(this.lineBreak);
			this.lineBreak = "";
			this.newline = false;
			const plain = /[<\r\n]/g;
			plain.lastIndex = at + 1;
			const next = plain.exec(text)?.index ?? text.length;
			this.addContent(text.slice(at, next));
			return next;
		}
		const lower = char.toLowerCase();
		if (tag.kind === "run") {
			if (char === "<") tag.brackets++;
			else if (char === "/") Object.assign(tag, { kind: "close", word: char });
			else if (lower === THINK[0]) Object.assign(tag, { kind: "think", word: char });
			else return this.notATag(at);
			return at + 1;
		}
		const word = tag.kind === "think" ? THINK : CLOSE;
		if (lower === word[tag.word.length]) {
			tag.word += char;
		} else if (char === ">" && tag.word.length === word.length) {
			if (tag.kind === "think") this.thinkOpens();
			else this.closeArtifact();
		} else if (char === "<") {
			this.cutShort();
		} else {
			return this.notATag(at);
		}
		return at + 1;
	}

	private closeArtifact(): void {
		const tag = this.tag as Candidate;
		this.tag = undefined;
		this.showPrevious();
		// The closing tag takes the last line break with it, unless that is the leading one.
		if (!tag.before.includes("\n") || !this.content.begun) this.addContent(tag.before);
		this.endArtifact(true);
	}

	private addContent(piece: string): void {
		const part = this.current;
		if (!piece || !part?.artifact) return;
		if (part.artifact.operation !== "update") {
			part.text += this.content.push(piece);
			return;
		}
		this.inner.push(piece);
		const done = this.pairs(piece);
		if (done.length) (part.artifact.edits ??= []).push(...done);
	}

	private endArtifact(closed: boolean): void {
		const part = this.current;
		if (part?.artifact) {
			if (part.artifact.operation === "update") {
				part.artifact = { ...part.artifact, edits: parseUpdatePairs(this.inner.join("")) };
			} else {
				part.text += this.content.end();
			}
		}
		this.endCurrent(closed);
		this.state = "text";
		this.lineBreak = "";
		this.inner = [];
	}

	private append(kind: "text" | "reasoning", text: string): void {
		if (!text) return;
		if (this.current?.kind === kind) {
			this.current.text += text;
			return;
		}
		// Only the new piece is looked at: what already waits is blank.
		if (!/\S/.test(text)) {
			this.blank[kind] += text;
			return;
		}
		this.current = { kind, text: this.blank[kind] + text, ended: false, complete: false };
		this.blank[kind] = "";
		this.parts.push(this.current);
	}

	private endCurrent(complete: boolean): void {
		if (this.current) Object.assign(this.current, { ended: true, complete });
		this.current = undefined;
		this.blank.reasoning = "";
	}

	private endAside(complete = true): void {
		if (this.aside) Object.assign(this.aside, { ended: true, complete });
		this.aside = undefined;
	}
}

/** A part as it is published (`Part` of the public API), as far as writing it back needs it. */
export interface WritablePart {
	type: string;
	text: string;
	complete: boolean;
	separate?: boolean;
	identifier?: string;
	operation?: string;
	artifactType?: string;
	title?: string;
	language?: string;
	edits?: ArtifactUpdatePair[];
}

/** A line break at the start is dropped when parsed, so one more is written for it. */
const needsLead = (text: string) => /^\r?\n/.test(text);
/** As at the end; and a last `<` would be taken for part of the closing tag. */
const needsTail = (text: string) => /(?:\r?\n[ \t]*|<)$/.test(text);

/**
 * The inverse of the parser: a part with its marks, spelled as the artifact tool writes them.
 * What it makes parses back to the same part. While a part is open, what is written for it only
 * grows as the part does, so that a stream can append it.
 */
export function writePart(part: WritablePart): string {
	if (part.separate) return "";
	if (part.type === "reasoning") {
		return THINK_OPEN + part.text + (part.complete ? THINK_CLOSE : "");
	}
	if (part.type !== "artifact") return part.text;
	const update = part.operation === "update";
	const attribute = (name: string, value: string | undefined) =>
		value === undefined ? "" : ` ${name}="${value}"`;
	// Values hold no quote and no `>`: the parser reads neither into one.
	const open =
		`<${ARTIFACT}` +
		attribute("identifier", part.identifier) +
		attribute("type", update ? "update" : part.artifactType) +
		attribute("title", part.title) +
		attribute("language", part.language) +
		">";
	const close = `<${CLOSE}>`;
	if (update) {
		const pairs = (part.edits ?? [])
			.map((edit) => `<old_str>${edit.old}</old_str><new_str>${edit.new}</new_str>`)
			.join("");
		return open + pairs + (part.complete ? close : "");
	}
	return (
		open +
		(needsLead(part.text) ? "\n" : "") +
		part.text +
		(part.complete ? (needsTail(part.text) ? "\n" : "") + close : "")
	);
}
