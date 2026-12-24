import { getSlideLogoEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { slideLogo } from "#lib/server/slides/exports.ts";

export const GET = apiRoute(getSlideLogoEndpoint, async ({ event }) => {
	const response = await fromWeb(() => slideLogo(event.request));
	// An SVG is never shown from this origin: only read as bytes.
	response.headers.set("Content-Disposition", 'attachment; filename="logo"');
	return response;
});

export const fallback = apiMethodNotAllowed;
