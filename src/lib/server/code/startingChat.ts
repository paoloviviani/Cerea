/** Which chat started a coding-agent session, from what the server itself stored (ADR 0106). */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { CREATED_MARKER } from "#lib/server/code/messageOrigins.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

/**
 * When Cerea created the session now under this id, where it has the record.
 *
 * goose gives a deleted session's id out again. So from that time on only audit rows count, and
 * stored cards, which carry no time of their own, do not.
 */
export async function createdAt(
	owner: Awaited<ReturnType<typeof ownerFilterValue>>,
	deviceId: string,
	sessionId: string
): Promise<Date | undefined> {
	const created = await collections.codeMessageOrigins.findOne(
		{ userId: owner, deviceId, sessionId, clientMessageId: CREATED_MARKER },
		{ sort: { at: -1 }, projection: { at: 1 } }
	);
	return created?.at;
}

/**
 * The owner's conversation that started the session: that of the newest `agent.start` audit row,
 * else (audit rows expire) one that keeps a "started" card for it. Null when no chat started it, or
 * it is not known.
 *
 * No index covers the cards: `cardsOf` looks only in that conversation, for a caller that answers a
 * user. Without it all of the owner's are read (the migration).
 */
export async function startingChat(
	userId: OwnerKey,
	deviceId: string,
	sessionId: string,
	cardsOf?: ObjectId
): Promise<ObjectId | null> {
	if (!ObjectId.isValid(deviceId)) return null;
	const owner = await ownerFilterValue(userId);
	const since = await createdAt(owner, deviceId, sessionId);
	const audited = await collections.codeAudit.findOne(
		{
			userId: owner,
			deviceId: new ObjectId(deviceId),
			sessionId,
			action: "agent.start",
			conversationId: { $exists: true },
			...(since ? { at: { $gte: since } } : {}),
		},
		{ sort: { at: -1 }, projection: { conversationId: 1 } }
	);
	const id = audited?.conversationId;
	if (id) return ObjectId.isValid(id) ? new ObjectId(id) : null;
	if (since) return null;
	const carded = await collections.conversations.findOne(
		{
			...(cardsOf ? { _id: cardsOf } : {}),
			userId: owner,
			messages: {
				$elemMatch: {
					updates: {
						$elemMatch: {
							type: MessageUpdateType.AgentSession,
							action: "started",
							deviceId,
							sessionId,
						},
					},
				},
			},
		},
		{ projection: { _id: 1 } }
	);
	return carded?._id ?? null;
}
