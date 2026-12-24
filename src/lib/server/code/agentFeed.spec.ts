import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	agentFeedEvent,
	agentFeedForget,
	agentFeedForgetWorkspace,
	agentFeedLeft,
	agentFeedOf,
	agentFeedSession,
	closeAgentFeed,
	MAX_ASKING,
	MAX_PER_OWNER,
	MAX_TITLES,
	openAgentFeed,
	REFRESH_MS,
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
		await vi.advanceTimersByTimeAsync(6_000);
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

	it("asks a computer with something to show again, and repairs a lost event", async () => {
		let status = "busy";
		const computer = link(async () => ({ sessions: [{ id: "a", status }] }));
		openAgentFeed("d1", "me", computer);
		await settle();
		expect(ids()).toEqual(["a"]);
		status = "idle";
		await vi.advanceTimersByTimeAsync(REFRESH_MS * 1.3);
		expect(ids()).toEqual([]);
		// Nothing left to be wrong about.
		await vi.advanceTimersByTimeAsync(REFRESH_MS * 10);
		expect(computer.sessionList).toHaveBeenCalledTimes(2);
		// Until something is heard again.
		agentFeedEvent("d1", busy("a"));
		await vi.advanceTimersByTimeAsync(REFRESH_MS * 1.3);
		expect(ids()).toEqual([]);
	});

	it("repeats only what failed, for as long as it fails", async () => {
		const pending = vi.fn();
		const computer = link(async () => {
			throw new OpError("unavailable", "no");
		});
		computer.permissionsPending = pending.mockResolvedValue({ permissions: [], questions: [] });
		openAgentFeed("d1", "me", computer);
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		expect(computer.sessionList.mock.calls.length).toBeGreaterThan(8);
		expect(pending).toHaveBeenCalledOnce();
	});

	it("takes a list that is not whole as a failed question, and drops nothing for it", async () => {
		let complete = false;
		const computer = link(async () => ({ sessions: [session("b")], complete }));
		openAgentFeed("d1", "me", computer);
		agentFeedEvent("d1", busy("a"));
		await settle();
		expect(ids().sort()).toEqual(["a", "b"]);
		complete = true;
		await vi.advanceTimersByTimeAsync(6_000);
		expect(ids()).toEqual(["b"]);
	});

	it("asks a few computers at a time", async () => {
		const answers: (() => void)[] = [];
		let calls = 0;
		const slow = () =>
			link(() => {
				calls++;
				return new Promise((resolve) => answers.push(() => resolve({ sessions: [] })));
			});
		const names = Array.from({ length: MAX_ASKING + 3 }, (_, i) => `q${i}`);
		for (const name of names) openAgentFeed(name, "me", slow());
		expect(calls).toBe(MAX_ASKING);
		answers[0]();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(calls).toBe(MAX_ASKING + 1);
		// One that leaves gives up its place.
		closeAgentFeed("q1");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(calls).toBe(MAX_ASKING + 2);
		for (const name of names) closeAgentFeed(name);
	});

	it("says error for a turn that failed, until the session is busy again", async () => {
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({ sessions: [] }))
		);
		await settle();
		const idle = envelope("a", { kind: "status", status: "idle" });
		const state = () => agentFeedOf(["me"]).agents.get("d1 a")?.state;
		agentFeedEvent("d1", busy("a"));
		agentFeedEvent("d1", envelope("a", { kind: "error", message: "boom" }));
		expect(state()).toBe("running");
		agentFeedEvent("d1", idle);
		expect(state()).toBe("error");
		agentFeedEvent("d1", busy("a"));
		agentFeedEvent("d1", idle);
		expect(state()).toBeUndefined();
	});

	it("keeps a failure over a list that says idle, and ignores one first heard of there", async () => {
		const computer = link(async () => ({
			sessions: [
				{ id: "a", status: "idle" },
				{ id: "old", status: "error" },
			],
		}));
		openAgentFeed("d1", "me", computer);
		await settle();
		expect(ids()).toEqual([]);
		agentFeedEvent("d1", envelope("a", { kind: "error", message: "boom" }));
		await vi.advanceTimersByTimeAsync(REFRESH_MS * 1.3);
		expect(computer.sessionList).toHaveBeenCalledTimes(2);
		expect([...agentFeedOf(["me"]).agents.values()].map((a) => a.state)).toEqual(["error"]);
	});

	it("drops an archived folder's sessions at once, whatever the computer then answers", async () => {
		let answers = true;
		openAgentFeed(
			"d1",
			"me",
			link(async () => {
				if (!answers) throw new OpError("unavailable", "no");
				return {
					sessions: [
						{ ...session("a"), workspaceId: "w1" },
						{ ...session("b"), workspaceId: "w2" },
					],
				};
			})
		);
		await settle();
		answers = false;
		agentFeedForgetWorkspace("d1", "w1");
		expect(ids()).toEqual(["b"]);
	});

	const touched = () => [...agentFeedOf(["me"]).touched.values()];

	it("says the idle sessions of an archived folder are gone, however many", async () => {
		const rows = Array.from({ length: 250 }, (_, i) => ({
			id: `s${i}`,
			status: "idle",
			workspaceId: "w1",
		}));
		const kept = { id: "kept", status: "idle", workspaceId: "w2" };
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({ sessions: [...rows, kept] }))
		);
		await settle();
		agentFeedSession("d1", { id: "new", title: "New", workspaceId: "w1" });
		agentFeedForgetWorkspace("d1", "w1");
		const gone = touched();
		expect(gone).toHaveLength(200);
		expect(gone.map((t) => t.agentId)).toContain("new");
		expect(gone.map((t) => t.agentId)).not.toContain("kept");
		expect(new Set(gone.map(agentFeedLeft))).toEqual(new Set(["gone"]));
	});

	it("announces the root already known when a rename names none", async () => {
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({ sessions: [] }))
		);
		await settle();
		agentFeedSession("d1", { id: "kid", title: "Task", rootId: "top" });
		agentFeedSession("d1", { id: "kid", title: "Renamed" });
		expect(touched().map((t) => t.agentId)).toEqual(["top"]);
	});

	it("says idle, not gone, for a session that started while the list was made", async () => {
		let answer: (value: unknown) => void = () => undefined;
		openAgentFeed(
			"d1",
			"me",
			link(() => new Promise((resolve) => (answer = resolve)))
		);
		agentFeedEvent("d1", busy("new"));
		answer({ sessions: [] });
		await settle();
		const was = agentFeedOf(["me"]).agents.get("d1 new");
		agentFeedEvent("d1", envelope("new", { kind: "status", status: "idle" }));
		expect(was && agentFeedLeft(was)).toBe("idle");
	});

	it("leaves out the asks of a deleted session that the computer still names", async () => {
		let fail = true;
		openAgentFeed(
			"d1",
			"me",
			link(
				async () => ({ sessions: [] }),
				async () => {
					if (fail) throw new OpError("unavailable", "no");
					return {
						permissions: [{ sessionId: "a", rootId: "a", request: { id: "p1" } }],
						questions: [],
					};
				}
			)
		);
		await settle();
		agentFeedForget("d1", "a");
		fail = false;
		await vi.advanceTimersByTimeAsync(6_000);
		expect(agentFeedOf(["me"]).asks.size).toBe(0);
	});

	it("takes no long root, keeps of an event only what it needs, and makes room for asks", async () => {
		let answer: (value: unknown) => void = () => undefined;
		openAgentFeed(
			"d1",
			"me",
			link(() => new Promise((resolve) => (answer = resolve)))
		);
		agentFeedEvent("d1", { ...busy("child"), rootSessionId: "r".repeat(201) });
		expect(ids()).toEqual([]);
		const event: NormalizedEvent = { kind: "status", status: "busy" };
		agentFeedEvent("d1", envelope("a", event));
		event.status = "idle";
		answer({ sessions: [] });
		await settle();
		expect(ids()).toEqual(["a"]);

		agentFeedEvent("d1", envelope("failed", { kind: "error", message: "boom" }));
		for (let i = 0; i < MAX_PER_OWNER - 2; i++) agentFeedEvent("d1", busy(`s${i}`));
		agentFeedEvent("d1", envelope("a", { kind: "question.asked", request: { id: "q" } as never }));
		expect(agentFeedOf(["me"]).asks.size).toBe(1);
		expect(ids()).not.toContain("failed");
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

	it("asks again after an answer that could not be taken in", async () => {
		let broken = true;
		const computer = link(async () => (broken ? { sessions: null } : { sessions: [session("a")] }));
		openAgentFeed("d1", "me", computer);
		await settle();
		broken = false;
		await vi.advanceTimersByTimeAsync(6_000);
		expect(computer.sessionList).toHaveBeenCalledTimes(2);
		expect(ids()).toEqual(["a"]);
	});

	it("takes no failure from a deleted session", async () => {
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({ sessions: [] }))
		);
		await settle();
		agentFeedEvent("d1", busy("a"));
		agentFeedForget("d1", "a");
		agentFeedEvent("d1", envelope("a", { kind: "error", message: "boom" }));
		agentFeedEvent("d1", envelope("a", { kind: "status", status: "idle" }));
		expect(ids()).toEqual([]);
	});

	it("knows the titles a computer lists, and remembers a bounded number", async () => {
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({ sessions: [{ ...session("a"), title: "A" }] }))
		);
		await settle();
		const said = () => [...agentFeedOf(["me"]).touched.values()].map((t) => [t.agentId, t.at]);
		const heard = (id: string, title: string) =>
			agentFeedEvent("d1", envelope(id, { kind: "session", session: { id, title } as never }));

		heard("a", "A");
		expect(said()).toEqual([]);
		heard("b", "B");
		const [[, first]] = said();
		heard("b", "B");
		expect(said()).toEqual([["b", first]]);
		for (let i = 0; i < MAX_TITLES; i++) heard(`s${i}`, "x");
		// Forgotten, so it counts as new again.
		heard("b", "B");
		expect(said().find(([id]) => id === "b")?.[1]).toBeGreaterThan(first as number);
	});
});
