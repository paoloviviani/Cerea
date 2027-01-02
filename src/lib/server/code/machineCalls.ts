/**
 * Machine→Cerea calls (PROTOCOL.md §5): the one direction where the machine
 * asks and Cerea answers. A `call` frame carries an op, the calling session
 * (and its root) and that session's facts as galopin knows them (`caller`);
 * Cerea acts as the device's **owner** and answers `callres`. Only the
 * `schedule.*` family exists: coding agents list, create, update, pause and
 * delete the owner's scheduled actions through galopin's schedule tools.
 *
 * Every rule of the schedules store applies (15-minute floor, per-person cap,
 * timezone, the `CHAT_SCHEDULES_ENABLED` kill switch), plus the agent's own:
 *  - the target machine is always the calling one, and the workspace must be
 *    on it (the executor's `validateTarget` checks it live);
 *  - the permission mode is no looser than the caller's (deny < ask < allow), and a schedule on
 *    another session's own step counts as allow;
 *  - at most `MAX_ACTIVE_AGENT_SCHEDULES` running agent-created schedules per
 *    machine, and `MAX_CALLS_PER_HOUR` changes per machine per hour (a pause
 *    or a delete is counted but never refused: stopping must always work);
 *  - update and delete reach only this machine's schedules;
 *  - `schedule.again` acts only on the schedule the calling session is the latest run of. It is not
 *    counted in, or refused by, the hourly limit: the limit on extra checks in a row bounds it.
 * Each change is written to the /code audit trail with the calling session.
 * Whether a change needs the person's approval is galopin's decision (the
 * `schedule` permission key), made before the call is sent.
 */

import { isConnectorsDevice } from "#lib/server/code/deviceMode.ts";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { codeSchedulesEnabled } from "#lib/server/codeEnabled.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import { CONNECTOR_CALL_OPS, handleConnectorCall } from "#lib/server/code/machineConnectors.ts";
import { handleToolsToken } from "#lib/server/code/agentRunTools.ts";
import { COORD_CALL_OPS, handleCoordCall } from "#lib/server/code/machineCoord.ts";
import "#lib/server/code/scheduleAgentExecutor.ts";
import { parseTarget, type AgentTarget } from "#lib/server/code/scheduleAgentExecutor.ts";
import { stepToComeBack } from "#lib/server/code/scheduleStepRestore.ts";
import {
	claimDeviceScheduleSlot,
	releaseDeviceScheduleClaim,
} from "#lib/server/code/deviceScheduleSlots.ts";
import { MAX_NOTE_LENGTH, planAgain, resolveAgainAt } from "#lib/server/schedules/again.ts";
import { recurrenceSchema } from "#lib/server/schedules/recurrence.ts";
import {
	createSchedule,
	deleteSchedule,
	ScheduleError,
	updateSchedule,
} from "#lib/server/schedules/store.ts";
import { recurrenceText } from "#lib/utils/scheduleFormat.ts";
import { hasCustomAgents } from "#lib/utils/engineModes.ts";
import { backendOf } from "#lib/utils/computerAgents.ts";
import {
	COORDINATION_KEYS,
	type CallErrorCode,
	type CallFrame,
	type CallResFrame,
	type MachineCallOp,
	type PermissionMode,
} from "#lib/types/machineProtocol.ts";
import type { Schedule } from "#lib/types/Schedule.ts";

/** The op families `welcome.features.machineCalls` advertises. */
export const MACHINE_CALL_FEATURES = ["schedule", "connector", "coord"];
/** The family offered besides, to a machine whose hello says `runTools` (ADR 0166 step 4). */
export const RUN_TOOLS_CALL_FEATURE = "tools";

export const MAX_ACTIVE_AGENT_SCHEDULES = 5;
export const MAX_CALLS_PER_HOUR = 10;
const HOUR_MS = 60 * 60 * 1000;

const MUTATING_ACTIONS = ["schedule.create", "schedule.update", "schedule.delete"];

import { CallError } from "#lib/server/code/machineCallError.ts";
import { userIdOfOwner, ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { safeSlice } from "#lib/utils/cutText.ts";

/** The opencode agent mode a run starts in: the executor's `modeId`. Not
 * bounded by the caller — the permission word bounds what a run may do. */
const AGENT_MODES = ["plan", "build"] as const;

const RANK: Record<PermissionMode, number> = { deny: 0, ask: 1, allow: 2 };
const WORD: Record<PermissionMode, string> = { deny: "Deny", ask: "Ask", allow: "Allow" };

/** Retired: a schedule has no coordination options any more (coordination follows the
 * session's word and the Agents row). Still accepted, and ignored, so a galopin that
 * still sends it keeps working. */
const coordinationArg = z.array(z.enum(COORDINATION_KEYS)).max(COORDINATION_KEYS.length);

/** Exported for the shared fixtures spec: the call fixtures' args must parse. */
export const createArgs = z.object({
	name: z.string(),
	prompt: z.string(),
	recurrence: recurrenceSchema,
	timezone: z.string().optional(),
	workspaceId: z.string().min(1).max(256).optional(),
	session: z.enum(["new", "this"]),
	permissionMode: z.enum(["deny", "ask", "allow"]),
	coordination: coordinationArg.optional(),
	agentMode: z.enum(AGENT_MODES).optional(),
	maxOccurrences: z.number().int().min(1).max(100_000).optional(),
});

export const updateArgs = z.object({
	id: z.string().min(1).max(64),
	name: z.string().optional(),
	prompt: z.string().optional(),
	recurrence: recurrenceSchema.optional(),
	timezone: z.string().optional(),
	workspaceId: z.string().min(1).max(256).optional(),
	permissionMode: z.enum(["deny", "ask", "allow"]).optional(),
	coordination: coordinationArg.optional(),
	agentMode: z.enum(AGENT_MODES).optional(),
	maxOccurrences: z.number().int().min(1).max(100_000).nullish(),
	paused: z.boolean().optional(),
});

const deleteArgs = z.object({ id: z.string().min(1).max(64) });

export const againArgs = z
	.object({
		inMinutes: z.number().int().optional(),
		at: z.iso.datetime({ offset: true }).optional(),
		note: z.string().max(MAX_NOTE_LENGTH).optional(),
	})
	.refine((a) => (a.inMinutes === undefined) !== (a.at === undefined), {
		message: "Give either inMinutes or at.",
	});

function parseArgs<T>(schema: z.ZodType<T>, args: unknown): T {
	const parsed = schema.safeParse(args);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
		throw new CallError("invalid", `The arguments are not valid${where}: ${issue?.message}.`);
	}
	return parsed.data;
}

/**
 * How loose a run of the target may be. Another session's own step can be anything, Allow
 * included. The caller's own is what the caller has, or, while a scheduled run has it on
 * another step, the one it gets back (Auto is "ask" on the wire).
 */
async function rankFor(ctx: CallContext, target: AgentTarget): Promise<number> {
	if (target.step !== "session") return RANK[target.permissionMode];
	const own = ctx.frame.rootSessionId;
	if (target.sessionId !== own) return RANK.allow;
	const back = await stepToComeBack(ctx.userId, ctx.deviceId, own);
	return back ? RANK[back] : RANK.deny;
}

/** Refuse anything wider than what the calling session has itself. */
async function checkWithinCaller(ctx: CallContext, target: AgentTarget): Promise<void> {
	const { frame } = ctx;
	if ((await rankFor(ctx, target)) > RANK[frame.caller.permissionMode]) {
		if (target.step === "session") {
			throw new CallError(
				"forbidden",
				"That schedule runs on a session's own permission setting, which may be looser than " +
					"yours, so only a session on Allow can hand it a prompt or start it."
			);
		}
		throw new CallError(
			"forbidden",
			`A schedule cannot run with looser permissions than yours: you are on ${WORD[frame.caller.permissionMode]}, ` +
				`so it can be ${frame.caller.permissionMode === "ask" ? "Ask or Deny" : "Deny"} at most.`
		);
	}
}

interface CallContext {
	frame: CallFrame;
	deviceId: string;
	userId: ObjectId;
}

function parseTargetOf(schedule: Schedule): AgentTarget {
	// Read back from the database, so checked rather than cast: a row whose
	// target no longer parses is refused here, as the executor refuses to run it.
	const target = parseTarget(schedule.target);
	if (!target) {
		throw new CallError("invalid", "That schedule's target is malformed; edit it in the web app.");
	}
	return target;
}

async function deviceSchedule(ctx: CallContext, id: string): Promise<Schedule> {
	let _id: ObjectId;
	try {
		_id = new ObjectId(id);
	} catch {
		throw new CallError("not_found", "There is no schedule with that id on this machine.");
	}
	const schedule = await collections.schedules.findOne({
		_id,
		userId: await ownerFilterValue(ctx.userId),
		kind: "agent",
		"target.deviceId": ctx.deviceId,
	});
	if (!schedule) {
		throw new CallError("not_found", "There is no schedule with that id on this machine.");
	}
	return schedule;
}

/** The schedules a run of which created or used the caller's session (or its root). */
async function schedulesRunIn(ctx: CallContext): Promise<ObjectId[]> {
	const sessions = [...new Set([ctx.frame.sessionId, ctx.frame.rootSessionId])];
	const runs = await collections.scheduleRuns
		.find({
			userId: await ownerFilterValue(ctx.userId),
			kind: "agent",
			"result.ids.deviceId": ctx.deviceId,
			"result.ids.sessionId": { $in: sessions },
			// A skipped run names the session that was busy with something else: it never ran there.
			status: { $in: ["sent", "failed"] },
		})
		.sort({ firedAt: -1, _id: -1 })
		.project<{ scheduleId: ObjectId }>({ scheduleId: 1 })
		.limit(50)
		.toArray();
	return runs.map((r) => r.scheduleId);
}

/**
 * Which targets start on Plan with no stored mode: opencode's (only it has a plan agent), and, on a
 * computer with several agents, one from before that names no agent.
 */
async function planDefaults(ctx: CallContext): Promise<(target: AgentTarget) => boolean> {
	const device = await collections.codeDevices.findOne({ _id: new ObjectId(ctx.deviceId) });
	const several = (device?.backends?.length ?? 0) > 1;
	return (target) =>
		(several && !target.backend) || hasCustomAgents(backendOf(device, target.backend)?.id);
}

async function startsOnPlan(ctx: CallContext, target: AgentTarget): Promise<boolean> {
	return (await planDefaults(ctx))(target);
}

/**
 * The agent the caller's session runs on, where the computer has more than one: a schedule it
 * makes stays on it, whatever the computer's default becomes.
 */
async function callerAgent(ctx: CallContext): Promise<string | undefined> {
	const device = await collections.codeDevices.findOne({ _id: new ObjectId(ctx.deviceId) });
	if ((device?.backends?.length ?? 0) < 2) return undefined;
	try {
		const { session } = await new MachineLink(ctx.deviceId).sessionGet({
			sessionId: ctx.frame.sessionId,
		});
		return session.backend;
	} catch {
		return undefined;
	}
}

/**
 * The target as it runs: with no stored mode, a new opencode session each run starts on Plan,
 * which only reads. A fixed session keeps its own mode, so its step stands.
 */
function asRun(target: AgentTarget, planDefault: boolean): AgentTarget {
	if (!planDefault || target.modeId || target.sessionMode !== "new") return target;
	return { ...target, step: undefined, permissionMode: "deny" };
}

function listItem(schedule: Schedule, self: boolean, planDefault: boolean) {
	const target = asRun(parseTargetOf(schedule), planDefault);
	const by = schedule.createdBy;
	return {
		id: schedule._id.toString(),
		name: schedule.name,
		prompt: schedule.prompt,
		recurrence: schedule.recurrence,
		recurrenceText: recurrenceText(schedule.recurrence),
		timezone: schedule.timezone,
		paused: !schedule.enabled,
		status: schedule.enabled ? "active" : schedule.disabledReason ? "disabled" : "paused",
		...(schedule.disabledReason && !schedule.enabled
			? { disabledReason: schedule.disabledReason }
			: {}),
		...(schedule.lastStatus ? { lastStatus: schedule.lastStatus } : {}),
		nextRunAt: schedule.nextRunAt ? schedule.nextRunAt.toISOString() : null,
		lastRunAt: schedule.lastRunAt ? schedule.lastRunAt.toISOString() : null,
		workspace: { id: target.workspaceId, name: target.labels?.workspace ?? "" },
		session: target.sessionMode === "existing" ? (target.sessionId ?? "new") : "new",
		permissionMode: target.permissionMode,
		...(target.step ? { step: target.step } : {}),
		// No stored mode: the executor starts opencode on Plan; elsewhere it runs on its step.
		...(target.modeId || planDefault ? { agentMode: target.modeId ?? "plan" } : {}),
		// Absent = repeats for ever; firedCount is what the limit counts.
		...(schedule.maxOccurrences !== undefined
			? { maxOccurrences: schedule.maxOccurrences, firedCount: schedule.firedCount ?? 0 }
			: {}),
		...(schedule.enabled && schedule.again
			? {
					again: {
						at: schedule.again.at.toISOString(),
						...(schedule.again.note ? { note: schedule.again.note } : {}),
					},
				}
			: {}),
		createdBy:
			by?.kind === "agent"
				? { kind: "agent", sessionId: by.sessionId, title: by.title }
				: { kind: "person" },
		self,
	};
}

async function itemFor(ctx: CallContext, schedule: Schedule) {
	const own = await schedulesRunIn(ctx);
	return listItem(
		schedule,
		own.some((id) => id.equals(schedule._id)),
		await startsOnPlan(ctx, parseTargetOf(schedule))
	);
}

/** What a store refusal means on the wire. */
function fromScheduleError(err: ScheduleError): CallError {
	if (err.status === 404) return new CallError("not_found", err.message);
	if (err.status === 409) return new CallError("limit", err.message);
	return new CallError("invalid", err.message);
}

async function activeAgentSchedules(ctx: CallContext, except?: ObjectId): Promise<number> {
	return collections.schedules.countDocuments({
		userId: await ownerFilterValue(ctx.userId),
		enabled: true,
		"createdBy.kind": "agent",
		"createdBy.deviceId": ctx.deviceId,
		...(except ? { _id: { $ne: except } } : {}),
	});
}

function activeCapError(): CallError {
	return new CallError(
		"limit",
		`This machine already has ${MAX_ACTIVE_AGENT_SCHEDULES} running schedules made by agents. ` +
			"Pause or delete one first."
	);
}

async function checkRate(ctx: CallContext): Promise<void> {
	const recent = await collections.codeAudit.countDocuments({
		deviceId: new ObjectId(ctx.deviceId),
		action: { $in: MUTATING_ACTIONS },
		outcome: "ok",
		at: { $gte: new Date(Date.now() - HOUR_MS) },
	});
	if (recent >= MAX_CALLS_PER_HOUR) {
		throw new CallError(
			"limit",
			`Agents on this machine have changed schedules ${MAX_CALLS_PER_HOUR} times in the last hour. ` +
				"Try again later."
		);
	}
}

/** The owner's timezone: there is no per-person setting, so the zone of the
 * person's own most recent schedule (picked from their browser), else UTC. */
async function ownerTimezone(userId: ObjectId): Promise<string> {
	const latest = await collections.schedules.findOne(
		{
			userId: await ownerFilterValue(userId),
			$or: [{ createdBy: { $exists: false } }, { "createdBy.kind": "person" }],
		},
		{ sort: { createdAt: -1 }, projection: { timezone: 1 } }
	);
	return latest?.timezone ?? "UTC";
}

async function sessionTitle(ctx: CallContext): Promise<string> {
	try {
		const { session } = await new MachineLink(ctx.deviceId).sessionGet({
			sessionId: ctx.frame.sessionId,
		});
		return safeSlice(session.title, 0, 160);
	} catch {
		return "";
	}
}

async function audit(
	ctx: CallContext,
	action: string,
	outcome: string,
	schedule?: { id?: string; name?: string; workspaceId?: string }
): Promise<void> {
	await recordCodeAuditRow(ctx.userId, {
		action,
		deviceId: ctx.deviceId,
		sessionId: ctx.frame.sessionId,
		origin: "agent",
		outcome,
		...(schedule?.workspaceId ? { workspaceId: schedule.workspaceId } : {}),
		...(schedule?.id ? { scheduleId: schedule.id } : {}),
		...(schedule?.name ? { name: safeSlice(schedule.name, 0, 80) } : {}),
	});
}

/** The schedule the calling session is the latest run of, or null. */
async function latestRunOf(ctx: CallContext): Promise<ObjectId | null> {
	const [latest] = await schedulesRunIn(ctx);
	return latest ?? null;
}

async function opContext(ctx: CallContext) {
	const latest = await latestRunOf(ctx);
	const own = latest
		? await collections.schedules.findOne(
				{ _id: latest, userId: await ownerFilterValue(ctx.userId) },
				{ projection: { createdBy: 1 } }
			)
		: null;
	return {
		scheduledRunOf: latest ? latest.toString() : null,
		enabled: codeSchedulesEnabled(),
		byRun: Boolean(own?.createdBy && own.createdBy.kind !== "person" && own.createdBy.byRunOf),
	};
}

async function opAgain(ctx: CallContext) {
	const args = parseArgs(againArgs, ctx.frame.args);
	const latest = await latestRunOf(ctx);
	if (!latest) {
		throw new CallError(
			"invalid",
			"This session is not a scheduled run, so it has no schedule to check again."
		);
	}
	const own = await deviceSchedule(ctx, latest.toString());
	const target = parseTargetOf(own);
	// The note becomes part of the next run's prompt, so it may not go to a run with looser
	// permissions than the session that wrote it. The check alone is only the schedule once more.
	if (args.note?.trim()) {
		const next = asRun(target, await startsOnPlan(ctx, target));
		const mine = ctx.frame.caller.permissionMode;
		if ((await rankFor(ctx, next)) > RANK[mine]) {
			const on =
				next.step === "session" ? "a session's own permission setting" : WORD[next.permissionMode];
			throw new CallError(
				"forbidden",
				`The next run is on ${on} and you are on ${WORD[mine]}, so you cannot ` +
					"leave it a note. Plan the check without one."
			);
		}
	}
	const at = resolveAgainAt({ inMinutes: args.inMinutes, at: args.at }, own.timezone);
	const updated = await planAgain(ctx.userId, own._id.toString(), { at, note: args.note });
	await audit(ctx, "schedule.again", "ok", {
		id: own._id.toString(),
		name: updated.name,
		workspaceId: parseTargetOf(updated).workspaceId,
	});
	return { schedule: await itemFor(ctx, updated) };
}

async function opList(ctx: CallContext) {
	const [rows, own] = await Promise.all([
		collections.schedules
			.find({
				userId: await ownerFilterValue(ctx.userId),
				kind: "agent",
				"target.deviceId": ctx.deviceId,
			})
			.sort({ createdAt: 1 })
			.toArray(),
		schedulesRunIn(ctx),
	]);
	const planDefault = await planDefaults(ctx);
	return {
		// A row whose target no longer parses is left out, not allowed to fail the list.
		schedules: rows
			.filter((row) => parseTarget(row.target) !== null)
			.map((row) =>
				listItem(
					row,
					own.some((id) => id.equals(row._id)),
					planDefault(parseTargetOf(row))
				)
			),
	};
}

async function opCreate(ctx: CallContext) {
	const args = parseArgs(createArgs, ctx.frame.args);
	await checkRate(ctx);
	const backend = args.session === "this" ? undefined : await callerAgent(ctx);
	const target: AgentTarget = {
		...(backend ? { backend } : {}),
		deviceId: ctx.deviceId,
		workspaceId: args.workspaceId ?? ctx.frame.caller.workspaceId,
		sessionMode: args.session === "this" ? "existing" : "new",
		...(args.session === "this" ? { sessionId: ctx.frame.rootSessionId } : {}),
		modeId: args.agentMode ?? "build",
		permissionMode: args.permissionMode,
		labels: { machine: "", workspace: "" },
	};
	if (!target.workspaceId) throw new CallError("invalid", "Say which workspace (workspaceId).");
	await checkWithinCaller(ctx, target);
	// A caller on Allow keeps its own session where it is: "allow" would move it to Auto for the
	// run. A new session each run stays on Auto: an agent cannot make a hands-off one there.
	if (args.session === "this" && args.permissionMode === "allow" && target.modeId !== "plan") {
		target.step = "session";
		target.permissionMode = "ask";
	}
	// Made by a scheduled run: its own runs may then make no more without the user's say.
	const byRunOf = await latestRunOf(ctx);
	// Claim the slot before the row exists, so two creates racing for the last one cannot both pass.
	const deviceObjectId = new ObjectId(ctx.deviceId);
	if (
		!(await claimDeviceScheduleSlot(deviceObjectId, MAX_ACTIVE_AGENT_SCHEDULES, () =>
			activeAgentSchedules(ctx)
		))
	) {
		throw activeCapError();
	}

	let schedule: Schedule;
	try {
		const createdBy = {
			kind: "agent" as const,
			deviceId: ctx.deviceId,
			workspaceId: ctx.frame.caller.workspaceId || target.workspaceId,
			sessionId: ctx.frame.sessionId,
			title: await sessionTitle(ctx),
			...(byRunOf ? { byRunOf: byRunOf.toString() } : {}),
		};
		schedule = await createSchedule(
			ctx.userId,
			{
				name: args.name,
				kind: "agent",
				prompt: args.prompt,
				recurrence: args.recurrence,
				timezone: args.timezone ?? (await ownerTimezone(ctx.userId)),
				...(args.maxOccurrences !== undefined ? { maxOccurrences: args.maxOccurrences } : {}),
				target,
			},
			{ createdBy, promptWrittenBy: "agent" }
		);
	} finally {
		await releaseDeviceScheduleClaim(deviceObjectId);
	}
	await audit(ctx, "schedule.create", "ok", {
		id: schedule._id.toString(),
		name: schedule.name,
		workspaceId: target.workspaceId,
	});
	return { schedule: await itemFor(ctx, schedule) };
}

async function opUpdate(ctx: CallContext) {
	const args = parseArgs(updateArgs, ctx.frame.args);
	const existing = await deviceSchedule(ctx, args.id);
	const { id, paused, ...fields } = args;
	const changes = Object.keys(fields).filter((k) => fields[k as keyof typeof fields] !== undefined);
	const stopOnly = changes.length === 0 && paused === true;
	if (!stopOnly) await checkRate(ctx);

	// As it runs, so that naming a mode alone cannot loosen it.
	const current = parseTargetOf(existing);
	const before = asRun(current, await startsOnPlan(ctx, current));
	const targetChanged =
		args.agentMode !== undefined ||
		args.workspaceId !== undefined ||
		args.permissionMode !== undefined;
	let target: AgentTarget | undefined;
	if (targetChanged) {
		target = {
			...before,
			workspaceId: args.workspaceId ?? before.workspaceId,
			...(args.agentMode ? { modeId: args.agentMode } : {}),
			permissionMode: args.permissionMode ?? before.permissionMode,
		};
		// Naming a step, or Plan, replaces what the user had chosen beside the word.
		if (args.permissionMode !== undefined || args.agentMode === "plan") delete target.step;
		if (target.workspaceId !== before.workspaceId && before.sessionMode === "existing") {
			throw new CallError(
				"invalid",
				"This schedule runs in one fixed session, so its workspace cannot change."
			);
		}
	}
	// What the schedule will do when it next runs must be within the caller:
	// a new prompt, a new target, or switching it back on all hand it over.
	// The agent mode alone is not bounded by the caller.
	const boundChanged = args.workspaceId !== undefined || args.permissionMode !== undefined;
	if (args.prompt !== undefined || boundChanged || paused === false) {
		await checkWithinCaller(ctx, target ?? before);
	}
	if (paused === false && !existing.enabled && existing.createdBy?.kind === "agent") {
		if ((await activeAgentSchedules(ctx, existing._id)) >= MAX_ACTIVE_AGENT_SCHEDULES) {
			throw activeCapError();
		}
	}

	const updated = await updateSchedule(
		ctx.userId,
		id,
		{
			...(args.name !== undefined ? { name: args.name } : {}),
			...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
			...(args.recurrence !== undefined ? { recurrence: args.recurrence } : {}),
			...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
			...(args.maxOccurrences !== undefined ? { maxOccurrences: args.maxOccurrences } : {}),
			...(target ? { target } : {}),
			...(paused !== undefined ? { enabled: !paused } : {}),
		},
		{ promptWrittenBy: "agent", keepExtraRuns: true }
	);
	await audit(ctx, "schedule.update", "ok", {
		id,
		name: updated.name,
		workspaceId: parseTargetOf(updated).workspaceId,
	});
	return { schedule: await itemFor(ctx, updated) };
}

async function opDelete(ctx: CallContext) {
	const args = parseArgs(deleteArgs, ctx.frame.args);
	const existing = await deviceSchedule(ctx, args.id);
	await deleteSchedule(ctx.userId, args.id);
	await audit(ctx, "schedule.delete", "ok", {
		id: args.id,
		name: existing.name,
		workspaceId: parseTargetOf(existing).workspaceId,
	});
	return {};
}

const OPS: Record<
	Exclude<
		MachineCallOp,
		| "connector.list"
		| "connector.call"
		| "tools.token"
		| "coord.list"
		| "coord.resolve"
		| "coord.read"
		| "coord.send"
		| "coord.spawn"
	>,
	{ mutating: boolean; run: (ctx: CallContext) => Promise<unknown> }
> = {
	"schedule.context": { mutating: false, run: opContext },
	"schedule.list": { mutating: false, run: opList },
	"schedule.create": { mutating: true, run: opCreate },
	"schedule.update": { mutating: true, run: opUpdate },
	"schedule.delete": { mutating: true, run: opDelete },
	"schedule.again": { mutating: true, run: opAgain },
};

/** One machine's changes run one at a time, so its cap and rate checks see
 * each other's writes. */
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
	const previous = queues.get(deviceId) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(fn);
	queues.set(deviceId, next);
	const done = () => {
		if (queues.get(deviceId) === next) queues.delete(deviceId);
	};
	next.then(done, done);
	return next;
}

/** Answer one `call` from the device `deviceId`. Never throws. */
export async function handleMachineCall(deviceId: string, frame: CallFrame): Promise<CallResFrame> {
	const fail = (code: CallErrorCode, message: string): CallResFrame => ({
		type: "callres",
		id: frame.id,
		ok: false,
		error: { code, message },
	});
	// The connector family (ADR 0108, item 3) is its own handler: it has no schedules kill switch
	// and no serialising queue, and its rules are the connector resolver's.
	if (CONNECTOR_CALL_OPS.includes(frame.op)) return handleConnectorCall(deviceId, frame);
	if (frame.op === "tools.token") return handleToolsToken(deviceId, frame);
	// Relayed coordination (ADR 0121): its own handler, its own switches and limits.
	if (COORD_CALL_OPS.includes(frame.op)) return handleCoordCall(deviceId, frame);
	const op = Object.hasOwn(OPS, frame.op) ? OPS[frame.op as keyof typeof OPS] : undefined;
	if (!op) return fail("unsupported", `This Cerea does not know the call "${frame.op}".`);

	let ctx: CallContext;
	try {
		const device = await collections.codeDevices.findOne({ _id: new ObjectId(deviceId) });
		if (!device) return fail("forbidden", "This machine is not known to Cerea.");
		if (device.status !== "paired") {
			return fail("forbidden", "This machine is not paired yet; its owner must confirm it.");
		}
		if (isConnectorsDevice(device)) {
			return fail("forbidden", "A connectors-only machine cannot make this call.");
		}
		const userId = await userIdOfOwner(device.userId);
		if (!userId) return fail("forbidden", "This machine is not known to Cerea.");
		ctx = { frame, deviceId, userId };
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "machine call: device lookup failed");
		return fail("unavailable", "Cerea could not look this machine up; try again.");
	}
	if (frame.op !== "schedule.context" && !codeSchedulesEnabled()) {
		return fail("unavailable", "Scheduled actions are switched off on this Cerea.");
	}

	try {
		const result = op.mutating ? await serialized(deviceId, () => op.run(ctx)) : await op.run(ctx);
		return { type: "callres", id: frame.id, ok: true, result };
	} catch (err) {
		const callError =
			err instanceof CallError ? err : err instanceof ScheduleError ? fromScheduleError(err) : null;
		if (!callError) {
			logger.error({ err, deviceId, op: frame.op }, "machine call failed");
			return fail("unavailable", "Cerea could not do that just now; try again.");
		}
		if (op.mutating) {
			const id = typeof frame.args.id === "string" ? frame.args.id : undefined;
			const name = typeof frame.args.name === "string" ? frame.args.name : undefined;
			await audit(ctx, `${frame.op}.refused`, callError.code, { id, name });
		}
		return fail(callError.code, callError.message);
	}
}
