import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";

/**
 * Whether a transcript is still as the reader has it (`since`: its `updatedAt`, in milliseconds).
 * The pane asks again every few seconds: nothing newer is answered without reading the entries.
 */
export async function transcriptUnchanged(
	row: { conversationId: ObjectId; uuid: string },
	since: number
): Promise<boolean> {
	const found = await collections.subAgentTranscripts.findOne(row, {
		projection: { _id: 0, updatedAt: 1 },
	});
	return found?.updatedAt.getTime() === since;
}
