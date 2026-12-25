/**
 * The engine on its own, driven by a tiny policy: what the second port (the chat turn) will use
 * of it that the sub-agent pins do not reach.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageFunctionToolCall } from "openai/resources/chat/completions";

const h = vi.hoisted(() => ({ log: [] as string[] }));

vi.mock("../mcp/toolInvocation", () => ({
	async *executeToolCalls(params: { calls: Array<{ id: string }> }) {
		yield { type: "update", update: "running" };
		yield {
			type: "complete",
			summary: {
				toolMessages: params.calls.map((call) => ({
					role: "tool",
					tool_call_id: call.id,
					content: `ran ${call.id}`,
				})),
			},
		};
	},
}));

const { runAgentLoop } = await import("./engine");
import { turnGrant } from "#lib/server/runTools/grant.ts";
import { createLoopTools } from "#lib/server/runTools/loopTools.ts";
import type { ModelReply } from "./modelCall";
import type { AgentLoopPolicy, Ending, Repair } from "./types";

type Policy = AgentLoopPolicy<string, string, { park: boolean }>;

const call = (id: string): ChatCompletionMessageFunctionToolCall => ({
	id,
	type: "function",
	function: { name: "tool", arguments: "{}" },
});

const reply = (extra: Partial<ModelReply> = {}): ModelReply => ({ toolCalls: [], ...extra });

/** Replies are used in order; the last one repeats. */
function policy(replies: ModelReply[], extra: Partial<Policy> = {}): Policy {
	let n = 0;
	const end: Ending<string, string> = {
		instruction: "answer now",
		answered: (text) => `answered: ${text}`,
		unanswered: () => "unanswered",
	};
	return {
		thread: { initial: [{ role: "user", content: "task" }] },
		abort: { stopped: () => undefined },
		budgets: { rounds: { max: 8, end }, limits: [], nudges: [], roundNudges: [] },
		model: {
			signal: () => undefined,
			open: async ({ messages, withTools }) => {
				h.log.push(`model ${withTools ? "tools" : "no-tools"} ${messages.length}`);
				const next = replies[Math.min(n++, replies.length - 1)];
				return () => next;
			},
			onBackoff: () => {},
			failed: () => ({ result: "failed" }),
			assistantMessage: (_reply, calls) => ({
				role: "assistant",
				content: null,
				tool_calls: calls,
			}),
		},
		accounting: { tokens: () => 10 },
		repairs: [],
		finish: (r) => `finished: ${r.content}`,
		calls: {
			tools: createLoopTools({ grant: turnGrant({}) }),
			open: () => {
				h.log.push("open");
				return { park: false };
			},
			async *settle({ kept, execute }) {
				h.log.push("settle");
				if (kept.park) return { ended: "parked" };
				const out = yield* execute(
					{
						calls: [{ id: "c1", name: "tool", arguments: "{}" }],
					} as unknown as Parameters<typeof execute>[0],
					function* (event) {
						if (event.type === "update") yield "update";
						return undefined;
					}
				);
				return { messages: out.summary?.toolMessages ?? [] };
			},
		},
		...extra,
	};
}

async function drain(p: Policy): Promise<{ yielded: string[]; result: string }> {
	const run = runAgentLoop(p);
	const yielded: string[] = [];
	let step = await run.next();
	while (!step.done) {
		yielded.push(step.value);
		step = await run.next();
	}
	return { yielded, result: step.value };
}

beforeEach(() => {
	h.log.length = 0;
});

describe("runAgentLoop", () => {
	it("runs a round in order: abort, steering, limits, nudges, model, usage, repairs, calls", async () => {
		const p = policy([reply({ toolCalls: [call("c1")] }), reply({ content: "done" })], {
			abort: {
				stopped: () => void h.log.push("abort"),
				afterReply: () => void h.log.push("after reply"),
			},
			thread: {
				initial: [{ role: "user", content: "task" }],
				steering: async () => (h.log.push("steering"), []),
				save: async (messages) => void h.log.push(`save ${messages.length}`),
			},
			accounting: { tokens: () => (h.log.push("usage"), 10) },
			repairs: [{ name: "watch", detect: () => (h.log.push("repairs"), { kind: "none" }) }],
		});
		p.budgets.limits = [
			{ reached: () => (h.log.push("limits"), false), end: p.budgets.rounds?.end as never },
		];
		p.budgets.nudges = [{ name: "n", due: () => true, message: "nudge" }];

		expect((await drain(p)).result).toBe("finished: done");
		const before = ["abort", "steering", "limits"];
		expect(h.log).toEqual([
			"save 1",
			...before,
			"model tools 2",
			"after reply",
			"usage",
			"repairs",
			"open",
			"settle",
			"save 4",
			...before,
			"model tools 4",
			"after reply",
			"usage",
			"repairs",
		]);
	});

	it("counts each repair's retries and holds it to its maximum", async () => {
		const seen: number[] = [];
		const again: Repair<string, string> = {
			name: "again",
			max: 2,
			detect: () => ({
				kind: "retry",
				append: [{ role: "user", content: "again" }],
				log: (attempt) => seen.push(attempt),
			}),
		};
		const result = await drain(policy([reply({ content: "bad" })], { repairs: [again] }));
		expect(seen).toEqual([1, 2]);
		expect(h.log).toEqual(["model tools 1", "model tools 2", "model tools 3"]);
		expect(result.result).toBe("finished: bad");
	});

	it("runs no calls once a repair that discards them is spent", async () => {
		const truncated: Repair<string, string> = {
			name: "truncated",
			max: 0,
			discardsCallsWhenExhausted: true,
			detect: () => ({ kind: "retry", append: [] }),
		};
		const sees: boolean[] = [];
		const after: Repair<string, string> = {
			name: "after",
			detect: ({ exhausted }) => (sees.push(exhausted.has("truncated")), { kind: "none" }),
		};
		await drain(
			policy([reply({ content: "x", toolCalls: [call("c1")] })], {
				repairs: [truncated, after],
				finish: (_reply, _state, exhausted) => [...exhausted].join(),
			})
		).then((out) => expect(out.result).toBe("truncated"));
		expect(sees).toEqual([true]);
		expect(h.log).toEqual(["model tools 1"]);
	});

	it("takes calls a repair recovered from the reply", async () => {
		const recover: Repair<string, string> = {
			name: "recover",
			max: 1,
			detect: () => ({ kind: "calls", calls: [call("c1")] }),
		};
		await drain(policy([reply({ content: "markup" })], { repairs: [recover] }));
		expect(h.log).toEqual(["model tools 1", "open", "settle", "model tools 3"]);
	});

	it("stops at a parked round, and carries a kept one on without asking the model", async () => {
		const p = policy([reply({ toolCalls: [call("c1")] })]);
		p.calls.open = () => ({ park: true });
		const saved: number[] = [];
		p.thread.save = async (messages) => void saved.push(messages.length);
		expect((await drain(p)).result).toBe("parked");
		// The parked round is neither added to nor saved.
		expect(saved).toEqual([1]);

		h.log.length = 0;
		const resumed = policy([reply({ content: "done" })], {
			resume: {
				round: 3,
				kept: { park: false },
				lastTokens: 0,
				spentTokens: 0,
				nudged: [],
				repairs: [],
			},
		});
		expect((await drain(resumed)).result).toBe("finished: done");
		expect(h.log).toEqual(["settle", "model tools 2"]);
	});

	it("tells the policy each finished round's calls and tool messages", async () => {
		const p = policy([reply({ toolCalls: [call("c1")] }), reply({ content: "done" })]);
		const finished = vi.fn();
		p.calls.finished = finished;
		expect((await drain(p)).yielded).toEqual(["update"]);
		expect(finished).toHaveBeenCalledWith(
			[{ id: "c1", name: "tool", arguments: "{}" }],
			[{ role: "tool", tool_call_id: "c1", content: "ran c1" }]
		);
	});

	it("passes on what a yielding model call and ending yield", async () => {
		const p = policy([], {
			budgets: {
				rounds: {
					max: 0,
					end: {
						instruction: "answer now",
						async *answered(text) {
							yield "final";
							return text;
						},
						unanswered: () => "unanswered",
					},
				},
				limits: [],
				nudges: [],
				roundNudges: [],
			},
		});
		p.model.open = async () =>
			async function* () {
				yield "token";
				return reply({ content: "streamed" });
			};
		expect(await drain(p)).toEqual({ yielded: ["token", "final"], result: "streamed" });
	});

	it("answers without tools when a repair asks, and says so when there is no answer", async () => {
		const ask: Repair<string, string> = {
			name: "empty",
			detect: () => ({
				kind: "answerWithoutTools",
				end: {
					instruction: "answer now",
					usable: (text) => text.trim().length > 0,
					answered: (text) => text,
					unanswered: (failure) => (failure ? "request failed" : "nothing readable"),
				},
			}),
		};
		expect(
			(await drain(policy([reply(), reply({ content: " " })], { repairs: [ask] }))).result
		).toBe("nothing readable");
		expect(h.log).toEqual(["model tools 1", "model no-tools 2"]);

		const failing = policy([reply()], { repairs: [ask] });
		const open = failing.model.open;
		failing.model.open = async (input) => {
			if (!input.withTools) throw new Error("down");
			return open(input);
		};
		expect((await drain(failing)).result).toBe("request failed");
	});

	it("sends a request again with the thread the policy gives, in a round and in the last call", async () => {
		const retried = [{ role: "user" as const, content: "without pictures" }];
		const sent: unknown[] = [];
		const p = policy([reply({ content: "done" })]);
		const open = p.model.open;
		let refusals = 1;
		p.model.open = async (input) => {
			sent.push(input.messages);
			if (refusals-- > 0) throw new Error("refused");
			return open(input);
		};
		const calls: string[] = [];
		p.model.failed = (_err, _state, { call: kind }) => (calls.push(kind), { retry: retried });
		expect((await drain(p)).result).toBe("finished: done");
		expect(sent).toEqual([p.thread.initial, retried]);

		const last = policy([reply({ content: "answer" })], {
			budgets: {
				limits: [
					{
						reached: () => true,
						end: { instruction: "now", answered: (t) => t, unanswered: () => "unanswered" },
					},
				],
				nudges: [],
				roundNudges: [],
			},
		});
		const openLast = last.model.open;
		refusals = 1;
		sent.length = 0;
		last.model.open = async (input) => {
			sent.push(input.messages);
			if (refusals-- > 0) throw new Error("refused");
			return openLast(input);
		};
		last.model.failed = p.model.failed;
		expect((await drain(last)).result).toBe("answer");
		expect(calls).toEqual(["round", "last"]);
		expect(sent[1]).toBe(retried);
	});

	it("asks the policy once per request: a retry that fails too is thrown", async () => {
		const p = policy([reply()]);
		let asked = 0;
		p.model.open = async () => {
			throw new Error("still refused");
		};
		p.model.failed = () => (asked++, { retry: p.thread.initial });
		await expect(drain(p)).rejects.toThrow("still refused");
		expect(asked).toBe(1);
	});

	it("leaves the last call unanswered with its own error when the policy throws", async () => {
		const failures: unknown[] = [];
		const down = new Error("down");
		const p = policy([reply()], {
			budgets: {
				limits: [
					{
						reached: () => true,
						end: {
							instruction: "now",
							answered: (t) => t,
							unanswered: (failure) => (failures.push(failure?.error), "unanswered"),
						},
					},
				],
				nudges: [],
				roundNudges: [],
			},
		});
		p.model.open = async () => {
			throw down;
		};
		p.model.failed = (err) => {
			throw err;
		};
		expect((await drain(p)).result).toBe("unanswered");
		expect(failures).toEqual([down]);
	});

	it("completes the calls before the assistant message is built from them", async () => {
		const p = policy([reply({ toolCalls: [call("")] }), reply({ content: "done" })]);
		const finished = vi.fn();
		p.calls.finished = finished;
		p.model.recoverCalls = async function* () {
			yield "recovering";
			return [call("c1")];
		};
		const assistant = vi.spyOn(p.model, "assistantMessage");
		expect((await drain(p)).yielded).toEqual(["recovering", "update"]);
		expect(assistant.mock.calls[0]?.[1]).toEqual([call("c1")]);
		expect(finished.mock.calls[0]?.[0]).toEqual([{ id: "c1", name: "tool", arguments: "{}" }]);
	});

	it("adds a settled round to the thread the policy gives back", async () => {
		const saved: unknown[][] = [];
		const p = policy([reply({ toolCalls: [call("c1")] }), reply({ content: "done" })]);
		p.thread.save = async (messages) => void saved.push(messages);
		p.calls.settle = () => ({
			thread: [{ role: "user", content: "rewritten" }],
			messages: [{ role: "tool", tool_call_id: "c1", content: "ran" }],
		});
		await drain(p);
		expect(saved[1]).toEqual([
			{ role: "user", content: "rewritten" },
			{ role: "tool", tool_call_id: "c1", content: "ran" },
		]);
	});
});

describe("making way (ADR 0172)", () => {
	const rounds = () => [reply({ toolCalls: [call("c1")] }), reply({ content: "done" })];
	const due = async () => (h.log.push("due"), "made way");

	it("ends the run after a round of calls, never before the first model call", async () => {
		const { result } = await drain(policy(rounds(), { makeWay: { due } }));

		expect(result).toBe("made way");
		expect(h.log).toEqual(["model tools 1", "open", "settle", "due"]);
	});

	it("asks a resumed reply before its first model call", async () => {
		const { result } = await drain(policy(rounds(), { makeWay: { resumed: true, due } }));

		expect(result).toBe("made way");
		expect(h.log).toEqual(["due"]);
	});

	it("goes on while nothing is due, and does not ask a run that only writes", async () => {
		const nothing = { due: async () => (h.log.push("due"), undefined) };
		expect((await drain(policy(rounds(), { makeWay: nothing }))).result).toBe("finished: done");
		expect(h.log.filter((entry) => entry === "due")).toHaveLength(1);

		h.log.length = 0;
		await drain(policy([reply({ content: "hello" })], { makeWay: { due } }));
		expect(h.log).not.toContain("due");
	});

	it("does not ask again when a repair sends the model the thread once more", async () => {
		const retry: Repair<string, string> = {
			name: "again",
			detect: ({ reply: r }) =>
				r.content === "bad"
					? { kind: "retry", append: [{ role: "user", content: "again" }] }
					: { kind: "none" },
		};
		let asked = 0;
		await drain(
			policy([reply({ toolCalls: [call("c1")] }), reply({ content: "bad" }), reply()], {
				repairs: [retry],
				makeWay: { due: async () => (asked++, undefined) },
			})
		);

		expect(asked).toBe(1);
	});

	it("comes after the abort check", async () => {
		let asked = 0;
		const { result } = await drain(
			policy(rounds(), {
				abort: { stopped: () => (asked++ ? "stopped" : undefined) },
				makeWay: { due },
			})
		);

		expect(result).toBe("stopped");
		expect(h.log).not.toContain("due");
	});
});
