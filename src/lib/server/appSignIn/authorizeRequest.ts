/**
 * The query of `/app-sign-in` (RFC 6749, RFC 7636, RFC 8252), checked as a whole before anything is
 * shown. Anything wrong is an error page, never a redirect: until every part is right there is no
 * address to trust.
 */

/** Longest name an app or a device may give itself, in characters. */
export const NAME_MAX = 64;
const REDIRECT_MAX = 2048;

export type AuthorizeProblem = "parameters" | "redirect_uri" | "pkce" | "name";

export interface AuthorizeRequest {
	appName: string;
	deviceName: string;
	redirectUri: string;
	state: string;
	codeChallenge: string;
	maxAge?: number;
	renewId?: string;
}

// A letter or a digit: a name of punctuation or symbols says nothing.
const SAYS_SOMETHING = /[\p{L}\p{N}]/u;
// Marks that stack on the letter before them. Written languages use up to three in a row (Hindi).
const STACKED_MARKS = /[\p{Mn}\p{Me}]{4}/u;
// Drawn as blank without being ignorable: other spaces, the empty braille and hieroglyph patterns,
// the null notehead, the Khitan filler, the object placeholder.
const BLANK = /(?! )[\p{Zs}\u2800\u{13441}\u{13442}\u{1D159}\uFFFC]|\u{16FE4}/u;

// Control, format (bidirectional marks, zero width), private use, unassigned, line separators, and
// anything that renders as nothing: a name must read as it is written.
const UNSHOWABLE = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

export function validName(value: string): boolean {
	const length = [...value].length;
	return (
		length <= NAME_MAX &&
		value === value.trim() &&
		SAYS_SOMETHING.test(value) &&
		![UNSHOWABLE, STACKED_MARKS, BLANK].some((refused) => refused.test(value))
	);
}

/** `127.0.0.1` or `[::1]` with a port, or a private scheme written as a reversed domain name. */
export function validRedirectUri(value: string): boolean {
	if (value.length > REDIRECT_MAX || !/^[\x21-\x7e]+$/.test(value) || /[\\#]/.test(value)) {
		return false;
	}
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.username || url.password) return false;
	// The literal is matched on the text: the URL parser would turn `127.1` or `0x7f.1` into it.
	const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):(\d{1,5})(?:[/?]|$)/.exec(value);
	if (loopback) {
		const port = Number(loopback[1]);
		return port > 0 && port <= 65535 && ["127.0.0.1", "[::1]"].includes(url.hostname);
	}
	// A reversed domain name has a dot, which no scheme a browser handles itself (`javascript`,
	// `data`, `file`, `blob`, `http`) has, and `web+` names, which websites may register, have a plus.
	const scheme = /^([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+):/i.exec(value);
	if (!scheme) return false;
	const authority = /^[^:]+:\/\/([^/?]*)/.exec(value)?.[1] ?? "";
	return !authority.includes("@");
}

const PARAMETERS = [
	"response_type",
	"client_id",
	"device_name",
	"redirect_uri",
	"state",
	"code_challenge",
	"code_challenge_method",
	"max_age",
	"sign_in_id",
] as const;

export function parseAuthorizeRequest(
	query: URLSearchParams
): { ok: true; value: AuthorizeRequest } | { ok: false; problem: AuthorizeProblem } {
	const no = (problem: AuthorizeProblem) => ({ ok: false as const, problem });
	if (PARAMETERS.some((name) => query.getAll(name).length > 1)) return no("parameters");

	const redirectUri = query.get("redirect_uri") ?? "";
	if (!validRedirectUri(redirectUri)) return no("redirect_uri");

	const codeChallenge = query.get("code_challenge") ?? "";
	if (query.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(codeChallenge)) {
		return no("pkce");
	}

	const appName = query.get("client_id") ?? "";
	const deviceName = query.get("device_name") ?? "";
	if (!validName(appName) || !validName(deviceName)) return no("name");

	const state = query.get("state") ?? "";
	const maxAge = query.get("max_age");
	const renewId = query.get("sign_in_id");
	if (
		query.get("response_type") !== "code" ||
		!/^[\x20-\x7e]{1,512}$/.test(state) ||
		(maxAge !== null && !/^\d{1,9}$/.test(maxAge)) ||
		(renewId !== null && !/^[0-9a-f]{24}$/.test(renewId))
	) {
		return no("parameters");
	}

	return {
		ok: true,
		value: {
			appName,
			deviceName,
			redirectUri,
			state,
			codeChallenge,
			...(maxAge !== null ? { maxAge: Number(maxAge) } : {}),
			...(renewId !== null ? { renewId } : {}),
		},
	};
}

/**
 * Below this, `max_age` would fail a sign-in made seconds ago: the round trip back from the
 * provider and the click take time, and clocks differ.
 */
export const MIN_MAX_AGE_S = 60;

export function authRecentEnough(
	authTime: Date | undefined,
	maxAge: number,
	now: Date = new Date()
): boolean {
	if (!authTime) return false;
	return now.getTime() - authTime.getTime() <= Math.max(maxAge, MIN_MAX_AGE_S) * 1000;
}
