/**
 * The two endpoints an app calls with no token and no cookie: form-encoded in, RFC 6749 JSON out.
 */
import { RETRY_AFTER_S } from "./limits.ts";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
const FORM_MAX = 16 * 1024;

export function oauthJson(body: unknown, status = 200, headers: Record<string, string> = {}) {
	return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

export function oauthError(error: string, description: string, status = 400) {
	return oauthJson({ error, error_description: description }, status);
}

export const rateLimited = () =>
	oauthJson({ error: "temporarily_unavailable", error_description: "Too many requests." }, 429, {
		"Retry-After": String(RETRY_AFTER_S),
	});

/** The form, or null when the request is not one: wrong type, too large, a repeated parameter. */
export async function readForm(request: Request): Promise<URLSearchParams | null> {
	const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (type !== "application/x-www-form-urlencoded") return null;
	if (Number(request.headers.get("content-length") ?? 0) > FORM_MAX) return null;
	const text = await request.text().catch(() => null);
	if (text === null || text.length > FORM_MAX) return null;
	const form = new URLSearchParams(text);
	const names = [...form.keys()];
	return new Set(names).size === names.length ? form : null;
}
