/**
 * Starting a conversation, behind `POST /conversation` and `POST /api/v3/conversations`. Refusals
 * are `error()`s, which each route answers in its own shape.
 */
import { writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { thinkTagPattern } from "#lib/utils/thinkTags.ts";
import { collections } from "#lib/server/database.ts";
import { ObjectId } from "mongodb";
import { error } from "@sveltejs/kit";
import type { Message } from "#lib/types/Message.ts";
import { defaultModel, models, validateModel } from "#lib/server/models.ts";
import { isUnlistedForUsers } from "#lib/server/hiddenModels.ts";
import {
	conversationOwnerFilter,
	isSelectableModel,
	resolveConversationModel,
} from "#lib/server/customModels.ts";
import {
	projectAccess,
	viewerPrincipals,
	parseAttachedKnowledgeBaseIds,
} from "#lib/server/projects.ts";
import { isSelectableCatalogueId, modelsFor } from "#lib/server/visibleModels.ts";
import { v4 } from "uuid";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { usageLimits } from "#lib/server/usageLimits.ts";
import { MetricsServer } from "#lib/server/metrics.ts";
import { removeAbandonedFirstChats } from "#lib/server/abandonedFirstChats.ts";
import { ringChats } from "#lib/server/bus/channels.ts";
import { countListedChats } from "#lib/server/subChats/listed.ts";

export interface NewConversation {
	/** A catalogue id or one of this user's own custom models. */
	model: string;
	projectId?: string;
	knowledgeBaseIds?: unknown[];
	toolApprovalOverride?: "always-allow" | "manual";
}

/** The model a user may start a chat on, resolved to what runs it. */
export async function selectNewChatModel(locals: App.Locals, id: string) {
	// A custom model starts the conversation on itself (`conversation.model`
	// keeps the custom id) while the checks below and the preprompt default look at
	// its base.
	const owner = await conversationOwnerFilter({
		userId: locals.user?._id,
		sessionId: locals.sessionId,
	});
	if (
		!(await isSelectableModel(id, owner, (i) =>
			isSelectableCatalogueId(locals, i, (j) => validateModel(models).safeParse(j).success)
		))
	) {
		error(400, "Invalid request");
	}
	const model = (await resolveConversationModel(id, owner, await modelsFor(locals, id)))?.model;

	if (!model) {
		error(400, "Invalid model");
	}
	if (isUnlistedForUsers(model, defaultModel?.id)) {
		error(400, "This model is not available for new chats.");
	}
	return model;
}

/** The root message every chat starts with. */
export function systemMessage(content: string): Message {
	return {
		id: v4(),
		from: "system",
		content,
		createdAt: new Date(),
		updatedAt: new Date(),
		children: [],
		ancestors: [],
	};
}

export async function createConversation(
	locals: App.Locals,
	input: NewConversation,
	options: { userAgent?: string; id?: ObjectId } = {}
) {
	const values: NewConversation & { preprompt?: string } = { ...input };
	const { userAgent } = options;
	const title = "";

	// Sub-chats do not count towards the limit.
	const convCount = await countListedChats(ownerCondition(locals));

	if (usageLimits?.conversations && convCount > usageLimits?.conversations) {
		error(429, "You have reached the maximum number of chats. Delete some to continue.");
	}

	const model = await selectNewChatModel(locals, values.model);

	// The model's own preprompt, never the body's.
	values.preprompt = model.preprompt ?? "";

	const messages: Message[] = [systemMessage(values.preprompt)];

	const rootMessageId: Message["id"] = messages[0].id;

	// The project, if one was named and this person may use it. Checked here
	// rather than trusted from the body: the id arrives from the browser, and a
	// conversation stamped with a project somebody cannot see would retrieve
	// from that project's knowledge on every turn.
	//
	// A named project that is not visible is a 403 rather than a silent
	// downgrade to a project-less chat. Losing the standing context without
	// being told is how somebody spends an afternoon wondering why the
	// assistant has forgotten their instructions.
	let projectId: ObjectId | undefined;
	let projectName: string | undefined;
	if (values.projectId) {
		if (!locals.user) {
			error(401, "Projects need a signed-in account.");
		}
		const principals = await viewerPrincipals(locals.user, locals.token);
		const access = await projectAccess(values.projectId, locals.user._id, principals);
		if (!access) {
			error(403, "That project is not available to you.");
		}
		projectId = access.project._id;
		projectName = access.project.name || undefined;
	}

	// Bases attached from the composer ride in with the conversation's first
	// turn. Shape, count and reach are checked here rather than trusted from
	// the body, and the validation needs the caller — which also settles that
	// attaching requires a signed-in account, like starting in a project does.
	const attachedKnowledgeBaseIds = await parseAttachedKnowledgeBaseIds(
		values.knowledgeBaseIds,
		locals
	);

	// Web search has no per-chat state any more (the user's setting and the
	// project's default decide at turn time), but the client still seeds the
	// project's defaults into the new chat's first render.
	let seedProjectDefaults: { defaultWebSearch?: boolean } | undefined;
	try {
		const projectDoc =
			projectId !== undefined
				? await collections.projects.findOne(
						{ _id: projectId },
						{ projection: { defaultWebSearch: 1 } }
					)
				: null;
		if (projectDoc) {
			seedProjectDefaults = {
				...(typeof projectDoc.defaultWebSearch === "boolean"
					? { defaultWebSearch: projectDoc.defaultWebSearch }
					: {}),
			};
		}
	} catch {
		// A project that cannot be read contributes no defaults.
	}

	// Always store sanitized titles
	const storedTitle = (title || "New Chat").replace(thinkTagPattern("gi"), "").trim();
	const now = new Date();

	// A first send that failed without a word is replaced by this one, not
	// stacked beside it (see abandonedFirstChats).
	const replaced = projectId ? [] : await removeAbandonedFirstChats(ownerCondition(locals), now);

	const res = await collections.conversations.insertOne({
		_id: options.id ?? new ObjectId(),
		title: storedTitle,
		rootMessageId,
		messages,
		model: values.model,
		preprompt: values.preprompt,
		createdAt: now,
		updatedAt: now,
		lastActivityAt: now,
		userAgent,
		...(locals.user
			? { userId: await writeOwnerKey(locals.user._id) }
			: { sessionId: locals.sessionId }),
		...(projectId ? { projectId } : {}),
		...(attachedKnowledgeBaseIds?.length ? { knowledgeBaseIds: attachedKnowledgeBaseIds } : {}),
		// An explicit up-front choice only; absent inherits the setting.
		...(values.toolApprovalOverride !== undefined
			? { toolApprovalOverride: values.toolApprovalOverride }
			: {}),
	});

	if (MetricsServer.isEnabled()) {
		MetricsServer.getMetrics().model.conversationsTotal.inc({ model: values.model });
	}

	ringChats(locals);

	return {
		conversationId: res.insertedId.toString(),
		replaced,
		messages,
		title: storedTitle,
		preprompt: values.preprompt,
		rootMessageId,
		projectId,
		projectName,
		seedProjectDefaults,
		attachedKnowledgeBaseIds,
		now,
	};
}
