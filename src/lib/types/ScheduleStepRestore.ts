import type { ObjectId } from "mongodb";
import type { AutoClasses, PermissionMode } from "#lib/types/machineProtocol.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** A session's permission step and agent mode, as its computer reports them. */
export interface SessionStepState {
	permissionMode: PermissionMode;
	/** With `ask`: Auto. */
	autoClasses?: AutoClasses;
	modeId?: string;
}

/**
 * What a scheduled run changed on a reused session, so that it can be put back when the run ends
 * (`server/code/scheduleStepRestore.ts`). At most one per session; expires after 90 days.
 */
export interface ScheduleStepRestore {
	_id: ObjectId;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	scheduleId: string;
	/** The session before the first run that changed it. */
	before: SessionStepState;
	/** What the newest run left it on. */
	set: SessionStepState;
	/** The step Cerea had recorded for the session before (`code/relay/policy.ts`). */
	recorded: "plan" | "ask" | "auto" | "allow" | null;
	/** A run wrote its own `permission.mode` audit row, so the earlier one is written again after. */
	audited: boolean;
	/** New at every write: a restore in progress stops when it changed. */
	rev: string;
	/** When the run's prompt was sent; absent while it is being prepared. */
	sentAt?: Date;
	/** One instance is restoring it. */
	claimedUntil?: Date;
	updatedAt: Date;
}
