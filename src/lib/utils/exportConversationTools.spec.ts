import { describe, it, expect } from "vitest";
import type { Message } from "#lib/types/Message.ts";
import {
	MessageElicitationUpdateType,
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";
import { exportConversationToMarkdown, exportFilename } from "./exportConversationMarkdown";
import { exportConversationToJson } from "./exportConversationJson";
import { stripUrlCredentials } from "./exportToolTimeline";

const BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

const call = (uuid: string, name: string, parameters: Record<string, string | number | boolean>) =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Call,
		uuid,
		call: { name, parameters },
	}) as MessageUpdate;

const success = (uuid: string, name: string, outputs: Record<string, unknown>[]) =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Result,
		uuid,
		result: { status: ToolResultStatus.Success, call: { name, parameters: {} }, outputs },
	}) as MessageUpdate;

const approval = (id: string, tool: string, args: Record<string, unknown>): MessageUpdate[] => [
	{
		type: MessageUpdateType.Elicitation,
		subtype: MessageElicitationUpdateType.Request,
		request: {
			elicitationId: id,
			server: "Files",
			mode: "form",
			message: "Allow?",
			toolApproval: { tool, args },
		},
	} as MessageUpdate,
];

function fixture(): Message[] {
	const updates: MessageUpdate[] = [
		call("t1", "web_search", { query: "cerea export", filters: JSON.stringify({ lang: "en" }) }),
		success("t1", "web_search", [{ text: "Result with ``` inside a fence" }]),
		call("t2", "screenshot", { url: "https://example.com/page" }),
		success("t2", "screenshot", [
			{ content: [{ type: "image", data: BASE64, mimeType: "image/png" }], text: "Taken." },
		]),
		call("t3", "read_file", { path: "/missing.txt" }),
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Error,
			uuid: "t3",
			message: "ENOENT: no such file",
		} as MessageUpdate,
		call("t4", "write_file", { path: "/a.txt", content: "hi" }),
		...approval("e1", "write_file", { path: "/a.txt" }),
		{
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Resolved,
			elicitationId: "e1",
			action: "accept",
			resolution: "user",
			content: { scope: "always" },
		} as MessageUpdate,
		success("t4", "write_file", [{ text: "Wrote 2 bytes" }]),
		call("t5", "delegate", { task: "look into it" }),
		{
			type: MessageUpdateType.SubAgent,
			uuid: "t5",
			title: "Look into it",
			model: "m-small",
			status: "done",
			steps: [{ tool: "web_search", label: "searching cerea", outcome: "ok" }],
		} as MessageUpdate,
		success("t5", "delegate", [{ text: "Found it." }]),
		{
			type: MessageUpdateType.BackgroundTask,
			taskId: "child-1",
			state: "completed",
			text: "All done",
		} as MessageUpdate,
	];
	return [
		{ id: "u1", from: "user", content: "Do it" },
		{ id: "a1", from: "assistant", content: "Done.", updates },
	];
}

describe("export of an answer given for the task", () => {
	it('says "approved for this task"', () => {
		const messages = fixture();
		const resolved = messages[1].updates?.find(
			(u) =>
				u.type === MessageUpdateType.Elicitation &&
				u.subtype === MessageElicitationUpdateType.Resolved
		) as { content?: Record<string, string> };
		resolved.content = { scope: "task" };
		const markdown = exportConversationToMarkdown({
			title: "Tools",
			conversationId: "abc123",
			messages,
			includeToolCalls: true,
		});
		expect(markdown).toContain("approved for this task");
	});
});

describe("export with tool calls", () => {
	const markdown = exportConversationToMarkdown({
		title: "Tools",
		conversationId: "abc123",
		messages: fixture(),
		includeToolCalls: true,
	});

	it("lists every call in order, each in a collapsed block", () => {
		const order = ["web_search", "screenshot", "read_file", "write_file", "delegate"].map((n) =>
			markdown.indexOf(`<summary>Tool: \`${n}\``)
		);
		expect(order.every((i) => i >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(markdown).not.toContain("_Used 5 tools");
		// Tools come before the answer.
		expect(markdown.indexOf("Done.")).toBeGreaterThan(order[4]);
	});

	it("pretty-prints arguments and expands JSON text", () => {
		expect(markdown).toContain('"query": "cerea export"');
		expect(markdown).toContain('"lang": "en"');
	});

	it("keeps results in full and out-fences backticks inside them", () => {
		expect(markdown).toContain("Result with ``` inside a fence");
		expect(markdown).toContain("````\nResult with ``` inside a fence\n````");
	});

	it("names an image result and never inlines its bytes", () => {
		expect(markdown).toContain("- Image: image/png");
		expect(markdown).not.toContain(BASE64);
	});

	it("shows errors and approval outcomes", () => {
		expect(markdown).toContain("(error)");
		expect(markdown).toContain("ENOENT: no such file");
		expect(markdown).toContain("**Approval:** always allowed");
	});

	it("includes the sub-agent steps and the background task", () => {
		expect(markdown).toContain("**Sub-agent:** Look into it, m-small, done");
		expect(markdown).toContain("web_search: searching cerea");
		expect(markdown).toContain("Background task");
		expect(markdown).toContain("All done");
	});

	it("falls back to the summary line when tool calls are off", () => {
		const plain = exportConversationToMarkdown({
			title: "Tools",
			conversationId: "abc123",
			messages: fixture(),
		});
		expect(plain).toContain("_Used 5 tools:");
		expect(plain).not.toContain("<summary>Tool:");
	});

	it("records a declined approval", () => {
		const messages = fixture();
		const updates = messages[1].updates ?? [];
		const resolved = updates.find(
			(u) => u.type === MessageUpdateType.Elicitation && u.subtype === "resolved"
		) as { action: string; content?: unknown };
		resolved.action = "decline";
		resolved.content = undefined;
		const md = exportConversationToMarkdown({
			title: "T",
			conversationId: "abc123",
			messages,
			includeToolCalls: true,
		});
		expect(md).toContain("**Approval:** declined");
	});
});

describe("JSON export", () => {
	const parsed = JSON.parse(
		exportConversationToJson({ title: "Tools", conversationId: "abc123", messages: fixture() })
	);

	it("carries messages, tool calls, results and metadata", () => {
		expect(parsed.format).toBe("cerea-conversation-export");
		expect(parsed.conversation.title).toBe("Tools");
		expect(parsed.includesToolCalls).toBe(true);
		expect(parsed.messages).toHaveLength(2);
		const assistant = parsed.messages[1];
		expect(assistant.content).toBe("Done.");
		expect(assistant.toolCalls.map((t: { name: string }) => t.name)).toEqual([
			"web_search",
			"screenshot",
			"read_file",
			"write_file",
			"delegate",
		]);
		expect(assistant.toolCalls[0].arguments).toEqual({
			query: "cerea export",
			filters: { lang: "en" },
		});
		expect(assistant.toolCalls[0].result.text).toContain("```");
	});

	it("references images, reports errors and approvals, sub-agents and events", () => {
		const calls = parsed.messages[1].toolCalls;
		expect(JSON.stringify(parsed)).not.toContain(BASE64);
		expect(calls[1].result.files).toEqual([
			{ kind: "image", mimeType: "image/png", size: expect.any(Number) },
		]);
		expect(calls[2].result).toMatchObject({ status: "error", text: "ENOENT: no such file" });
		expect(calls[3].approval).toEqual({ outcome: "always allowed" });
		expect(calls[4].subAgent.steps[0].label).toBe("searching cerea");
		expect(parsed.messages[1].events[0]).toMatchObject({
			kind: "backgroundTask",
			state: "completed",
		});
	});

	it("leaves tool calls out when asked", () => {
		const slim = JSON.parse(
			exportConversationToJson({
				title: "T",
				conversationId: "abc123",
				messages: fixture(),
				includeToolCalls: false,
			})
		);
		expect(slim.includesToolCalls).toBe(false);
		expect(slim.messages[1].toolCalls).toBeUndefined();
	});
});

describe("code-mode nested calls", () => {
	const nestedCall = (uuid: string, name: string, parentUuid: string) =>
		({
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Call,
			uuid,
			call: { name, parameters: { q: name } },
			parentUuid,
		}) as MessageUpdate;

	const message = (updates: MessageUpdate[]): Message[] =>
		[
			{ id: "u1", from: "user", content: "go" },
			{ id: "a1", from: "assistant", content: "done", updates },
		] as unknown as Message[];

	const updates = (): MessageUpdate[] => [
		call("run", "execute_code", { code: "tools.call('a')" }),
		nestedCall("n1", "web_search", "run"),
		success("n1", "web_search", [{ text: "found it" }]),
		nestedCall("n2", "fetch", "run"),
		{
			type: MessageUpdateType.Tool,
			subtype: MessageToolUpdateType.Error,
			uuid: "n2",
			message: "boom",
		} as MessageUpdate,
		success("run", "execute_code", [{ text: "printed" }]),
		// Parent never seen: stays top-level.
		nestedCall("o1", "orphan", "missing"),
	];

	it("nests calls under their parent in JSON", () => {
		const parsed = JSON.parse(
			exportConversationToJson({
				title: "T",
				conversationId: "abc123",
				messages: message(updates()),
				includeToolCalls: true,
			})
		);
		const calls = parsed.messages[1].toolCalls;
		expect(calls.map((c: { name: string }) => c.name)).toEqual(["execute_code", "orphan"]);
		expect(calls[0].toolCalls.map((c: { name: string }) => c.name)).toEqual([
			"web_search",
			"fetch",
		]);
		expect(calls[0].toolCalls[0].result.text).toBe("found it");
		expect(calls[0].toolCalls[1].result).toMatchObject({ status: "error", text: "boom" });
		expect(calls[0].result.text).toBe("printed");
	});

	it("renders them under the code run in Markdown", () => {
		const md = exportConversationToMarkdown({
			title: "T",
			conversationId: "abc123",
			messages: message(updates()),
			includeToolCalls: true,
		});
		const run = md.indexOf("Tool: `execute_code`");
		const heading = md.indexOf("**Calls made by the code** (2 calls, in order)");
		const first = md.indexOf("Call made by the code: `web_search` (done)");
		const second = md.indexOf("Call made by the code: `fetch` (error)");
		const orphan = md.indexOf("Tool: `orphan`");
		expect(run).toBeGreaterThan(-1);
		expect(heading).toBeGreaterThan(run);
		expect(first).toBeGreaterThan(heading);
		expect(second).toBeGreaterThan(first);
		expect(orphan).toBeGreaterThan(second);
		expect(md).not.toContain("Tool: `web_search`");
		expect(md).not.toContain("Tool: `fetch`");
	});
});

describe("export helpers", () => {
	it("names the JSON file", () => {
		expect(exportFilename("My Chat", "abc123def456", "json")).toBe("my-chat-def456.json");
	});

	it("strips credentials from a URL", () => {
		expect(stripUrlCredentials("https://user:pw@example.com/a?b=1")).toBe(
			"https://example.com/a?b=1"
		);
		expect(stripUrlCredentials("https://example.com/")).toBe("https://example.com/");
	});
});
