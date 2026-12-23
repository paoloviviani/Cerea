import { describe, expect, it } from "vitest";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import type { Message } from "#lib/types/Message.ts";
import {
	TOOLS_OFF_NOTE,
	TOOLS_UNAVAILABLE_NOTE,
	toolsUnavailableNote,
} from "./toolsUnavailableNotice";

const PLAIN: Pick<Message, "updates">[] = [{}, { updates: [] }];
const WITH_CALL: Pick<Message, "updates">[] = [
	{
		updates: [
			{
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Call,
				uuid: "call-1",
				call: { name: "agent_start", parameters: {} },
			},
		],
	},
	{},
];

describe("toolsUnavailableNote", () => {
	it("says the model has no tools when they are off", () => {
		expect(toolsUnavailableNote({ toolsEnabled: false, messages: PLAIN })).toBe(TOOLS_OFF_NOTE);
	});

	it("does not blame a tool-capable model or advise another one", () => {
		expect(toolsUnavailableNote({ toolsEnabled: true, messages: PLAIN })).toBe(
			TOOLS_UNAVAILABLE_NOTE
		);
		expect(TOOLS_UNAVAILABLE_NOTE).not.toMatch(/\bmodel\b/i);
	});

	it("adds that earlier calls happened, so the model does not deny them", () => {
		for (const toolsEnabled of [true, false]) {
			expect(toolsUnavailableNote({ toolsEnabled, messages: PLAIN })).not.toContain("did run");
			expect(toolsUnavailableNote({ toolsEnabled, messages: WITH_CALL })).toContain("did run");
		}
	});
});
