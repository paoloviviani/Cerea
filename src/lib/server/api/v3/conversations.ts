/** The conversations of `/api/v3`: what a row and one conversation look like, and their changes. */
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { isHttpError } from "@sveltejs/kit";
import { z } from "zod";
import { collections } from "#lib/server/database.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { buildSnippet } from "#lib/server/contentSearch.ts";
import {
	knowledgeBaseViews,
	parseAttachedKnowledgeBaseIds,
	projectAccess,
	viewerPrincipals,
} from "#lib/server/projects.ts";
import { conversationOwnerFilter } from "#lib/server/customModels.ts";
import { applyConversationSettings } from "#lib/server/conversationSettings.ts";
import { moveConversationToProject } from "#lib/server/conversationProject.ts";
import { setConversationArchived } from "#lib/server/conversationArchive.ts";
import { createConversation, type NewConversation } from "#lib/server/conversation/create.ts";
import {
	listConversations,
	type ConversationRow,
	type ListAfter,
} from "#lib/server/conversation/list.ts";
import { markConversationRead, projectOfChat } from "#lib/server/conversation/manage.ts";
import { maySelectModel } from "#lib/server/conversation/selectableModel.ts";
import { ringChats } from "#lib/server/bus/channels.ts";
import type { ReasoningEffort } from "#lib/utils/reasoningEfforts.ts";
import type { Conversation } from "#lib/types/Conversation.ts";
import { isWebSession } from "./serialize/web.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { ApiProblem } from "./problem.ts";
import { noConversation, objectIdFrom, ownedConversationId } from "./owned.ts";
import { conversationFileRefs } from "./serialize/files.ts";
import { publishMessage } from "./serialize/message.ts";

const hexId = z.string().regex(/^[0-9a-f]{24}$/);
// `f` is a digest of the filters the cursor was made with: a position means nothing under others.
const cursorSchema = z.union([
	// A search is cut from two rankings, so it is paged by position.
	z.object({ f: z.string(), s: z.number().int().min(0) }),
	z.object({ f: z.string(), a: z.iso.datetime(), id: hexId }),
	z.object({
		f: z.string(),
		l: z.iso.datetime().nullable(),
		u: z.iso.datetime().nullable(),
		n: z.array(hexId),
	}),
]);
type Position = z.infer<typeof cursorSchema>;
type Unbound<T> = T extends unknown ? Omit<T, "f"> : never;

function afterOf(position: Exclude<Position, { s: number }>): ListAfter {
	return "a" in position
		? { archivedAt: new Date(position.a), id: new ObjectId(position.id) }
		: {
				lastActivityAt: position.l ? new Date(position.l) : null,
				updatedAt: position.u ? new Date(position.u) : null,
				seen: position.n.map((id) => new ObjectId(id)),
			};
}

/** Where the next page of a listing without a search starts. */
function positionAfter(
	rows: ConversationRow[],
	archived: boolean,
	previous: Position | undefined
): Unbound<Position> {
	const last = rows[rows.length - 1];
	if (archived) {
		return { a: (last.archivedAt as Date).toISOString(), id: last._id.toString() };
	}
	const l = last.lastActivityAt?.toISOString() ?? null;
	const u = last.updatedAt?.toISOString() ?? null;
	const tied = rows
		.filter(
			(r) =>
				(r.lastActivityAt?.toISOString() ?? null) === l &&
				(r.updatedAt?.toISOString() ?? null) === u
		)
		.map((r) => r._id.toString());
	const earlier = previous && "n" in previous && previous.l === l && previous.u === u;
	return { l, u, n: earlier ? [...previous.n, ...tied] : tied };
}

/** A chat stored by an earlier version may lack any of these, or hold null. */
function datesOf(conv: {
	_id: ObjectId;
	createdAt?: Date | null;
	updatedAt?: Date | null;
	lastActivityAt?: Date | null;
}) {
	const createdAt = conv.createdAt ?? conv._id.getTimestamp();
	const updatedAt = conv.updatedAt ?? conv.lastActivityAt ?? createdAt;
	return { createdAt, updatedAt, lastActivityAt: conv.lastActivityAt ?? updatedAt };
}

function summaryOf(conv: ConversationRow, q: string) {
	const snippet = conv.messages ? buildSnippet(conv.messages, q) : undefined;
	const { updatedAt, lastActivityAt } = datesOf(conv);
	return {
		id: conv._id.toString(),
		title: conv.title ?? "",
		titleByUser: conv.titleSource === "user",
		model: conv.model ?? "",
		projectId: conv.projectId?.toString() ?? null,
		unread: Boolean(conv.scheduledUnread),
		archivedAt: conv.archivedAt ?? null,
		updatedAt,
		lastActivityAt,
		...(snippet
			? {
					snippet: {
						text: snippet.text,
						spans: snippet.spans.map(([start, end]) => ({ start, end })),
						from: snippet.from,
						messageId: snippet.messageId,
					},
				}
			: {}),
	};
}

/** A project's list is for those who can read the project, as its page is. */
async function readableProject(locals: App.Locals, projectId: string): Promise<ObjectId> {
	const access =
		locals.user &&
		(await projectAccess(
			projectId,
			locals.user._id,
			await viewerPrincipals(locals.user, locals.token)
		));
	if (!access) throw new ApiProblem("not_found", "No such project.");
	return access.project._id;
}

export async function listPage(
	locals: App.Locals,
	query: {
		cursor?: string;
		limit: number;
		archived?: boolean;
		projectId?: string;
		q?: string;
		content?: boolean;
	}
) {
	const q = query.q?.trim() ?? "";
	const archived = query.archived === true;
	const position = query.cursor
		? decodeCursor("conversations", cursorSchema, query.cursor)
		: undefined;
	const filters = createHash("sha256")
		.update(
			JSON.stringify([q, archived, query.projectId ?? null, q ? query.content !== false : null])
		)
		.digest("base64url")
		.slice(0, 16);
	if (position && position.f !== filters) {
		throw new ApiProblem("invalid_cursor", "This cursor is not valid here.");
	}
	const skip = position && "s" in position ? position.s : 0;
	const { rows, hasMore } = await listConversations(locals, {
		q,
		archived,
		content: query.content !== false,
		skip,
		limit: query.limit,
		...(query.projectId ? { projectId: await readableProject(locals, query.projectId) } : {}),
		...(position && !("s" in position) ? { after: afterOf(position) } : {}),
	});
	return {
		items: rows.map((row) => summaryOf(row, q)),
		nextCursor: hasMore
			? encodeCursor("conversations", cursorSchema, {
					f: filters,
					...(q ? { s: skip + rows.length } : positionAfter(rows, archived, position)),
				} as Position)
			: null,
	};
}

/** One conversation, without its messages' text. */
export async function conversationView(locals: App.Locals, id: ObjectId) {
	const [conv] = await collections.conversations
		.aggregate<{
			_id: ObjectId;
			title: string;
			titleSource?: string;
			model: string;
			projectId?: ObjectId;
			knowledgeBaseIds?: string[];
			webSearch?: boolean;
			toolApprovalOverride?: "always-allow" | "manual";
			reasoningEffort?: ReasoningEffort;
			scheduledUnread?: boolean;
			archivedAt?: Date | null;
			createdAt: Date;
			updatedAt: Date;
			lastActivityAt?: Date;
			replies?: { id: string; from: string }[];
			preprompt?: string;
			rootMessageId?: string;
			plan?: Conversation["plan"];
			archivedSubAgents?: string[];
			deletedSubAgents?: string[];
			prunedArtifactVersions?: string[];
		}>([
			{ $match: { _id: id, ...ownerCondition(locals) } },
			{
				$project: {
					title: 1,
					titleSource: 1,
					model: 1,
					projectId: 1,
					knowledgeBaseIds: 1,
					webSearch: 1,
					toolApprovalOverride: 1,
					reasoningEffort: 1,
					scheduledUnread: 1,
					archivedAt: 1,
					createdAt: 1,
					updatedAt: 1,
					lastActivityAt: 1,
					preprompt: 1,
					rootMessageId: 1,
					plan: 1,
					archivedSubAgents: 1,
					deletedSubAgents: 1,
					prunedArtifactVersions: 1,
					replies: {
						$map: {
							input: {
								$filter: {
									input: "$messages",
									as: "m",
									cond: { $eq: ["$$m.from", "assistant"] },
								},
							},
							as: "m",
							in: { id: "$$m.id", from: "$$m.from" },
						},
					},
				},
			},
		])
		.toArray();
	if (!conv) throw noConversation();
	const last = conv.replies?.at(-1);
	const state = last
		? await collections.turnStates.findOne({ conversationId: id, messageId: last.id })
		: null;
	const { projectName, projectDefaults } = await projectOfChat(locals, conv.projectId);
	const { createdAt, updatedAt, lastActivityAt } = datesOf(conv);
	return {
		id: conv._id.toString(),
		title: conv.title ?? "",
		titleByUser: conv.titleSource === "user",
		model: conv.model ?? "",
		projectId: conv.projectId?.toString() ?? null,
		projectName: projectName ?? null,
		knowledgeBases: await knowledgeBaseViews(conv.knowledgeBaseIds),
		webSearch: conv.webSearch ?? null,
		toolApproval: conv.toolApprovalOverride ?? undefined,
		reasoningEffort: conv.reasoningEffort ?? undefined,
		unread: Boolean(conv.scheduledUnread),
		archivedAt: conv.archivedAt ?? null,
		createdAt,
		updatedAt,
		lastActivityAt,
		...(state
			? {
					reply: {
						messageId: state.messageId,
						status: state.status,
						until: state.waitUntil,
						reason: state.waitReason,
						error: state.error,
						serverNow: new Date(),
					},
				}
			: {}),
		systemPrompt: conv.preprompt || undefined,
		rootMessageId: conv.rootMessageId ?? undefined,
		projectDefaults,
		plan: conv.plan ?? undefined,
		archivedSubAgents: conv.archivedSubAgents,
		deletedSubAgents: conv.deletedSubAgents,
		...(isWebSession(locals) && conv.prunedArtifactVersions
			? { web: { prunedArtifactVersions: conv.prunedArtifactVersions } }
			: {}),
	};
}

export async function openConversation(locals: App.Locals, id: string, markRead = true) {
	const _id = await ownedConversationId(locals, id);
	const view = await conversationView(locals, _id);
	if (markRead && view.unread) await markConversationRead(locals, _id);
	return view;
}

/** The id a repeat of the same request comes to: the owner's, and nobody else's. */
function idFor(locals: App.Locals, key: string): ObjectId {
	const owner = locals.user ? `u:${locals.user._id}` : `s:${locals.sessionId}`;
	return new ObjectId(createHash("sha256").update(`${owner}\0${key}`).digest().subarray(0, 12));
}

export async function startConversation(
	locals: App.Locals,
	input: NewConversation & { idempotencyKey?: string; userAgent?: string }
) {
	const { idempotencyKey, userAgent, ...values } = input;
	const id = idempotencyKey ? idFor(locals, idempotencyKey) : undefined;
	const existing = async () =>
		id &&
		(await collections.conversations.countDocuments({ _id: id, ...ownerCondition(locals) })) > 0;
	if (id && (await existing())) return conversationView(locals, id);
	try {
		const created = await createConversation(locals, values, { userAgent, id });
		const _id = new ObjectId(created.conversationId);
		const files = conversationFileRefs({ _id });
		const messages = await Promise.all(
			created.messages.map((message) =>
				publishMessage({
					message,
					parentId: undefined,
					children: [],
					status: undefined,
					eventNumber: undefined,
					files,
					pruned: new Set(),
				})
			)
		);
		return {
			...(await conversationView(locals, _id)),
			messages: messages.filter((message) => message !== undefined),
			replaced: created.replaced,
		};
	} catch (thrown) {
		// The only 429 of a creation: a full account, which waiting does not clear.
		if (isHttpError(thrown, 429)) throw new ApiProblem("limit_reached", thrown.body.message);
		// Two repeats at the same moment: the other one made it.
		if (id && (thrown as { code?: number }).code === 11000 && (await existing())) {
			return conversationView(locals, id);
		}
		throw thrown;
	}
}

export async function changeConversation(
	locals: App.Locals,
	id: string,
	body: {
		title?: string;
		model?: string;
		projectId?: string | null;
		archived?: boolean;
		knowledgeBaseIds?: string[];
		webSearch?: boolean;
		toolApproval?: "always-allow" | "manual";
		reasoningEffort?: string | null;
	}
) {
	const _id = await ownedConversationId(locals, id);
	// Everything that can be refused is checked before anything is written.
	if (body.archived && body.projectId) {
		throw new ApiProblem("invalid_request", "An archived conversation is in no project.", {
			fields: ["body.projectId"],
		});
	}
	if (body.projectId && !objectIdFrom(body.projectId)) {
		throw new ApiProblem("not_found", "No such project.");
	}
	if (body.model !== undefined) {
		const current = await collections.conversations.findOne(
			{ _id },
			{ projection: { model: 1, userId: 1, sessionId: 1 } }
		);
		// Re-sending the current model is not a new selection (as in the web).
		if (
			current &&
			body.model !== current.model &&
			!(await maySelectModel(locals, body.model, await conversationOwnerFilter(current)))
		) {
			throw new ApiProblem("invalid_request", "Invalid model ID", {
				fields: ["body.model"],
			});
		}
	}
	const knowledgeBaseIds = await parseAttachedKnowledgeBaseIds(body.knowledgeBaseIds, locals);

	if (body.projectId !== undefined) {
		await moveConversationToProject({ locals, conversationId: id, projectId: body.projectId });
		ringChats(locals);
	}
	let leftProject: boolean | undefined;
	if (body.archived !== undefined) {
		const result = await setConversationArchived({
			locals,
			conversationId: id,
			archived: body.archived,
		});
		if (body.archived) leftProject = result.leftProject;
	}
	const settings = {
		title: body.title,
		model: body.model,
		webSearch: body.webSearch,
		toolApprovalOverride: body.toolApproval,
		reasoningEffort: body.reasoningEffort as ReasoningEffort | null | undefined,
		knowledgeBaseIds,
	};
	if (Object.values(settings).some((value) => value !== undefined)) {
		const filter = { _id, ...ownerCondition(locals) };
		await applyConversationSettings(filter, settings);
		if (body.model !== undefined) {
			await collections.conversations.updateOne(filter, { $set: { updatedAt: new Date() } });
		}
		if (body.title !== undefined) ringChats(locals);
	}
	return { ...(await conversationView(locals, _id)), leftProject };
}
