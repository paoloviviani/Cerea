import type { RequestHandler } from "./$types";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { euroOfficeConfig } from "#lib/server/euroOffice/config.ts";
import { bearerOf, isDownloadRequestFor, verifyJwt } from "#lib/server/euroOffice/jwt.ts";
import { callerAllowed, linkAllowed } from "#lib/server/euroOffice/rateLimit.ts";
import { linkSignInStands, readLink } from "#lib/server/euroOffice/tokens.ts";
import { officeMime, readVersionBytes } from "#lib/server/euroOffice/store.ts";

/**
 * The exact stored version of a file, for the Office editor server and nobody else.
 *
 * No session: the server has none. The URL carries a link Cerea signed for this one version of
 * this one file (15 minutes), and the server's own JWT must be in `Authorization`, naming this very
 * file link (the editor configuration a browser holds is signed with the same secret and does not
 * qualify): a leaked URL alone opens nothing. Answered 404 for every failure (429 over the rate
 * limit), so a probe learns nothing.
 */
export const GET: RequestHandler = async ({ params, request, getClientAddress }) => {
	const cfg = euroOfficeConfig();
	if (!cfg) error(404, "Not found");
	let address: string | undefined;
	try {
		address = getClientAddress();
	} catch {
		address = undefined;
	}
	if (!callerAllowed(address)) error(429, "Too many requests");
	const claims = await verifyJwt(bearerOf(request.headers.get("authorization")), cfg.secret);
	if (!isDownloadRequestFor(claims, params.token)) error(404, "Not found");
	const scope = await readLink("eo-file", params.token);
	if (!scope || !ObjectId.isValid(scope.cid)) error(404, "Not found");
	if (!(await linkSignInStands(scope))) error(404, "Not found");
	if (!linkAllowed(scope.cid, scope.name)) error(429, "Too many requests");
	const file = await readVersionBytes(new ObjectId(scope.cid), scope.sha);
	if (!file) error(404, "Not found");
	return new Response(new Uint8Array(file.bytes), {
		headers: {
			"Content-Type": officeMime(scope.name),
			"Content-Length": String(file.bytes.byteLength),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
};
