import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import ChatMessage from "./ChatMessage.svelte";
import { MessageToolUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 })));
afterEach(() => vi.unstubAllGlobals());

const call = (uuid: string, name = "delegate") => ({
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Call,
	uuid,
	call: { name, parameters: { task: "do the thing" } },
	...(name === "delegate" ? { builtin: true } : {}),
});
const result = (uuid: string, text: string, name = "delegate") => ({
	type: MessageUpdateType.Tool,
	subtype: MessageToolUpdateType.Result,
	uuid,
	result: {
		status: "success",
		call: { name, parameters: {} },
		outputs: [{ text }],
		display: true,
	},
});
const bash = (uuid: string) => [call(uuid, "bash"), result(uuid, "ok", "bash")];
const sub = (
	uuid: string,
	title: string,
	status: "running" | "done" = "running",
	activity?: string
) => ({
	type: MessageUpdateType.SubAgent,
	uuid,
	title,
	model: "Big One",
	status,
	...(activity ? { activity } : {}),
	steps: [],
});

const mount = (updates: unknown[], opts: { loading?: boolean; content?: string } = {}) =>
	render(ChatMessage, {
		message: {
			id: "m1",
			from: "assistant",
			content: opts.content ?? "Both are permissive.",
			children: [],
			updates,
		},
		loading: opts.loading ?? false,
		isLast: true,
		readOnly: false,
	} as never);

const text = (view: Awaited<ReturnType<typeof mount>>) => view.baseElement.textContent ?? "";
const cards = (view: Awaited<ReturnType<typeof mount>>) =>
	view.baseElement.querySelectorAll('[data-testid="subagent-card"]');

describe("sub-agent cards inside a message", () => {
	it("streaming: each sub-agent is its own card with a live line, and no 'Called' row for it", async () => {
		const view = await mount(
			[
				call("a"),
				call("b"),
				sub("a", "Licence of A", "running", "searching “A licence”"),
				sub("b", "Licence of B", "running", "reading b.test/license"),
			],
			{ loading: true, content: "" }
		);
		expect(cards(view)).toHaveLength(2);
		const out = text(view);
		expect(out).toContain("Licence of A");
		expect(out).toContain("Licence of B");
		expect(out).toContain("searching “A licence”");
		expect(out).toContain("reading b.test/license");
		expect(out).not.toContain("Used tool delegate");
		expect(out).not.toContain("Calling tool");
	});

	it("finished: the cards are not folded into 'Used N tools', and show their answers", async () => {
		const view = await mount([
			...bash("x"),
			call("a"),
			call("b"),
			sub("a", "Licence of A", "done"),
			sub("b", "Licence of B", "done"),
			result("a", "A is MIT."),
			result("b", "B is Apache-2.0."),
		]);
		expect(cards(view)).toHaveLength(2);
		const out = text(view);
		expect(out).toContain("A is MIT.");
		expect(out).toContain("B is Apache-2.0.");
		// the bash call keeps its own row; the delegate calls add no tool count to it
		expect(out).toContain("Used tool bash");
		expect(out).not.toContain("Used 3 tools");
	});

	it("a later state replaces the earlier card in place", async () => {
		const view = await mount([
			call("a"),
			sub("a", "Licence of A", "running", "searching"),
			sub("a", "Licence of A", "done"),
			result("a", "A is MIT."),
		]);
		expect(cards(view)).toHaveLength(1);
		expect(text(view)).toContain("Done");
		expect(text(view)).not.toContain("searching");
	});

	it("a call that failed before the sub-agent started keeps its ordinary error row", async () => {
		const view = await mount([
			call("a"),
			{
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: "a",
				message: "needs a task",
			},
		]);
		expect(cards(view)).toHaveLength(0);
		expect(text(view)).toContain("Could not ask a helper");
	});

	it("the research preset shows its card the same way", async () => {
		const view = await mount([
			call("r", "research"),
			{ ...sub("r", "Why is the sky blue", "done"), preset: "research" },
			result("r", "Rayleigh scattering.", "research"),
		]);
		expect(cards(view)).toHaveLength(1);
		expect(text(view)).toContain("Why is the sky blue");
		expect(text(view)).toContain("Rayleigh scattering.");
	});
});
