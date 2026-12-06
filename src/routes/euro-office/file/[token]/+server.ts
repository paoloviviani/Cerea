import type { RequestHandler } from "./$types";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { euroOfficeConfig } from "$lib/server/euroOffice/config";
import { bearerOf, verifyJwt } from "$lib/server/euroOffice/jwt";
import { readLink } from "$lib/server/euroOffice/tokens";
import { officeMime, readVersionBytes } from "$lib/server/euroOffice/store";

/**
 * The exact stored version of a file, for the Document Server and nobody else.
 *
 * No session: the server has none. The URL carries a link Cerea signed for this one version of
 * this one file (15 minutes), and the server's own JWT must be in `Authorization`: a leaked URL
 * alone opens nothing. Answered 404 for every failure, so a probe learns nothing.
 */
export const GET: RequestHandler = async ({ params, request }) => {
	const cfg = euroOfficeConfig();
	if (!cfg) error(404, "Not found");
	if (!(await verifyJwt(bearerOf(request.headers.get("authorization")), cfg.secret))) {
		error(404, "Not found");
	}
	const scope = await readLink("eo-file", params.token);
	if (!scope || !ObjectId.isValid(scope.cid)) error(404, "Not found");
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
