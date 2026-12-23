import { withArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import { reconcileWithTurnState } from "#lib/utils/generationState.ts";
import { error, type RequestHandler } from "@sveltejs/kit";
import { superjsonResponse } from "#lib/server/api/utils/superjsonResponse.ts";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { resolveConversation } from "#lib/server/api/utils/resolveConversation.ts";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { ObjectId } from "mongodb";
import { conversationOwnerFilter } from "#lib/server/customModels.ts";
import { maySelectModel } from "#lib/server/conversation/selectableModel.ts";
import {
	deleteConversation,
	markConversationRead,
	projectOfChat,
} from "#lib/server/conversation/manage.ts";
import { ringChats } from "#lib/server/bus/channels.ts";
import { applyConversationSettings } from "#lib/server/conversationSettings.ts";
import { knowledgeBaseViews, parseAttachedKnowledgeBaseIds } from "#lib/server/projects.ts";
import type { TurnStateSnapshot } from "#lib/types/TurnState.ts";
import { moveConversationToProject } from "#lib/server/conversationProject.ts";
import { setConversationArchived } from "#lib/server/conversationArchive.ts";
import { withRunFiles } from "#lib/server/execution/runFiles.ts";

export const GET: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);

	const conversation = await resolveConversation(params.id ?? "", locals);

	// Opening a conversation a scheduled run answered in reads it.
	if ("scheduledUnread" in conversation) await markConversationRead(locals, conversation._id);

	// The last assistant message's authoritative liveness, alongside the
	// snapshot it describes. `serverNow` lets the client correct clock skew so
	// a waiting turn's countdown renders true remaining time on load.
	const lastAssistant = [...conversation.messages]
		.reverse()
		.find((message) => message.from === "assistant");
	const turnStateDoc = lastAssistant
		? await collections.turnStates
				.findOne({ conversationId: new ObjectId(conversation._id), messageId: lastAssistant.id })
				.catch(() => null)
		: null;
	const turnState: TurnStateSnapshot | undefined = turnStateDoc
		? {
				messageId: turnStateDoc.messageId,
				status: turnStateDoc.status,
				serverNow: Date.now(),
				...(turnStateDoc.waitUntil ? { until: turnStateDoc.waitUntil.getTime() } : {}),
				...(turnStateDoc.waitReason ? { reason: turnStateDoc.waitReason } : {}),
				...(turnStateDoc.error ? { error: turnStateDoc.error } : {}),
			}
		: undefined;

	// Project defaults ride along so a first-opened chat can seed its per-chat
	// state (web search) without a second round trip, and the project's name for
	// the chat's way back to it.
	const { projectName, projectDefaults } = await projectOfChat(
		locals,
		"projectId" in conversation ? conversation.projectId : undefined
	);

	// A code block's and an artifact cell's stored files, on their messages.
	const messages = (
		await withArtifactEdits(
			conversation._id,
			await withRunFiles(conversation._id, conversation.messages)
		)
	)
		// The timezone is kept for a resume alone.
		.map(({ timezone: _, ...message }) => reconcileWithTurnState(message, turnState));

	return superjsonResponse({
		messages,
		title: conversation.title,
		model: conversation.model,
		projectDefaults,
		preprompt: conversation.preprompt,
		rootMessageId: conversation.rootMessageId,
		id: conversation._id.toString(),
		updatedAt: conversation.updatedAt,
		modelId: conversation.model,
		// The composer's chips read this back on load.
		knowledgeBases:
			"knowledgeBaseIds" in conversation
				? await knowledgeBaseViews(conversation.knowledgeBaseIds)
				: undefined,
		webSearch: "webSearch" in conversation ? conversation.webSearch : undefined,
		toolApprovalOverride:
			"toolApprovalOverride" in conversation ? conversation.toolApprovalOverride : undefined,
		reasoningEffort: "reasoningEffort" in conversation ? conversation.reasoningEffort : undefined,
		projectId:
			"projectId" in conversation && conversation.projectId
				? conversation.projectId.toString()
				: undefined,
		projectName,
		plan: "plan" in conversation ? conversation.plan : undefined,
		prunedArtifactVersions:
			"prunedArtifactVersions" in conversation ? conversation.prunedArtifactVersions : undefined,
		archivedSubAgents:
			"archivedSubAgents" in conversation ? conversation.archivedSubAgents : undefined,
		deletedSubAgents:
			"deletedSubAgents" in conversation ? conversation.deletedSubAgents : undefined,
		turnState,
	});
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	requireAuth(locals);

	const id = params.id ?? "";
	if (!ObjectId.isValid(id)) {
		error(400, "Invalid conversation ID");
	}
	if (!(await deleteConversation(locals, new ObjectId(id)))) {
		error(404, "Conversation not found");
	}

	return superjsonResponse({ success: true });
};

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
	requireAuth(locals);

	const body = await request.json();

	// Archiving: its own operation, owner only (see conversationArchive.ts).
	if (body && "archived" in body) {
		const result = await setConversationArchived({
			locals,
			conversationId: params.id ?? "",
			archived: body.archived,
		});
		return superjsonResponse({ success: true, ...result });
	}

	// Moving a chat into, between or out of projects: its own operation, with
	// its own permission rules (see conversationProject.ts).
	let moved: { projectId: string | null; projectName: string | null } | undefined;
	if (body && "projectId" in body) {
		moved = await moveConversationToProject({
			locals,
			conversationId: params.id ?? "",
			projectId: body.projectId,
		});
		if (Object.keys(body).every((key) => key === "projectId")) {
			return superjsonResponse({ success: true, ...moved });
		}
	}

	const title = body?.title as string | undefined;
	const model = body?.model as string | undefined;
	const webSearch = body?.webSearch as boolean | undefined;
	const toolApprovalOverride = body?.toolApprovalOverride as "always-allow" | "manual" | undefined;

	if (title !== undefined) {
		if (typeof title !== "string" || title.length === 0 || title.length > 100) {
			error(400, "Title must be a string between 1 and 100 characters");
		}
	}

	// Re-sending the chat's current model is not a new selection: a chat on a
	// model an administrator has since hidden keeps working (same rule as
	// `/conversation/[id]`). Only a change TO another model is checked.
	const currentModel =
		model !== undefined && ObjectId.isValid(params.id ?? "")
			? (
					await collections.conversations.findOne(
						{ _id: new ObjectId(params.id), ...ownerCondition(locals) },
						{ projection: { model: 1 } }
					)
				)?.model
			: undefined;

	if (
		model !== undefined &&
		model !== currentModel &&
		!(await maySelectModel(
			locals,
			model,
			await conversationOwnerFilter({ userId: locals.user?._id, sessionId: locals.sessionId })
		))
	) {
		error(400, "Invalid model ID");
	}

	if (webSearch !== undefined && typeof webSearch !== "boolean") {
		error(400, "webSearch must be a boolean");
	}

	if (
		toolApprovalOverride !== undefined &&
		toolApprovalOverride !== "always-allow" &&
		toolApprovalOverride !== "manual"
	) {
		error(400, 'toolApprovalOverride must be "always-allow" or "manual"');
	}

	// Validated here rather than trusted from the body: shape, count and —
	// unlike a project create — reach, because this is a live attach from a
	// picker the client has just shown (see parseAttachedKnowledgeBaseIds).
	const knowledgeBaseIds = await parseAttachedKnowledgeBaseIds(body?.knowledgeBaseIds, locals);

	const id = params.id ?? "";
	if (!ObjectId.isValid(id)) {
		error(400, "Invalid conversation ID");
	}

	// Shared with the legacy handler: a plain $set here would change the pinned
	// model without recording who produced the existing turns, and the next
	// request would replay one model's reasoning onto another.
	const res = await applyConversationSettings(
		{ _id: new ObjectId(id), ...ownerCondition(locals) },
		{
			title,
			model,
			...(webSearch !== undefined ? { webSearch } : {}),
			...(toolApprovalOverride !== undefined ? { toolApprovalOverride } : {}),
			...(knowledgeBaseIds !== undefined ? { knowledgeBaseIds } : {}),
		}
	);

	if (typeof res.matchedCount === "number" ? res.matchedCount === 0 : res.modifiedCount === 0) {
		error(404, "Conversation not found");
	}

	if (model !== undefined) {
		const patch: Record<string, unknown> = { updatedAt: new Date() };
		patch.model = model;
		await collections.conversations.updateOne(
			{ _id: new ObjectId(id), ...ownerCondition(locals) },
			{ $set: patch }
		);
	}

	if (title !== undefined) ringChats(locals);

	return superjsonResponse({ success: true });
};
