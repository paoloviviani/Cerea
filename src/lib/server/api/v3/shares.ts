/** The public links of `/api/v3/shares`: the wire's shape and the refusals' codes. */
import type { ObjectId } from "mongodb";
import type { PublicLinkItem } from "#lib/api/v3/account.ts";
import { collections } from "#lib/server/database.ts";
import { ownerFilterValue } from "#lib/server/identity/personKey.ts";
import { ShareError, type ShareListing } from "#lib/server/sharing/shares.ts";
import { ApiProblem } from "./problem.ts";

export function linkItem(link: ShareListing): PublicLinkItem {
	// The owner is the caller: the response schema drops the two fields that say so.
	const { expiresAt, ...rest } = link;
	return { ...rest, ...(expiresAt ? { expiresAt } : {}) };
}

export async function isAgentFileLink(userId: ObjectId, id: ObjectId): Promise<boolean> {
	const found = await collections.sharedArtifacts.countDocuments(
		{ _id: id, ownerId: await ownerFilterValue(userId), agent: { $exists: true } },
		{ limit: 1 }
	);
	return found > 0;
}

const CODES = {
	400: "invalid_request",
	403: "forbidden",
	404: "not_found",
	409: "conflict",
	413: "file_too_large",
} as const;

export async function sharing<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (err) {
		if (!(err instanceof ShareError)) throw err;
		throw new ApiProblem(err.reason === "limit" ? "limit_reached" : CODES[err.status], err.message);
	}
}
