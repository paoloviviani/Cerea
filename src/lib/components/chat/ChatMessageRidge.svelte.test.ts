import ChatMessage from "./ChatMessage.svelte";
import { render } from "vitest-browser-svelte";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 })));
afterEach(() => vi.unstubAllGlobals());

// The mountain-ridge mark is the "the model is working" signal: it must trail whatever
// has streamed for as long as the turn runs, so minutes of silence after a line of text
// (a tool call being generated upstream) never look like a dead turn. One mount per test.
const mount = (updates: unknown[], content: string, loading = true) =>
	render(ChatMessage, {
		message: { id: "m1", from: "assistant", content, children: [], updates },
		loading,
		isLast: true,
		readOnly: false,
	} as never);

const ridges = (el: HTMLElement) =>
	el.querySelectorAll('svg[aria-label="Generating response"]').length;

const runningCall = {
	type: "tool",
	subtype: "call",
	uuid: "u1",
	call: { name: "do_thing", parameters: {} },
};
const pendingQuestion = [
	{
		type: "tool",
		subtype: "call",
		uuid: "u2",
		call: { name: "ask_user_question", parameters: {} },
	},
	{
		type: "elicitation",
		subtype: "request",
		toolUuid: "u2",
		request: {
			elicitationId: "e9",
			source: "assistant",
			server: "",
			mode: "form",
			message: "",
			fields: [
				{
					kind: "select",
					name: "q1",
					title: "Storage",
					description: "Where?",
					required: true,
					multiple: false,
					options: [{ value: "S3", label: "S3" }],
				},
			],
		},
	},
];

describe("the working ridge after streamed text", () => {
	it("is drawn after non-empty text while the turn runs", () => {
		const text = "I'll write the full file now.";
		expect(ridges(mount([{ type: "stream", token: text }], text).baseElement)).toBe(1);
	});

	it("is drawn after text that followed a finished-tool round (nested path)", () => {
		const finished = [
			runningCall,
			{
				type: "tool",
				subtype: "result",
				uuid: "u1",
				result: {
					status: 0,
					call: { name: "do_thing", parameters: {} },
					outputs: [{ text: "ok" }],
					display: true,
				},
			},
			{ type: "stream", token: "Now writing the page." },
		];
		expect(ridges(mount(finished, "Now writing the page.").baseElement)).toBe(1);
	});

	it("is gone once the turn has ended", () => {
		const text = "All done.";
		expect(ridges(mount([{ type: "stream", token: text }], text, false).baseElement)).toBe(0);
	});

	it("is not drawn while the turn waits on the user's answer", () => {
		expect(ridges(mount(pendingQuestion, "").baseElement)).toBe(0);
	});

	it("is not doubled when a running tool card already shows progress", () => {
		expect(ridges(mount([runningCall], "").baseElement)).toBeLessThanOrEqual(0);
	});
});
