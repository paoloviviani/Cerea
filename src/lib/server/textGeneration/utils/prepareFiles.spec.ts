import { markUntrustedResult } from "../untrusted";
import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
	DICTATED_NOTE,
	prepareMessagesWithFiles,
	REPLAY_BOUNDARY_STEP_TURNS,
} from "./prepareFiles";
import { placeholderResult } from "./interruptedCalls";
import type { EndpointMessage } from "#lib/server/endpoints/endpoints.ts";
import {
	DEFAULT_IMAGE_PROCESSOR_OPTIONS,
	fitBatchToBudget,
	historyImageOptions,
	makeImageProcessor as realImageProcessor,
	remainingImageBudget,
	type makeImageProcessor,
} from "#lib/server/endpoints/images.ts";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import { ToolResultStatus } from "#lib/types/Tool.ts";

const imageProcessor = (() => {
	throw new Error("imageProcessor should not be called in these tests");
}) as unknown as ReturnType<typeof makeImageProcessor>;

const callUpdate = (uuid: string, name: string, parameters: Record<string, string>) =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Call,
		uuid,
		call: { name, parameters },
	}) satisfies MessageUpdate;

const resultUpdate = (uuid: string, name: string, text: string) =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Result,
		uuid,
		result: {
			status: ToolResultStatus.Success,
			call: { name, parameters: {} },
			outputs: [{ text }],
		},
	}) satisfies MessageUpdate;

const errorUpdate = (uuid: string, message: string) =>
	({
		type: MessageUpdateType.Tool,
		subtype: MessageToolUpdateType.Error,
		uuid,
		message,
	}) satisfies MessageUpdate;

describe("prepareMessagesWithFiles tool history replay", () => {
	it("marks a replayed external or connector result as data, and no internal one, with the same bytes each time", async () => {
		const messages: EndpointMessage[] = [
			{ from: "user", content: "go" },
			{
				from: "assistant",
				content: "done",
				updates: [
					callUpdate("a", "web_fetch", {}),
					callUpdate("b", "some_connector_tool", {}),
					callUpdate("c", "update_plan", {}),
					resultUpdate("a", "web_fetch", "page"),
					resultUpdate("b", "some_connector_tool", "data"),
					resultUpdate("c", "update_plan", "saved"),
				],
			},
		];
		const run = async () =>
			(
				await prepareMessagesWithFiles(messages, imageProcessor, false, {
					replayToolHistory: true,
				})
			)
				.filter((m) => m.role === "tool")
				.map((m) => m.content);
		const first = await run();
		expect(first).toEqual([
			markUntrustedResult("web_fetch", `page`),
			markUntrustedResult("some_connector_tool", `data`),
			"saved",
		]);
		expect(await run()).toEqual(first);
	});

	it("replays every tool result exactly as stored, however long, a turn later and ever after", async () => {
		// A cut (it used to be 8,000 characters, 60,000 for a skill) lost information, and changed the
		// request's prefix once per result, which breaks the provider's prompt cache from there on.
		const skill = `# Skill: powerpoint\n${"rule\n".repeat(5000)}END-OF-SKILL`;
		const other = `${"x".repeat(80_000)}END-OF-OUTPUT`;
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "ok",
				updates: [
					callUpdate("s", "load_skill", { name: "powerpoint" }),
					resultUpdate("s", "load_skill", skill),
					callUpdate("o", "update_plan", { q: "x" }),
					resultUpdate("o", "update_plan", other),
				],
			},
			{ from: "user", content: "next" },
		];
		const replay = async (history: EndpointMessage[]) =>
			(
				await prepareMessagesWithFiles(history, imageProcessor, false, {
					replayToolHistory: true,
				})
			).filter((m) => m.role === "tool");
		const tools = await replay(messages);
		expect(tools[0].content).toBe(skill);
		expect(tools[1].content).toBe(other);
		// and the same bytes after one more turn
		const later = await replay([
			...messages,
			{ from: "assistant", content: "fine" },
			{ from: "user", content: "and then" },
		]);
		expect(later.map((m) => m.content)).toEqual(tools.map((m) => m.content));
	});

	it("a result too big for the window still degrades by the budget, not by a cut", async () => {
		const huge = "x".repeat(200_000);
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "ok",
				updates: [
					callUpdate("o", "update_plan", { q: "x" }),
					resultUpdate("o", "update_plan", huge),
				],
			},
			{ from: "user", content: "next" },
		];
		const tools = async (contextLengthTokens: number) =>
			(
				await prepareMessagesWithFiles(messages, imageProcessor, false, {
					replayToolHistory: true,
					contextLengthTokens,
				})
			).filter((m) => m.role === "tool");
		// room: replayed whole
		expect((await tools(1_048_576))[0].content).toBe(huge);
		// no room: the turn goes back to its flat shape (no tool messages), never a shortened result
		expect(await tools(32_768)).toHaveLength(0);
	});

	it("keeps flat {role, content} messages when replay is off", async () => {
		const messages: EndpointMessage[] = [
			{ from: "user", content: "hi" },
			{
				from: "assistant",
				content: "hello",
				updates: [callUpdate("u1", "get_weather", { city: "Paris" })],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false);
		expect(prepared).toEqual([
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "hello" },
		]);
	});

	it("expands tool rounds into assistant/tool pairs and splits reasoning", async () => {
		const messages: EndpointMessage[] = [
			{ from: "user", content: "weather in Paris?" },
			{
				from: "assistant",
				content: "<think>need the tool</think>It is 18°C and sunny in Paris.",
				updates: [
					callUpdate("u1", "get_weather", { city: "Paris" }),
					resultUpdate("u1", "get_weather", "18°C, sunny"),
					callUpdate("u2", "get_forecast", { city: "Paris" }),
					resultUpdate("u2", "get_forecast", "sunny all week"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});

		expect(prepared).toEqual([
			{ role: "user", content: "weather in Paris?" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "u10000000",
						type: "function",
						function: { name: "get_weather", arguments: JSON.stringify({ city: "Paris" }) },
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "u10000000",
				content: markUntrustedResult("get_weather", `18°C, sunny`),
			},
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "u20000000",
						type: "function",
						function: { name: "get_forecast", arguments: JSON.stringify({ city: "Paris" }) },
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "u20000000",
				content: markUntrustedResult("get_forecast", `sunny all week`),
			},
			{
				role: "assistant",
				content: "It is 18°C and sunny in Paris.",
				reasoning_content: "need the tool",
			},
		]);
		// Mistral-family templates require exactly nine alphanumeric chars
		for (const m of prepared) {
			if (m.role === "tool") expect(m.tool_call_id).toMatch(/^[a-zA-Z0-9]{9}$/);
		}
		// tool-call messages always carry content: text when a preamble was
		// persisted, else null — the key must exist (llmbase-class validators
		// reject a missing key) and must never be "" (backends that reject
		// empty text next to tool_calls).
		const withToolCalls = prepared.filter((m) => "tool_calls" in m);
		for (const message of withToolCalls) {
			expect("content" in message).toBe(true);
			expect(message.content === null || typeof message.content === "string").toBe(true);
			expect(message.content).not.toBe("");
		}
	});

	it("groups parallel calls of one round into a single assistant message", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "done",
				updates: [
					callUpdate("a", "search", { q: "x" }),
					callUpdate("b", "search", { q: "y" }),
					resultUpdate("a", "search", "res-a"),
					errorUpdate("b", "timeout"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared).toEqual([
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "a00000000",
						type: "function",
						function: { name: "search", arguments: '{"q":"x"}' },
					},
					{
						id: "b00000000",
						type: "function",
						function: { name: "search", arguments: '{"q":"y"}' },
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "a00000000",
				content: markUntrustedResult("search", `res-a`),
			},
			{ role: "tool", tool_call_id: "b00000000", content: "Error: timeout" },
			{ role: "assistant", content: "done" },
		]);
	});

	it("marks calls without a persisted outcome as interrupted instead of empty success", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "",
				updates: [callUpdate("u1", "get_weather", { city: "Paris" })],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared[1]).toEqual({
			role: "tool",
			tool_call_id: "u10000000",
			content: placeholderResult(undefined),
		});
	});

	it("omits the trailing assistant message entirely when a turn was interrupted before any final text or reasoning", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "",
				updates: [
					callUpdate("u1", "get_weather", { city: "Paris" }),
					resultUpdate("u1", "get_weather", "18°C"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		// No trailing { role: "assistant", content: "" } — just the tool round.
		expect(prepared).toEqual([
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "u10000000",
						type: "function",
						function: { name: "get_weather", arguments: JSON.stringify({ city: "Paris" }) },
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "u10000000",
				content: markUntrustedResult("get_weather", `18°C`),
			},
		]);
	});

	it("omits an all-empty plain assistant message (no tool calls, no text, no reasoning) entirely", async () => {
		const messages: EndpointMessage[] = [
			{ from: "user", content: "hi" },
			{ from: "assistant", content: "" },
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared).toEqual([{ role: "user", content: "hi" }]);
	});

	it("degrades the oldest turns to flat messages once the replay budget is spent", async () => {
		// Each turn carries ~28×8k of tool output, so two turns exceed the 400k
		// budget: the newest keeps its tool history, the oldest goes flat.
		const bigTurn = (prefix: string): EndpointMessage => ({
			from: "assistant",
			content: `${prefix} done`,
			updates: Array.from({ length: 28 }, (_, i) => [
				callUpdate(`${prefix}${i}`, "search", { q: String(i) }),
				resultUpdate(`${prefix}${i}`, "search", "x".repeat(8000)),
			]).flat(),
		});
		const messages: EndpointMessage[] = [
			bigTurn("old"),
			{ from: "user", content: "next" },
			bigTurn("new"),
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared[0]).toEqual({ role: "assistant", content: "old done" });
		expect(prepared[1]).toEqual({ role: "user", content: "next" });
		expect(prepared.filter((m) => m.role === "tool")).toHaveLength(28);
	});

	it("charges plain messages against the budget, but ballast can never flatten the newest turn", async () => {
		// The cap covers the whole outgoing history, so a user turn large enough
		// to consume the budget flattens OLDER tool turns. The newest replayable
		// turn is exempt: it is the turn a continuation resumes into, and its
		// transcript is the run's working state — only a window that could not
		// carry it at all may degrade it (see the newest-candidate rule).
		const toolTurn = (id: string): EndpointMessage => ({
			from: "assistant",
			content: `${id} done`,
			updates: [callUpdate(id, "search", { q: "x" }), resultUpdate(id, "search", `${id} result`)],
		});

		const withBallast = await prepareMessagesWithFiles(
			[
				{ from: "user", content: "x".repeat(450_000) },
				toolTurn("older"),
				{ from: "user", content: "next" },
				toolTurn("newest"),
			],
			imageProcessor,
			false,
			{ replayToolHistory: true }
		);
		const toolMessages = withBallast.filter((m) => m.role === "tool");
		expect(toolMessages).toHaveLength(1);
		expect(String(toolMessages[0]?.content)).toContain("newest result");
		// The older turn degraded, never dropped — and the user's text is untouched.
		expect(withBallast).toContainEqual({ role: "assistant", content: "older done" });
		expect(withBallast.filter((m) => m.role === "user")).toHaveLength(2);
	});

	it("keeps a failed turn's replay through a resume message, dangling call repaired", async () => {
		// The resume-after-failure shape: the newest assistant turn died mid-tool-call
		// and a user message follows it asking the model to continue. The exemption is
		// positional (newest assistant candidate), so the trailing user message must
		// not cost the failed turn its transcript — that transcript is exactly the
		// work resume exists to preserve — and the call that never recorded a result
		// must replay as an explicit interruption, not be dropped or 400 the request.
		const prepared = await prepareMessagesWithFiles(
			[
				{ from: "user", content: "x".repeat(450_000) },
				{
					from: "assistant",
					content: "",
					updates: [
						callUpdate("done1", "create_repo", { name: "repo" }),
						resultUpdate("done1", "create_repo", "created pngwn/repo"),
						callUpdate("dangling", "hf_jobs", { command: "run" }),
					],
				},
				{ from: "user", content: "Your previous turn failed partway through. Continue." },
			],
			imageProcessor,
			false,
			{ replayToolHistory: true }
		);
		const toolMessages = prepared.filter((m) => m.role === "tool");
		expect(toolMessages).toHaveLength(2);
		expect(String(toolMessages[0]?.content)).toContain("created pngwn/repo");
		expect(String(toolMessages[1]?.content)).toBe(placeholderResult(undefined));
		expect(prepared.at(-1)?.role).toBe("user");
	});

	describe("context-aware budget", () => {
		// ~80k of replay: comfortably inside the 100k ceiling, but more than a
		// 32k-token window can take once the reserve is held back.
		const bigTurn: EndpointMessage = {
			from: "assistant",
			content: "done",
			updates: Array.from({ length: 10 }, (_, i) => [
				callUpdate(`c${i}`, "search", { q: String(i) }),
				resultUpdate(`c${i}`, "search", "x".repeat(8000)),
			]).flat(),
		};
		const messages: EndpointMessage[] = [bigTurn, { from: "user", content: "next" }];
		const toolCount = async (contextLengthTokens?: number) =>
			(
				await prepareMessagesWithFiles(messages, imageProcessor, false, {
					replayToolHistory: true,
					contextLengthTokens,
				})
			).filter((m) => m.role === "tool").length;

		it("replays fully on a large window", async () => {
			expect(await toolCount(1_048_576)).toBe(10);
		});

		it("keeps the flat ceiling when no window is reported", async () => {
			// Self-hosted backends and routers that omit context_length must behave
			// exactly as they did before models reported one.
			expect(await toolCount(undefined)).toBe(10);
		});

		it("degrades on a window too small for the expansion", async () => {
			// The regression this closes: the flat history fits this model, and
			// before the budget knew the window, replay would expand it past what
			// the model accepts and the request would 400.
			expect(await toolCount(32_768)).toBe(0);
		});

		it("reserves the model's configured reply allowance, not a constant", async () => {
			// A 128k window whose model is configured to emit up to 98304 tokens has
			// room for this history OR that reply, not both. Reserving a flat
			// constant grants the full ceiling and overflows once generation starts;
			// reserving the real allowance leaves ~28k tokens for history, which
			// this turn exceeds.
			const turn: EndpointMessage = {
				from: "assistant",
				content: "done",
				updates: Array.from({ length: 12 }, (_, i) => [
					callUpdate(`b${i}`, "search", { q: String(i) }),
					resultUpdate(`b${i}`, "search", "x".repeat(8000)),
				]).flat(),
			};
			const history: EndpointMessage[] = [turn, { from: "user", content: "next" }];
			const replayed = async (maxOutputTokens?: number) =>
				(
					await prepareMessagesWithFiles(history, imageProcessor, false, {
						replayToolHistory: true,
						contextLengthTokens: 131_072,
						maxOutputTokens,
					})
				).filter((m) => m.role === "tool").length;

			expect(await replayed(undefined)).toBe(12);
			expect(await replayed(98_304)).toBe(0);
		});

		it("fits the newest turn beside the flat floor when the window is real", async () => {
			// Codex review: ~60k of flat floor plus an ~80k replay upgrade passed a
			// ~96k window budget, because the newest-turn exemption judged the
			// upgrade against the whole budget — sending ~140k characters the
			// provider rejects outright, failing the turn. Against a real window
			// the newest turn must fit beside the floor; the ballast exemption is
			// soft-ceiling only (see the ballast test above).
			const ballasted: EndpointMessage[] = [
				{ from: "user", content: "y".repeat(60_000) },
				bigTurn,
				{ from: "user", content: "next" },
			];
			const replayedTools = async (contextLengthTokens?: number) =>
				(
					await prepareMessagesWithFiles(ballasted, imageProcessor, false, {
						replayToolHistory: true,
						contextLengthTokens,
					})
				).filter((m) => m.role === "tool").length;

			// Room for floor and replay together: the transcript survives.
			expect(await replayedTools(131_072)).toBe(10);
			// The upgrade alone fits the ~96k budget, floor + upgrade does not:
			// degrade rather than send a request the model cannot accept.
			expect(await replayedTools(40_000)).toBe(0);
			// No window reported: the soft-ceiling ballast exemption still holds.
			expect(await replayedTools(undefined)).toBe(10);
		});

		it("sends the pre-replay shape when the window is smaller than the reserve", async () => {
			const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
				replayToolHistory: true,
				contextLengthTokens: 4_096,
			});
			expect(prepared.filter((m) => m.role === "tool")).toHaveLength(0);
			expect(prepared).toEqual([
				{ role: "assistant", content: "done" },
				{ role: "user", content: "next" },
			]);
		});
	});

	it("puts this turn's retrieved text, then the time, on the latest user message only", async () => {
		const history: EndpointMessage[] = [
			{ from: "user", content: "one" },
			{ from: "assistant", content: "ok" },
			{ from: "user", content: "two" },
		];
		const out = await prepareMessagesWithFiles(history, imageProcessor, false, {
			turnContext: "PASSAGES",
			now: new Date("2026-12-11T10:00:00Z"),
		});
		expect(out[0].content).toBe("one");
		const last = String(out[2].content);
		expect(last.startsWith("two\n\n[Added by the app")).toBe(true);
		expect(last.indexOf("PASSAGES")).toBeLessThan(last.indexOf("Current date and time"));
	});

	describe("the flat/replayed boundary of a long chat", () => {
		const chat = (turns: number): EndpointMessage[] =>
			Array.from({ length: turns }, (_, i) => [
				{ from: "user", content: `question ${i}` } as EndpointMessage,
				{
					from: "assistant",
					content: `answer ${i}`,
					updates: [
						callUpdate(`c${i}`, "update_plan", { q: String(i) }),
						resultUpdate(`c${i}`, "update_plan", "x".repeat(20_000)),
					],
				} as EndpointMessage,
			]).flat();
		const replayedTurns = async (history: EndpointMessage[], contextLengthTokens?: number) =>
			(
				await prepareMessagesWithFiles(history, imageProcessor, false, {
					replayToolHistory: true,
					contextLengthTokens,
				})
			).filter((m) => m.role === "tool").length;

		it("a reported window alone decides: a 1M window is not capped by the flat ceiling", async () => {
			// 30 turns of 20k characters is 600k, past the 400k ceiling that applies with no window
			expect(await replayedTurns(chat(30), 1_048_576)).toBe(30);
			expect(await replayedTurns(chat(30), undefined)).toBeLessThan(30);
		});

		it("moves in steps: the set of replayed turns changes once per step, not once per request", async () => {
			const firsts: number[] = [];
			for (let turns = 24; turns <= 24 + 4 * REPLAY_BOUNDARY_STEP_TURNS; turns += 1) {
				const count = await replayedTurns(chat(turns), undefined);
				firsts.push(turns - count); // how many older turns are flat
			}
			const moves = firsts.filter((flat, i) => i > 0 && flat !== firsts[i - 1]).length;
			// the boundary may move up by a whole step each time, at most once per step of growth
			expect(moves).toBeLessThanOrEqual(5);
			// and every boundary is a multiple of the step (counted from the oldest turn)
			for (const flat of firsts) expect(flat % REPLAY_BOUNDARY_STEP_TURNS).toBe(0);
		});
	});

	it("charges an image a nominal size rather than its encoded length", async () => {
		// A data URL runs to hundreds of thousands of characters. Charging that
		// would let one attachment flatten every replayable turn behind it, even
		// though the image itself costs the model ~a thousand tokens.
		const bigImage = "data:image/png;base64," + "A".repeat(400_000);
		const processor = (async () => ({
			mime: "image/png",
			image: { toString: () => "A".repeat(400_000) },
		})) as unknown as ReturnType<typeof makeImageProcessor>;

		const prepared = await prepareMessagesWithFiles(
			[
				{
					from: "user",
					content: "look",
					files: [{ type: "base64", name: "a.png", value: bigImage, mime: "image/png" }],
				},
				{
					from: "assistant",
					content: "done",
					updates: [callUpdate("c1", "search", { q: "x" }), resultUpdate("c1", "search", "result")],
				},
				{ from: "user", content: "next" },
			],
			processor,
			true,
			{ replayToolHistory: true }
		);

		expect(prepared.filter((m) => m.role === "tool")).toHaveLength(1);
	});

	it("dedups a round preamble persisted with leading whitespace", async () => {
		// The pre-tool stream often starts with newlines after a think block; a
		// Call update persisted untrimmed must still match the trim-normalized
		// visible text, or the preamble replays twice.
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "<think>plan</think>\n\nLet me check that.\n\nHere is the answer.",
				updates: [
					{
						...callUpdate("u1", "get_weather", { city: "Paris" }),
						reasoning: "plan",
						content: "\n\nLet me check that.",
					},
					resultUpdate("u1", "get_weather", "18°C"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const roundMessage = prepared[0] as { content?: string };
		const finalMessage = prepared.at(-1) as { content?: string };
		expect(roundMessage.content).toBe("Let me check that.");
		expect(finalMessage.content).toContain("Here is the answer.");
		expect(finalMessage.content).not.toContain("Let me check that.");
	});

	it("re-attaches persisted round reasoning to its own tool-call message", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content:
					"<think>round one reasoning</think><think>final reasoning</think>It is 18°C in Paris.",
				updates: [
					{
						...callUpdate("u1", "get_weather", { city: "Paris" }),
						reasoning: "round one reasoning",
					},
					resultUpdate("u1", "get_weather", "18°C"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared).toEqual([
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "u10000000",
						type: "function",
						function: { name: "get_weather", arguments: '{"city":"Paris"}' },
					},
				],
				reasoning_content: "round one reasoning",
			},
			{
				role: "tool",
				tool_call_id: "u10000000",
				content: markUntrustedResult("get_weather", `18°C`),
			},
			{
				role: "assistant",
				content: "It is 18°C in Paris.",
				reasoning_content: "final reasoning",
			},
		]);
	});

	it("does not delete an unrelated final reasoning block during round dedup, only the positionally-matching one", async () => {
		// The round's persisted reasoning ("Need weather forecast") doesn't
		// exactly match either extracted <think> block, so exact match misses.
		// It DOES contain "Need weather" (the round's own, positionally-first,
		// mismatched-by-formatting block) as a substring, but it also contains
		// "weather" (the unrelated final block) as a substring — only the first
		// must be removed; the final block must survive.
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "<think>Need weather</think><think>weather</think>Final text.",
				updates: [
					{
						...callUpdate("u1", "get_weather", { city: "Paris" }),
						reasoning: "Need weather forecast",
					},
					resultUpdate("u1", "get_weather", "18°C"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const finalMessage = prepared.at(-1) as { content?: string; reasoning_content?: string };
		expect(finalMessage.content).toBe("Final text.");
		expect(finalMessage.reasoning_content).toBe("weather");
	});

	it("never expands an older turn when a newer turn already fell back to flat", async () => {
		// The newest turn alone exceeds the whole 400k ceiling — the one case
		// that may degrade it — so it goes flat; the older turn must then go
		// flat too, even though it would fit on its own.
		const turn = (prefix: string, calls: number): EndpointMessage => ({
			from: "assistant",
			content: `${prefix} done`,
			updates: Array.from({ length: calls }, (_, i) => [
				callUpdate(`${prefix}${i}`, "search", { q: String(i) }),
				resultUpdate(`${prefix}${i}`, "search", "x".repeat(8000)),
			]).flat(),
		});
		const messages: EndpointMessage[] = [
			turn("old", 2),
			{ from: "user", content: "next" },
			turn("new", 60),
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared).toEqual([
			{ role: "assistant", content: "old done" },
			{ role: "user", content: "next" },
			{ role: "assistant", content: "new done" },
		]);
	});

	it("omits an empty flat fallback once the budget is exhausted", async () => {
		// The newest turn alone exceeds the budget, forcing every turn flat;
		// the older turn was interrupted before any visible text, so its flat
		// shape would be {role: assistant, content: ""} — it must be omitted
		// like the replay and plain branches already do, not emitted.
		const interrupted: EndpointMessage = {
			from: "assistant",
			content: "",
			updates: [callUpdate("i1", "search", { q: "x" })],
		};
		const huge: EndpointMessage = {
			from: "assistant",
			content: "new done",
			updates: Array.from({ length: 60 }, (_, i) => [
				callUpdate(`new${i}`, "search", { q: String(i) }),
				resultUpdate(`new${i}`, "search", "x".repeat(8000)),
			]).flat(),
		};
		const messages: EndpointMessage[] = [interrupted, { from: "user", content: "next" }, huge];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared).toEqual([
			{ role: "user", content: "next" },
			{ role: "assistant", content: "new done" },
		]);
	});

	it("does not pull final-answer text matching an unstreamed preamble before the tools", async () => {
		// A preamble persisted on the Call update but never merged into stored
		// content (it arrived in the same delta as the first tool_calls entry)
		// is not a prefix of the visible text. Identical text inside the final
		// answer must stay where it is — mild duplication is acceptable,
		// reordering the conversation is not.
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "The answer is 42. Let me check. Done.",
				updates: [
					{ ...callUpdate("u1", "search", { q: "x" }), content: "Let me check." },
					resultUpdate("u1", "search", "42"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared[0]).toMatchObject({ role: "assistant", content: "Let me check." });
		expect(prepared.at(-1)).toEqual({
			role: "assistant",
			content: "The answer is 42. Let me check. Done.",
		});
	});

	it("attachReasoning splits reasoning out but never emits tool messages", async () => {
		const messages: EndpointMessage[] = [
			{ from: "user", content: "hi" },
			{
				from: "assistant",
				content: "<think>inline part</think>final answer",
				reasoning: "stored part",
				updates: [
					callUpdate("u1", "get_weather", { city: "Paris" }),
					resultUpdate("u1", "get_weather", "18°C"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: true,
		});
		expect(prepared).toEqual([
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: "final answer",
				reasoning_content: "stored part\ninline part",
			},
		]);
	});

	it("attachReasoning leaves assistant turns without reasoning untouched", async () => {
		const messages: EndpointMessage[] = [{ from: "assistant", content: "plain answer" }];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: true,
		});
		expect(prepared).toEqual([{ role: "assistant", content: "plain answer" }]);
		expect("reasoning_content" in prepared[0]).toBe(false);
	});

	it("omits an interrupted reasoning-only turn entirely when attachReasoning is off, instead of a phantom empty message", async () => {
		// content is only a think block (no visible text ever streamed) and
		// attachReasoning is false, so wantsReasoning is false: the plain
		// {role: assistant, content: visible} path would otherwise emit an
		// empty-content message with nothing else attached.
		const messages: EndpointMessage[] = [
			{ from: "user", content: "hi" },
			{ from: "assistant", content: "<think>only reasoning, no answer</think>" },
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: false,
		});
		expect(prepared).toEqual([{ role: "user", content: "hi" }]);
	});

	it("attachReasoning spends the same replay budget, oldest turns first, without leaking <think> in the fallback", async () => {
		// Two turns of ~250k reasoning exceed the 400k budget: the newest keeps
		// reasoning_content, the oldest falls back to a <think>-stripped flat
		// shape (not the raw string) so models that must never see historical
		// thoughts (e.g. Gemma) don't get them just because the budget ran out.
		const bigReasoningTurn = (n: number): EndpointMessage => ({
			from: "assistant",
			content: `<think>${"x".repeat(250_000)}</think>answer ${n}`,
		});
		const messages: EndpointMessage[] = [bigReasoningTurn(1), bigReasoningTurn(2)];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: true,
		});
		expect("reasoning_content" in prepared[0]).toBe(false);
		expect(prepared[0]).toEqual({ role: "assistant", content: "answer 1" });
		expect(prepared[1]).toMatchObject({ role: "assistant", content: "answer 2" });
		expect("reasoning_content" in prepared[1]).toBe(true);
	});

	it("replayToolHistory with attachReasoning disabled keeps tool pairs but drops reasoning", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "<think>secret chain</think>done",
				updates: [callUpdate("u1", "search", { q: "x" }), resultUpdate("u1", "search", "res")],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
			attachReasoning: false,
		});
		expect(prepared.filter((m) => m.role === "tool")).toHaveLength(1);
		expect(prepared.at(-1)).toEqual({ role: "assistant", content: "done" });
	});

	it("keeps reasoning bytes exact (no trimming) while still dropping whitespace-only parts", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "<think>  leading and trailing space  </think><think>   </think>done",
				updates: [],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		// the whitespace-only second block is dropped, but the first block's
		// surrounding spaces survive verbatim in the echoed value
		expect(prepared).toEqual([
			{
				role: "assistant",
				content: "done",
				reasoning_content: "  leading and trailing space  ",
			},
		]);
	});

	it("keeps a round's preamble text on its own tool-call message instead of the final answer", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				// message.content is purely the model's own streamed tokens (round
				// preamble(s) + final answer), never the tool's own output text.
				content: "Let me check that.It is 18°C and sunny in Paris.",
				updates: [
					{
						...callUpdate("u1", "get_weather", { city: "Paris" }),
						content: "Let me check that.",
					},
					resultUpdate("u1", "get_weather", "18°C, sunny"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared).toEqual([
			{
				role: "assistant",
				tool_calls: [
					{
						id: "u10000000",
						type: "function",
						function: { name: "get_weather", arguments: '{"city":"Paris"}' },
					},
				],
				content: "Let me check that.",
			},
			{
				role: "tool",
				tool_call_id: "u10000000",
				content: markUntrustedResult("get_weather", `18°C, sunny`),
			},
			{ role: "assistant", content: "It is 18°C and sunny in Paris." },
		]);
	});

	it("replays content as null on the tool-call message when no preamble was persisted (pre-existing messages)", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "It is 18°C and sunny in Paris.",
				updates: [
					callUpdate("u1", "get_weather", { city: "Paris" }),
					resultUpdate("u1", "get_weather", "18°C"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const toolCallMsg = prepared.find((m) => "tool_calls" in m);
		expect(toolCallMsg && "content" in toolCallMsg).toBe(true);
		expect(toolCallMsg?.content).toBeNull();
	});

	it("strips <think> from the replayToolHistory budget fallback instead of leaking it raw", async () => {
		const bigTurn = (n: number): EndpointMessage => ({
			from: "assistant",
			content: `<think>${"x".repeat(250_000)}</think>answer ${n}`,
			updates: [
				callUpdate(`c${n}`, "search", { q: String(n) }),
				resultUpdate(`c${n}`, "search", "x".repeat(60_000)),
			],
		});
		const messages: EndpointMessage[] = [bigTurn(1), bigTurn(2)];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		// turn 1 (oldest) fell back to flat because turn 2 alone (~258k of
		// reasoning + capped tool output) already spends most of the 400k
		// budget: it must be plain content with no reasoning_content leaking
		// through, and no raw <think> tag either.
		const flatCandidates = prepared.filter(
			(m) => m.role === "assistant" && !("tool_calls" in m) && !("reasoning_content" in m)
		);
		expect(flatCandidates).toHaveLength(1);
		expect(flatCandidates[0].content).toBe("answer 1");
		expect(flatCandidates[0].content).not.toContain("<think>");
	});

	it("attaches persisted message.reasoning alongside extracted think blocks", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "<think>inline part</think>final answer",
				reasoning: "stored part",
				updates: [],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		expect(prepared).toEqual([
			{
				role: "assistant",
				content: "final answer",
				reasoning_content: "stored part\ninline part",
			},
		]);
	});

	it("strips historical <think> content even with attachReasoning disabled (Gemma-style models)", async () => {
		// Some vendors (Gemma) document that historical thoughts must be
		// stripped across completed turns. Previously, attachReasoning:false
		// fell through to raw message.content, leaking inline <think> text.
		const messages: EndpointMessage[] = [
			{ from: "assistant", content: "<think>private prior thought</think>Final answer" },
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: false,
		});
		expect(prepared).toEqual([{ role: "assistant", content: "Final answer" }]);
	});

	it("strips historical <think> content with no options passed at all", async () => {
		const messages: EndpointMessage[] = [
			{ from: "assistant", content: "<think>thought</think>done" },
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false);
		expect(prepared).toEqual([{ role: "assistant", content: "done" }]);
	});

	it("strips an empty <think></think> block even when nothing survives to attach as reasoning", async () => {
		const messages: EndpointMessage[] = [{ from: "assistant", content: "<think></think>Hello" }];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: true,
		});
		expect(prepared).toEqual([{ role: "assistant", content: "Hello" }]);
	});

	it("suppresses reasoning_content for a message produced by a different model", async () => {
		// A message can record a producing model other than the current one. Reasoning is conditioned on its own producer, so a
		// message routed to model A must not have its reasoning replayed when
		// the current turn targets model B.
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "<think>model A's private reasoning</think>answer from A",
				routerMetadata: { route: "r", model: "model-a" },
			},
		];
		const suppressed = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: true,
			currentProducerModel: "model-b",
		});
		expect(suppressed).toEqual([{ role: "assistant", content: "answer from A" }]);

		const allowed = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: true,
			currentProducerModel: "model-a",
		});
		expect(allowed).toEqual([
			{
				role: "assistant",
				content: "answer from A",
				reasoning_content: "model A's private reasoning",
			},
		]);
	});

	it("treats a message with no routerMetadata as same-producer (the common pinned-model case)", async () => {
		const messages: EndpointMessage[] = [
			{ from: "assistant", content: "<think>reasoning</think>answer" },
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			attachReasoning: true,
			currentProducerModel: "any-model",
		});
		expect(prepared).toEqual([
			{ role: "assistant", content: "answer", reasoning_content: "reasoning" },
		]);
	});

	it("gates replayed tool-round reasoning by producer, but always replays tool calls/results", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "done",
				routerMetadata: { route: "r", model: "model-a" },
				updates: [
					{
						...callUpdate("u1", "get_weather", { city: "Paris" }),
						reasoning: "model A reasoning",
					},
					resultUpdate("u1", "get_weather", "18°C"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
			currentProducerModel: "model-b",
		});
		// Tool calls and results are protocol-neutral and always replay.
		expect(prepared).toEqual([
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "u10000000",
						type: "function",
						function: { name: "get_weather", arguments: '{"city":"Paris"}' },
					},
				],
			},
			{
				role: "tool",
				tool_call_id: "u10000000",
				content: markUntrustedResult("get_weather", `18°C`),
			},
			{ role: "assistant", content: "done" },
		]);
		// No reasoning_content anywhere, since the producer doesn't match.
		expect(prepared.some((m) => "reasoning_content" in m)).toBe(false);
	});

	it("replays the persisted raw arguments string instead of reserializing sanitized parameters", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "done",
				updates: [
					{
						...callUpdate("u1", "search", { query: "x" }),
						argumentsRaw: '{"query":{"city":"Paris","units":"metric"},"images":["image_1"]}',
					},
					resultUpdate("u1", "search", "res"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const callMessage = prepared[0] as { tool_calls?: Array<{ function: { arguments: string } }> };
		expect(callMessage.tool_calls?.[0]?.function.arguments).toBe(
			'{"query":{"city":"Paris","units":"metric"},"images":["image_1"]}'
		);
	});

	it("falls back to sanitized parameters when argumentsRaw was not persisted (legacy messages)", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "done",
				updates: [callUpdate("u1", "search", { q: "x" }), resultUpdate("u1", "search", "res")],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const callMessage = prepared[0] as { tool_calls?: Array<{ function: { arguments: string } }> };
		expect(callMessage.tool_calls?.[0]?.function.arguments).toBe('{"q":"x"}');
	});

	it("falls back to sanitized parameters when a persisted argumentsRaw is not valid JSON", async () => {
		// toolInvocation.ts already guards this at write time, but replay must
		// never trust a persisted argumentsRaw blindly at its own read
		// boundary — defense in depth against a future write path or
		// otherwise-corrupted data. Invalid JSON here must never reach the
		// outgoing tool_calls.function.arguments, since a provider that
		// validates that field could reject the whole continuation.
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "done",
				updates: [
					{ ...callUpdate("u1", "search", { q: "x" }), argumentsRaw: '{"q":"unterminated' },
					resultUpdate("u1", "search", "res"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const callMessage = prepared[0] as { tool_calls?: Array<{ function: { arguments: string } }> };
		expect(callMessage.tool_calls?.[0]?.function.arguments).toBe('{"q":"x"}');
		expect(() => JSON.parse(callMessage.tool_calls?.[0]?.function.arguments ?? "")).not.toThrow();
	});

	it("falls back to sanitized parameters when a persisted argumentsRaw is valid JSON but not an object", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "done",
				updates: [
					{ ...callUpdate("u1", "search", { q: "x" }), argumentsRaw: "[1,2,3]" },
					resultUpdate("u1", "search", "res"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const callMessage = prepared[0] as { tool_calls?: Array<{ function: { arguments: string } }> };
		expect(callMessage.tool_calls?.[0]?.function.arguments).toBe('{"q":"x"}');
	});

	it("still emits the normalized tool_call_id even when the original provider id is persisted", async () => {
		const messages: EndpointMessage[] = [
			{
				from: "assistant",
				content: "done",
				updates: [
					{ ...callUpdate("u1", "search", { q: "x" }), originalId: "call_abc123XYZ" },
					resultUpdate("u1", "search", "res"),
				],
			},
		];
		const prepared = await prepareMessagesWithFiles(messages, imageProcessor, false, {
			replayToolHistory: true,
		});
		const callMessage = prepared[0] as { tool_calls?: Array<{ id: string }> };
		expect(callMessage.tool_calls?.[0]?.id).toBe("u10000000");
	});
});

describe("telling the model where an attachment is in the sandbox", () => {
	const attached = (): EndpointMessage[] => [
		{
			from: "user",
			content: "summarise it",
			files: [
				{
					type: "base64",
					name: "report.pdf",
					mime: "text/markdown",
					value: Buffer.from("# Report").toString("base64"),
					mountName: "report.pdf",
				},
			],
		},
	];
	const textOf = (out: Awaited<ReturnType<typeof prepareMessagesWithFiles>>) =>
		String(out[0].content);

	it("adds the one line when the code tool is offered", async () => {
		const out = await prepareMessagesWithFiles(attached(), imageProcessor, false, {
			codeToolOffered: true,
		});
		expect(textOf(out)).toContain(
			'<document name="report.pdf" type="text/markdown">\nIts full text is below, already read. The file is also available to code at /mnt/data/report.pdf (its current version, if it has been edited), for computation such as counting, searching at scale or transforming, not to read it again.\n# Report'
		);
	});

	it("leaves it out when code is not on offer", async () => {
		for (const options of [{ codeToolOffered: false }, undefined]) {
			const out = await prepareMessagesWithFiles(attached(), imageProcessor, false, options);
			expect(textOf(out)).not.toContain("/mnt/data");
		}
	});
});

describe("prepareMessagesWithFiles images", () => {
	const noisy = async (side: number, orientation?: number) => {
		const raw = Buffer.alloc(side * side * 3);
		for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 2654435761) >>> 24;
		let inst = sharp(raw, { raw: { width: side, height: side, channels: 3 } });
		if (orientation) inst = inst.withMetadata({ orientation });
		return (await inst.jpeg({ quality: 95 }).toBuffer()).toString("base64");
	};
	const userWith = (...values: string[]): EndpointMessage[] => [
		{
			from: "user",
			content: "read these",
			files: values.map((value, i) => ({
				type: "base64" as const,
				name: `p${i}.jpg`,
				value,
				mime: "image/jpeg",
			})),
		},
	];
	const bytesOf = (prepared: Awaited<ReturnType<typeof prepareMessagesWithFiles>>) => {
		const content = prepared[0].content as Array<{ type: string; image_url?: { url: string } }>;
		return content
			.filter((part) => part.type === "image_url")
			.map((part) => Buffer.from((part.image_url?.url ?? "").split(",")[1], "base64"));
	};

	it("names an attached image's /mnt/data path beside it when view_image or code is offered", async () => {
		const messages = userWith(await noisy(64, 6));
		const withMount: EndpointMessage[] = [
			{
				...messages[0],
				files: [
					{ ...(messages[0].files ?? [])[0], mountName: "17971524588902258982727509672009.jpg" },
				],
			},
		];
		const processor = realImageProcessor(DEFAULT_IMAGE_PROCESSOR_OPTIONS);
		const partsOf = async (options?: {
			viewImageToolOffered?: boolean;
			codeToolOffered?: boolean;
		}) =>
			(await prepareMessagesWithFiles(withMount, processor, true, options))[0].content as Array<{
				type: string;
				text?: string;
			}>;
		const offered = await partsOf({ viewImageToolOffered: true });
		const note = "[image attached: /mnt/data/17971524588902258982727509672009.jpg]";
		expect(offered.map((p) => p.type)).toEqual(["text", "text", "image_url"]);
		expect(offered[1].text).toBe(note);
		expect(offered[0].text).not.toContain("/mnt/data");
		expect((await partsOf({ codeToolOffered: true }))[1].text).toBe(note);
		expect((await partsOf()).map((p) => p.type)).toEqual(["text", "image_url"]);
	});

	const history = () => realImageProcessor(historyImageOptions(DEFAULT_IMAGE_PROCESSOR_OPTIONS));

	it("holds all of a request's images to the total budget, shrinking the oldest first", async () => {
		const processor = realImageProcessor(DEFAULT_IMAGE_PROCESSOR_OPTIONS);
		const messages = userWith(...(await Promise.all([1500, 1500, 1500].map((n) => noisy(n)))));
		const free = bytesOf(await prepareMessagesWithFiles(messages, processor, true));
		const natural = free.reduce((n, b) => n + b.byteLength, 0);
		const budget = natural - 1;
		const held = bytesOf(
			await prepareMessagesWithFiles(messages, processor, true, {
				imageBudget: { bytes: budget, historyProcessor: history() },
			})
		);
		expect(held.reduce((n, b) => n + b.byteLength, 0)).toBeLessThanOrEqual(budget);
		expect(held[0].byteLength).toBeLessThan(free[0].byteLength); // the oldest shrank
		expect(held[2].equals(free[2])).toBe(true); // the newest did not change
	});

	it("keeps attachments plus a round of tool pictures under one total: 7 photos, then 7 views", async () => {
		const processor = realImageProcessor(DEFAULT_IMAGE_PROCESSOR_OPTIONS);
		const files = await Promise.all(Array.from({ length: 7 }, () => noisy(1500)));
		const natural = (
			await Promise.all(
				files.map((value) => processor({ type: "base64", name: "p", value, mime: "image/jpeg" }))
			)
		).reduce((n, r) => n + r.image.byteLength, 0);
		const total = Math.floor(natural * 1.5); // room for the attachments and about half again
		const stats = { bytes: 0 };
		await prepareMessagesWithFiles(userWith(...files), processor, true, {
			imageBudget: { bytes: total, historyProcessor: history(), stats },
		});
		expect(stats.bytes).toBeLessThanOrEqual(total);
		// The round's pictures (seven views of the same photos) get what is left: together, one total.
		const pictures = await fitBatchToBudget(
			files.map((value, i) => ({
				type: "base64" as const,
				name: `v${i}`,
				value,
				mime: "image/jpeg",
			})),
			processor,
			{ bytes: remainingImageBudget(total, stats.bytes), historyProcessor: history() }
		);
		const used = stats.bytes + pictures.reduce((n, r) => n + r.image.byteLength, 0);
		expect(used).toBeLessThanOrEqual(total + 2_000_000); // the floor the pictures are never given less than
		expect(pictures.reduce((n, r) => n + r.image.byteLength, 0)).toBeLessThanOrEqual(
			remainingImageBudget(total, stats.bytes)
		);
	});

	it("sends an EXIF-sideways attachment upright", async () => {
		const processor = realImageProcessor(DEFAULT_IMAGE_PROCESSOR_OPTIONS);
		const raw = Buffer.alloc(300 * 200 * 3, 128);
		const sideways = (
			await sharp(raw, { raw: { width: 300, height: 200, channels: 3 } })
				.withMetadata({ orientation: 6 })
				.jpeg()
				.toBuffer()
		).toString("base64");
		const [sent] = bytesOf(await prepareMessagesWithFiles(userWith(sideways), processor, true));
		const meta = await sharp(sent).metadata();
		expect([meta.width, meta.height, meta.orientation]).toEqual([200, 300, undefined]);
	});
});

describe("a message dictated by voice", () => {
	const history = (dictated: boolean | null | undefined): EndpointMessage[] => [
		{ from: "user", content: "fix the buug in the parser", dictated },
		{ from: "assistant", content: "Done." },
		{ from: "user", content: "and add a test" },
	];

	it("carries the note, on that message only", async () => {
		const prepared = await prepareMessagesWithFiles(history(true), imageProcessor, false);
		expect(prepared).toEqual([
			{ role: "user", content: `${DICTATED_NOTE}\nfix the buug in the parser` },
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "and add a test" },
		]);
		expect(DICTATED_NOTE).toMatch(/dictated by voice and transcribed automatically/);
		expect(DICTATED_NOTE).toMatch(/ask only if it is really ambiguous/);
	});

	it("is not sent for a message that was typed (flag absent, null or false)", async () => {
		for (const flag of [undefined, null, false]) {
			const prepared = await prepareMessagesWithFiles(history(flag), imageProcessor, false);
			expect(JSON.stringify(prepared)).not.toContain("dictated by voice");
		}
	});

	it("is byte-identical on every replay, so the prompt cache holds", async () => {
		const first = await prepareMessagesWithFiles(history(true), imageProcessor, false);
		const later = await prepareMessagesWithFiles(
			[...history(true), { from: "assistant", content: "ok" }, { from: "user", content: "thanks" }],
			imageProcessor,
			false
		);
		expect(JSON.stringify(later.slice(0, 3))).toBe(JSON.stringify(first));
	});
});
