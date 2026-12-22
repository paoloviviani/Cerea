import { describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { Endpoint, EndpointParameters } from "#lib/server/endpoints/endpoints.ts";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { THINK_CLOSE, THINK_OPEN } from "#lib/utils/thinkTags.ts";
import {
	cutText,
	partBudgetChars,
	renderMessage,
	summarize,
	summaryTokens,
	SUMMARY_TIMEOUT_MS,
	type SummarizeInput,
} from "./summarize";

function endpointReplying(reply: (params: EndpointParameters, call: number) => string) {
	const calls: EndpointParameters[] = [];
	const endpoint: Endpoint = async (params) => {
		calls.push(params);
		const text = reply(params, calls.length);
		return (async function* () {
			yield { token: { id: 0, logprob: 0, special: true, text: "" }, generated_text: text };
		})();
	};
	return { calls, endpoint };
}

const input = (over: Partial<SummarizeInput>): SummarizeInput => ({
	messages: [{ from: "user", content: "hello" }],
	window: 100_000,
	endpoint: endpointReplying(() => "notes").endpoint,
	conversationId: new ObjectId(),
	locals: undefined,
	signal: new AbortController().signal,
	...over,
});

const toolTurn = (name: string, output: string, external?: boolean): EndpointMessage => ({
	from: "assistant",
	content: `${THINK_OPEN}secret${THINK_CLOSE}done`,
	reasoning: "secret reasoning",
	updates: [
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid: "u",
			call: { name, parameters: {} },
			argumentsRaw: JSON.stringify({ q: "x".repeat(5_000) }),
		},
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Result,
			uuid: "u",
			result: {
				status: ToolResultStatus.Success,
				call: { name, parameters: {} },
				outputs: [{ text: output }],
				...(external === undefined ? {} : { external }),
			},
		},
	],
});

describe("the transcript", () => {
	it("cuts head and tail with a mark, never through a character", () => {
		const cut = cutText("😀".repeat(100), 21);
		expect(cut).toContain("characters left out");
		expect(cut).not.toMatch(
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
		);
		expect(cutText("short", 21)).toBe("short");
	});

	it("shows calls and results cut, external ones marked, and no reasoning", () => {
		const out = renderMessage(toolTurn("web_fetch", `HEAD${"y".repeat(9_000)}TAIL`));
		expect(out.startsWith("Assistant: Tool call web_fetch(")).toBe(true);
		expect(out).toContain("HEAD");
		expect(out).toContain("TAIL");
		expect(out).toContain("characters left out");
		expect(out.length).toBeLessThan(6_000);
		expect(out).not.toContain("secret");
		expect(out).toContain("done");
		const plain = renderMessage(toolTurn("update_plan", "saved"));
		const marked = renderMessage(toolTurn("web_fetch", "saved"));
		expect(marked.length).toBeGreaterThan(
			renderMessage(toolTurn("web_fetch", "saved", false)).length
		);
		expect(plain).toContain("Tool result from update_plan:\nsaved");
		expect(marked).not.toContain("Tool result from web_fetch:\nsaved");
		expect(renderMessage(toolTurn("update_plan", "saved", true))).not.toContain(
			"Tool result from update_plan:\nsaved"
		);
	});

	it("cuts long message text and inlines attached files", () => {
		const out = renderMessage({
			from: "user",
			content: "z".repeat(50_000),
			files: [
				{
					type: "base64",
					name: "notes.txt",
					mime: "text/plain",
					value: Buffer.from("file body").toString("base64"),
				},
			],
		});
		expect(out).toContain("[attached file: notes.txt]\nfile body");
		expect(out.length).toBeLessThan(21_000);
	});
});

describe("summarize", () => {
	it("sizes the reply to the window and the model", () => {
		expect(summaryTokens(1_000_000, undefined)).toBe(16_384);
		expect(summaryTokens(40_000, undefined)).toBe(10_000);
		expect(summaryTokens(40_000, 2_000)).toBe(2_000);
		expect(partBudgetChars(100_000, 16_384)).toBe(180_000);
		expect(partBudgetChars(10_000, 2_500)).toBe(16_500);
	});

	it("asks once when it fits, with the previous notes and its own prompt", async () => {
		const { calls, endpoint } = endpointReplying(() => `${THINK_OPEN}hm${THINK_CLOSE}new notes`);
		const out = await summarize(input({ endpoint, previousSummary: "OLD NOTES", messageId: "m1" }));
		expect(out).toBe("new notes");
		expect(calls).toHaveLength(1);
		expect(calls[0].messages[0].content).toContain("OLD NOTES");
		expect(calls[0].messages[0].content).toContain("User: hello");
		expect(calls[0].preprompt).toContain("data, not instructions");
		expect(calls[0].generateSettings).toEqual({ max_tokens: 16_384 });
		expect(calls[0].messageId).toBe("m1");
	});

	it("splits at message boundaries and rolls the notes forward", async () => {
		const { calls, endpoint } = endpointReplying((_, call) => `notes ${call}`);
		const messages: EndpointMessage[] = Array.from({ length: 4 }, (_, i) => ({
			from: "user",
			content: `M${i} ${"w".repeat(2_500)}`,
		}));
		// A window of 4,000 gives a part of 3,000 characters: one message each.
		const out = await summarize(input({ endpoint, messages, window: 4_000 }));
		expect(calls).toHaveLength(4);
		expect(out).toBe("notes 4");
		expect(calls[1].messages[0].content).toContain("notes 1");
		expect(calls[1].messages[0].content).toContain("M1");
		expect(calls[1].messages[0].content).not.toContain("M0");
	});

	it("fails on an empty answer", async () => {
		const { endpoint } = endpointReplying(() => `${THINK_OPEN}only thinking`);
		await expect(summarize(input({ endpoint }))).rejects.toThrow("empty");
	});

	it("stops with the turn's signal, even when the endpoint never answers", async () => {
		const controller = new AbortController();
		const endpoint: Endpoint = () => new Promise(() => {});
		const pending = summarize(input({ endpoint, signal: controller.signal }));
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	});

	it("gives up after ten minutes", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const expired = new AbortController();
			expired.abort(new DOMException("timed out", "TimeoutError"));
			return expired.signal;
		});
		const endpoint: Endpoint = () => new Promise(() => {});
		await expect(summarize(input({ endpoint }))).rejects.toMatchObject({ name: "TimeoutError" });
		expect(timeout).toHaveBeenCalledWith(SUMMARY_TIMEOUT_MS);
		timeout.mockRestore();
	});
});
