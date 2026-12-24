/**
 * The web addresses `web_fetch` may read again in a conversation without asking (ADR 0075): what its
 * searches returned and the pages it was allowed to read. Kept on the conversation, so the list holds
 * in later messages and goes when the conversation goes. Written by the search and fetch tools from
 * their own results, never read back out of a message, whose words a page or the model can choose.
 */
import type { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";

/** The most addresses kept per conversation; the oldest go first. */
export const MAX_READABLE_ADDRESSES = 500;
export const MAX_ADDRESS_CHARS = 2_048;

/** Adds canonical addresses. A failure costs a question later, never the call that found them. */
export async function rememberReadableAddresses(
	conversationId: ObjectId,
	addresses: string[]
): Promise<void> {
	const added = [...new Set(addresses)]
		.filter((address) => address.length <= MAX_ADDRESS_CHARS)
		.slice(-MAX_READABLE_ADDRESSES);
	if (added.length === 0) return;
	try {
		// One atomic update: parallel calls and helpers add to the same list.
		await collections.conversations.updateOne({ _id: conversationId }, [
			{
				$set: {
					readableAddresses: {
						$slice: [
							{
								$concatArrays: [
									{
										$filter: {
											input: { $ifNull: ["$readableAddresses", []] },
											cond: { $not: { $in: ["$$this", { $literal: added }] } },
										},
									},
									{ $literal: added },
								],
							},
							-MAX_READABLE_ADDRESSES,
						],
					},
				},
			},
		]);
	} catch (err) {
		logger.warn({ err: String(err) }, "readable_addresses_write_failed");
	}
}

/** Read afresh: the turn's own copy of the conversation can be older than an approval just given. */
export async function readableAddressesOf(conversationId: ObjectId): Promise<string[]> {
	try {
		const row = await collections.conversations.findOne(
			{ _id: conversationId },
			{ projection: { _id: 0, readableAddresses: 1 } }
		);
		return row?.readableAddresses ?? [];
	} catch (err) {
		logger.warn({ err: String(err) }, "readable_addresses_read_failed");
		return [];
	}
}
