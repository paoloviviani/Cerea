import { describe, expect, it } from "vitest";
import {
	MessageElicitationUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
} from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import { keepOlderMessages } from "./keepOlderMessages.ts";

const msg = (id: string, from: "user" | "assistant", content = id): Message => ({
	id: `client-${id}-${Math.random()}`,
	machineMessageId: id,
	from,
	content,
	children: [],
});
const turn = (n: number) => [msg(`u${n}`, "user"), msg(`m${n}`, "assistant")];
const ids = (messages: Message[] | null) => messages?.map((m) => m.machineMessageId);
/** A page that starts in the middle of the turn answering `u1`. */
const tail = (content: string, updates?: unknown[]): Message => ({
	...msg("m1-step9", "assistant", content),
	...(updates ? { updates: updates as Message["updates"] } : {}),
});
const call = {
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Call,
	uuid: "t1",
	call: { name: "bash", parameters: {} },
};
const result = {
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Result,
	uuid: "t1",
	result: { status: "success", call: call.call, outputs: [{ text: "ok" }] },
};
const state = (value: string, serverNow = 1) => ({
	type: MessageUpdateType.TurnState,
	state: value,
	serverNow,
});
/** The turn a person steered while it ran: the prompt, its turn, the steer and its answer. */
const steered = (turnSoFar: Partial<Message>) => [
	...turn(1).slice(0, 1),
	{ ...msg("m1", "assistant", "First half, second half."), ...turnSoFar },
	...turn(2),
];

describe("keepOlderMessages", () => {
	it("keeps what is older than the newest page", () => {
		const shown = [...turn(1), ...turn(2)];
		const joined = keepOlderMessages(shown, [...turn(2), ...turn(3)]);

		expect(ids(joined)).toEqual(["u1", "m1", "u2", "m2", "u3", "m3"]);
		expect(joined?.[0]).toBe(shown[0]);
	});

	it("joins at the next prompt when the page starts in the middle of a turn", () => {
		const shown = [...turn(1), ...turn(2)];
		const joined = keepOlderMessages(shown, [tail("1"), ...turn(2)]);

		expect(ids(joined)).toEqual(["u1", "m1", "u2", "m2"]);
		expect(joined?.[1]).toBe(shown[1]);
	});

	it.each([
		["nothing is shared", [...turn(1)], [...turn(3)]],
		["nothing is older", [...turn(2)], [...turn(2), ...turn(3)]],
		["a message is gone", [...turn(1), ...turn(2), ...turn(3)], [...turn(2)]],
		["the order differs", [...turn(1), ...turn(2)], [turn(2)[0], msg("other", "assistant")]],
		["a prompt says something else", [...turn(1), ...turn(2)], [msg("u2", "user", "changed")]],
	])("does not join when %s", (_, shown, fresh) => {
		expect(keepOlderMessages(shown, fresh)).toBeNull();
	});

	it("joins when what the page holds of the turn is all on screen", () => {
		const shown = steered({ updates: [call, result, state("done")] as Message["updates"] });
		const fresh = [tail("second half.", [call, result, state("done", 2)]), ...turn(2)];

		expect(ids(keepOlderMessages(shown, fresh))).toEqual(["u1", "m1", "u2", "m2"]);
	});

	it.each([
		["the end of the answer", {}, tail("second half. And more.")],
		["a tool result", { updates: [call] }, tail("", [call, result])],
		["a tool call", {}, tail("second half.", [call])],
		["how the turn ended", { updates: [state("running")] }, tail("half.", [state("done")])],
		[
			"a waiting ask",
			{
				updates: [
					{
						type: MessageUpdateType.Elicitation,
						subtype: MessageElicitationUpdateType.Request,
						request: { elicitationId: "a" },
					},
				],
			},
			tail("half.", [
				{
					type: MessageUpdateType.Elicitation,
					subtype: MessageElicitationUpdateType.Request,
					request: { elicitationId: "a" },
				},
			]),
		],
		["anything to check by", {}, tail("")],
	])("does not join at a later prompt when the screen may lack %s", (_, shownTurn, part) => {
		const shown = steered(shownTurn as Partial<Message>);

		expect(keepOlderMessages(shown, [part, ...turn(2)])).toBeNull();
	});

	it("does not join at a later prompt when the page holds several messages before it", () => {
		const shown = [...turn(1), ...turn(2)];

		expect(keepOlderMessages(shown, [tail("1"), tail("1"), ...turn(2)])).toBeNull();
	});

	it.each([
		["a tool call still open", { updates: [call] }],
		["its turn still running", { updates: [state("running")] }],
	])("does not join at the page's first message after %s", (_, shownTurn) => {
		const shown = steered(shownTurn as Partial<Message>);

		expect(keepOlderMessages(shown, turn(2))).toBeNull();
	});

	it("does not join at a prompt the screen shows no answer to", () => {
		// A steer left before its answer: the turn above it may have gone on.
		const shown = [...turn(1), msg("u2", "user")];

		expect(keepOlderMessages(shown, turn(2))).toBeNull();
	});

	it("does not look past the page's first prompt", () => {
		const shown = [...turn(1), ...turn(2)];
		const fresh = [tail("1"), msg("u9", "user"), ...turn(2)];

		expect(keepOlderMessages(shown, fresh)).toBeNull();
	});

	it("drops an older unanswered ask, which the page would bring back if it still waited", () => {
		const request = (id: string) => ({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Request,
			request: { elicitationId: id },
		});
		const asked = {
			...msg("m1", "assistant"),
			updates: [
				request("waiting"),
				request("done"),
				{
					type: MessageUpdateType.Elicitation,
					subtype: MessageElicitationUpdateType.Resolved,
					elicitationId: "done",
				},
			] as Message["updates"],
		};

		const joined = keepOlderMessages([asked, ...turn(2)], turn(2));

		expect(JSON.stringify(joined?.[0].updates)).not.toContain("waiting");
		expect(joined?.[0].updates).toHaveLength(2);
	});
});
