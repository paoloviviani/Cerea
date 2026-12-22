/**
 * The pure part of the person key (ADR 0161), with no runtime import, so that a script that talks to
 * a database itself (`scripts/docs-screenshots`) can use it. The application imports it through
 * `personKey.ts`.
 */
import type { ObjectId } from "mongodb";

import type { PersonId } from "../../types/OwnerKey";
import type { User } from "../../types/User";

type KeyedUser = Pick<User, "_id" | "gatewayUserId" | "personKeyFormer">;

/** The key this user's rows are stored under once re-keyed. */
export function personKeyOf(user: KeyedUser): PersonId {
	return user.gatewayUserId ?? user._id.toHexString();
}

/**
 * Every key this user's rows may carry right now, the person key first.
 *
 * `windowOpen` is true while the re-key is running (`personKeyWindowOpen`). A user flagged
 * `personKeyPending` still has rows under the old key: the `ObjectId` (and, on an install that ran
 * without a gateway, possibly its hex), and any gateway id in `personKeyFormer`. They may already
 * have a gateway id, which new rows take (`windowWriteKeyForUserId`), so it is matched too.
 */
export function ownerKeys(
	user: KeyedUser & Pick<User, "personKeyPending">,
	windowOpen: boolean
): (string | ObjectId)[] {
	const former = user.personKeyFormer ?? [];
	if (!user.gatewayUserId) return [user._id, user._id.toHexString(), ...former];
	if (user.personKeyPending) {
		return [user.gatewayUserId, user._id, user._id.toHexString(), ...former];
	}
	return windowOpen ? [user.gatewayUserId, user._id, ...former] : [user.gatewayUserId, ...former];
}
