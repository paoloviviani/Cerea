import { describe, expect, it } from "vitest";
import { TurnTimeoutError, armTurnCap, untilCapped } from "$lib/server/generation/turnCap";
import type { EndpointMessage } from "$lib/server/endpoints/endpoints";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";
import {
	danglingToolCalls,
	interruptedMessage,
	placeholderResult,
	recordInterruptedCalls,
} from "./interruptedCalls";
import { prepareMessagesWithFiles } from "./prepareFiles";

const call = (uuid: string, name: string): MessageUpdate => ({
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Call,
	uuid,
	call: { name, parameters: { goal: "copy the description" } },
});
const result = (uuid: string): MessageUpdate => ({
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Error,
	uuid,
	message: "done elsewhere",
});

const replay = async (updates: MessageUpdate[], interrupted?: boolean) => {
	const messages: EndpointMessage[] = [
		{ from: "user", content: "go" },
		{ from: "assistant", content: "", updates, ...(interrupted ? { interrupted } : {}) },
	];
	const prepared = await prepareMessagesWithFiles(
		messages,
		(() => {
			throw new Error("no images here");
		}) as never,
		false,
		{ replayToolHistory: true }
	);
	return prepared.flatMap((m) => (m.role === "tool" ? [String(m.content)] : []));
};

describe("a cut turn answers its tool calls with the reason", () => {
	it("finds the calls that have no outcome, and none that were answered", () => {
		expect(danglingToolCalls([call("a", "browse"), call("b", "web_search"), result("b")])).toEqual([
			{ uuid: "a", name: "browse" },
		]);
	});

	it("a browse call cut by the user's Stop is recorded with that reason", async () => {
		const updates = [call("a", "browse")];
		const cut = recordInterruptedCalls(updates, "the user stopped the turn", {
			conversationId: "c1",
			where: "test",
		});
		expect(cut).toHaveLength(1);
		const [text] = await replay([...updates, ...cut]);
		expect(text).toBe(`Error: ${interruptedMessage("the user stopped the turn")}`);
		expect(text).toContain("the user stopped the turn");
		expect(text).toContain("check the current state before repeating it");
	});

	it("a turn cut by the time limit: the stream is released and the call is answered", async () => {
		// A browse call that never returns, under a 1-minute cap that fires at once.
		const ctrl = new AbortController();
		const timer = armTurnCap(ctrl, 0.0001);
		const updates: MessageUpdate[] = [];
		async function* turn(): AsyncGenerator<MessageUpdate> {
			yield call("a", "browse");
			await new Promise(() => {}); // hangs: the sub-agent never gets back
		}
		let caught: unknown;
		try {
			for await (const u of untilCapped(turn(), ctrl.signal, 10)) updates.push(u);
		} catch (err) {
			caught = err;
		}
		clearTimeout(timer);
		expect(caught).toBeInstanceOf(TurnTimeoutError);
		const cut = recordInterruptedCalls(
			updates,
			`the turn hit its time limit (${(caught as Error).message})`,
			{ conversationId: "c1", where: "test" }
		);
		const [text] = await replay([...updates, ...cut]);
		expect(text).toContain("the turn hit its time limit");
		expect(text).not.toContain("a result was recorded");
	});

	it("a call with no record at all (the process died) gets a placeholder that says what is known", async () => {
		const [stopped] = await replay([call("a", "browse")], true);
		expect(stopped).toBe(placeholderResult(true));
		expect(stopped).toContain("the turn was stopped, or the server running it went away");
		const [unknown] = await replay([call("a", "browse")]);
		expect(unknown).toBe(placeholderResult(undefined));
		expect(unknown).toContain("the reason was not saved");
		expect(unknown.startsWith("Error: interrupted before a result was recorded")).toBe(true);
	});
});
