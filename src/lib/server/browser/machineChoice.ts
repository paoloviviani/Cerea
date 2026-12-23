/**
 * The computers "Open browser" chooses between (ADR 0116 C109, ADR 0144): the conversation's own
 * (the last one its Open browser used) and the user's default (Connectors, "Use for browsing by
 * default"), which the composer's list shows first. The user picks; nothing here chooses for them.
 * A device that is revoked, not paired or not the caller's is never remembered.
 */

import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ringComputers } from "#lib/server/bus/channels.ts";

export interface ChoiceStore {
	/** The computer this conversation already uses: its `browserDeviceId`. */
	conversationDevice(userId: ObjectId, conversationId: string): Promise<string | undefined>;
	/** The user's default computer. */
	defaultDevice(userId: ObjectId): Promise<string | undefined>;
	/** A paired computer of the user's by id: its name, or undefined (gone, revoked, pending, not theirs). */
	nameOf(userId: ObjectId, deviceId: string): Promise<string | undefined>;
}

export const mongoChoiceStore: ChoiceStore = {
	async conversationDevice(userId, conversationId) {
		const { ObjectId } = await import("mongodb");
		if (!ObjectId.isValid(conversationId)) return undefined;
		const conversation = await collections.conversations.findOne(
			{ _id: new ObjectId(conversationId), userId: await ownerFilterValue(userId) },
			{ projection: { browserDeviceId: 1 } }
		);
		return conversation?.browserDeviceId;
	},
	async defaultDevice(userId) {
		// Several can exist only after a race: the one set last wins.
		const device = await collections.codeDevices.findOne(
			{ userId: await ownerFilterValue(userId), status: "paired", browserDefault: true },
			{ projection: { _id: 1 }, sort: { browserDefaultAt: -1 } }
		);
		return device?._id.toString();
	},
	async nameOf(userId, deviceId) {
		const { ObjectId } = await import("mongodb");
		if (!ObjectId.isValid(deviceId)) return undefined;
		const device = await collections.codeDevices.findOne(
			{ _id: new ObjectId(deviceId), userId: await ownerFilterValue(userId), status: "paired" },
			{ projection: { name: 1 } }
		);
		return device?.name;
	},
};

/** Remembers the computer a conversation used (a targeted write; a conversation that is not the user's is left alone). */
export async function rememberConversationDevice(
	userId: ObjectId,
	conversationId: string,
	deviceId: string
): Promise<void> {
	const { ObjectId } = await import("mongodb");
	if (!ObjectId.isValid(conversationId)) return;
	await collections.conversations.updateOne(
		{ _id: new ObjectId(conversationId), userId: await ownerFilterValue(userId) },
		{ $set: { browserDeviceId: deviceId } }
	);
}

/** Makes one computer the user's default for browsing, or clears it with `null`. One per user. */
export async function setDefaultDevice(
	userId: ObjectId,
	deviceId: string | null
): Promise<boolean> {
	const { ObjectId } = await import("mongodb");
	if (deviceId === null) {
		await collections.codeDevices.updateMany(
			{ userId: await ownerFilterValue(userId), browserDefault: true },
			{ $unset: { browserDefault: "", browserDefaultAt: "" } }
		);
		ringComputers(userId);
		return true;
	}
	if (!ObjectId.isValid(deviceId)) return false;
	const _id = new ObjectId(deviceId);
	const device = await collections.codeDevices.findOne(
		{ _id, userId: await ownerFilterValue(userId), status: "paired" },
		{ projection: { _id: 1 } }
	);
	if (!device) return false;
	// The new one first, then the others: no moment without a default, and if two requests race the
	// one with the later `browserDefaultAt` is the default (see `defaultDevice`).
	await collections.codeDevices.updateOne(
		{ _id, userId: await ownerFilterValue(userId) },
		{ $set: { browserDefault: true, browserDefaultAt: new Date() } }
	);
	await collections.codeDevices.updateMany(
		{ userId: await ownerFilterValue(userId), browserDefault: true, _id: { $ne: _id } },
		{ $unset: { browserDefault: "", browserDefaultAt: "" } }
	);
	ringComputers(userId);
	return true;
}

/** An in-memory store, for tests. */
