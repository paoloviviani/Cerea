import { createHmac } from "node:crypto";
import { config } from "$lib/server/config";

/**
 * The CryptPad instance Cerea shows Office files in, or null.
 *
 * One setting: `CHAT_CRYPTPAD_URL`, where the *browser* reaches CryptPad's main origin (it loads
 * `<url>/cryptpad-api.js` from there and frames `<url>/integration/`). CryptPad runs the Office
 * editors and the file converter in the browser; Cerea never calls it from the server. The
 * session key is derived from `CHAT_CRYPTPAD_KEY_SECRET` or, failing that, `CHAT_SECRET_KEY`
 * (environment only): without one of them nothing is configured.
 */
export interface CryptpadConfig {
	/** Public main-origin URL of CryptPad, no trailing slash. */
	publicUrl: string;
	secret: string;
}

export function cryptpadConfig(): CryptpadConfig | null {
	const raw = String(config.CHAT_CRYPTPAD_URL ?? "").trim();
	if (!raw) return null;
	let publicUrl: string;
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		publicUrl = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	} catch {
		return null;
	}
	const secret = String(
		process.env.CHAT_CRYPTPAD_KEY_SECRET ?? process.env.CHAT_SECRET_KEY ?? ""
	).trim();
	if (secret.length < 16) return null;
	return { publicUrl, secret };
}

export function isCryptpadEnabled(): boolean {
	return cryptpadConfig() !== null;
}

/**
 * The collaborative session key CryptPad is given for one file version. Derived, never stored:
 * the same (conversation, file, version) always gets the same key, so every window on that
 * version joins the same pad, and nothing has to survive a restart. A saved version has a new
 * hash and so a new key (a new pad, opened from the new bytes).
 *
 * CryptPad turns the string into the pad's encryption key (its integration "keepOld" mode), so it
 * must be unguessable: an HMAC of the three values under a server-side secret.
 */
export function sessionKey(
	scope: { cid: string; name: string; sha: string },
	secret = cryptpadConfig()?.secret ?? ""
): string {
	return createHmac("sha256", createHmac("sha256", secret).update("cerea:cryptpad:key:v1").digest())
		.update(`${scope.cid}\0${scope.name}\0${scope.sha}`)
		.digest("base64url")
		.slice(0, 32);
}
