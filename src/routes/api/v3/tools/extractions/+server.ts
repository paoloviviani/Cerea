import { createExtractionEndpoint, type ExtractionItem } from "#lib/api/v3/tools.ts";
import { MAX_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { runTool } from "#lib/server/api/v3/tools.ts";
import { runExtraction } from "#lib/server/tools/extraction.ts";

export const POST = apiRoute(createExtractionEndpoint, async ({ locals, body }) => {
	const user = signedIn(locals);
	const value = await runTool(user._id, "extraction", body, MAX_ATTACHMENT_BYTES, (source, newId) =>
		runExtraction({
			userId: user._id,
			token: locals.token,
			source,
			newId,
			pages: body.pages,
			reader: body.reader,
		})
	);
	return value as unknown as ExtractionItem;
});

export const fallback = apiMethodNotAllowed;
