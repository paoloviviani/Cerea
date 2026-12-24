import { createUploadEndpoint } from "#lib/api/v3/uploads.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { byteCount, parseMetadata, requireTus, tusHeaders } from "#lib/server/uploads/tus.ts";
import { createUpload } from "#lib/server/uploads/userUploads.ts";
import { base } from "#lib/utils/base.ts";

export const POST = apiRoute(createUploadEndpoint, async ({ event, locals }) => {
	const { request } = event;
	requireTus(request);
	const invalid = (field: string, detail: string) =>
		new ApiProblem("invalid_request", detail, { fields: [`headers.${field}`] });
	const size = byteCount(request, "Upload-Length");
	const metadata = request.headers.get("upload-metadata") ?? "";
	const values = parseMetadata(metadata);
	const name = values.get("filename") ?? "";
	const type = values.get("filetype") ?? "";
	// eslint-disable-next-line no-control-regex -- control characters are what is refused
	if (!name || name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) {
		throw invalid("upload-metadata", "Upload-Metadata needs a filename of up to 255 characters.");
	}
	// It is sent back as a `Content-Type` once stored.
	if (type && !/^[\w.+-]+\/[\w.+-]+(\s*;[\x20-\x7e]*)?$/.test(type)) {
		throw invalid("upload-metadata", "The filetype is not a media type.");
	}
	const purpose = values.get("purpose") || "message";
	if (
		purpose !== "message" &&
		purpose !== "code_output" &&
		purpose !== "recording" &&
		purpose !== "knowledge"
	) {
		throw invalid(
			"upload-metadata",
			"The purpose is message, code_output, recording or knowledge."
		);
	}
	// A base takes an empty text file, and a message takes none.
	if (size === 0 && purpose !== "knowledge") {
		throw invalid("upload-length", "An empty file cannot be sent with a message.");
	}
	if (metadata.length > 4096) throw invalid("upload-metadata", "Upload-Metadata is too long.");

	// The web's: files of one message, kept while any of them is going up. Anything else is ignored.
	const batch = values.get("batch") ?? "";

	const owner = locals.user?._id ?? locals.sessionId;
	const { id, expiresAt } = await createUpload(owner, {
		name,
		type,
		size,
		metadata,
		appSignInId: locals.appSignIn?.id,
		...(purpose === "message" ? {} : { purpose }),
		...(/^[\w-]{1,64}$/.test(batch) ? { batch } : {}),
	});
	return new Response(null, {
		status: 201,
		headers: tusHeaders({
			location: `${base}/api/v3/uploads/${id}`,
			"upload-expires": expiresAt.toUTCString(),
		}),
	});
});

export const fallback = apiMethodNotAllowed;
