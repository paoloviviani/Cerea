/**
 * The two endpoints an app calls with no token and no cookie: form-encoded in, RFC 6749 JSON out.
 */
import type { RequestHandler } from "@sveltejs/kit";
import { logger } from "#lib/server/logger.ts";
import { readTextCapped } from "#lib/server/readTextCapped.ts";
import { RETRY_AFTER_S } from "./limits.ts";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
const FORM_MAX = 16 * 1024;
/**
 * After a failure a refresh may or may not have rotated: the app must be back well inside the time
 * the old token is still taken (`RETRY_MS`).
 */
const FAILURE_RETRY_AFTER_S = 5;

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

/** An unexpected failure is answered as OAuth too, and as one worth repeating. */
export const oauthRoute =
	(handler: RequestHandler): RequestHandler =>
	async (event) => {
		try {
			return await handler(event);
		} catch (err) {
			logger.error({ err }, "api: unexpected error");
			return oauthJson(
				{ error: "temporarily_unavailable", error_description: "Try again shortly." },
				503,
				{ "Retry-After": String(FAILURE_RETRY_AFTER_S) }
			);
		}
	};

/** The form, or null when the request is not one: wrong type, too large, a repeated parameter. */
export async function readForm(request: Request): Promise<URLSearchParams | null> {
	const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (type !== "application/x-www-form-urlencoded") return null;
	const text = await readTextCapped(request, FORM_MAX);
	if (text === null) return null;
	const form = new URLSearchParams(text);
	const names = [...form.keys()];
	return new Set(names).size === names.length ? form : null;
}
