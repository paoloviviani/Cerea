/**
 * The copies Cerea keeps of files an agent showed (ADR 0150), for the old routes and `/api/v3`.
 * The caller has checked the right to coding agents.
 */
import type { RequestEvent } from "@sveltejs/kit";
import type { ObjectId } from "mongodb";
import { Readable } from "node:stream";
import { CAS_BUCKET } from "#lib/server/blobs/contentAddressed.ts";
import { recordCodeAudit } from "#lib/server/code/audit.ts";
import { MachineLink } from "#lib/server/code/machines.ts";
import { codeFileWriteEnabled, codeFilesEnabled } from "#lib/server/codeEnabled.ts";
import { collections } from "#lib/server/database.ts";
import { attachmentDisposition } from "#lib/server/files/contentDisposition.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { shareStatus } from "#lib/server/sharing/shares.ts";
import {
	copyVerifiedShow,
	saveAgentEdit,
	type SaveEditInput,
	type SaveEditOutcome,
} from "#lib/server/transfer/agentArtifacts.ts";
import { findOwnedBlob } from "#lib/server/transfer/blobRefs.ts";
import { deleteVersions, getFile } from "#lib/server/transfer/fileRegistry.ts";
import type { CodeDevice } from "#lib/types/CodeAgent.ts";
import type { FileVersion, RegisteredFile } from "#lib/types/FileRegistry.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import { fileSaveBlock } from "#lib/utils/codeFiles.ts";
import { refuse } from "./refusal.ts";

/** The owner's copy of this id, when it is an agent's file. */
export async function ownedAgentCopy(userId: OwnerKey, fileId: ObjectId) {
	const file = await getFile(userId, fileId);
	return file?.scope.kind === "agentSession"
		? (file as RegisteredFile & { scope: { kind: "agentSession"; deviceId: string } })
		: null;
}

export interface ShownFile {
	workspaceId: string;
	sessionId: string;
	path: string;
	callId: string;
	sources?: string[];
}

/** Copy a file the computer's own transcript says was shown (never the client's word). */
export async function copyShown(event: RequestEvent, device: CodeDevice, shown: ShownFile) {
	const deviceId = device._id.toHexString();
	if (!codeFilesEnabled()) refuse(404, "not_found", "The file explorer is not turned on here.");
	if (device.policy?.files === "off") return { copied: false, reason: "unavailable" } as const;
	const audit = (action: "files.copy" | "files.copy.refused", more: object) =>
		recordCodeAudit(event, {
			action,
			deviceId,
			workspaceId: shown.workspaceId,
			path: shown.path,
			...more,
		});
	try {
		const outcome = await copyVerifiedShow(new MachineLink(deviceId), {
			userId: device.userId,
			deviceId,
			...shown,
		});
		if (!outcome.copied && outcome.reason === "not_shown") {
			await audit("files.copy.refused", { outcome: "not_shown" });
			refuse(404, "not_found", "The agent did not show that file in this session.");
		}
		if (!outcome.copied) return { copied: false, reason: outcome.reason } as const;
		await audit("files.copy", { bytes: outcome.version.size });
		return { copied: true, file: outcome.file } as const;
	} catch (err) {
		if (err instanceof OpError) {
			await audit("files.copy.refused", { outcome: err.code });
			return { copied: false, reason: "unavailable" } as const;
		}
		throw err;
	}
}

/**
 * One version's bytes (or, with `rel`, a file kept with a page) as a download that is never
 * rendered; a sentence when there is nothing to serve.
 */
export async function openAgentCopy(
	userId: OwnerKey,
	fileId: ObjectId,
	matches: (version: FileVersion) => boolean,
	rel: string | null
): Promise<Response | string> {
	const file = await ownedAgentCopy(userId, fileId);
	const version = file?.versions.find(matches);
	if (!file || !version) return "No such file.";
	let sha256 = version.sha256;
	let name = file.path.split("/").pop() ?? "download";
	if (rel !== null) {
		const entry = version.files?.find((f) => f.relPath === rel);
		if (!entry) return "No such file.";
		sha256 = entry.sha256;
		name = rel.split("/").pop() ?? name;
	}
	// Under whichever key the owner's blob is stored with (ADR 0161).
	const blob = (await findOwnedBlob(userId, sha256))?.blob;
	if (!blob) return "The copy is gone.";
	const stream = await collections.blobStore.open(CAS_BUCKET, blob.id);
	return new Response(blob.length === 0 ? null : (Readable.toWeb(stream) as ReadableStream), {
		headers: {
			"Content-Type": "application/octet-stream",
			"Content-Security-Policy":
				"default-src 'none'; script-src 'none'; style-src 'none'; sandbox;",
			"X-Content-Type-Options": "nosniff",
			"Content-Disposition": attachmentDisposition(name),
			"Content-Length": String(blob.length),
			"Cache-Control": "private, no-store",
			ETag: `"${sha256}"`,
		},
	});
}

/** Why writing is closed before the computer is asked. */
export type WriteGate = "off_here" | "computer_refuses" | "computer_cannot";

export type EditAnswer = SaveEditOutcome | { saved: false; gate: WriteGate };

/** The same three gates as the explorer's editor, then the write guarded by the base's revision. */
export async function writeAgentEdit(
	event: RequestEvent,
	userId: OwnerKey,
	device: CodeDevice,
	file: RegisteredFile,
	edit: Pick<SaveEditInput, "baseSha256" | "baseId" | "content" | "session">
): Promise<EditAnswer> {
	const deviceId = device._id.toHexString();
	const workspaceId = file.provenance.kind === "machine" ? file.provenance.workspaceId : "";
	const gate: WriteGate | null =
		!codeFilesEnabled() || !codeFileWriteEnabled()
			? "off_here"
			: device.policy?.files === "off"
				? "computer_refuses"
				: fileSaveBlock(true, device) === null
					? null
					: device.policy?.fileWrite && device.policy.fileWrite !== "allowed"
						? "computer_refuses"
						: "computer_cannot";
	if (gate) {
		await recordCodeAudit(event, { action: "files.write.refused", deviceId, workspaceId });
		return { saved: false, gate };
	}
	const outcome = await saveAgentEdit(new MachineLink(deviceId), {
		userId,
		fileId: file._id,
		...edit,
	});
	if (outcome.saved || outcome.reason !== "unchanged") {
		await recordCodeAudit(event, {
			action: "files.write",
			deviceId,
			workspaceId,
			path: file.path,
			outcome: outcome.saved ? "ok" : outcome.reason,
			...(outcome.saved ? { bytes: outcome.version.size } : {}),
		});
	}
	return outcome;
}

/**
 * Keep the latest version and delete the rest, except those with an active share link. Null when
 * there is no such copy.
 */
export async function pruneAgentCopy(userId: OwnerKey, id: ObjectId) {
	const file = await ownedAgentCopy(userId, id);
	if (!file) return null;
	const latest = file.versions.at(-1);
	const now = new Date();
	const links = await collections.sharedArtifacts
		.find({
			ownerId: await ownerFilterValue(userId),
			"agent.fileId": id,
			revokedAt: null,
		})
		.toArray();
	const shared = new Set(
		links
			.filter((row) => shareStatus(row, now) === "active" && row.snapshot.kind === "agent")
			.map((row) => (row.snapshot as { sha256: string }).sha256)
	);
	const older = file.versions.filter((v) => v.sha256 !== latest?.sha256);
	const going = older.filter((v) => !shared.has(v.sha256));
	const keptShared = older.length - going.length;
	if (!latest || going.length === 0) return { deleted: 0, keptShared, versions: file.versions };
	await deleteVersions(
		userId,
		id,
		going.map((v) => v.sha256),
		{ keepLatest: true }
	);
	// What was kept, as the server holds it now: the client keeps exactly these.
	const versions = (await getFile(userId, id))?.versions ?? [];
	const stayed = new Set(versions.map((v) => v.sha256));
	return { deleted: going.filter((v) => !stayed.has(v.sha256)).length, keptShared, versions };
}
