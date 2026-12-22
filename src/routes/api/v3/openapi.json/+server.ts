import { createHash } from "node:crypto";
import { buildOpenApi } from "#lib/api/v3/document.ts";
import { openApiEndpoint } from "#lib/api/v3/openapi.ts";
import { ENDPOINTS } from "#lib/api/v3/registry.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";

let cached: { body: string; etag: string } | undefined;

/** Built once per process: the document only changes with the code. */
function document() {
	if (!cached) {
		const body = JSON.stringify(buildOpenApi(ENDPOINTS));
		cached = { body, etag: `"${createHash("sha256").update(body).digest("base64url")}"` };
	}
	return cached;
}

/** `If-None-Match` compares weakly: a proxy that compresses marks the tag `W/`. */
const matches = (header: string | null, etag: string) =>
	header?.split(",").some((tag) => [etag, "*"].includes(tag.trim().replace(/^W\//, ""))) ?? false;

export const GET = apiRoute(openApiEndpoint, ({ event }) => {
	const { body, etag } = document();
	const headers = { etag, "cache-control": "no-cache" };
	if (matches(event.request.headers.get("if-none-match"), etag)) {
		return new Response(null, { status: 304, headers });
	}
	return new Response(body, { headers: { ...headers, "content-type": "application/json" } });
});

export const fallback = apiMethodNotAllowed;
