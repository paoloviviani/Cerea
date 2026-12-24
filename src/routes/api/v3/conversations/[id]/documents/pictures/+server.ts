import { createDocumentPictureEndpoint } from "#lib/api/v3/fileEdits.ts";
import { fromWeb } from "#lib/server/api/v3/fromWeb.ts";
import { ownedConversationId } from "#lib/server/api/v3/owned.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { storeDocumentPicture } from "#lib/server/artifactEdits/documentFile.ts";
import { uploadOwner } from "#lib/server/files/newVersion.ts";
import { takeUploadBytes } from "#lib/server/uploads/userUploads.ts";
import { MAX_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";

export const POST = apiRoute(createDocumentPictureEndpoint, async ({ locals, params, body }) => {
	const conversationId = await ownedConversationId(locals, params.id);
	const taken = await takeUploadBytes(
		uploadOwner(locals),
		[body.uploadId],
		conversationId,
		// A repeat shares the claim, and the picture is stored by its content.
		`document-picture:${body.uploadId}`,
		MAX_ATTACHMENT_BYTES,
		[undefined]
	);
	try {
		const [file] = taken.files;
		const bytes = new Uint8Array(await file.read());
		const stored = await fromWeb(() =>
			storeDocumentPicture(
				conversationId,
				new File([bytes], file.name, { type: file.mime }),
				locals.token
			)
		);
		await taken.confirm();
		const { mime, ...picture } = stored;
		return { ...picture, type: mime };
	} catch (err) {
		await taken.release();
		throw err;
	}
});

export const fallback = apiMethodNotAllowed;
