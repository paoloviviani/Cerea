/**
 * Hermetic e2e stack — no API keys, no external services, no network.
 *
 * The `webServer` array below is the startup order, and it is load-bearing: the app throws at
 * boot without `${OPENAI_BASE_URL}/models` and `process.exit(1)`s without Mongo, so both must be
 * listening first. `globalSetup` cannot do this — the runner builds `webServer` tasks before
 * global-setup tasks.
 *
 * Addresses are always IP literals, never `localhost`: `ssrfSafeFetch` blocks `localhost` (it
 * resolves to `::1`) but allows literals, since undici only runs its SSRF `lookup` hook for
 * hostnames needing DNS.
 *
 * Serial because one app and one database are shared and the `db` fixture wipes between tests.
 * Raising `PLAYWRIGHT_WORKERS` also means scoping scenarios per conversation and rethinking the
 * wipe.
 */
import { existsSync, readFileSync } from "node:fs";
import { defineConfig, devices } from "playwright/test";
import { MOCK_DOCUMENTS_PORT, MOCK_DOCUMENTS_SECRET } from "./tests/mock-documents.ts";
import { MOCK_DS_ORIGIN, MOCK_DS_SECRET } from "./tests/mock-document-server.ts";
import {
	MOCK_COEDITOR_ORIGIN,
	MOCK_COEDITOR_PORT,
	MOCK_COEDITOR_TOKEN,
} from "./tests/mock-coeditor.ts";
import { MOCK_RENDERER_PORT } from "./tests/mock-renderer-port.ts";
import {
	MOCK_MANAGER_ORIGIN,
	MOCK_MANAGER_PORT,
	MOCK_MANAGER_TOKEN,
} from "./tests/mock-sandbox-manager.ts";
import {
	E2E_APP_BASE,
	E2E_APP_ORIGIN,
	E2E_APP_PORT,
	E2E_APP_URL,
	E2E_DB_NAME,
	E2E_GALOPIN_DIST_DIR,
	E2E_MONGO_PORT,
	E2E_MONGO_URL,
	MOCK_APPS_MCP_ORIGIN,
	MOCK_MCP_ORIGIN,
	MOCK_OIDC_ISSUER,
	MOCK_OPENAI_BASE_URL,
	MOCK_OPENAI_ORIGIN,
} from "./tests/fixtures.ts";

/** Node < 22.18 needs the flag; on newer versions it is accepted and inert. */
const NODE_TS = "node --experimental-strip-types --no-warnings";

const isCI = Boolean(process.env.CI);

export default defineConfig({
	testDir: "./tests",
	testMatch: /.*\.spec\.ts/,
	outputDir: "./test-results",

	fullyParallel: false,
	workers: Number(process.env.PLAYWRIGHT_WORKERS ?? 1),
	forbidOnly: isCI,
	// Never: a test that passes on its second try is a flaky test, and the answer is to fix it at
	// its cause (wait for the state it needs), not to retry it into green.
	retries: 0,

	timeout: 60_000,
	expect: { timeout: 15_000 },

	reporter: isCI
		? [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]]
		: [["list"]],

	use: {
		// The origin only, never `E2E_APP_URL` (which folds in `E2E_APP_BASE`):
		// `page.goto`/`page.request` resolve a leading `/path` as absolute,
		// discarding whatever path a `baseURL` carries, so a base-path spec
		// splices `E2E_APP_BASE` onto its own navigation string instead (see
		// `tests/fixtures.ts`). A `baseURL` with a path would just be dead
		// weight here, never actually applied.
		baseURL: E2E_APP_ORIGIN,
		// Off: a trace is recorded for every test and dropped on a pass, and that cost made timing-
		// sensitive specs (the throttled long-transcript load) fail. A failure keeps its screenshot
		// and, in CI, its video.
		trace: "off",
		screenshot: "only-on-failure",
		// Video encodes every test and is discarded on pass: on a small box
		// that cost is real, so only CI keeps it.
		video: process.env.CI ? "retain-on-failure" : "off",
	},

	projects: [
		{ name: "chromium", use: { ...devices["Desktop Chrome"] } },
		// Not optional — the worst regression cluster in this repo is Safari-specific scroll and
		// layout behaviour.
		{ name: "webkit", use: { ...devices["Desktop Safari"] } },
	],

	webServer: [
		{
			// Database first — the app exits if it cannot connect.
			command: `${NODE_TS} tests/fixtures.ts`,
			port: E2E_MONGO_PORT,
			reuseExistingServer: !isCI,
			timeout: 120_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// Then the LLM upstream — the app throws at boot without /v1/models.
			command: `${NODE_TS} tests/mock-openai.ts`,
			url: `${MOCK_OPENAI_ORIGIN}/__control/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// The issuer of machine tokens: the agent's WSS bearer is validated against its JWKS.
			command: `${NODE_TS} tests/mock-oidc.ts`,
			url: `${MOCK_OIDC_ISSUER}/__control/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			command: `${NODE_TS} tests/mock-mcp.ts`,
			url: `${MOCK_MCP_ORIGIN}/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// MCP Apps fixture: tools linked to ui:// pages, plus the sandbox-escape probe page.
			command: `${NODE_TS} tests/mock-apps-mcp.ts`,
			url: `${MOCK_APPS_MCP_ORIGIN}/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// The document service (ADR 0103), mocked: the doc_edit spec drives the chat's tool through it.
			command: `${NODE_TS} tests/mock-documents.ts`,
			url: `http://127.0.0.1:${MOCK_DOCUMENTS_PORT}/__control/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// An Office editor server (Euro-Office), stood in by a table that signs and calls back like
			// the real one. It starts unhealthy, so every other spec keeps its previews.
			command: `${NODE_TS} tests/mock-document-server.ts`,
			url: `${MOCK_DS_ORIGIN}/__control/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// The co-editor service (the assistant as a participant in an open editor, ADR 0135), stood in
			// by a table that edits the mock document server's session. Starts unhealthy: every other spec
			// keeps the assistant editing the stored file.
			command: `${NODE_TS} tests/mock-coeditor.ts`,
			url: `http://127.0.0.1:${MOCK_COEDITOR_PORT}/__control/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// The sandbox manager's hosted-machine routes (ADR 0130), stood in by a table: the Agents panel's
			// cloud environments spec creates, stops, starts and deletes through the app's real API.
			command: `${NODE_TS} tests/mock-sandbox-manager.ts`,
			url: `http://127.0.0.1:${MOCK_MANAGER_PORT}/__control/health`,
			reuseExistingServer: !isCI,
			timeout: 30_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// The page renderer (the kit's fetch profile), stood in by a local Chromium: it turns on the
			// server-side vector PDF for slides. Nothing else in the app uses it unless a spec asks.
			command: `${NODE_TS} tests/mock-renderer.ts`,
			port: MOCK_RENDERER_PORT,
			reuseExistingServer: !isCI,
			timeout: 60_000,
			stdout: "pipe",
			stderr: "pipe",
		},
		{
			// The app last, through `server.js` — the same entry point production uses, rather than
			// `vite preview`. Two reasons: it exercises the polka compression config that keeps
			// `application/jsonl` unbuffered, and it loads no vite/svelte config, so the
			// `dotenv.config({ override: true })` in svelte.config.js cannot replace the hermetic
			// values below with whatever a developer has in `.env.local`.
			// E2E_SKIP_BUILD=1 serves an existing `build/` as is. On a small box the
			// production build (~2 GB) plus the stack it tests can exceed memory, so
			// build once alone (`npm run build`), then run specs against it.
			command:
				process.env.E2E_SKIP_BUILD === "1" && existsSync("build/handler.js")
					? "node server.js"
					: "npm run build && node server.js",
			// `/healthcheck` rather than the bare root: under `E2E_APP_BASE` a
			// request outside the base 404s, which Playwright's readiness probe
			// treats as "not up yet" forever. `/healthcheck` is base-relative and
			// exempt from auth (`hooks/handle.ts`), so it answers 200 either way.
			url: `${E2E_APP_URL}/healthcheck`,
			reuseExistingServer: !isCI,
			timeout: Number(process.env.E2E_WEBSERVER_TIMEOUT_MS ?? 600_000),
			// Request logging at info level buries the test results, so LOG_LEVEL is warn below.
			// pino writes to stdout, so stdout has to be piped for those warnings and errors (a
			// handleError 500, "An error occurred" in the browser) to reach the run's log at all.
			stdout: "pipe",
			stderr: "pipe",
			env: {
				HOST: process.env.E2E_REAL_DS_URL ? "0.0.0.0" : "127.0.0.1",
				PORT: String(E2E_APP_PORT),
				LOG_LEVEL: "warn",
				OPENAI_BASE_URL: MOCK_OPENAI_BASE_URL,
				OPENAI_API_KEY: "e2e-test-key",
				MONGODB_URL: E2E_MONGO_URL,
				MONGODB_DB_NAME: E2E_DB_NAME,
				MONGODB_DIRECT_CONNECTION: "true",
				// The compile-time base path (svelte.config.js): unset unless
				// `E2E_APP_BASE` is given, which only matters for the build step
				// (`E2E_SKIP_BUILD=1` runs use a `build/` already compiled with it).
				APP_BASE: E2E_APP_BASE,
				// Bare origin, deliberately never `E2E_APP_URL`: live's compose sets
				// `PUBLIC_ORIGIN` bare too and only `ORIGIN` (adapter-node's own,
				// unused here — no proxy sits in front of this webServer, so the
				// Host header the browser sends is already correct) carries the
				// base path suffix.
				PUBLIC_ORIGIN: E2E_APP_ORIGIN,
				PUBLIC_APP_ASSETS: "chatui",
				COOKIE_NAME: "hf-chat",
				// A production build defaults `secure` to true and the app re-sets the session
				// cookie on every POST. Playwright's APIRequestContext enforces `Secure` strictly
				// over plain HTTP, so without this every `request.post` lands on a new session.
				COOKIE_SECURE: "false",
				COOKIE_SAMESITE: "lax",
				// Deterministic surface: no DB-driven config, no router, no ambient MCP servers.
				ENABLE_CONFIG_MANAGER: "false",
				MCP_SERVERS: "[]",
				// Dictation by the transcription model (the mock gateway has one), so the
				// composer's recorder is what a spec finds, not the browser's recognition.
				CHAT_DICTATION: "model",
				// Artifact surfaces for the tool-based artifacts spec: the tool
				// model gets the `artifact` tool (tools + artifacts), the tags
				// model keeps inline `<artifact>` tags (artifacts without
				// tools). Every other spec's model is untouched.
				MODELS: JSON.stringify([
					{ id: "test-org/artifact-tool", supportsArtifacts: true },
					{ id: "test-org/artifact-tags", supportsArtifacts: true },
					// The model/effort pill's spec: a model that takes an effort.
					{ id: "test-org/thinking-model", supportsReasoning: true },
				]),
				// Without this the SSRF guard drops every loopback MCP URL a spec passes.
				MCP_ALLOW_INSECURE_URLS: "true",
				// The slides PDF export reaches the mock renderer; the web-fetch browser backend is
				// opt-in per admin setting, so no other spec uses it.
				PLAYWRIGHT_WS_ENDPOINT: `ws://127.0.0.1:${MOCK_RENDERER_PORT}/`,
				// The document tools (doc_outline, doc_read, doc_edit) reach the mock service.
				CHAT_DOCUMENTS_URL: `http://127.0.0.1:${MOCK_DOCUMENTS_PORT}`,
				CHAT_DOCUMENTS_SECRET: MOCK_DOCUMENTS_SECRET,
				// The Office editor: a mock server that is down until the editor spec turns it on.
				// E2E_REAL_DS_URL (with E2E_REAL_DS_SECRET_FILE): a real Euro-Office container instead,
				// for tests/office-editor-real.spec.ts, run by hand on a developer's machine. The
				// container calls the app back over the Docker bridge, so the app listens on all
				// interfaces then (E2E_REAL_DS_HOST is the bridge address, 172.17.0.1 by default).
				CHAT_EURO_OFFICE_URL: process.env.E2E_REAL_DS_URL ?? MOCK_DS_ORIGIN,
				CHAT_EURO_OFFICE_JWT_SECRET: process.env.E2E_REAL_DS_SECRET_FILE
					? readFileSync(process.env.E2E_REAL_DS_SECRET_FILE, "utf8").trim()
					: MOCK_DS_SECRET,
				CHAT_EURO_OFFICE_CALLBACK_URL: process.env.E2E_REAL_DS_URL
					? `http://${process.env.E2E_REAL_DS_HOST ?? "172.17.0.1"}:${E2E_APP_PORT}`
					: E2E_APP_URL,
				// The co-editor service: E2E_REAL_COEDITOR_URL (with E2E_REAL_COEDITOR_TOKEN_FILE) is one
				// started by hand, for tests/office-editor-live-real.spec.ts; otherwise the mock, which is
				// down until tests/office-editor-live.spec.ts turns it on, so every other spec has the
				// assistant edit the stored file.
				CHAT_COEDITOR_URL: process.env.E2E_REAL_COEDITOR_URL ?? MOCK_COEDITOR_ORIGIN,
				CHAT_COEDITOR_TOKEN: process.env.E2E_REAL_COEDITOR_TOKEN_FILE
					? readFileSync(process.env.E2E_REAL_COEDITOR_TOKEN_FILE, "utf8").trim()
					: MOCK_COEDITOR_TOKEN,
				// The execute_code tool runs live in the sandbox specs.
				CHAT_CODE_TOOL_ENABLED: "true",
				// Scaled down together (production is 60000 / 90000 / 10000) so a reaper
				// test sees a dead run finalized within its lifetime, while a live run
				// heartbeating every second stays comfortably under the 5s stale threshold.
				GENERATION_REAP_INTERVAL_MS: "1000",
				GENERATION_REAP_AFTER_MS: "5000",
				GENERATION_HEARTBEAT_MS: "1000",
				// The /code surface's own tests mount it; the flag is the same
				// gate production sets (the route 404s without it).
				CODE_AGENTS_ENABLED: "true",
				LOCAL_CONNECTORS_ENABLED: "true",
				// The terminal's deployment switch (ADR 0090 §6.1) defaults OFF,
				// unlike CODE_FILES_ENABLED — the terminal specs need it on; each
				// machine's own policy (--allow-terminal) still gates per test.
				CODE_TERMINAL_ENABLED: "true",
				// Web Push on, with a key pair that exists only for this suite
				// (the kit mints a real one per deployment).
				CHAT_VAPID_PUBLIC_KEY:
					"BBSGmzB0XcUpeZJVviiKNBwRU61mX6uIrgo1LupjZ5S9SGhtdNy8MsQYvQhefarOpkcmZmsWgXJgz-c4dhlQ4WA",
				CHAT_VAPID_PRIVATE_KEY: "wJ0WNM-a8M96gmZVuEGnIaxXcM1S-fWDlOAPZ7-jYEc",
				CHAT_VAPID_SUBJECT: "mailto:e2e@example.org",
				// The machine pairing endpoint validates its bearer against the
				// issuer; the e2e stack has none, so point discovery at a port
				// nothing listens on — the failure is instant and local, which
				// is what the endpoint's 401 spec asserts on. The pairing
				// dialog's printed --issuer also reads this value (via the
				// feature-flags endpoint), which is why it is deliberately not
				// PUBLIC_ORIGIN-shaped: a spec asserting on the printed command
				// then catches a regression back to a hardcoded origin-derived
				// issuer.
				OPENID_PROVIDER_URL: "http://127.0.0.1:9/authelia",
				// Machine tokens come from the mock issuer; the browser login stays unconfigured.
				CODE_MACHINE_ISSUER: MOCK_OIDC_ISSUER,
				// galopin's public downloads (`{base}/galopin/*`), filled by galopin-dist.spec.ts.
				GALOPIN_DIST_DIR: E2E_GALOPIN_DIST_DIR,
				ALLOW_IFRAME: "true",
				// Cloud environments (ADR 0130): the hosted-machine routes of the mock sandbox manager. Only
				// the Agents panel's cloud spec drives them; the manager is never asked to run code
				// (CHAT_CODE_EXECUTION stays at its default, the browser).
				// Their own switch and manager settings (ADR 0134); the code-execution ones stay too.
				SANDBOX: "remote",
				SANDBOX_MANAGER_URL: MOCK_MANAGER_ORIGIN,
				SANDBOX_MANAGER_TOKEN: MOCK_MANAGER_TOKEN,
				CLOUD_ENVIRONMENTS: "remote",
				CLOUD_MANAGER_URL: MOCK_MANAGER_ORIGIN,
				CLOUD_MANAGER_TOKEN: MOCK_MANAGER_TOKEN,
				// The blob store backend under test (default GridFS): CI runs
				// tests/blob-store.spec.ts again with these pointing at an S3 server.
				...Object.fromEntries(
					Object.entries(process.env).filter(
						([key, value]) =>
							(key === "CHAT_BLOB_STORE" || key.startsWith("CHAT_S3_")) && value !== undefined
					) as [string, string][]
				),
				NODE_ENV: "production",
			},
		},
	],
});
