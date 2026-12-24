import {
	appendUploadEndpoint,
	deleteUploadEndpoint,
	getUploadEndpoint,
	headUploadEndpoint,
} from "#lib/api/v3/uploads.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { removeUpload } from "#lib/server/uploads/endUploads.ts";
import { byteCount, requireTus, tusHeaders } from "#lib/server/uploads/tus.ts";
import {
	appendToUpload,
	findUpload,
	settle,
	uploadState,
} from "#lib/server/uploads/userUploads.ts";

const ownerOf = (locals: App.Locals) => locals.user?._id ?? locals.sessionId;

export const GET = apiRoute(getUploadEndpoint, async ({ locals, params }) => {
	const owner = ownerOf(locals);
	const row = await settle(owner, await findUpload(owner, params.id));
	const state = uploadState(row);
	const { error } = row.userUpload;
	return {
		id: params.id,
		name: row.userUpload.name,
		type: row.userUpload.mime ?? (row.userUpload.declaredType || "application/octet-stream"),
		size: row.upload.size,
		offset: row.upload.offset,
		state,
		...(state === "failed"
			? { error: error ?? { code: "internal", detail: "The upload could not be stored." } }
			: {}),
		expiresAt: row.expiresAt,
	};
});

export const HEAD = apiRoute(headUploadEndpoint, async ({ event, locals, params }) => {
	requireTus(event.request);
	const owner = ownerOf(locals);
	const row = await settle(owner, await findUpload(owner, params.id));
	if (uploadState(row) === "failed") {
		throw new ApiProblem("gone", row.userUpload.error?.detail ?? "This upload failed.");
	}
	return new Response(null, {
		status: 200,
		headers: tusHeaders({
			"upload-offset": String(row.upload.offset),
			"upload-length": String(row.upload.size),
			"upload-metadata": row.userUpload.metadata,
			"upload-expires": row.expiresAt.toUTCString(),
		}),
	});
});

export const PATCH = apiRoute(appendUploadEndpoint, async ({ event, locals, params }) => {
	const { request } = event;
	requireTus(request);
	const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	if (type !== "application/offset+octet-stream") {
		throw new ApiProblem(
			"unsupported_media_type",
			"Send the bytes as application/offset+octet-stream."
		);
	}
	const declared = request.headers.has("content-length")
		? byteCount(request, "Content-Length")
		: null;
	const { offset, expiresAt } = await appendToUpload(
		ownerOf(locals),
		params.id,
		byteCount(request, "Upload-Offset"),
		request.body,
		declared
	);
	return new Response(null, {
		status: 204,
		headers: tusHeaders({
			"upload-offset": String(offset),
			"upload-expires": expiresAt.toUTCString(),
		}),
	});
});

export const DELETE = apiRoute(deleteUploadEndpoint, async ({ event, locals, params }) => {
	requireTus(event.request);
	const owner = ownerOf(locals);
	const row = await findUpload(owner, params.id);
	if (!(await removeUpload(row))) {
		const { claim, keptFor } = (await findUpload(owner, params.id)).userUpload;
		throw new ApiProblem(
			"conflict",
			claim?.sentAt
				? "This upload was already sent."
				: keptFor
					? "A waiting message holds this upload."
					: "This upload is being sent."
		);
	}
	return new Response(null, { status: 204, headers: tusHeaders() });
});

export const fallback = apiMethodNotAllowed;
