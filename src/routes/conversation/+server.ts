import type { RequestHandler } from "./$types";
import { error, redirect } from "@sveltejs/kit";
import { base } from "#lib/utils/base.ts";
import { z } from "zod";
import superjson from "superjson";
import { knowledgeBaseViews } from "#lib/server/projects.ts";
import { createConversation } from "#lib/server/conversation/create.ts";

export const POST: RequestHandler = async ({ locals, request }) => {
	const body = await request.text();

	const parsedBody = z
		.object({
			// A catalogue id or one of this person's own custom models; checked below.
			model: z.string(),
			// Accepted for old clients and ignored: the per-model prompts that used to
			// travel here are gone, and a stale tab must not smuggle one back in. A
			// conversation's prompt is the model's own.
			preprompt: z.string().optional(),
			/** Start this conversation inside a project. */
			projectId: z.string().optional(),
			/**
			 * Knowledge bases to attach to this conversation from its first
			 * turn. Validated for shape and reach below; retrieval still
			 * re-checks the reader every turn.
			 */
			knowledgeBaseIds: z.array(z.unknown()).optional(),
			/**
			 * Legacy per-chat web-search state. Accepted for older clients and
			 * ignored: web search follows the user's setting (and the project's
			 * default) at turn time.
			 */
			webSearch: z.boolean().optional(),
			/**
			 * Chat-local tool-approval override for the new conversation,
			 * decided up front at the composer. Absent means no override:
			 * the chat inherits the setting live, so a later default change
			 * still applies to it.
			 */
			toolApprovalOverride: z.enum(["always-allow", "manual"]).optional(),
		})
		.safeParse(JSON.parse(body));

	if (!parsedBody.success) {
		error(400, "Invalid request");
	}
	const values = parsedBody.data;

	const {
		conversationId,
		replaced,
		messages,
		title,
		preprompt,
		rootMessageId,
		projectId,
		projectName,
		seedProjectDefaults,
		attachedKnowledgeBaseIds,
		now,
	} = await createConversation(locals, values, {
		userAgent: request.headers.get("User-Agent") ?? undefined,
	});

	// Alongside the id (the stable public shape of this legacy endpoint), embed
	// the same payload GET /api/v2/conversations/[id] would return, so the
	// client can seed its conversation cache and skip the follow-up GET that
	// otherwise sits between conversation creation and the first generation
	// request. superjson-encoded (as a string field) to preserve Dates exactly
	// like the v2 endpoint does.
	return new Response(
		JSON.stringify({
			conversationId,
			replaced,
			conversation: superjson.stringify({
				messages,
				title,
				model: values.model,
				preprompt,
				rootMessageId,
				id: conversationId,
				// An explicit up-front choice only; absent inherits the setting.
				...(values.toolApprovalOverride !== undefined
					? { toolApprovalOverride: values.toolApprovalOverride }
					: {}),
				...(projectId ? { projectId: projectId.toString() } : {}),
				...(projectName ? { projectName } : {}),
				...(seedProjectDefaults ? { projectDefaults: seedProjectDefaults } : {}),
				updatedAt: now,
				lastActivityAt: now,
				modelId: values.model,
				// Resolved to names so the composer's chips render without a second
				// round trip; a base deleted between validate and this read is left
				// out here, exactly as the GET endpoint would show it.
				knowledgeBases: attachedKnowledgeBaseIds?.length
					? await knowledgeBaseViews(attachedKnowledgeBaseIds)
					: undefined,
			}),
		}),
		{ headers: { "Content-Type": "application/json" } }
	);
};

export const GET: RequestHandler = async () => {
	redirect(302, `${base}/`);
};
