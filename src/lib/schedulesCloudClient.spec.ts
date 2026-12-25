/**
 * What the schedule, background access and cloud environment screens send to `/api/v3`, and what
 * they make of its answers and refusals.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createEnvironment,
	deleteEnvironment,
	loadCloud,
	renameEnvironment,
	startEnvironment,
	stopEnvironment,
} from "#lib/cloudApi.ts";
import {
	createSchedule,
	deleteSchedule,
	listScheduleRuns,
	listSchedules,
	previewRecurrence,
	runScheduleNow,
	updateSchedule,
} from "#lib/codeApi.ts";
import { getScheduleGrant, stopScheduleGrant } from "#lib/scheduleGrantApi.ts";
import { codeReauth, resetCodeReauth } from "#lib/stores/codeReauth.svelte.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	resetCodeReauth();
});

interface Sent {
	method: string;
	url: string;
	body?: unknown;
}

function api(respond: (call: Sent) => Response = () => Response.json({})) {
	const sent: Sent[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const call = {
				method: init?.method ?? "GET",
				url: String(input),
				...(init?.body ? { body: JSON.parse(String(init.body)) as unknown } : {}),
			};
			sent.push(call);
			return respond(call);
		})
	);
	return sent;
}

const refusal =
	(status: number, code: string, detail: string, more: object = {}) =>
	() =>
		Response.json({ status, code, detail, ...more }, { status });

const AT = "2026-12-01T09:00:00.000Z";
const agentItem = {
	id: "s1",
	name: "n",
	target: {
		kind: "agent",
		agent: {
			computerId: "d",
			workspaceId: "w",
			sessionMode: "existing",
			agentId: "a",
			permissionMode: "ask",
			names: { computer: "Box", workspace: "repo", agent: "chat" },
		},
	},
	targetLabel: "Box",
	prompt: "p",
	recurrence: { type: "daily", daily: { at: "09:00" } },
	timezone: "UTC",
	enabled: true,
	nextRunAt: null,
	lastRunAt: AT,
	firedCount: 1,
	createdBy: {
		kind: "agent",
		agent: { computerId: "d", workspaceId: "w", agentId: "a", title: "t" },
	},
	createdAt: AT,
	updatedAt: AT,
};
const run = {
	id: "r1",
	scheduleId: "s1",
	scheduledFor: AT,
	firedAt: AT,
	status: "sent",
	trigger: "manual",
	result: { kind: "agent", agent: { computerId: "d", workspaceId: "w", agentId: "a" } },
};
const stored = {
	deviceId: "d",
	workspaceId: "w",
	sessionMode: "existing",
	sessionId: "a",
	permissionMode: "ask",
	labels: { workspace: "repo", session: "chat" },
};

describe("schedules", () => {
	it("gives the components dates, nulls and the stored names", async () => {
		const sent = api(() => Response.json({ items: [agentItem], maxSchedules: 7 }));
		const { schedules, limit } = await listSchedules();
		expect(sent).toEqual([{ method: "GET", url: "/api/v3/schedules" }]);
		expect(limit).toBe(7);
		const [s] = schedules;
		expect(s.kind).toBe("agent");
		expect(s.nextRunAt).toBeNull();
		expect(s.lastRunAt).toEqual(new Date(AT));
		expect(s.createdAt).toEqual(new Date(AT));
		expect("disabledReason" in s).toBe(false);
		expect(s.recurrence).toEqual({ type: "daily", at: "09:00" });
		expect(s.target).toEqual({
			...stored,
			labels: { machine: "Box", workspace: "repo", session: "chat" },
		});
		expect(s.createdBy).toEqual({
			kind: "agent",
			deviceId: "d",
			workspaceId: "w",
			sessionId: "a",
			title: "t",
		});
	});

	it("gives a planned check's time as a date", async () => {
		api(() =>
			Response.json({ items: [{ ...agentItem, again: { at: AT, note: "n" } }], maxSchedules: 7 })
		);
		const { schedules } = await listSchedules();
		expect(schedules[0].again).toEqual({ at: new Date(AT), note: "n" });
	});

	it("sends the contract's shapes", async () => {
		const sent = api(() => Response.json(agentItem));
		const input = {
			name: "n",
			prompt: "p",
			recurrence: { type: "weekly", day: 1, at: "09:00" },
			timezone: "UTC",
			target: stored,
		} as const;
		await createSchedule(input);
		await updateSchedule("s1", { enabled: false });
		await updateSchedule("s1", { kind: "chat", target: { mode: "new", permissionMode: "ask" } });
		expect(sent[0]).toMatchObject({
			method: "POST",
			url: "/api/v3/schedules",
			body: {
				recurrence: { type: "weekly", weekly: { day: 1, at: "09:00" } },
				target: {
					kind: "agent",
					agent: {
						computerId: "d",
						agentId: "a",
						names: { workspace: "repo", agent: "chat" },
					},
				},
			},
		});
		expect(sent[1]).toEqual({
			method: "PATCH",
			url: "/api/v3/schedules",
			body: { scheduleId: "s1", enabled: false },
		});
		expect(sent[2].body).toEqual({
			scheduleId: "s1",
			target: { kind: "chat", chat: { mode: "new", permissionMode: "ask" } },
		});
	});

	it("runs, deletes and reads a history", async () => {
		const sent = api(({ url, method }) =>
			method === "DELETE"
				? new Response(null, { status: 204 })
				: url.includes("/runs")
					? Response.json({ items: [run], nextCursor: null })
					: url.endsWith("/run")
						? Response.json(run)
						: Response.json(agentItem)
		);
		const { run: ran } = await runScheduleNow("s1");
		expect(ran.result).toEqual({
			type: "agent-session",
			ids: { deviceId: "d", workspaceId: "w", sessionId: "a" },
		});
		expect(await deleteSchedule("s1")).toEqual({ deleted: true });
		const history = await listScheduleRuns("s1");
		expect(history.runs[0].firedAt).toEqual(new Date(AT));
		expect(history.schedule.id).toBe("s1");
		expect(sent.map((c) => `${c.method} ${c.url}`)).toEqual([
			"POST /api/v3/schedules/run",
			"DELETE /api/v3/schedules?scheduleId=s1",
			"GET /api/v3/schedules/detail?scheduleId=s1",
			"GET /api/v3/schedules/runs?scheduleId=s1&limit=50",
		]);
	});

	it("shows the server's sentence, and hides the panel for an old sign-in", async () => {
		api(refusal(400, "invalid_request", "Give the schedule a name."));
		await expect(updateSchedule("s1", { name: "" })).rejects.toThrow("Give the schedule a name.");
		expect(codeReauth.required).toBe(false);
		api(refusal(401, "reauth_required", "too old"));
		await expect(listSchedules()).rejects.toThrow(
			"Your sign-in is older than 7 days. Sign in again."
		);
		expect(codeReauth.required).toBe(true);
	});

	it("previews, and words a refused timetable", async () => {
		const preview = () => previewRecurrence({ type: "hours", every: NaN }, "UTC");
		api(() => Response.json({ description: "d", next: [AT] }));
		expect(await preview()).toEqual({ ok: true, description: "d", next: [new Date(AT)] });
		api(refusal(400, "invalid_request", "The time must be HH:MM."));
		expect(await preview()).toEqual({ ok: false, error: "The time must be HH:MM." });
		api(
			refusal(400, "invalid_request", "The request does not match the contract.", {
				fields: ["body.recurrence.hours.every"],
			})
		);
		expect(await preview()).toEqual({ ok: false, error: "Choose how often this runs." });
		await expect(updateSchedule("s1", { enabled: true })).rejects.toThrow(
			"Choose how often this runs."
		);
		api(refusal(404, "not_found", "Scheduled actions are switched off here."));
		await expect(preview()).rejects.toThrow("Scheduled actions are switched off here.");
	});

	it("reads and stops background access, with the page's own failure sentences", async () => {
		const sent = api(() => Response.json({ disabled: 2 }));
		await stopScheduleGrant();
		await getScheduleGrant();
		expect(sent.map((c) => `${c.method} ${c.url}`)).toEqual([
			"DELETE /api/v3/schedules/access",
			"GET /api/v3/schedules/access",
		]);
		api(refusal(401, "unauthenticated", "x"));
		await expect(getScheduleGrant()).rejects.toThrow("Could not read the background access.");
		await expect(stopScheduleGrant()).rejects.toThrow("Could not stop the background access.");
	});
});

describe("cloud environments", () => {
	const item = { id: "e1", computerId: "d1", state: "ready" };

	it("calls the contract, and gives the panel its own names", async () => {
		const sent = api(({ method }) =>
			method === "DELETE"
				? new Response(null, { status: 204 })
				: method === "GET"
					? Response.json({ enabled: true, environments: [item] })
					: Response.json(item)
		);
		expect((await loadCloud()).environments).toEqual([
			{ id: "e1", state: "ready", deviceId: "d1", machine: null },
		]);
		await createEnvironment();
		await renameEnvironment("e1", "Box");
		await startEnvironment("e1");
		await stopEnvironment("e1");
		await deleteEnvironment("e1");
		expect(sent).toEqual([
			{ method: "GET", url: "/api/v3/cloud-environments" },
			{ method: "POST", url: "/api/v3/cloud-environments", body: {} },
			{
				method: "PATCH",
				url: "/api/v3/cloud-environments",
				body: { environmentId: "e1", name: "Box" },
			},
			{ method: "POST", url: "/api/v3/cloud-environments/start", body: { environmentId: "e1" } },
			{ method: "POST", url: "/api/v3/cloud-environments/stop", body: { environmentId: "e1" } },
			{ method: "DELETE", url: "/api/v3/cloud-environments?environmentId=e1" },
		]);
	});

	it("tells the causes of one code apart, and hides the panel for an old sign-in", async () => {
		api(refusal(409, "conflict", "Sign in again first.", { details: { reason: "sign_in_again" } }));
		await expect(createEnvironment()).rejects.toMatchObject({
			code: "sign_in_again",
			status: 409,
			message: "Sign in again first.",
		});
		api(refusal(404, "not_found", "No."));
		await expect(loadCloud()).rejects.toMatchObject({ code: "not_found", status: 404 });
		api(() => new Response("<html>", { status: 502 }));
		await expect(loadCloud()).rejects.toThrow("The request failed with status 502.");
		expect(codeReauth.required).toBe(false);
		api(refusal(401, "reauth_required", "too old"));
		await expect(loadCloud()).rejects.toMatchObject({ status: 401 });
		expect(codeReauth.required).toBe(true);
	});
});
