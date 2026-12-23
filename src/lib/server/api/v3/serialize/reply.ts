/**
 * A reply as it is published, built from its updates in order. The same builder reads a stored
 * message (content, with length marks placing the updates) and the turn's event log (text in
 * pieces), so both give the same parts.
 *
 * It keeps what is needed to parse again from the start, because a final answer may replace the
 * text already sent, and it remembers what a stream has been told, so that the next part events
 * are only what changed. A parser only appends, so what was sent is checked against it only after
 * it was replaced: a long reply must not be compared at every event.
 */
import type { Part } from "#lib/api/v3/replyEvents.ts";
import { finalAnswerContent } from "#lib/server/generation/applyUpdate.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageElicitationUpdateType,
	MessageReasoningUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import type { ArtifactUpdatePair } from "#lib/utils/artifacts.ts";
import { ReplyParser, type ReplyPart } from "#lib/utils/replyParts.ts";
import { updateId } from "./updates.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

export interface PartFrame {
	event: "partReset" | "partStart" | "partDelta" | "partEdit" | "partEnd";
	data: Record<string, unknown>;
}

export function publishedPart(part: ReplyPart, index: number): Part {
	const base = {
		id: `p${index}`,
		// Half a pair at the end of a part still being written waits for its other half.
		text: part.ended ? part.text : safeSlice(part.text),
		complete: part.ended && part.complete,
		...(part.aside ? { separate: true } : {}),
	};
	return part.kind === "artifact" && part.artifact
		? { type: "artifact", ...base, ...part.artifact }
		: { type: part.kind === "reasoning" ? "reasoning" : "text", ...base };
}

const header = (part: ReplyPart, index: number) => {
	const artifact = { ...part.artifact };
	delete artifact.edits;
	return {
		type: part.kind,
		id: `p${index}`,
		...(part.aside ? { separate: true } : {}),
		...artifact,
	};
};

/** The updates that stand between two pieces of text, so that text after one is a new part. */
function standsInText(update: MessageUpdate): boolean {
	switch (update.type) {
		case MessageUpdateType.Tool:
			return update.subtype === MessageToolUpdateType.Call && !update.parentUuid;
		case MessageUpdateType.Elicitation:
			return update.subtype === MessageElicitationUpdateType.Request;
		case MessageUpdateType.CodeExecution:
			return update.subtype === MessageCodeExecutionUpdateType.Request;
		case MessageUpdateType.Plan:
		case MessageUpdateType.SubAgent:
		case MessageUpdateType.Browse:
		case MessageUpdateType.Memory:
		case MessageUpdateType.BackgroundTask:
		case MessageUpdateType.AgentSession:
			return true;
		default:
			return false;
	}
}

interface Sent {
	header: string;
	text: string;
	/** How many of an update's replacements were sent, and which. */
	edits: ArtifactUpdatePair[];
	ended: boolean;
	complete: boolean;
}

export class ReplyBuilder {
	private parser = new ReplyParser();
	private content = "";
	/** The breaks and separate reasoning, with the content length each arrived at. */
	private script: Array<{ at: number; reasoning?: string }> = [];
	private seen = new Set<string>();
	private sent: Sent[] = [];
	/** How many of the first parts sent have ended: nothing more can be said about them. */
	private settled = 0;
	/** What was sent may no longer be the start of what the parser holds. */
	private replaced = false;
	/** A producer's starting content is not known, so its final answer cannot be merged. */
	private unknownStart = false;
	/** What the content held before the producer now writing. */
	private initial = "";
	private producer: string | undefined;
	private hadTools = false;

	get parts(): Part[] {
		return this.parser.parts.map(publishedPart);
	}

	get partCount(): number {
		return this.parser.parts.length;
	}

	/** Start from what is stored, for a log whose beginning is gone, or for a message at rest. */
	static fromStored(
		message: Message,
		visit: (update: MessageUpdate, afterPart: number) => void = () => undefined
	): ReplyBuilder {
		const reply = new ReplyBuilder();
		const updates = message.updates ?? [];
		const content = message.content ?? "";
		const separate = updates.some(
			(u) =>
				u.type === MessageUpdateType.Reasoning && u.subtype === MessageReasoningUpdateType.Stream
		);
		if (!separate && message.reasoning) reply.reasoning(message.reasoning);
		let at = 0;
		for (const update of updates) {
			if (update.type === MessageUpdateType.Stream) {
				const length = update.len ?? update.token?.length ?? 0;
				// A record that ends inside a pair leaves it whole to the text after it.
				const to = safeSlice(content, 0, at + length).length;
				reply.text(content.slice(at, to));
				at = Math.max(at, to);
				continue;
			}
			reply.mark(update);
			visit(update, reply.partCount);
		}
		reply.text(content.slice(at));
		return reply;
	}

	/**
	 * For a reply rebuilt from what is stored: a producer's text may already be in it, so where it
	 * started cannot be read from here. `length` is the content's length then, when it is known.
	 */
	startedAt(producer: string, length: number | undefined): void {
		this.producer = producer;
		this.unknownStart = length === undefined;
		this.initial = this.content.slice(0, length);
	}

	/** One event of the turn's log, written by the producer `producer`. */
	apply(event: MessageUpdate, producer: string): void {
		if (producer !== this.producer) {
			this.producer = producer;
			this.initial = this.content;
			this.unknownStart = false;
		}
		if (event.type === MessageUpdateType.Stream) {
			this.text(event.token);
			return;
		}
		this.mark(event);
		if (event.type === MessageUpdateType.FinalAnswer) this.answer(event.text, event.interrupted);
	}

	finish(cut: boolean): void {
		this.parser.finish(cut);
	}

	/** Forget what a stream was told: the next frames give every part from the start. */
	restart(): PartFrame[] {
		this.sent = [];
		this.settled = 0;
		this.replaced = false;
		return [{ event: "partReset", data: { from: 0 } }, ...this.frames()];
	}

	/** What changed since the last call, as part events. */
	frames(parts: ReplyPart[] = this.parser.parts): PartFrame[] {
		const out: PartFrame[] = [];
		if (this.replaced || parts !== this.parser.parts) this.reset(parts, out);
		// Toward another build, what was sent is no longer what this parser holds.
		this.replaced = parts !== this.parser.parts;
		for (let i = this.settled; i < parts.length; i++) {
			const part = parts[i];
			const id = `p${i}`;
			let sent = this.sent[i];
			if (!sent) {
				sent = {
					header: JSON.stringify(header(part, i)),
					text: "",
					edits: [],
					ended: false,
					complete: false,
				};
				this.sent[i] = sent;
				out.push({ event: "partStart", data: { index: i, part: header(part, i) } });
			}
			// A delta of the model's can end between the halves of a pair: each event is whole.
			const text = part.ended ? part.text : safeSlice(part.text);
			if (text.length > sent.text.length) {
				out.push({ event: "partDelta", data: { id, text: text.slice(sent.text.length) } });
				sent.text = text;
			}
			for (const edit of part.artifact?.edits?.slice(sent.edits.length) ?? []) {
				out.push({ event: "partEdit", data: { id, edit } });
				sent.edits.push(edit);
			}
			if (part.ended && !sent.ended) {
				const edits = part.artifact?.edits;
				out.push({
					event: "partEnd",
					data: { id, complete: part.complete, ...(edits ? { edits } : {}) },
				});
				sent.ended = true;
				sent.complete = part.complete;
			}
		}
		while (this.sent[this.settled]?.ended) this.settled++;
		return out;
	}

	/** Takes back the parts sent that are not the start of `parts`. */
	private reset(parts: ReplyPart[], out: PartFrame[]): void {
		this.settled = 0;
		const stale = this.sent.findIndex((sent, i) => {
			const part = parts[i];
			return (
				!part ||
				sent.header !== JSON.stringify(header(part, i)) ||
				!part.text.startsWith(sent.text) ||
				sent.edits.some((edit, j) => {
					const now = part.artifact?.edits?.[j];
					return now?.old !== edit.old || now.new !== edit.new;
				}) ||
				(sent.ended && (!part.ended || part.text !== sent.text || part.complete !== sent.complete))
			);
		});
		if (stale === -1) return;
		this.sent.length = stale;
		out.push({ event: "partReset", data: { from: stale } });
	}

	/** Frames that turn what was sent into the parts of another build of the same reply. */
	framesToward(other: ReplyBuilder): PartFrame[] {
		return this.frames(other.parser.parts);
	}

	private text(text: string): void {
		this.content += text;
		this.parser.push(text);
	}

	private reasoning(text: string): void {
		this.script.push({ at: this.content.length, reasoning: text });
		this.parser.reasoning(text);
	}

	private mark(update: MessageUpdate): void {
		if (update.type === MessageUpdateType.Tool) this.hadTools = true;
		if (
			update.type === MessageUpdateType.Reasoning &&
			update.subtype === MessageReasoningUpdateType.Stream
		) {
			this.reasoning(update.token);
			return;
		}
		if (!standsInText(update)) return;
		const key = `${update.type}:${updateId(update)}`;
		if (this.seen.has(key)) return;
		this.seen.add(key);
		this.script.push({ at: this.content.length });
		this.parser.break();
	}

	private answer(finalText: string, interrupted: boolean): void {
		// Merged from the wrong start, the answer would follow its own streamed text. What is
		// stored has it merged, and is given when the turn ends.
		if (this.unknownStart) return;
		const written = this.content.slice(this.initial.length);
		// A stopped turn's text is cut back to what the user had seen.
		const next =
			interrupted && written.startsWith(finalText ?? "")
				? this.initial + (finalText ?? "")
				: finalAnswerContent({
						content: this.content,
						initialContent: this.initial,
						finalText,
						hadTools: this.hadTools,
					});
		if (next.startsWith(this.content)) this.text(next.slice(this.content.length));
		else this.replace(next);
	}

	/** Parse again from the start, the breaks where they were. */
	private replace(content: string): void {
		this.content = content;
		this.replaced = true;
		this.parser = new ReplyParser();
		let at = 0;
		for (const step of this.script) {
			// The answer's text differs from what the break stood in: not between a pair's halves.
			const until = safeSlice(content, 0, step.at).length;
			this.parser.push(content.slice(at, until));
			at = Math.max(at, until);
			if (step.reasoning !== undefined) this.parser.reasoning(step.reasoning);
			else this.parser.break();
		}
		this.parser.push(content.slice(at));
	}
}
