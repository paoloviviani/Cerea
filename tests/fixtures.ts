/**
 * Playwright fixtures for the e2e harness — import `test` and `expect` from here rather than from
 * `playwright/test`.
 *
 * ```ts
 * test("streams a reply", async ({ page, mockOpenAI }) => {
 *   await mockOpenAI.setDefaultScenario("plainText");
 *   await page.goto("/");
 * });
 * ```
 *
 * This file also launches Mongo, because the app connects at boot and `webServer` is the only
 * hook that runs before it. `mongodb-memory-server` is imported dynamically so Playwright
 * workers, which import this module for its fixtures, never pay for it.
 */
import {
	test as base,
	expect,
	type APIRequestContext,
	type BrowserContext,
	type Page,
} from "playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join } from "node:path";
import superjson from "superjson";
import { MOCK_OPENAI_PORT, type ScenarioSelector } from "./mock-openai.ts";
import { MOCK_MCP_PORT, type RecordedToolCall } from "./mock-mcp.ts";
import { MOCK_APPS_MCP_PORT, type AppsToolCall } from "./mock-apps-mcp.ts";
import { mongoMemoryVersion } from "../src/lib/server/mongoMemoryVersion.ts";
import { ensureLegacyOpenssl } from "../scripts/setups/legacyOpenssl.ts";

export { expect };
export { SCENARIOS, type ScenarioName, type ScenarioScript } from "./mock-openai.ts";
export { MOCK_MCP_TOOLS } from "./mock-mcp.ts";

// Fixed rather than ephemeral so every process in the run agrees on them without passing state.
export const E2E_APP_PORT = Number(process.env.E2E_APP_PORT ?? 5199);
export const E2E_MONGO_PORT = Number(process.env.E2E_MONGO_PORT ?? 8790);
export const E2E_DB_NAME = process.env.E2E_DB_NAME ?? "chat-ui-e2e";

/**
 * The app's base path (`APP_BASE`/`kit.paths.base`), unset by default. Set
 * `E2E_APP_BASE=/chat` to run the suite against a build compiled for that base —
 * live serves Cerea there (`APP_BASE=/chat`), and code behind it (the machine
 * WS upgrade, the pairing command, cookie/CSRF handling) has broken silently
 * before because the default e2e run never exercises a base path at all.
 * `page.goto`/`page.request` resolve a leading `/path` against `baseURL` with
 * `new URL(path, baseURL)`, which treats an absolute path as replacing the
 * whole pathname — so a `/code-suite` spec has to splice `${E2E_APP_BASE}`
 * onto its own navigation strings rather than relying on `baseURL` to carry it.
 */
export const E2E_APP_BASE = process.env.E2E_APP_BASE ?? "";

/**
 * Always an IP literal, never `localhost`: `ssrfSafeFetch` blocks `localhost` (it resolves to
 * `::1`) but allows literals, since undici only runs its `lookup` hook for hostnames needing DNS.
 *
 * Includes `E2E_APP_BASE` when set, so callers that build a full URL by string
 * concatenation (attachments' `origin` header, `machineHarness`'s `--cerea`) get
 * the base for free.
 */
export const E2E_APP_ORIGIN = `http://127.0.0.1:${E2E_APP_PORT}`;
export const E2E_APP_URL = `${E2E_APP_ORIGIN}${E2E_APP_BASE}`;
/** Where the app serves galopin's public downloads from in the e2e stack;
 * `tests/galopin-dist.spec.ts` builds galopin into it. */
export const E2E_GALOPIN_DIST_DIR =
	process.env.E2E_GALOPIN_DIST_DIR ??
	join(homedir(), ".cache", "galopin-e2e", `dist-${E2E_APP_PORT}`);
export const E2E_MONGO_URL = process.env.E2E_MONGO_URL ?? `mongodb://127.0.0.1:${E2E_MONGO_PORT}`;
export const MOCK_OPENAI_ORIGIN = `http://127.0.0.1:${MOCK_OPENAI_PORT}`;
export const MOCK_OPENAI_BASE_URL = `${MOCK_OPENAI_ORIGIN}/v1`;
export const MOCK_MCP_ORIGIN = `http://127.0.0.1:${MOCK_MCP_PORT}`;
export const MOCK_MCP_URL = `${MOCK_MCP_ORIGIN}/mcp`;
/** The MCP Apps fixture (`tests/mock-apps-mcp.ts`): tools linked to `ui://` pages. */
export const MOCK_APPS_MCP_ORIGIN = `http://127.0.0.1:${MOCK_APPS_MCP_PORT}`;
export const MOCK_APPS_MCP_URL = `${MOCK_APPS_MCP_ORIGIN}/mcp`;
export const MOCK_OIDC_PORT = Number(process.env.MOCK_OIDC_PORT ?? 8796);
/** The mock issuer for machine tokens (`tests/mock-oidc.ts`). */
export const MOCK_OIDC_ISSUER = `http://127.0.0.1:${MOCK_OIDC_PORT}`;

/** Cookie the app stores the session secret in (`COOKIE_NAME` in .env). */
export const SESSION_COOKIE_NAME = process.env.COOKIE_NAME ?? "hf-chat";

/** Collections wiped between tests. */
const MUTABLE_COLLECTIONS = [
	"pushSubscriptions",
	"conversations",
	// Parked tool calls and approvals outlive their test: an older spec's row is what a bare `findOne` returns (C166).
	"parkedCalls",
	"mcpElicitations",
	"conversations.stats",
	"abortedGenerations",
	"generations",
	"generationEvents",
	"messageEvents",
	"reports",
	"settings",
	"customModels",
	"sessions",
	"users",
	"codeDevices",
	"codeAudit",
	"codeRelayTickets",
	"codeRelayLedger",
	"codeRelayEvents",
	"agentReviewLog",
	"schedules",
	"scheduleRuns",
	"imageConfig",
];

// ── Test database ─────────────────────────────────────────────────────────────

export interface TestDatabaseHandle {
	uri: string;
	stop(): Promise<void>;
}

/** Started by `playwright.config.ts` as its first `webServer` entry, via the CLI block below. */
export async function startTestDatabase(): Promise<TestDatabaseHandle> {
	const { MongoMemoryServer } = await import("mongodb-memory-server");
	ensureLegacyOpenssl();
	const mongod = await MongoMemoryServer.create({
		instance: { port: E2E_MONGO_PORT, dbName: E2E_DB_NAME },
		// The same version database.ts picks, so CI reuses the cached binary (4.4 on a CPU without AVX).
		binary: { version: mongoMemoryVersion() },
	});
	return {
		uri: mongod.getUri(),
		stop: async () => {
			await mongod.stop();
		},
	};
}

// ── Session helpers ───────────────────────────────────────────────────────────

/** The app keys session documents by the SHA-256 of the cookie value, so seeding must hash. */
export function sessionIdFromSecret(secret: string): string {
	return createHash("sha256").update(secret).digest("hex");
}

export interface TestSession {
	/** Value stored in the browser cookie. */
	secret: string;
	/** Value written to `conversations.sessionId`. */
	sessionId: string;
}

/** Mint a session and install its cookie so the browser is already "logged in". */
export async function installSession(context: BrowserContext): Promise<TestSession> {
	const secret = randomUUID();
	await context.addCookies([
		{
			name: SESSION_COOKIE_NAME,
			value: secret,
			url: E2E_APP_URL,
			httpOnly: true,
			sameSite: "Lax",
		},
	]);
	return { secret, sessionId: sessionIdFromSecret(secret) };
}

/**
 * Seeds stored settings for the session. The welcome modal is gone, so
 * nothing needs suppressing on a first visit any more.
 */
export async function seedSettings(
	db: Db,
	sessionId: string,
	overrides: Record<string, unknown> = {}
): Promise<void> {
	const now = new Date();
	await db.collection("settings").insertOne({
		sessionId,
		activeModel: "test-org/test-model",
		createdAt: now,
		updatedAt: now,
		...overrides,
	} as never);
}

// ── Conversation seeding ──────────────────────────────────────────────────────

export interface SeedMessage {
	from: "system" | "user" | "assistant";
	content: string;
	reasoning?: string;
	/** Extra fields merged onto the message — for legacy shapes. */
	extra?: Record<string, unknown>;
}

export interface SeedConversationInput {
	title?: string;
	model?: string;
	/** Defaults to the current test's session. */
	sessionId?: string;
	/** Built into a correct system -> user -> assistant tree. */
	messages?: SeedMessage[];
	/**
	 * Merged onto the document *after* the tree is built, so a legacy-shaped document can drop
	 * `rootMessageId`, use `string[]` files, or carry retired `MessageUpdate` variants.
	 */
	raw?: Record<string, unknown>;
}

/** Build a linear message tree with correct `ancestors` / `children` links. */
export function buildMessageTree(messages: SeedMessage[]): Array<Record<string, unknown>> {
	const now = new Date();
	const ids = messages.map(() => randomUUID());
	return messages.map((msg, i) => ({
		id: ids[i],
		from: msg.from,
		content: msg.content,
		...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
		createdAt: now,
		updatedAt: now,
		ancestors: ids.slice(0, i),
		children: i < ids.length - 1 ? [ids[i + 1]] : [],
		...msg.extra,
	}));
}

/**
 * Write a conversation straight into Mongo, bypassing the app entirely.
 * Returns its `_id`; navigate to `/conversation/${id}` to open it.
 */
export async function seedConversation(
	db: Db,
	defaultSessionId: string,
	input: SeedConversationInput = {}
): Promise<ObjectId> {
	const messages = buildMessageTree(
		input.messages ?? [
			{ from: "system", content: "" },
			{ from: "user", content: "seeded question" },
			{ from: "assistant", content: "seeded answer" },
		]
	);
	const now = new Date();
	const doc: Record<string, unknown> = {
		_id: new ObjectId(),
		sessionId: input.sessionId ?? defaultSessionId,
		model: input.model ?? "test-org/test-model",
		title: input.title ?? "Seeded conversation",
		rootMessageId: messages[0]?.id,
		messages,
		createdAt: now,
		updatedAt: now,
		...input.raw,
	};
	await db.collection("conversations").insertOne(doc as never);
	return doc._id as ObjectId;
}

// ── Mock control clients ──────────────────────────────────────────────────────

export interface MockOpenAIControl {
	/** Script the upstream for one conversation. Preferred — scoped, not global. */
	setScenario(conversationId: string, scenario: ScenarioSelector): Promise<void>;
	/** Script the upstream for every conversation without its own override. */
	setDefaultScenario(scenario: ScenarioSelector): Promise<void>;
	/** Let the answers held by a `hold` scenario go on. */
	release(): Promise<void>;
	/** Clear all overrides and the request log. */
	reset(): Promise<void>;
	/** Every upstream request seen so far, newest last. */
	requests(): Promise<
		Array<{
			method: string;
			path: string;
			conversationId: string | null;
			stream: boolean;
			body: Record<string, unknown>;
			/** The `x-pystino-*` request headers, lower-cased. */
			headers?: Record<string, string>;
			at: number;
		}>
	>;
}

function mockOpenAIControl(request: APIRequestContext): MockOpenAIControl {
	return {
		async setScenario(conversationId, scenario) {
			await request.post(`${MOCK_OPENAI_ORIGIN}/__control/scenario`, {
				data: { key: conversationId, scenario },
			});
		},
		async setDefaultScenario(scenario) {
			await request.post(`${MOCK_OPENAI_ORIGIN}/__control/scenario`, {
				data: { key: "default", scenario },
			});
		},
		async release() {
			await request.post(`${MOCK_OPENAI_ORIGIN}/__control/release`, { data: {} });
		},
		async reset() {
			await request.post(`${MOCK_OPENAI_ORIGIN}/__control/reset`, { data: {} });
		},
		async requests() {
			const res = await request.get(`${MOCK_OPENAI_ORIGIN}/__control/requests`);
			return res.json();
		},
	};
}

export interface MockMcpControl {
	url: string;
	calls(): Promise<RecordedToolCall[]>;
	reset(): Promise<void>;
}

function mockMcpControl(request: APIRequestContext): MockMcpControl {
	return {
		url: MOCK_MCP_URL,
		async calls() {
			const res = await request.get(`${MOCK_MCP_ORIGIN}/__control/calls`);
			return res.json();
		},
		async reset() {
			await request.post(`${MOCK_MCP_ORIGIN}/__control/reset`, { data: {} });
		},
	};
}

export interface MockAppsMcpControl {
	url: string;
	calls(): Promise<AppsToolCall[]>;
	/** Requests that reached the undeclared-domain target: must stay 0. */
	escapePings(): Promise<number>;
	/** `resources/read` requests the server served, by URI. */
	reads(): Promise<string[]>;
	reset(): Promise<void>;
}

export function mockAppsMcpControl(request: APIRequestContext): MockAppsMcpControl {
	return {
		url: MOCK_APPS_MCP_URL,
		async calls() {
			const res = await request.get(`${MOCK_APPS_MCP_ORIGIN}/__control/calls`);
			return res.json();
		},
		async escapePings() {
			const res = await request.get(`${MOCK_APPS_MCP_ORIGIN}/__control/pings`);
			return (await res.json()).pings;
		},
		async reads() {
			const res = await request.get(`${MOCK_APPS_MCP_ORIGIN}/__control/reads`);
			return res.json();
		},
		async reset() {
			await request.post(`${MOCK_APPS_MCP_ORIGIN}/__control/reset`, { data: {} });
		},
	};
}

// ── Direct HTTP helpers ───────────────────────────────────────────────────────

/** One decoded line of the `application/jsonl` stream. */
export type MessageUpdate = Record<string, unknown>;

export interface ApiHelpers {
	/** `POST /conversation` — returns the id plus the synthetic system root id. */
	createConversation(options?: {
		model?: string;
	}): Promise<{ conversationId: string; rootMessageId: string }>;
	/**
	 * `POST /conversation/:id` — sends a prompt and returns the decoded NDJSON updates. Multipart
	 * POSTs need an `Origin` or the CSRF guard rejects them, and `data.id` must carry the parent
	 * message id or `addChildren` throws; for the first turn that is the system root.
	 */
	sendMessage(options: {
		conversationId: string;
		parentId: string;
		content: string;
	}): Promise<MessageUpdate[]>;
}

function apiHelpers(request: APIRequestContext): ApiHelpers {
	return {
		async createConversation(options = {}) {
			const res = await request.post(`${E2E_APP_URL}/conversation`, {
				headers: { origin: E2E_APP_URL, "content-type": "application/json" },
				data: { model: options.model ?? "test-org/test-model" },
			});
			if (!res.ok()) {
				throw new Error(`POST /conversation failed: ${res.status()} ${await res.text()}`);
			}
			// Plain JSON, but the `conversation` field is a superjson string.
			const payload = (await res.json()) as { conversationId: string; conversation: string };
			if (!payload.conversationId) {
				throw new Error(`No conversationId in response: ${JSON.stringify(payload)}`);
			}
			const conversation = superjson.parse<{
				rootMessageId?: string;
				messages?: Array<{ id: string; from: string }>;
			}>(payload.conversation);
			const root =
				conversation.rootMessageId ?? conversation.messages?.find((m) => m.from === "system")?.id;
			if (!root) {
				throw new Error(`No root message id for conversation ${payload.conversationId}`);
			}
			return { conversationId: payload.conversationId, rootMessageId: root };
		},

		async sendMessage({ conversationId, parentId, content }) {
			const res = await request.post(`${E2E_APP_URL}/conversation/${conversationId}`, {
				// Without `origin` the CSRF guard rejects the multipart body.
				headers: { origin: E2E_APP_URL },
				multipart: {
					data: JSON.stringify({
						inputs: content,
						id: parentId, // parent message id — required
						is_retry: false,
					}),
				},
			});
			if (!res.ok()) {
				throw new Error(`POST /conversation/:id failed: ${res.status()} ${await res.text()}`);
			}
			// Newline-delimited JSON (`application/jsonl`) — not SSE, not superjson.
			return (await res.text())
				.split("\n")
				.filter((line) => line.trim().length > 0)
				.map((line) => JSON.parse(line) as MessageUpdate);
		},
	};
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

/** `/code`'s open route: whether the sign-in is fresh enough to use it. */
export const CODE_STATUS_GLOB = "**/api/v3/me";

/**
 * Waits until a chat page's own code is running. The page is server-rendered, so an input or a
 * click made before hydration reaches no handler and is silently lost. The composer is the probe:
 * Send turns on only once the page has seen typed text.
 */
export async function waitForHydration(page: Page): Promise<void> {
	const composer = page.getByPlaceholder("Ask anything");
	await composer.fill("x");
	await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
	await composer.fill("");
}

/**
 * Open the sidebar's Computers branch (closed until the user opens it): the machine tree, with
 * pairing and every machine action. Retried because a click before hydration is lost.
 */
export async function openComputers(page: Page): Promise<void> {
	const chevron = page.getByRole("button", { name: /^(Expand|Collapse) Computers$/ });
	await expect(async () => {
		if ((await chevron.getAttribute("aria-expanded", { timeout: 1000 })) !== "true") {
			await chevron.click({ timeout: 1000 });
		}
		await expect(chevron).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
	}).toPass({ timeout: 20_000 });
}

/**
 * A computer's name in the sidebar's tree. Scoped there because the Agents start page names a
 * computer too while it waits for Confirm; only what is on screen counts, as a phone may hold a
 * second, hidden copy of the sidebar.
 */
export function sidebarComputer(page: Page, name: string) {
	return page.getByTestId("device-row").getByText(name).filter({ visible: true });
}

/**
 * `goto` and `reload` resolve on the `load` event, which fires while the server-rendered page is
 * already visible but not yet interactive: a click in that gap hits markup with no handler and is
 * lost. (The shell used to hold `load` back with an <img> logo, which hid the race.) The root layout
 * sets `html[data-hydrated]` once everything is mounted, so a navigation to an HTML page of the app
 * resolves only then. A page that is not the app (a JSON answer, a download) never gets the
 * attribute and is left alone after the short wait.
 */
function waitForHydrationAfterNavigation(page: Page): void {
	for (const method of ["goto", "reload"] as const) {
		const original = page[method].bind(page) as (
			...args: unknown[]
		) => Promise<{ headers(): Record<string, string> } | null>;
		(page as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
			const response = await original(...args);
			// `about:blank` is not the app and has no response: waiting here only burns 15 s.
			if (typeof args[0] === "string" && args[0].startsWith("about:")) return response;
			const isHtml = !response || (response.headers()["content-type"] ?? "").includes("text/html");
			if (isHtml) {
				await page
					.waitForFunction(() => document.documentElement.dataset.hydrated === "true", null, {
						timeout: 15_000,
					})
					.catch(() => {});
			}
			return response;
		};
	}
}

/**
 * The fresh answer to `/code`'s sign-in probe, for one page. The `page` fixture does this for its
 * own page; a spec that opens another page itself (`context.newPage()`) must call it on that one
 * too, or the new page gets the real answer for an anonymous session ("signed out") and the
 * sidebar sends it to a login that does not exist in the hermetic stack.
 */
export async function stubCodeStatus(page: Page): Promise<void> {
	// Only the sign-in and the agents are stood in for: other screens read the rest of `/me`.
	await page.route(CODE_STATUS_GLOB, async (route) => {
		// Refused for a session that signs in nobody, and then there is no rest to keep. Nor is
		// there any when the test ends while the request is out.
		const me = (await route
			.fetch()
			.then((response) => (response.ok() ? response.json() : {}))
			.catch(() => ({}))) as { user?: unknown; features?: Record<string, boolean> };
		await route
			.fulfill({
				json: {
					...me,
					user: me.user ?? { id: "e2e" },
					recentSignInUntil: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
					features: { ...me.features, agents: true },
				},
			})
			.catch(() => {});
	});
}

/**
 * Turns tool calling off for a model, the way the Models page's switch does: the
 * per-model `toolsOverrides` entry in the user's settings, written through the
 * settings API. With tools off the model is not offered `execute_code`, so a
 * ```python fence in its answer is the way code runs (auto-run, Run button).
 * Call it before the page loads, so the client reads the setting.
 */
export async function turnModelToolsOff(
	request: APIRequestContext,
	modelId = "test-org/test-model"
): Promise<void> {
	const res = await request.post(`${E2E_APP_URL}/api/v2/user/settings`, {
		headers: { origin: new URL(E2E_APP_URL).origin, "content-type": "application/json" },
		data: { activeModel: modelId, toolsOverrides: { [modelId]: false } },
	});
	if (!res.ok()) {
		throw new Error(`POST /api/v2/user/settings failed: ${res.status()} ${await res.text()}`);
	}
}

interface Fixtures {
	db: Db;
	session: TestSession;
	mockOpenAI: MockOpenAIControl;
	mockMcp: MockMcpControl;
	seedConversation: (input?: SeedConversationInput) => Promise<ObjectId>;
	api: ApiHelpers;
}

interface WorkerFixtures {
	mongoClient: MongoClient;
}

export const test = base.extend<Fixtures, WorkerFixtures>({
	// One connection per worker, reused across that worker's tests.
	mongoClient: [
		// Playwright derives dependencies from this destructuring pattern, so the braces are
		// load-bearing even when empty.
		// eslint-disable-next-line no-empty-pattern
		async ({}, use) => {
			const client = new MongoClient(E2E_MONGO_URL, { directConnection: true });
			await client.connect();
			await use(client);
			await client.close();
		},
		{ scope: "worker" },
	],

	db: async ({ mongoClient }, use) => {
		const db = mongoClient.db(E2E_DB_NAME);
		// Before rather than after, so a failed test leaves its data behind for inspection.
		await Promise.all(
			MUTABLE_COLLECTIONS.map((name) =>
				db
					.collection(name)
					.deleteMany({})
					.catch(() => undefined)
			)
		);
		await use(db);
	},

	session: async ({ context, db }, use) => {
		const session = await installSession(context);

		await seedSettings(db, session.sessionId);
		await use(session);
	},

	// Overridden to force `session` to run first, and to answer `/code`'s
	// stale-sign-in probe. A hermetic /code spec stubs every machine route by
	// hand and signs in nobody (its session is anonymous), so the real
	// `GET /api/v3/me` would say "stale" and the panel would show its
	// one reauth card instead of the screen under test. Registered first, so a
	// spec that wants the real answer (or a stale one) overrides it:
	// `page.unroute(CODE_STATUS_GLOB)`, or its own `page.route` on top.
	page: async ({ page, session }, use) => {
		void session;
		await stubCodeStatus(page);
		waitForHydrationAfterNavigation(page);
		await use(page);
	},

	mockOpenAI: async ({ playwright }, use) => {
		const request = await playwright.request.newContext();
		const control = mockOpenAIControl(request);
		await control.reset();
		await use(control);
		await request.dispose();
	},

	mockMcp: async ({ playwright }, use) => {
		const request = await playwright.request.newContext();
		const control = mockMcpControl(request);
		await control.reset();
		await use(control);
		await request.dispose();
	},

	seedConversation: async ({ db, session }, use) => {
		await use((input?: SeedConversationInput) => seedConversation(db, session.sessionId, input));
	},

	api: async ({ page }, use) => {
		// Bound to the page so the session cookie rides along.
		await use(apiHelpers(page.request));
	},
});

// CLI mode, started by playwright.config.ts as the first `webServer` entry.
const invokedDirectly =
	process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
	// A real MongoDB when E2E_MONGO_URL is set (this box has no AVX, so the
	// in-memory binary dies with SIGILL — see AGENTS.md); the in-memory server
	// otherwise, as CI runs it.
	const external = process.env.E2E_MONGO_URL;
	if (external) {
		console.log(`[e2e-db] using external ${external}`);
	} else {
		startTestDatabase().then((handle) => {
			console.log(`[e2e-db] listening on ${handle.uri}`);
		});
	}
}
