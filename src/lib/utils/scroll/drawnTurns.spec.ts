import { describe, it, expect } from "vitest";
import {
	batchStart,
	drawnWindow,
	holdsOpenAsk,
	initialStart,
	openAskBefore,
	windowAt,
	DRAW_BATCH_MESSAGES,
	type DrawnTurn,
} from "./drawnTurns";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageElicitationUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";

const message = (id: string, from: Message["from"], updates?: MessageUpdate[]): Message => ({
	id,
	from,
	content: `text of ${id}`,
	children: [],
	...(updates ? { updates } : {}),
});

/** `count` two-message turns. */
const chat = (prefix: string, count: number): DrawnTurn[] =>
	Array.from({ length: count }, (_, i) => ({
		key: `${prefix}u${i}`,
		messages: [message(`${prefix}u${i}`, "user"), message(`${prefix}a${i}`, "assistant")],
	}));

const ask = {
	type: MessageUpdateType.Elicitation,
	subtype: MessageElicitationUpdateType.Request,
	request: { elicitationId: "e1" },
} as unknown as MessageUpdate;
const answer = {
	type: MessageUpdateType.Elicitation,
	subtype: MessageElicitationUpdateType.Resolved,
	elicitationId: "e1",
} as unknown as MessageUpdate;
const run = (runner?: "server") =>
	({
		type: MessageUpdateType.CodeExecution,
		subtype: MessageCodeExecutionUpdateType.Request,
		executionId: "x1",
		runner,
	}) as unknown as MessageUpdate;

describe("the batch of turns", () => {
	it("takes whole turns until it holds the batch", () => {
		const turns = chat("", 60);
		expect(batchStart(turns, 60)).toBe(60 - DRAW_BATCH_MESSAGES / 2);
		expect(batchStart(turns, 40)).toBe(20);
		expect(batchStart(turns, 5)).toBe(0);
		turns[59].messages.push(message("extra", "assistant"));
		// 3 + 2 * 19 = 41: the turn that crosses the line comes whole.
		expect(batchStart(turns, 60)).toBe(40);
		expect(batchStart([], 0)).toBe(0);
	});
});

describe("a card that waits", () => {
	it("is an unanswered question, approval or run of this page", () => {
		expect(holdsOpenAsk(message("a", "assistant", [ask]))).toBe(true);
		expect(holdsOpenAsk(message("a", "assistant", [ask, answer]))).toBe(false);
		expect(holdsOpenAsk(message("a", "assistant", [run()]))).toBe(true);
		expect(holdsOpenAsk(message("a", "assistant", [run("server")]))).toBe(false);
		expect(holdsOpenAsk(message("a", "assistant"))).toBe(false);
	});

	it("keeps its turn in the initial window", () => {
		const turns = chat("", 60);
		turns[7].messages[1].updates = [ask];
		expect(initialStart(turns)).toBe(7);
		turns[7].messages[1].updates = [ask, answer];
		expect(initialStart(turns)).toBe(40);
	});
});

describe("the drawn window", () => {
	const long = chat("l", 60);

	it("opens on the newest turns", () => {
		expect(drawnWindow(undefined, "one", long).start).toBe(40);
		expect(drawnWindow(undefined, "one", chat("s", 3)).start).toBe(0);
	});

	it("never un-draws as turns arrive at the end", () => {
		const open = drawnWindow(undefined, "one", long);
		const more = [...long, ...chat("new", 30)];
		expect(drawnWindow(open, "one", more).start).toBe(40);
	});

	it("keeps what was revealed", () => {
		const revealed = windowAt("one", long, 20);
		expect(drawnWindow(revealed, "one", long).start).toBe(20);
	});

	// Turns mounted here would push the reader down with nothing holding the view.
	it("keeps its start on a shorter list that still reaches it", () => {
		const open = drawnWindow(undefined, "one", long);
		expect(drawnWindow(open, "one", long.slice(0, 45)).start).toBe(40);
		expect(drawnWindow(open, "one", long.slice(0, 41)).start).toBe(40);
	});

	it("opens again on a list that no longer reaches its start", () => {
		const open = drawnWindow(undefined, "one", long);
		expect(drawnWindow(open, "one", long.slice(0, 40)).start).toBe(20);
		expect(drawnWindow(open, "one", long.slice(0, 2)).start).toBe(0);
	});

	it("leaves a card that turns up above the window to the column", () => {
		const open = drawnWindow(undefined, "one", long);
		const turns = chat("l", 60);
		turns[7].messages[1].updates = [ask];
		expect(drawnWindow(open, "one", turns).start).toBe(40);
		expect(openAskBefore(turns, 40)).toBe(7);
		expect(openAskBefore(turns, 7)).toBe(7);
	});

	it("starts over for another conversation", () => {
		const revealed = windowAt("one", long, 0);
		expect(drawnWindow(revealed, "two", chat("o", 60)).start).toBe(40);
	});

	// The page changes the key first and the messages in the next flush.
	it.each([
		["short to long", chat("s", 2), chat("l", 60), 40],
		["long to short", chat("l", 60), chat("s", 2), 0],
		["long to long", chat("m", 90), chat("l", 60), 40],
	])("starts over when the messages follow the key: %s", (_, from, to, expected) => {
		let state = drawnWindow(undefined, "one", from);
		state = drawnWindow(state, "two", from);
		expect(drawnWindow(state, "two", to).start).toBe(expected);
	});

	it.each([
		["short to long", chat("s", 2), chat("l", 60), 40],
		["long to short", chat("l", 60), chat("s", 2), 0],
	])("starts over when the key follows the messages: %s", (_, from, to, expected) => {
		let state = drawnWindow(undefined, "one", from);
		state = drawnWindow(state, "one", to);
		expect(state.start).toBe(expected);
		expect(drawnWindow(state, "two", to).start).toBe(expected);
	});

	it("is the same transcript when every id changes", () => {
		const revealed = windowAt("one", long, 20);
		const rekeyed = long.map((turn) => ({
			key: `new-${turn.key}`,
			messages: turn.messages.map((m) => ({ ...m, id: `new-${m.id}` })),
		}));
		// The text is what is left to recognise it by.
		expect(drawnWindow(revealed, "one", rekeyed).start).toBe(20);
	});

	it("is the same transcript on a branch switch that shares no turn", () => {
		const revealed = windowAt("one", long, 20);
		const other = chat("b", 60);
		expect(drawnWindow(revealed, "one", other, true).start).toBe(20);
		expect(drawnWindow(revealed, "one", other).start).toBe(40);
	});
});
