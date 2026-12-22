/**
 * Transfer tickets (ADR 0152): the only credential the transfer endpoint accepts.
 *
 * A ticket is short-lived, single-purpose and single-use. It is bound to a user, to the machine
 * it was minted for (when one is involved), to a direction, to a maximum size and, for a download,
 * to a blob's sha256. The secret travels in the `X-Transfer-Ticket` header, never in a URL, and is
 * never logged; only its hash is stored. An upload ticket's public id (`id`) is also the id of
 * the staged upload, so the ticket can only ever address its own upload.
 *
 * Minting is server-side only in step 1 (no HTTP route): the caller that needs a transfer (the
 * agent-artifact copy) mints a ticket and hands the secret to the machine over the link.
 */
import { createHash, randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { SHA256_HEX } from "#lib/server/blobs/contentAddressed.ts";
import { deviceOwnerKeys, writeOwnerKey } from "#lib/server/identity/personKey.ts";
import { findOwnedBlob } from "./blobRefs";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import type { TransferDirection, TransferTicket } from "#lib/types/FileRegistry.ts";
import { UPLOAD_MAX_FILE_BYTES } from "#lib/constants/transfer.ts";

export const TICKET_HEADER = "x-transfer-ticket";
export const MACHINE_HEADER = "x-transfer-machine";
export const TICKET_PREFIX = "ctk_";
export const TICKET_DEFAULT_TTL_MS = 15 * 60 * 1000;
export const TICKET_MAX_TTL_MS = 60 * 60 * 1000;
/** A machine pull is capped at 50 MiB (ADR 0152): above `files.write`'s 1 MiB, below a browser upload. */
export const TICKET_MAX_BYTES = 50 * 1024 * 1024;

export class TransferError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message);
		this.name = "TransferError";
	}
}

export function hashSecret(secret: string): string {
	return createHash("sha256").update(secret).digest("hex");
}

export interface MintedTicket {
	/** The secret, shown once. */
	ticket: string;
	/** The ticket's public id; for an upload, the staged upload's id too. */
	id: string;
	expiresAt: Date;
}

interface MintBase {
	userId: OwnerKey;
	deviceId?: string;
	sessionId?: string;
	ttlMs?: number;
	now?: Date;
}

function clampTtl(ttlMs: number | undefined): number {
	return Math.min(Math.max(ttlMs ?? TICKET_DEFAULT_TTL_MS, 1000), TICKET_MAX_TTL_MS);
}

async function insert(
	row: Omit<TransferTicket, "tokenHash">,
	secret: string
): Promise<MintedTicket> {
	await collections.transferTickets.insertOne({ ...row, tokenHash: hashSecret(secret) });
	return { ticket: secret, id: row._id.toHexString(), expiresAt: row.expiresAt };
}

function newSecret(): string {
	return TICKET_PREFIX + randomBytes(32).toString("base64url");
}

/** An upload ticket: one resumable upload of at most `maxSize` bytes. */
export async function mintUploadTicket(
	args: MintBase & { maxSize: number }
): Promise<MintedTicket> {
	const now = args.now ?? new Date();
	const maxSize = Math.min(Math.floor(args.maxSize), UPLOAD_MAX_FILE_BYTES);
	if (!(maxSize > 0)) throw new RangeError("maxSize must be positive");
	return insert(
		{
			_id: new ObjectId(),
			// What the upload stores is stored under this key: the person key once there is one.
			userId: await writeOwnerKey(args.userId),
			direction: "upload",
			...(args.deviceId ? { deviceId: args.deviceId } : {}),
			...(args.sessionId ? { sessionId: args.sessionId } : {}),
			maxSize,
			createdAt: now,
			expiresAt: new Date(now.getTime() + clampTtl(args.ttlMs)),
		},
		newSecret()
	);
}

/** A download ticket for one of the owner's blobs, bound to its digest. Null when they hold no such blob. */
export async function mintDownloadTicket(
	args: MintBase & { sha256: string; mime?: string }
): Promise<(MintedTicket & { size: number }) | null> {
	if (!SHA256_HEX.test(args.sha256)) return null;
	// The blob, under whichever of the owner's keys it is stored; the ticket names that key, so
	// the download finds it by the ticket alone.
	const found = await findOwnedBlob(args.userId, args.sha256);
	if (!found) return null;
	const { blob, key } = found;
	const now = args.now ?? new Date();
	const minted = await insert(
		{
			_id: new ObjectId(),
			userId: key,
			direction: "download",
			...(args.deviceId ? { deviceId: args.deviceId } : {}),
			...(args.sessionId ? { sessionId: args.sessionId } : {}),
			maxSize: blob.length,
			sha256: args.sha256,
			size: blob.length,
			...(args.mime ? { mime: args.mime } : {}),
			createdAt: now,
			expiresAt: new Date(now.getTime() + clampTtl(args.ttlMs)),
		},
		newSecret()
	);
	return { ...minted, size: blob.length };
}

/**
 * Whether `machineId` (the id galopin sends, from its `machine-id` file) is that of the machine the
 * ticket names. `ticket.deviceId` is the pairing row's `_id`, never the machine's own id, so the row
 * is read, among the ticket owner's machines only. No such row, or a revoked one: false.
 */
async function isTicketMachine(ticket: TransferTicket, machineId: string | null): Promise<boolean> {
	if (!machineId || !ticket.deviceId || !ObjectId.isValid(ticket.deviceId)) return false;
	const device = await collections.codeDevices.findOne(
		{
			_id: new ObjectId(ticket.deviceId),
			// `codeDevices` rows stay keyed by `users._id` while the ticket may hold the person key.
			userId: { $in: await deviceOwnerKeys(ticket.userId) } as never,
			// Not "paired": a connectors machine that gains agents goes back to "pending".
			status: { $ne: "revoked" },
		},
		{ projection: { machineId: 1 } }
	);
	return device?.machineId === machineId;
}

/**
 * The ticket a request presents, checked: it exists, has the direction, has not expired, has not
 * been used up and (when it names a machine) is presented by that machine. `allowConsumed` is for
 * the two requests that must work after the last byte moved (a resumed Range of a download whose
 * last chunk was lost, the HEAD of a finished upload); binding and expiry are checked all the same. A failure is a
 * `TransferError` whose message never says which check failed beyond 401/403/410.
 */
export async function authenticateTicket(
	headers: Headers,
	direction: TransferDirection,
	now: Date = new Date(),
	options: { allowConsumed?: boolean } = {}
): Promise<TransferTicket> {
	const secret = headers.get(TICKET_HEADER);
	if (!secret || !secret.startsWith(TICKET_PREFIX) || secret.length > 128) {
		throw new TransferError(401, "A transfer ticket is required");
	}
	const ticket = await collections.transferTickets.findOne({ tokenHash: hashSecret(secret) });
	if (!ticket || ticket.direction !== direction) throw new TransferError(401, "Invalid ticket");
	if (ticket.expiresAt.getTime() <= now.getTime())
		throw new TransferError(410, "The ticket expired");
	if (ticket.consumedAt && !options.allowConsumed)
		throw new TransferError(410, "The ticket was already used");
	if (ticket.deviceId && !(await isTicketMachine(ticket, headers.get(MACHINE_HEADER)))) {
		throw new TransferError(403, "The ticket belongs to another machine");
	}
	return ticket;
}

export async function consumeTicket(id: ObjectId, now = new Date()): Promise<void> {
	await collections.transferTickets.updateOne(
		{ _id: id, consumedAt: { $exists: false } },
		{ $set: { consumedAt: now } }
	);
}

/**
 * A machine was unpaired or removed: its tickets stop working now, not when they expire, and the
 * bytes staged under its uploads go with them.
 */
export async function revokeDeviceTickets(deviceId: string): Promise<number> {
	const rows = await collections.transferTickets
		.find({ deviceId })
		.project<{ _id: ObjectId }>({ _id: 1 })
		.toArray();
	if (rows.length === 0) return 0;
	await collections.transferChunks.deleteMany({ uploadId: { $in: rows.map((r) => r._id) } });
	return (await collections.transferTickets.deleteMany({ deviceId })).deletedCount;
}
