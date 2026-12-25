/** Scheduled actions, from a page: `/api/v3/schedules`, in the shapes the components read. */

import type { ScheduleItem, ScheduleRunItem } from "#lib/api/v3/schedules.ts";
import type { Recurrence, ScheduleRunView, ScheduleView } from "#lib/types/Schedule.ts";
import { ApiV3Error, apiV3 } from "#lib/utils/apiV3.ts";
import { codeError } from "#lib/code/v3.ts";

export type { Recurrence, ScheduleRunView, ScheduleView };

/** What the editor sends; the server validates all of it again. */
export interface ScheduleInput {
	/** What runs it; absent means a coding agent. A change of `target` needs it too. */
	kind?: "agent" | "chat";
	name: string;
	prompt: string;
	recurrence: Recurrence;
	timezone: string;
	enabled?: boolean;
	/** Stop after this many runs; `null` clears the cap (absent leaves it as it is). */
	maxOccurrences?: number | null;
	target: Record<string, unknown>;
}

/** The sentence for a timetable the request's shape refuses, as the server's checks word it. */
const BAD_TIMETABLE = "Choose how often this runs.";

const badTimetable = (err: unknown): err is ApiV3Error =>
	err instanceof ApiV3Error && err.fields.some((field) => field.startsWith("body.recurrence"));

async function call<T = void>(path: string, options?: Parameters<typeof apiV3>[1]): Promise<T> {
	try {
		return await apiV3<T>(path, options);
	} catch (err) {
		if (badTimetable(err)) {
			throw codeError(
				new ApiV3Error(err.status, { code: err.code, detail: BAD_TIMETABLE }, BAD_TIMETABLE)
			);
		}
		throw codeError(err);
	}
}

const byId = (id: string) => `scheduleId=${encodeURIComponent(id)}`;

// ── To and from the contract's shapes ────────────────────────────────────

function sentRecurrence({ type, ...fields }: Recurrence) {
	return { type, [type]: fields };
}

function sentTarget(kind: "agent" | "chat", target: Record<string, unknown>) {
	if (kind === "chat") return { kind, chat: target };
	const { deviceId, sessionId, labels, ...rest } = target as {
		deviceId?: string;
		sessionId?: string;
		labels?: { workspace?: string; session?: string };
	};
	return {
		kind,
		agent: {
			...rest,
			computerId: deviceId,
			agentId: sessionId,
			...(labels ? { names: { workspace: labels.workspace, agent: labels.session } } : {}),
		},
	};
}

function sentChange({ kind, target, recurrence, ...rest }: Partial<ScheduleInput>) {
	return {
		...rest,
		...(target ? { target: sentTarget(kind ?? "agent", target) } : {}),
		...(recurrence ? { recurrence: sentRecurrence(recurrence) } : {}),
	};
}

function storedTarget({ kind, chat, agent }: ScheduleItem["target"]): Record<string, unknown> {
	if (kind === "chat") return { ...chat };
	if (!agent) return {};
	const { computerId, agentId, names, ...rest } = agent;
	return {
		...rest,
		deviceId: computerId,
		...(agentId !== undefined ? { sessionId: agentId } : {}),
		labels: {
			machine: names.computer,
			workspace: names.workspace,
			...(names.agent !== undefined ? { session: names.agent } : {}),
		},
	};
}

function creator(by: ScheduleItem["createdBy"]): ScheduleView["createdBy"] {
	if (by?.chat) return { kind: "chat", ...by.chat };
	if (!by?.agent) return undefined;
	const { computerId, agentId, ...rest } = by.agent;
	return { kind: "agent", ...rest, deviceId: computerId, sessionId: agentId };
}

function scheduleView(item: ScheduleItem): ScheduleView {
	const { target, recurrence, nextRunAt, lastRunAt, createdBy, createdAt, updatedAt, ...sent } =
		item;
	const { again, ...rest } = sent;
	const { type, [type as "daily"]: fields } = recurrence as Record<string, unknown> & {
		type: Recurrence["type"];
	};
	const by = creator(createdBy);
	return {
		...rest,
		kind: target.kind as ScheduleView["kind"],
		target: storedTarget(target),
		recurrence: { type, ...(fields as object) } as Recurrence,
		nextRunAt: nextRunAt === null ? null : new Date(nextRunAt),
		...(again ? { again: { ...again, at: new Date(again.at) } } : {}),
		...(lastRunAt ? { lastRunAt: new Date(lastRunAt) } : {}),
		lastStatus: rest.lastStatus as ScheduleView["lastStatus"],
		...(by ? { createdBy: by } : {}),
		createdAt: new Date(createdAt),
		updatedAt: new Date(updatedAt),
	};
}

function runResult(result: ScheduleRunItem["result"]): ScheduleRunView["result"] {
	const label = result?.label !== undefined ? { label: result.label } : {};
	if (result?.chat) return { type: "chat", ids: { ...result.chat }, ...label };
	if (!result?.agent) return undefined;
	const { computerId, workspaceId, agentId } = result.agent;
	return {
		type: "agent-session",
		ids: { deviceId: computerId, workspaceId, sessionId: agentId },
		...label,
	};
}

function runView({ result, scheduledFor, firedAt, ...rest }: ScheduleRunItem): ScheduleRunView {
	const where = runResult(result);
	return {
		...rest,
		status: rest.status as ScheduleRunView["status"],
		trigger: rest.trigger as ScheduleRunView["trigger"],
		scheduledFor: new Date(scheduledFor),
		firedAt: new Date(firedAt),
		...(where ? { result: where } : {}),
	};
}

// ── Calls ────────────────────────────────────────────────────────────────

export async function listSchedules(): Promise<{ schedules: ScheduleView[]; limit: number }> {
	const { items, maxSchedules } = await call<{ items: ScheduleItem[]; maxSchedules: number }>(
		"/schedules"
	);
	return { schedules: items.map(scheduleView), limit: maxSchedules };
}

export async function createSchedule(input: ScheduleInput): Promise<{ schedule: ScheduleView }> {
	const body = sentChange({ ...input, kind: input.kind ?? "agent" });
	const item = await call<ScheduleItem>("/schedules", { method: "POST", body });
	return { schedule: scheduleView(item) };
}

export async function updateSchedule(
	id: string,
	patch: Partial<ScheduleInput>
): Promise<{ schedule: ScheduleView }> {
	const body = { scheduleId: id, ...sentChange(patch) };
	const item = await call<ScheduleItem>("/schedules", { method: "PATCH", body });
	return { schedule: scheduleView(item) };
}

export async function deleteSchedule(id: string): Promise<{ deleted: boolean }> {
	await call(`/schedules?${byId(id)}`, { method: "DELETE" });
	return { deleted: true };
}

/** One immediate run; the executor's overlap rule applies, so the answer may be a skip. */
export async function runScheduleNow(id: string): Promise<{ run: ScheduleRunView }> {
	const run = await call<ScheduleRunItem>("/schedules/run", {
		method: "POST",
		body: { scheduleId: id },
	});
	return { run: runView(run) };
}

/** The schedule and its newest 50 runs, which is what the history shows. */
export async function listScheduleRuns(
	id: string
): Promise<{ schedule: ScheduleView; runs: ScheduleRunView[] }> {
	const [schedule, page] = await Promise.all([
		call<ScheduleItem>(`/schedules/detail?${byId(id)}`),
		call<{ items: ScheduleRunItem[] }>(`/schedules/runs?${byId(id)}&limit=50`),
	]);
	return { schedule: scheduleView(schedule), runs: page.items.map(runView) };
}

/** The editor's preview: the next three run times, or why the recurrence is refused. */
export async function previewRecurrence(
	recurrence: Recurrence,
	timezone: string
): Promise<{ ok: true; description: string; next: Date[] } | { ok: false; error: string }> {
	try {
		const { description, next } = await apiV3<{ description: string; next: string[] }>(
			"/schedules/preview",
			{ method: "POST", body: { recurrence: sentRecurrence(recurrence), timezone } }
		);
		return { ok: true, description, next: next.map((at) => new Date(at)) };
	} catch (err) {
		if (badTimetable(err)) return { ok: false, error: BAD_TIMETABLE };
		if (err instanceof ApiV3Error && err.code === "invalid_request") {
			return { ok: false, error: err.message };
		}
		throw codeError(err);
	}
}
