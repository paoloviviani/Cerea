/**
 * The typed parts of a reply (text, reasoning, artifact), parsed from text that arrives in pieces.
 * The result is the same however the text is cut, and the same as the web interface makes of the
 * whole text: think blocks first (`thinkTags.ts`), then artifact blocks in what is left
 * (`splitArtifactSegments`). Only what a later piece could still change is held back.
 */
import {
	buildOperation,
	CLOSE_TAG_REGEX,
	OPEN_TAG_REGEX,
	parseAttributes,
	splitArtifactSegments,
	type ArtifactKind,
	type ArtifactUpdatePair,
} from "#lib/utils/artifacts.ts";
import { thinkClosePattern, thinkOpenPattern } from "#lib/utils/thinkTags.ts";

export interface ReplyArtifact {
	identifier: string;
	/** `create` also for a rewrite of a known identifier, as the web interface's parser has it. */
	operation: "create" | "update";
	artifactType?: ArtifactKind;
	title?: string;
	language?: string;
	/** An update's replacements, once its block has ended. */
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
}

/** A trailing piece that may turn into a tag with the next characters. */
const TEXT_HOLD = /<+(?:a(?:r(?:t(?:i(?:f(?:a(?:c(?:t)?)?)?)?)?)?)?|t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i;
const THINK_HOLD = /<(?:\/(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?)?$/i;
/** A partial closing or think tag, and the line break a closing tag would take with it. */
const ARTIFACT_HOLD =
	/(?:\r?\n[ \t]*|\r)?(?:<+(?:\/(?:a(?:r(?:t(?:i(?:f(?:a(?:c(?:t)?)?)?)?)?)?)?)?|t(?:h(?:i(?:n(?:k)?)?)?)?)?)?$/i;

const PARTIAL_OPEN_TAG = /<+artifact\b[^>]*$/i;

type State = "text" | "think" | "artifact";

export class ReplyParser {
	readonly parts: ReplyPart[] = [];
	private state: State = "text";
	private buffer = "";
	/** The open artifact block: its attributes and the text already known to be inside it. */
	private attrs: Record<string, string> = {};
	private inner = "";
	private current: ReplyPart | undefined;
	/** Blank text waiting for something visible: a blank run alone makes no part. */
	private blank = "";
	/** The open part of reasoning that arrives beside the text, not inside it. */
	private aside: ReplyPart | undefined;

	/** Text of the answer, think and artifact marks included. */
	push(text: string): void {
		if (!text) return;
		this.endAside();
		this.buffer += text;
		while (this.step()) {
			// Each step consumes up to the next tag.
		}
	}

	/** Reasoning that comes on its own channel. */
	reasoning(text: string): void {
		if (!text) return;
		if (!this.aside) {
			if (this.current?.kind !== "artifact") this.endCurrent(true);
			this.aside = { kind: "reasoning", text: "", ended: false, complete: false };
			this.parts.push(this.aside);
		}
		this.aside.text += text;
	}

	/** Something else happened here (a tool call, a question): text after it is a new part. */
	break(): void {
		this.endAside();
		if (this.state !== "artifact") this.endCurrent(true);
	}

	/** No more text. `cut`: the reply was stopped or failed, so its open part is not complete. */
	finish(cut = false): void {
		this.endAside(!cut);
		if (this.state === "artifact") {
			this.endArtifact(this.inner + this.buffer, false);
		} else if (this.state === "think") {
			this.append("reasoning", this.buffer);
			this.endCurrent(false);
		} else {
			this.append("text", visibleText(this.buffer));
			this.endCurrent(!cut);
		}
		this.buffer = "";
		this.state = "text";
	}

	private step(): boolean {
		if (this.state === "think") return this.stepThink();
		if (this.state === "artifact") return this.stepArtifact();
		return this.stepText();
	}

	private stepText(): boolean {
		const think = thinkOpenPattern("i").exec(this.buffer);
		const visible = think ? this.buffer.slice(0, think.index) : this.buffer;
		const open = OPEN_TAG_REGEX.exec(visible);
		if (open) {
			this.append("text", visible.slice(0, open.index));
			this.endCurrent(true);
			this.startArtifact(parseAttributes(open[1]));
			this.buffer = this.buffer.slice(open.index + open[0].length);
			return true;
		}
		if (think) {
			this.append("text", visibleText(visible));
			this.endCurrent(true);
			this.state = "think";
			this.buffer = this.buffer.slice(think.index + think[0].length);
			return true;
		}
		const partial = this.buffer.search(PARTIAL_OPEN_TAG);
		const tail = TEXT_HOLD.exec(this.buffer)?.index ?? this.buffer.length;
		const hold = partial === -1 ? tail : Math.min(partial, tail);
		this.append("text", this.buffer.slice(0, hold));
		this.buffer = this.buffer.slice(hold);
		return false;
	}

	private stepThink(): boolean {
		const close = thinkClosePattern("i").exec(this.buffer);
		if (close) {
			this.append("reasoning", this.buffer.slice(0, close.index));
			this.endCurrent(true);
			this.state = "text";
			this.buffer = this.buffer.slice(close.index + close[0].length);
			return true;
		}
		const hold = THINK_HOLD.exec(this.buffer)?.index ?? this.buffer.length;
		this.append("reasoning", this.buffer.slice(0, hold));
		this.buffer = this.buffer.slice(hold);
		return false;
	}

	private startArtifact(attrs: Record<string, string>): void {
		this.state = "artifact";
		this.attrs = attrs;
		this.inner = "";
		const op = buildOperation(attrs, "", false);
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

	private stepArtifact(): boolean {
		const close = CLOSE_TAG_REGEX.exec(this.buffer);
		// The think split comes first: a think tag before the closing tag cuts the block.
		const think = thinkOpenPattern("i").exec(this.buffer);
		if (close && (!think || close.index < think.index)) {
			this.endArtifact(this.inner + this.buffer.slice(0, close.index), true);
			this.buffer = this.buffer.slice(close.index + close[0].length);
			return true;
		}
		if (think) {
			this.endArtifact(this.inner + this.buffer.slice(0, think.index), false);
			this.state = "think";
			this.buffer = this.buffer.slice(think.index + think[0].length);
			return true;
		}
		const hold = ARTIFACT_HOLD.exec(this.buffer)?.index ?? this.buffer.length;
		this.inner += this.buffer.slice(0, hold);
		this.buffer = this.buffer.slice(hold);
		const part = this.current;
		// Blanks and brackets at the start are not settled: the parser may drop some of them.
		if (part?.artifact?.operation === "create" && !/^\s*<*$/.test(this.inner)) {
			const op = buildOperation(this.attrs, this.inner, false);
			if (op.kind === "create") part.text = op.content;
		}
		return false;
	}

	private endArtifact(inner: string, closed: boolean): void {
		const part = this.current;
		if (part?.artifact) {
			const op = buildOperation(this.attrs, inner, closed);
			if (op.kind === "create") part.text = op.content;
			else part.artifact = { ...part.artifact, edits: op.pairs };
		}
		this.endCurrent(closed);
		this.state = "text";
		this.inner = "";
	}

	private append(kind: "text" | "reasoning", text: string): void {
		if (!text) return;
		if (this.current?.kind === kind) {
			this.current.text += text;
			return;
		}
		this.blank += text;
		if (!this.blank.trim()) return;
		this.current = { kind, text: this.blank, ended: false, complete: false };
		this.blank = "";
		this.parts.push(this.current);
	}

	private endCurrent(complete: boolean): void {
		if (this.current) Object.assign(this.current, { ended: true, complete });
		this.current = undefined;
		this.blank = "";
	}

	private endAside(complete = true): void {
		if (this.aside) Object.assign(this.aside, { ended: true, complete });
		this.aside = undefined;
	}
}

/** What the web interface shows of a piece that ends here: partial tags hidden. */
function visibleText(text: string): string {
	return splitArtifactSegments(text)
		.map((segment) => (segment.type === "text" ? segment.content : ""))
		.join("");
}
