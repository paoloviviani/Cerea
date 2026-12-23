/**
 * Saving the settings store: only what changed is sent, over the public API where it has the
 * setting and to the web's own route where it has not. One save runs at a time, and what a
 * failed one held goes out with the next. A page that is closed sends the rest as it goes.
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

/** A save not answered by then counts as failed, so that later ones are not held up. */
const SAVE_TIMEOUT_MS = 20_000;

/** Bodies of requests that outlive the page share 64 KB; each of the two stays under half. */
const KEEPALIVE_MAX_BYTES = 30_000;

/** Refusals that would meet any field alike. */
const NOT_ABOUT_A_FIELD = new Set([401, 429, 503]);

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

/** Run a request that is given up after `SAVE_TIMEOUT_MS`. */
async function timed<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), SAVE_TIMEOUT_MS);
	try {
		return await request(abort.signal);
	} finally {
		clearTimeout(timer);
	}
}

const outlives = (body: object) =>
	new TextEncoder().encode(JSON.stringify(body)).length <= KEEPALIVE_MAX_BYTES;

const apiBody = (fields: Values) =>
	Object.fromEntries(
		Object.entries(fields)
			.map(([field, value]) => [API_NAMES[field], apiValue(field, value)])
			.filter(([, value]) => value !== undefined)
	);

/** Whether the refusal names the field, or an entry of it. */
const names = (err: ApiV3Error, field: string) =>
	err.fields.some(
		(at) => at === `body.${API_NAMES[field]}` || at.startsWith(`body.${API_NAMES[field]}.`)
	);

export function createSettingsSaver(initial: object) {
	/** The values as last noted: saved, or waiting to be. */
	const known = copy(initial) as Values;
	let pending: Values = {};
	let queue: Promise<unknown> = Promise.resolve();
	/** Entries of model records that the API refused: choosing their record again sends them. */
	const refusedEntries: Record<string, Set<string>> = {};

	/** Take what differs from `state`; `chosen` fields are sent even if they do not. */
	function note(state: object, chosen: string[] = []): void {
		const changes: Values = {};
		for (const field of [...Object.keys(API_NAMES), ...WEB_FIELDS]) {
			const now = (state as Values)[field];
			const was = known[field];
			if (MODEL_RECORDS.has(field)) {
				const a = (was ?? {}) as Values;
				const b = (now ?? {}) as Values;
				const again = refusedEntries[field];
				const entries = Object.keys({ ...a, ...b })
					.filter((id) => a[id] !== b[id] || (chosen.includes(field) && again?.has(id)))
					.map((id) => [id, b[id] ?? null]);
				if (entries.length) changes[field] = Object.fromEntries(entries);
				for (const [id] of entries) again?.delete(id as string);
			} else if (chosen.includes(field) || !same(now, was)) {
				changes[field] = now ?? null;
			}
			known[field] = copy(now);
		}
		pending = over(pending, changes);
	}

	/** How often the page has gone, to come back from the back/forward cache or not at all. */
	let departures = 0;

	/**
	 * Keep what a request did not save for the next one. Not if the page has gone since it began:
	 * leaving sent those values again, and newer ones may be saved by now.
	 */
	const retry = (failed: Values, began: number) => {
		if (began === departures) pending = over(failed, pending);
	};

	/**
	 * Take what the API refused of `field` out of `fields`: of a model record only the entries it
	 * names, so that the others are still sent. A refused value counts as noted, so it goes out
	 * again only once it is changed or chosen again.
	 */
	function drop(fields: Values, field: string, at: string[]): void {
		if (MODEL_RECORDS.has(field)) {
			const entries = Object.entries(fields[field] as Values);
			const named = ([id]: [string, unknown]) => at.includes(`body.${API_NAMES[field]}.${id}`);
			// A refusal of the record as a whole names no entry: none of it can be sent.
			const some = entries.some(named);
			const kept = some ? entries.filter((entry) => !named(entry)) : [];
			const refused = (refusedEntries[field] ??= new Set());
			for (const [id] of some ? entries.filter(named) : entries) refused.add(id);
			if (kept.length) {
				fields[field] = Object.fromEntries(kept);
				return;
			}
		}
		delete fields[field];
	}

	/**
	 * A save has answered: the visitor has their cookie and their row, so two requests cannot make
	 * two. A first-time visitor who closes the page before the first save has answered can still
	 * get two sessions, which is accepted.
	 */
	let rowMade = false;

	/** Send `fields` to the API, adding to `web` those that have to go to the web's route. */
	async function sendApi(
		fields: Values,
		web: Values,
		leaving: boolean,
		began: number
	): Promise<void> {
		const left = { ...fields };
		const toWeb = (field: string) => {
			web[field] = left[field];
			delete left[field];
		};
		for (;;) {
			const body = apiBody(left);
			if (Object.keys(body).length === 0) return;
			try {
				await timed((signal) =>
					apiV3("/settings", {
						method: "PATCH",
						body,
						signal,
						// Nothing is done with the settings it would answer, and they take a while.
						headers: { Prefer: "return=minimal" },
						keepalive: leaving && outlives(body),
					})
				);
				rowMade = true;
				return;
			} catch (err) {
				if (!(err instanceof ApiV3Error)) {
					retry(left, began);
					throw err;
				}
				const refused = Object.keys(left).filter((field) => names(err, field));
				if (refused.length) {
					for (const field of refused) {
						if (WEB_WHEN_REFUSED.has(field)) toWeb(field);
						else drop(left, field, err.fields);
					}
				} else if (err.status === 502 && left.billingOrganization) {
					// The gateway, which checks the account, cannot be asked.
					toWeb("billingOrganization");
				} else if (NOT_ABOUT_A_FIELD.has(err.status) || Object.keys(left).length === 1) {
					retry(left, began);
					return;
				} else {
					return sendApart(left, web, leaving, began);
				}
			}
		}
	}

	/** One field a request, so that only the one the API will not take stays out. */
	async function sendApart(
		fields: Values,
		web: Values,
		leaving: boolean,
		began: number
	): Promise<void> {
		// The billing account first: a default model is judged under it.
		const order = Object.keys(fields).sort(
			(a, b) => Number(b === "billingOrganization") - Number(a === "billingOrganization")
		);
		for (const [i, field] of order.entries()) {
			try {
				await sendApi({ [field]: fields[field] }, web, leaving, began);
			} catch (err) {
				retry(Object.fromEntries(order.slice(i + 1).map((f) => [f, fields[f]])), began);
				throw err;
			}
		}
	}

	async function sendWeb(fields: Values, leaving: boolean, began: number): Promise<void> {
		const body = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
		if (Object.keys(body).length === 0) return;
		try {
			const response = await timed((signal) =>
				fetch(`${base}/settings`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
					signal,
					...(leaving && outlives(body) ? { keepalive: true } : {}),
				})
			);
			if (response.ok) rowMade = true;
			else retry(fields, began);
		} catch (err) {
			retry(fields, began);
			throw err;
		}
	}

	async function send(batch: Values, leaving: boolean): Promise<void> {
		const began = departures;
		const api: Values = {};
		const web: Values = {};
		for (const [field, value] of Object.entries(batch)) {
			(field in API_NAMES ? api : web)[field] = value;
		}
		const failures: unknown[] = [];
		const failed = (err: unknown) => void failures.push(err);
		if (rowMade || leaving) {
			// A page that is going cannot wait for one answer before it sends the other.
			const refusedByApi: Values = {};
			await Promise.all([
				sendApi(api, refusedByApi, leaving, began).catch(failed),
				sendWeb(web, leaving, began).catch(failed),
			]);
			await sendWeb(refusedByApi, leaving, began).catch(failed);
		} else {
			// Either may be what gives a visitor their cookie and makes their row: one, then the other.
			await sendApi(api, web, leaving, began).catch(failed);
			await sendWeb(web, leaving, began).catch(failed);
		}
		if (failures.length) throw failures[0];
	}

	/** What the running save holds. */
	let sending: Values = {};
	/** What was sent on leaving and is still unanswered. */
	let left: Values = {};

	/** Send what is waiting, after any save still running. Rejects only when unanswered. */
	function flush(): Promise<void> {
		const run = queue.then(async () => {
			sending = pending;
			pending = {};
			try {
				await send(sending, false);
			} finally {
				sending = {};
			}
		});
		queue = run.catch(() => undefined);
		return run;
	}

	/**
	 * The page is going: send all that is unanswered, at once, in requests that outlive it. Should
	 * the page come back, the next save waits for these too, so that they cannot land after it.
	 */
	function leave(): void {
		const batch = over(over(sending, left), pending);
		sending = {};
		pending = {};
		left = batch;
		departures++;
		const sent = send(batch, true)
			.catch(() => undefined)
			.finally(() => {
				if (left === batch) left = {};
			});
		queue = Promise.all([queue, sent]);
	}

	return { note, flush, leave };
}
