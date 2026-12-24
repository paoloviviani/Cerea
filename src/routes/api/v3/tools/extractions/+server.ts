import { createExtractionEndpoint, type ExtractionItem } from "#lib/api/v3/tools.ts";
import { MAX_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { runTool } from "#lib/server/api/v3/tools.ts";
import { extractionOptions, runExtraction } from "#lib/server/tools/extraction.ts";
import { resultKey } from "#lib/server/tools/runs.ts";

export const POST = apiRoute(createExtractionEndpoint, async ({ event, locals, body }) => {
	const user = signedIn(locals);
	// The page's Clear aborts the request, which ends the run. An app's goes on when its connection
	// is lost and is kept, so that sending it again does not pay twice.
	const signal = isWebSession(locals) ? event.request.signal : undefined;
	const value = await runTool(
		user._id,
		"extraction",
		body,
		isWebSession(locals),
		MAX_ATTACHMENT_BYTES,
		async () => {
			const asked = extractionOptions(body.pages, body.documentReaderId);
			return asked.ok ? resultKey(asked.options) : null;
		},
		(source, newId) =>
			runExtraction({
				userId: user._id,
				token: locals.token,
				source,
				newId,
				pages: body.pages,
				reader: body.documentReaderId,
				signal,
			}),
		signal
	);
	return value as unknown as ExtractionItem;
});

export const fallback = apiMethodNotAllowed;
