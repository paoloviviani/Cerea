/** What the artifact endpoints answer, from what is stored. */
import { ObjectId } from "mongodb";
import type { z } from "zod";
import type { listArtifactsEndpoint } from "#lib/api/v3/artifacts.ts";
import { allArtifacts, type ArtifactListItem } from "#lib/server/artifactsList.ts";
import { codeAgentsAllowedFor, codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import { collections } from "#lib/server/database.ts";
import { listConversationFiles } from "#lib/server/files/conversationFiles.ts";
import { conversationFileId, outputVersionId } from "#lib/server/files/fileIds.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { projectAccess, viewerPrincipals } from "#lib/server/projects.ts";
import type { AgentArtifactDto } from "#lib/server/transfer/agentArtifacts.ts";
import { pageOfArray } from "./arrayPage.ts";
import { ApiProblem } from "./problem.ts";

/** A pasted text's mime type: a result named like one can belong to the paste's file. */
const PASTE_MIME = "application/vnd.chatui.clipboard";

async function scopeProject(locals: App.Locals, wanted: string): Promise<ObjectId | null> {
	if (wanted === "none") return null;
	if (!locals.user) throw new ApiProblem("unauthenticated", "Sign in to continue.");
	const principals = await viewerPrincipals(locals.user, locals.token);
	const access = await projectAccess(wanted, locals.user._id, principals);
	if (!access) throw new ApiProblem("not_found", "No such project.");
	return access.project._id;
}

/**
 * The files-endpoint ids of the produced files on a page. They follow from the name, except in a
 * chat with pasted texts, whose files are read to find the right one.
 */
async function fileIds(items: ArtifactListItem[]) {
	const rows = items.filter((item) => item.rowId);
	const chats = [...new Set(rows.map((item) => item.conversationId))];
	const pasted = chats.length
		? await collections.conversations
				.find({
					_id: { $in: chats.map((id) => new ObjectId(id)) },
					"messages.files.mime": PASTE_MIME,
				})
				.project<{ _id: ObjectId }>({ _id: 1 })
				.toArray()
		: [];
	const known = new Map<string, string>();
	for (const { _id } of pasted) {
		for (const file of await listConversationFiles({ _id })) {
			for (const version of file.versions) known.set(version.id, file.id);
		}
	}
	return (item: ArtifactListItem) => {
		if (!item.rowId) return {};
		const versionId = outputVersionId(item.rowId);
		return {
			versionId,
			fileId: known.get(versionId) ?? conversationFileId(item.conversationId, item.name),
		};
	};
}

export async function artifactsPage(
	locals: App.Locals,
	{ project, q = "", cursor, limit }: z.output<typeof listArtifactsEndpoint.query>
) {
	const projectId = await scopeProject(locals, project);
	const all = await allArtifacts(
		{
			owner: ownerCondition(locals),
			projectId,
			...(locals.user ? { userId: locals.user._id } : {}),
			// The files of agent sessions follow the same gate as their download route.
			agents: Boolean(locals.user) && codeAgentsEnabled() && (await codeAgentsAllowedFor(locals)),
		},
		{ q, rowIds: true }
	);
	const page = pageOfArray(
		`artifacts:${project}:${q}`,
		all,
		(item) => item.agent?.fileId ?? `${item.conversationId}:${item.kind}:${item.identifier}`,
		{ cursor, limit }
	);
	const ids = await fileIds(page.items);
	return {
		nextCursor: page.nextCursor,
		items: page.items.map((item) => ({
			kind: item.kind,
			name: item.name,
			identifier: item.identifier,
			type: item.type,
			version: item.version,
			versionCount: item.versionCount,
			updatedAt: item.at,
			conversationId: item.conversationId || undefined,
			conversationTitle: item.conversationId ? item.conversationTitle : undefined,
			size: item.size,
			...ids(item),
			...(item.agent
				? {
						versionId: item.sha256,
						agent: {
							artifactId: item.agent.fileId,
							computerId: item.agent.deviceId,
							workspaceId: item.agent.workspaceId,
							sessionId: item.agent.sessionId,
							computerName: item.agent.machine,
							sessionTitle: item.agent.sessionTitle,
						},
					}
				: {}),
		})),
	};
}

export function agentArtifactOut({ id, path, versions }: AgentArtifactDto) {
	return {
		id,
		path,
		versions: versions.map(({ sha256, mime, at, files, callIds, ...version }) => ({
			...version,
			id: sha256,
			type: mime,
			createdAt: at,
			callIds: callIds ?? [],
			files: (files ?? []).map((file) => ({ path: file.relPath, size: file.size })),
		})),
	};
}
