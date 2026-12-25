import { ObjectId } from "mongodb";
import { createShareEndpoint, listSharesEndpoint } from "#lib/api/v3/account.ts";
import { pageByCreation } from "#lib/server/api/v3/arrayPage.ts";
import { objectIdFrom, signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute, requireRecentSignIn } from "#lib/server/api/v3/route.ts";
import { linkItem, sharing } from "#lib/server/api/v3/shares.ts";
import { requireCodeAgents } from "#lib/server/codeDevices.ts";
import { sharingEnabled } from "#lib/server/sharing/settings.ts";
import { createAgentShare, createShare, listOwnShares } from "#lib/server/sharing/shares.ts";
import { sharedOnAppOrigin, shareUrl } from "#lib/server/sharing/urls.ts";

export const GET = apiRoute(listSharesEndpoint, async ({ locals, query }) => {
	const links = await listOwnShares(signedIn(locals)._id);
	return {
		enabled: await sharingEnabled(),
		onAppOrigin: sharedOnAppOrigin(),
		...pageByCreation("shares", links.map(linkItem), { ...query, newestFirst: true }),
	};
});

function ownId(value: string, field: string): ObjectId {
	const id = objectIdFrom(value);
	if (!id) {
		throw new ApiProblem("not_found", "No such artifact.", { fields: [`body.${field}`] });
	}
	return id;
}

export const POST = apiRoute(createShareEndpoint, async ({ locals, body }) => {
	const user = signedIn(locals);
	const { audience, expiryDays } = body;
	let making;
	if (body.kind === "agent") {
		// An agent's file is behind a recent sign-in; an app is held to it here too.
		if (locals.appSignIn) requireRecentSignIn(locals);
		// The same gate as every other route over an agent's files.
		await requireCodeAgents(locals);
		making = createAgentShare(user, {
			fileId: ownId(body.artifactId, "artifactId"),
			versionId: body.versionId,
			type: body.type,
			audience,
			expiryDays,
		});
	} else {
		making = createShare(user, {
			conversationId: ownId(body.conversationId, "conversationId"),
			target:
				body.kind === "artifact"
					? {
							kind: "text",
							identifier: body.identifier,
							version: body.version,
							messageId: body.messageId,
						}
					: { kind: "version", fileId: body.fileId, versionId: body.versionId },
			audience,
			expiryDays,
		});
	}
	const made = await sharing(making);
	return {
		share: linkItem(made.listing),
		url: shareUrl(made.token, made.listing.audience),
		onAppOrigin: sharedOnAppOrigin(),
	};
});

export const fallback = apiMethodNotAllowed;
