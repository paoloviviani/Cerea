/** A document editor's calls to the public API: the heartbeat, the lock and saving by hand. */
import type { z } from "zod";
import type {
	createDocumentPictureEndpoint,
	createDocumentVersionEndpoint,
} from "#lib/api/v3/fileEdits.ts";
import type { ArtifactEdit } from "#lib/types/Message.ts";
import { apiV3, apiV3Response } from "#lib/utils/apiV3.ts";
import { removeUploads, uploadAttachment, uploadsSent } from "#lib/utils/apiUpload.ts";

export type DocumentEditorCall = { identifier: string; key: string } & (
	| { action: "beat" | "ack" | "close" }
	| {
			action: "save";
			messageId: string;
			leafId?: string;
			baseVersion: number;
			content: string;
			beforeAssistant?: boolean;
	  }
);

/** The answer as it came: the editors read the refusal's status themselves. */
export function documentEditorCall(
	conversationId: string,
	call: DocumentEditorCall,
	keepalive = false
): Promise<Response> {
	const documents = `/conversations/${encodeURIComponent(conversationId)}/documents`;
	const options = { method: "POST", keepalive } as const;
	if (call.action !== "save") {
		return apiV3Response(`${documents}/editor`, { ...options, body: call });
	}
	const { identifier, key, messageId, leafId, baseVersion, content, beforeAssistant } = call;
	const body = { identifier, key, messageId, leafId, baseVersion, content, beforeAssistant };
	return apiV3Response(`${documents}/versions`, { ...options, body });
}

/** What a save answered, its edit as messages hold one. */
export async function savedDocumentVersion(
	response: Response
): Promise<{ unchanged: boolean; edit: ArtifactEdit }> {
	const { unchanged, edit } = (await response.json()) as z.infer<
		typeof createDocumentVersionEndpoint.response
	>;
	const { createdAt, beforeAssistant, ...rest } = edit;
	return {
		unchanged,
		edit: { ...rest, at: createdAt, ...(beforeAssistant ? { beforeAssistant: true } : {}) },
	};
}

/** A picture added by hand: the reference the document holds. A refusal is an `ApiV3Error`. */
export async function addDocumentPicture(
	conversationId: string,
	file: File,
	batch: string
): Promise<string> {
	const upload = await uploadAttachment(file, new AbortController().signal, batch);
	try {
		const picture = await apiV3<z.infer<typeof createDocumentPictureEndpoint.response>>(
			`/conversations/${encodeURIComponent(conversationId)}/documents/pictures`,
			{ method: "POST", body: { uploadId: upload } }
		);
		uploadsSent([upload]);
		return picture.ref;
	} catch (err) {
		removeUploads([upload]);
		throw err;
	}
}
