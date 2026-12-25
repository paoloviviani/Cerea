import ChatMessage from "./ChatMessage.svelte";
import { render } from "vitest-browser-svelte";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { tick, createRawSnippet } from "svelte";

beforeEach(() => vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 })));
afterEach(() => vi.unstubAllGlobals());

const call = (uuid: string) => ({
	type: "tool",
	subtype: "call",
	uuid,
	call: { name: "ask_user_question", parameters: {} },
});
const result = (uuid: string) => ({
	type: "tool",
	subtype: "result",
	uuid,
	result: {
		status: 0,
		call: { name: "ask_user_question", parameters: {} },
		outputs: [{ text: "The user answered: S3" }],
		display: true,
	},
});
const answeredQuestion = [
	{
		type: "elicitation",
		subtype: "request",
		toolUuid: "u1",
		request: {
			elicitationId: "e1",
			source: "assistant",
			server: "",
			mode: "form",
			message: "",
			fields: [
				{
					kind: "select",
					name: "q1",
					title: "Storage",
					description: "Where should uploads go?",
					required: true,
					multiple: false,
					options: [{ value: "S3", label: "S3" }],
				},
			],
		},
	},
	{
		type: "elicitation",
		subtype: "resolved",
		elicitationId: "e1",
		action: "accept",
		resolution: "user",
		content: { q1: "S3" },
	},
];

const mount = (updates: unknown[], content = "") =>
	render(ChatMessage, {
		message: { id: "m1", from: "assistant", content, children: [], updates },
		loading: true,
		isLast: true,
		readOnly: false,
	} as never);

const spinners = (el: HTMLElement) => el.querySelectorAll(".loading").length;

describe("a run still working with nothing streaming", () => {
	// One mount per test: they share a document, so a second would count the first's.
	it("says so after a question has been answered", async () => {
		// The settled row is all there is while the call restarts, and it does not animate.
		expect(spinners((await mount([call("u1"), ...answeredQuestion])).baseElement)).toBe(1);
	});

	it("says so while the model thinks after a tool has finished", async () => {
		expect(
			spinners((await mount([call("u1"), result("u1"), ...answeredQuestion])).baseElement)
		).toBe(1);
	});

	it("adds nothing while reasoning streams, which shows its own progress", async () => {
		// An unclosed <think> is reasoning still arriving; it animates itself without this
		// class, so anything here would be ours doubling up.
		const { baseElement } = await mount([], "<think>weighing the options");
		expect(spinners(baseElement)).toBe(0);
	});
});

describe("the progress mark", () => {
	// One mount per test: they share a document.
	it("is the animated mountain alone, with no bubble, before anything arrives", async () => {
		const { baseElement } = await mount([]);
		const marks = baseElement.querySelectorAll('svg[aria-label="Generating response"]');
		expect(marks).toHaveLength(1);
		expect(marks[0].classList.contains("loading")).toBe(true);
		// The three dots are gone, and so is the empty bubble around the mark.
		expect(baseElement.querySelectorAll(".animate-bounce")).toHaveLength(0);
		expect(baseElement.querySelector('[data-message-role="assistant"] .rounded-2xl')).toBeNull();
	});

	it("leaves no avatar column beside a finished answer", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: { id: "m2", from: "assistant", content: "Done.", children: [], updates: [] },
			loading: false,
			isLast: true,
			readOnly: false,
		} as never);
		expect(baseElement.querySelectorAll('svg[aria-label="Assistant response"]')).toHaveLength(0);
	});
});

describe("collapsed process blocks during streaming", () => {
	const stream = (token: string) => ({ type: "stream", token });
	const streamCall = (uuid: string) => ({
		type: "tool",
		subtype: "call",
		uuid,
		call: { name: "hf_fs", parameters: {} },
	});
	const streamResult = (uuid: string) => ({
		type: "tool",
		subtype: "result",
		uuid,
		result: {
			status: 0,
			call: { name: "hf_fs", parameters: {} },
			outputs: [{ text: "ok" }],
			display: true,
		},
	});
	const expanded = (el: HTMLElement) => el.querySelectorAll('button[aria-label="Collapse"]');

	it("never expands more than the active block, even after a lost think closer", async () => {
		// Round 1's reasoning never receives its </think> (the closer can get lost
		// when tool-call deltas mute the content stream server-side). That stale
		// block must not shimmer or re-expand each time a later block goes active.
		const steps = [
			stream("<think>Reading the repo"),
			streamCall("u1"),
			streamResult("u1"),
			stream("Let me dig into the README."),
			stream("<think>Checking metadata</think>"),
			streamCall("u2"),
			streamResult("u2"),
			stream("Grabbing the repo metadata too."),
			stream("<think>Final synthesis"),
		];

		const updates: unknown[] = [];
		const screen = await mount([]);
		for (const step of steps) {
			updates.push(step);
			await screen.rerender({
				message: { id: "m1", from: "assistant", content: "", children: [], updates: [...updates] },
			} as never);
			await tick();
			expect(expanded(screen.baseElement as HTMLElement).length).toBeLessThanOrEqual(1);
		}

		// Nothing is expanded: thinking is collapsed by default, streaming
		// included, so the stale unclosed think cannot shimmer an open block
		// back into the transcript either.
		const open = expanded(screen.baseElement as HTMLElement);
		expect(open.length).toBe(0);
	});

	it("keeps the flat rows through mid-turn narration instead of regrouping them", async () => {
		// Models narrate between tool rounds. That text must not collapse the
		// previous rows into the "Used N tools" summary mid-turn: the next
		// round would explode the summary back into rows, which reads as the
		// collapsed blocks re-expanding. Grouping belongs to the finished turn.
		const steps = [
			streamCall("u1"),
			streamResult("u1"),
			streamCall("u2"),
			streamResult("u2"),
			stream("This is excellent research. Let me search more."),
			streamCall("u3"),
			streamResult("u3"),
			stream("Now I have comprehensive data."),
			streamCall("u4"),
		];
		const summaries = (el: HTMLElement) =>
			[...el.querySelectorAll("button")].filter((b) =>
				/^Used \d+ tools?/.test(b.textContent?.trim() ?? "")
			);
		const toolRows = (el: HTMLElement) => el.querySelectorAll("code").length;

		const updates: unknown[] = [];
		const screen = await mount([]);
		let previousRows = 0;
		for (const step of steps) {
			updates.push(step);
			await screen.rerender({
				message: { id: "m1", from: "assistant", content: "", children: [], updates: [...updates] },
			} as never);
			await tick();
			const el = screen.baseElement as HTMLElement;
			expect(summaries(el).length).toBe(0);
			expect(toolRows(el)).toBeGreaterThanOrEqual(previousRows);
			previousRows = toolRows(el);
		}

		// Once the turn is over, the finished-turn grouping takes over.
		await screen.rerender({ loading: false } as never);
		await tick();
		expect(summaries(screen.baseElement as HTMLElement).length).toBeGreaterThan(0);
	});
});

describe("a Thinking block a person opened while the turn was still running", () => {
	const stream = (token: string) => ({ type: "stream", token });
	const updates = [stream("<think>Weighing the two options.</think>"), stream("Option B wins.")];

	it("stays open when the turn ends and the run may fold", async () => {
		// While the turn runs the blocks render flat; once it ends a run folds. An expanded
		// block must not snap shut under the reader's eyes.
		const screen = await mount(updates);
		const el = screen.baseElement as HTMLElement;
		(el.querySelector('button[aria-label="Expand"]') as HTMLButtonElement).click();
		await tick();
		expect(el.textContent).toContain("Weighing the two options.");

		await screen.rerender({ loading: false } as never);
		await tick();
		expect(el.querySelector('button[aria-label="Collapse"]')).not.toBeNull();
		expect(el.textContent).toContain("Weighing the two options.");
	});
});

describe("a row arriving inside a streaming text part", () => {
	const stream = (token: string, partId: string) => ({ type: "stream", token, partId });
	const permissionAsked = {
		type: "elicitation",
		subtype: "request",
		request: {
			elicitationId: "perm1",
			server: "bash",
			mode: "form",
			message: "Subagent Dummy sleep test wants to use bash",
			toolApproval: { tool: "bash", args: { command: "sleep 60" } },
			childSessionId: "ses_child",
			childTitle: "Dummy sleep test",
		},
	};

	it("keeps an inline code span whole and puts the row after the text", async () => {
		// The parent's sentence is mid-stream when the child's approval arrives.
		const { baseElement } = await mount([
			stream("Background task launched (id `ses_ef2e958", "p1"),
			permissionAsked,
			stream("05ffe80E5LI9BTLxQJ2`) — it will sleep 60s.", "p1"),
		]);
		const text = baseElement.textContent ?? "";
		// The id is one run of text: no row between its halves.
		expect(text).toContain("ses_ef2e95805ffe80E5LI9BTLxQJ2");
		expect(text.indexOf("it will sleep 60s")).toBeLessThan(
			text.indexOf("Subagent Dummy sleep test")
		);
	});

	it("still gives a later part its own block after the row", async () => {
		const { baseElement } = await mount([
			stream("First part.", "p1"),
			permissionAsked,
			stream("Second part.", "p2"),
		]);
		const text = baseElement.textContent ?? "";
		expect(text.indexOf("First part.")).toBeLessThan(text.indexOf("Subagent Dummy sleep test"));
		expect(text.indexOf("Subagent Dummy sleep test")).toBeLessThan(text.indexOf("Second part."));
	});
});

describe("a final answer after tools", () => {
	const stream = (token: string) => ({ type: "stream", token });

	it("renders the answer once when the stream has a step break the final text lacks", async () => {
		// Narration, a tool, then the answer streamed after the server's step
		// break; the provider's final text is the answer without that break.
		const answer = "## In sintesi\n\n- **Sì**, puoi fruire dei riposi dalla nascita.";
		const { baseElement } = await render(ChatMessage, {
			message: {
				id: "m1",
				from: "assistant",
				content: "",
				children: [],
				updates: [
					stream("Verifico le fonti."),
					call("u1"),
					result("u1"),
					stream("\n\nHo completato la ricerca.\n\n" + answer),
					{ type: "finalAnswer", text: "Ho completato la ricerca." + answer },
				],
			},
			loading: false,
			isLast: true,
			readOnly: false,
		} as never);
		const text = baseElement.textContent ?? "";
		expect(text.split("puoi fruire dei riposi").length - 1).toBe(1);
		expect(text.split("Ho completato la ricerca").length - 1).toBe(1);
	});
});

describe("a failed turn says why, on the turn itself", () => {
	const turnState = (state: string, reason?: string) => ({
		type: "turnState",
		state,
		serverNow: 0,
		...(reason ? { reason } : {}),
	});

	it("shows the framed provider refusal, hint included, where the turn died", async () => {
		const { baseElement } = await mount([
			turnState(
				"failed",
				"The model's provider refused the request: AuthenticationError: Insufficient Balance." +
					" Check the provider's credit or key, or switch model."
			),
		]);
		const banner = baseElement.querySelector('[data-testid="turn-failed-reason"]');
		expect(banner).toBeTruthy();
		expect(banner?.textContent).toContain("AuthenticationError: Insufficient Balance.");
		expect(banner?.textContent).toContain("Check the provider's credit or key, or switch model.");
	});

	it("a stopped loop is a plain neutral line, not a failure (ADR 0107)", async () => {
		const { baseElement } = await mount([turnState("done", "loop_stopped")]);
		const note = baseElement.querySelector('[data-testid="turn-stopped-note"]');
		expect(note?.textContent).toContain("Stopped: the agent was repeating the same action");
		expect(baseElement.querySelector('[data-testid="turn-failed-reason"]')).toBeNull();
		// The wire reason is not shown, and the note reads as status, not an alert.
		expect(note?.textContent).not.toContain("loop_stopped");
		expect(note?.getAttribute("role")).toBe("status");
		expect(note?.className).not.toContain("danger");
	});

	it("a plain finished turn and a failed one with the same word show no stopped line", async () => {
		expect(
			(await mount([turnState("done")])).baseElement.querySelector(
				'[data-testid="turn-stopped-note"]'
			)
		).toBeNull();
		expect(
			(await mount([turnState("failed", "loop_stopped")])).baseElement.querySelector(
				'[data-testid="turn-stopped-note"]'
			)
		).toBeNull();
	});

	it("an older galopin's empty reason keeps today's look", async () => {
		const { baseElement } = await mount([turnState("failed")]);
		expect(baseElement.querySelector('[data-testid="turn-failed-reason"]')).toBeNull();
	});
});

describe("a tool call that took a screenshot", () => {
	// Exactly the agent image route, the only image URL a tool card loads.
	const SHOT = `/api/v3/agents/images?computerId=${"b".repeat(24)}&agentId=ses_1&sha256=${"a".repeat(64)}`;
	const tool = (uuid: string, name: string, outputs: unknown[]) => [
		{ type: "tool", subtype: "call", uuid, call: { name, parameters: {} } },
		{
			type: "tool",
			subtype: "result",
			uuid,
			result: { status: "success", call: { name, parameters: {} }, outputs, display: true },
		},
	];
	const finished = (updates: unknown[]) =>
		render(ChatMessage, {
			message: { id: "m1", from: "assistant", content: "Done.", children: [], updates },
			loading: false,
			isLast: true,
			readOnly: false,
		} as never);

	it("stays out of the collapsed group once the turn ends", async () => {
		const { baseElement } = await finished([
			...tool("t1", "read", [{ text: "file contents" }]),
			...tool("t2", "browser_screenshot", [
				{
					content: [{ type: "image", mimeType: "image/png", url: SHOT, size: 10 }],
				},
			]),
			...tool("t3", "bash", [{ text: "ok" }]),
			{ type: "stream", token: "Done." },
		]);
		const text = baseElement.textContent ?? "";
		// The two plain calls fold around it; the screenshot call is its own card.
		expect(text).not.toContain("Used 3 tools");
		expect(text).toContain("browser_screenshot");
		expect(baseElement.querySelector(`img[src="${SHOT}"]`)).not.toBeNull();
	});
});

describe("a file a tool produced", () => {
	const convertCall = {
		type: "tool",
		subtype: "call",
		uuid: "c1",
		call: { name: "convert_document", parameters: { file: "report.docx" } },
	};
	const convertResult = {
		type: "tool",
		subtype: "result",
		uuid: "c1",
		result: {
			status: 0,
			call: { name: "convert_document", parameters: { file: "report.docx" } },
			outputs: [{ text: "Saved report.pdf (12 KB) in this conversation." }],
			display: true,
		},
	};
	const outputs = (runKey: string) => ({
		type: "codeExecution",
		subtype: "outputs",
		runKey,
		files: [{ name: "report.pdf", size: 12_000, sha256: "a".repeat(64) }],
	});
	const finished = (updates: unknown[]) =>
		render(ChatMessage, {
			message: { id: "m1", from: "assistant", content: "Here it is.", children: [], updates },
			loading: false,
			isLast: true,
			readOnly: false,
		} as never);

	it("shows its card in the message, after the tool and before the answer", async () => {
		const { baseElement } = await finished([
			convertCall,
			convertResult,
			outputs("convert_document:7d1c"),
			{ type: "stream", token: "Here it is." },
		]);
		const card = baseElement.querySelector('[data-testid="produced-files"]');
		expect(card?.textContent).toContain("report.pdf");
		const answer = [...baseElement.querySelectorAll(".prose")].find((el) =>
			el.textContent?.includes("Here it is.")
		);
		expect(answer).toBeDefined();
		if (!card || !answer) throw new Error("card and answer should both render");
		expect(card.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("leaves a code block's files to the block that ran them", async () => {
		const { baseElement } = await finished([
			convertCall,
			convertResult,
			outputs("chat:abc123"),
			{ type: "stream", token: "Here it is." },
		]);
		expect(baseElement.querySelector('[data-testid="produced-files"]')).toBeNull();
	});
});

describe("the message actions while a turn runs", () => {
	const forkSnippet = createRawSnippet(() => ({
		render: () => '<button aria-label="Branch off from here" type="button">Fork</button>',
		setup: () => {},
	}));
	const copy = (el: HTMLElement) =>
		el.querySelector<HTMLButtonElement>('button[title="Copy to clipboard"]');
	const retry = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button[title="Retry"]');
	const edit = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('button[title="Edit"]');
	const fork = (el: HTMLElement) =>
		el.querySelector<HTMLButtonElement>('button[aria-label="Branch off from here"]');

	it("stays on a finished answer while a later turn runs", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: { id: "old", from: "assistant", content: "an earlier answer", children: [] },
			loading: true,
			isLast: false,
			readOnly: false,
			onretry: () => {},
			messageActions: forkSnippet,
			messageActionsWhen: () => true,
		} as never);
		expect(copy(baseElement)).not.toBeNull();
		expect(fork(baseElement)).not.toBeNull();
		// Retry would disturb the running turn.
		expect(retry(baseElement)).toBeNull();
	});

	it("hides every action on the answer being streamed", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: { id: "live", from: "assistant", content: "half an ans", children: [] },
			loading: true,
			isLast: true,
			readOnly: false,
			onretry: () => {},
			messageActions: forkSnippet,
			messageActionsWhen: () => true,
		} as never);
		expect(copy(baseElement)).toBeNull();
		expect(fork(baseElement)).toBeNull();
		expect(retry(baseElement)).toBeNull();
	});

	it("offers retry again once the turn is over", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: { id: "done", from: "assistant", content: "finished", children: [] },
			loading: false,
			isLast: true,
			readOnly: false,
			onretry: () => {},
		} as never);
		expect(retry(baseElement)).not.toBeNull();
	});

	it("keeps copy on the person's own message and withholds edit while a turn runs", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: { id: "mine", from: "user", content: "my question", children: [] },
			loading: true,
			isLast: true,
			readOnly: false,
			onretry: () => {},
		} as never);
		expect(copy(baseElement)).not.toBeNull();
		expect(edit(baseElement)).toBeNull();
	});
});

describe("a slash command's echo", () => {
	it("sets the command name as code and leaves the arguments as ordinary text", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: {
				id: "cmd",
				from: "user",
				content: "expanded template",
				children: [],
				command: { name: "delegation", arguments: "delegate the release job" },
			},
			loading: false,
			readOnly: false,
		} as never);

		const code = [...baseElement.querySelectorAll("code")];
		expect(code.map((el) => el.textContent?.trim())).toEqual(["/delegation"]);

		const argumentsEl = [...baseElement.querySelectorAll<HTMLElement>("span")].find(
			(el) => el.textContent?.trim() === "delegate the release job"
		);
		expect(argumentsEl).toBeDefined();
		if (!argumentsEl) throw new Error("arguments should render");
		expect(argumentsEl.closest("code")).toBeNull();
		expect(argumentsEl.closest(".font-mono")).toBeNull();

		expect(baseElement.textContent).toContain("Expanded command");
	});
});

describe("a turn the provider refused over its thinking level (C280)", () => {
	const refused = {
		type: "status",
		status: "error",
		message: '400 unsupported Qwen4 reasoning_effort "medium"; expected xhigh, high, low, or off',
	};
	const mount = (extra: Record<string, unknown>) =>
		render(ChatMessage, {
			message: { id: "r1", from: "assistant", content: "", children: [], updates: [refused] },
			loading: false,
			isLast: true,
			readOnly: false,
			...extra,
		} as never);

	it("says it in plain words and offers Change thinking level, with Retry beside it", async () => {
		const { baseElement } = await mount({ onretry: vi.fn(), onchangeeffort: vi.fn() });
		const card = baseElement.querySelector('[data-testid="effort-refused"]');
		expect(card?.textContent).toContain("does not accept the thinking level Medium");
		expect(card?.textContent).toContain("Off, Low, High, Extra high");
		expect(card?.textContent).not.toContain("unsupported Qwen4");
		expect(baseElement.querySelector('[data-testid="turn-failed-reason"]')).toBeNull();
		expect(baseElement.querySelector('[data-testid="turn-failed-retry"]')).not.toBeNull();
	});

	it("hands the picked level, and what the provider takes, to the caller", async () => {
		const onchangeeffort = vi.fn();
		const { baseElement } = await mount({ onretry: vi.fn(), onchangeeffort });
		(baseElement.querySelector('[data-testid="effort-refused-change"]') as HTMLElement).click();
		await tick();
		const levels = [...baseElement.querySelectorAll('[data-testid="effort-refused-level"]')];
		expect(levels.map((el) => el.textContent?.trim())).toEqual([
			"Off",
			"Low",
			"High",
			"Extra high",
		]);
		(levels[2] as HTMLElement).click();
		expect(onchangeeffort).toHaveBeenCalledWith({
			id: "r1",
			level: "high",
			expected: ["off", "low", "high", "xhigh"],
		});
	});

	it("keeps the plain failure banner where nobody can act on the card", async () => {
		const { baseElement } = await mount({});
		expect(baseElement.querySelector('[data-testid="effort-refused"]')).toBeNull();
		expect(baseElement.querySelector('[data-testid="turn-failed-reason"]')?.textContent).toContain(
			"unsupported Qwen4"
		);
	});
});

describe("a turn that died on the stream", () => {
	const errorUpdate = {
		type: "status",
		status: "error",
		message: "Your monthly allowance of €10.00 is used up. It resets on 1 December.",
	};

	it("shows the reason where the answer would be, with no empty bubble", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: { id: "e1", from: "assistant", content: "", children: [], updates: [errorUpdate] },
			loading: false,
			isLast: true,
			readOnly: false,
		} as never);
		const reason = baseElement.querySelector('[data-testid="turn-failed-reason"]');
		expect(reason?.textContent).toContain("Your monthly allowance of €10.00 is used up.");
		expect(baseElement.querySelector('[data-message-role="assistant"] .rounded-2xl')).toBeNull();
	});

	it("offers Retry alone when nothing was produced", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: { id: "e1", from: "assistant", content: "", children: [], updates: [errorUpdate] },
			loading: false,
			isLast: true,
			readOnly: false,
			onretry: vi.fn(),
		} as never);
		expect(baseElement.querySelector('[data-testid="turn-failed-retry"]')).not.toBeNull();
		expect(baseElement.querySelector('[data-testid="turn-failed-continue"]')).toBeNull();
	});

	it("keeps the partial output on screen, with the error and both actions", async () => {
		const onretry = vi.fn();
		const { baseElement } = await render(ChatMessage, {
			message: {
				id: "e2",
				from: "assistant",
				content: "Here is the first half of the answer",
				children: [],
				updates: [errorUpdate],
			},
			loading: false,
			isLast: true,
			readOnly: false,
			onretry,
		} as never);
		const turn = baseElement.querySelector('[data-message-role="assistant"]') as HTMLElement;
		expect(turn.textContent).toContain("Here is the first half of the answer");
		expect(turn.querySelector('[data-testid="turn-failed-reason"]')?.textContent).toContain(
			"used up"
		);
		(turn.querySelector('[data-testid="turn-failed-retry"]') as HTMLElement).click();
		expect(onretry).toHaveBeenLastCalledWith({ id: "e2" });
		(turn.querySelector('[data-testid="turn-failed-continue"]') as HTMLElement).click();
		expect(onretry).toHaveBeenLastCalledWith({ id: "e2", continueFromPartial: true });
	});

	it("offers neither on an older failed turn", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: {
				id: "e3",
				from: "assistant",
				content: "old",
				children: [],
				updates: [errorUpdate],
			},
			loading: false,
			isLast: false,
			readOnly: false,
			onretry: vi.fn(),
		} as never);
		expect(baseElement.querySelector('[data-testid="turn-failed-retry"]')).toBeNull();
	});
});

describe("a turn that is only a pending question", () => {
	it("stays out of the thread while the question card is open", async () => {
		const { baseElement } = await mount([call("u1")]);
		expect(baseElement.querySelector('[data-message-role="assistant"]')).toBeNull();
	});

	it("still registers its question for the composer's card while held back", async () => {
		const { get } = await import("svelte/store");
		const { pendingQuestions } = await import("#lib/stores/pendingQuestion.ts");
		const { baseElement } = await mount([call("u1"), answeredQuestion[0]]);
		expect(baseElement.querySelector('[data-message-role="assistant"]')).toBeNull();
		await vi.waitFor(() =>
			expect(get(pendingQuestions).map((q) => q.request.elicitationId)).toContain("e1")
		);
	});

	it("stays out of the thread when it only thought aloud before asking", async () => {
		const { baseElement } = await mount(
			[call("u1")],
			"<think>We need to ask the user a question.</think>"
		);
		expect(baseElement.querySelector('[data-message-role="assistant"]')).toBeNull();
	});

	it("comes back once the question is answered", async () => {
		const { baseElement } = await mount([call("u1"), result("u1")]);
		expect(baseElement.querySelector('[data-message-role="assistant"]')).not.toBeNull();
	});
});

describe("an open tool approval when the turn stops streaming", () => {
	// The turn parks on the approval, so `loading` drops while the card is open. The card must stay
	// the same element: one remount between a click's press and release swallows the click (no
	// `click` event fires), and the user's "Allow once" does nothing.
	const asked = {
		type: "elicitation",
		subtype: "request",
		toolUuid: "u1",
		request: {
			elicitationId: "ap1",
			server: "apps",
			mode: "form",
			message: "",
			toolApproval: { tool: "show_time", args: {} },
		},
	};

	const showTimeCall = {
		type: "tool",
		subtype: "call",
		uuid: "u1",
		call: { name: "show_time", parameters: {} },
	};

	it("keeps the Allow once button's element across loading true to false", async () => {
		const screen = await render(ChatMessage, {
			message: {
				id: "m1",
				from: "assistant",
				content: "",
				children: [],
				updates: [showTimeCall, asked],
			},
			loading: true,
			isLast: true,
			readOnly: false,
		} as never);
		const find = () =>
			Array.from(screen.baseElement.querySelectorAll("button")).find((b) =>
				/Allow once/.test(b.textContent ?? "")
			);
		await tick();
		const before = find();
		expect(before, screen.baseElement.textContent ?? "").toBeDefined();
		await screen.rerender({ loading: false } as never);
		await tick();
		const after = find();
		expect(after).toBeDefined();
		expect(after).toBe(before);
		expect(before?.isConnected).toBe(true);
	});
});

describe("an open question when the turn stops streaming (C170)", () => {
	// The question's form registers the composer's card and withdraws it when it unmounts. The turn
	// parks on the question, so `loading` drops while it is open; if the message re-draws its blocks
	// the card vanishes and reappears, and a click landing in between is lost.
	it("never withdraws the question from the composer's store across loading true to false", async () => {
		const { pendingQuestions } = await import("#lib/stores/pendingQuestion.ts");
		const asked = {
			type: "elicitation",
			subtype: "request",
			toolUuid: "u1",
			request: {
				elicitationId: "q-parked",
				source: "assistant",
				server: "",
				mode: "form",
				message: "",
				fields: [
					{ kind: "select", name: "q1", title: "Which?", options: [{ value: "A", label: "A" }] },
				],
			},
		};
		const tool = {
			type: "tool",
			subtype: "call",
			uuid: "u1",
			call: { name: "question", parameters: {} },
		};
		let present = false;
		let removals = 0;
		const unsubscribe = pendingQuestions.subscribe((list) => {
			const now = list.some((q) => q.request.elicitationId === "q-parked");
			// A drop that the same flush re-adds is invisible to the composer. The harness's rerender
			// invalidates every prop at once, which re-registers the question in one flush; a real
			// withdrawal is one that is still absent a microtask later.
			if (present && !now) queueMicrotask(() => void (!present && (removals += 1)));
			present = now;
		});
		const screen = await render(ChatMessage, {
			message: {
				id: "m1",
				from: "assistant",
				content: "Let me ask.",
				children: [],
				updates: [tool, asked],
			},
			loading: true,
			isLast: true,
			readOnly: false,
		} as never);
		await tick();
		expect(present).toBe(true);
		await screen.rerender({ loading: false } as never);
		await tick();
		await tick();
		unsubscribe();
		expect(removals).toBe(0);
		expect(present).toBe(true);
	});
});

describe("a turn whose provider ran out of credit", () => {
	const broke = {
		type: "status",
		status: "error",
		message: "401 AuthenticationError: Insufficient Balance.",
	};
	const recovery = (onpick = vi.fn()) => ({
		modelName: "Deep Chat",
		models: [
			{ id: "a/deep", name: "Deep Chat" },
			{ id: "b/other", name: "Other Model" },
		],
		currentId: "a/deep",
		recentIds: [],
		onpick,
		onmore: vi.fn(),
	});
	const mount = (extra: Record<string, unknown>, update: object = broke) =>
		render(ChatMessage, {
			message: { id: "c1", from: "assistant", content: "", children: [], updates: [update] },
			loading: false,
			isLast: true,
			readOnly: false,
			...extra,
		} as never);

	it("says so in plain words with Choose another model beside Retry", async () => {
		const { baseElement } = await mount({ onretry: vi.fn(), providerRecovery: recovery() });
		const card = baseElement.querySelector('[data-testid="provider-refused"]');
		expect(card?.textContent).toContain("The provider behind Deep Chat has run out of credit");
		expect(card?.textContent).toContain("Choose another model");
		expect(card?.textContent).not.toContain("AuthenticationError");
		expect(baseElement.querySelector('[data-testid="turn-failed-retry"]')).not.toBeNull();
	});

	it("hands the picked model to the caller", async () => {
		const onpick = vi.fn();
		const { baseElement } = await mount({ onretry: vi.fn(), providerRecovery: recovery(onpick) });
		const trigger = baseElement.querySelector(
			'[data-testid="provider-refused-choose"] button'
		) as HTMLElement;
		trigger.focus();
		trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await vi.waitFor(() => {
			expect(document.querySelector('[role="menuitem"]')).not.toBeNull();
		});
		const row = [...document.querySelectorAll('[role="menuitem"]')].find((el) =>
			el.textContent?.includes("Other Model")
		) as HTMLElement;
		row.click();
		expect(onpick).toHaveBeenCalledWith("b/other");
	});

	it("shows the same card on a woken turn that failed, and says 'refused the key' for a bad key", async () => {
		const woken = {
			type: "turnState",
			state: "failed",
			reason: "401 Incorrect API key provided: sk-abc.",
			serverNow: 0,
		};
		const { baseElement } = await mount({ onretry: vi.fn(), providerRecovery: recovery() }, woken);
		const card = baseElement.querySelector('[data-testid="provider-refused"]');
		expect(card?.textContent).toContain("refused the key");
	});

	it("keeps the plain banner for a rate limit, or where nobody can switch model", async () => {
		const { baseElement } = await mount(
			{ onretry: vi.fn(), providerRecovery: recovery() },
			{ type: "status", status: "error", message: "429 Rate limit reached. Try again in 20s." }
		);
		expect(baseElement.querySelector('[data-testid="provider-refused"]')).toBeNull();
		const plain = await mount({ onretry: vi.fn() });
		expect(plain.baseElement.querySelector('[data-testid="provider-refused"]')).toBeNull();
	});
});

describe("a reply with no words, only the tools it ran", () => {
	it("offers nothing to copy", async () => {
		const { baseElement } = await render(ChatMessage, {
			message: {
				id: "cut",
				from: "assistant",
				content: "",
				children: [],
				routerMetadata: { route: "r", model: "m" },
				updates: [call("u1"), result("u1")],
			},
			loading: false,
			isLast: false,
			readOnly: false,
		} as never);

		expect(baseElement.querySelector('button[title="Copy to clipboard"]')).toBeNull();
	});
});
