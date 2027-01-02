/** A parent and a sub-chat for the sub-chat specs, which mock the models and the knowledge store. */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { createTestUser, type TestUser } from "#lib/server/api/__tests__/testHelpers.ts";
import { conversationOf } from "#lib/server/api/v3/__tests__/apiHarness.ts";
import { createSubChat } from "./index.ts";

export async function family(extra: object = {}): Promise<{
	user: TestUser;
	parent: ObjectId;
	sub: ObjectId;
}> {
	const user = await createTestUser();
	const parent = await conversationOf(user, { title: "Parent", ...extra });
	const { conversationId: sub } = await createSubChat(user.locals, {
		parentId: parent,
		title: "Handed off",
	});
	return { user, parent, sub };
}

export const row = (id: ObjectId) => collections.conversations.findOne({ _id: id });
export const exists = async (id: ObjectId) => (await row(id)) !== null;

export async function projectFor(user: TestUser): Promise<ObjectId> {
	const _id = new ObjectId();
	await collections.projects.insertOne({
		_id,
		userId: user.user._id,
		name: "P",
		instructions: "",
		knowledgeBaseIds: [],
		indexPastChats: true,
		shares: [],
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
	return _id;
}
