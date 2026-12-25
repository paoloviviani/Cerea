import { withArtifactEdits } from "#lib/server/artifactEdits/rows.ts";
import { ObjectId } from "mongodb";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { collections } from "#lib/server/database.ts";
import { agentVersionId } from "#lib/server/transfer/agentArtifacts.ts";
import type { FileManifestEntry } from "#lib/types/FileRegistry.ts";
import { newestArtifacts } from "#lib/server/artifactEdits/branch.ts";
import { artifactFileName } from "#lib/utils/artifacts.ts";
import type { Message } from "#lib/types/Message.ts";

/**
 * What the Artifacts tabs list (a project's, or the chats that are in no
 * project): everything the model made in the caller's chats, one row per
 * artifact, newest first. The side panel derives the same two kinds in the
 * browser, one chat at a time; this reads them across chats with one query
 * per store, never one per chat:
 *
 * - files (`codeExecutionOutputs`: Python runs, Office documents from the
 *   `doc_*` tools, conversions) — grouped by chat and name, the newest row
 *   is the latest version and the row count is the version count. The store
 *   holds only what a run or tool produced; an upload is a message
 *   attachment, which this never reads, so uploads are not listed.
 * - text artifacts (`<artifact>` tags in assistant messages) — parsed with
 *   the same `collectArtifacts` the panel uses, from the messages that
 *   mention the tag, in one aggregation.
 *
 * Scope is the caller's own chats (`owner` is their `authCondition`): in a
 * shared project a colleague's chats are never read, so their artifacts and
 * titles never leave the server.
 */

export type ArtifactListKind = "file" | "artifact" | "agent";

export interface ArtifactListItem {
	kind: ArtifactListKind;
	/** The name to show: a file's name, a text artifact's latest title. */
	name: string;
	/** What the side panel opens it by: the file name, or the artifact's identifier. */
	identifier: string;
	/** A text artifact's type ("html", "markdown"...); a file's MIME type. */
	type: string;
	/** The latest version's number, and how many there are. */
	version: number;
	versionCount: number;
	conversationId: string;
	conversationTitle: string;
	at: string;
	/** Files only: for the download link and the size label. */
	sha256?: string;
	size?: number;
	/** Files only, and only when asked for: the stored row of the latest version. */
	rowId?: ObjectId;
	/** Agent files only, and only when asked for: the latest version's id (`agentVersionId`). */
	versionId?: string;
	/**
	 * `kind: "agent"` (ADR 0150 item 3): a file an agent showed, kept in Cerea. `conversationId` and
	 * `conversationTitle` are the chat that started the session when there is one, else empty; the
	 * row opens the session (`/code?device=&ws=&agent=`).
	 */
	agent?: {
		fileId: string;
		deviceId: string;
		workspaceId: string;
		sessionId: string;
		/** The computer's name. */
		machine: string;
		/** The session's title as the chat knew it, or empty. */
		sessionTitle: string;
	};
}

export interface ArtifactListScope {
	/** `ownerCondition(locals)`: the caller's own chats. */
	owner: Record<string, unknown>;
	/** A project's chats, or null for the chats that are in no project. */
	projectId: ObjectId | null;
	/** The signed-in user, who owns agent artifacts (a session with no account has none). */
	userId?: ObjectId;
	/** The user may use code agents (the same gate as the copies' download route): without it no agent files are listed. */
	agents?: boolean;
}

const fold = (text: string) =>
	text
		.normalize("NFD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase();

interface ChatRow {
	_id: ObjectId;
	title: string;
}

async function ownChats({ owner, projectId }: ArtifactListScope): Promise<Map<string, string>> {
	const rows = await collections.conversations
		// An archived chat is out of sight everywhere but the Archived tab, and so are its files.
		.find({ ...owner, projectId, archivedAt: null } as never)
		.project<ChatRow>({ title: 1 })
		.toArray();
	return new Map(rows.map((row) => [String(row._id), row.title]));
}

async function fileItems(chats: Map<string, string>, rowIds = false): Promise<ArtifactListItem[]> {
	if (chats.size === 0) return [];
	const ids = [...chats.keys()].map((id) => new ObjectId(id));
	const groups = await collections.codeExecutionOutputs
		.aggregate<{
			_id: { c: ObjectId; n: string };
			count: number;
			version?: number;
			mime: string;
			sha256: string;
			size: number;
			at: Date;
			rowId: ObjectId;
		}>(
			[
				// An MCP App's stored page is kept in this store for reloads, but it is not the user's file.
				{ $match: { conversationId: { $in: ids }, tool: { $ne: "mcp_app" } } },
				// The version that is current now: a restore (`latestAt`) puts an older one back on top.
				{
					$project: {
						conversationId: 1,
						name: 1,
						version: 1,
						mime: 1,
						sha256: 1,
						size: 1,
						liveAt: { $ifNull: ["$latestAt", "$createdAt"] },
					},
				},
				{ $sort: { liveAt: -1, _id: -1 } },
				{
					$group: {
						_id: { c: "$conversationId", n: "$name" },
						count: { $sum: 1 },
						version: { $first: "$version" },
						mime: { $first: "$mime" },
						sha256: { $first: "$sha256" },
						size: { $first: "$size" },
						at: { $first: "$liveAt" },
						rowId: { $first: "$_id" },
					},
				},
			],
			{ allowDiskUse: true }
		)
		.toArray();
	return groups.map((group) => ({
		kind: "file" as const,
		name: group._id.n,
		identifier: group._id.n,
		type: group.mime,
		version: group.version ?? group.count,
		versionCount: group.count,
		conversationId: String(group._id.c),
		conversationTitle: chats.get(String(group._id.c)) ?? "",
		at: group.at.toISOString(),
		sha256: group.sha256,
		size: group.size,
		...(rowIds ? { rowId: group.rowId } : {}),
	}));
}

type ArtifactMessage = Pick<
	Message,
	"id" | "from" | "content" | "oneVersionPerTurn" | "ancestors"
> & {
	artifactEdits?: Message["artifactEdits"];
	createdAt?: Date;
};

/** The messages of the chats that mention an artifact tag, grouped by chat. */
async function artifactMessages(scope: ArtifactListScope) {
	return collections.conversations
		.aggregate<{
			_id: ObjectId;
			title: string;
			updatedAt: Date;
			messages: ArtifactMessage[];
			prunedArtifactVersions?: string[];
		}>([
			{
				$match: {
					...scope.owner,
					projectId: scope.projectId,
					archivedAt: null,
					messages: {
						$elemMatch: { from: "assistant", content: { $regex: "<+artifact\\b", $options: "i" } },
					},
				},
			},
			{
				$project: {
					title: 1,
					updatedAt: 1,
					prunedArtifactVersions: 1,
					// Every message of the path, questions too (a hand edit can count from one); only an
					// answer that writes an artifact carries its text.
					messages: {
						$map: {
							input: "$messages",
							as: "m",
							in: {
								id: "$$m.id",
								from: "$$m.from",
								content: {
									$cond: [
										{
											$and: [
												{ $eq: ["$$m.from", "assistant"] },
												{
													$regexMatch: {
														input: { $ifNull: ["$$m.content", ""] },
														regex: "<+artifact\\b",
														options: "i",
													},
												},
											],
										},
										"$$m.content",
										"",
									],
								},
								oneVersionPerTurn: "$$m.oneVersionPerTurn",
								createdAt: "$$m.createdAt",
								// Left absent on a legacy message: that is how it is told apart.
								ancestors: "$$m.ancestors",
							},
						},
					},
				},
			},
		])
		.toArray();
}

async function textItems(scope: ArtifactListScope): Promise<ArtifactListItem[]> {
	const items: ArtifactListItem[] = [];
	for (const chat of await artifactMessages(scope)) {
		chat.messages = await withArtifactEdits(chat._id, chat.messages);
		const when = new Map(chat.messages.map((message) => [message.id, message.createdAt]));
		const pruned = new Set(chat.prunedArtifactVersions ?? []);
		for (const artifact of newestArtifacts(chat.messages, pruned).values()) {
			const latest = artifact.versions.at(-1);
			if (!latest) continue;
			items.push({
				kind: "artifact",
				name: latest.title,
				identifier: artifact.identifier,
				type: latest.type,
				version: latest.version,
				versionCount: artifact.versions.filter((v) => !v.deleted).length,
				conversationId: String(chat._id),
				conversationTitle: chat.title,
				at: (when.get(latest.messageId) ?? chat.updatedAt).toISOString(),
			});
		}
	}
	return items;
}

/**
 * The files agents showed and Cerea kept (the registry's agent-session scope), owner-scoped, in one
 * query on the registry. A session belongs to the project of the chat that started it
 * (`agentSessionChats`) and otherwise to the chats in no project; an archived chat's are left out
 * like its other files. Names the computer and the session.
 */
interface AgentRow {
	_id: ObjectId;
	path: string;
	scope: { deviceId: string; sessionId: string };
	provenance: { kind: string; workspaceId?: string };
	versionCount: number;
	latest: {
		sha256: string;
		size: number;
		mime: string;
		at: Date;
		files?: FileManifestEntry[];
	} | null;
}

async function agentItems(scope: ArtifactListScope, ids = false): Promise<ArtifactListItem[]> {
	if (!scope.userId || !scope.agents) return [];
	// Only what a row of the list shows: the path, scope, provenance, the latest version's digest,
	// size, type, date and kept files, and how many versions there are (never the versions
	// themselves).
	const rows = await collections.fileRegistry
		.aggregate<AgentRow>([
			{
				$match: {
					userId: await ownerFilterValue(scope.userId),
					"scope.kind": "agentSession",
				},
			},
			{
				$project: {
					path: 1,
					scope: 1,
					provenance: 1,
					versionCount: { $size: "$versions" },
					latest: {
						$let: {
							vars: { v: { $arrayElemAt: ["$versions", -1] } },
							in: {
								sha256: "$$v.sha256",
								size: "$$v.size",
								mime: "$$v.mime",
								at: "$$v.at",
								files: "$$v.files",
							},
						},
					},
				},
			},
		])
		.toArray();
	if (rows.length === 0) return [];
	const links = await collections.agentSessionChats
		.find({ userId: await ownerFilterValue(scope.userId) })
		.project<{ deviceId: string; sessionId: string; conversationId: ObjectId; title: string }>({
			deviceId: 1,
			sessionId: 1,
			conversationId: 1,
			title: 1,
		})
		.toArray();
	const linkOf = new Map(links.map((l) => [`${l.deviceId}:${l.sessionId}`, l]));
	const chatIds = [...new Set(links.map((l) => String(l.conversationId)))].map(
		(id) => new ObjectId(id)
	);
	const chats = chatIds.length
		? await collections.conversations
				.find({ _id: { $in: chatIds }, ...scope.owner } as never)
				.project<{
					_id: ObjectId;
					title: string;
					projectId?: ObjectId | null;
					archivedAt?: Date | null;
				}>({ title: 1, projectId: 1, archivedAt: 1 })
				.toArray()
		: [];
	const chatOf = new Map(chats.map((c) => [String(c._id), c]));
	const devices = await collections.codeDevices
		.find({
			userId: await ownerFilterValue(scope.userId),
			_id: {
				$in: [...new Set(rows.map((r) => r.scope.deviceId))]
					.filter(ObjectId.isValid)
					.map((id) => new ObjectId(id)),
			},
		})
		.project<{ _id: ObjectId; name: string }>({ name: 1 })
		.toArray();
	const machineOf = new Map(devices.map((d) => [String(d._id), d.name]));
	const items: ArtifactListItem[] = [];
	for (const row of rows) {
		const latest = row.latest;
		if (!latest?.sha256) continue;
		const link = linkOf.get(`${row.scope.deviceId}:${row.scope.sessionId}`);
		const chat = link ? chatOf.get(String(link.conversationId)) : undefined;
		// A chat that is not the caller's does not place the session: it is then in no project. The
		// sessions of an archived chat are left out, like that chat's other files.
		const projectId = chat && !chat.archivedAt ? (chat.projectId ?? null) : null;
		if (chat?.archivedAt) continue;
		if ((projectId?.toString() ?? null) !== (scope.projectId?.toString() ?? null)) continue;
		items.push({
			kind: "agent",
			name: row.path.split("/").pop() ?? row.path,
			identifier: row.path,
			type: latest.mime,
			version: row.versionCount,
			versionCount: row.versionCount,
			conversationId: chat ? String(chat._id) : "",
			conversationTitle: chat?.title ?? "",
			at: latest.at.toISOString(),
			sha256: latest.sha256,
			size: latest.size,
			...(ids
				? { versionId: agentVersionId({ ...latest, files: latest.files ?? undefined }) }
				: {}),
			agent: {
				fileId: row._id.toHexString(),
				deviceId: row.scope.deviceId,
				workspaceId: row.provenance.workspaceId ?? "",
				sessionId: row.scope.sessionId,
				machine: machineOf.get(row.scope.deviceId) ?? "",
				sessionTitle: link?.title ?? "",
			},
		});
	}
	return items;
}

export interface ArtifactListPage {
	data: ArtifactListItem[];
	hasMore: boolean;
}

/** All of the scope's artifacts, newest first, optionally narrowed by a name filter. */
export async function allArtifacts(
	scope: ArtifactListScope,
	{ q = "", rowIds = false }: { q?: string; rowIds?: boolean } = {}
): Promise<ArtifactListItem[]> {
	const chats = await ownChats(scope);
	const [files, texts, agents] = await Promise.all([
		fileItems(chats, rowIds),
		chats.size === 0 ? [] : textItems(scope),
		agentItems(scope, rowIds),
	]);
	const wanted = fold(q.trim());
	return [...files, ...texts, ...agents]
		.filter((item) => !wanted || fold(item.name).includes(wanted))
		.sort((a, b) => b.at.localeCompare(a.at) || a.name.localeCompare(b.name));
}

/** One page of them. */
export async function listArtifacts(
	scope: ArtifactListScope,
	{ q = "", page = 0, pageSize }: { q?: string; page?: number; pageSize: number }
): Promise<ArtifactListPage> {
	const all = await allArtifacts(scope, { q });
	const start = page * pageSize;
	return { data: all.slice(start, start + pageSize), hasMore: all.length > start + pageSize };
}

/** A text artifact as a download that is never rendered. */
export function artifactDownload(file: { name: string; content: string }): Response {
	return new Response(file.content, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Security-Policy": "default-src 'none'; sandbox;",
			"X-Content-Type-Options": "nosniff",
			"Content-Disposition": `attachment; filename="${file.name.replace(/[\r\n"\\/]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
		},
	});
}

/** A text artifact's latest content as a download, from a chat of the caller's. */
export async function latestArtifactFile(
	owner: Record<string, unknown>,
	conversationId: ObjectId,
	identifier: string
): Promise<{ name: string; content: string } | undefined> {
	const conversation = await collections.conversations.findOne(
		{ _id: conversationId, ...owner } as never,
		{
			projection: {
				messages: { id: 1, from: 1, content: 1, oneVersionPerTurn: 1, ancestors: 1 },
				prunedArtifactVersions: 1,
			},
		}
	);
	if (!conversation) return undefined;
	const latest = newestArtifacts(
		await withArtifactEdits(conversationId, conversation.messages),
		new Set(conversation.prunedArtifactVersions ?? [])
	)
		.get(identifier)
		?.versions.at(-1);
	return latest ? { name: artifactFileName(latest), content: latest.content } : undefined;
}
