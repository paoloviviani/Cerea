import { REASONING_EFFORTS } from "#lib/utils/reasoningEfforts.ts";
import { z } from "zod";
import { SETTINGS_MAX_SAVE_BYTES } from "#lib/api/v3/settings.ts";
import { locationSettingsFields } from "#lib/utils/location.ts";
import { paletteFields, palettePatch } from "#lib/server/paletteSettings.ts";
import { localeFields, localePatch, localeUnset } from "#lib/server/localeSettings.ts";
import { guardAnonymousSettingsRow } from "#lib/server/anonymousSettings.ts";
import { authCondition, loginEnabled } from "#lib/server/auth.ts";
import { GLOBAL_SYSTEM_PROMPT_MAX } from "#lib/types/CustomModel.ts";
import { DEFAULT_SETTINGS, type SettingsEditable } from "#lib/types/Settings.ts";
import { resolveStreamingMode } from "#lib/utils/messageUpdates.ts";
import { withRelaySwitch } from "#lib/server/code/relay/switch.ts";
import { error, type RequestHandler } from "@sveltejs/kit";
import { updateSettings } from "#lib/server/settingsStore.ts";

/** Flags per model, and instructions; nothing legitimate comes near these. */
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

/**
 * `POST` saves the whole row, as pages open during an upgrade send it: a field left out takes its
 * default. `PATCH` changes the fields sent and no others: the web's own settings, which the public
 * API does not have.
 */
async function save(
	{ request, locals, getClientAddress }: Parameters<RequestHandler>[0],
	onlySent: boolean
) {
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
	if (declared > SETTINGS_MAX_SAVE_BYTES) error(413, "Settings body too large");
	const text = await request.text();
	if (Buffer.byteLength(text) > SETTINGS_MAX_SAVE_BYTES) error(413, "Settings body too large");
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		error(400, "Invalid JSON");
	}

	const { accent, sidebar, background, locale, ...parsedSettings } = settingsSchema.parse(body);
	const streamingMode = resolveStreamingMode(parsedSettings);

	const whole = {
		...parsedSettings,
		streamingMode,
	} satisfies SettingsEditable;
	const settings: Partial<SettingsEditable> = onlySent
		? Object.fromEntries(
				Object.entries(whole).filter(([field]) => Object.hasOwn(body as object, field))
			)
		: whole;

	await withRelaySwitch(locals.user?._id, parsedSettings.relayedCoordinationEnabled, () =>
		updateSettings(
			authCondition(locals),
			{
				$set: {
					...settings,
					...palettePatch({ accent, sidebar, background }),
					...localePatch({ locale }),
					updatedAt: new Date(),
				},
				$setOnInsert: {
					createdAt: new Date(),
					// A row holds a default model from the start.
					...(settings.activeModel === undefined
						? { activeModel: DEFAULT_SETTINGS.activeModel }
						: {}),
				},
				...(localeUnset({ locale }) ? { $unset: localeUnset({ locale }) } : {}),
			},
			{
				upsert: true,
			}
		)
	);
	// return ok response
	return new Response();
}

export const POST: RequestHandler = (event) => save(event, false);
export const PATCH: RequestHandler = (event) => save(event, true);
