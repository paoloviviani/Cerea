/**
 * The environment's refresh grant (RFC 6749 §6): `grant_type=refresh_token` with the credential
 * the enrolment gave, answered with a short-lived access token (ADR 0130). It is what lets galopin's
 * ordinary refresh logic run unchanged against Cerea instead of an identity provider.
 */
import { json, type RequestHandler } from "@sveltejs/kit";
import { tokenForCredential } from "#lib/server/code/cloud/environments.ts";
import { readTextCapped } from "#lib/server/readTextCapped.ts";

/** A body larger than this reads as an empty one. */
const BODY_MAX = 16 * 1024;

async function form(request: Request): Promise<URLSearchParams> {
	const text = (await readTextCapped(request, BODY_MAX)) ?? "";
	const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (type === "application/json") {
		let j: Record<string, unknown> = {};
		try {
			j = (JSON.parse(text) ?? {}) as Record<string, unknown>;
		} catch {
			// Not JSON: no parameters.
		}
		return new URLSearchParams(
			Object.entries(j).filter(([, v]) => typeof v === "string") as [string, string][]
		);
	}
	return new URLSearchParams(text);
}

export const POST: RequestHandler = async ({ request }) => {
	const f = await form(request);
	const headers = { "Cache-Control": "no-store", Pragma: "no-cache" };
	if (f.get("grant_type") !== "refresh_token") {
		return json({ error: "unsupported_grant_type" }, { status: 400, headers });
	}
	const result = await tokenForCredential(f.get("refresh_token") ?? "");
	if (!result.ok) {
		return json(
			{ error: result.error, error_description: result.description },
			{ status: result.status, headers }
		);
	}
	return json(
		{ access_token: result.accessToken, token_type: "Bearer", expires_in: result.expiresIn },
		{ headers }
	);
};
