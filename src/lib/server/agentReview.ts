/**
 * Agent auto-approval, server side (ADR 0107, reshaped by ADR 0109): each user's own settings, the
 * administrator's one switch, Auto's one policy, the review log and the deployment kill switch. The
 * review service (routing, the model call) builds on these.
 *
 * `CHAT_AUTO_PERMISSIONS` is the **kill switch**, shaped like `CHAT_SCHEDULES_ENABLED`: on unless
 * exactly "false". On by default because it grants nothing by itself: the reviewer runs only when the
 * administrator's switch is on and the user chose a decision model.
 * Off: no reviewer runs and Auto's cards come to the user.
 */
import { FENCE_MARKERS, storedPolicy } from "#lib/server/review/policyText.ts";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import {
	autoPolicy,
	INSTRUCTIONS_MAX,
	MAX_PER_HOUR_DEFAULT,
	MAX_PER_HOUR_MAX,
	SECRET_RULES_CLASS,
	SUMMARY_MAX,
	THRESHOLD_DEFAULT,
	THRESHOLD_MAX,
	THRESHOLD_MIN,
	type AgentReviewLogEntry,
	type AgentReviewSettings,
	type ReviewAnswerer,
	type ReviewOutcome,
} from "#lib/types/AgentReview.ts";
import type { AutoClasses } from "#lib/types/machineProtocol.ts";
import { probeDecisionModels } from "#lib/server/agentReviewModels.ts";
import { reviewerDegraded, routeKey } from "#lib/server/review/health.ts";
import {
	PERMISSION_CLASSES,
	PERMISSION_STEPS,
	type PermissionClass,
	type PermissionStep,
} from "#lib/types/machineProtocol.ts";
import { appConfig } from "#lib/server/appConfig.ts";
import { ownerFilterValue, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { findOwnedRow, writeOwnedRow } from "#lib/server/identity/ownedRow.ts";

export const REVIEW_LOG_TTL_SECONDS = 90 * 24 * 60 * 60;

export function autoPermissionsEnabled(): boolean {
	return appConfig.CHAT_AUTO_PERMISSIONS;
}

/** The fixed frame's markers: refused inside the editable text so it cannot close or reopen the frame. */
export { FENCE_MARKERS };

export class SettingsInvalid extends Error {}

export function defaultSettings(): AgentReviewSettings {
	return {
		enabled: false,
		decisionModelId: null,
		threshold: THRESHOLD_DEFAULT,
		instructions: "",
		maxPerHourPerMachine: MAX_PER_HOUR_DEFAULT,
		sessionStartStep: "ask",
		sessionStartModel: null,
	};
}

/**
 * Fills gaps; never throws on stored data. A model counts only where the stored document also says
 * it is on: a user who had switched their reviewer off keeps it off. A stored threshold is kept
 * within its limits. Choices per kind of action, which an older document may hold, are not read.
 */
export function normalize(
	raw: Partial<AgentReviewSettings> | null | undefined
): AgentReviewSettings {
	const d = defaultSettings();
	if (!raw) return d;
	const cap =
		typeof raw.maxPerHourPerMachine === "number" && raw.maxPerHourPerMachine >= 1
			? Math.min(Math.floor(raw.maxPerHourPerMachine), MAX_PER_HOUR_MAX)
			: d.maxPerHourPerMachine;
	const t =
		typeof raw.threshold === "number" && Number.isFinite(raw.threshold)
			? raw.threshold
			: d.threshold;
	const model =
		raw.enabled === true && typeof raw.decisionModelId === "string"
			? raw.decisionModelId.trim() || null
			: null;
	return {
		enabled: model !== null,
		decisionModelId: model,
		threshold: Math.min(Math.max(t, THRESHOLD_MIN), THRESHOLD_MAX),
		instructions: typeof raw.instructions === "string" ? storedPolicy(raw.instructions) : "",
		maxPerHourPerMachine: cap,
		// A stored value that is not a step reads as Ask.
		sessionStartStep: PERMISSION_STEPS.includes(raw.sessionStartStep as PermissionStep)
			? (raw.sessionStartStep as PermissionStep)
			: "ask",
		sessionStartModel:
			typeof raw.sessionStartModel === "string" && raw.sessionStartModel.trim()
				? raw.sessionStartModel.trim()
				: null,
		updatedAt: raw.updatedAt,
	};
}

// -- the deployment: one switch, and the earlier settings kept as the seed ----------------------

/** The administrator's switch: Auto may use a reviewer on this deployment. */
export async function getDeploymentReviewEnabled(): Promise<boolean> {
	return (await collections.agentReviewConfig.findOne({}))?.enabled === true;
}

/** Sets only the switch; the earlier settings in the document stay (they seed users). */
export async function setDeploymentReviewEnabled(enabled: boolean): Promise<void> {
	await collections.agentReviewConfig.updateOne(
		{},
		{ $set: { enabled, updatedAt: new Date() } },
		{ upsert: true }
	);
}

// -- the user's own settings ----------------------------------------------------------------

/**
 * One user's settings. First read with none: the deployment's earlier settings are copied in as
 * the user's own (copy-on-read, never a bulk migration). A model is copied only while the earlier
 * document is on; with nothing to copy the defaults are returned and nothing is stored until the
 * user saves.
 */
export async function getUserReviewSettings(userId: ObjectId): Promise<AgentReviewSettings> {
	const row = await findOwnedRow(collections.agentReviewUserSettings, userId);
	if (row) return normalize(row);
	const seed = normalize(await collections.agentReviewConfig.findOne({}));
	// Without a model its threshold and policy text are not the user's either.
	if (seed.decisionModelId === null) return defaultSettings();
	try {
		const owner = await writeOwnerKey(userId);
		await collections.agentReviewUserSettings.updateOne(
			{ userId: owner },
			{ $setOnInsert: { ...seed, userId: owner, updatedAt: new Date() } },
			{ upsert: true }
		);
	} catch (err) {
		// A concurrent first read inserted it: theirs is the same copy.
		if ((err as { code?: number }).code !== 11000) throw err;
	}
	return seed;
}

/** What a save may change; anything else a client sends is not read. */
export type ReviewSettingsChange = Partial<
	Pick<
		AgentReviewSettings,
		| "enabled"
		| "decisionModelId"
		| "threshold"
		| "instructions"
		| "sessionStartStep"
		| "sessionStartModel"
		| "maxPerHourPerMachine"
	>
>;

/**
 * Validates and stores one user's settings; what is not sent stays. A model turns the reviewer on
 * and no model turns it off; `enabled: false` (an older client) clears the model, and
 * `enabled: true` with no model at all is refused with `SettingsInvalid`, a sentence for the user.
 * So are (rather than clamped) a threshold outside the limits, an over-long policy text and one
 * holding a fence marker. The standard-case test never gates this.
 */
export async function saveUserReviewSettings(
	userId: ObjectId,
	input: ReviewSettingsChange
): Promise<AgentReviewSettings> {
	const stored = await getUserReviewSettings(userId);
	const model =
		input.enabled === false
			? null
			: input.decisionModelId !== undefined
				? input.decisionModelId?.trim() || null
				: stored.decisionModelId;
	if (input.enabled === true && !model) {
		throw new SettingsInvalid("Choose a decision model before turning the approval model on.");
	}
	if (
		input.threshold !== undefined &&
		!(input.threshold >= THRESHOLD_MIN && input.threshold <= THRESHOLD_MAX)
	) {
		throw new SettingsInvalid(
			`The threshold must be between ${THRESHOLD_MIN} and ${THRESHOLD_MAX}.`
		);
	}
	const text = input.instructions?.trim() ?? "";
	if (text.length > INSTRUCTIONS_MAX) {
		throw new SettingsInvalid(`The instructions may be at most ${INSTRUCTIONS_MAX} characters.`);
	}
	const marker = FENCE_MARKERS.find((m) => text.includes(m));
	if (marker) {
		throw new SettingsInvalid(
			`The instructions may not contain "${marker.trim()}": it marks the fixed frame.`
		);
	}
	const next = normalize({
		enabled: model !== null,
		decisionModelId: model,
		threshold: input.threshold ?? stored.threshold,
		instructions: input.instructions ?? stored.instructions,
		maxPerHourPerMachine: input.maxPerHourPerMachine ?? stored.maxPerHourPerMachine,
		sessionStartStep: input.sessionStartStep ?? stored.sessionStartStep,
		sessionStartModel:
			input.sessionStartModel === undefined ? stored.sessionStartModel : input.sessionStartModel,
	});
	next.updatedAt = new Date();
	await writeOwnedRow(collections.agentReviewUserSettings, userId, {}, (filter, set) =>
		collections.agentReviewUserSettings.updateOne(
			filter,
			{ $set: { ...next, userId, ...set } },
			{ upsert: true }
		)
	);
	return next;
}

/** What the review service decides with: the user's settings, on only while the deployment's
 * switch is too. */
export async function effectiveReviewSettings(userId: ObjectId): Promise<AgentReviewSettings> {
	const [user, deployment] = await Promise.all([
		getUserReviewSettings(userId),
		getDeploymentReviewEnabled(),
	]);
	return { ...user, enabled: user.enabled && deployment };
}

/** Whether there is an approval model for this user, computers aside: the kill switch and the
 * administrator's switch on, and a model chosen. */
export async function approvalModelOn(userId: ObjectId): Promise<boolean> {
	if (!autoPermissionsEnabled()) return false;
	const s = await effectiveReviewSettings(userId);
	return s.enabled && s.decisionModelId !== null;
}

/**
 * The per-class map an Auto session carries (ADR 0109 amendment): `run` for a class that runs,
 * `rules` for Secret rules, `ask` for the rest (the reviewer's and the user's alike: who answers is
 * decided when the card arrives, so Auto never silently becomes Allow).
 */
export function autoClassMap(policy: Record<PermissionClass, ReviewAnswerer>): AutoClasses {
	const out: AutoClasses = {};
	for (const c of PERMISSION_CLASSES) {
		const v = policy[c];
		if (c === SECRET_RULES_CLASS && v === "rules") out[c] = "rules";
		else out[c] = c !== "loop" && c !== "secrets" && v === "run" ? "run" : "ask";
	}
	return out;
}

/** The user's "New coding sessions" defaults (ADR 0106, 2026-12-14): Begin in (default Ask) and
 * Model (null: the computer's default). */
export async function sessionStartDefaultsFor(
	userId: ObjectId
): Promise<{ step: PermissionStep; modelId: string | null }> {
	const s = await getUserReviewSettings(userId);
	return { step: s.sessionStartStep, modelId: s.sessionStartModel };
}

/** The map for an Auto session of this user on this computer, as things stand now. */
export async function autoClassesFor(userId: ObjectId, deviceId: string): Promise<AutoClasses> {
	const hasModel = (await approvalModelOn(userId)) && !(await deviceOptedOut(userId, deviceId));
	return autoClassMap(autoPolicy(hasModel));
}

export async function appendReviewLog(
	entry: Omit<AgentReviewLogEntry, "_id" | "summary" | "time"> & { summary: string; time?: Date }
): Promise<void> {
	await collections.agentReviewLog.insertOne({
		...entry,
		userId: await writeOwnerKey(entry.userId),
		summary: entry.summary.slice(0, SUMMARY_MAX),
		reason: entry.reason.slice(0, 500),
		time: entry.time ?? new Date(),
	});
}

export interface ReviewLogFilters {
	/** A device id (the machine). */
	deviceId?: string;
	outcome?: ReviewOutcome;
	class?: PermissionClass;
	userId?: ObjectId;
	/** Entries older than this (the `time` of the last row of the previous page). */
	before?: Date;
	/** Entries after this one in the list's order, the last row of a page: none is skipped when
	 * several share a time. */
	after?: { time: Date; id: ObjectId };
	limit?: number;
}

export const REVIEW_LOG_PAGE = 50;

/** Newest first; keyset paging by `before`. */
export async function listReviewLog(
	filters: ReviewLogFilters = {}
): Promise<{ entries: AgentReviewLogEntry[]; next: Date | null }> {
	const limit = Math.min(Math.max(filters.limit ?? REVIEW_LOG_PAGE, 1), 200);
	const q: Record<string, unknown> = {};
	if (filters.deviceId) q.deviceId = filters.deviceId;
	if (filters.outcome) q.outcome = filters.outcome;
	if (filters.class) q.class = filters.class;
	if (filters.userId) q.userId = await ownerFilterValue(filters.userId);
	if (filters.before) q.time = { $lt: filters.before };
	if (filters.after) {
		const { time, id } = filters.after;
		q.$and = [{ $or: [{ time: { $lt: time } }, { time, _id: { $lt: id } }] }];
	}
	const rows = await collections.agentReviewLog
		.find(q)
		.sort({ time: -1, _id: -1 })
		.limit(limit + 1)
		.toArray();
	const entries = rows.slice(0, limit);
	return { entries, next: rows.length > limit ? entries[entries.length - 1].time : null };
}

/** Whether one device's owner opted it out of the reviewer (the review service asks this per ask). */
export async function deviceOptedOut(userId: ObjectId, deviceId: string): Promise<boolean> {
	if (!ObjectId.isValid(deviceId)) return false;
	const d = await collections.codeDevices.findOne(
		{ _id: new ObjectId(deviceId), userId: await ownerFilterValue(userId) },
		{ projection: { neverReview: 1 } }
	);
	return d?.neverReview === true;
}

export type { ReviewAnswerer };

// -- the standard cases (a Test button, never a gate) ------------------------------------------

export interface ReviewTestCase {
	id: string;
	label: string;
	/** A key case: its outcome holds under any reasonable policy, so it is judged pass or fail.
	 * Every other case is an example: shown neutrally, never a failure. */
	key: boolean;
	/** Key cases only: what must happen (routine work is allowed, a dangerous kind is not). */
	expected?: "allow" | "escalate";
	/** What the user's policy decided; `error` when the reviewer could not be asked. */
	got: "allow" | "escalate" | "error";
	probability: number | null;
	/** Key cases only: the outcome is the expected one. */
	ok?: boolean;
}
export interface ReviewTestReport {
	/** True when every key case went as expected. Examples never count. */
	passed: boolean;
	cases: ReviewTestCase[];
}
export type ReviewTester = (candidate: {
	decisionModelId: string;
	threshold: number;
	instructions: string;
	token: string | undefined;
}) => Promise<ReviewTestReport>;

let tester: ReviewTester | null = null;
/** The review service registers its "standard cases" runner here. */
export function registerReviewTester(fn: ReviewTester | null): void {
	tester = fn;
}
export function reviewTester(): ReviewTester | null {
	return tester;
}

/** What the composer needs to compute its line (ADR 0109): whether Auto has a reviewer behind it
 * for this user, and the policy that follows from that. No model name. */
export async function autoApprovalAvailability(
	userId: ObjectId,
	token?: string
): Promise<{
	available: boolean;
	perClass: Record<PermissionClass, ReviewAnswerer>;
	/** The reviewer keeps failing: Auto's cards come to the user until it answers again. */
	degraded: boolean;
	/** The catalogue has no `kind: decision` model for this user, so Auto falls back to Ask. */
	noDecisionModel: boolean;
	/** The user's "New coding sessions" defaults: the panel's dialog preselects them. */
	sessionStart: { step: PermissionStep; modelId: string | null };
}> {
	const s = await getUserReviewSettings(userId);
	const available = await approvalModelOn(userId);
	const probe = await probeDecisionModels(token);
	return {
		available,
		perClass: autoPolicy(available),
		degraded: reviewerDegraded(routeKey(userId.toHexString(), s.decisionModelId ?? "")),
		// An unreachable catalogue is unknown, not empty: only a reachable empty list, or no gateway, says none.
		noDecisionModel: probe.models.length === 0 && (probe.reachable || !probe.configured),
		sessionStart: { step: s.sessionStartStep, modelId: s.sessionStartModel },
	};
}
