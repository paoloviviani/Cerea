/**
 * Agent auto-approval (ADR 0107, reshaped by ADR 0109): who answers a machine's permission asks
 * while a session is on Auto, what each user still chooses (the reviewer's model, threshold and
 * policy text, and how new sessions begin) and the log of what the reviewer did. The administrator only switches the
 * reviewer on for the deployment.
 */
import type { PermissionClass, PermissionStep } from "#lib/types/machineProtocol.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** What happens to a class in Auto: it runs with no card, a decision-model reviewer answers the
 * card, or the user does. `rules` (Secret rules, C175, ADR 0107 amendment) belongs to outside
 * access only: everything runs, reading any file included, and a card (the user's) comes only when
 * a secret would leave the computer. */
export type ReviewAnswerer = "run" | "reviewer" | "you" | "rules";

/** The one class that accepts `rules`. */
export const SECRET_RULES_CLASS: PermissionClass = "outside";

/**
 * Auto's one policy: who answers each kind of request. It has no choices per kind; the only thing
 * that changes it is whether there is an approval model for this user and this computer (the
 * deployment's switches on, a model chosen, the computer not set to never use it).
 */
export function autoPolicy(hasModel: boolean): Record<PermissionClass, ReviewAnswerer> {
	const judged: ReviewAnswerer = hasModel ? "reviewer" : "you";
	return {
		edit: "run",
		command: judged,
		web: "run",
		outside: hasModel ? "reviewer" : "rules",
		secrets: judged,
		agents: "run",
		tools: "run",
		loop: "you",
	};
}

export const THRESHOLD_MIN = 0.5;
export const THRESHOLD_MAX = 0.99;
export const THRESHOLD_DEFAULT = 0.85;
export const INSTRUCTIONS_MAX = 4000;
export const MAX_PER_HOUR_DEFAULT = 300;
export const MAX_PER_HOUR_MAX = 10_000;

/** The deployment's one switch (ADR 0109): Auto may use a reviewer here. The other fields of the
 * stored document are the earlier deployment-level settings, kept only to seed each user's own on
 * first read. */
export interface AgentReviewDeployment {
	enabled: boolean;
}

export interface AgentReviewSettings {
	/** An approval model is on for the user: exactly when `decisionModelId` is set. For the
	 * deployment's old document it is the administrator's switch instead. */
	enabled: boolean;
	/** A gateway model of `kind: decision`; null while none is chosen. */
	decisionModelId: string | null;
	/** The model's probability at or above which an action runs (`THRESHOLD_MIN` to `THRESHOLD_MAX`). */
	threshold: number;
	/** The user's own policy text; "" is the default one, which follows its updates. */
	instructions: string;
	maxPerHourPerMachine: number;
	/** "Begin in" for every new coding session (ADR 0106, 2026-12-14): from the Agents panel, a chat
	 * or a woken chat turn. The model never chooses it. Plan ("deny"), Ask, Auto or Allow; anything
	 * else reads as Ask. */
	sessionStartStep: PermissionStep;
	/** "Model" for every new coding session: a gateway model id, or null for the computer's default. */
	sessionStartModel: string | null;
	updatedAt?: Date;
	/** The deployment's document only: "Allow models outside Pystino" (ADR 0180). */
	ownModels?: boolean;
	/** Earlier deployment-level documents carried this; nothing reads it any more. */
	testedFingerprint?: string | null;
}

/** One user's settings (collection `agentReviewUserSettings`, one per user). */
export type UserAgentReviewSettings = Omit<
	AgentReviewSettings,
	"testedFingerprint" | "ownModels"
> & {
	_id?: import("mongodb").ObjectId;
	userId: OwnerKey;
};

/** `read-only`: allowed by rule (a plain read), no model involved. */
export type ReviewOutcome = "allowed" | "escalated" | "error" | "read-only";

/** One decision of the reviewer. Kept 90 days. Never the full command: a capped summary. */
export interface AgentReviewLogEntry {
	_id?: import("mongodb").ObjectId;
	time: Date;
	userId: OwnerKey;
	deviceId: string;
	/** The machine's name as the user sees it. */
	machine: string;
	sessionId: string;
	class: PermissionClass;
	/** The command or path, capped at SUMMARY_MAX characters. */
	summary: string;
	probability: number | null;
	outcome: ReviewOutcome;
	reason: string;
	/** Whether the answer was sent to the machine and accepted. */
	applied: boolean;
	modelId: string;
}

export const SUMMARY_MAX = 300;
