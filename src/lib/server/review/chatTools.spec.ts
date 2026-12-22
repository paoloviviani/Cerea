import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";

vi.mock("#lib/server/database.ts", () => ({ collections: {} }));
vi.mock("#lib/server/config.ts", () => ({ config: { CHAT_AUTO_PERMISSIONS: "true" } }));
vi.mock("#lib/server/logger.ts", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("#lib/server/schedules/grants.ts", () => ({ accessTokenFor: vi.fn() }));

import {
	_resetChatReviewState,
	askFieldsFor,
	autoUsable,
	chatToolReviewer,
	gateFor,
	normalizeChatToolAuto,
	type ChatReviewDeps,
} from "./chatTools";
import { _resetHealth } from "./health";
import { chatPredicateInstructions, inputText } from "./frame";
import { CHAT_DEFAULT_INSTRUCTIONS, TRAILER } from "./policyText";

const cfg = normalizeChatToolAuto({
	mode: "auto",
	decisionModelId: "judge",
	threshold: 0.85,
	instructions: "",
});
const userId = new ObjectId();

function deps(answer: Awaited<ReturnType<ChatReviewDeps["call"]>>, token: string | null = "tok") {
	const call = vi.fn(async () => answer);
	const log = vi.fn(async () => undefined);
	return {
		call,
		log,
		d: { call, log, token: vi.fn(async () => token), now: () => 1_000 } as ChatReviewDeps,
	};
}
const reviewer = (d: ChatReviewDeps, config = cfg) =>
	chatToolReviewer(
		{ userId, conversationId: "c1", conversationTitle: "Plan", turnToken: undefined, config },
		d
	);
const ASK = { tool: "docs:create", args: { title: "Notes" } };

beforeEach(() => {
	_resetChatReviewState();
	_resetHealth();
});

describe("the chat's tool reviewer (ADR 0147)", () => {
	it("allows at or above the threshold and logs it", async () => {
		const { d, call, log } = deps({ ok: true, probability: 0.9 });
		const v = await reviewer(d).review(ASK);
		expect(v.allow).toBe(true);
		expect(call).toHaveBeenCalledWith(
			expect.objectContaining({ modelId: "judge", token: "tok", frame: "chat" })
		);
		expect(log).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: "allowed", class: "tools", deviceId: "chat" })
		);
	});

	it("escalates under the threshold", async () => {
		const { d, log } = deps({ ok: true, probability: 0.6 });
		const v = await reviewer(d).review(ASK);
		expect(v.allow).toBe(false);
		expect(log).toHaveBeenCalledWith(expect.objectContaining({ outcome: "escalated" }));
	});

	it.each([
		["refusal", { ok: false, kind: "refusal", detail: "the model declined" }],
		["unreachable", { ok: false, kind: "unreachable", detail: "timed out" }],
		["malformed", { ok: false, kind: "malformed", detail: "no answer" }],
	] as const)("escalates when the answer is %s", async (_n, answer) => {
		const { d } = deps(answer);
		expect((await reviewer(d).review(ASK)).allow).toBe(false);
	});

	it("escalates with no token, with no model, and when the call is too long", async () => {
		const noToken = deps({ ok: true, probability: 0.99 }, null);
		expect((await reviewer(noToken.d).review(ASK)).allow).toBe(false);
		expect(noToken.call).not.toHaveBeenCalled();

		const none = deps({ ok: true, probability: 0.99 });
		const noModel = normalizeChatToolAuto({ mode: "auto", decisionModelId: null });
		expect((await reviewer(none.d, noModel).review(ASK)).allow).toBe(false);
		expect(none.call).not.toHaveBeenCalled();

		const long = deps({ ok: true, probability: 0.99 });
		const big = { tool: "x:y", args: { text: "a".repeat(9000) } };
		expect((await reviewer(long.d).review(big)).allow).toBe(false);
		expect(long.call).not.toHaveBeenCalled();
	});

	it("stops asking the model while it keeps failing, and never allows on a failure", async () => {
		const { d, call } = deps({ ok: false, kind: "unreachable", detail: "timed out" });
		const r = reviewer(d);
		for (let i = 0; i < 5; i++) expect((await r.review(ASK)).allow).toBe(false);
		// Three failures open the breaker; the rest come to the user without a call.
		expect(call).toHaveBeenCalledTimes(3);
	});

	it("is on only for Auto with a model", () => {
		expect(autoUsable(cfg)).toBe(true);
		expect(autoUsable(normalizeChatToolAuto(null))).toBe(false);
		expect(autoUsable(normalizeChatToolAuto({ mode: "auto" }))).toBe(false);
	});

	it("shows the reviewer the tool, the arguments and the chat title as fenced data, under the chat's wording", () => {
		const fields = askFieldsFor(ASK, "Plan");
		expect(fields).toMatchObject({ class: "tools", tool: "docs:create", sessionTitle: "Plan" });
		const text = inputText(fields);
		expect(text).toContain("<<<ACTION");
		expect(text).toContain("Notes");
		const prompt = chatPredicateInstructions("", { withContext: true });
		expect(prompt).toContain("chat assistant");
		expect(prompt).toContain(CHAT_DEFAULT_INSTRUCTIONS);
		expect(prompt.endsWith(TRAILER)).toBe(true);
		expect(chatPredicateInstructions("Only answer true for notes.")).toContain(
			"Only answer true for notes."
		);
	});

	it("changes only the second option's gate, and never turns Auto into Allow", () => {
		const allow = normalizeChatToolAuto(null);
		const noModel = normalizeChatToolAuto({ mode: "auto" });
		// Allow stays Allow, Ask stays Ask (a scheduled run in Ask mode arrives as manual too).
		expect(gateFor("always-allow", allow)).toEqual({
			gatePolicy: "always-allow",
			autoReview: false,
			useReviewer: false,
		});
		expect(gateFor("manual", cfg)).toEqual({
			gatePolicy: "manual",
			autoReview: false,
			useReviewer: false,
		});
		// Auto: manual with a reviewer; without a usable one still manual (cards), not allow.
		expect(gateFor("always-allow", cfg)).toEqual({
			gatePolicy: "manual",
			autoReview: true,
			useReviewer: true,
		});
		expect(gateFor("always-allow", noModel)).toEqual({
			gatePolicy: "manual",
			autoReview: true,
			useReviewer: false,
		});
	});
});

describe("a review late in a long run", () => {
	it("is asked with the current token", async () => {
		const { d, call } = deps({ ok: true, probability: 0.99 });
		await reviewer(d).review({ ...ASK, freshToken: async () => "fresh-token" });
		expect(call).toHaveBeenCalledWith(expect.objectContaining({ token: "fresh-token" }));
	});
});
