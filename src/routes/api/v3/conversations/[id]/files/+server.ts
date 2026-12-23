import { z } from "zod";

import { listConversationFilesEndpoint } from "#lib/api/v3/files.ts";
import { decodeCursor, encodeCursor } from "#lib/server/api/v3/cursor.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { ownedConversationId, pageFiles, publicFile } from "#lib/server/files/apiFiles.ts";
import { listConversationFiles } from "#lib/server/files/conversationFiles.ts";

const CURSOR = "conversation-files";
const position = z.object({ at: z.number(), name: z.string(), id: z.string() });

export const GET = apiRoute(listConversationFilesEndpoint, async ({ locals, params, query }) => {
	const after = query.cursor ? decodeCursor(CURSOR, position, query.cursor) : null;
	const conversation = await ownedConversationId(locals, params.id);
	const all = await listConversationFiles(conversation, { leafId: query.leafId });
	const { files, next } = pageFiles(all, after, query.limit);
	return {
		items: files.map(publicFile),
		nextCursor: next ? encodeCursor(CURSOR, position, next) : null,
	};
});

export const fallback = apiMethodNotAllowed;
