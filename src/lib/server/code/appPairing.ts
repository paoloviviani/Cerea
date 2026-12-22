/**
 * The desktop app's one-time expectation of its own galopin (ADR 0138; desktop-app.md, "Pairing at
 * first sign-in"). It no longer decides anything.
 *
 * A connectors machine (`hello.machine.mode === "connectors"`) now arrives `paired` at its first
 * hello with no Confirm, whoever enrolled it (the CLI or the app): it can only offer local MCP
 * servers, and the server holds it to that (`MachineLink.call`, `deviceMode.ts`). A coding-agent
 * machine still waits for the user's Confirm, because a device-code phish would otherwise hand an
 * attacker's computer to the victim's account with a coding agent on it.
 *
 * What is left here is the record the app's `POST /api/v2/local-connectors/own-machine` mints for
 * (this user, this machine id), valid ten minutes. The first hello of a connectors machine under
 * that user consumes it (`onHello`), so a stale record does not linger; whether it existed changes
 * nothing. The endpoint also still pairs a row that is waiting from before connectors machines
 * paired themselves.
 */
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { writeOwnedRow } from "#lib/server/identity/ownedRow.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";

export const APP_PAIRING_TTL_MS = 10 * 60_000;

export interface CodeAppPairing {
	_id: ObjectId;
	userId: OwnerKey;
	machineId: string;
	createdAt: Date;
	expiresAt: Date;
}

/** galopin's machine ids are UUIDs; anything else is not one the app could have read from its own file. */
export const validMachineId = (v: unknown): v is string =>
	typeof v === "string" && /^[0-9a-zA-Z-]{8,64}$/.test(v);

/** Records that `userId`'s desktop app expects this machine. Asking again renews the same record. */
export async function mintAppPairing(
	userId: ObjectId,
	machineId: string,
	now: Date = new Date()
): Promise<Date> {
	const expiresAt = new Date(now.getTime() + APP_PAIRING_TTL_MS);
	await writeOwnedRow(collections.codeAppPairings, userId, { machineId }, (filter, set) =>
		collections.codeAppPairings.updateOne(
			filter,
			{ $set: { createdAt: now, expiresAt, ...set } },
			{ upsert: true }
		)
	);
	return expiresAt;
}

/** Uses the expectation up: true once for a live record of this user and machine, false otherwise. */
export async function consumeAppPairing(
	userId: ObjectId,
	machineId: string,
	now: Date = new Date()
): Promise<boolean> {
	const taken = await collections.codeAppPairings.findOneAndDelete(
		{ userId: await ownerFilterValue(userId), machineId, expiresAt: { $gt: now } },
		{ includeResultMetadata: false }
	);
	return !!taken;
}
