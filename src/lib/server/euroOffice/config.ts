import { base } from "$app/paths";
import { config } from "$lib/server/config";

/**
 * The Euro-Office (ONLYOFFICE-compatible) Document Server Cerea is connected to, or null.
 *
 * Three settings, all from the environment:
 * - `CHAT_EURO_OFFICE_URL`: where the *browser* reaches the server (it loads `api.js` from there).
 * - `CHAT_EURO_OFFICE_JWT_SECRET`: the secret shared with the server (its `JWT_SECRET`).
 * - `CHAT_EURO_OFFICE_INTERNAL_URL` (optional): where Cerea itself reaches the server, when that is
 *   not the public URL (a compose service name, say).
 * - `CHAT_EURO_OFFICE_CALLBACK_URL` (optional): where the *server* reaches Cerea (the app's base
 *   path included, `http://chat:3000/chat`); the public origin when unset.
 *
 * Without the URL and the secret nothing is configured and files keep their ordinary viewers.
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

function cleanUrl(raw: unknown): string {
	const text = String(raw ?? "").trim();
	if (!text) return "";
	try {
		const url = new URL(text);
		if (url.protocol !== "http:" && url.protocol !== "https:") return "";
		return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	} catch {
		return "";
	}
}

export function euroOfficeConfig(): EuroOfficeConfig | null {
	const publicUrl = cleanUrl(config.CHAT_EURO_OFFICE_URL);
	// From the process environment, not the config store: a secret the database could change would not protect it.
	const secret = String(process.env.CHAT_EURO_OFFICE_JWT_SECRET ?? "").trim();
	if (!publicUrl || secret.length < MIN_SECRET_LENGTH) return null;
	const internalUrl = cleanUrl(config.CHAT_EURO_OFFICE_INTERNAL_URL) || publicUrl;
	const callbackBase =
		cleanUrl(config.CHAT_EURO_OFFICE_CALLBACK_URL) ||
		(cleanUrl(config.PUBLIC_ORIGIN) ? `${cleanUrl(config.PUBLIC_ORIGIN)}${base}` : "");
	if (!callbackBase) return null;
	return { publicUrl, internalUrl, callbackBase, secret };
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
	for (const base of [cfg.publicUrl, cfg.internalUrl]) {
		const known = new URL(base);
		const prefix = known.pathname.replace(/\/+$/, "");
		if (url.origin === known.origin && (url.pathname + "/").startsWith(`${prefix}/`)) {
			const rest = url.pathname.slice(prefix.length);
			const internal = new URL(cfg.internalUrl);
			const internalPrefix = internal.pathname.replace(/\/+$/, "");
			return `${internal.origin}${internalPrefix}${rest}${url.search}`;
		}
	}
	return null;
}
