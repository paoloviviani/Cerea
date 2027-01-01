/**
 * Sub-chats (ADR 0174): full chats with a parent, the chat that started them. One level only.
 * Nothing creates one yet.
 */
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { conversationOwnerFilter, resolveConversationModel } from "#lib/server/customModels.ts";
import { selectNewChatModel, systemMessage } from "#lib/server/conversation/create.ts";
import { modelsFor } from "#lib/server/visibleModels.ts";
import { MetricsServer } from "#lib/server/metrics.ts";
import { ringChats } from "#lib/server/bus/channels.ts";
import { deleteConversationStorage } from "#lib/server/conversationStorage.ts";
import { thinkTagPattern } from "#lib/utils/thinkTags.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import { subChatsOf, type ParentChat } from "./family.ts";

const PARENT_FIELDS = {
	userId: 1,
	sessionId: 1,
	parentConversationId: 1,
	model: 1,
	projectId: 1,
	knowledgeBaseIds: 1,
	toolApprovalOverride: 1,
	reasoningEffort: 1,
	loadedConnectors: 1,
	archivedAt: 1,
} as const;

function notFound(): never {
	error(404, "Conversation not found");
}

/** What follows the parent afterwards too. */
const placeOf = ({ projectId, archivedAt }: Pick<Conversation, "projectId" | "archivedAt">) => ({
	projectId: projectId?.toString(),
	archivedAt: archivedAt?.getTime(),
});

/**
 * Starts a sub-chat under a chat of the caller's. It takes over the parent's project, model,
 * knowledge bases, tool approval, thinking effort and loaded connectors, never its messages. It
 * does not count towards the chat limit.
 */
export async function createSubChat(
	locals: App.Locals,
	input: { parentId: ObjectId; title: string; model?: string }
): Promise<{ conversationId: ObjectId }> {
	const where = { _id: input.parentId, ...ownerCondition(locals) };
	const readParent = () => collections.conversations.findOne(where, { projection: PARENT_FIELDS });
	let parent = await readParent();
	if (!parent) notFound();
	if (parent.parentConversationId) error(400, "A sub-chat cannot have sub-chats.");

	const modelId = input.model ?? parent.model;
	// A named model is checked like a new chat's; the parent's is taken as it stands.
	const model = input.model
		? await selectNewChatModel(locals, input.model)
		: (
				await resolveConversationModel(
					modelId,
					await conversationOwnerFilter(parent),
					await modelsFor(locals, modelId)
				)
			)?.model;
	const preprompt = model?.preprompt ?? "";
	const root = systemMessage(preprompt);
	const now = new Date();
	const _id = new ObjectId();

	await collections.conversations.insertOne({
		_id,
		parentConversationId: parent._id,
		title: input.title.replace(thinkTagPattern("gi"), "").trim() || "New Chat",
		rootMessageId: root.id,
		messages: [root],
		model: modelId,
		preprompt,
		createdAt: now,
		updatedAt: now,
		lastActivityAt: now,
		...(locals.user
			? { userId: await writeOwnerKey(locals.user._id) }
			: { sessionId: locals.sessionId }),
		...(parent.projectId ? { projectId: parent.projectId } : {}),
		...(parent.knowledgeBaseIds ? { knowledgeBaseIds: parent.knowledgeBaseIds } : {}),
		...(parent.toolApprovalOverride ? { toolApprovalOverride: parent.toolApprovalOverride } : {}),
		...(parent.reasoningEffort ? { reasoningEffort: parent.reasoningEffort } : {}),
		...(parent.loadedConnectors ? { loadedConnectors: parent.loadedConnectors } : {}),
		...(parent.archivedAt ? { archivedAt: parent.archivedAt } : {}),
	});

	// The parent may have been deleted, moved or archived meanwhile. Whoever did so looked for
	// sub-chats after writing the parent, so either they saw this one or this read sees the change.
	for (;;) {
		const current = await readParent();
		if (!current) {
			await collections.conversations.deleteOne({ _id });
			await deleteConversationStorage(_id);
			notFound();
		}
		const [was, is] = [placeOf(parent), placeOf(current)];
		if (was.projectId === is.projectId && was.archivedAt === is.archivedAt) break;
		parent = current;
		const set = {
			...(current.projectId ? { projectId: current.projectId } : {}),
			...(current.archivedAt ? { archivedAt: current.archivedAt } : {}),
		};
		const unset = {
			...(current.projectId ? {} : { projectId: "" as const }),
			...(current.archivedAt ? {} : { archivedAt: "" as const }),
		};
		await collections.conversations.updateOne(
			{ _id },
			{
				...(Object.keys(set).length ? { $set: set } : {}),
				...(Object.keys(unset).length ? { $unset: unset } : {}),
			}
		);
	}

	if (MetricsServer.isEnabled()) {
		MetricsServer.getMetrics().model.conversationsTotal.inc({ model: modelId });
	}
	return { conversationId: _id };
}

export type SubChatRow = Pick<
	Conversation,
	"_id" | "title" | "model" | "createdAt" | "updatedAt" | "lastActivityAt" | "archivedAt"
>;

/** A chat's sub-chats, newest first. The caller has checked that the parent is theirs. */
export async function listSubChats(parent: ParentChat): Promise<SubChatRow[]> {
	return collections.conversations
		.find(await subChatsOf(parent))
		.project<SubChatRow>({
			title: 1,
			model: 1,
			createdAt: 1,
			updatedAt: 1,
			lastActivityAt: 1,
			archivedAt: 1,
		})
		.sort({ createdAt: -1 })
		.toArray();
}

/**
 * "Keep as its own chat": the sub-chat becomes an ordinary one. What the user allowed for the
 * parent covered it, so it takes a copy.
 */
export async function keepAsOwnChat(locals: App.Locals, id: ObjectId): Promise<void> {
	const subChat = await collections.conversations.findOne(
		{ _id: id, ...ownerCondition(locals) },
		{ projection: { parentConversationId: 1 } }
	);
	const parentId = subChat?.parentConversationId;
	if (!parentId) notFound();
	const parent = await collections.conversations.findOne(
		{ _id: parentId, ...ownerCondition(locals) },
		{ projection: { approvedTools: 1 } }
	);
	const approved = parent?.approvedTools ?? [];
	const kept = await collections.conversations.updateOne(
		{ _id: id, ...ownerCondition(locals), parentConversationId: parentId },
		{
			$unset: { parentConversationId: "" },
			...(approved.length ? { $addToSet: { approvedTools: { $each: approved } } } : {}),
		}
	);
	if (!kept.matchedCount) notFound();
	ringChats(locals);
}
