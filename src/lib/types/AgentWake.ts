import type { ObjectId } from "mongodb";
import type { OwnerKey } from "./OwnerKey";
import type { Timestamps } from "./Timestamps";

/** Automatic wakes (turns) a chat gets per hour from its sessions ending; past it an end only notifies. */
export const WAKE_MAX_PER_HOUR = 20;

/**
 * The chats of a coding-agent session (ADR 0106 amendment): `conversationId`, the chat that
 * started or last prompted it, and `startedIn`, the chat that started it. One row per
 * (user, machine, session); `agent_start` and `agent_send` write it. A later prompt from another
 * chat takes over `conversationId`, never `startedIn`. Owner-keyed: a session of another user
 * never matches. Expires 30 days after its last prompt.
 */
export interface AgentSessionChat extends Timestamps {
	_id: ObjectId;
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	/** The chat that started or last prompted it: the one woken when it ends, that may stop it, and
	 * that the reviewer and the file list (`artifactsList`) go by. */
	conversationId: ObjectId;
	/** The chat that started it, the only one the sidebar files it under
	 * (`/api/v3/agents/conversations`). Null: no chat did, or it is not known. Absent only on rows
	 * made before the field, until the migration or the next prompt fills it. */
	startedIn?: ObjectId | null;
	/** The title and names the chat knew the session by when it was started (never the machine's later renames). */
	title: string;
	machine: string;
	workspaceId: string;
	workspace: string;
	/** The `sessionId` of the app whose reply last prompted it (ADR 0169). Absent when the web did since. */
	appSession?: string;
	/** The chat stopped the session: its end wakes nothing, but the session is still this chat's.
	 * Cleared by the next prompt from a chat. */
	stopped?: boolean;
}

export type WakeOutcome = "ended" | "failed";

/** One session that ended, as the woken turn's header names it. */
export interface WakeSession {
	deviceId: string;
	workspaceId: string;
	sessionId: string;
	title: string;
	machine: string;
	workspace: string;
	outcome: WakeOutcome;
	/** Commands the session left running in the background on purpose, read when the wake runs. */
	commandsLeft?: number;
	/** As on `AgentSessionChat`: the app the turn is held to. */
	appSession?: string;
}

/** One background task that ended (ADR 0143), as the woken turn's header names it. */
export interface WakeTask {
	taskId: string;
	title: string;
	outcome: "done" | "failed" | "needs_user" | "interrupted";
	/** The assistant message the task was started in: the wake goes to the branch that holds it. */
	originMessageId?: string;
	/** As on the task: the app the turn is held to. */
	appSession?: string;
}

/**
 * A pending pick-up of a chat: the small persisted queue behind the wake. `queued` rows wait for
 * `dueAt` (the debounce, and the wait for a running turn); a runner claims one by taking its lease
 * (`running`), so no two instances run the same wake and a crash leaves a row whose lease expires
 * and is claimed again. `done` rows are the record the hourly cap counts (`ranAt`), kept two days.
 */
export interface ChatWake extends Timestamps {
	_id: ObjectId;
	userId: OwnerKey;
	conversationId: ObjectId;
	sessions: WakeSession[];
	/** Background tasks that ended, joined into the same wake as sessions. Absent on rows made before tasks. */
	tasks?: WakeTask[];
	state: "queued" | "running" | "done";
	/** When a queued row may run: the last session's end plus the debounce, pushed back while a turn runs. */
	dueAt: Date;
	leaseUntil?: Date | null;
	leaseOwner?: string | null;
	attempts: number;
	/**
	 * How it ended: `turn` (a turn was run), `capped` (the hourly cap), `no-access` (no background
	 * grant), `switched-off`, `nothing` (every session was already going on again) or `gone` (the chat).
	 */
	result?: "turn" | "capped" | "no-access" | "switched-off" | "nothing" | "gone" | "failed";
	/** When a turn was started for it: the cap counts these. */
	ranAt?: Date;
}
