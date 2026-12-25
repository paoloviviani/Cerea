import { getUploadContentEndpoint } from "#lib/api/v3/uploads.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { contentDisposition } from "#lib/server/code/panel/http.ts";
import { uploadContent } from "#lib/server/uploads/userUploads.ts";

export const GET = apiRoute(getUploadContentEndpoint, async ({ locals, params }) => {
	const { bytes, name } = await uploadContent(locals.user?._id ?? locals.sessionId, params.id);
	return new Response(new Uint8Array(bytes), {
		headers: {
			// Never drawn by the browser: it is the user's own file, to put back in the box.
			"content-type": "application/octet-stream",
			"content-disposition": contentDisposition(name),
			"x-content-type-options": "nosniff",
			"cache-control": "private, no-store",
		},
	});
});

export const fallback = apiMethodNotAllowed;
