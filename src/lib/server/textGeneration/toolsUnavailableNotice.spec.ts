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
	it("says the model has no tools when they are off, with or without earlier calls", () => {
		expect(toolsUnavailableNote({ toolsEnabled: false, messages: PLAIN })).toBe(TOOLS_OFF_NOTE);
		expect(toolsUnavailableNote({ toolsEnabled: false, messages: WITH_CALL })).toBe(TOOLS_OFF_NOTE);
	});

	it("warns a tool-capable model only when earlier answers called tools", () => {
		expect(toolsUnavailableNote({ toolsEnabled: true, messages: WITH_CALL })).toBe(
			TOOLS_UNAVAILABLE_NOTE
		);
		expect(toolsUnavailableNote({ toolsEnabled: true, messages: PLAIN })).toBeUndefined();
	});

	it("does not blame a tool-capable model or advise another one", () => {
		expect(TOOLS_UNAVAILABLE_NOTE).not.toMatch(/model/i);
	});
});
