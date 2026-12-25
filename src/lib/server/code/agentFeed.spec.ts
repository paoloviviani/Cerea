import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	agentFeedEvent,
	agentFeedForget,
	agentFeedForgetWorkspace,
	agentFeedLeft,
	agentFeedOf,
	agentFeedSession,
	closeAgentFeed,
	DOUBT_GAP_MS,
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

	/** A computer with these rows, which a spec may change or stop answering. */
	const computer = (rows: Record<string, unknown>[]) => {
		const state = { rows, answers: true, complete: true };
		const made = link(async () => {
			if (!state.answers) throw new OpError("unavailable", "no");
			return { sessions: state.rows, complete: state.complete };
		});
		openAgentFeed("d1", "me", made);
		return { state, made };
	};
	const row = (id: string, workspaceId: string, status = "idle") => ({ id, status, workspaceId });
	const touched = () => [...agentFeedOf(["me"]).touched.values()];
	const said = () => touched().map((t) => [t.agentId, agentFeedLeft(t)]);

	it("drops an archived folder's sessions once a whole list lacks them", async () => {
		const { state } = computer([row("a", "w1", "busy"), row("q", "w1"), row("b", "w2", "busy")]);
		await settle();
		// No list, then a list that is not whole: nothing is known to be gone.
		state.answers = false;
		agentFeedForgetWorkspace("d1", "w1");
		await settle();
		expect(ids()).toEqual(["a", "b"]);
		expect(said()).toEqual([
			["q", "idle"],
			["a", "idle"],
		]);
		state.answers = true;
		state.complete = false;
		state.rows = [row("b", "w2", "busy")];
		await vi.advanceTimersByTimeAsync(6_000);
		expect(ids()).toEqual(["a", "b"]);
		expect(said().map(([, is]) => is)).toEqual(["idle", "idle"]);
		state.complete = true;
		await vi.advanceTimersByTimeAsync(40_000);
		expect(ids()).toEqual(["b"]);
		expect(said()).toEqual([
			["q", "gone"],
			["a", "gone"],
		]);
	});

	it.each(["idle", "busy"])(
		"never says gone for a session (%s) that is under another folder too",
		async (status) => {
			// The computer has one path twice; either folder may be the one archived.
			for (const [first, second] of [
				["w1", "w2"],
				["w2", "w1"],
			]) {
				const { state } = computer([row("a", first, status), row("a", second, status)]);
				await settle();
				state.rows = [row("a", "w2", status)];
				agentFeedForgetWorkspace("d1", "w1");
				expect(ids()).toEqual(status === "busy" ? ["a"] : []);
				expect(said().map(([, is]) => is)).not.toContain("gone");
				await settle();
				expect(ids()).toEqual(status === "busy" ? ["a"] : []);
				expect(said().map(([, is]) => is)).not.toContain("gone");
				// The other one too: now it is.
				state.rows = [];
				agentFeedForgetWorkspace("d1", "w2");
				await settle();
				expect(said()).toEqual([["a", "gone"]]);
			}
		}
	);

	it("does not take a list asked before the archive for what is left after it", async () => {
		const answers: ((value: unknown) => void)[] = [];
		openAgentFeed(
			"d1",
			"me",
			link(() => new Promise((resolve) => answers.push(resolve)))
		);
		answers[0]({ sessions: [row("a", "w1")] });
		await settle();
		agentFeedEvent("d1", busy("x"));
		await vi.advanceTimersByTimeAsync(REFRESH_MS * 1.3);
		expect(answers).toHaveLength(2);
		agentFeedForgetWorkspace("d1", "w1");
		answers[1]({ sessions: [row("a", "w1")] });
		await settle();
		answers[2]({ sessions: [] });
		await settle();
		expect(said()).toContainEqual(["a", "gone"]);
	});

	it("says the idle sessions of an archived folder are gone, however many", async () => {
		const rows = Array.from({ length: 250 }, (_, i) => row(`s${i}`, "w1"));
		const { state } = computer([...rows, row("kept", "w2")]);
		await settle();
		agentFeedSession("d1", { id: "new", title: "New", workspaceId: "w1" });
		state.rows = [row("kept", "w2")];
		agentFeedForgetWorkspace("d1", "w1");
		await settle();
		const gone = touched();
		expect(gone).toHaveLength(200);
		expect(gone.map((t) => t.agentId)).toContain("new");
		expect(gone.map((t) => t.agentId)).not.toContain("kept");
		expect(new Set(gone.map(agentFeedLeft))).toEqual(new Set(["gone"]));
	});

	it("announces a session of a folder added again, at its next rename", async () => {
		const { state } = computer([row("a", "w1")]);
		await settle();
		state.rows = [];
		agentFeedForgetWorkspace("d1", "w1");
		await settle();
		expect(said()).toEqual([["a", "gone"]]);
		const before = touched()[0].at;
		state.rows = [row("a", "w3")];
		agentFeedSession("d1", { id: "a", title: "Renamed", workspaceId: "w3" });
		await settle();
		expect(said()).toEqual([["a", "idle"]]);
		expect(touched()[0].at).toBeGreaterThan(before);
	});

	it("keeps ignoring the late answer to a rename of a deleted session", async () => {
		const { made } = computer([]);
		await settle();
		agentFeedForget("d1", "a");
		const before = touched();
		agentFeedSession("d1", { id: "a", title: "Late" });
		await settle();
		expect(made.sessionList).toHaveBeenCalledTimes(2);
		expect(touched()).toEqual(before);
		expect(said()).toEqual([["a", "gone"]]);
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

	it("ignores the blank session an old galopin's rename answers", async () => {
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({ sessions: [] }))
		);
		await settle();
		agentFeedSession("d1", { id: "", title: "" });
		expect(touched()).toEqual([]);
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

	it("spaces the askings a removed session's events cause, and asks what failed along", async () => {
		let asksFail = true;
		const computer = link(
			async () => ({ sessions: [] }),
			async () => {
				if (asksFail) throw new OpError("unavailable", "no");
				return { permissions: [], questions: [] };
			}
		);
		openAgentFeed("d1", "me", computer);
		await settle();
		agentFeedForget("d1", "gone");
		const asked = () => vi.mocked(computer.sessionList).mock.calls.length;
		const asks = () => vi.mocked(computer.permissionsPending).mock.calls.length;
		const [before, asksBefore] = [asked(), asks()];
		asksFail = false;
		for (let i = 0; i < 100; i++) {
			agentFeedSession("d1", { id: "gone", title: `t${i}` });
			await vi.advanceTimersByTimeAsync(100);
		}
		// Ten seconds of events: at once, then once per gap.
		expect(asked() - before).toBeGreaterThanOrEqual(2);
		expect(asked() - before).toBeLessThanOrEqual(10_000 / DOUBT_GAP_MS + 1);
		expect(asks()).toBeGreaterThan(asksBefore);

		const last = asked();
		agentFeedSession("d1", { id: "gone", title: "late" });
		closeAgentFeed("d1");
		await vi.advanceTimersByTimeAsync(DOUBT_GAP_MS * 2);
		expect(asked()).toBe(last);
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

describe("background commands in the feed", () => {
	const commands = (id: string, running: number) =>
		envelope(id, { kind: "background", running, persistent: 0 });
	const states = () => [...agentFeedOf(["me"]).agents.values()].map((a) => [a.agentId, a.state]);
	const touched = () => [...agentFeedOf(["me"]).touched.values()].map((t) => t.agentId);

	it("reads a session with a command running as running, and says its counts changed", async () => {
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({ sessions: [] }))
		);
		await settle();
		agentFeedEvent("d1", commands("a", 1));
		expect(states()).toEqual([["a", "running"]]);
		expect(touched()).toContain("a");
		agentFeedEvent("d1", envelope("a", { kind: "status", status: "idle" }));
		expect(states()).toEqual([["a", "running"]]);
		agentFeedEvent("d1", commands("a", 0));
		expect(states()).toEqual([]);
	});

	it("learns of the commands from the computer's list", async () => {
		openAgentFeed(
			"d1",
			"me",
			link(async () => ({
				sessions: [{ id: "a", status: "idle", background: { running: 2, persistent: 0 } }],
			}))
		);
		await settle();
		expect(states()).toEqual([["a", "running"]]);
	});
});
