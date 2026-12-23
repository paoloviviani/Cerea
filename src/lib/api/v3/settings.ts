import { z } from "zod";
import { defineEndpoint } from "./define.ts";
import { openEnum } from "./schema.ts";
import { GLOBAL_SYSTEM_PROMPT_MAX } from "#lib/types/CustomModel.ts";
import { LOCATION_MODES, LOCATION_PLACE_MAX } from "#lib/utils/location.ts";
import { PUSH_EVENTS, type PushEvent } from "#lib/utils/pushEvents.ts";
import { REASONING_EFFORTS } from "#lib/utils/reasoningEfforts.ts";

const APPROVAL_POLICIES = ["manual", "always-allow"] as const;

/** A record is at most this many entries, stored and sent. */
export const SETTINGS_MAX_MODEL_ENTRIES = 500;

/**
 * The most a settings row grows to, in bytes of JSON: room for instructions of the full length in
 * any script (up to 6 bytes a character as JSON) and the per-model choices.
 */
export const SETTINGS_MAX_STORED_BYTES = 128 * 1024;

/**
 * The most the web interface's save takes. It sends the whole row in one request, with the
 * administrator's instructions and fields the row does not hold, so this is well above the row's.
 */
export const SETTINGS_MAX_SAVE_BYTES = SETTINGS_MAX_STORED_BYTES + 64 * 1024;

/** Room for every record of a patch to name every model it may. */
const SETTINGS_PATCH_MAX_BYTES = 256 * 1024;

const modelKey = z
	.string()
	.min(1)
	.max(200)
	// Not a field name the database reads as an operator, or cannot store.
	.refine((key) => !key.startsWith("$") && !key.includes("\0"));

const booleans = (what: string) => z.record(z.string(), z.boolean()).describe(what);

/** By model id; a null value removes that model's entry, and other entries stay. */
const changes = <T extends z.ZodType>(value: T) =>
	z
		.record(modelKey, value.nullable())
		.refine((r) => Object.keys(r).length <= SETTINGS_MAX_MODEL_ENTRIES)
		.optional()
		.describe("By model id. Only the ids sent change; null removes one.");

const events = <T extends z.ZodType>(value: T) =>
	z.object(Object.fromEntries(PUSH_EVENTS.map((e) => [e, value])) as Record<PushEvent, T>);

const settings = z
	.object({
		defaultModelId: z
			.string()
			.nullable()
			.describe(
				"A model's or a custom model's id. Null when the user has no default they may use: offer the list and let them pick."
			),
		reasoningEfforts: z
			.record(z.string(), openEnum(REASONING_EFFORTS))
			.describe("The chosen effort by model id (a custom model uses its base's)."),
		imageOverrides: booleans("Image input switched on or off by the user, by model id."),
		toolOverrides: booleans("Tools switched on or off by the user, by model id."),
		reasoningOverrides: booleans("Reasoning switched on or off by the user, by model id."),
		artifactOverrides: booleans("Artifacts switched on or off by the user, by model id."),
		instructions: z
			.string()
			.nullable()
			.describe("The user's instructions for every chat. Null when there are none."),
		adminInstructions: z
			.string()
			.nullable()
			.describe("The administrator's instructions, when they are shown to users. Read only."),
		language: z
			.string()
			.nullable()
			.describe("The chosen language tag. Null follows the device's language."),
		languages: z.array(z.string()).describe("The language tags that can be chosen. Read only."),
		webSearchEnabled: z.boolean(),
		toolApprovalPolicy: openEnum(APPROVAL_POLICIES).describe(
			"`manual` asks before a tool acts. `always-allow` does not, or lets a reviewer decide where `me` says `toolApprovalAuto`."
		),
		memoryEnabled: z.boolean(),
		relayedCoordinationEnabled: z
			.boolean()
			.describe("Whether agents on one of the user's computers may reach another."),
		showRedactionValues: z.boolean(),
		locationMode: openEnum(LOCATION_MODES).describe(
			"`place` shares `locationPlace`; `device` shares the coordinates an app sends with a message."
		),
		locationPlace: z.string().nullable(),
		notifications: events(z.boolean())
			.optional()
			.describe("What to notify about. Left out for a session without an account."),
		billingAccountId: z
			.string()
			.nullable()
			.describe("From `listBillingAccounts`. Null leaves the choice to the server."),
		documentReaderId: z
			.string()
			.nullable()
			.describe("From `listDocumentReaders`. Null follows the server's default."),
	})
	.meta({ id: "Settings" });

const patch = z.object({
	defaultModelId: z.string().min(1).max(300).optional(),
	reasoningEfforts: changes(z.enum(REASONING_EFFORTS)),
	imageOverrides: changes(z.boolean()),
	toolOverrides: changes(z.boolean()),
	reasoningOverrides: changes(z.boolean()),
	artifactOverrides: changes(z.boolean()),
	instructions: z
		.string()
		.max(GLOBAL_SYSTEM_PROMPT_MAX)
		.nullable()
		.optional()
		.describe("Null or empty removes them."),
	language: z
		.string()
		.min(1)
		.max(35)
		.nullable()
		.optional()
		.describe("One of `languages`, or null to follow the device."),
	webSearchEnabled: z.boolean().optional(),
	toolApprovalPolicy: z.enum(APPROVAL_POLICIES).optional(),
	memoryEnabled: z.boolean().optional(),
	relayedCoordinationEnabled: z.boolean().optional(),
	showRedactionValues: z.boolean().optional(),
	locationMode: z.enum(LOCATION_MODES).optional(),
	locationPlace: z.string().max(LOCATION_PLACE_MAX).nullable().optional(),
	notifications: events(z.boolean().optional()).optional(),
	billingAccountId: z.string().max(200).nullable().optional(),
	documentReaderId: z.string().max(300).nullable().optional(),
});

export type SettingsPatch = z.output<typeof patch>;
export type SettingsView = z.input<typeof settings>;

export const getSettingsEndpoint = defineEndpoint({
	name: "getSettings",
	method: "GET",
	path: "/api/v3/settings",
	area: "settings",
	access: "user",
	recentSignIn: false,
	summary: "The user's settings.",
	errors: [],
	response: settings,
});

export const updateSettingsEndpoint = defineEndpoint({
	name: "updateSettings",
	method: "PATCH",
	path: "/api/v3/settings",
	area: "settings",
	access: "user",
	recentSignIn: false,
	summary: "Change settings. Only the fields sent change, all of them or none.",
	body: patch,
	maxBodyBytes: SETTINGS_PATCH_MAX_BYTES,
	errors: ["conflict", "rate_limited", "forbidden", "settings_too_large", "upstream_error"],
	response: settings,
	preferMinimal: true,
});
