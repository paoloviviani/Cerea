/**
 * `/api/v3/schedules`: the shapes an app sends and reads, to and from the ones the store keeps.
 * The checks are the store's (`server/schedules/`); here its refusals get their codes.
 */
import { ObjectId } from "mongodb";
import { z } from "zod";
import type {
	NewScheduleTarget,
	ScheduleItem,
	ScheduleRecurrence,
	ScheduleRunItem,
} from "#lib/api/v3/schedules.ts";
import { parseTarget } from "#lib/server/code/scheduleAgentExecutor.ts";
import { requireSchedulesAccess } from "#lib/server/schedules/api.ts";
import { parseChatTarget } from "#lib/server/schedules/chatScheduleExecutor.ts";
import { listRuns, runView, ScheduleError, scheduleView } from "#lib/server/schedules/store.ts";
import type { Recurrence, Schedule, ScheduleRunView } from "#lib/types/Schedule.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { ApiProblem } from "./problem.ts";
import type { Before } from "./route.ts";

const CODES = {
	400: "invalid_request",
	403: "forbidden",
	404: "not_found",
	409: "conflict",
} as const;

/** A refusal of the store's, with its sentence as `detail`. */
export async function scheduled<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (!(err instanceof ScheduleError)) throw err;
		throw new ApiProblem(err.code ?? CODES[err.status], err.message);
	}
}

/** Signed in and scheduled actions on, before the body is read. Never the right to agents. */
export const requireScheduling: Before = async ({ locals }) => {
	await requireSchedulesAccess(locals);
};

/** The store keeps a timetable flat (`{ type, at }`). */
export function storedRecurrence(input: ScheduleRecurrence): unknown {
	const { type } = input;
	const { [type]: fields } = input as unknown as Record<string, object | undefined>;
	return { ...fields, type };
}

function publicRecurrence(recurrence: Recurrence): ScheduleItem["recurrence"] {
	const { type, ...fields } = recurrence;
	return { type, [type]: fields };
}

/** A target as the executor of its kind reads it. */
export function storedTarget(target: NewScheduleTarget): unknown {
	// An empty target where the kind's field is missing, so that its own check refuses it: left
	// undefined, a change would be taken as not touching the target.
	if (target.kind === "chat") return target.chat ?? {};
	if (!target.agent) return {};
	const { computerId, agentId, engineId, names, ...rest } = target.agent;
	return {
		...rest,
		deviceId: computerId,
		...(engineId !== undefined ? { backend: engineId } : {}),
		...(agentId !== undefined ? { sessionId: agentId } : {}),
		...(names ? { labels: { workspace: names.workspace, session: names.agent } } : {}),
	};
}

/** The store's body: the kind beside the target, and only what was sent. */
export function storedBody({
	target,
	recurrence,
	...rest
}: {
	target?: NewScheduleTarget;
	recurrence?: ScheduleRecurrence;
	[field: string]: unknown;
}): Record<string, unknown> {
	return {
		...rest,
		...(target ? { kind: target.kind, target: storedTarget(target) } : {}),
		...(recurrence ? { recurrence: storedRecurrence(recurrence) } : {}),
	};
}

/** A stored target that cannot be read is left out, so that the list still answers. */
function publicTarget(
	kind: Schedule["kind"],
	stored: Record<string, unknown>
): ScheduleItem["target"] {
	if (kind === "chat") {
		const chat = parseChatTarget(stored);
		return { kind, ...(chat ? { chat } : {}) };
	}
	const agent = parseTarget(stored);
	if (!agent) return { kind };
	const { deviceId, sessionId, backend, labels, ...rest } = agent;
	return {
		kind,
		agent: {
			...rest,
			computerId: deviceId,
			agentId: sessionId,
			...(backend ? { engineId: backend } : {}),
			names: { computer: labels.machine, workspace: labels.workspace, agent: labels.session },
		},
	};
}

function publicCreator(creator: Schedule["createdBy"]): ScheduleItem["createdBy"] {
	if (creator?.kind === "chat") {
		const { kind, conversationId, title } = creator;
		return { kind, chat: { conversationId, title } };
	}
	if (creator?.kind === "agent") {
		const { kind, deviceId, sessionId, workspaceId, title } = creator;
		return { kind, agent: { workspaceId, title, computerId: deviceId, agentId: sessionId } };
	}
	return undefined;
}

export async function toSchedule(row: Schedule): Promise<ScheduleItem> {
	const view = await scheduleView(row);
	return {
		...view,
		target: publicTarget(view.kind, view.target),
		recurrence: publicRecurrence(view.recurrence),
		createdBy: publicCreator(view.createdBy),
		// Dates are sent as ISO 8601.
	} as unknown as ScheduleItem;
}

function publicResult(result: ScheduleRunView["result"]): ScheduleRunItem["result"] {
	if (!result) return undefined;
	const { type, ids, label } = result;
	if (type === "chat") {
		return { kind: "chat", label, chat: { conversationId: ids.conversationId } };
	}
	return {
		kind: "agent",
		label,
		agent: { computerId: ids.deviceId, workspaceId: ids.workspaceId, agentId: ids.sessionId },
	};
}

export function toRun(row: Parameters<typeof runView>[0]): ScheduleRunItem {
	const view = runView(row);
	return { ...view, result: publicResult(view.result) } as unknown as ScheduleRunItem;
}

const position = z.object({ at: z.iso.datetime(), id: z.string().regex(/^[0-9a-f]{24}$/) });

export async function runsPage(
	userId: ObjectId,
	scheduleId: string,
	{ cursor, limit }: { cursor?: string; limit: number }
) {
	// The cursor is one schedule's.
	const list = `schedule-runs:${scheduleId}`;
	const after = cursor ? decodeCursor(list, position, cursor) : undefined;
	const rows = await scheduled(() =>
		listRuns(
			userId,
			scheduleId,
			limit + 1,
			after && { firedAt: new Date(after.at), id: new ObjectId(after.id) }
		)
	);
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		items: page.map(toRun),
		nextCursor:
			rows.length > limit && last
				? encodeCursor(list, position, {
						at: last.firedAt.toISOString(),
						id: last._id.toString(),
					})
				: null,
	};
}
