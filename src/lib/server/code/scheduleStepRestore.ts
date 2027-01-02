/**
 * A scheduled run on a reused session changes the session's permission step and agent mode. This
 * keeps what they were and puts them back when the run ends: when the session goes idle
 * (`push/watch.ts`), at once when the run fails before its prompt went, and by a pass in the
 * scheduler's tick for what neither of those saw (an offline computer, a restart, a background
 * command). What the user changes in the meantime stands, each half on its own.
 *
 * A run preparing its session, a restore and a choice of the user's take one lock per session
 * (`migrations/lock.ts`, so it holds across instances).
 */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import { acquireLock, releaseLock } from "#lib/migrations/lock.ts";
import { busyReason } from "#lib/server/code/agentSessions.ts";
import { recordCodeAuditRow } from "#lib/server/code/audit.ts";
import { isMachineOnline, MachineLink } from "#lib/server/code/machines.ts";
import { recordedStep } from "#lib/server/code/relay/policy.ts";
import { isListingIncomplete } from "#lib/server/code/sessionRemoval.ts";
import { ownerFilterValue, userIdOfOwner, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import {
	OpError,
	stepOf,
	type PermissionMode,
	type PermissionStep,
	type Session,
} from "#lib/types/machineProtocol.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { ScheduleStepRestore, SessionStepState } from "#lib/types/ScheduleStepRestore.ts";

/** How long after its prompt went a run's session is left to the session's own end. */
const SETTLE_MS = 30_000;
/** A run that never sent its prompt is taken as interrupted after this. */
const INTERRUPTED_MS = 5 * 60_000;

/** How long to wait for a session's lock. Mutable so a spec can keep it short. */
export const restoreTiming = { runWaitMs: 30_000, userWaitMs: 3_000, pollMs: 100 };

const RANK: Record<PermissionStep, number> = { deny: 0, ask: 1, auto: 2, allow: 3 };

export function permissionOf(session: Session): SessionStepState {
	return {
		// A computer without the selector starts every session on Ask.
		permissionMode: session.permissionMode ?? "ask",
		...(session.autoClasses ? { autoClasses: session.autoClasses } : {}),
	};
}

export const stepIn = (state: SessionStepState): PermissionStep =>
	stepOf(state.permissionMode, state.autoClasses) ?? "ask";

async function sessionFilter(userId: OwnerKey, deviceId: string, sessionId: string) {
	return { userId: await ownerFilterValue(userId), deviceId, sessionId };
}

/** The session's lock, waited for up to `waitMs`; null when somebody else keeps it. */
async function lockSession(
	deviceId: string,
	sessionId: string,
	waitMs: number
): Promise<(() => Promise<void>) | null> {
	const key = `scheduleStep:${deviceId}:${sessionId}`;
	const until = Date.now() + waitMs;
	for (;;) {
		const id = await acquireLock(key);
		if (id) return () => releaseLock(key, id);
		if (Date.now() >= until) return null;
		await new Promise((resolve) => setTimeout(resolve, restoreTiming.pollMs));
	}
}

/** It is a new session under an old id: nothing of the earlier one's is put back. */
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

/** The permission a session is to get back, while a scheduled run has it on another. */
export async function stepToComeBack(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string
): Promise<PermissionMode | null> {
	const row = await collections.scheduleStepRestores.findOne(
		await sessionFilter(userId, deviceId, sessionId)
	);
	return row?.step?.before.permissionMode ?? null;
}

/** Stores the halves that are left; a row with neither goes. */
async function keep(row: ScheduleStepRestore): Promise<ScheduleStepRestore | null> {
	const filter = { _id: row._id };
	if (!row.step && !row.mode) {
		await collections.scheduleStepRestores.deleteOne(filter);
		return null;
	}
	await collections.scheduleStepRestores.replaceOne(filter, row);
	return row;
}

/** Cerea's record from before the run, written again once the run's step is over. */
async function recordAgain(row: ScheduleStepRestore): Promise<void> {
	if (!row.step?.audited) return;
	const userId = await userIdOfOwner(row.userId);
	if (!userId) return;
	// With nothing recorded before, Ask: a relayed call still gets its card.
	const recorded = row.step.recorded ?? "ask";
	await recordCodeAuditRow(userId, {
		action: "permission.mode",
		deviceId: row.deviceId,
		sessionId: row.sessionId,
		mode: recorded === "plan" ? "deny" : recorded,
		scheduleId: row.scheduleId,
		outcome: "sent",
	});
}

/** Gives up what the computer no longer has as a run left it: that was the user's doing. */
async function reconcile(
	row: ScheduleStepRestore,
	session: Session
): Promise<ScheduleStepRestore | null> {
	if (session.createdAt !== row.born) {
		await collections.scheduleStepRestores.deleteOne({ _id: row._id });
		return null;
	}
	const next = { ...row };
	const step = stepIn(permissionOf(session));
	if (next.step && step !== stepIn(next.step.set) && step !== stepIn(next.step.before)) {
		await recordAgain(next);
		delete next.step;
	}
	if (next.mode && session.modeId !== next.mode.set && session.modeId !== next.mode.before) {
		delete next.mode;
	}
	return next.step === row.step && next.mode === row.mode ? row : keep(next);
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

export async function setPermission(
	link: MachineLink,
	sessionId: string,
	state: SessionStepState
): Promise<void> {
	try {
		await link.sessionSetPermissionMode({
			sessionId,
			mode: state.permissionMode,
			...(state.autoClasses ? { autoClasses: state.autoClasses } : {}),
		});
	} catch (err) {
		const unsupported = err instanceof OpError && err.code === "unsupported";
		if (!(unsupported && state.permissionMode === "ask")) throw err;
	}
}

/**
 * Puts one session back, with its lock held. Anything that cannot be told or done now keeps its
 * half of the row; a mode the computer refuses for good is given up.
 */
async function restoreLocked(found: ScheduleStepRestore): Promise<void> {
	const link = new MachineLink(found.deviceId);
	let session = await readSession(link, found.sessionId);
	if (!session) {
		await collections.scheduleStepRestores.deleteOne({ _id: found._id });
		return;
	}
	if (busyReason(session)) return;
	const row = await reconcile(found, session);
	if (!row) return;
	// The user may choose while this runs: asked again before every change.
	const stands = async () =>
		(await collections.scheduleStepRestores.countDocuments(
			{ _id: row._id, rev: row.rev },
			{ limit: 1 }
		)) > 0;
	const had = permissionOf(session);
	const wanted = row.step?.before ?? had;
	let stepFailed: unknown;
	let modeFailed: unknown;
	// Tightening goes first, so that nothing below leaves the looser step on.
	if (RANK[stepIn(wanted)] < RANK[stepIn(had)]) {
		if (!(await stands())) return;
		await setPermission(link, session.id, wanted).catch((err) => (stepFailed = err));
	}
	let mode = row.mode;
	if (mode && session.modeId !== mode.before) {
		if (!(await stands())) return;
		try {
			await link.sessionSetMode({ sessionId: session.id, modeId: mode.before });
		} catch (err) {
			if (!(err instanceof OpError) || err.code === "unavailable") modeFailed = err;
			else {
				logger.warn({ err: String(err) }, "schedule: the session's earlier mode is gone");
				mode = undefined;
			}
		}
	}
	// A change of mode can move the step (galopin lifts Plan to Ask): read again, step last.
	session = (await link.sessionGet({ sessionId: session.id })).session;
	const now = stepIn(permissionOf(session));
	const off = row.step ? now !== stepIn(wanted) : RANK[now] > RANK[stepIn(had)];
	if (off) {
		if (!(await stands())) return;
		await setPermission(link, session.id, wanted);
		stepFailed = undefined;
	}
	if (!(await stands())) return;
	const failed = stepFailed ?? modeFailed;
	if (failed) {
		if (!mode && row.mode) await keep({ ...row, mode });
		throw failed;
	}
	const { deletedCount } = await collections.scheduleStepRestores.deleteOne({
		_id: row._id,
		rev: row.rev,
	});
	if (deletedCount) await recordAgain(row);
}

/** Restores the session's row if `due` says so and nobody else is at the session. Never throws. */
async function restore(
	deviceId: string,
	sessionId: string,
	filter: object,
	due: (row: ScheduleStepRestore) => boolean
): Promise<void> {
	if (!isMachineOnline(deviceId)) return;
	try {
		const unlock = await lockSession(deviceId, sessionId, 0);
		if (!unlock) return;
		try {
			const row = await collections.scheduleStepRestores.findOne(filter);
			if (row && due(row)) await restoreLocked(row);
		} finally {
			await unlock();
		}
	} catch (err) {
		logger.warn({ err: String(err), deviceId }, "schedule: could not put a session's step back");
	}
}

/** Whether a run is done preparing: its prompt went, or it never will. */
const due = (row: ScheduleStepRestore, now: Date, settle = 0) =>
	row.sentAt
		? now.getTime() - row.sentAt.getTime() >= settle
		: now.getTime() - row.updatedAt.getTime() > INTERRUPTED_MS;

/** A session ended: put it back, if a scheduled run changed it. Never throws. */
export async function restoreScheduleStep(
	userId: ObjectId,
	deviceId: string,
	sessionId: string,
	now = new Date()
): Promise<void> {
	await restore(deviceId, sessionId, await sessionFilter(userId, deviceId, sessionId), (row) =>
		due(row, now)
	);
}

/** The scheduler tick's pass over what no session end put back. */
export async function restoreDueSteps(now = new Date()): Promise<void> {
	const rows = await collections.scheduleStepRestores.find().toArray();
	for (const row of rows.filter((r) => due(r, now, SETTLE_MS))) {
		await restore(row.deviceId, row.sessionId, { _id: row._id }, (r) => due(r, now, SETTLE_MS));
	}
}

/**
 * The user's own choice of a session's step or mode, around the call that applies it. It wins over
 * what a run had to put back: the half it took effect on is given up. A stricter step that was
 * refused or did not arrive is the one to go back to. Never fails the choice itself.
 */
export async function overRestore<T>(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string,
	choice: { step?: SessionStepState; mode?: string },
	apply: () => Promise<T>
): Promise<T> {
	const quietly = async <R>(work: () => Promise<R>): Promise<R | null> => {
		try {
			return await work();
		} catch (err) {
			logger.warn({ err: String(err), deviceId }, "schedule: a choice was not noted");
			return null;
		}
	};
	const filter = await sessionFilter(userId, deviceId, sessionId);
	const unlock = await quietly(() => lockSession(deviceId, sessionId, restoreTiming.userWaitMs));
	// A restore still going stops before its next change.
	const noted = () =>
		quietly(() =>
			collections.scheduleStepRestores.findOneAndUpdate(
				filter,
				{ $set: { rev: randomUUID() } },
				{ returnDocument: "after" }
			)
		);
	// Plan is both the mode and the step.
	const plan = choice.mode === "plan";
	const settle = async (took: boolean) => {
		const row = await noted();
		if (!row) return;
		const next = { ...row };
		if (took) {
			if (choice.step || plan) delete next.step;
			if (choice.mode !== undefined) delete next.mode;
		} else {
			const asked = choice.step ?? (plan ? { permissionMode: "deny" as const } : undefined);
			if (next.step && asked && RANK[stepIn(asked)] < RANK[stepIn(next.step.before)]) {
				const word = stepIn(asked);
				next.step = { ...next.step, before: asked, recorded: word === "deny" ? "plan" : word };
			}
		}
		await quietly(() => keep(next));
	};
	try {
		await noted();
		const result = await apply().catch(async (err) => {
			await settle(false);
			throw err;
		});
		await settle(true);
		return result;
	} finally {
		if (unlock) await quietly(unlock);
	}
}

/** A run's hold on the session it changes, until its prompt has gone. */
export interface SessionHold {
	/** The session, read with the lock held. */
	session: Session;
	/** The session as the run left it: what "untouched" means afterwards. */
	applied(): Promise<void>;
	/** The run wrote its own `permission.mode` audit row. */
	audited(): Promise<void>;
	sent(): Promise<void>;
	/** The run failed before its prompt went. */
	failed(): Promise<void>;
	/** Always, at the end of the run. */
	release(): Promise<void>;
}

/** A run that may not touch the session now, with the reason in words for its history. */
export class SessionNotReady extends Error {}

/**
 * Called before a run changes a reused session, which must not be busy. `step` and `modeId` are
 * what the run is about to set, null and absent for what it leaves alone; `audits` says it will
 * record the step as the user's.
 */
export async function holdSessionStep(input: {
	link: MachineLink;
	userId: ObjectId;
	deviceId: string;
	scheduleId: string;
	sessionId: string;
	step: PermissionStep | null;
	modeId?: string;
	audits: boolean;
}): Promise<SessionHold> {
	const { link, userId, deviceId, scheduleId, sessionId, step, modeId, audits } = input;
	const unlock = await lockSession(deviceId, sessionId, restoreTiming.runWaitMs);
	if (!unlock) {
		throw new SessionNotReady("The session's permission setting was being changed.");
	}
	try {
		const filter = await sessionFilter(userId, deviceId, sessionId);
		const read = async () => (await link.sessionGet({ sessionId })).session;
		let session = await read();
		let row = await collections.scheduleStepRestores.findOne(filter);
		if (row) row = await reconcile(row, session);
		// "The session's own" step is the one from before an earlier run, not the one it left.
		if (row?.step && step === null) {
			await restoreLocked(row).catch((err) =>
				logger.warn({ err: String(err), deviceId }, "schedule: could not restore before a run")
			);
			row = await collections.scheduleStepRestores.findOne(filter);
			if (row?.step) {
				throw new SessionNotReady(
					"The permission setting an earlier run left on this session could not be put back yet."
				);
			}
			session = await read();
		}

		const had = permissionOf(session);
		const wanted = step ?? stepIn(had);
		const set: SessionStepState = {
			permissionMode: wanted === "auto" ? "ask" : wanted,
			...(wanted === "auto" ? { autoClasses: had.autoClasses ?? {} } : {}),
		};
		const recorded = row?.step ? row.step.recorded : await recordedStep(userId, deviceId, session);
		// Also when only the record changes: it has to be what it was again afterwards.
		const stepHalf =
			row?.step ||
			wanted !== stepIn(had) ||
			(audits && recorded !== (wanted === "deny" ? "plan" : wanted))
				? {
						before: row?.step?.before ?? had,
						set,
						recorded,
						audited: row?.step?.audited ?? false,
					}
				: undefined;
		const wantedMode = modeId ?? session.modeId;
		const modeBefore = row?.mode?.before ?? session.modeId;
		const modeHalf =
			modeBefore && wantedMode && (row?.mode || wantedMode !== session.modeId)
				? { before: modeBefore, set: wantedMode }
				: undefined;

		const _id = row?._id ?? new ObjectId();
		if (stepHalf || modeHalf) {
			await collections.scheduleStepRestores.replaceOne(
				{ _id },
				{
					userId: await writeOwnerKey(userId),
					deviceId,
					sessionId,
					scheduleId,
					born: session.createdAt,
					...(stepHalf ? { step: stepHalf } : {}),
					...(modeHalf ? { mode: modeHalf } : {}),
					rev: randomUUID(),
					updatedAt: new Date(),
				},
				{ upsert: true }
			);
		}
		// A half the user has since given up is not brought back by these.
		const write = async (where: object, fields: object) => {
			await collections.scheduleStepRestores.updateOne({ _id, ...where }, { $set: fields });
		};
		return {
			session,
			async applied() {
				try {
					const after = await read();
					await write({ step: { $exists: true } }, { "step.set": permissionOf(after) });
					if (after.modeId) {
						await write({ mode: { $exists: true } }, { "mode.set": after.modeId });
					}
				} catch {
					// What was asked for stays as the comparison.
				}
			},
			audited: () => write({ step: { $exists: true } }, { "step.audited": true }),
			sent: () => write({}, { sentAt: new Date() }),
			async failed() {
				try {
					const held = await collections.scheduleStepRestores.findOne({ _id });
					if (held && isMachineOnline(deviceId)) await restoreLocked(held);
				} catch (err) {
					logger.warn({ err: String(err), deviceId }, "schedule: could not restore a failed run");
				}
			},
			release: unlock,
		};
	} catch (err) {
		await unlock();
		throw err;
	}
}
