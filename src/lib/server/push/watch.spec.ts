import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import type { Envelope, NormalizedEvent } from "#lib/types/machineProtocol.ts";
import { must } from "./testSupport";
import { LONG_TURN_MS } from "#lib/utils/pushEvents.ts";
import {
	agentFeedEvent,
	agentFeedForget,
	closeAgentFeed,
	openAgentFeed,
	REFRESH_MS,
} from "#lib/server/code/agentFeed.ts";
import {
	_resetWatchState,
	afterScheduleRun,
	chatTurnFinished,
	observeMachineEvent,
	watchTiming,
} from "./watch";

const me = new ObjectId();
let clock = 1_000_000;
const notify = vi.fn();
const firstCall = () => must(notify.mock.calls[0], "a notification");
const deps = { notify, now: () => clock };

function envelope(event: NormalizedEvent, sessionId = "s1", rootSessionId = sessionId): Envelope {
	return { sessionId, rootSessionId, epoch: "e", seq: 1, event };
}
const status = (s: "busy" | "idle" | "retry") => ({ kind: "status", status: s }) as NormalizedEvent;

/** The computer on the link, its lists unanswered: a held end goes out only then. */
const connected = () =>
	openAgentFeed("dev1", me, {
		sessionList: () => new Promise(() => undefined),
		permissionsPending: () => new Promise(() => undefined),
	} as never);

beforeEach(() => {
	notify.mockReset();
	_resetWatchState();
	clock = 1_000_000;
});

describe("permission asks", () => {
	const asked = (id = "p1"): NormalizedEvent =>
		({ kind: "permission.asked", request: { id } }) as unknown as NormalizedEvent;

	it("notifies the machine's owner, with a path to the agent and no request content", () => {
		observeMachineEvent(me, "dev1", envelope(asked("p1"), "child", "root"), deps);
		expect(notify).toHaveBeenCalledOnce();
		const [user, event, msg] = firstCall();
		expect(user).toBe(me);
		expect(event).toBe("permission");
		expect(msg.path).toBe("/code?device=dev1&agent=root");
		expect(JSON.stringify(msg)).not.toMatch(/command|rm -rf|secret/);
	});

	it("tells a question the same way, and each ask once however often it is repeated", () => {
		const question = {
			kind: "question.asked",
			request: { id: "q1", questions: [{ question: "private?" }] },
		} as unknown as NormalizedEvent;
		observeMachineEvent(me, "dev1", envelope(question), deps);
		observeMachineEvent(me, "dev1", envelope(question), deps);
		observeMachineEvent(me, "dev1", envelope(asked("p1")), deps);
		observeMachineEvent(me, "dev1", envelope(asked("p1")), deps);
		expect(notify).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(notify.mock.calls)).not.toContain("private?");
	});
});

describe("a long agent turn", () => {
	it("notifies when a root session goes idle after a long turn", () => {
		observeMachineEvent(me, "dev1", envelope(status("busy")), deps);
		clock += LONG_TURN_MS + 1;
		observeMachineEvent(me, "dev1", envelope(status("idle")), deps);
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[1]).toBe("agentTurn");
		expect(firstCall()[2].title).toBe("An agent finished");
	});

	it("says it failed when an error came first, and counts a retry as the same turn", () => {
		observeMachineEvent(me, "dev1", envelope(status("busy")), deps);
		clock += 30_000;
		observeMachineEvent(me, "dev1", envelope(status("retry")), deps);
		clock += LONG_TURN_MS;
		observeMachineEvent(me, "dev1", envelope({ kind: "error", message: "x" }), deps);
		observeMachineEvent(me, "dev1", envelope(status("idle")), deps);
		expect(firstCall()[2].title).toBe("An agent stopped with an error");
	});

	it("is silent for a short turn, a subagent, or an idle with no turn seen", () => {
		observeMachineEvent(me, "dev1", envelope(status("busy")), deps);
		clock += LONG_TURN_MS - 1;
		observeMachineEvent(me, "dev1", envelope(status("idle")), deps);

		observeMachineEvent(me, "dev1", envelope(status("busy"), "child", "root"), deps);
		clock += LONG_TURN_MS * 2;
		observeMachineEvent(me, "dev1", envelope(status("idle"), "child", "root"), deps);

		observeMachineEvent(me, "dev1", envelope(status("idle"), "never-busy"), deps);
		expect(notify).not.toHaveBeenCalled();
	});

	it("keeps sessions on different machines apart", () => {
		observeMachineEvent(me, "dev1", envelope(status("busy")), deps);
		clock += LONG_TURN_MS + 1;
		observeMachineEvent(me, "dev2", envelope(status("idle")), deps);
		expect(notify).not.toHaveBeenCalled();
	});

	it("ignores token deltas cheaply", () => {
		const delta = {
			kind: "delta",
			messageId: "m",
			partId: "p",
			role: "assistant",
			field: "text",
			delta: "x",
		} as NormalizedEvent;
		observeMachineEvent(me, "dev1", envelope(delta), deps);
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("a background task failing", () => {
	const part = (state: string): NormalizedEvent =>
		({
			kind: "part",
			part: {
				type: "text",
				synthetic: true,
				text: `<task id="t1" state="${state}"><summary>x</summary><task_error>stack trace</task_error></task>`,
			},
		}) as unknown as NormalizedEvent;

	it("notifies once for an errored task, without its text", () => {
		observeMachineEvent(me, "dev1", envelope(part("error")), deps);
		observeMachineEvent(me, "dev1", envelope(part("error")), deps);
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[1]).toBe("backgroundTask");
		expect(JSON.stringify(notify.mock.calls)).not.toContain("stack trace");
	});

	it("is silent for a completed or running task, and for prose that quotes the tags", () => {
		observeMachineEvent(me, "dev1", envelope(part("completed")), deps);
		observeMachineEvent(me, "dev1", envelope(part("running")), deps);
		const prose = {
			kind: "part",
			part: { type: "text", text: '<task id="t9" state="error"></task>' },
		} as unknown as NormalizedEvent;
		observeMachineEvent(me, "dev1", envelope(prose), deps);
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("a scheduled run", () => {
	const sent = (userId = me) => ({
		status: "sent" as const,
		kind: "agent" as const,
		userId,
		scheduleName: "Nightly report",
		scheduleId: new ObjectId(),
		result: { type: "agent-session", ids: { deviceId: "dev1", workspaceId: "w", sessionId: "s1" } },
	});

	it("tells the end of the run's turn, short or long, to the schedule's owner", () => {
		afterScheduleRun(sent(), deps);
		expect(notify).not.toHaveBeenCalled(); // dispatching is not finishing
		observeMachineEvent(me, "dev1", envelope(status("busy")), deps);
		clock += 5_000; // a short turn still counts
		observeMachineEvent(me, "dev1", envelope(status("idle")), deps);
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[1]).toBe("scheduleRun");
		expect(firstCall()[2].title).toBe("Scheduled run finished");
		// One notification for one thing: not also an agentTurn, and not again.
		observeMachineEvent(me, "dev1", envelope(status("busy")), deps);
		clock += LONG_TURN_MS + 1;
		observeMachineEvent(me, "dev1", envelope(status("idle")), deps);
		expect(notify.mock.calls.map((c) => c[1])).toEqual(["scheduleRun", "agentTurn"]);
	});

	it("is not finished while its background subagents are still working", () => {
		afterScheduleRun(sent(), deps);
		observeMachineEvent(me, "dev1", envelope(status("busy"), "s1", "s1"), deps);
		observeMachineEvent(me, "dev1", envelope(status("busy"), "kid", "s1"), deps);
		// the parent's own turn ends first: the child is still going
		observeMachineEvent(me, "dev1", envelope(status("idle"), "s1", "s1"), deps);
		expect(notify).not.toHaveBeenCalled();
		// the child reports, which starts a new turn of the parent; its end finishes the run
		observeMachineEvent(me, "dev1", envelope(status("idle"), "kid", "s1"), deps);
		expect(notify).not.toHaveBeenCalled();
		observeMachineEvent(me, "dev1", envelope(status("busy"), "s1", "s1"), deps);
		observeMachineEvent(me, "dev1", envelope(status("idle"), "s1", "s1"), deps);
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[2].title).toBe("Scheduled run finished");
	});

	it("stops waiting for a child that went silent", () => {
		afterScheduleRun(sent(), deps);
		observeMachineEvent(me, "dev1", envelope(status("busy"), "s1", "s1"), deps);
		observeMachineEvent(me, "dev1", envelope(status("busy"), "kid", "s1"), deps);
		clock += 7 * 3600_000; // its idle was never seen
		observeMachineEvent(me, "dev1", envelope(status("idle"), "s1", "s1"), deps);
		expect(notify).toHaveBeenCalledOnce();
	});

	it("tells a run cut short by a restart as failed, sub-agents ended first", async () => {
		const sessionEnded = vi.fn(async () => true);
		const error = {
			kind: "error",
			code: "process_restarted",
			message: "The agent process restarted before this turn ended.",
		} as NormalizedEvent;
		const run = (sessionId: string, event: NormalizedEvent) =>
			observeMachineEvent(me, "dev1", envelope(event, sessionId, "s1"), {
				...deps,
				sessionEnded,
			});
		const restart = () => {
			run("s1", status("busy"));
			run("kid", status("busy"));
			for (const id of ["kid", "s1"]) {
				run(id, error);
				run(id, status("idle"));
			}
		};

		afterScheduleRun(sent(), deps);
		restart();
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[2].title).toBe("Scheduled run failed");

		// Not a scheduled run: the chat that started it is told it failed.
		restart();
		await vi.waitFor(() => expect(sessionEnded).toHaveBeenCalledWith(me, "dev1", "s1", "failed"));
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("tells a failed turn as a failed run", () => {
		afterScheduleRun(sent(), deps);
		observeMachineEvent(me, "dev1", envelope(status("busy")), deps);
		observeMachineEvent(me, "dev1", envelope({ kind: "error", message: "boom" }), deps);
		observeMachineEvent(me, "dev1", envelope(status("idle")), deps);
		expect(firstCall()[2].title).toBe("Scheduled run failed");
	});

	it("tells a run that could not be dispatched at once, and skips the quiet statuses", () => {
		const base = { ...sent(), result: undefined };
		afterScheduleRun({ ...base, status: "failed" }, deps);
		afterScheduleRun({ ...base, status: "missed-offline" }, deps);
		afterScheduleRun({ ...base, status: "skipped-still-running" }, deps);
		afterScheduleRun({ ...base, status: "missed-downtime" }, deps);
		expect(notify).toHaveBeenCalledTimes(2);
		expect(notify.mock.calls.every((c) => c[1] === "scheduleRun")).toBe(true);
		expect(firstCall()[2].path).toBe("/tools/schedules?kind=agent");
	});

	it("tells a run skipped for want of background access, pointing at the schedules list", () => {
		// Only chat schedules are skipped this way.
		const chat = { ...sent(), kind: "chat" as const, result: undefined };
		afterScheduleRun({ ...chat, status: "skipped-no-access" }, deps);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(firstCall()[2].title).toBe("Scheduled run skipped");
		expect(firstCall()[2].path).toBe("/tools/schedules?kind=chat");
	});

	it("points a failed chat run with no conversation at the chat schedules", () => {
		const chat = { ...sent(), kind: "chat" as const, result: undefined };
		afterScheduleRun({ ...chat, status: "failed" }, deps);
		expect(firstCall()[2].path).toBe("/tools/schedules?kind=chat");
	});

	it("sends a failed chat run to its conversation, not to the machines' list, and says nothing for a sent one", () => {
		const chat = {
			...sent(),
			kind: "chat" as const,
			result: { type: "chat", ids: { conversationId: "c0ffee" }, label: "Weekly" },
		};
		afterScheduleRun({ ...chat, status: "failed" }, deps);
		expect(firstCall()[2].path).toBe("/conversation/c0ffee");
		notify.mockClear();
		afterScheduleRun({ ...chat, status: "sent" }, deps);
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("a chat turn", () => {
	const ended = (over: Partial<Parameters<typeof chatTurnFinished>[0]> = {}) =>
		chatTurnFinished(
			{
				userId: me,
				conversationId: new ObjectId(),
				startedAt: clock,
				status: "completed",
				...over,
			},
			deps
		);

	it("notifies for a long completed turn only", () => {
		clock += LONG_TURN_MS + 1;
		ended({ startedAt: clock - LONG_TURN_MS - 1 });
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[1]).toBe("chatTurn");
		expect(firstCall()[2].path).toMatch(/^\/conversation\/[0-9a-f]{24}$/);

		notify.mockReset();
		ended({ startedAt: clock - 1000 });
		ended({ startedAt: clock - LONG_TURN_MS - 1, status: "error" });
		ended({ startedAt: clock - LONG_TURN_MS - 1, status: "interrupted" });
		ended({ startedAt: clock - LONG_TURN_MS - 1, userId: undefined });
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("the reviewer interposes on permission asks (ADR 0107)", () => {
	const asked = (id: string) =>
		({ kind: "permission.asked", request: { id } }) as unknown as NormalizedEvent;
	const flush = () => new Promise((r) => setTimeout(r, 0));

	it("holds the push until the reviewer decides, then sends it with the reason", async () => {
		let push: (note?: string) => void = () => undefined;
		const review = vi.fn(
			async (_u: ObjectId, _d: string, _e: Envelope, p: (note?: string) => void) => {
				push = p;
			}
		);
		observeMachineEvent(me, "dev1", envelope(asked("p1")), { ...deps, review });
		await flush();
		expect(review).toHaveBeenCalledOnce();
		expect(notify).not.toHaveBeenCalled();
		push("The reviewer wasn't sure enough (51%; it allows at 90%)");
		push("again");
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[2].body).toContain("wasn't sure enough (51%");
		expect(firstCall()[2].tag).toBe("ask-p1");
	});

	it("sends no push when the reviewer answered the ask itself", async () => {
		const review = vi.fn(async () => undefined);
		observeMachineEvent(me, "dev1", envelope(asked("p1")), { ...deps, review });
		await flush();
		expect(notify).not.toHaveBeenCalled();
	});

	it("a repeated ask is reviewed once", async () => {
		const review = vi.fn(async () => undefined);
		observeMachineEvent(me, "dev1", envelope(asked("p1")), { ...deps, review });
		observeMachineEvent(me, "dev1", envelope(asked("p1")), { ...deps, review });
		expect(review).toHaveBeenCalledOnce();
	});

	it("a reviewer that crashes still lets the push out", async () => {
		const review = vi.fn(async () => {
			throw new Error("boom");
		});
		observeMachineEvent(me, "dev1", envelope(asked("p1")), { ...deps, review });
		await flush();
		expect(notify).toHaveBeenCalledOnce();
	});

	it("a question is never held", () => {
		const review = vi.fn(async () => undefined);
		const question = {
			kind: "question.asked",
			request: { id: "q1", questions: [] },
		} as unknown as NormalizedEvent;
		observeMachineEvent(me, "dev1", envelope(question), { ...deps, review });
		expect(review).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledOnce();
	});
});

describe("a root session ending (ADR 0106 amendment: the chat that started it picks up)", () => {
	const asked = (id = "p1"): NormalizedEvent =>
		({ kind: "permission.asked", request: { id } }) as unknown as NormalizedEvent;
	const replied = (id = "p1"): NormalizedEvent =>
		({
			kind: "permission.replied",
			requestId: id,
			decision: "once",
			by: "user",
		}) as NormalizedEvent;
	const sessionEnded = vi.fn(async (..._args: unknown[]) => true);
	const wakeDeps = { ...deps, sessionEnded };
	const flush = () => new Promise((r) => setTimeout(r, 0));

	beforeEach(() => sessionEnded.mockClear().mockResolvedValue(true));

	it("tells the wake a finished root session, however short the turn, and leaves the push to it", async () => {
		observeMachineEvent(me, "dev1", envelope(status("busy")), wakeDeps);
		clock += LONG_TURN_MS + 1;
		observeMachineEvent(me, "dev1", envelope(status("idle")), wakeDeps);
		await flush();
		expect(sessionEnded).toHaveBeenCalledWith(me, "dev1", "s1", "ended");
		expect(notify).not.toHaveBeenCalled();
	});

	it("says failed when an error came in the turn", async () => {
		observeMachineEvent(me, "dev1", envelope(status("busy")), wakeDeps);
		observeMachineEvent(me, "dev1", envelope({ kind: "error", message: "x" }), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(status("idle")), wakeDeps);
		await flush();
		expect(sessionEnded).toHaveBeenCalledWith(me, "dev1", "s1", "failed");
	});

	it("keeps the ordinary long-turn push when no chat remembered the session", async () => {
		sessionEnded.mockResolvedValue(false);
		observeMachineEvent(me, "dev1", envelope(status("busy")), wakeDeps);
		clock += LONG_TURN_MS + 1;
		observeMachineEvent(me, "dev1", envelope(status("idle")), wakeDeps);
		await flush();
		expect(notify).toHaveBeenCalledOnce();
		expect(firstCall()[2].title).toBe("An agent finished");
	});

	it("is not an end while an approval is open: only the end after the answer wakes the chat", async () => {
		observeMachineEvent(me, "dev1", envelope(status("busy")), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(asked("p1")), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(status("idle")), wakeDeps);
		await flush();
		expect(sessionEnded).not.toHaveBeenCalled();

		observeMachineEvent(me, "dev1", envelope(replied("p1")), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(status("busy")), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(status("idle")), wakeDeps);
		await flush();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("is not an end for a subagent, nor while a subagent is still at work", async () => {
		observeMachineEvent(me, "dev1", envelope(status("busy"), "child", "root"), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(status("busy"), "root", "root"), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(status("idle"), "root", "root"), wakeDeps);
		await flush();
		expect(sessionEnded).not.toHaveBeenCalled();
		observeMachineEvent(me, "dev1", envelope(status("idle"), "child", "root"), wakeDeps);
		await flush();
		expect(sessionEnded).not.toHaveBeenCalled();
		// The report starts another turn of the root; its end is the one.
		observeMachineEvent(me, "dev1", envelope(status("busy"), "root", "root"), wakeDeps);
		observeMachineEvent(me, "dev1", envelope(status("idle"), "root", "root"), wakeDeps);
		await flush();
		expect(sessionEnded).toHaveBeenCalledOnce();
		expect(sessionEnded).toHaveBeenCalledWith(me, "dev1", "root", "ended");
	});
});

describe("background commands count as work", () => {
	const commands = (running: number, persistent = 0) =>
		({ kind: "background", running, persistent }) as NormalizedEvent;
	const sessionEnded = vi.fn(async (..._args: unknown[]) => false);
	const wakeDeps = { ...deps, sessionEnded };
	const see = (event: NormalizedEvent, sessionId = "s1", root = "s1") =>
		observeMachineEvent(me, "dev1", envelope(event, sessionId, root), wakeDeps);
	const wait = (ms = watchTiming.releaseMs) => vi.advanceTimersByTimeAsync(ms);

	beforeEach(() => {
		vi.useFakeTimers();
		sessionEnded.mockClear().mockResolvedValue(false);
		connected();
	});
	afterEach(() => {
		closeAgentFeed("dev1");
		vi.useRealTimers();
	});

	it("holds a turn that ends with a command running: nothing is told", async () => {
		see(status("busy"));
		see(commands(1));
		clock += LONG_TURN_MS + 1;
		see(status("idle"));
		await wait(60_000);
		expect(notify).not.toHaveBeenCalled();
		expect(sessionEnded).not.toHaveBeenCalled();
	});

	it("lets the turn that reports the command count, from the job's start", async () => {
		see(status("busy"));
		see(commands(1));
		clock += LONG_TURN_MS + 1;
		see(status("idle"));
		see(commands(0));
		see(status("busy"));
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		see(status("idle"));
		await wait(0);
		expect(sessionEnded).toHaveBeenCalledOnce();
		// The second turn was short: the push is for the whole job.
		expect(notify.mock.calls.map((c) => c[1])).toEqual(["agentTurn"]);
	});

	it("sends the held end when the work goes and no turn starts", async () => {
		see(status("busy"));
		see({ kind: "error", message: "x" });
		see(commands(1));
		see(status("idle"));
		see(commands(0));
		await wait(watchTiming.releaseMs - 1);
		expect(sessionEnded).not.toHaveBeenCalled();
		// Work again: the wait is off.
		see(commands(1));
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		see(commands(0));
		await wait();
		expect(sessionEnded).toHaveBeenCalledWith(me, "dev1", "s1", "failed");
	});

	it("counts a subagent's command, and holds the generic push for subagents too", async () => {
		see(status("busy"));
		see(commands(1), "kid");
		clock += LONG_TURN_MS + 1;
		see(status("idle"));
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		see(commands(0), "kid");
		await wait();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("does not hold for commands left running on purpose", async () => {
		see(status("busy"));
		see(commands(0, 2));
		see(status("idle"));
		await wait(0);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("keeps a scheduled run open while a command runs", async () => {
		afterScheduleRun(
			{
				status: "sent",
				kind: "agent",
				userId: me,
				scheduleName: "Nightly",
				scheduleId: new ObjectId(),
				result: { type: "agent-session", ids: { deviceId: "dev1", sessionId: "s1" } },
			},
			wakeDeps
		);
		see(status("busy"));
		see(commands(1));
		see(status("idle"));
		await wait(60_000);
		expect(notify).not.toHaveBeenCalled();
		see(commands(0));
		await wait();
		expect(firstCall()[2].title).toBe("Scheduled run finished");
	});

	it("never calls a command's result a failed background task", () => {
		see({
			kind: "part",
			part: {
				type: "text",
				synthetic: true,
				text: '<background-result kind="shell" id="sh_1" state="completed" command="make">\n<task id="x" state="error"></task>\n\nExit code: 1\n</background-result>',
			},
		} as unknown as NormalizedEvent);
		expect(notify).not.toHaveBeenCalled();
	});
});

describe("a command that goes just before its turn ends", () => {
	const commands = (running: number) =>
		({ kind: "background", running, persistent: 0 }) as NormalizedEvent;
	const sessionEnded = vi.fn(async (..._args: unknown[]) => true);
	const see = (event: NormalizedEvent) =>
		observeMachineEvent(me, "dev1", envelope(event), { ...deps, sessionEnded });
	const wait = (ms = watchTiming.releaseMs) => vi.advanceTimersByTimeAsync(ms);

	beforeEach(() => {
		vi.useFakeTimers();
		sessionEnded.mockClear();
		connected();
	});
	afterEach(() => {
		closeAgentFeed("dev1");
		vi.useRealTimers();
	});

	it("gives one end when its report starts a second turn", async () => {
		see(status("busy"));
		see(commands(1));
		see(commands(0));
		see(status("idle"));
		see(status("busy"));
		see(status("idle"));
		await wait(60_000);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("tells the end after the wait when no turn follows, however long the turn ran on", async () => {
		see(status("busy"));
		see(commands(1));
		see(commands(0));
		clock += 10 * 60_000;
		see(status("idle"));
		await wait(watchTiming.releaseMs - 1);
		expect(sessionEnded).not.toHaveBeenCalled();
		await wait(1);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it.each([
		["just", 0],
		["well", 60_000],
	])("does not delay the end of a turn started %s after it", async (_name, later) => {
		see(commands(1));
		see(commands(0));
		clock += later;
		see(status("busy"));
		see(status("idle"));
		await wait(0);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});
});

describe("what is at work is set right from the computer's session list", () => {
	const commands = (running: number) =>
		({ kind: "background", running, persistent: 0 }) as NormalizedEvent;
	const sessionEnded = vi.fn(async (..._args: unknown[]) => true);
	const wakeDeps = { ...deps, sessionEnded };
	const see = (event: NormalizedEvent, sessionId = "s1", root = "s1") => {
		observeMachineEvent(me, "dev1", envelope(event, sessionId, root), wakeDeps);
		agentFeedEvent("dev1", envelope(event, sessionId, root));
	};
	const wait = (ms = watchTiming.releaseMs) => vi.advanceTimersByTimeAsync(ms);
	const refresh = () => wait(REFRESH_MS * 1.3);
	const row = (over: object = {}) => ({ id: "s1", rootId: "s1", status: "idle", ...over });
	let answer: () => Promise<unknown>;
	const connect = async () => {
		openAgentFeed("dev1", me, {
			sessionList: () => answer(),
			permissionsPending: async () => ({ permissions: [], questions: [] }),
		} as never);
		await wait(0);
	};
	const lists = (sessions: object[], more: object = {}) => {
		answer = async () => ({ sessions, ...more });
	};
	const holdOnCommand = () => {
		see(status("busy"));
		see(commands(1));
		see(status("idle"));
	};

	beforeEach(async () => {
		vi.useFakeTimers();
		sessionEnded.mockClear();
		lists([]);
		await connect();
	});
	afterEach(() => {
		closeAgentFeed("dev1");
		vi.useRealTimers();
	});

	it("tells the held end once when the command's end was missed while the link was down", async () => {
		holdOnCommand();
		closeAgentFeed("dev1");
		lists([row()]);
		await connect();
		await wait();
		expect(sessionEnded).toHaveBeenCalledOnce();
		await refresh();
		expect(sessionEnded).toHaveBeenCalledOnce();
		// And later turns are told at once.
		see(status("busy"));
		see(status("idle"));
		await wait(0);
		expect(sessionEnded).toHaveBeenCalledTimes(2);
	});

	it("finds a missed end of a command or a subagent on the periodic refresh", async () => {
		lists([row({ background: { running: 1, persistent: 0 } })]);
		see(status("busy"), "kid", "s1");
		holdOnCommand();
		lists([row()]);
		await refresh();
		await wait();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("holds a turn for work it learned of only from the list", async () => {
		closeAgentFeed("dev1");
		lists([row({ status: "busy" }), row({ id: "kid", status: "busy" })]);
		await connect();
		see(status("busy"));
		see(status("idle"));
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
	});

	it("tells no end while the list says the session is busy", async () => {
		holdOnCommand();
		lists([row({ status: "busy" })]);
		await refresh();
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		see(status("idle"));
		await wait();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("drops a session a whole list lacks, without an end, even once the feed forgot it", async () => {
		holdOnCommand();
		agentFeedForget("dev1", "s1");
		await refresh();
		observeMachineEvent(me, "dev1", envelope(commands(0)), wakeDeps);
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it.each([
		["cut short", () => lists([], { complete: false })],
		[
			"failed",
			() => {
				answer = async () => {
					throw new Error("no");
				};
			},
		],
		["only what the engine has seen", () => lists([], { fromMemory: true })],
	])("changes nothing for a list that is %s", async (_name, set) => {
		holdOnCommand();
		set();
		await refresh();
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		// The held end is still there for the command's own end.
		see(commands(0));
		await wait();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("does not undo what was heard after the list was asked", async () => {
		closeAgentFeed("dev1");
		let reply: (v: unknown) => void = () => undefined;
		answer = () => new Promise((resolve) => (reply = resolve));
		await connect();
		holdOnCommand();
		reply({ sessions: [row()] });
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
	});

	const unanswered = () => {
		answer = async () => {
			throw new Error("no");
		};
	};

	it("releases a held end when its work gets too old, with no further event", async () => {
		unanswered();
		holdOnCommand();
		clock += 7 * 3600_000;
		await wait(7 * 3600_000);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("releases a held end whose work another turn's end finds too old", async () => {
		unanswered();
		holdOnCommand();
		clock += 7 * 3600_000;
		see(status("busy"), "s2", "s2");
		see(status("idle"), "s2", "s2");
		await wait();
		expect(sessionEnded).toHaveBeenCalledWith(me, "dev1", "s1", "ended");
	});

	it("tells nothing while the computer is offline, and one end once it is back", async () => {
		holdOnCommand();
		closeAgentFeed("dev1");
		clock += 7 * 3600_000;
		await wait(7 * 3600_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		lists([row({ background: { running: 1, persistent: 0 } })]);
		await connect();
		see(commands(0));
		see(status("busy"));
		see(status("idle"));
		await wait(60_000);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("releases, once back, an end whose wait ran out while offline", async () => {
		holdOnCommand();
		see(commands(0));
		closeAgentFeed("dev1");
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		lists([row()]);
		await connect();
		await wait();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it.each([
		["while its command runs", []],
		["just after its command ended", [commands(0)]],
	])("tells nothing for a held session deleted %s", async (_name, before) => {
		holdOnCommand();
		for (const event of before) see(event);
		agentFeedForget("dev1", "s1");
		see(commands(0));
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("forgets a deleted session's turn and scheduled run", async () => {
		afterScheduleRun(
			{
				status: "sent",
				kind: "agent",
				userId: me,
				scheduleName: "Nightly",
				scheduleId: new ObjectId(),
				result: { type: "agent-session", ids: { deviceId: "dev1", sessionId: "s1" } },
			},
			wakeDeps
		);
		see(status("busy"));
		agentFeedForget("dev1", "s1");
		see(status("idle"));
		await wait(0);
		expect(notify).not.toHaveBeenCalled();
		expect(sessionEnded).not.toHaveBeenCalled();
		// An id given out again is not the run's.
		see(status("busy"));
		see(status("idle"));
		await wait(0);
		expect(notify).not.toHaveBeenCalled();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it.each([
		["command", commands(1)],
		["turn", status("busy")],
	])("releases a root's end when the subagent whose %s it waits for is deleted", async (_n, at) => {
		see(status("busy"));
		see(at, "kid", "s1");
		see(status("idle"));
		agentFeedForget("dev1", "kid");
		await wait();
		expect(sessionEnded).toHaveBeenCalledWith(me, "dev1", "s1", "ended");
	});

	it("does not take a deleted subagent's command back from a list asked before", async () => {
		closeAgentFeed("dev1");
		let reply: (v: unknown) => void = () => undefined;
		answer = () => new Promise((resolve) => (reply = resolve));
		see(status("busy"));
		see(commands(1), "kid", "s1");
		see(status("idle"));
		await connect();
		agentFeedForget("dev1", "kid");
		reply({
			sessions: [row(), row({ id: "kid", background: { running: 1, persistent: 0 } })],
		});
		await wait();
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it.each([
		["its command's end and its busy", []],
		["only its busy", [commands(0)]],
	])("tells the end at once after a list that says busy, having missed %s", async (_n, heard) => {
		holdOnCommand();
		for (const event of heard) see(event);
		lists([row({ status: "busy" })]);
		closeAgentFeed("dev1");
		await connect();
		see(status("idle"));
		await wait(0);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("tells one end when a command's end was missed during a turn that goes on", async () => {
		see(status("busy"));
		see(commands(1));
		closeAgentFeed("dev1");
		lists([row({ status: "busy" })]);
		await connect();
		see(status("idle"));
		await wait(1000);
		see(status("busy"));
		see(status("idle"));
		await wait(60_000);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});

	it("releases a held end after a disconnect although no list is ever whole", async () => {
		holdOnCommand();
		see(commands(0));
		closeAgentFeed("dev1");
		await wait(3600_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		lists([row()], { complete: false });
		await connect();
		await wait(60_000);
		expect(sessionEnded).not.toHaveBeenCalled();
		await wait(2 * watchTiming.settleMs);
		expect(sessionEnded).toHaveBeenCalledOnce();
	});
});
