/** What the artifact endpoints answer, from what is stored. */
import { ObjectId } from "mongodb";
import type { z } from "zod";
import type { listArtifactsEndpoint } from "#lib/api/v3/artifacts.ts";
import { allArtifacts, type ArtifactListItem } from "#lib/server/artifactsList.ts";
import { codeAgentsAllowedFor, codeAgentsEnabled } from "#lib/server/codeEnabled.ts";
import { collections } from "#lib/server/database.ts";
import type { WithheldByPrivacy } from "#lib/types/Message.ts";
import { listConversationFiles } from "#lib/server/files/conversationFiles.ts";
import { conversationFileId, outputVersionId } from "#lib/server/files/fileIds.ts";
import { ownerCondition } from "#lib/server/identity/ownerCondition.ts";
import { projectAccess, viewerPrincipals } from "#lib/server/projects.ts";
import { agentVersionId, toAgentArtifactDto } from "#lib/server/transfer/agentArtifacts.ts";
import type { RegisteredFile } from "#lib/types/FileRegistry.ts";
import { pageOfArray } from "./arrayPage.ts";
import { ApiProblem } from "./problem.ts";
import { isWebSession } from "./serialize/web.ts";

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

/** The chats of these in which a privacy rule withheld something. */
async function chatsWithWithheld(chats: string[]): Promise<string[]> {
	const ids = chats.map((id) => new ObjectId(id));
	const [attached, produced, kept] = await Promise.all([
		collections.conversations
			.find({ _id: { $in: ids }, "messages.files.withheld": { $exists: true } })
			.project<{ _id: ObjectId }>({ _id: 1 })
			.toArray(),
		collections.codeExecutionOutputs
			.find({ conversationId: { $in: ids }, withheld: { $exists: true } })
			.project<{ conversationId: ObjectId }>({ conversationId: 1 })
			.toArray(),
		collections.blobStore.find("files", {
			"metadata.conversation": { $in: chats },
			"metadata.withheldRule": { $exists: true },
		}),
	]);
	return [
		...attached.map((row) => row._id.toString()),
		...produced.map((row) => row.conversationId.toString()),
		...kept.map((blob) => String(blob.metadata?.conversation)),
	];
}

/**
 * The files-endpoint ids of the produced files on a page, and whether a privacy rule withheld
 * them. The ids follow from the name, except in a chat with pasted texts; that chat, and one
 * with something withheld, has its files read.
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
	const known = new Map<string, { fileId: string; withheld?: WithheldByPrivacy }>();
	const read = new Set([
		...pasted.map((row) => row._id.toString()),
		...(chats.length ? await chatsWithWithheld(chats) : []),
	]);
	for (const id of read) {
		for (const file of await listConversationFiles({ _id: new ObjectId(id) })) {
			for (const version of file.versions) {
				known.set(version.id, { fileId: file.id, withheld: version.withheld });
			}
		}
	}
	return (item: ArtifactListItem) => {
		if (!item.rowId) return {};
		const versionId = outputVersionId(item.rowId);
		return {
			versionId,
			fileId: known.get(versionId)?.fileId ?? conversationFileId(item.conversationId, item.name),
			withheld: known.get(versionId)?.withheld,
		};
	};
}

export async function artifactsPage(
	locals: App.Locals,
	{ projectId: project, q = "", cursor, limit }: z.output<typeof listArtifactsEndpoint.query>
) {
	const inProject = await scopeProject(locals, project);
	const all = await allArtifacts(
		{
			owner: ownerCondition(locals),
			projectId: inProject,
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
	const web = isWebSession(locals);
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
			// The web page downloads a produced file from the chat's output store, by its digest.
			web: web && item.kind === "file" ? { sha256: item.sha256 } : undefined,
			...(item.agent
				? {
						versionId: item.versionId,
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

/** The web page names a version by its file's digest too: its share links are made by it. */
export function agentArtifactOut(file: RegisteredFile, web: boolean) {
	const { id, path, versions } = toAgentArtifactDto(file);
	return {
		id,
		path,
		versions: versions.map(({ sha256, mime, at, files, callIds, ...version }, index) => ({
			...version,
			web: web ? { sha256 } : undefined,
			id: agentVersionId(file.versions[index]),
			type: mime,
			createdAt: at,
			callIds: callIds ?? [],
			files: (files ?? []).map((file) => ({ path: file.relPath, size: file.size })),
		})),
	};
}
