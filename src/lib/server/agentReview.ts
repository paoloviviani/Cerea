/**
 * Agent auto-approval, server side (ADR 0107, reshaped by ADR 0109): each user's own settings, the
 * administrator's one switch, the review log and the deployment kill switch. The review service
 * (routing, the model call) builds on these.
 *
 * `CHAT_AUTO_PERMISSIONS` is the **kill switch**, shaped like `CHAT_SCHEDULES_ENABLED`: on unless
 * exactly "false". On by default because it grants nothing by itself: the reviewer runs only when the
 * administrator's switch is on and the user turned theirs on with a decision model.
 * Off: no reviewer runs and Auto's cards come to the user.
 */
import { FENCE_MARKERS, storedPolicy } from "#lib/server/review/policyText.ts";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import {
	INSTRUCTIONS_MAX,
	MAX_PER_HOUR_DEFAULT,
	MAX_PER_HOUR_MAX,
	PER_CLASS_DEFAULTS,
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
import { reviewerDegraded } from "#lib/server/review/health.ts";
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
		perClass: { ...PER_CLASS_DEFAULTS },
		maxPerHourPerMachine: MAX_PER_HOUR_DEFAULT,
		sessionStartStep: "ask",
		sessionStartModel: null,
	};
}

/** Fills gaps and fixes what must not vary (`loop` is always "you", `secrets` never "run"); never
 * throws on stored data. */
export function normalize(
	raw:
		| (Omit<Partial<AgentReviewSettings>, "perClass"> & {
				perClass?: Partial<AgentReviewSettings["perClass"]>;
		  })
		| null
		| undefined
): AgentReviewSettings {
	const d = defaultSettings();
	if (!raw) return d;
	const perClass = { ...d.perClass };
	for (const c of PERMISSION_CLASSES) {
		const v = raw.perClass?.[c];
		if (v === "you" || v === "reviewer" || v === "run") perClass[c] = v;
		// Secret rules belongs to the outside-access row only; elsewhere it is not a value.
		else if (v === "rules" && c === SECRET_RULES_CLASS) perClass[c] = v;
	}
	perClass.loop = "you";
	if (perClass.secrets === "run") perClass.secrets = "you";
	const t =
		typeof raw.threshold === "number" && Number.isFinite(raw.threshold)
			? raw.threshold
			: d.threshold;
	const cap =
		typeof raw.maxPerHourPerMachine === "number" && raw.maxPerHourPerMachine >= 1
			? Math.min(Math.floor(raw.maxPerHourPerMachine), MAX_PER_HOUR_MAX)
			: d.maxPerHourPerMachine;
	return {
		enabled: raw.enabled === true,
		decisionModelId:
			typeof raw.decisionModelId === "string" && raw.decisionModelId.trim()
				? raw.decisionModelId.trim()
				: null,
		threshold: Math.min(Math.max(t, THRESHOLD_MIN), THRESHOLD_MAX),
		instructions: typeof raw.instructions === "string" ? storedPolicy(raw.instructions) : "",
		perClass,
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

/** The earlier deployment-level document (read only to seed users; its `enabled` is the switch). */
async function getDeploymentDoc(): Promise<AgentReviewSettings> {
	return normalize(await collections.agentReviewConfig.findOne({}));
}

/** The administrator's switch: Auto may use a reviewer on this deployment. */
export async function getDeploymentReviewEnabled(): Promise<boolean> {
	return (await getDeploymentDoc()).enabled;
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

/** What a user with no document of their own starts from: the deployment's earlier model,
 * threshold, instructions and rows; the reviewer is on only when there was a model to copy. */
function seedFromDeployment(dep: AgentReviewSettings): AgentReviewSettings {
	// Under machine limits the default machine let edits, web, agents and tools run, so a stored
	// "reviewer" row for them never saw a card: it seeds as "run", which is what actually happened.
	const perClass = { ...dep.perClass };
	for (const c of ["edit", "web", "agents", "tools"] as const) {
		if (perClass[c] === "reviewer") perClass[c] = "run";
	}
	return normalize({ ...dep, perClass, enabled: dep.decisionModelId !== null });
}

/**
 * One user's settings. First read with none: the deployment's earlier settings are copied in as
 * the user's own (copy-on-read, never a bulk migration); with nothing to copy the defaults are
 * returned and nothing is stored until the user saves.
 */
export async function getUserReviewSettings(userId: ObjectId): Promise<AgentReviewSettings> {
	const row = await findOwnedRow(collections.agentReviewUserSettings, userId);
	if (row) return normalize(row);
	const dep = await getDeploymentDoc();
	const seed = seedFromDeployment(dep);
	if (dep.decisionModelId === null) return seed;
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

/**
 * Validates and stores one user's settings. Throws `SettingsInvalid` with a sentence for the user.
 * Refuses (rather than clamps) a threshold below the floor, an over-long text and fence markers.
 * The standard-case test never gates this.
 */
export async function saveUserReviewSettings(
	userId: ObjectId,
	input: Partial<Omit<AgentReviewSettings, "perClass">> & {
		perClass?: Partial<AgentReviewSettings["perClass"]>;
	}
): Promise<AgentReviewSettings> {
	// The start step and model are saved with the rest, but a save that does not carry them keeps
	// the stored ones.
	const stored =
		input.sessionStartStep === undefined || input.sessionStartModel === undefined
			? await findOwnedRow(collections.agentReviewUserSettings, userId)
			: null;
	const keptStep =
		input.sessionStartStep === undefined
			? (stored?.sessionStartStep ?? undefined)
			: input.sessionStartStep;
	const keptModel =
		input.sessionStartModel === undefined
			? (stored?.sessionStartModel ?? null)
			: input.sessionStartModel;
	const next = normalize({
		...input,
		sessionStartStep: keptStep,
		sessionStartModel: keptModel,
		perClass: { ...PER_CLASS_DEFAULTS, ...input.perClass },
	});
	if (
		typeof input.threshold === "number" &&
		(input.threshold < THRESHOLD_MIN || input.threshold > THRESHOLD_MAX)
	) {
		throw new SettingsInvalid(
			`The threshold must be between ${THRESHOLD_MIN} and ${THRESHOLD_MAX}.`
		);
	}
	if (input.perClass?.loop === "reviewer" || input.perClass?.loop === "run") {
		throw new SettingsInvalid("Loops always come to you: the reviewer has no transcript.");
	}
	for (const c of PERMISSION_CLASSES) {
		if (c !== SECRET_RULES_CLASS && input.perClass?.[c] === "rules") {
			throw new SettingsInvalid("Secret rules are only for outside access.");
		}
	}
	if (input.perClass?.secrets === "run") {
		throw new SettingsInvalid("Secrets never run without a card: choose you or the reviewer.");
	}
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
	if (next.enabled && !next.decisionModelId) {
		throw new SettingsInvalid("Choose a decision model before turning the reviewer on.");
	}
	next.instructions = storedPolicy(text);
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

/**
 * The per-class map an Auto session carries (ADR 0109 amendment): `run` for a class the user lets
 * run, `ask` for the rest (the reviewer's and the user's alike: who answers is decided when the
 * card arrives, so Auto never silently becomes Allow when the reviewer is off).
 */
export function autoClassMap(perClass: AgentReviewSettings["perClass"]): AutoClasses {
	const out: AutoClasses = {};
	for (const c of PERMISSION_CLASSES) {
		const v = perClass[c];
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

export async function autoClassesFor(userId: ObjectId): Promise<AutoClasses> {
	return autoClassMap((await getUserReviewSettings(userId)).perClass);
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
export function answererFor(s: AgentReviewSettings, c: PermissionClass): ReviewAnswerer {
	return c === "loop" ? "you" : s.perClass[c];
}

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
 * for this user, and the user's own per-class rows. No instructions, no model name. */
export async function autoApprovalAvailability(
	userId: ObjectId,
	token?: string
): Promise<{
	available: boolean;
	perClass: AgentReviewSettings["perClass"];
	/** The reviewer keeps failing: Auto's cards come to the user until it answers again. */
	degraded: boolean;
	/** The catalogue has no `kind: decision` model for this user, so Auto falls back to Ask. */
	noDecisionModel: boolean;
	/** The user's "New coding sessions" defaults: the panel's dialog preselects them. */
	sessionStart: { step: PermissionStep; modelId: string | null };
}> {
	const s = await effectiveReviewSettings(userId);
	const probe = await probeDecisionModels(token);
	return {
		available: autoPermissionsEnabled() && s.enabled && s.decisionModelId !== null,
		perClass: s.perClass,
		degraded: reviewerDegraded(),
		// An unreachable catalogue is unknown, not empty: only a reachable empty list, or no gateway, says none.
		noDecisionModel: probe.models.length === 0 && (probe.reachable || !probe.configured),
		sessionStart: { step: s.sessionStartStep, modelId: s.sessionStartModel },
	};
}
