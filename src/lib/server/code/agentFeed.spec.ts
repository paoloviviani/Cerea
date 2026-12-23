import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	agentFeedEvent,
	agentFeedForget,
	agentFeedOf,
	closeAgentFeed,
	MAX_PER_OWNER,
	openAgentFeed,
} from "./agentFeed.ts";
import { OpError, type Envelope, type NormalizedEvent } from "#lib/types/machineProtocol.ts";

const envelope = (sessionId: string, event: NormalizedEvent): Envelope => ({
	sessionId,
	rootSessionId: sessionId,
	epoch: "e",
	seq: 1,
	event,
});
const busy = (id: string) => envelope(id, { kind: "status", status: "busy" });
const ids = () => [...agentFeedOf(["me"]).agents.values()].map((a) => a.agentId);

const session = (id: string) => ({ id, status: "busy" });
const link = (sessionList: () => Promise<unknown>, permissionsPending?: () => Promise<unknown>) =>
	({
		sessionList: vi.fn(sessionList),
		permissionsPending: vi.fn(
			permissionsPending ?? (async () => ({ permissions: [], questions: [] }))
		),
	}) as never as Parameters<typeof openAgentFeed>[2] & {
		sessionList: ReturnType<typeof vi.fn>;
	};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	for (const id of ["d1", "d2"]) closeAgentFeed(id);
	vi.useRealTimers();
});
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("the agent feed's table", () => {
	it("holds a bounded number per owner, over all their computers", async () => {
		const empty = async () => ({ sessions: [] });
		openAgentFeed("d1", "me", link(empty));
		openAgentFeed("d2", "me", link(empty));
		await settle();
		for (let i = 0; i < MAX_PER_OWNER; i++) agentFeedEvent("d1", busy(`s${i}`));
		agentFeedEvent("d2", busy("over"));
		expect(ids()).toHaveLength(MAX_PER_OWNER);
		expect(ids()).not.toContain("over");
		agentFeedEvent("d1", envelope("s0", { kind: "status", status: "idle" }));
		agentFeedEvent("d2", busy("over"));
		expect(ids()).toContain("over");
	});

	it("asks again after a failure, and not for what a computer cannot say", async () => {
		let fail = true;
		const flaky = link(async () => {
			if (fail) throw new OpError("unavailable", "no");
			return { sessions: [session("a")] };
		});
		openAgentFeed("d1", "me", flaky);
		await settle();
		expect(ids()).toEqual([]);
		fail = false;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(ids()).toEqual(["a"]);

		const old = link(
			async () => ({ sessions: [] }),
			async () => {
				throw new OpError("unsupported", "no");
			}
		);
		openAgentFeed("d2", "me", old);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(old.sessionList).toHaveBeenCalledOnce();
	});

	it("does not bring back what was deleted while the computer was answering", async () => {
		let answer: (value: unknown) => void = () => undefined;
		openAgentFeed(
			"d1",
			"me",
			link(() => new Promise((resolve) => (answer = resolve)))
		);
		agentFeedForget("d1", "a");
		answer({ sessions: [session("a"), session("b")] });
		await settle();
		expect(ids()).toEqual(["b"]);
	});

	it("drops an answer that arrives after the connection ended", async () => {
		let answer: (value: unknown) => void = () => undefined;
		openAgentFeed(
			"d1",
			"me",
			link(() => new Promise((resolve) => (answer = resolve)))
		);
		closeAgentFeed("d1");
		answer({ sessions: [session("a")] });
		await settle();
		expect(ids()).toEqual([]);
	});
});
