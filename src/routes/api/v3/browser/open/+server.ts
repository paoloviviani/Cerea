import { openBrowserEndpoint } from "#lib/api/v3/browser.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { requireBrowserUse } from "#lib/server/browser/gate.ts";
import { openFor, type OpenRefusal } from "#lib/server/browser/openRequest.ts";

const CODES: Record<OpenRefusal, ErrorCode> = {
	no_conversation: "not_found",
	no_computer: "not_found",
	offline: "computer_offline",
	busy: "computer_busy",
	denied: "site_blocked",
	headless: "browser_headless",
	bad_url: "invalid_request",
	runtime: "upstream_error",
};

export const POST = apiRoute(openBrowserEndpoint, async ({ locals, body }) => {
	const { userId } = requireBrowserUse(locals);
	const result = await openFor(locals, userId, {
		deviceId: body.computerId,
		url: body.url,
		conversationId: body.conversationId,
	});
	if (!result.ok) {
		const fields = result.code === "bad_url" ? { fields: ["body.url"] } : {};
		throw new ApiProblem(CODES[result.code], result.message, fields);
	}
	return { computer: result.machine, title: result.title, url: result.url, tied: result.tied };
});

export const fallback = apiMethodNotAllowed;
