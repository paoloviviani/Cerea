/**
 * Downloads a text artifact (an `<artifact>` of a chat, which has no stored
 * file) as it stands in its latest version. Files a run or a tool made are
 * downloaded from the deliverable store instead. Only the caller's own chats.
 */
import { error, type RequestHandler } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { artifactDownload, latestArtifactFile } from "#lib/server/artifactsList.ts";

export const GET: RequestHandler = async ({ locals, url }) => {
	if (!locals.user && !locals.sessionId) error(401, "Login required");
	const id = url.searchParams.get("conversation") ?? "";
	const identifier = url.searchParams.get("identifier") ?? "";
	if (!ObjectId.isValid(id) || !identifier) error(404, "No such artifact.");
	const file = await latestArtifactFile(ownerCondition(locals), new ObjectId(id), identifier);
	if (!file) error(404, "No such artifact.");
	return artifactDownload(file);
};
