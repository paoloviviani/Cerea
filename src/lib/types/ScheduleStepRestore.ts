import type { ObjectId } from "mongodb";
import type { AutoClasses, PermissionMode } from "#lib/types/machineProtocol.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** A session's permission step, as its computer reports it. */
export interface SessionStepState {
	permissionMode: PermissionMode;
	/** With `ask`: Auto. */
	autoClasses?: AutoClasses;
}

/**
 * What a scheduled run changed on a reused session, so that it can be put back when the run ends
 * (`server/code/scheduleStepRestore.ts`). The permission step and the agent mode are two halves,
 * each put back or given up on its own. At most one per session; expires after 90 days.
 */
export interface ScheduleStepRestore {
	_id: ObjectId;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	scheduleId: string;
	/** The session's `createdAt`: an engine may give a deleted session's id to a new one. */
	born: string;
	step?: {
		/** Before the first run that changed it. */
		before: SessionStepState;
		/** What the newest run left it on. */
		set: SessionStepState;
		/** The step Cerea had recorded for the session before (`code/relay/policy.ts`). */
		recorded: "plan" | "ask" | "auto" | "allow" | null;
		/** A run wrote its own `permission.mode` audit row, so an earlier one is written after. */
		audited: boolean;
	};
	mode?: { before: string; set: string };
	/** New at every write by a run or the user: a restore in progress stops when it changed. */
	rev: string;
	/** When the run's prompt was sent; absent while it is being prepared. */
	sentAt?: Date;
	updatedAt: Date;
}
