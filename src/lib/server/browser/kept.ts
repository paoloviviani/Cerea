/**
 * "Allow on this site for this chat" (ADR 0116 §4, ADR 0131), per conversation and machine: kept on
 * the machine's own row (a field per conversation) so it holds across processes, lapses when idle
 * and has a total cap. The Playwright gate (`playwrightGate.ts`) reads and writes it.
 */

import type { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";

export interface KeptStore {
	/**
	 * "Allow on this site for this chat" (ADR 0116 §4): whether this conversation was allowed
	 * `key` (an origin and an action kind). It lapses after `LENT_IDLE_MS` without use and
	 * `SCOPE_MAX_MS` from the first allowance. Using it renews it.
	 */
	scopeHas(
		deviceId: string,
		userId: ObjectId,
		conversationId: string,
		key: string
	): Promise<boolean>;
	scopeAdd(deviceId: string, userId: ObjectId, conversationId: string, key: string): Promise<void>;
}

/** The longest a site allowance lasts from when it was first given (a lent tab's own cap). */
export const SCOPE_MAX_MS = 8 * 60 * 60_000;

/** Whether an allowance record is still within its idle and total lifetimes. */
function scopeAlive(entry: { since: Date; at: Date } | undefined, now: number): boolean {
	return (
		!!entry &&
		now - entry.at.getTime() <= LENT_IDLE_MS &&
		now - entry.since.getTime() <= SCOPE_MAX_MS
	);
}

/** An allowance lapses after this long without use. */
export const LENT_IDLE_MS = 60 * 60_000;

export const mongoKeptStore: KeptStore = {
	async scopeHas(deviceId, userId, conversationId, key) {
		const { ObjectId } = await import("mongodb");
		const _id = new ObjectId(deviceId);
		const device = await collections.codeDevices.findOne(
			{ _id, userId: await ownerFilterValue(userId) },
			{ projection: { browserScopes: 1 } }
		);
		const entry = device?.browserScopes?.[conversationId];
		if (!entry || !scopeAlive(entry, Date.now()) || !entry.keys.includes(key)) return false;
		await collections.codeDevices.updateOne(
			{ _id, userId: await ownerFilterValue(userId) },
			{ $set: { [`browserScopes.${conversationId}.at`]: new Date() } }
		);
		return true;
	},
	async scopeAdd(deviceId, userId, conversationId, key) {
		const { ObjectId } = await import("mongodb");
		const _id = new ObjectId(deviceId);
		const device = await collections.codeDevices.findOne(
			{ _id, userId: await ownerFilterValue(userId) },
			{ projection: { browserScopes: 1 } }
		);
		const now = new Date();
		const entry = device?.browserScopes?.[conversationId];
		const next =
			entry && scopeAlive(entry, now.getTime())
				? { since: entry.since, at: now, keys: [...new Set([...entry.keys, key])].slice(-50) }
				: { since: now, at: now, keys: [key] };
		// Allowances of other conversations that have run out are dropped as this one is written.
		const expired = Object.entries(device?.browserScopes ?? {})
			.filter(([id, e]) => id !== conversationId && !scopeAlive(e, now.getTime()))
			.map(([id]) => id);
		await collections.codeDevices.updateOne(
			{ _id, userId: await ownerFilterValue(userId) },
			{
				$set: { [`browserScopes.${conversationId}`]: next },
				...(expired.length > 0
					? { $unset: Object.fromEntries(expired.map((id) => [`browserScopes.${id}`, ""])) }
					: {}),
			}
		);
	},
};

/** A deleted conversation's allowances go with it, on every machine. */
export async function deleteConversationBrowserScopes(
	conversationId: ObjectId | ObjectId[]
): Promise<void> {
	const ids = (Array.isArray(conversationId) ? conversationId : [conversationId]).map((id) =>
		id.toString()
	);
	if (ids.length === 0) return;
	const unset: Record<string, ""> = Object.fromEntries(
		ids.map((id) => [`browserScopes.${id}`, ""])
	);
	await collections.codeDevices.updateMany(
		{ $or: ids.map((id) => ({ [`browserScopes.${id}`]: { $exists: true } })) },
		{ $unset: unset }
	);
}

/** In memory, for tests. */
export function memoryKeptStore(now: () => number = Date.now): KeptStore {
	const scopes = new Map<string, { since: number; at: number; keys: Set<string> }>();
	return {
		async scopeHas(deviceId, _userId, conversationId, key) {
			const entry = scopes.get(`${deviceId}:${conversationId}`);
			if (!entry || now() - entry.at > LENT_IDLE_MS || now() - entry.since > SCOPE_MAX_MS)
				return false;
			if (!entry.keys.has(key)) return false;
			entry.at = now();
			return true;
		},
		async scopeAdd(deviceId, _userId, conversationId, key) {
			const k = `${deviceId}:${conversationId}`;
			const entry = scopes.get(k);
			if (entry && now() - entry.at <= LENT_IDLE_MS && now() - entry.since <= SCOPE_MAX_MS) {
				entry.keys.add(key);
				entry.at = now();
			} else scopes.set(k, { since: now(), at: now(), keys: new Set([key]) });
		},
	};
}
