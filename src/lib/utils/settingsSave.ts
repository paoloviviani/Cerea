/**
 * Saving the settings store: only what changed is sent, over the public API where it has the
 * setting and to the web's own route where it has not. One save runs at a time, and what a
 * failed one held goes out with the next.
 */
import type { SettingsPatch } from "#lib/api/v3/settings.ts";
import { ApiV3Error, apiV3 } from "#lib/utils/apiV3.ts";
import { base } from "#lib/utils/base.ts";

/** The stored fields the public API has, under its names. */
const API_NAMES: Record<string, keyof SettingsPatch> = {
	activeModel: "defaultModelId",
	reasoningEffortOverrides: "reasoningEfforts",
	multimodalOverrides: "imageOverrides",
	toolsOverrides: "toolOverrides",
	reasoningOverrides: "reasoningOverrides",
	artifactsOverrides: "artifactOverrides",
	globalSystemPrompt: "instructions",
	locale: "language",
	webSearchEnabled: "webSearchEnabled",
	toolApprovalPolicy: "toolApprovalPolicy",
	memoryEnabled: "memoryEnabled",
	relayedCoordinationEnabled: "relayedCoordinationEnabled",
	showRedactionValues: "showRedactionValues",
	locationMode: "locationMode",
	locationPlace: "locationPlace",
	billingOrganization: "billingAccountId",
};

/** The web's own settings, which stay on `/settings`. */
const WEB_FIELDS = [
	"accent",
	"sidebar",
	"background",
	"streamingMode",
	"directPaste",
	"hapticsEnabled",
	"hidePromptExamples",
	"pyodidePyPiInstallEnabled",
];

/** Records the API changes entry by entry, so only the entries that changed are sent. */
const MODEL_RECORDS = new Set([
	"reasoningEffortOverrides",
	"multimodalOverrides",
	"toolsOverrides",
	"reasoningOverrides",
	"artifactsOverrides",
]);

/**
 * What the API may refuse and the web has always stored, such as a default model named in a link:
 * such a value goes to the web's route, and reading the settings repairs it as before.
 */
const WEB_WHEN_REFUSED = new Set(["activeModel", "billingOrganization"]);

type Values = Record<string, unknown>;

const copy = <T>(value: T): T =>
	value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `older` with `newer` over it; the entries of a model record are merged. */
function over(older: Values, newer: Values): Values {
	const out = { ...older };
	for (const [field, value] of Object.entries(newer)) {
		out[field] = MODEL_RECORDS.has(field)
			? { ...(out[field] as Values | undefined), ...(value as Values) }
			: value;
	}
	return out;
}

/** A stored field's value as the API takes it, or undefined to leave it alone. */
function apiValue(field: string, value: unknown): unknown {
	// The store holds nothing for the default; the API has a word for it.
	if (field === "toolApprovalPolicy") return value ?? "manual";
	if (field === "locale") return value === "auto" ? null : value;
	if (field === "billingOrganization") return value || null;
	if (field === "globalSystemPrompt" || field === "locationPlace") return value;
	return value ?? undefined;
}

export function createSettingsSaver(initial: object) {
	/** The values as last noted: saved, or waiting to be. */
	const known = copy(initial) as Values;
	let pending: Values = {};
	let queue: Promise<unknown> = Promise.resolve();

	/** Take what differs from `state`; `chosen` fields are sent even if they do not. */
	function note(state: object, chosen: string[] = []): void {
		const changes: Values = {};
		for (const field of [...Object.keys(API_NAMES), ...WEB_FIELDS]) {
			const now = (state as Values)[field];
			const was = known[field];
			if (MODEL_RECORDS.has(field)) {
				const a = (was ?? {}) as Values;
				const b = (now ?? {}) as Values;
				const entries = Object.keys({ ...a, ...b })
					.filter((id) => a[id] !== b[id])
					.map((id) => [id, b[id] ?? null]);
				if (entries.length) changes[field] = Object.fromEntries(entries);
			} else if (chosen.includes(field) || !same(now, was)) {
				changes[field] = now ?? null;
			}
			known[field] = copy(now);
		}
		pending = over(pending, changes);
	}

	const retry = (failed: Values) => {
		pending = over(failed, pending);
	};

	async function sendApi(fields: Values, web: Values): Promise<void> {
		const left = { ...fields };
		for (;;) {
			const body = Object.fromEntries(
				Object.entries(left)
					.map(([field, value]) => [API_NAMES[field], apiValue(field, value)])
					.filter(([, value]) => value !== undefined)
			);
			if (Object.keys(body).length === 0) return;
			try {
				await apiV3("/settings", { method: "PATCH", body });
				return;
			} catch (err) {
				if (!(err instanceof ApiV3Error)) {
					retry(left);
					throw err;
				}
				const refused = Object.keys(left).filter((field) =>
					err.fields.includes(`body.${API_NAMES[field]}`)
				);
				const theirs = refused.filter((field) => WEB_WHEN_REFUSED.has(field));
				for (const field of theirs) web[field] = left[field];
				// A value that cannot be saved must not hold back the others for good.
				for (const field of refused) delete left[field];
				if (theirs.length) continue;
				retry(left);
				return;
			}
		}
	}

	async function sendWeb(fields: Values): Promise<void> {
		const body = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
		if (Object.keys(body).length === 0) return;
		try {
			const response = await fetch(`${base}/settings`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			if (!response.ok) retry(fields);
		} catch (err) {
			retry(fields);
			throw err;
		}
	}

	async function send(): Promise<void> {
		const batch = pending;
		pending = {};
		const api: Values = {};
		const web: Values = {};
		for (const [field, value] of Object.entries(batch)) {
			(field in API_NAMES ? api : web)[field] = value;
		}
		// One after the other: both may be what makes a visitor's row.
		const failures: unknown[] = [];
		await sendApi(api, web).catch((err) => failures.push(err));
		await sendWeb(web).catch((err) => failures.push(err));
		if (failures.length) throw failures[0];
	}

	/** Send what is waiting, after any save still running. Rejects only when offline. */
	function flush(): Promise<void> {
		const run = queue.then(send);
		queue = run.catch(() => undefined);
		return run;
	}

	return { note, flush };
}
