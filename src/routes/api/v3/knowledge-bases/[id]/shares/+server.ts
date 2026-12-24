import {
	addKnowledgeShareEndpoint,
	listKnowledgeSharesEndpoint,
	removeKnowledgeShareEndpoint,
} from "#lib/api/v3/knowledge.ts";
import { pageById } from "#lib/server/api/v3/arrayPage.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { knowledge, requireKnowledge } from "#lib/server/api/v3/knowledge.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { addShare, listShares, removeShare } from "#lib/server/knowledge/service.ts";

export const GET = apiRoute(
	listKnowledgeSharesEndpoint,
	({ locals, params, query }) =>
		knowledge(async (caller) => {
			const { data } = await listShares(params.id, caller);
			const shares = data.map((share) => ({
				kind: share.principal_kind,
				principal: share.principal_id,
				role: "viewer" as const,
			}));
			return pageById(
				`knowledge-shares:${params.id}`,
				shares,
				(share) => `${share.kind}:${share.principal}`,
				query
			);
		}, locals),
	{ before: requireKnowledge }
);

export const POST = apiRoute(
	addKnowledgeShareEndpoint,
	({ locals, params, body }) =>
		knowledge(async (caller) => {
			await addShare(params.id, caller, {
				principal_kind: body.kind,
				...(body.kind === "user"
					? { principal_email: body.principal }
					: { group_name: body.principal }),
			});
			return { kind: body.kind, principal: body.principal, role: "viewer" as const };
		}, locals),
	{ before: requireKnowledge }
);

export const DELETE = apiRoute(
	removeKnowledgeShareEndpoint,
	({ locals, params, query }) =>
		knowledge(async (caller) => {
			if (!(await removeShare(params.id, caller, query))) {
				throw new ApiProblem("not_found", "It is not shared with them.");
			}
			return undefined;
		}, locals),
	{ before: requireKnowledge }
);

export const fallback = apiMethodNotAllowed;
