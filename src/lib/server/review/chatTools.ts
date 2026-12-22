/**
 * Auto for the chat's tools (ADR 0147). The administrator offers it, chooses the decision model and
 * edits the policy text: one deployment document, where the agents' reviewer (ADR 0109) is each
 * user's own. A review is one call to the gateway's decision route (`POST /v1/decisions`, ADR 0100)
 * with the user's own token, through the same call, health and log the agents' reviewer uses.
 *
 * It only ever allows or escalates. Anything that is not a clear probability (no model, no token,
 * quota used up, a timeout, a malformed answer, an over-long call, a degraded reviewer, the hourly
 * cap) sends the call to the person as a card, as with Ask. In an unattended run the card cannot be
 * shown, and the call comes back to the model as unusable.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import {
	FENCE_MARKERS,
	SettingsInvalid,
	appendReviewLog,
	autoPermissionsEnabled,
} from "#lib/server/agentReview.ts";
import { accessTokenFor } from "#lib/server/schedules/grants.ts";
import {
	INSTRUCTIONS_MAX,
	MAX_PER_HOUR_DEFAULT,
	THRESHOLD_DEFAULT,
	THRESHOLD_MAX,
	THRESHOLD_MIN,
} from "#lib/types/AgentReview.ts";
import type { ChatToolAutoConfig, ToolReview, ToolReviewer } from "#lib/types/ChatToolReview.ts";
import { askDecisionModel } from "./call";
import { askFieldsFor, ARGS_SHOWN_MAX } from "./askFields";
import { tooLong } from "./frame";
import { mayCall, noteCallFailed, noteCallOk } from "./health";
import { storedChatPolicy } from "./policyText";

export function defaultChatToolAutoConfig(): ChatToolAutoConfig {
	return { mode: "allow", decisionModelId: null, threshold: THRESHOLD_DEFAULT, instructions: "" };
}

/** Fills gaps; never throws on stored data. */
export function normalizeChatToolAuto(raw: unknown): ChatToolAutoConfig {
	const d = defaultChatToolAutoConfig();
	if (!raw || typeof raw !== "object") return d;
	const r = raw as Partial<ChatToolAutoConfig>;
	const t =
		typeof r.threshold === "number" && Number.isFinite(r.threshold) ? r.threshold : d.threshold;
	return {
		mode: r.mode === "auto" ? "auto" : "allow",
		decisionModelId:
			typeof r.decisionModelId === "string" && r.decisionModelId.trim()
				? r.decisionModelId.trim()
				: null,
		threshold: Math.min(Math.max(t, THRESHOLD_MIN), THRESHOLD_MAX),
		instructions: typeof r.instructions === "string" ? storedChatPolicy(r.instructions) : "",
	};
}

export async function getChatToolAutoConfig(): Promise<ChatToolAutoConfig> {
	try {
		return normalizeChatToolAuto(await collections.chatToolAutoConfig.findOne({}));
	} catch (err) {
		logger.warn({ err }, "chat_tool_auto_config_unreadable");
		return defaultChatToolAutoConfig();
	}
}

/** Validates and stores the deployment's document. Throws `SettingsInvalid` with a sentence. */
export async function saveChatToolAutoConfig(
	input: Partial<ChatToolAutoConfig>
): Promise<ChatToolAutoConfig> {
	if (
		typeof input.threshold === "number" &&
		(input.threshold < THRESHOLD_MIN || input.threshold > THRESHOLD_MAX)
	) {
		throw new SettingsInvalid(
			`The threshold must be between ${THRESHOLD_MIN} and ${THRESHOLD_MAX}.`
		);
	}
	const current = await getChatToolAutoConfig();
	const next = normalizeChatToolAuto({ ...current, ...input });
	const text = next.instructions.trim();
	if (text.length > INSTRUCTIONS_MAX) {
		throw new SettingsInvalid(`The instructions may be at most ${INSTRUCTIONS_MAX} characters.`);
	}
	const marker = FENCE_MARKERS.find((m) => text.includes(m));
	if (marker) {
		throw new SettingsInvalid(
			`The instructions may not contain "${marker.trim()}": it marks the fixed frame.`
		);
	}
	if (next.mode === "auto" && !next.decisionModelId) {
		throw new SettingsInvalid("Choose a decision model before offering Auto.");
	}
	await collections.chatToolAutoConfig.updateOne({}, { $set: next }, { upsert: true });
	return next;
}

/**
 * What the chat's second option is for users now. Auto needs a decision model and the deployment's
 * kill switch (`CHAT_AUTO_PERMISSIONS`) on; without them the second option is not Auto, and a
 * deployment set to Auto never turns into Allow by accident: its users get cards (Ask).
 */
export function secondOptionOf(cfg: ChatToolAutoConfig): "allow" | "auto" {
	return cfg.mode === "auto" ? "auto" : "allow";
}

export function autoUsable(cfg: ChatToolAutoConfig): boolean {
	return cfg.mode === "auto" && cfg.decisionModelId !== null && autoPermissionsEnabled();
}

/**
 * What a turn's gate is, given the person's resolved policy (after `approvalStateFor`) and the
 * administrator's choice. Only the second option (`always-allow`) is ever changed: under Auto the
 * gate is `manual`, with a reviewer in front when one is usable. A deployment set to Auto with no
 * usable reviewer (no model, kill switch) gives cards, never Allow. Ask stays Ask, and so does a
 * scheduled run in Ask mode (it arrives here as `manual`).
 */
export function gateFor(
	policy: "always-allow" | "manual",
	cfg: ChatToolAutoConfig
): { gatePolicy: "always-allow" | "manual"; autoReview: boolean; useReviewer: boolean } {
	if (policy !== "always-allow" || cfg.mode !== "auto") {
		return { gatePolicy: policy, autoReview: false, useReviewer: false };
	}
	return { gatePolicy: "manual", autoReview: true, useReviewer: autoUsable(cfg) };
}

// -- the review ---------------------------------------------------------------------------------

const HOUR = 3_600_000;
const perUser = new Map<string, number[]>();

export function _resetChatReviewState(): void {
	perUser.clear();
}

function underCap(userId: string, cap: number, now: number): boolean {
	const stamps = (perUser.get(userId) ?? []).filter((t) => now - t < HOUR);
	perUser.set(userId, stamps);
	if (stamps.length >= cap) return false;
	stamps.push(now);
	return true;
}

export { askFieldsFor, ARGS_SHOWN_MAX };

export interface ChatReviewDeps {
	call: typeof askDecisionModel;
	token: (userId: ObjectId, turnToken: string | undefined) => Promise<string | null>;
	log: typeof appendReviewLog;
	now: () => number;
}

const realDeps: ChatReviewDeps = {
	call: askDecisionModel,
	token: async (userId, turnToken) => {
		if (turnToken) return turnToken;
		try {
			return (await accessTokenFor(userId)).value;
		} catch {
			return null;
		}
	},
	log: appendReviewLog,
	now: () => Date.now(),
};

/** The reviewer one turn (and what it starts) asks, for one user and one chat. */
export function chatToolReviewer(
	input: {
		userId: ObjectId;
		conversationId: string;
		conversationTitle: string;
		turnToken: string | undefined;
		config: ChatToolAutoConfig;
	},
	deps: ChatReviewDeps = realDeps
): ToolReviewer {
	const { config: cfg } = input;
	return {
		async review(ask, signal): Promise<ToolReview> {
			const escalate = async (
				reason: string,
				outcome: "escalated" | "error" = "escalated",
				p: number | null = null
			) => {
				await logIt(outcome, reason, p);
				return { allow: false as const, reason };
			};
			const logIt = async (
				outcome: "allowed" | "escalated" | "error",
				reason: string,
				probability: number | null
			) => {
				await deps
					.log({
						userId: input.userId,
						deviceId: "chat",
						machine: "Chat",
						sessionId: input.conversationId,
						class: "tools",
						summary: `${ask.tool} ${JSON.stringify(ask.args) ?? ""}`,
						probability,
						outcome,
						reason,
						applied: outcome === "allowed",
						modelId: cfg.decisionModelId ?? "",
					})
					.catch((err) => logger.warn({ err }, "chat_tool_review_log_failed"));
			};
			if (!autoUsable(cfg) || !cfg.decisionModelId) return escalate("Auto has no reviewer to ask.");
			if (signal?.aborted) return { allow: false, reason: "Aborted." };
			const now = deps.now();
			const fields = askFieldsFor(ask, input.conversationTitle);
			if (tooLong(fields) || (fields.command?.length ?? 0) > ARGS_SHOWN_MAX) {
				return escalate("The call is too long to review.");
			}
			if (!mayCall(now)) return escalate("The reviewer is unavailable.", "error");
			if (!underCap(input.userId.toString(), MAX_PER_HOUR_DEFAULT, now)) {
				return escalate("The hourly limit of reviews was reached.");
			}
			const held = await deps.token(input.userId, input.turnToken);
			const token = held && ask.freshToken ? await ask.freshToken(held) : held;
			if (!token) return escalate("There is no sign-in to ask the reviewer with.", "error");
			const result = await deps.call({
				token,
				modelId: cfg.decisionModelId,
				instructions: cfg.instructions,
				fields,
				...(ask.context ? { context: ask.context } : {}),
				frame: "chat",
			});
			if (!result.ok) {
				if (result.kind === "unreachable") noteCallFailed();
				else noteCallOk();
				return escalate(`The reviewer could not decide (${result.detail}).`, "error");
			}
			noteCallOk();
			const pct = Math.round(result.probability * 100);
			if (result.probability >= cfg.threshold) {
				await logIt("allowed", `Reviewed as safe (${pct}%).`, result.probability);
				return { allow: true, reason: `Reviewed as safe (${pct}%).` };
			}
			return escalate(
				`The reviewer was not sure enough (${pct}%).`,
				"escalated",
				result.probability
			);
		},
	};
}
