/**
 * Copies between an agent machine and Cerea (ADR 0152 step 1, the first user of ADR 0150).
 *
 * Both directions are the same three steps: mint a ticket, hand its secret to the machine with
 * one op over the link (`files.push` / `files.pull`), and check the outcome against what Cerea
 * itself holds. The bytes never ride the link; the digest the machine reports is only compared
 * with the one Cerea computed while it stored them.
 */
import { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { codeFileWriteEnabled } from "#lib/server/codeEnabled.ts";
import { deviceMachineCapabilities } from "#lib/server/code/machines.ts";
import { OpError } from "#lib/types/machineProtocol.ts";
import type { FileEntry } from "#lib/types/machineProtocol.ts";
import type {
	FileAuthor,
	FileManifestEntry,
	FileVersion,
	RegisteredFile,
} from "#lib/types/FileRegistry.ts";
import { mintDownloadTicket, mintUploadTicket, TICKET_MAX_BYTES } from "./tickets";
import { getFile, registerVersion } from "./fileRegistry";
import { deriveMime, MIME_SNIFF_BYTES } from "./mime";
import { CAS_BUCKET } from "#lib/server/blobs/contentAddressed.ts";
import { findOwnedBlob } from "./blobRefs";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

/** What the copies ask of the world; replaced in specs. */
export interface TransferGate {
	fileWriteEnabled(): boolean;
	/** The capabilities the machine's hello reported; null when it is not connected. */
	capabilities(deviceId: string): Record<string, boolean> | null;
}

export const realGate: TransferGate = {
	fileWriteEnabled: codeFileWriteEnabled,
	capabilities: deviceMachineCapabilities,
};

function requireTransfer(gate: TransferGate, deviceId: string): void {
	const caps = gate.capabilities(deviceId);
	if (!caps) {
		throw new OpError("unavailable", "This machine is not connected.", { notConnected: true });
	}
	if (!caps.fileTransfer)
		throw new OpError("unsupported", "This machine cannot copy files yet; update galopin.");
}

/** The two machine ops the transfer needs (`MachineLink` has both). */
export interface TransferLink {
	filesPush(args: {
		workspaceId: string;
		path: string;
		ticket: string;
		maxBytes: number;
		/** A file that goes along with a page, which nobody chose: galopin refuses a secret one. */
		bundled?: boolean;
	}): Promise<{ sha256: string; size: number; revision: string }>;
	filesPull(args: {
		workspaceId: string;
		path: string;
		ticket: string;
		sha256: string;
		size: number;
		ifRevision: string | null;
	}): Promise<{ entry: FileEntry; sha256: string; size: number }>;
}

export interface CopyFromMachineInput {
	userId: OwnerKey;
	deviceId: string;
	sessionId: string;
	workspaceId: string;
	/** Workspace-relative path on the machine. */
	path: string;
	/** At most `TICKET_MAX_BYTES` (50 MiB); the caller's own, smaller cap for the kind of file goes here. */
	maxBytes?: number;
	author?: FileAuthor;
	turn?: string;
	/** The revision the agent showed, to say "changed since shown" later. */
	shownRevision?: string;
	/** The `show_user` call the copy is made for. */
	callId?: string;
	/** A page's files beside the main one, already pushed with `pushFromMachine` (ADR 0150 item 3). */
	files?: FileManifestEntry[];
	/** One version per turn: a copy made in the turn of the latest version replaces it. */
	replaceSameTurn?: boolean;
}

/** What one push left in Cerea: the blob's digest and size (Cerea's own), the revision read, the type. */
export interface PushedFile {
	sha256: string;
	size: number;
	revision: string;
	mime: string;
}

/**
 * Pull one file of an agent session into Cerea's blob store, without registering it: mint a ticket,
 * have the machine upload, then check what Cerea itself stored. A caller that registers a version
 * with a manifest (a page and its files) pushes each file this way and registers once.
 */
export async function pushFromMachine(
	link: Pick<TransferLink, "filesPush">,
	input: Pick<
		CopyFromMachineInput,
		"userId" | "deviceId" | "sessionId" | "workspaceId" | "path"
	> & {
		maxBytes?: number;
		bundled?: boolean;
	},
	gate: TransferGate = realGate
): Promise<PushedFile> {
	requireTransfer(gate, input.deviceId);
	const maxBytes = Math.min(input.maxBytes ?? TICKET_MAX_BYTES, TICKET_MAX_BYTES);
	const ticket = await mintUploadTicket({
		userId: input.userId,
		deviceId: input.deviceId,
		sessionId: input.sessionId,
		maxSize: maxBytes,
	});
	const answer = await link.filesPush({
		workspaceId: input.workspaceId,
		path: input.path,
		ticket: ticket.ticket,
		maxBytes,
		...(input.bundled ? { bundled: true } : {}),
	});
	const row = await collections.transferTickets.findOne({ _id: new ObjectId(ticket.id) });
	const up = row?.upload;
	if (!up || up.status !== "complete" || !up.sha256) {
		throw new OpError("unavailable", "The machine did not finish the upload.");
	}
	// Cerea's digest is the truth; the machine's is a check on the transfer.
	if (answer.sha256.toLowerCase() !== up.sha256 || answer.size !== up.size) {
		throw new OpError("backend", "The copy does not match the file the machine read.");
	}
	// What the file is comes from its path and its bytes, never from the machine or the upload.
	const blob = (await findOwnedBlob(input.userId, up.sha256))?.blob;
	let head = Buffer.alloc(0);
	if (blob && blob.length > 0) {
		const chunks: Buffer[] = [];
		const stream = await collections.blobStore.open(CAS_BUCKET, blob.id, {
			range: { start: 0, end: Math.min(blob.length, MIME_SNIFF_BYTES) - 1 },
		});
		for await (const c of stream) chunks.push(Buffer.from(c));
		head = Buffer.concat(chunks);
	}
	return {
		sha256: up.sha256,
		size: up.size,
		revision: answer.revision,
		mime: deriveMime(input.path, head),
	};
}

/** Copy one file of an agent session into Cerea and register it as a version. */
export async function copyFromMachine(
	link: Pick<TransferLink, "filesPush">,
	input: CopyFromMachineInput,
	gate: TransferGate = realGate
): Promise<{ file: RegisteredFile; version: FileVersion; added: boolean }> {
	const pushed = await pushFromMachine(link, input, gate);
	const version: FileVersion = {
		sha256: pushed.sha256,
		size: pushed.size,
		mime: pushed.mime,
		author: input.author ?? "agent",
		...(input.turn ? { turn: input.turn } : {}),
		at: new Date(),
		revision: pushed.revision,
		...(input.shownRevision ? { shownRevision: input.shownRevision } : {}),
		...(input.callId ? { callId: input.callId } : {}),
		...(input.files?.length ? { files: input.files } : {}),
	};
	const { file, added } = await registerVersion({
		userId: input.userId,
		scope: { kind: "agentSession", deviceId: input.deviceId, sessionId: input.sessionId },
		path: input.path,
		provenance: {
			kind: "machine",
			deviceId: input.deviceId,
			sessionId: input.sessionId,
			workspaceId: input.workspaceId,
			path: input.path,
			...(input.shownRevision ? { shownRevision: input.shownRevision } : {}),
		},
		version,
		...(input.replaceSameTurn ? { replaceSameTurn: true } : {}),
	});
	return { file, version, added };
}

export interface CopyToMachineInput {
	userId: OwnerKey;
	/** The registered file whose version is written. Not needed with `blob`. */
	fileId?: ObjectId;
	/** Which version; the latest when omitted. */
	sha256?: string;
	/**
	 * Bytes the owner's blob store already holds that no version names yet (a user's edit, written
	 * to the machine before it is registered: a write that conflicts leaves no version behind).
	 * Instead of `fileId`; the caller registers the version after the write.
	 */
	blob?: { sha256: string; size: number; mime: string };
	deviceId: string;
	sessionId?: string;
	workspaceId: string;
	path: string;
	/** The revision the file must still be at on the machine; `null`: it must not exist yet. */
	ifRevision: string | null;
}

/** Write a registered version to a path of an agent session, unless the file changed meanwhile (`conflict`). */
export async function copyToMachine(
	link: Pick<TransferLink, "filesPull">,
	input: CopyToMachineInput,
	gate: TransferGate = realGate
): Promise<{ entry: FileEntry; sha256: string; size: number }> {
	// Both gates before anything is minted: writing to a machine is the deployment's file-write
	// switch, and an older galopin has no `files.pull`.
	if (!gate.fileWriteEnabled())
		throw new OpError("forbidden", "Writing files to a machine is switched off.");
	requireTransfer(gate, input.deviceId);
	let version: { sha256: string; size: number; mime: string } | undefined = input.blob;
	if (!version) {
		const file = input.fileId ? await getFile(input.userId, input.fileId) : null;
		version = input.sha256
			? file?.versions.find((v) => v.sha256 === input.sha256)
			: file?.versions.at(-1);
		if (!file || !version) throw new OpError("not_found", "No such file version.");
	}
	const ticket = await mintDownloadTicket({
		userId: input.userId,
		deviceId: input.deviceId,
		sessionId: input.sessionId,
		sha256: version.sha256,
		mime: version.mime,
	});
	if (!ticket) throw new OpError("not_found", "The file's bytes are gone.");
	const answer = await link.filesPull({
		workspaceId: input.workspaceId,
		path: input.path,
		ticket: ticket.ticket,
		sha256: version.sha256,
		size: version.size,
		ifRevision: input.ifRevision,
	});
	if (answer.sha256.toLowerCase() !== version.sha256 || answer.size !== version.size) {
		throw new OpError("backend", "The machine wrote different bytes than it was sent.");
	}
	return answer;
}
