/**
 * A scheduled run on a reused session changes the session's permission step and agent mode. This
 * keeps what they were and puts them back when the run ends: when the session goes idle
 * (`push/watch.ts`), at once when the run fails before its prompt went, and by a pass in the
 * scheduler's tick for what neither of those saw (an offline computer, a restart, a background
 * command). What the user changes in the meantime stands.
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { busyReason } from "#lib/server/code/agentSessions.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { isMachineOnline, MachineLink } from "#lib/server/code/machines.ts";
import { recordedStep } from "#lib/server/code/relay/policy.ts";
import { isListingIncomplete } from "#lib/server/code/sessionRemoval.ts";
import { ownerFilterValue, userIdOfOwner, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { OpError, stepOf, type PermissionStep, type Session } from "#lib/types/machineProtocol.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { ScheduleStepRestore, SessionStepState } from "#lib/types/ScheduleStepRestore.ts";

/** How long after its prompt went a run's session is left to the session's own end. */
const SETTLE_MS = 30_000;
/** A run that never sent its prompt is taken as interrupted after this. */
const INTERRUPTED_MS = 5 * 60_000;
const CLAIM_MS = 60_000;

function stateOf(session: Session): SessionStepState {
	return {
		// A computer without the selector starts every session on Ask.
		permissionMode: session.permissionMode ?? "ask",
		...(session.autoClasses ? { autoClasses: session.autoClasses } : {}),
		...(session.modeId ? { modeId: session.modeId } : {}),
	};
}

const stepIn = (state: SessionStepState): PermissionStep =>
	stepOf(state.permissionMode, state.autoClasses) ?? "ask";

/** Whether the session is still where a run left it (or partly put back already). */
function untouched(current: SessionStepState, row: ScheduleStepRestore): boolean {
	const step = stepIn(current);
	return (
		(step === stepIn(row.set) || step === stepIn(row.before)) &&
		(current.modeId === row.set.modeId || current.modeId === row.before.modeId)
	);
}

async function sessionFilter(userId: OwnerKey, deviceId: string, sessionId: string) {
	return { userId: await ownerFilterValue(userId), deviceId, sessionId };
}

/** The user chose this session's step or mode themselves, or it is a new session under an old id. */
export async function forgetStepRestore(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string
): Promise<void> {
	await collections.scheduleStepRestores.deleteMany(
		await sessionFilter(userId, deviceId, sessionId)
	);
}

export async function dropDeviceStepRestores(deviceId: string): Promise<void> {
	await collections.scheduleStepRestores.deleteMany({ deviceId });
}

async function readSession(link: MachineLink, sessionId: string): Promise<Session | null> {
	try {
		return (await link.sessionGet({ sessionId })).session;
	} catch (err) {
		if (err instanceof OpError && err.code === "not_found" && !isListingIncomplete(err)) {
			return null;
		}
		throw err;
	}
}

/** Puts one session back. Anything that cannot be told or done now keeps the row. */
async function restore(row: ScheduleStepRestore, now: Date): Promise<void> {
	if (!isMachineOnline(row.deviceId)) return;
	const mine = { _id: row._id, rev: row.rev };
	const claimed = await collections.scheduleStepRestores.updateOne(
		{
			...mine,
			$or: [{ claimedUntil: { $exists: false } }, { claimedUntil: { $lt: now } }],
		},
		{ $set: { claimedUntil: new Date(now.getTime() + CLAIM_MS) } }
	);
	if (!claimed.modifiedCount) return;
	try {
		const link = new MachineLink(row.deviceId);
		const session = await readSession(link, row.sessionId);
		if (!session) {
			await collections.scheduleStepRestores.deleteOne(mine);
			return;
		}
		if (busyReason(session)) return;
		const current = stateOf(session);
		if (!untouched(current, row)) {
			await collections.scheduleStepRestores.deleteOne(mine);
			return;
		}
		// The user may have chosen since the row was read.
		if (!(await collections.scheduleStepRestores.countDocuments(mine, { limit: 1 }))) return;
		const { before } = row;
		if (before.modeId && current.modeId !== before.modeId) {
			await link.sessionSetMode({ sessionId: session.id, modeId: before.modeId });
		}
		if (stepIn(current) !== stepIn(before)) {
			try {
				await link.sessionSetPermissionMode({
					sessionId: session.id,
					mode: before.permissionMode,
					...(before.autoClasses ? { autoClasses: before.autoClasses } : {}),
				});
			} catch (err) {
				const unsupported = err instanceof OpError && err.code === "unsupported";
				if (!(unsupported && before.permissionMode === "ask")) throw err;
			}
		}
		const { deletedCount } = await collections.scheduleStepRestores.deleteOne(mine);
		const userId = deletedCount ? await userIdOfOwner(row.userId) : null;
		if (userId && row.audited && row.recorded) {
			await recordCodeAuditRow(userId, {
				action: "permission.mode",
				deviceId: row.deviceId,
				sessionId: row.sessionId,
				mode: row.recorded === "plan" ? "deny" : row.recorded,
				scheduleId: row.scheduleId,
				outcome: "sent",
			});
		}
	} catch (err) {
		logger.warn(
			{ err: String(err), deviceId: row.deviceId },
			"schedule: could not put a session's step back"
		);
	} finally {
		await collections.scheduleStepRestores.updateOne(mine, { $unset: { claimedUntil: "" } });
	}
}

/** Whether a run is done preparing: its prompt went, or it never will. */
const due = (row: ScheduleStepRestore, now: Date) =>
	Boolean(row.sentAt) || now.getTime() - row.updatedAt.getTime() > INTERRUPTED_MS;

/** A session ended: put it back, if a scheduled run changed it. Never throws. */
export async function restoreScheduleStep(
	userId: ObjectId,
	deviceId: string,
	sessionId: string,
	now = new Date()
): Promise<void> {
	try {
		const row = await collections.scheduleStepRestores.findOne(
			await sessionFilter(userId, deviceId, sessionId)
		);
		if (row && due(row, now)) await restore(row, now);
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "schedule: could not put a session's step back");
	}
}

/** The scheduler tick's pass over what no session end put back. */
export async function restoreDueSteps(now = new Date()): Promise<void> {
	const rows = await collections.scheduleStepRestores
		.find({
			$or: [
				{ sentAt: { $lt: new Date(now.getTime() - SETTLE_MS) } },
				{
					sentAt: { $exists: false },
					updatedAt: { $lt: new Date(now.getTime() - INTERRUPTED_MS) },
				},
			],
		})
		.toArray();
	for (const row of rows) await restore(row, now);
}

/** A run's hold on the session it changes. Every method is safe to call once the row is gone. */
export interface PendingStep {
	/** The session as the run left it: what "untouched" means afterwards. */
	applied(): Promise<void>;
	/** The run wrote its own `permission.mode` audit row. */
	audited(): Promise<void>;
	sent(): Promise<void>;
	/** The run failed before its prompt went. */
	failed(): Promise<void>;
}

/**
 * Called before a run changes a reused session, which must not be busy. `step` and `modeId` are
 * what the run is about to set, null and absent for what it leaves alone. Returns null when
 * nothing will change and no earlier run's change is waiting to be put back.
 */
export async function holdSessionStep(input: {
	link: MachineLink;
	userId: ObjectId;
	deviceId: string;
	scheduleId: string;
	session: Session;
	step: PermissionStep | null;
	modeId?: string;
}): Promise<{ session: Session; pending: PendingStep | null }> {
	const { link, userId, deviceId, scheduleId, step, modeId } = input;
	let session = input.session;
	const filter = await sessionFilter(userId, deviceId, session.id);
	let row = await collections.scheduleStepRestores.findOne(filter);
	if (row && !untouched(stateOf(session), row)) {
		await collections.scheduleStepRestores.deleteOne({ _id: row._id });
		row = null;
	}
	// "The session's own" step is the one from before an earlier run, not the one it left.
	if (row && step === null) {
		await restore(row, new Date());
		session = (await link.sessionGet({ sessionId: session.id })).session;
		row = await collections.scheduleStepRestores.findOne(filter);
	}
	const current = stateOf(session);
	const wantStep = step ?? stepIn(current);
	const wantMode = modeId ?? current.modeId;
	if (!row && wantStep === stepIn(current) && wantMode === current.modeId) {
		return { session, pending: null };
	}
	const set: SessionStepState = {
		permissionMode: wantStep === "auto" ? "ask" : wantStep,
		...(wantStep === "auto" ? { autoClasses: current.autoClasses ?? {} } : {}),
		...(wantMode ? { modeId: wantMode } : {}),
	};
	const id = row?._id ?? new ObjectId();
	const rev = randomUUID();
	const next: ScheduleStepRestore = {
		_id: id,
		userId: await writeOwnerKey(userId),
		deviceId,
		sessionId: session.id,
		scheduleId,
		before: row?.before ?? current,
		set,
		recorded: row ? row.recorded : await recordedStep(userId, deviceId, session),
		audited: row?.audited ?? false,
		rev,
		updatedAt: new Date(),
	};
	await collections.scheduleStepRestores.replaceOne({ _id: id }, next, { upsert: true });

	const mine = { _id: id, rev };
	const write = async (fields: Partial<ScheduleStepRestore>) => {
		await collections.scheduleStepRestores.updateOne(mine, { $set: fields });
	};
	return {
		session,
		pending: {
			async applied() {
				try {
					const { session: after } = await link.sessionGet({ sessionId: next.sessionId });
					await write({ set: stateOf(after) });
				} catch {
					// What was asked for stays as the comparison.
				}
			},
			audited: () => write({ audited: true }),
			sent: () => write({ sentAt: new Date() }),
			async failed() {
				const held = await collections.scheduleStepRestores.findOne(mine);
				if (held) await restore(held, new Date());
			},
		},
	};
}
