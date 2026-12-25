import type { ObjectId } from "mongodb";
import type { Timestamps } from "./Timestamps";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/**
 * Scheduled actions: something Cerea does for a person on a timetable.
 *
 * The record is **kind-agnostic**. `kind` names the executor that knows what a
 * run means (`server/schedules/executors.ts`), and `target` is that
 * executor's own business — the core never looks inside it. Only `"agent"`
 * exists today: a prompt sent to a coding session on one of the person's
 * paired machines. `"chat"` posts the prompt into a conversation (or a new one
 * each time) and runs a server-side turn (`schedules/chatScheduleExecutor.ts`).
 *
 * **Owner-only.** A row belongs to `userId` (the /code panel has no anonymous
 * sessions, like `codeDevices`), is erased with the account and moved on a
 * merge (`identity/userKeyedCollections.ts`).
 */

export const SCHEDULE_KINDS = ["agent", "chat"] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export const MAX_NAME_LENGTH = 80;
export const MAX_PROMPT_LENGTH = 8000;
/** The most runs a stopping criterion may ask for. */
export const MAX_OCCURRENCES = 100_000;

/** What a person picks. `hours` is "every N hours", anchored on `anchorAt`;
 * the rest are wall-clock in the schedule's timezone, DST-correct. */
export type Recurrence =
	| { type: "hours"; every: number }
	| { type: "daily"; at: string }
	| { type: "weekdays"; at: string }
	| { type: "weekly"; day: number; at: string }
	| { type: "cron"; expr: string };

export type ScheduleRunStatus =
	| "sent"
	| "skipped-still-running"
	| "skipped-no-access"
	| "missed-offline"
	| "missed-downtime"
	| "failed";

export const SCHEDULE_RUN_STATUSES: ScheduleRunStatus[] = [
	"sent",
	"skipped-still-running",
	"skipped-no-access",
	"missed-offline",
	"missed-downtime",
	"failed",
];

/** Who made a schedule. Absent on a row = a person (every row before agents
 * could). An agent's schedule names the coding session that created it, so
 * the list can link back to it. */
export type ScheduleCreator =
	| { kind: "person" }
	| {
			/** The chat assistant proposed it and the person confirmed on the approval card. */
			kind: "chat";
			conversationId: string;
			/** The conversation's title when it made the schedule. */
			title: string;
			/** The schedule whose run made this one; absent when no scheduled run did. */
			byRunOf?: string;
	  }
	| {
			kind: "agent";
			deviceId: string;
			workspaceId: string;
			sessionId: string;
			/** The session's title when it made the schedule. */
			title: string;
			/** The schedule whose run made this one; absent when no scheduled run did. */
			byRunOf?: string;
	  };

/** Who wrote the text of a schedule's prompt (ADR 0156): a person, the chat assistant, or a coding agent. */
export type PromptAuthor = "person" | "chat" | "agent";

export interface Schedule extends Timestamps {
	_id: ObjectId;
	userId: OwnerKey;
	kind: ScheduleKind;
	name: string;
	/** Kind-specific and opaque to the core; shaped and checked by the executor. */
	target: Record<string, unknown>;
	prompt: string;
	recurrence: Recurrence;
	/** IANA zone the recurrence is read in. */
	timezone: string;
	/** The instant "every N hours" counts from. */
	anchorAt: Date;
	enabled: boolean;
	/** Why the core or an executor switched it off (never set by the person). */
	disabledReason?: string;
	/** Null once the schedule is disabled. */
	nextRunAt: Date | null;
	lastRunAt?: Date;
	lastStatus?: ScheduleRunStatus;
	/** Consecutive `failed` runs; three disable the schedule. */
	consecutiveFailures: number;
	/** Stop after this many scheduled fires; absent = run for ever. */
	maxOccurrences?: number;
	/** How many scheduled fires have happened; absent on old rows reads as 0. */
	firedCount: number;
	/** The claim: while in the future another instance leaves the schedule alone. */
	leaseUntil?: Date | null;
	leaseOwner?: string | null;
	createdBy?: ScheduleCreator;
	/**
	 * Who wrote the current text of `prompt`, stamped on every create and every update that changes
	 * it (ADR 0156). Only `person` makes it the user's own words to the reviewer. Absent on rows
	 * written before the field existed: read it with `promptIsPersons` (`schedules/promptAuthor.ts`).
	 */
	promptWrittenBy?: PromptAuthor;
	/**
	 * One extra run a run of this schedule planned (`schedules/again.ts`). `nextRunAt` is the earlier
	 * of this and the timetable's next occurrence.
	 */
	again?: PlannedRun;
	/** Extra runs since the timetable last fired or the user edited it; absent reads as 0. */
	extraRuns?: number;
}

export interface PlannedRun {
	at: Date;
	/** Written by the run that planned it, for the run it plans. */
	note?: string;
}

export type ScheduleRunTrigger = "schedule" | "manual" | "again";

/** The result link of a run: where the executor put its output. */
export interface ScheduleRunResult {
	/** What `kind` it points into, e.g. "agent-session" or "chat" (ids: conversationId). */
	type: string;
	/** Executor-defined ids (agent: deviceId, workspaceId, sessionId). */
	ids: Record<string, string>;
	label?: string;
}

/** One row per occurrence considered, fired or not: the audit record. */
export interface ScheduleRun {
	_id: ObjectId;
	scheduleId: ObjectId;
	userId: OwnerKey;
	kind: ScheduleKind;
	/** The occurrence this run stands for (the instant it was due). */
	scheduledFor: Date;
	firedAt: Date;
	status: ScheduleRunStatus;
	trigger: ScheduleRunTrigger;
	detail?: string;
	result?: ScheduleRunResult;
	/** A snapshot of the schedule's name at the time (it can be renamed or deleted later). */
	scheduleName: string;
}

/** What the API sends the browser. */
export interface ScheduleView {
	id: string;
	kind: ScheduleKind;
	name: string;
	target: Record<string, unknown>;
	/** "machine › workspace › (new session | session title)", from the executor. */
	targetLabel: string;
	prompt: string;
	recurrence: Recurrence;
	timezone: string;
	enabled: boolean;
	disabledReason?: string;
	/** A warning on an enabled schedule that cannot run now (chat: background access expired); derived, gone once fixed. */
	accessIssue?: string;
	nextRunAt: Date | null;
	/** A planned extra check, if a run planned one. */
	again?: PlannedRun;
	lastRunAt?: Date;
	lastStatus?: ScheduleRunStatus;
	/** The optional stopping criterion, and how far it has got. */
	maxOccurrences?: number;
	firedCount: number;
	/** Only for a schedule an assistant created; a person's has none. */
	createdBy?: Exclude<ScheduleCreator, { kind: "person" }>;
	createdAt: Date;
	updatedAt: Date;
}

export interface ScheduleRunView {
	id: string;
	scheduleId: string;
	scheduledFor: Date;
	firedAt: Date;
	status: ScheduleRunStatus;
	trigger: ScheduleRunTrigger;
	detail?: string;
	result?: ScheduleRunResult;
}

/**
 * A person's background grant: the OIDC refresh token every login writes (the newest replaces the
 * older), which browser sessions and scheduled chat runs both refresh through (`schedules/grants.ts`),
 * so a rotation by one can never leave another holding a stale copy. One per person, sealed.
 */
export interface ScheduleGrant {
	_id: ObjectId;
	userId: OwnerKey;
	/** The refresh token, sealed (`secretBox.ts`). */
	refreshSealed: string;
	/** The last access token it produced, sealed, kept until shortly before it ends. */
	accessSealed?: string;
	accessExpiresAt?: Date;
	/** What the IdP says was granted. */
	scope?: string;
	/**
	 * Whether scheduled chats may use it. The grant is also the sessions' refresh credential, so
	 * stopping background access only switches this off (and it comes back on with a new login or
	 * when a chat schedule is turned on); the token itself is dropped only when it is refused, or
	 * the account goes.
	 */
	scheduleUse?: boolean;
	/**
	 * Random, minted when the grant is made and kept while it stays. An app sign-in copies it, so it
	 * stops working when its grant is gone even if a later login makes another. Older rows have none.
	 */
	generation?: string;
	/** How long the cached access token lives, to size the refresh leeway for short-lived IdP tokens. */
	accessLifetimeMs?: number;
	/** The IdP's subject the login authenticated, and when that login happened (the newest login's token is the one kept). */
	sub?: string;
	issuedAt: Date;
	createdAt: Date;
	updatedAt: Date;
}

/** The count behind the per-user schedule cap (`server/schedules/slots.ts`). */
export interface ScheduleCount {
	_id: OwnerKey; // the user
	count: number;
	movedAt?: Date; // last claim or release; the self-heal waits for it to be old
}
