import { base } from "#lib/utils/base.ts";
import { appConfig } from "#lib/server/appConfig.ts";

/**
 * The Euro-Office (ONLYOFFICE-compatible) Document Server Cerea is connected to, or null.
 *
 * Four settings, all from the environment:
 * - `CHAT_EURO_OFFICE_URL`: where the *browser* reaches the server (it loads `api.js` from there).
 * - `CHAT_EURO_OFFICE_JWT_SECRET`: the secret shared with the server (its `JWT_SECRET`).
 * - `CHAT_EURO_OFFICE_INTERNAL_URL` (optional): where Cerea itself reaches the server, when that is
 *   not the public URL (a compose service name, say).
 * - `CHAT_EURO_OFFICE_CALLBACK_URL` (optional): where the *server* reaches Cerea (the app's base
 *   path included, `http://chat:3000/chat`); the public origin when unset.
 *
 * Without the URL and the secret nothing is configured and files keep their ordinary viewers. A
 * half-set or malformed configuration is also "off", and `euroOfficeProblems` says why, once at
 * boot (`logEuroOfficeAtBoot`) and on the admin Services page: a mistake here must never take the
 * chat down, it only keeps the editor off.
 */
export interface EuroOfficeConfig {
	/** Public base URL of the Document Server, no trailing slash. */
	publicUrl: string;
	/** Base URL Cerea calls (command service, result downloads); the public URL when unset. */
	internalUrl: string;
	/** Base URL the Document Server calls Cerea at, no trailing slash, base path included. */
	callbackBase: string;
	secret: string;
}

/** Shortest secret taken seriously: it signs every call in both directions. */
export const MIN_SECRET_LENGTH = 32;

/** The raw settings, as the environment holds them. */
export interface EuroOfficeEnv {
	url?: string;
	secret?: string;
	internalUrl?: string;
	callbackUrl?: string;
	/** Cerea's own public origin (`PUBLIC_ORIGIN`): the callback default, and the page's scheme. */
	publicOrigin?: string;
	/** The app's base path (`/chat`). */
	basePath?: string;
}

export type EuroOfficeState =
	| { state: "off" }
	| { state: "invalid"; problems: string[] }
	| { state: "on"; config: EuroOfficeConfig };

/** A clean `http(s)` base URL (no credentials, query or fragment, no trailing slash), or why not. */
function parseBase(raw: string | undefined): { url: string } | { error: string } | null {
	const text = String(raw ?? "").trim();
	if (!text) return null;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return { error: "is not a valid URL" };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { error: "must start with http:// or https://" };
	}
	if (url.username || url.password) return { error: "must not contain a user name or password" };
	if (url.search || url.hash) return { error: "must not contain a query or a #" };
	return { url: `${url.origin}${url.pathname.replace(/\/+$/, "")}` };
}

/**
 * Read and check the settings. Pure: the environment goes in, a verdict comes out, so every rule has
 * a test. The messages name the variable and what to change; they carry no secret.
 */
export function readEuroOfficeEnv(env: EuroOfficeEnv): EuroOfficeState {
	const secret = String(env.secret ?? "").trim();
	const urlRaw = String(env.url ?? "").trim();
	if (!urlRaw && !secret && !env.internalUrl && !env.callbackUrl) return { state: "off" };

	const problems: string[] = [];
	if (!urlRaw) {
		problems.push(
			"CHAT_EURO_OFFICE_URL is empty: set it to the address your users' browsers reach the Euro-Office server at, or clear the other CHAT_EURO_OFFICE_* settings"
		);
	}
	const publicUrl = parseBase(urlRaw);
	if (publicUrl && "error" in publicUrl) problems.push(`CHAT_EURO_OFFICE_URL ${publicUrl.error}`);
	if (!secret) {
		problems.push(
			"CHAT_EURO_OFFICE_JWT_SECRET is empty: set it to the Euro-Office server's JWT secret"
		);
	} else if (secret.length < MIN_SECRET_LENGTH) {
		problems.push(
			`CHAT_EURO_OFFICE_JWT_SECRET is shorter than ${MIN_SECRET_LENGTH} characters: use a longer secret on both sides`
		);
	}
	const internal = parseBase(env.internalUrl);
	if (internal && "error" in internal) {
		problems.push(`CHAT_EURO_OFFICE_INTERNAL_URL ${internal.error}`);
	}
	const callback = parseBase(env.callbackUrl);
	if (callback && "error" in callback) {
		problems.push(`CHAT_EURO_OFFICE_CALLBACK_URL ${callback.error}`);
	}
	const origin = parseBase(env.publicOrigin);
	const originUrl = origin && "url" in origin ? origin.url : "";
	const basePath = String(env.basePath ?? "").replace(/\/+$/, "");
	let callbackBase = "";
	if (callback && "url" in callback) {
		callbackBase = callback.url;
		if (basePath && !new URL(callbackBase).pathname.replace(/\/+$/, "").endsWith(basePath)) {
			problems.push(
				`CHAT_EURO_OFFICE_CALLBACK_URL must include the app's path (${basePath}), for example http://chat:3000${basePath}`
			);
		}
	} else if (!callback && originUrl) {
		callbackBase = `${originUrl}${basePath}`;
	} else if (!callback) {
		problems.push(
			"CHAT_EURO_OFFICE_CALLBACK_URL is empty and PUBLIC_ORIGIN is not set: say where the Euro-Office server reaches this chat"
		);
	}
	// A page served over https cannot load a script from plain http: the browser blocks it silently.
	if (
		publicUrl &&
		"url" in publicUrl &&
		originUrl.startsWith("https:") &&
		publicUrl.url.startsWith("http:")
	) {
		problems.push(
			"CHAT_EURO_OFFICE_URL is http:// but the chat is served over https://: browsers block the editor. Serve the Euro-Office server over https"
		);
	}
	if (problems.length > 0) return { state: "invalid", problems };
	if (!publicUrl || !("url" in publicUrl)) return { state: "off" };
	return {
		state: "on",
		config: {
			publicUrl: publicUrl.url,
			internalUrl: internal && "url" in internal ? internal.url : publicUrl.url,
			callbackBase,
			secret,
		},
	};
}

/** The settings from this process's environment. The secret is never read from the config store: a secret the database could change would not protect anything. */
export function euroOfficeState(): EuroOfficeState {
	return readEuroOfficeEnv({
		url: appConfig.CHAT_EURO_OFFICE_URL,
		secret: appConfig.CHAT_EURO_OFFICE_JWT_SECRET,
		internalUrl: appConfig.CHAT_EURO_OFFICE_INTERNAL_URL,
		callbackUrl: appConfig.CHAT_EURO_OFFICE_CALLBACK_URL,
		publicOrigin: appConfig.PUBLIC_ORIGIN,
		basePath: base,
	});
}

export function euroOfficeConfig(): EuroOfficeConfig | null {
	const state = euroOfficeState();
	return state.state === "on" ? state.config : null;
}

export function isEuroOfficeEnabled(): boolean {
	return euroOfficeConfig() !== null;
}

/**
 * The server's own address as Cerea must call it: a URL the server handed back (a result
 * download) is only followed when it points at the server Cerea is configured for, and is
 * reached at the internal address. Anything else is refused: the callback body is only as
 * trustworthy as the secret, and the secret does not make arbitrary hosts safe to fetch.
 */
export function toServerUrl(raw: string, cfg: EuroOfficeConfig): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username || url.password) return null;
	for (const known of [cfg.publicUrl, cfg.internalUrl].map((u) => new URL(u))) {
		const prefix = known.pathname.replace(/\/+$/, "");
		// Same origin (scheme, host and port) and the same path prefix, at a segment boundary
		// (`/office` must not match `/office-evil`), and no `..` to climb out of it.
		if (url.origin !== known.origin) continue;
		if (!`${url.pathname}/`.startsWith(`${prefix}/`)) continue;
		if (url.pathname.split("/").includes("..")) continue;
		const internal = new URL(cfg.internalUrl);
		const internalPrefix = internal.pathname.replace(/\/+$/, "");
		return `${internal.origin}${internalPrefix}${url.pathname.slice(prefix.length)}${url.search}`;
	}
	return null;
}

/** Log the verdict once at boot: the exact settings to change when the editor stays off. */
export function logEuroOfficeAtBoot(
	log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void },
	state: EuroOfficeState = euroOfficeState()
): void {
	if (state.state === "on") {
		log.info(
			{ url: state.config.publicUrl, internal: state.config.internalUrl },
			"[euro-office] Office editor connected"
		);
	} else if (state.state === "invalid") {
		for (const problem of state.problems) {
			log.error({}, `[euro-office] Office editor stays off: ${problem}`);
		}
	}
}
