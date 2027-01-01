/**
 * An agent session as `/api/v3` publishes it (messages, parts and their events) made into the
 * messages the panel draws. The API's messages are the engine's: a turn is often several of them,
 * and the panel shows the ones that follow each other as one answer. Turn state comes apart from
 * the messages and goes on the newest answer. Pure: `codeAgentStream` feeds it, and the pages of
 * older messages and of a sub-agent are read through it too.
 *
 * Work per event is that of the answer it touches, never of the transcript.
 */
import type { AgentMessage, AgentUpdate } from "#lib/api/v3/agentTimeline.ts";
import type { Part, Update } from "#lib/api/v3/replyEvents.ts";
import type { AgentStreamUpdate, AgentTranscriptUpdate } from "#lib/types/CodeAgent.ts";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageElicitationUpdateType,
	MessageUpdateType,
	type MessageElicitationRequestUpdate,
	type MessageElicitationResolvedUpdate,
	type MessageTurnStateUpdate,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { storedFile, storedUpdate } from "#lib/utils/apiReply.ts";
import { writePart } from "#lib/utils/replyParts.ts";

type Fields = Record<string, unknown>;
type Ask = MessageElicitationRequestUpdate | MessageElicitationResolvedUpdate;
type Held = AgentMessage & { parts: Part[] };

interface TurnData {
	state: string;
	serverNow: number;
	reason?: string;
	retry?: MessageTurnStateUpdate["retry"];
}

interface Run {
	/** The page's id of the answer. */
	id: string;
	/** Its first and last message, `end` below `start` for one not begun. */
	start: number;
	end: number;
}

const runningState = (state: string) => state !== "done" && state !== "failed";

/** A turn ended on this message: what follows is another answer. */
const breaks = (message: Held) =>
	message.updates.some((update) => {
		const turn = update.turnState as Fields | undefined;
		return update.type === "turnState" && (turn?.state === "failed" || !!turn?.reason);
	});

const texts = (message: Held) => message.parts.filter((part) => part.type === "text");

/** The card's own updates, from an approval the API names: the web is given what it draws. */
function askUpdates(update: AgentUpdate): Ask[] {
	const { asked, ...fields } = (update.web ?? {}) as Fields;
	if (!fields.subtype) return [];
	const own = { type: MessageUpdateType.Elicitation, ...fields } as unknown as Ask;
	if (own.subtype !== MessageElicitationUpdateType.Resolved || !asked) return [own];
	return [
		{
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: asked as MessageElicitationRequestUpdate["request"],
		},
		own,
	];
}

const closed = (update: AgentUpdate) =>
	update.type === "approval" && update.approval?.state === "closed";

export class AgentTimeline {
	private list: Held[] = [];
	private at = new Map<string, number>();
	private dirty = new Set<string>();
	/** Approvals that belong to no message, by id. */
	private loose = new Map<string, AgentUpdate>();
	/** The answer each of those was first shown on, where it stays. */
	private pins = new Map<string, string>();
	/** Answers to draw again. */
	private touched = new Set<string>();
	/** What was made of each update, and of each length covered: an object that did not change is
	 * given again, so that what draws it does not. */
	private made = new WeakMap<object, MessageUpdate[]>();
	private covers = new Map<number, MessageUpdate>();
	/** The message holding each approval. */
	private asked = new Map<string, string>();
	/** What was last told of each ask, to tell it once. */
	private told = new Map<string, string>();
	private asks: Ask[] = [];
	private turn: TurnData | undefined;
	private turnTold = false;
	/** The answer the turn state is on. */
	private holder: string | undefined;
	/** Answers seen at the end of a running turn, and those whose turn was seen ending. */
	private ran = new Set<string>();
	private ended = new Set<string>();
	/** Answers and prompts given out. */
	private given = new Set<string>();
	private compacted = new Set<string>();
	/** Answered asks held before a reset, by message: the history read again has none of them. */
	private answered = new Map<string, AgentUpdate[]>();
	/** Whether anything of this session was ever shown. */
	private shown = false;

	/** Whether `flush` has something to give. */
	get changed(): boolean {
		return this.dirty.size > 0 || this.turnTold || this.asks.length > 0;
	}

	/** One event of the stream. Answers the frames to pass on now; the rest waits for `flush`. */
	apply(event: string, data: Fields): AgentStreamUpdate[] {
		switch (event) {
			case "reset": {
				const first = !this.shown;
				for (const message of this.list) {
					const answered = message.updates.filter(closed);
					if (answered.length) this.answered.set(message.id, answered);
				}
				this.clear();
				// A first connect has nothing to drop: what is on screen is a cached copy.
				return first ? [] : [{ type: "reset" }];
			}
			case "message": {
				this.shown = true;
				return this.put(data.message as Held);
			}
			case "partReset":
			case "partStart":
			case "partDelta":
			case "partEdit":
			case "partEnd":
				this.part(event, data);
				return [];
			case "tool":
			case "plan":
			case "backgroundTask":
			case "compaction":
			case "turnState":
				return this.update(data as unknown as AgentUpdate & { messageId?: string });
			case "approval":
				this.approval(data as unknown as AgentUpdate & { messageId?: string });
				return [];
			case "state": {
				this.turn = data as unknown as TurnData;
				this.turnTold = true;
				// Noted at once: the next prompt and its `running` may arrive before this is drawn.
				const run = runningState(this.turn.state) ? undefined : this.target();
				if (run) this.ended.add(run.id);
				return [];
			}
			case "usage":
				return [{ type: "usage", usage: data }];
			case "queued":
				return [
					{
						type: "queued",
						queued: (data.queued as Fields[]).map(({ messageId, ...rest }) => ({
							...(rest as { text: string; files?: number }),
							id: messageId as string,
						})),
					},
				];
			case "subagent":
				return [{ type: "childActivity", childId: data.agentId as string }];
			case "background":
				return [
					{
						type: "backgroundWork",
						running: data.running as number,
						persistent: data.persistent as number,
					},
				];
			case "ready": {
				this.shown = true;
				// A computer that cannot page says nothing of where its history starts.
				const unpaged = (data.web as { unpaged?: boolean } | undefined)?.unpaged;
				const meta: AgentStreamUpdate[] =
					typeof data.hasMore === "boolean" && !unpaged
						? [
								{
									type: "historyMeta",
									hasMore: data.hasMore,
									...(data.before ? { before: data.before as string } : {}),
								},
							]
						: [];
				return [...this.flush(), ...meta, { type: "historyDone" }];
			}
			default:
				return [];
		}
	}

	/** The answers and prompts that changed, as they now are. */
	flush(): AgentStreamUpdate[] {
		if (!this.changed) return [];
		const target = this.target();
		if (target) {
			for (const id of this.loose.keys()) {
				if (!this.pins.has(id)) this.pins.set(id, target.id);
			}
		}
		if (target?.id !== this.holder) {
			if (this.holder !== undefined) this.touched.add(this.holder);
			if (target) this.mark(target);
		} else if (this.turnTold && target) this.mark(target);
		this.holder = target?.id;
		if (target && this.turn) {
			if (!runningState(this.turn.state)) this.ended.add(target.id);
			else if (target.end === this.list.length - 1) this.ran.add(target.id);
		}

		const unbegun: Run[] = [];
		for (const id of this.touched) {
			const run = this.runOf(id);
			if (run) this.mark(run);
			else if (id !== target?.id) {
				const bare = this.unbegun(id);
				if (bare) unbegun.push(bare);
			}
		}

		const starts = new Set<number>();
		for (const id of this.dirty) {
			const i = this.at.get(id);
			if (i === undefined) continue;
			starts.add(this.startOf(i));
			// A turn that ended here split what followed from it.
			if (breaks(this.list[i]) && i + 1 < this.list.length) starts.add(this.startOf(i + 1));
		}
		const messages: AgentTranscriptUpdate["messages"] = [];
		for (const start of [...starts].sort((a, b) => a - b)) {
			messages.push(...this.build(start, target));
		}
		// An answer not begun, under the newest prompt, and any such that changed.
		if (target && target.end < target.start) unbegun.push(target);
		for (const run of unbegun) {
			const answer = this.answer(run, target);
			if (answer) messages.push(answer);
		}
		const turn = this.turnTold;
		const asks = this.asks.splice(0);
		this.dirty.clear();
		this.touched.clear();
		this.turnTold = false;
		return [
			{
				type: "transcript",
				messages,
				...(asks.length ? { asks } : {}),
				...(turn ? { turn } : {}),
			},
		];
	}

	private clear(): void {
		this.list = [];
		this.at.clear();
		this.dirty.clear();
		this.loose.clear();
		this.pins.clear();
		this.touched.clear();
		this.covers.clear();
		this.asked.clear();
		this.told.clear();
		this.asks = [];
		this.ran.clear();
		this.ended.clear();
		this.given.clear();
		this.compacted.clear();
		this.turn = this.holder = undefined;
		this.turnTold = false;
	}

	private put(message: Held): AgentStreamUpdate[] {
		const i = this.at.get(message.id);
		// Answered asks are not in the computer's history: one the panel held stays.
		const held =
			i === undefined ? (this.answered.get(message.id) ?? []) : this.list[i].updates.filter(closed);
		message.updates.push(
			...held.filter((update) => !message.updates.some((u) => u.id === update.id))
		);
		if (i === undefined) {
			this.at.set(message.id, this.list.length);
			this.list.push(message);
			if (message.role === "assistant") this.ended.delete(this.idOf(this.list.length - 1));
		} else {
			this.list[i] = message;
		}
		this.dirty.add(message.id);
		const frames: AgentStreamUpdate[] = [];
		for (const update of message.updates) {
			if (update.type === "approval") this.noteAsk(update, message.id);
			else if (update.type === "compaction") frames.push(...this.compaction(update));
		}
		return frames;
	}

	private message(id: string | undefined): Held | undefined {
		const i = id === undefined ? undefined : this.at.get(id);
		return i === undefined ? undefined : this.list[i];
	}

	private part(event: string, data: Fields): void {
		const message = this.message(data.messageId as string);
		if (!message) return;
		const { parts } = message;
		if (event === "partReset") parts.length = data.from as number;
		else if (event === "partStart") {
			parts[data.index as number] = { ...(data.part as Part), text: "", complete: false };
		} else {
			// Nearly always the last part.
			let i = parts.length - 1;
			while (i >= 0 && parts[i]?.id !== data.id) i--;
			const part = parts[i];
			if (!part) return;
			if (event === "partDelta") part.text += data.text as string;
			else if (event === "partEdit") {
				part.edits = [...(part.edits ?? []), data.edit as NonNullable<Part["edits"]>[number]];
			} else {
				part.complete = data.complete as boolean;
				if (data.edits) part.edits = data.edits as Part["edits"];
			}
		}
		this.dirty.add(message.id);
	}

	private update({
		messageId,
		...update
	}: AgentUpdate & { messageId?: string }): AgentStreamUpdate[] {
		const message = this.message(messageId);
		if (!message) return [];
		const i = message.updates.findIndex(
			(u) => u.type === update.type && u.subtype === update.subtype && u.id === update.id
		);
		if (i < 0) message.updates.push(update);
		else message.updates[i] = { ...update, afterPart: message.updates[i].afterPart };
		this.dirty.add(message.id);
		return update.type === "compaction" ? this.compaction(update) : [];
	}

	private compaction(update: AgentUpdate): AgentStreamUpdate[] {
		if (this.compacted.has(update.id)) return [];
		this.compacted.add(update.id);
		const auto = (update.web as { auto?: boolean } | undefined)?.auto;
		return [{ type: "compaction", ...(auto === undefined ? {} : { auto }) }];
	}

	private approval({ messageId, ...update }: AgentUpdate & { messageId?: string }): void {
		const holder = this.message(this.asked.get(update.id)) ?? this.message(messageId);
		if (holder) {
			const i = holder.updates.findIndex((u) => u.type === "approval" && u.id === update.id);
			if (i < 0) holder.updates.push(update);
			else holder.updates[i] = { ...update, afterPart: holder.updates[i].afterPart };
			this.loose.delete(update.id);
			this.pins.delete(update.id);
			this.dirty.add(holder.id);
			this.noteAsk(update, holder.id);
			return;
		}
		this.loose.set(update.id, update);
		this.noteAsk(update);
		const pinned = this.pins.get(update.id);
		const last = this.list.at(-1);
		if (pinned !== undefined) this.touched.add(pinned);
		else if (last) this.dirty.add(last.id);
		// Nothing to hang it on yet: the turn that asked has no message.
		this.turnTold = true;
	}

	private noteAsk(update: AgentUpdate, messageId?: string): void {
		if (messageId) this.asked.set(update.id, messageId);
		const said = JSON.stringify([update.approval?.state, update.approval?.note, update.web]);
		if (this.told.get(update.id) === said) return;
		this.told.set(update.id, said);
		this.asks.push(...askUpdates(update));
	}

	private startOf(i: number): number {
		if (this.list[i].role !== "assistant") return i;
		let start = i;
		while (
			start > 0 &&
			this.list[start - 1].role === "assistant" &&
			!breaks(this.list[start - 1])
		) {
			start--;
		}
		return start;
	}

	private endOf(start: number): number {
		let end = start;
		while (this.list[end + 1]?.role === "assistant" && !breaks(this.list[end])) end++;
		return end;
	}

	/** The id of the answer that begins at message `i`, the same however it came to be shown. */
	private idOf(i: number): string {
		const start = this.startOf(i);
		const before = this.list[start - 1];
		return before?.role === "user" ? `agent:after:${before.id}` : `agent:${this.list[start]?.id}`;
	}

	private run(i: number): Run {
		const start = this.startOf(i);
		return { id: this.idOf(start), start, end: this.endOf(start) };
	}

	private runOf(id: string): Run | undefined {
		// The newest answers are the ones asked for.
		for (let i = this.list.length - 1; i >= 0; i--) {
			if (this.list[i].role !== "assistant") continue;
			const run = this.run(i);
			if (run.id === id) return run;
			i = run.start;
		}
		return undefined;
	}

	/** The answer under a prompt that nothing has been written to. */
	private unbegun(id: string): Run | undefined {
		if (!id.startsWith("agent:after:")) return undefined;
		const i = this.at.get(id.slice("agent:after:".length));
		if (i === undefined || this.list[i + 1]?.role === "assistant") return undefined;
		return { id, start: i + 1, end: i };
	}

	private mark(run: Run): void {
		for (let i = run.start; i <= run.end; i++) this.dirty.add(this.list[i].id);
	}

	/**
	 * The answer the turn state belongs on: the newest one. Under a prompt no answer has come to
	 * yet, a running turn gets an empty one, unless the prompt joined a turn that was running.
	 */
	private target(): Run | undefined {
		if (!this.turn && this.loose.size === 0) return undefined;
		let answer = this.list.length - 1;
		while (answer >= 0 && this.list[answer].role !== "assistant") answer--;
		const last = this.list.at(-1);
		const run = answer >= 0 ? this.run(answer) : undefined;
		if (!last || last.role === "assistant") return run;
		const id = `agent:after:${last.id}`;
		const under: Run = { id, start: this.list.length, end: this.list.length - 1 };
		if (this.given.has(id)) return under;
		if (this.turn && !runningState(this.turn.state)) return run;
		return run && this.ran.has(run.id) && !this.ended.has(run.id) ? run : under;
	}

	private build(start: number, target: Run | undefined): AgentTranscriptUpdate["messages"] {
		const message = this.list[start];
		if (message.role === "assistant") {
			const answer = this.answer(this.run(start), target);
			return answer ? [answer] : [];
		}
		const out: AgentTranscriptUpdate["messages"] = [];
		let after = this.before(start);
		// The answer opened under the prompt above stays above this one, though nothing was written.
		const above = this.list[start - 1];
		const opened = above?.role === "user" && `agent:after:${above.id}`;
		if (opened && this.given.has(opened)) after = opened;
		const files = message.files.length ? message.files.map(storedFile) : undefined;
		const sentBy = message.sentBy && {
			sessionId: message.sentBy.agentId,
			title: message.sentBy.title,
			computerId: message.sentBy.computerId,
			computer: message.sentBy.computer,
		};
		const parts = texts(message);
		const bubbles = parts.length > 0 ? parts : files ? [{ text: "" }] : [];
		bubbles.forEach((part, i) => {
			const id = `agent:${message.id}#${i}`;
			this.given.add(id);
			out.push({
				message: {
					id,
					from: "user",
					content: part.text,
					children: [],
					...(i === 0 ? { machineMessageId: message.id } : {}),
					...(sentBy ? { sentBy: sentBy as Message["sentBy"] } : {}),
					...(files ? { files } : {}),
					...(message.command ? { command: message.command } : {}),
				},
				after,
				...(i === 0 && message.messageId ? { messageId: message.messageId } : {}),
			});
			after = id;
		});
		return out;
	}

	/** The id of what is shown above message `start`. */
	private before(start: number): string | undefined {
		const message = this.list[start - 1];
		if (!message) return undefined;
		if (message.role === "assistant") return this.idOf(start - 1);
		return `agent:${message.id}#${Math.max(texts(message).length - 1, 0)}`;
	}

	private answer(
		run: Run,
		target: Run | undefined
	): { message: Message; after?: string } | undefined {
		const messages = this.list.slice(run.start, run.end + 1);
		const written = messages.map((message) => message.parts.map(writePart));
		const content = written.flat().join("");
		const updates: MessageUpdate[] = [];
		/** How much of the content the records so far cover. */
		let covered = 0;
		let passed = 0;
		let passedLength = 0;
		const pieces = written.flat();
		const cover = (count: number) => {
			while (passed < Math.min(count, pieces.length)) passedLength += pieces[passed++].length;
			if (passedLength <= covered) return;
			const len = passedLength - covered;
			let record = this.covers.get(len);
			if (!record) {
				record = { type: MessageUpdateType.Stream, token: "", len };
				this.covers.set(len, record);
			}
			updates.push(record);
			covered = passedLength;
		};
		let parts = 0;
		const own = (update: AgentUpdate) => {
			if (update.type === "compaction") return;
			let drawn = this.made.get(update);
			if (!drawn) {
				drawn =
					update.type === "approval"
						? askUpdates(update)
						: [storedUpdate(update as Update, () => content)];
				this.made.set(update, drawn);
			}
			updates.push(...drawn);
		};
		messages.forEach((message, i) => {
			for (const update of message.updates) {
				cover(parts + update.afterPart);
				own(update);
			}
			parts += written[i].length;
		});
		const holds = target?.id === run.id;
		for (const [id, update] of this.loose) if (this.pins.get(id) === run.id) own(update);
		let state: MessageTurnStateUpdate | undefined;
		if (holds && this.turn) {
			const { state: name, serverNow, reason, retry } = this.turn;
			const running = runningState(name);
			// A failure the message itself records is not said twice.
			if (running || !updates.some((u) => u.type === MessageUpdateType.TurnState)) {
				const before = this.made.get(this.turn)?.[0] as MessageTurnStateUpdate | undefined;
				state = before ?? {
					type: MessageUpdateType.TurnState,
					state: running ? "running" : (name as "done" | "failed"),
					serverNow,
					...(reason ? { reason } : {}),
					...(retry ? { retry } : {}),
				};
				this.made.set(this.turn, [state]);
			}
		}
		const worth =
			content !== "" ||
			updates.length > 0 ||
			(state !== undefined && state.state !== "done") ||
			this.given.has(run.id);
		if (!worth) return undefined;
		if (updates.length > 0 || state) cover(pieces.length);
		if (state) updates.push(state);
		this.given.add(run.id);
		return {
			message: {
				id: run.id,
				from: "assistant",
				content,
				children: [],
				updates: updates.length ? updates : undefined,
				...(messages[0] ? { machineMessageId: messages[0].id } : {}),
			},
			after: this.before(run.start),
		};
	}
}

/**
 * A page of a transcript (`GET /agents/messages`), oldest first, as the frames the fold takes.
 * `turn` is the state of the newest answer, where the server told it.
 */
export function pageFrames(items: AgentMessage[], turn?: unknown): AgentStreamUpdate[] {
	const timeline = new AgentTimeline();
	const side = items.flatMap((message) =>
		timeline.apply("message", { message: structuredClone(message) })
	);
	if (turn) timeline.apply("state", turn as Fields);
	return [...side, ...timeline.flush()];
}
