import { revokeShareEndpoint, updateShareEndpoint } from "#lib/api/v3/account.ts";
import { objectIdFrom, signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute, requireRecentSignIn } from "#lib/server/api/v3/route.ts";
import { isAgentFileLink, linkItem, sharing } from "#lib/server/api/v3/shares.ts";
import { revokeShare, updateShare } from "#lib/server/sharing/shares.ts";
import { sharedOnAppOrigin, shareUrl } from "#lib/server/sharing/urls.ts";

const noLink = () => new ApiProblem("not_found", "No such link.");

export const PATCH = apiRoute(updateShareEndpoint, async ({ locals, params, body }) => {
	const user = signedIn(locals);
	const id = objectIdFrom(params.id);
	if (!id) throw noLink();
	// As for making one: a change can show more of the agent's file, or show it longer.
	if (locals.appSignIn && (await isAgentFileLink(user._id, id))) {
		requireRecentSignIn(locals);
	}
	const changed = await sharing(updateShare(user, id, body));
	return {
		share: linkItem(changed.listing),
		...(changed.token ? { url: shareUrl(changed.token, changed.listing.audience) } : {}),
		onAppOrigin: sharedOnAppOrigin(),
	};
});

export const DELETE = apiRoute(revokeShareEndpoint, async ({ locals, params }) => {
	const user = signedIn(locals);
	const id = objectIdFrom(params.id);
	if (!id || !(await revokeShare({ id: user._id }, id))) throw noLink();
	return undefined;
});

export const fallback = apiMethodNotAllowed;
