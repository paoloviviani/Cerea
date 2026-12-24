import { agentAttachmentContentEndpoint } from "#lib/api/v3/agentTimeline.ts";
import { agentRoute } from "#lib/server/api/v3/agentRoute.ts";
import { apiMethodNotAllowed } from "#lib/server/api/v3/route.ts";
import { codeAttachmentKey } from "#lib/server/codeAttachments.ts";
import { openAttachment } from "#lib/server/files/attachmentStore.ts";
import { attachmentStreamResponse } from "#lib/server/files/downloadFile.ts";

// The computer is the user's (`agentRoute`), and the store gives a file only to the key it was
// stored under: this session of this computer. The computer itself is not asked.
export const GET = agentRoute(
	agentAttachmentContentEndpoint,
	async ({ event, deviceId, query: { agentId, fileId } }) => {
		const key = codeAttachmentKey(deviceId, agentId);
		return attachmentStreamResponse(
			fileId,
			await openAttachment(fileId, key, event.request.headers.get("range"))
		);
	}
);

export const fallback = apiMethodNotAllowed;
