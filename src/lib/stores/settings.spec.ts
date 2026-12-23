/**
 * The settings store against a stand-in server that keeps one row, as the real one does: what a
 * user's changes leave stored, whatever requests carry them.
 */
import { get } from "svelte/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/env", () => ({ browser: true, building: false, dev: false, version: "test" }));
vi.mock("svelte", async (original) => ({
	...(await original<typeof import("svelte")>()),
	setContext: () => {},
}));

const { createSettingsStore } = await import("./settings.ts");

type Body = Record<string, unknown>;

/** The API's name of each stored field it has; the others are the web's own. */
const API_FIELDS: Record<string, string> = {
	defaultModelId: "activeModel",
	reasoningEfforts: "reasoningEffortOverrides",
	imageOverrides: "multimodalOverrides",
	toolOverrides: "toolsOverrides",
	reasoningOverrides: "reasoningOverrides",
	artifactOverrides: "artifactsOverrides",
	instructions: "globalSystemPrompt",
	language: "locale",
	billingAccountId: "billingOrganization",
};
const RECORDS = [
	"reasoningEfforts",
	"imageOverrides",
	"toolOverrides",
	"reasoningOverrides",
	"artifactOverrides",
];

let row: Body;
let requests: { method: string; url: string; body: Body; init: RequestInit }[];
/** What the next requests come to, in order; after that they succeed. */
let outcomes: (number | "offline" | Promise<void>)[];
/** Fields of the API that it refuses by name. */
let refused: string[];
/** Fields of the API, any of which makes it refuse the whole change without naming it. */
let failing: Record<string, number>;

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const url = String(input);
	const method = init?.method ?? "GET";
	const body = JSON.parse(String(init?.body)) as Body;
	requests.push({ method, url, body, init: init as RequestInit });
	const outcome = outcomes.shift();
	if (outcome === "offline") throw new TypeError("offline");
	if (typeof outcome === "number") {
		return Response.json({ code: "internal", detail: "Broken." }, { status: outcome });
	}
	if (url.endsWith("/api/v3/settings")) {
		const fields = Object.keys(body)
			.filter((name) => refused.includes(name.split(".")[0]))
			// Of a record, only this entry is refused.
			.filter((name) => !RECORDS.includes(name) || "org/m-1.5" in (body[name] as Body))
			.map((name) =>
				// The API names the entry of a record that it refuses.
				RECORDS.includes(name) ? `body.${name}.org/m-1.5` : `body.${name}`
			);
		if (fields.length) {
			return Response.json({ code: "invalid_request", detail: "No.", fields }, { status: 400 });
		}
		const status = Object.keys(body)
			.map((name) => failing[name])
			.find(Boolean);
		if (status) return Response.json({ code: "internal", detail: "Broken." }, { status });
	}
	// A request given up is rejected, as `fetch` rejects it.
	await Promise.race([
		outcome,
		new Promise((_, reject) =>
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
		),
	]);
	if (url.endsWith("/api/v3/settings") && method === "PATCH") {
		for (const [name, value] of Object.entries(body)) {
			const field = API_FIELDS[name] ?? name;
			if (RECORDS.includes(name)) {
				const merged = { ...(row[field] as Body) };
				for (const [id, entry] of Object.entries(value as Body)) {
					if (entry === null) delete merged[id];
					else merged[id] = entry;
				}
				row[field] = merged;
			} else if (value === null) delete row[field];
			else row[field] = value;
		}
		return new Response(null, { status: 204 });
	}
	if (url.endsWith("/settings") && (method === "POST" || method === "PATCH")) {
		Object.assign(row, body);
		return new Response();
	}
	throw new Error(`unexpected fetch: ${method} ${url}`);
}

const initial = () => ({
	activeModel: "m1",
	multimodalOverrides: {},
	toolsOverrides: {},
	artifactsOverrides: {},
	hidePromptExamples: {},
	reasoningEffortOverrides: {},
	reasoningOverrides: {},
	streamingMode: "smooth" as const,
	directPaste: false,
	hapticsEnabled: true,
	webSearchEnabled: true,
});

const debounce = () => vi.advanceTimersByTimeAsync(300);

beforeEach(() => {
	vi.useFakeTimers();
	row = initial();
	requests = [];
	outcomes = [];
	refused = [];
	failing = {};
	vi.stubGlobal("fetch", vi.fn(server));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("the settings store", () => {
	it("shows a change at once, saves it after the pause, and says so for a while", async () => {
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, webSearchEnabled: false }));
		expect(get(settings).webSearchEnabled).toBe(false);
		expect(requests).toEqual([]);
		await debounce();
		expect(row.webSearchEnabled).toBe(false);
		expect(get(settings).recentlySaved).toBe(true);
		await vi.advanceTimersByTimeAsync(3000);
		expect(get(settings).recentlySaved).toBe(false);
	});

	it("keeps both of two quick changes, and the later of two to one value", async () => {
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, webSearchEnabled: false, directPaste: true }));
		settings.update((s) => ({ ...s, toolsOverrides: { ...s.toolsOverrides, a: true } }));
		settings.update((s) => ({ ...s, toolsOverrides: { ...s.toolsOverrides, b: false } }));
		settings.update((s) => ({ ...s, webSearchEnabled: true }));
		settings.update((s) => ({ ...s, webSearchEnabled: false }));
		await debounce();
		expect(row).toMatchObject({
			webSearchEnabled: false,
			directPaste: true,
			toolsOverrides: { a: true, b: false },
		});
	});

	it("saves both halves of a change that has a value of each kind", async () => {
		const settings = createSettingsStore(initial());
		await settings.instantSet({ activeModel: "m2", accent: "teal" as never });
		expect(row).toMatchObject({ activeModel: "m2", accent: "teal" });
		await settings.instantSet({ locationMode: "place", hapticsEnabled: false });
		expect(row).toMatchObject({ locationMode: "place", hapticsEnabled: false });
	});

	it("removes a model's entry", async () => {
		const settings = createSettingsStore({
			...initial(),
			reasoningEffortOverrides: { a: "low", b: "high" },
		});
		row.reasoningEffortOverrides = { a: "low", b: "high" };
		await settings.instantSet({ reasoningEffortOverrides: { b: "high" } });
		expect(row.reasoningEffortOverrides).toEqual({ b: "high" });
	});

	it("does not lose a change made while a save runs", async () => {
		let answer = () => {};
		outcomes = [new Promise<void>((resolve) => (answer = resolve))];
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, webSearchEnabled: false }));
		await debounce();
		settings.update((s) => ({ ...s, memoryEnabled: true }));
		await debounce();
		answer();
		await vi.advanceTimersByTimeAsync(0);
		expect(row).toMatchObject({ webSearchEnabled: false, memoryEnabled: true });
	});

	it("says nothing of a refused save, and the next one carries what it held", async () => {
		outcomes = [500];
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, webSearchEnabled: false }));
		await debounce();
		expect(get(settings).recentlySaved).toBe(true);
		expect(row.webSearchEnabled).toBe(true);
		settings.update((s) => ({ ...s, memoryEnabled: true }));
		await debounce();
		expect(row).toMatchObject({ webSearchEnabled: false, memoryEnabled: true });
	});

	it("saves before `instantSet` resolves; offline rejects it, a refusal does not", async () => {
		const settings = createSettingsStore(initial());
		await settings.instantSet({ activeModel: "m2" });
		expect(row.activeModel).toBe("m2");
		outcomes = [503];
		await expect(settings.instantSet({ activeModel: "m3" })).resolves.toBeUndefined();
		outcomes = ["offline"];
		await expect(settings.instantSet({ activeModel: "m4" })).rejects.toThrow("offline");
		expect(get(settings).activeModel).toBe("m4");
	});
});

describe("what the settings store sends", () => {
	const sent = () =>
		requests.map((r) => [r.method, r.url.replace(/^.*?(\/api|\/settings)/, "$1"), r.body]);

	it("sends the fields that changed, each to the route that has them", async () => {
		const settings = createSettingsStore({ ...initial(), reasoningEffortOverrides: { a: "low" } });
		await settings.instantSet({
			reasoningEffortOverrides: { b: "high" },
			locale: "auto",
			billingOrganization: "",
			sidebar: "flat" as never,
		});
		expect(sent()).toEqual([
			[
				"PATCH",
				"/api/v3/settings",
				{ reasoningEfforts: { a: null, b: "high" }, language: null, billingAccountId: null },
			],
			["PATCH", "/settings", { sidebar: "flat" }],
		]);
	});

	it("sends what was chosen even when it looks unchanged, and nothing for a change of nothing", async () => {
		const settings = createSettingsStore(initial());
		await settings.instantSet({ activeModel: "m1" });
		expect(sent()).toEqual([["PATCH", "/api/v3/settings", { defaultModelId: "m1" }]]);
		requests = [];
		settings.update((s) => ({ ...s }));
		await debounce();
		expect(requests).toEqual([]);
		expect(get(settings).recentlySaved).toBe(true);
	});

	it("stores the choice to be asked again about tools", async () => {
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, toolApprovalPolicy: "always-allow" }));
		await debounce();
		settings.update((s) => ({ ...s, toolApprovalPolicy: undefined }));
		await debounce();
		expect(row.toolApprovalPolicy).toBe("manual");
	});

	it("notices a value changed in place", async () => {
		const settings = createSettingsStore(initial());
		settings.update((s) => {
			s.toolsOverrides.a = true;
			return s;
		});
		await debounce();
		expect(row.toolsOverrides).toEqual({ a: true });
	});

	it("runs one save at a time, so the later value is the one that stays", async () => {
		let answer = () => {};
		outcomes = [new Promise<void>((resolve) => (answer = resolve))];
		const settings = createSettingsStore(initial());
		const first = settings.instantSet({ activeModel: "m2" });
		const second = settings.instantSet({ activeModel: "m3" });
		await vi.advanceTimersByTimeAsync(0);
		expect(requests).toHaveLength(1);
		answer();
		await Promise.all([first, second]);
		expect(row.activeModel).toBe("m3");
	});

	it("keeps what an offline save held for the next one, under newer values", async () => {
		outcomes = ["offline"];
		const settings = createSettingsStore(initial());
		await expect(
			settings.instantSet({ activeModel: "m2", accent: "teal" as never })
		).rejects.toThrow();
		await settings.instantSet({ memoryEnabled: true });
		expect(row).toMatchObject({ activeModel: "m2", accent: "teal", memoryEnabled: true });
	});

	it("stores a default model the API refuses as it did before, with the rest saved", async () => {
		refused = ["defaultModelId"];
		const settings = createSettingsStore(initial());
		await settings.instantSet({ activeModel: "from-a-link", memoryEnabled: true });
		expect(row).toMatchObject({ activeModel: "from-a-link", memoryEnabled: true });
		expect(sent().map(([, url]) => url)).toEqual([
			"/api/v3/settings",
			"/api/v3/settings",
			"/settings",
		]);
	});

	it("does not let a value that cannot be saved hold back the others", async () => {
		refused = ["locationPlace"];
		const settings = createSettingsStore(initial());
		await settings.instantSet({ locationPlace: "x", memoryEnabled: true });
		expect(row.memoryEnabled).toBe(true);
		await settings.instantSet({ showRedactionValues: true });
		expect(row).toMatchObject({ memoryEnabled: true, showRedactionValues: true });
		expect(row.locationPlace).toBeUndefined();
	});

	it("takes a refused entry of a record for the record's own, and sends the rest at once", async () => {
		refused = ["reasoningEfforts"];
		const settings = createSettingsStore(initial());
		await settings.instantSet({
			reasoningEffortOverrides: { "org/m-1.5": "high" },
			memoryEnabled: true,
		});
		expect(row.memoryEnabled).toBe(true);
		expect(row.reasoningEffortOverrides).toEqual({});
	});

	it("does not send a refused value again with a later change", async () => {
		refused = ["locationPlace", "reasoningEfforts"];
		const settings = createSettingsStore(initial());
		await settings.instantSet({
			locationPlace: "x",
			reasoningEffortOverrides: { "org/m-1.5": "high", b: "low" },
		});
		expect(row.reasoningEffortOverrides).toEqual({ b: "low" });
		requests = [];
		await settings.instantSet({ memoryEnabled: true });
		expect(sent()).toEqual([["PATCH", "/api/v3/settings", { memoryEnabled: true }]]);
	});

	it("sends a refused value again when it is chosen again or changed", async () => {
		refused = ["locationPlace", "reasoningEfforts"];
		const settings = createSettingsStore(initial());
		const choice = {
			locationPlace: "x",
			reasoningEffortOverrides: { "org/m-1.5": "high" as const },
		};
		await settings.instantSet(choice);
		refused = [];
		await settings.instantSet(choice);
		expect(row).toMatchObject(choice);

		refused = ["locationPlace"];
		await settings.instantSet({ locationPlace: "y" });
		refused = [];
		settings.update((s) => ({ ...s, locationPlace: "z" }));
		await debounce();
		expect(row.locationPlace).toBe("z");
	});

	it("sends a billing choice to the web's route when the gateway cannot check it", async () => {
		failing = { billingAccountId: 502 };
		const settings = createSettingsStore(initial());
		await settings.instantSet({ billingOrganization: "lab", memoryEnabled: true });
		expect(row).toMatchObject({ billingOrganization: "lab", memoryEnabled: true });
		expect(sent().at(-1)).toEqual(["PATCH", "/settings", { billingOrganization: "lab" }]);
	});

	it.each([409, 500, 502])(
		"saves the fields one by one after a %i, so that only the bad one stays out",
		async (status) => {
			failing = { instructions: status };
			const settings = createSettingsStore(initial());
			await settings.instantSet({
				globalSystemPrompt: "x",
				memoryEnabled: true,
				showRedactionValues: true,
			});
			expect(row).toMatchObject({ memoryEnabled: true, showRedactionValues: true });
			expect(row.globalSystemPrompt).toBeUndefined();
			// Kept for when it can be saved.
			failing = {};
			await settings.instantSet({ webSearchEnabled: false });
			expect(row.globalSystemPrompt).toBe("x");
		}
	);

	it.each([401, 429, 503])("does not try field by field after a %i", async (status) => {
		outcomes = [status];
		const settings = createSettingsStore(initial());
		await settings.instantSet({ memoryEnabled: true, showRedactionValues: true });
		expect(requests).toHaveLength(1);
		await settings.instantSet({ webSearchEnabled: false });
		expect(row).toMatchObject({ memoryEnabled: true, showRedactionValues: true });
	});

	it("asks the API not to answer with the settings", async () => {
		const settings = createSettingsStore(initial());
		await settings.instantSet({ memoryEnabled: true });
		expect(new Headers(requests[0].init.headers).get("prefer")).toBe("return=minimal");
	});

	it("sends both halves at once, but not before a first save has answered", async () => {
		let answer = () => {};
		const held = () => new Promise<void>((resolve) => (answer = resolve));
		outcomes = [held()];
		const settings = createSettingsStore(initial());
		const first = settings.instantSet({ memoryEnabled: true, accent: "teal" as never });
		await vi.advanceTimersByTimeAsync(0);
		expect(requests).toHaveLength(1);
		answer();
		await first;
		requests = [];
		outcomes = [held()];
		const second = settings.instantSet({ memoryEnabled: false, accent: "rose" as never });
		await vi.advanceTimersByTimeAsync(0);
		expect(requests).toHaveLength(2);
		answer();
		await second;
	});

	it("gives up a save that is not answered, and the next one carries what it held", async () => {
		outcomes = [new Promise<void>(() => {})];
		const settings = createSettingsStore(initial());
		const first = expect(settings.instantSet({ activeModel: "m2" })).rejects.toThrow();
		await vi.advanceTimersByTimeAsync(20_000);
		await first;
		await settings.instantSet({ memoryEnabled: true });
		expect(row).toMatchObject({ activeModel: "m2", memoryEnabled: true });
	});
});

describe("leaving the page", () => {
	let leave: () => void;
	beforeEach(() => {
		vi.stubGlobal("addEventListener", (type: string, listener: () => void) => {
			if (type === "pagehide") leave = listener;
		});
		leave = () => {};
	});

	it("sends what waits for the pause, in requests that outlive the page", async () => {
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, memoryEnabled: true, directPaste: true }));
		leave();
		await vi.advanceTimersByTimeAsync(0);
		expect(requests.map((r) => r.init.keepalive)).toEqual([true, true]);
		expect(row).toMatchObject({ memoryEnabled: true, directPaste: true });
		await debounce();
		expect(requests).toHaveLength(2);
	});

	it("sends again what a running save holds, under newer values", async () => {
		outcomes = [new Promise<void>(() => {})];
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, memoryEnabled: true, webSearchEnabled: false }));
		await debounce();
		settings.update((s) => ({ ...s, webSearchEnabled: true }));
		leave();
		await vi.advanceTimersByTimeAsync(0);
		expect(requests.at(-1)?.body).toEqual({ memoryEnabled: true, webSearchEnabled: true });
		expect(requests.at(-1)?.init.keepalive).toBe(true);
	});

	it("puts no old value back when a request from before it fails afterwards", async () => {
		let fail = () => {};
		outcomes = [new Promise<void>((_, reject) => (fail = () => reject(new TypeError("offline"))))];
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, webSearchEnabled: false }));
		await debounce();
		settings.update((s) => ({ ...s, webSearchEnabled: true }));
		leave();
		await vi.advanceTimersByTimeAsync(0);
		// The page is back from the cache, and the old request fails only now.
		fail();
		await vi.advanceTimersByTimeAsync(0);
		await settings.instantSet({ memoryEnabled: true });
		expect(row).toMatchObject({ webSearchEnabled: true, memoryEnabled: true });
	});

	it("saves a later change only after what was sent on leaving has arrived", async () => {
		let answer = () => {};
		outcomes = [new Promise<void>((resolve) => (answer = resolve))];
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, activeModel: "m2" }));
		leave();
		const later = settings.instantSet({ activeModel: "m3" });
		await vi.advanceTimersByTimeAsync(0);
		answer();
		await later;
		await vi.advanceTimersByTimeAsync(0);
		expect(row.activeModel).toBe("m3");
	});

	it("sends again, when left twice, what the first leaving has no answer for", async () => {
		outcomes = [new Promise<void>(() => {})];
		const settings = createSettingsStore(initial());
		settings.update((s) => ({ ...s, memoryEnabled: true }));
		leave();
		settings.update((s) => ({ ...s, webSearchEnabled: false }));
		leave();
		await vi.advanceTimersByTimeAsync(0);
		expect(requests.at(-1)?.body).toEqual({ memoryEnabled: true, webSearchEnabled: false });
	});

	it("sends nothing when nothing waits", async () => {
		createSettingsStore(initial());
		leave();
		await vi.advanceTimersByTimeAsync(0);
		expect(requests).toEqual([]);
	});
});
