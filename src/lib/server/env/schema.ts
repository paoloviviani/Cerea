/**
 * The environment of the chat, as one schema (ADR 0155, step 1).
 *
 * Every setting the server reads from the environment is declared here once: its type, where it
 * comes from, what it means when unset, and (for a boolean) which of the two conventions it has.
 * This file is pure (no SvelteKit imports), so a spec, a script and the app can all load it.
 *
 * What this file does NOT do: change a default or a meaning. A refactor, not a new setting.
 *
 * - A boolean keeps the convention its variable already had:
 *   - `on`:  "on unless exactly `false`" (`!== "false"`): unset, empty, `0`, `FALSE` and every other
 *     word are ON; the setting is a kill switch.
 *   - `off`: "on only if exactly `true`" (`=== "true"`): unset, empty, `1`, `TRUE` and every other
 *     word are OFF; the setting is an opt-in.
 *   Matching is exact: no trimming, no case folding, `1` is not `true`. That is what the code did.
 * - Numbers and other free-form values are carried as the raw string. Each is read through a named
 *   helper that clamps and falls back on its own (the table says which default that gives); moving
 *   those clamps into the schema would risk changing a default, so they stay where they are.
 * - A value the schema does not like is reported once at start-up (`parseEnv(...).warnings`) and
 *   then behaves exactly as it always did. Keys that already refuse to start still do, at their site.
 */
import { z } from "zod";

/** Where a key is read from. */
export type Source =
	/** `config.X`: the environment, overridden by the administrator's database row when the config manager is on. */
	| "config"
	/** `$env/dynamic/private` only: a database row can never change it (security or deployment wiring). */
	| "env"
	/** `process.env` only: same guarantee as `env`, for secrets. */
	| "process";

export type Kind =
	/** Boolean, "on unless exactly false". */
	| "flag-on"
	/** Boolean, "on only if exactly true". */
	| "flag-off"
	/** `true` / `false` / unset: unset or empty is `undefined`, a library default decides. */
	| "flag-tri"
	| "string"
	| "secret"
	| "url"
	| "enum"
	| "number"
	| "json"
	/** A value its own module parses (a flag with its own words, say): carried as the raw string, never compared exactly. */
	| "raw";

export interface KeySpec {
	kind: Kind;
	source: Source;
	/** The feature area (the order of the table). */
	area: string;
	/** One line: what it does and what unset means, in the code's own terms. */
	doc: string;
	/** The effective value when unset or empty, in words. Booleans derive it from their kind. */
	defaultText?: string;
	/** `enum`: the words the code recognises. Anything else behaves as the default. */
	values?: readonly string[];
	/** True for the keys the browser also reads (`PUBLIC_*`, delivered through the layout data). */
	public?: true;
	/** The module that parses this key's value itself, when the schema only declares it. */
	parsedBy?: string;
	/**
	 * How the code that reads an `enum` normalises the value before comparing: `trim`, or `trim-lower`
	 * (trim and lowercase). Unset means an exact comparison. Boot validation does the same, so it never
	 * reports a value the site accepts.
	 */
	normalise?: "trim" | "trim-lower";
	/** `number`: the site reads it with `parseInt`, so a leading whole number (`45min`) is accepted. */
	readAsInt?: true;
	/** The key is read only through the administrator's saved row (`getSaved`), never `config.X`. */
	savedOnly?: true;
}

const k = <K extends Kind>(
	kind: K,
	source: Source,
	area: string,
	doc: string,
	rest: Partial<KeySpec> = {}
): KeySpec & { kind: K } => ({
	...rest,
	kind,
	source,
	area,
	doc,
});

const on = (area: string, doc: string, rest?: Partial<KeySpec>) =>
	k("flag-on", "config", area, doc, rest);
const off = (area: string, doc: string, rest?: Partial<KeySpec>) =>
	k("flag-off", "config", area, doc, rest);
const str = (area: string, doc: string, rest?: Partial<KeySpec>) =>
	k("string", "config", area, doc, rest);
const secret = (area: string, doc: string, rest?: Partial<KeySpec>) =>
	k("secret", "config", area, doc, rest);
const url = (area: string, doc: string, rest?: Partial<KeySpec>) =>
	k("url", "config", area, doc, rest);
const num = (area: string, doc: string, defaultText: string, rest?: Partial<KeySpec>) =>
	k("number", "config", area, doc, { defaultText, ...rest });
const rawFlag = (area: string, doc: string, rest?: Partial<KeySpec>) =>
	k("raw", "config", area, doc, rest);
const json = (area: string, doc: string, rest?: Partial<KeySpec>) =>
	k("json", "config", area, doc, rest);
const word = (area: string, doc: string, values: readonly string[], rest?: Partial<KeySpec>) =>
	k("enum", "config", area, doc, { values, ...rest });
const only = <S extends KeySpec>(source: Source, spec: S): S => ({ ...spec, source });

const MODELS = "Models and gateway";
const AUTH = "Sign-in and sessions";
const DB = "Database and storage";
const CHAT = "Chat features";
const CODE = "Code panel and machines";
const MCP = "Connectors (MCP)";
const FILES = "Files, documents and reading";
const SANDBOX = "Sandbox and cloud environments";
const OFFICE = "Office editor and documents service";
const SHARE = "Sharing and artifacts";
const RUN = "Background work and timing";
const OPS = "Operations and observability";
const SEC = "Network safety";
const PUB = "Public app configuration";

/** The schema, keyed by variable name. Add a variable here first; a spec fails if code reads one that is missing. */
export const ENV_KEYS = {
	// --- Models and gateway ---
	OPENAI_BASE_URL: url(
		MODELS,
		"The OpenAI-compatible base URL (a Pystino gateway's /v1, or another endpoint). Empty: models are not available.",
		{ defaultText: "empty (no models)" }
	),
	OPENAI_API_KEY: secret(
		MODELS,
		"The shared key for a standalone endpoint. Leave empty against a gateway.",
		{ defaultText: "empty" }
	),
	USE_USER_TOKEN: off(MODELS, "Gateway mode: each user's own sign-in token is used for inference."),
	MODELS: json(MODELS, "JSON5 per-model overrides (artifacts, image limits, tool images).", {
		defaultText: "empty (no overrides)",
	}),
	TASK_MODEL: str(MODELS, "The fallback model for reasoning summaries. It does not write titles.", {
		defaultText: "empty (the first model)",
	}),
	TITLE_MODEL: str(
		MODELS,
		"A public model that titles chats (else each chat's own); a saved choice wins.",
		{
			defaultText: "empty",
		}
	),
	HIDDEN_MODELS: str(
		MODELS,
		"Comma-separated model ids hidden from users; the administrator's saved list wins.",
		{ defaultText: "empty" }
	),
	LLM_SUMMARIZATION: off(
		MODELS,
		"Titles and summaries are written by a model instead of the first words."
	),
	REASONING_SUMMARY: off(
		MODELS,
		"Ask models for a reasoning summary (read by name, not listed in the shipped defaults).",
		{ defaultText: "off" }
	),
	WEB_SEARCH_MODEL: str(
		MODELS,
		"The gateway search backend web search uses; overrides the administration screen.",
		{ defaultText: "empty (the screen's choice, then the group's search policy)" }
	),
	CHAT_IMAGE_MODEL: str(MODELS, "The gateway image model.", { defaultText: "empty (none)" }),
	CHAT_TRANSCRIPTION_MODEL: str(MODELS, "The gateway transcription model.", {
		defaultText: "empty (none)",
	}),
	CHAT_SPEECH_MODEL: str(MODELS, "The gateway text-to-speech model.", {
		defaultText: "empty (the first speech model)",
	}),
	TRANSCRIPTION_MODEL: str(MODELS, "The legacy dictation model name.", { defaultText: "empty" }),
	TRANSCRIPTION_BASE_URL: url(MODELS, "The legacy dictation endpoint.", { defaultText: "empty" }),
	CHAT_DICTATION: str(
		CHAT,
		"Dictation mode: browser, model or off, or an older word `parseDictationMode` still reads (the administrator's saved choice wins).",
		{ defaultText: "empty (decided from the legacy transcription settings)" }
	),
	RATE_LIMIT: str(
		MODELS,
		"Requests per user per minute for the chat endpoint (read by `usageLimits`).",
		{ defaultText: "empty (no limit)" }
	),
	USAGE_LIMITS: json(MODELS, "JSON5 per-model usage limits.", { defaultText: "{}" }),
	CHAT_USAGE_ENABLED: on(MODELS, "Usage figures from the gateway (need OPENAI_BASE_URL)."),
	EXA_API_KEY: secret(MODELS, "Key for the Exa web search connector.", {
		defaultText: "empty (connector not offered)",
	}),
	PYSTINO_VERSION: str(
		MODELS,
		"The Pystino release the kit pins, shown by the administration Services page.",
		{ defaultText: "empty" }
	),

	// --- Sign-in and sessions ---
	OPENID_CLIENT_ID: str(AUTH, "OpenID Connect client id; empty means sign-in is off.", {
		defaultText: "empty (no sign-in)",
	}),
	OPENID_CLIENT_SECRET: secret(AUTH, "OpenID Connect client secret."),
	OPENID_PROVIDER_URL: url(AUTH, "The identity provider's issuer URL."),
	OPENID_INTERNAL_URL: url(
		AUTH,
		"Where the server reaches the provider when that differs from the public address."
	),
	OPENID_LOGOUT_URL: url(AUTH, "The provider's end-session URL."),
	OPENID_SCOPES: str(AUTH, "Requested scopes (space-separated).", {
		defaultText: "the shipped list in .env",
	}),
	OPENID_NAME_CLAIM: str(AUTH, "The claim used as the display name.", { defaultText: "name" }),
	OPENID_TOLERANCE: str(AUTH, "Clock tolerance passed to the OpenID client.", {
		defaultText: "empty",
	}),
	OPENID_RESOURCE: str(AUTH, "The OAuth resource indicator.", { defaultText: "empty" }),
	OPENID_CONFIG: json(
		AUTH,
		"JSON5 object of extra OpenID client options. Invalid JSON stops sign-in setup, as before.",
		{ defaultText: "{}" }
	),
	OPENID_OFFLINE_ACCESS: str(
		AUTH,
		"Anything but `off` requests offline access (so any other word, including empty, is on).",
		{ defaultText: "on (any value other than off)" }
	),
	ALLOWED_USER_EMAILS: json(
		AUTH,
		"JSON list of email addresses allowed to sign in. Invalid JSON fails the sign-in callback, as before.",
		{ defaultText: "[]" }
	),
	ALLOWED_USER_DOMAINS: json(
		AUTH,
		"JSON list of email domains allowed to sign in. Invalid JSON fails the sign-in callback, as before.",
		{ defaultText: "[]" }
	),
	ALTERNATIVE_REDIRECT_URLS: json(
		AUTH,
		"Further sign-in redirect URLs: a JSON array of strings, each compared exactly (invalid JSON is an empty list, with a warning).",
		{ defaultText: "empty" }
	),
	AUTOMATIC_LOGIN: off(AUTH, "Redirect to the sign-in page when nobody is signed in."),
	COOKIE_NAME: str(AUTH, "The session cookie name.", { defaultText: "hf-chat" }),
	COOKIE_SAMESITE: word(
		AUTH,
		"The session cookie's SameSite. Anything else stops start-up of the auth module (a strict zod enum), as before.",
		["lax", "none", "strict"],
		{ defaultText: "empty (lax)" }
	),
	COOKIE_SECURE: k(
		"flag-tri",
		"config",
		AUTH,
		"Force the session cookie's Secure flag; empty leaves it to the dev/prod default.",
		{ defaultText: "empty (secure unless dev or ALLOW_INSECURE_COOKIES)" }
	),
	ALLOW_INSECURE_COOKIES: off(AUTH, "Allow the session cookie over plain HTTP."),
	ALLOW_IFRAME: off(AUTH, "Allow embedding the app in a frame (no frame-ancestors header)."),
	COUPLE_SESSION_WITH_COOKIE_NAME: str(AUTH, "Tie the session to another cookie of this name.", {
		defaultText: "empty (not coupled)",
	}),
	LOGOUT_ALSO_CLEAR_COOKIES: str(AUTH, "Cookie names also cleared at sign-out.", {
		defaultText: "empty",
	}),
	CHAT_MIGRATE_ISSUER_FROM: str(AUTH, "The old issuer to migrate accounts from, once.", {
		defaultText: "empty",
	}),
	ADMIN_TOKEN: secret(AUTH, "The administrator token for the no-sign-in case.", {
		defaultText: "empty (a random token each start)",
	}),
	ADMIN_API_SECRET: secret(AUTH, "The secret for the administration API header.", {
		defaultText: "empty",
	}),
	ADMIN_CLI_LOGIN: off(AUTH, "Administrator sign-in from the command line (only with no OpenID)."),
	CHAT_SECRET_KEY: only(
		"process",
		secret(
			AUTH,
			"The deployment secret that encrypts stored connector credentials and derives Office tokens.",
			{ defaultText: "empty (stored secrets are not encrypted)" }
		)
	),
	CHAT_ERASURE_TOKEN: secret(
		AUTH,
		"The gateway's service credential for /internal/* (not in .env).",
		{ defaultText: "empty (the endpoints refuse)" }
	),
	CODE_MACHINE_ISSUER: url(CODE, "The issuer a machine link's bearer must carry.", {
		defaultText: "OPENID_PROVIDER_URL",
	}),
	CODE_MACHINE_AUDIENCE: str(CODE, "The audience a machine link's bearer must carry.", {
		defaultText: "pystino-api",
	}),
	CODE_MACHINE_CLIENT_ID: str(CODE, "The enrollment CLI's OAuth client id.", {
		defaultText: "opencode-enrollment",
	}),
	CODE_MACHINE_FLOW: word(CODE, "How the machine signs in.", ["device", "loopback", "auto"], {
		defaultText: "auto",
		normalise: "trim-lower",
	}),
	CODE_GATEWAY_ORIGIN: url(CODE, "The gateway origin `galopin enroll` is told to use.", {
		defaultText: "empty (the browser's own origin)",
	}),

	// --- Database and storage ---
	MONGODB_URL: secret(
		DB,
		"The MongoDB connection string. Unset: an in-memory MongoDB (development only).",
		{ defaultText: "empty (in-memory)" }
	),
	CHAT_VALKEY_URL: only(
		"env",
		secret(
			DB,
			"The chat's event bus (ADR 0160): a Valkey/Redis URL; the kit sets redis://valkey:6379/1.",
			{ defaultText: "empty (in-process bus, Mongo polls)" }
		)
	),
	MONGODB_DB_NAME: str(DB, "The database name (`-test` is appended under test).", {
		defaultText: "chat-ui",
	}),
	MONGODB_DIRECT_CONNECTION: off(DB, "Connect to one MongoDB node directly."),
	MONGO_STORAGE_PATH: str(DB, "Where the in-memory MongoDB keeps its files.", {
		defaultText: "empty (a temporary directory)",
	}),
	CHAT_PG_URL: only(
		"env",
		secret(
			DB,
			"PostgreSQL connection string for knowledge search (never overridden by the database).",
			{ defaultText: "empty (knowledge search off)" }
		)
	),
	CHAT_BLOB_STORE: only(
		"env",
		word(DB, "Where file bytes live.", ["gridfs", "s3"], {
			defaultText: "gridfs",
			normalise: "trim-lower",
			parsedBy: "blobs/config.ts",
		})
	),
	CHAT_S3_ENDPOINT: only(
		"env",
		url(DB, "S3-compatible endpoint; empty means AWS S3.", { parsedBy: "blobs/config.ts" })
	),
	CHAT_S3_REGION: only(
		"env",
		str(DB, "S3 region.", {
			defaultText: "us-east-1 with an endpoint, else required",
			parsedBy: "blobs/config.ts",
		})
	),
	CHAT_S3_BUCKET: only(
		"env",
		str(DB, "S3 bucket (3-63 characters).", { parsedBy: "blobs/config.ts" })
	),
	CHAT_S3_ACCESS_KEY_ID: only(
		"env",
		secret(DB, "S3 access key id; both keys or neither.", { parsedBy: "blobs/config.ts" })
	),
	CHAT_S3_SECRET_ACCESS_KEY: only(
		"env",
		secret(DB, "S3 secret access key.", { parsedBy: "blobs/config.ts" })
	),
	CHAT_S3_FORCE_PATH_STYLE: only(
		"env",
		rawFlag(
			DB,
			"Path-style S3 addressing. Accepts true/1/yes and false/0/no (case-insensitive); anything else stops the blob store at its parser.",
			{ parsedBy: "blobs/config.ts", defaultText: "decided by the endpoint" }
		)
	),
	CHAT_S3_PREFIX: only(
		"env",
		str(DB, "Key prefix inside the bucket.", { parsedBy: "blobs/config.ts" })
	),
	CHAT_S3_SSE: only(
		"env",
		word(DB, "Server-side encryption.", ["AES256", "aws:kms"], {
			parsedBy: "blobs/config.ts",
			normalise: "trim",
		})
	),
	CHAT_S3_SSE_KMS_KEY_ID: only(
		"env",
		str(DB, "KMS key id with aws:kms.", { parsedBy: "blobs/config.ts" })
	),
	CHAT_S3_CREATE_BUCKET: only(
		"env",
		rawFlag(
			DB,
			"Create the bucket at start. Accepts true/1/yes and false/0/no; anything else stops the blob store at its parser.",
			{ parsedBy: "blobs/config.ts", defaultText: "off" }
		)
	),
	CHAT_FILE_RETENTION_DAYS: num(
		DB,
		"Days produced files are kept; 0 is no expiry.",
		"30 (not a whole number in range reads as the default)",
		{ parsedBy: "execution/deliverables.ts" }
	),
	CHAT_REPLICAS: num(
		CODE,
		"How many chat replicas run (the relay needs one).",
		"1 (below 1 or unreadable)"
	),

	// --- Chat features ---
	CHAT_CODE_MODE: on(CHAT, "Code mode for the chat; the administrator's saved choice wins."),
	CHAT_COMPACTION_PERCENT: num(
		CHAT,
		"Share of the model's context window (30 to 90) at which a long chat is summarised; the administrator's saved choice wins.",
		"80 (outside the range is clamped; unreadable reads as 80)",
		{ parsedBy: "compactionPercent.ts" }
	),
	CHAT_DELEGATION: on(
		CHAT,
		"Delegating work to sub-agents; the administrator's saved choice wins."
	),
	CHAT_MEMORY_ENABLED: on(CHAT, "Memory."),
	CHAT_KNOWLEDGE_ENABLED: on(CHAT, "Knowledge and projects."),
	CHAT_KNOWLEDGE_HYBRID: on(CHAT, "Hybrid (keyword and vector) knowledge search."),
	CHAT_ASK_USER_QUESTION_ENABLED: on(CHAT, "The model may ask the user a question mid-turn."),
	CHAT_AUTO_PERMISSIONS: on(CHAT, "Automatic review of tool permissions."),
	CHAT_SCHEDULES_ENABLED: on(CHAT, "Scheduled work (also gates background tasks)."),
	CHAT_SCHEDULES_MAX_PER_USER: num(
		CHAT,
		"Most schedules one user may have.",
		"20 (not a positive whole number reads as the default)"
	),
	CHAT_CODE_TOOL_ENABLED: off(CHAT, "Offer the `execute_code` tool."),
	CHAT_CODE_EXECUTION: word(
		CHAT,
		"Where code runs. Anything else logs a warning and means browser.",
		["browser", "server", "off"],
		{ defaultText: "browser", normalise: "trim-lower" }
	),
	CHAT_CODE_RUN_TIMEOUT_SECONDS: num(
		CHAT,
		"Seconds one browser-sandbox run may take.",
		"60 (held between 5 and 300)"
	),
	CHAT_CODE_EXECUTION_DEADLINE_SECONDS: num(
		CHAT,
		"Test-only: replaces the code-run deadline.",
		"derived from the run limit (held between 1 s and 1 h)"
	),
	CODE_PAUSED_WAIT_MS: num(
		CHAT,
		"How long a backgrounded code run may hold a turn.",
		"900000 (held between 2 and 60 minutes)"
	),
	CHAT_CONSOLE_ENABLED: off(CHAT, "Link to the gateway console for administrators."),
	CHAT_PSEUDO_LOCALE: off(CHAT, "Offer the pseudo-locale (always on in development)."),
	CHAT_PYODIDE_PYPI_DISABLED: off(
		CHAT,
		"Disable package installs from PyPI in the browser sandbox (the variable says disabled: ON here means disabled)."
	),
	CHAT_SKILLS_DISABLED: only(
		"process",
		str(CHAT, "Comma-separated seeded skill names turned off for the deployment.", {
			defaultText: "empty (all on)",
		})
	),
	CHAT_SLIDES_DEFAULTS: json(CHAT, "Administrator slide defaults (JSON); the saved value wins.", {
		defaultText: "empty",
	}),
	ADMIN_INSTRUCTIONS: str(CHAT, "Instructions added to every chat; the saved value wins.", {
		defaultText: "empty",
	}),
	ADMIN_INSTRUCTIONS_VISIBLE: str(
		CHAT,
		"Whether users may see the administrator instructions (read by `adminInstructions`, saved value wins).",
		{ defaultText: "empty" }
	),
	STARTER_SUGGESTIONS: str(CHAT, "Starter suggestions on a new chat; the saved value wins.", {
		defaultText: "empty",
	}),
	CHAT_BROWSER_ENABLED: off(CHAT, "Browser use; the saved value wins."),
	CHAT_BROWSER_MAX_FILE_MB: num(
		CHAT,
		"Largest file the browser may download into the chat, in MB.",
		"the browser module's default (clamped)"
	),
	CHAT_BROWSER_SITES_ALLOW: str(CHAT, "Sites the browser may open (list).", {
		defaultText: "empty",
	}),
	CHAT_BROWSER_SITES_DENY: str(CHAT, "Sites the browser may not open (list).", {
		defaultText: "empty",
	}),
	MCP_APPS: str(
		MCP,
		"How MCP apps run: off, deployment or all, read by `parseAppsMode` (the saved value wins).",
		{ defaultText: "per `appsMode.parse`" }
	),
	FETCH_BACKEND: str(CHAT, "Retired (ADR 0167): no longer read; one warning at boot if set."),
	PLAYWRIGHT_WS_ENDPOINT: str(
		CHAT,
		"The browser service websocket (slides, diagrams). When set, web fetch falls back to it for pages a direct read cannot render.",
		{
			defaultText: "empty (off)",
		}
	),
	CHAT_WEBFETCH_CACHE_DAYS: num(
		CHAT,
		"Days a fetched page is cached; 0 turns it off.",
		"7 (max 365)"
	),
	CHAT_WEBFETCH_FRESH_MINUTES: num(
		CHAT,
		"Minutes a cached page is reused without a new download.",
		"10 (max 1440)"
	),
	CHAT_TURN_MAX_MINUTES: num(
		CHAT,
		"Hard cap on one chat turn. Time a sub-agent works is not counted.",
		"30 (at least 1)",
		{
			readAsInt: true,
		}
	),
	CHAT_STREAM_IDLE_TIMEOUT_MS: num(
		CHAT,
		"Longest silence inside a model stream.",
		"300000 (at least 30000)",
		{ readAsInt: true }
	),
	CHAT_STREAM_TOOLCALL_IDLE_TIMEOUT_MS: num(
		CHAT,
		"Longest silence once a tool call has started.",
		"1200000 (never below the base limit)",
		{ readAsInt: true }
	),
	AUTO_REVIEW_TIMEOUT_SECONDS: num(
		CHAT,
		"Time the permission reviewer's model call may take.",
		"20 (at least 1)"
	),
	AUTO_REVIEW_WATCHDOG_SECONDS: num(CHAT, "Watchdog for a review in progress.", "60 (at least 1)"),
	ENABLE_DATA_EXPORT: off(CHAT, "Let users export their data."),

	// --- Code panel and machines ---
	CODE_AGENTS_ENABLED: off(CODE, "The code panel and agents."),
	CODE_FILES_ENABLED: on(
		CODE,
		"Files in the code panel (needs CODE_AGENTS_ENABLED); the shape of a kill switch."
	),
	CODE_FILE_WRITE_ENABLED: on(CODE, "Writing files in the code panel."),
	CODE_TERMINAL_ENABLED: off(
		CODE,
		"The terminal in the code panel (an opt-in, unlike CODE_FILES_ENABLED)."
	),
	CODE_RELAYED_COORDINATION_ENABLED: on(CODE, "Relayed coordination between agents."),
	LOCAL_CONNECTORS_ENABLED: off(CODE, "Connectors that run on the user's own computer."),
	GALOPIN_DIST_DIR: str(CODE, "Where the built `galopin` binaries are served from.", {
		defaultText: "/app/galopin-dist",
	}),
	CHAT_WAKE_DEBOUNCE_MS: num(CODE, "Test-only: agent wake debounce.", "20000"),
	CHAT_WAKE_TICK_MS: num(CODE, "Test-only: agent wake tick.", "10000"),
	CHAT_WAKE_TEST_SKIP_SUB_PREFIX: str(
		CODE,
		"Test-only: skip wakes for users whose subject starts with this.",
		{ defaultText: "empty" }
	),

	// --- Connectors (MCP) ---
	MCP_SERVERS: json(MCP, "JSON list of connectors offered by the deployment.", {
		defaultText: "[]",
	}),
	MCP_FORWARD_HF_USER_TOKEN: off(MCP, "Forward the user's token to HF-hosted connectors."),
	MCP_DISABLE_ELICITATION: off(
		MCP,
		"Turn connector questions off (the variable says disable: ON here means disabled)."
	),
	MCP_ELICITATION_TIMEOUT_MS: num(MCP, "How long a connector question waits.", "3600000"),
	MCP_TOOL_TIMEOUT_MS: num(MCP, "How long a connector may take to respond.", "120000"),
	MCP_ALLOW_INSECURE_URLS: only(
		"env",
		off(
			SEC,
			"Allow plain-HTTP and private connector URLs (environment only, so a database row cannot widen it)."
		)
	),
	MCP_INTERNAL_HOSTS: only(
		"env",
		str(SEC, "Hosts connectors may reach on the internal network (comma list; environment only).", {
			defaultText: "empty",
		})
	),
	CHAT_FETCH_ALLOW_INTERNAL_NETWORKS: only(
		"env",
		off(SEC, "Let web fetch reach private networks (environment only).")
	),

	// --- Files, documents and reading ---
	CHAT_OCR_BASE_URL: url(
		FILES,
		"A document reader's OpenAI-compatible endpoint, bypassing the gateway.",
		{ defaultText: "empty (the gateway's reader)" }
	),
	CHAT_OCR_API_KEY: secret(FILES, "Key for the direct document reader."),
	CHAT_OCR_MODEL: str(
		FILES,
		"The document reader model. Required when CHAT_OCR_BASE_URL is set (start-up refuses otherwise).",
		{ defaultText: "empty" }
	),
	CHAT_OCR_TIMEOUT_MS: num(
		FILES,
		"How long the document reader may take.",
		"180000 (unreadable or not positive reads as the default)"
	),
	CHAT_PDF_IMAGE_PAGES: num(
		FILES,
		"Image pages asked of the reader for a PDF; 0 is off.",
		"20 (unreadable reads as the default)"
	),
	CHAT_GOTENBERG_URL: url(
		OFFICE,
		"Where the chat reaches Gotenberg (the `office` profile); empty is off.",
		{ defaultText: "empty (off)" }
	),
	CHAT_DOCUMENTS_URL: url(OFFICE, "Where the chat reaches the document service.", {
		defaultText: "empty (off)",
	}),
	CHAT_DOCUMENTS_SECRET: secret(
		OFFICE,
		"The shared secret for the document service; with the URL, turns `doc_*` on."
	),
	CHAT_REDACTION_URL: url(
		OFFICE,
		"Where the chat reaches the redaction service health check (administration Services page only).",
		{ defaultText: "empty (the kit's own address)" }
	),
	CHAT_EURO_OFFICE_URL: url(OFFICE, "Where browsers reach a Euro-Office Document Server.", {
		defaultText: "empty (off)",
	}),
	CHAT_EURO_OFFICE_INTERNAL_URL: url(OFFICE, "Where Cerea reaches the Document Server itself."),
	CHAT_EURO_OFFICE_CALLBACK_URL: url(OFFICE, "Where the Document Server reaches Cerea.", {
		defaultText: "the public origin",
	}),
	CHAT_EURO_OFFICE_JWT_SECRET: only(
		"process",
		secret(OFFICE, "The Document Server JWT secret (never from the database).")
	),

	// --- Sharing and artifacts ---
	ARTIFACT_SHARING_ENABLED: on(
		SHARE,
		"Artifact share links; the administrator's saved toggle wins."
	),
	ARTIFACT_MAX_VERSIONS: num(
		SHARE,
		"Versions kept per artifact; the saved value wins.",
		"unlimited (empty or 0)"
	),
	ARTIFACT_SHARE_ORIGIN: url(SHARE, "The share subdomain's full origin.", {
		defaultText: "empty (links live on the app's origin)",
	}),
	ARTIFACT_SHARE_PATH: str(SHARE, "The path prefix share links carry.", {
		defaultText: "<base>/s",
	}),

	// --- Sandbox and cloud environments (environment only) ---
	SANDBOX: only(
		"env",
		word(SANDBOX, "The server code sandbox.", ["off", "local", "remote"], {
			defaultText: "off",
			normalise: "trim-lower",
			parsedBy: "sandbox/config.ts",
		})
	),
	SANDBOX_MANAGER_URL: only(
		"env",
		url(SANDBOX, "The sandbox manager's address.", { parsedBy: "sandbox/config.ts" })
	),
	SANDBOX_MANAGER_TOKEN: only(
		"env",
		secret(SANDBOX, "The sandbox manager's token.", { parsedBy: "sandbox/config.ts" })
	),
	SANDBOX_MANAGER_TLS_INSECURE: only(
		"env",
		rawFlag(
			SANDBOX,
			"Skip TLS verification to the sandbox manager. Exactly `true` turns it on; anything else keeps verification on (a typo is reported by the sandbox module).",
			{ parsedBy: "sandbox/config.ts" }
		)
	),
	CLOUD_ENVIRONMENTS: only(
		"env",
		word(SANDBOX, "Cloud environments (hosted agent machines).", ["off", "local", "remote"], {
			defaultText: "off",
			normalise: "trim-lower",
			parsedBy: "sandbox/cloudConfig.ts",
		})
	),
	CLOUD_MANAGER_URL: only(
		"env",
		url(SANDBOX, "The cloud manager's address.", { parsedBy: "sandbox/cloudConfig.ts" })
	),
	CLOUD_MANAGER_TOKEN: only(
		"env",
		secret(SANDBOX, "The cloud manager's token.", { parsedBy: "sandbox/cloudConfig.ts" })
	),
	CLOUD_MANAGER_TLS_INSECURE: only(
		"env",
		rawFlag(
			SANDBOX,
			"Skip TLS verification to the cloud manager (same strict reading as the sandbox's).",
			{ parsedBy: "sandbox/cloudConfig.ts" }
		)
	),
	CLOUD_ENV_CEREA_URL: only(
		"env",
		url(SANDBOX, "Where a cloud environment reaches Cerea.", { defaultText: "PUBLIC_ORIGIN" })
	),
	CLOUD_ENV_GATEWAY_URL: only(
		"env",
		url(SANDBOX, "Where a cloud environment reaches the gateway.", {
			defaultText: "CODE_GATEWAY_ORIGIN, then OPENAI_BASE_URL",
		})
	),
	SANDBOX_MACHINES_ENABLED: only(
		"env",
		rawFlag(
			SANDBOX,
			"Retired: the value `true` (any case) is reported as a problem and leaves cloud environments off.",
			{
				parsedBy: "sandbox/cloudConfig.ts",
			}
		)
	),
	SANDBOX_MACHINES_PER_USER: only(
		"env",
		num(SANDBOX, "Cloud environments one user may have.", "3")
	),
	CLOUD_ENVIRONMENTS_ENABLED: k(
		"flag-on",
		"config",
		SANDBOX,
		"The administrator's switch for cloud environments: exactly `false` turns them off; read only from the saved row.",
		{ savedOnly: true }
	),

	// --- Background work and timing ---
	BACKGROUND_TASKS_MAX_PER_USER: num(
		RUN,
		"Background tasks running per user.",
		"3 (not a positive whole number reads as the default)"
	),
	BACKGROUND_TASKS_STALE_MS: num(
		RUN,
		"Test-only: a running task with no heartbeat this long lost its process.",
		"120000"
	),
	BACKGROUND_TASKS_SWEEP_MS: num(RUN, "Test-only: how often stale tasks are swept.", "60000"),
	GENERATION_HEARTBEAT_MS: num(RUN, "Test-only: generation heartbeat.", "10000"),
	GENERATION_REAP_AFTER_MS: num(
		RUN,
		"Test-only: a generation with no heartbeat this long is reaped.",
		"90000"
	),
	GENERATION_REAP_INTERVAL_MS: num(RUN, "Test-only: how often generations are reaped.", "60000"),
	PARKED_SWEEP_INTERVAL_MS: num(RUN, "Test-only: how often parked tool calls are swept.", "10000"),
	DELIVERABLE_SWEEP_INTERVAL_MS: num(RUN, "How often expired produced files are swept.", "3600000"),

	// --- Operations and observability ---
	LOG_LEVEL: str(OPS, "The log level (a pino level name).", { defaultText: "info" }),
	METRICS_ENABLED: off(OPS, "Serve Prometheus metrics."),
	METRICS_PORT: num(
		OPS,
		"The metrics port.",
		"5565 (invalid logs a warning and keeps the metrics server off)"
	),
	ENABLE_CONFIG_MANAGER: off(
		OPS,
		"Let administrators save settings in the database (the overlay)."
	),
	CHAT_VAPID_PUBLIC_KEY: str(
		OPS,
		"Web Push public key (base64url); with the private key and subject turns push on.",
		{ defaultText: "empty (push off)" }
	),
	CHAT_VAPID_PRIVATE_KEY: secret(OPS, "Web Push private key."),
	CHAT_VAPID_SUBJECT: str(OPS, "Web Push contact subject (a mailto: or https: URL)."),

	// --- Public app configuration (also read by the browser) ---
	PUBLIC_ORIGIN: url(PUB, "The app's public origin; empty uses the request's own.", {
		public: true,
		defaultText: "empty (the request origin)",
	}),
	PUBLIC_APP_NAME: str(PUB, "The app's name.", { public: true, defaultText: "Cerea" }),
	PUBLIC_APP_ASSETS: str(PUB, "The directory of logos and favicons in static/.", {
		public: true,
		defaultText: "chatui",
	}),
	PUBLIC_APP_DESCRIPTION: str(PUB, "The description used in page metadata and the intro.", {
		public: true,
	}),
	PUBLIC_APPLE_APP_ID: str(PUB, "Apple Smart App Banner id.", {
		public: true,
		defaultText: "empty (no banner)",
	}),
	PUBLIC_ANNOUNCEMENT_BANNERS: json(PUB, "JSON5 list of announcement banners.", {
		public: true,
		defaultText: "[]",
	}),
	PUBLIC_CAVEAT: str(PUB, "The line under the input; empty uses the translated default.", {
		public: true,
	}),
	PUBLIC_COMMIT_SHA: str(PUB, "The build's commit (injected).", { public: true }),
	PUBLIC_FEATURE_ANNOUNCEMENTS: str(PUB, "Which feature announcement is active.", { public: true }),
	PUBLIC_GOOGLE_ANALYTICS_ID: str(PUB, "Google Analytics id substituted into the page.", {
		public: true,
		defaultText: "empty",
	}),
	PUBLIC_PLAUSIBLE_SCRIPT_URL: url(PUB, "Plausible script URL.", {
		public: true,
		defaultText: "empty (off)",
	}),
	PUBLIC_TURIN_PHRASES: str(
		PUB,
		"Rotating greetings beside the logo; `false` or empty is the plain name.",
		{ public: true }
	),
} as const satisfies Record<string, KeySpec>;

export type EnvKey = keyof typeof ENV_KEYS;

/** Variables the code reads that are not application configuration (runtime, build or container). */
export const NOT_CONFIGURATION: readonly string[] = [
	"BASE_URL",
	// Docker build variables in `.env`, read by the build and the adapter, not by application code.
	"APP_BASE",
	"BODY_SIZE_LIMIT",
	// The Node adapter's own, read again for the browser extension's endpoint (`machineServer.ts`).
	"ADDRESS_HEADER",
	"XFF_DEPTH",
	"MODE",
	// Vite built-in, import.meta.env.DEV.
	"DEV",
	"PORT",
	"PUBLIC_VERSION",
	"LD_LIBRARY_PATH",
	"XDG_CACHE_HOME",
];

type FlagKind = "flag-on" | "flag-off";

/** The typed value of one key. */
export type ValueOf<K extends EnvKey> = (typeof ENV_KEYS)[K]["kind"] extends FlagKind
	? boolean
	: (typeof ENV_KEYS)[K]["kind"] extends "flag-tri"
		? boolean | undefined
		: string;

/** Keys read only through the administrator's saved row; `appConfig` does not offer them (a spec keeps this list equal to the `savedOnly` flags). */
export type SavedOnlyKey = "CLOUD_ENVIRONMENTS_ENABLED";

export type EnvConfig = { readonly [K in Exclude<EnvKey, SavedOnlyKey>]: ValueOf<K> };

/**
 * The one boolean parser. Exact string comparison, as the call sites had it:
 * - `on`:  `raw !== "false"`
 * - `off`: `raw === "true"`
 * - tri-state: unset or empty is `undefined`, otherwise `raw === "true"`.
 */
export function parseFlag(kind: "flag-on" | "flag-off", raw: string | undefined | null): boolean;
export function parseFlag(kind: "flag-tri", raw: string | undefined | null): boolean | undefined;
export function parseFlag(
	kind: FlagKind | "flag-tri",
	raw: string | undefined | null
): boolean | undefined;
export function parseFlag(kind: FlagKind | "flag-tri", raw: string | undefined | null) {
	if (kind === "flag-on") return raw !== "false";
	if (kind === "flag-off") return raw === "true";
	return raw === "" || raw === undefined || raw === null ? undefined : raw === "true";
}

/** The typed value of `key` from a raw string: the booleans parsed, every other kind as given (`""` when unset). */
export function parseValue(
	key: EnvKey,
	raw: string | undefined | null
): string | boolean | undefined {
	const spec: KeySpec = ENV_KEYS[key];
	if (spec.kind === "flag-on" || spec.kind === "flag-off" || spec.kind === "flag-tri") {
		return parseFlag(spec.kind, raw);
	}
	return raw ?? "";
}

/**
 * What the schema considers well-formed, per key. Used only to report (`parseEnv().warnings`): a value
 * that fails here is NOT rejected, it behaves exactly as it did before this schema existed.
 */
function wellFormed(spec: KeySpec): z.ZodType<string | undefined> {
	const optional = (t: z.ZodType<string>) => t.optional();
	switch (spec.kind) {
		case "flag-on":
		case "flag-off":
		case "flag-tri":
			return optional(z.union([z.literal(""), z.literal("true"), z.literal("false")]));
		case "enum": {
			// Normalise exactly as the reading site does, so a value the site accepts is never reported.
			const values = spec.values ?? [];
			const fold = (v: string) =>
				spec.normalise === "trim-lower"
					? v.trim().toLowerCase()
					: spec.normalise === "trim"
						? v.trim()
						: v;
			return optional(
				z
					.string()
					.refine((v) => fold(v) === "" || values.includes(fold(v)), "not a recognised value")
			);
		}
		case "number":
			return optional(
				z.string().refine((v) => {
					const t = v.trim();
					if (t === "") return true;
					// parseInt-read keys accept a leading whole number (`45min`).
					if (spec.readAsInt) return /^[+-]?\d/.test(t);
					return Number.isFinite(Number(t));
				}, "not a number")
			);
		case "url":
			return optional(
				z.string().refine((v) => {
					if (v.trim() === "") return true;
					try {
						new URL(v.trim());
						return true;
					} catch {
						return false;
					}
				}, "not a URL")
			);
		case "json":
		case "raw":
		default:
			// Own parser or free-form: nothing to say here.
			return optional(z.string());
	}
}

/** The zod schema of the whole environment: every declared key, optional, strings as the environment gives them. */
export const envSchema = z.object(
	Object.fromEntries(
		Object.entries(ENV_KEYS).map(([key, spec]) => [key, wellFormed(spec)])
	) as Record<EnvKey, z.ZodType<string | undefined>>
);

export interface EnvWarning {
	key: EnvKey;
	/** The reason, never the value: several keys are secrets. */
	message: string;
}

/**
 * Parse the environment once. Returns the frozen typed object and the warnings; never throws and
 * never changes what a value means: an invalid value is reported and then read the old way.
 *
 * `read` is a key-to-raw-value lookup (the process environment, or the config manager's view).
 */
export function parseEnv(read: (key: EnvKey, spec: KeySpec) => string | undefined): {
	config: EnvConfig;
	warnings: EnvWarning[];
} {
	const values: Record<string, string | boolean | undefined> = {};
	const raws: Record<string, string | undefined> = {};
	for (const key of Object.keys(ENV_KEYS) as EnvKey[]) {
		const raw = read(key, ENV_KEYS[key]);
		raws[key] = raw;
		values[key] = parseValue(key, raw);
	}
	const warnings: EnvWarning[] = [];
	const result = envSchema.safeParse(raws);
	if (!result.success) {
		for (const issue of result.error.issues) {
			const key = issue.path[0] as EnvKey;
			const spec = ENV_KEYS[key];
			warnings.push({ key, message: describeProblem(spec, issue.message) });
		}
	}
	return { config: Object.freeze(values) as EnvConfig, warnings };
}

function describeProblem(spec: KeySpec, zodMessage: string): string {
	const see = spec.parsedBy ? `; see ${spec.parsedBy}` : "";
	switch (spec.kind) {
		case "flag-on":
			return 'expects "true" or "false"; any value other than "false" is read as on';
		case "flag-off":
			return 'expects "true" or "false"; any value other than "true" is read as off';
		case "flag-tri":
			return 'expects "true" or "false"; any value other than "true" is read as false';
		case "enum":
			// What an unrecognised word does differs per site (a default, a warning or a refusal to start).
			return `is not a recognised value (${(spec.values ?? []).join(", ")})${see}`;
		case "number":
			return `is not a plain number; the code that reads it decides what that means${see}`;
		default:
			return zodMessage;
	}
}
