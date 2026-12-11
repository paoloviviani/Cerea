import { REASONING_EFFORTS } from "$lib/utils/reasoningEfforts";
import { collections } from "$lib/server/database";
import { z } from "zod";
import { locationSettingsFields } from "$lib/utils/location";
import { paletteFields, palettePatch } from "$lib/server/paletteSettings";
import { localeFields, localePatch, localeUnset } from "$lib/server/localeSettings";
import { guardAnonymousSettingsRow } from "$lib/server/anonymousSettings";
import { authCondition, loginEnabled } from "$lib/server/auth";
import { GLOBAL_SYSTEM_PROMPT_MAX } from "$lib/types/CustomModel";
import { DEFAULT_SETTINGS, type SettingsEditable } from "$lib/types/Settings";
import { resolveStreamingMode } from "$lib/utils/messageUpdates";
import { onRelaySwitchChanged, relayedCoordinationOn } from "$lib/server/code/relay/switch";
import { error, type RequestHandler } from "@sveltejs/kit";

/** Settings are a handful of flags per model; nothing legitimate comes near these. */
const SETTINGS_MAX_BODY_BYTES = 64 * 1024;
const SETTINGS_RECORD_MAX_KEYS = 500;

function boundedRecord<V extends z.ZodTypeAny>(value: V) {
	return z
		.record(z.string().max(200), value)
		.refine((r) => Object.keys(r).length <= SETTINGS_RECORD_MAX_KEYS, {
			message: `at most ${SETTINGS_RECORD_MAX_KEYS} entries`,
		})
		.default({});
}

const settingsSchema = z.object({
	// The user's opt-out from web search: on unless `false` (absent on older
	// documents counts as on). The tool it enables also needs the console's
	// search tier, and a missing search backend withholds the tool rather
	// than failing.
	webSearchEnabled: z.boolean().optional(),
	// Absent means `manual` (every gated tool call asks). The v2 settings
	// endpoint (`api/v2/user/settings`) carries this same field — the client
	// store saves through THIS route, so a field added only there is
	// silently stripped here and never persists.
	toolApprovalPolicy: z.enum(["always-allow", "manual"]).optional(),
	// Off by default and stored as absent: opt-in to the code sandbox's
	// micropip reaching the public PyPI index, on top of the vendored
	// same-origin wheels. An admin kill-switch can force this unavailable
	// regardless of what's stored here.
	pyodidePyPiInstallEnabled: z.boolean().optional(),
	// Off by default and stored as absent: the person's opt-in to keeping
	// standing facts about themselves. The deployment flag
	// (CHAT_MEMORY_ENABLED) can withdraw the feature over the top of it.
	memoryEnabled: z.boolean().optional(),
	// On unless `false` (absent counts as on): the Resources, Agents switch "Let my agents talk to
	// my other computers" (ADR 0121). The deployment's CODE_RELAYED_COORDINATION_ENABLED can
	// withdraw it. The client store saves through THIS route.
	relayedCoordinationEnabled: z.boolean().optional(),
	// Off by default and stored as absent: asks the gateway to send the hidden
	// values back with each answer, for the turn details.
	showRedactionValues: z.boolean().optional(),
	activeModel: z.string().max(200).default(DEFAULT_SETTINGS.activeModel),
	// Unknown keys are stripped, so an old client still posting the retired
	// per-model `customPrompts` / `customPromptsEnabled` is ignored, not refused.
	globalSystemPrompt: z.string().max(GLOBAL_SYSTEM_PROMPT_MAX).optional(),
	multimodalOverrides: boundedRecord(z.boolean()),
	toolsOverrides: boundedRecord(z.boolean()),
	artifactsOverrides: boundedRecord(z.boolean()),
	guidanceOverrides: boundedRecord(z.boolean()),
	reasoningEffortOverrides: boundedRecord(z.enum(REASONING_EFFORTS)),
	reasoningOverrides: boundedRecord(z.boolean()),
	streamingMode: z.enum(["raw", "smooth"]).optional(),
	directPaste: z.boolean().default(false),
	hapticsEnabled: z.boolean().default(true),
	hidePromptExamples: boundedRecord(z.boolean()),
	billingOrganization: z.string().max(200).optional(),
	...locationSettingsFields,
	...paletteFields,
	...localeFields,
});

export const POST: RequestHandler = async ({ request, locals, getClientAddress }) => {
	// A settings row belongs to a signed-in user. Where sign-in is configured an
	// anonymous write only mints orphan rows (audit M2), so it is refused. Where
	// it is not (anonymous deployments) the row is keyed by the session cookie,
	// which a client can mint at will: an existing row may be updated freely, a
	// new one only under the per-address and global caps (the
	// TTL index in database.ts sweeps the rest).
	if (!locals.user) {
		if (loginEnabled || !locals.sessionId) error(401, "Sign in to save settings");
		await guardAnonymousSettingsRow(locals, getClientAddress);
	}

	const declared = Number(request.headers.get("content-length") ?? 0);
	if (declared > SETTINGS_MAX_BODY_BYTES) error(413, "Settings body too large");
	const text = await request.text();
	if (text.length > SETTINGS_MAX_BODY_BYTES) error(413, "Settings body too large");
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		error(400, "Invalid JSON");
	}

	const { accent, neutral, sidebar, background, locale, ...parsedSettings } =
		settingsSchema.parse(body);
	const streamingMode = resolveStreamingMode(parsedSettings);

	const settings = {
		...parsedSettings,
		streamingMode,
	} satisfies SettingsEditable;

	// The relayed-coordination switch: a change is audited, and turning it off deletes the user's
	// open approval tickets (ADR 0121).
	const userId = locals.user?._id;
	const switchBefore =
		userId && parsedSettings.relayedCoordinationEnabled !== undefined
			? await relayedCoordinationOn(userId)
			: undefined;
	await collections.settings.updateOne(
		authCondition(locals),
		{
			$set: {
				...settings,
				...palettePatch({ accent, neutral, sidebar, background }),
				...localePatch({ locale }),
				updatedAt: new Date(),
			},
			$setOnInsert: {
				createdAt: new Date(),
			},
			...(localeUnset({ locale }) ? { $unset: localeUnset({ locale }) } : {}),
		},
		{
			upsert: true,
		}
	);
	if (userId && switchBefore !== undefined) {
		const switchAfter = parsedSettings.relayedCoordinationEnabled !== false;
		if (switchAfter !== switchBefore) await onRelaySwitchChanged(userId, switchAfter);
	}
	// return ok response
	return new Response();
};
