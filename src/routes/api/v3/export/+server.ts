import { exportDataEndpoint } from "#lib/api/v3/account.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { exportRefusal, exportZip } from "#lib/server/export/userData.ts";
import { attachmentDisposition } from "#lib/server/files/contentDisposition.ts";
import { PROTECTIVE_HEADERS } from "#lib/server/files/downloadFile.ts";

export const GET = apiRoute(exportDataEndpoint, async ({ locals }) => {
	const signed = { ...locals, user: signedIn(locals) };
	// An app acts as the user, never as an administrator.
	const refusal = await exportRefusal(signed, locals.isAdmin && !locals.appSignIn);
	if (refusal) {
		throw new ApiProblem(refusal.status === 429 ? "rate_limited" : "forbidden", refusal.message);
	}
	const day = new Date().toISOString().slice(0, 10);
	return new Response((await exportZip(signed)) as unknown as BodyInit, {
		headers: {
			...PROTECTIVE_HEADERS,
			"Content-Type": "application/zip",
			"Content-Disposition": attachmentDisposition(`cerea-export-${day}.zip`),
		},
	});
});

export const fallback = apiMethodNotAllowed;
