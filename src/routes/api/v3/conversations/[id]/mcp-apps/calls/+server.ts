import { callMcpAppToolEndpoint } from "#lib/api/v3/artifacts.ts";
import { noConversation, ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { collections } from "#lib/server/database.ts";
import { callFromCard } from "#lib/server/mcp/apps/cardRoutes.ts";
import type { PageCallOutcome } from "#lib/server/mcp/apps/pageCall.ts";
import { requireSameOriginJson } from "#lib/server/mcp/apps/sameOrigin.ts";

type Refused = Extract<PageCallOutcome, { ok: false }>;

/** The refusals, in the API's words: a connector's own error text never goes out. */
function problem({ code, status, message, retryAfterMs = 0 }: Refused): ApiProblem {
	switch (code) {
		case "approval_invalid":
			return new ApiProblem("no_longer_waiting", message);
		case "approval_busy":
			return new ApiProblem("limit_reached", message);
		case "rate_limited":
			return new ApiProblem("rate_limited", message, {
				headers: { "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
			});
		case "not_allowed":
			return new ApiProblem("forbidden", "Apps are not allowed for this connector.");
		case "unknown_tool":
			return new ApiProblem("forbidden", message);
		case "unknown_connector":
			return new ApiProblem("not_found", "That connector is not available.");
		case "needs_input":
			return new ApiProblem("upstream_error", message);
		default:
			return status === 413
				? new ApiProblem("body_too_large", message)
				: new ApiProblem("upstream_error", "The call failed.");
	}
}

export const POST = apiRoute(callMcpAppToolEndpoint, async ({ event, locals, params, body }) => {
	const web = isWebSession(locals);
	// A cookie is sent by the browser on its own: it also has to come from this site's own page.
	if (web) requireSameOriginJson(event.request, event.url);
	const _id = await ownedConversationId(locals, params.id);
	const conversation = await collections.conversations.findOne(
		{ _id },
		{ projection: { _id: 1, toolApprovalOverride: 1, approvedAppTools: 1 } }
	);
	if (!conversation) throw noConversation();
	const outcome = await callFromCard(locals, conversation, {
		connector: body.connector,
		tool: body.tool,
		args: body.arguments,
		approval: body.approval,
		signal: event.request.signal,
	});
	if (!outcome) {
		throw new ApiProblem("not_found", "No page from that connector in this conversation.");
	}
	if (outcome.ok) return { status: "done" as const, result: outcome.result };
	if (outcome.code === "approval_required") {
		return { status: "approval_required" as const, approval: outcome.approval };
	}
	if (outcome.code === "denied") return { status: "denied" as const };
	const refused = problem(outcome);
	// The web page hands the page what the old route told it; an app gets the API's words alone.
	throw web
		? new ApiProblem(refused.code, outcome.message, { headers: refused.headers })
		: refused;
});

export const fallback = apiMethodNotAllowed;
