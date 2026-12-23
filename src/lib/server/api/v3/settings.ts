/**
 * `GET` and `PATCH /api/v3/settings`: the settings row the web interface reads and writes, under
 * the API's names, changed field by field.
 */
import type { Document, WithId } from "mongodb";
import {
	SETTINGS_MAX_MODEL_ENTRIES,
	SETTINGS_MAX_STORED_BYTES,
	type SettingsPatch,
	type SettingsView,
} from "#lib/api/v3/settings.ts";
import { selectableLocales, parseLocale } from "#lib/i18n/resolve.ts";
import { visibleAdminInstructions } from "#lib/server/adminInstructions.ts";
import { guardAnonymousSettingsRow } from "#lib/server/anonymousSettings.ts";
import { authCondition } from "#lib/server/auth.ts";
import { billableGroups } from "#lib/server/billingAccounts.ts";
import { withRelaySwitch } from "#lib/server/code/relay/switch.ts";
import { collections } from "#lib/server/database.ts";
import { repairDefaultModel, usableDefaultModel } from "#lib/server/defaultModel.ts";
import { documentReaderUpdate } from "#lib/server/files/readerChoice.ts";
import { isDuplicateKey } from "#lib/server/identity/ownedRow.ts";
import { pseudoLocaleEnabled } from "#lib/server/localeSettings.ts";
import { defaultModel } from "#lib/server/models.ts";
import { findSettings, updateSettings } from "#lib/server/settingsStore.ts";
import { visibleModels } from "#lib/server/visibleModels.ts";
import type { Settings } from "#lib/types/Settings.ts";
import { parseLocationMode, sanitizePlace } from "#lib/utils/location.ts";
import { resolvePushEventPrefs } from "#lib/utils/pushEvents.ts";
import { grantedDefault, isSelectable } from "./grantedModel.ts";
import { ApiProblem } from "./problem.ts";
import { isPlainObject, recordOf, storedSettings } from "./storedSettings.ts";

/** The API's name of each per-model record, and the stored field. */
const RECORDS = {
	reasoningEfforts: "reasoningEffortOverrides",
	imageOverrides: "multimodalOverrides",
	toolOverrides: "toolsOverrides",
	reasoningOverrides: "reasoningOverrides",
	artifactOverrides: "artifactsOverrides",
} as const;

/** Writes that lose to another device's write of the same record are tried again. */
const ATTEMPTS = 8;

const invalid = (field: string, detail: string) =>
	new ApiProblem("invalid_request", detail, { fields: [`body.${field}`] });

export async function apiSettings(locals: App.Locals): Promise<SettingsView> {
	const row = await findSettings(authCondition(locals));
	const stored = storedSettings(row);
	let activeModel = stored.activeModel;
	if (row) {
		activeModel = await usableDefaultModel(locals, activeModel);
		if (activeModel && activeModel !== row.activeModel) {
			await repairDefaultModel(locals, row.activeModel, activeModel);
		}
	}

	return {
		defaultModelId: await grantedDefault(
			locals,
			activeModel || defaultModel?.id,
			await visibleModels(locals)
		),
		reasoningEfforts: stored.reasoningEffortOverrides,
		imageOverrides: stored.multimodalOverrides,
		toolOverrides: stored.toolsOverrides,
		reasoningOverrides: stored.reasoningOverrides,
		artifactOverrides: stored.artifactsOverrides,
		instructions: stored.globalSystemPrompt || null,
		adminInstructions: visibleAdminInstructions().adminInstructions ?? null,
		language: parseLocale(stored.locale, pseudoLocaleEnabled()) ?? null,
		languages: selectableLocales(pseudoLocaleEnabled()),
		webSearchEnabled: stored.webSearchEnabled,
		toolApprovalPolicy: stored.toolApprovalPolicy ?? "manual",
		memoryEnabled: stored.memoryEnabled,
		relayedCoordinationEnabled: stored.relayedCoordinationEnabled,
		showRedactionValues: stored.showRedactionValues,
		locationMode: parseLocationMode(stored.locationMode),
		locationPlace: stored.locationPlace || null,
		...(locals.user ? { notifications: resolvePushEventPrefs(stored.pushEvents) } : {}),
		billingAccountId: stored.billingOrganization || null,
		documentReaderId: stored.documentReader || null,
	};
}

/** An account the user may bill: the gateway refuses any other, and grants no model under it. */
async function assertBillable(locals: App.Locals, account: string): Promise<void> {
	const groups = locals.token ? await billableGroups(locals.token) : null;
	if (!groups?.some((group) => group.name === account)) {
		throw invalid("billingAccountId", "That account is not available to you.");
	}
}

/** A default model, judged under the billing account the same change chooses, if it does. */
async function assertSelectable(
	locals: App.Locals,
	id: string,
	billingAccountId: string | null | undefined
): Promise<void> {
	const visible = await visibleModels(
		locals,
		billingAccountId === undefined ? {} : { billingOrganization: billingAccountId || null }
	);
	if (!(await isSelectable(locals, id, visible))) {
		throw invalid("defaultModelId", "That model is not available to you.");
	}
}

/** Everything a patch sets and removes, except the per-model records, which depend on the row. */
async function fieldChanges(locals: App.Locals, patch: SettingsPatch) {
	const $set: Document = {};
	const $unset: Record<string, ""> = {};
	/** Null or empty removes a stored text. */
	const text = (field: keyof Settings, value: string | null | undefined) => {
		if (value === undefined) return;
		if (value) $set[field] = value;
		else $unset[field] = "";
	};

	if (patch.billingAccountId) await assertBillable(locals, patch.billingAccountId);
	if (patch.defaultModelId !== undefined) {
		await assertSelectable(locals, patch.defaultModelId, patch.billingAccountId);
		$set.activeModel = patch.defaultModelId;
	}
	text("globalSystemPrompt", patch.instructions);
	if (patch.language) {
		const locale = parseLocale(patch.language, pseudoLocaleEnabled());
		if (!locale) throw invalid("language", "That language cannot be chosen.");
		$set.locale = locale;
	} else if (patch.language === null) {
		$unset.locale = "";
	}
	for (const field of [
		"webSearchEnabled",
		"toolApprovalPolicy",
		"memoryEnabled",
		"relayedCoordinationEnabled",
		"showRedactionValues",
		"locationMode",
	] as const) {
		if (patch[field] !== undefined) $set[field] = patch[field];
	}
	const place = patch.locationPlace;
	text("locationPlace", typeof place === "string" ? sanitizePlace(place) : place);
	text("billingOrganization", patch.billingAccountId);

	for (const [event, on] of Object.entries(patch.notifications ?? {})) {
		if (on === undefined) continue;
		// Notifications are sent to an account, never to a session without one.
		if (!locals.user) throw new ApiProblem("forbidden", "Sign in to choose notifications.");
		$set[`pushEvents.${event}`] = on;
	}

	if (patch.documentReaderId !== undefined) {
		const choice = await documentReaderUpdate(locals, patch.documentReaderId);
		Object.assign($set, choice.$set);
		Object.assign($unset, choice.$unset);
	}
	return { $set, $unset };
}

/** The settings row, made with what a new one needs when there is none. */
async function settingsRow(locals: App.Locals, getClientAddress: () => string) {
	const found = await findSettings(authCondition(locals));
	if (found) return found;
	await guardAnonymousSettingsRow(locals, getClientAddress);
	const now = new Date();
	try {
		await updateSettings(
			authCondition(locals),
			{
				$setOnInsert: {
					createdAt: now,
					updatedAt: now,
					...(defaultModel ? { activeModel: defaultModel.id } : {}),
				},
			},
			{ upsert: true }
		);
	} catch (err) {
		// Another device made it first.
		if (!isDuplicateKey(err)) throw err;
	}
	const made = await findSettings(authCondition(locals));
	if (!made) throw new Error("the settings row could not be made");
	return made;
}

/** What counts towards the size of a row: everything a user's choices put there. */
function storedBytes(row: Document): number {
	const own = ["_id", "userId", "sessionId", "createdAt", "updatedAt"];
	return Buffer.byteLength(
		JSON.stringify(Object.fromEntries(Object.entries(row).filter(([k]) => !own.includes(k))))
	);
}

/** `row` as the write will leave it, for the fields this module sets. */
function changed(row: Document, $set: Document, $unset: Record<string, "">): Document {
	const next: Document = { ...row };
	for (const [field, value] of Object.entries($set)) {
		const [top, key] = field.split(".");
		next[top] = key ? { ...next[top], [key]: value } : value;
	}
	for (const field of Object.keys($unset)) delete next[field];
	return next;
}

/**
 * One write for the whole patch. A per-model record is merged here and written only if it is
 * still what it was merged into, so a change from another device is never overwritten. (Model ids
 * hold dots, so their entries cannot be addressed one by one.)
 */
async function write(
	locals: App.Locals,
	patch: SettingsPatch,
	{ $set, $unset }: { $set: Document; $unset: Record<string, ""> },
	getClientAddress: () => string
): Promise<void> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const row = (await settingsRow(locals, getClientAddress)) as WithId<Settings>;
		const unchanged: Document = {};
		const set: Document = { ...$set };
		for (const [name, field] of Object.entries(RECORDS)) {
			const changes = patch[name as keyof typeof RECORDS];
			if (!changes || Object.keys(changes).length === 0) continue;
			const before: unknown = row[field];
			const merged: Record<string, unknown> = { ...recordOf(field, before) };
			for (const [id, value] of Object.entries(changes)) {
				if (value === null) delete merged[id];
				else merged[id] = value;
			}
			if (Object.keys(merged).length > SETTINGS_MAX_MODEL_ENTRIES) {
				throw invalid(name, `At most ${SETTINGS_MAX_MODEL_ENTRIES} models.`);
			}
			unchanged[field] = before === undefined ? { $exists: false } : { $eq: before };
			set[field] = merged;
		}
		// The database cannot set one event inside a value that is not an object: replace it.
		const events = Object.keys(set).filter((field) => field.startsWith("pushEvents."));
		const before: unknown = row.pushEvents;
		if (events.length && before !== undefined && !isPlainObject(before)) {
			set.pushEvents = Object.fromEntries(events.map((f) => [f.split(".")[1], set[f]]));
			for (const field of events) delete set[field];
			unchanged.pushEvents = { $eq: before };
		}
		// The web interface saves the whole row at once and refuses one over its limit, so a
		// row may not grow past a size safely below that. An already larger one may shrink.
		const bytes = storedBytes(changed(row, set, $unset));
		if (bytes > SETTINGS_MAX_STORED_BYTES && bytes > storedBytes(row)) {
			throw new ApiProblem(
				"settings_too_large",
				"The settings would be too large to save. Shorten the instructions or remove per-model choices."
			);
		}
		const { matchedCount } = await collections.settings.updateOne(
			{ _id: row._id, ...unchanged },
			{
				$set: { ...set, updatedAt: new Date() },
				...(Object.keys($unset).length ? { $unset } : {}),
			}
		);
		if (matchedCount) return;
	}
	throw new ApiProblem("conflict", "The settings kept changing elsewhere. Try again.");
}

export async function patchApiSettings(
	locals: App.Locals,
	patch: SettingsPatch,
	getClientAddress: () => string
): Promise<SettingsView> {
	// Everything is checked before anything is written.
	const changes = await fieldChanges(locals, patch);
	const touched =
		Object.keys(changes.$set).length > 0 ||
		Object.keys(changes.$unset).length > 0 ||
		Object.keys(RECORDS).some(
			(name) => Object.keys(patch[name as keyof typeof RECORDS] ?? {}).length > 0
		);
	if (touched) {
		await withRelaySwitch(locals.user?._id, patch.relayedCoordinationEnabled, () =>
			write(locals, patch, changes, getClientAddress)
		);
	}
	return apiSettings(locals);
}
