/**
 * The person key (ADR 0161): what a per-user row's owner field holds once the re-key has run.
 *
 * - On a gateway preset (`isGatewayPreset()`) it is the Pystino user id, a string.
 * - Without a gateway there is no person id, so it is Cerea's own `users._id`. Nothing is re-keyed
 *   there: the migration records "done" and stops (see `rekeyPersonKey.ts`).
 *
 * The key is read from the user record (`gatewayUserId` if set, else the hex `_id`), not from the
 * current mode. Switching an install from generic to gateway is not yet handled: rows already
 * keyed on the hex `_id` are not re-keyed when the gateway id arrives (ADR 0161 follow-up).
 *
 * **The window.** From the first boot that carries the re-key until its progress record says
 * "done", rows of one person may sit under either key, and a user the migration could not map yet
 * (`personKeyPending`) keeps its old key until its next gateway login. During that time a read
 * matches either key (`ownerKeys`), and a write matches either key and sets the new one
 * (`windowedFilter`, `windowedSet`), so a write re-keys the row it touches rather than creating a
 * second one beside it.
 *
 * **`PERSON_KEY_MIGRATION_ENABLED` is false in this change.** The migration rewrites what is
 * stored, and the application is only partly retyped (ADR 0161 step 1; `docs/dev/person-key.md`
 * lists what is left): running it before every read and write path has moved to the person key
 * would orphan the rows of the collections not done yet. Nothing below runs against a live
 * database while the constant is false: the runner entry is not registered (no `migrationResults`
 * row is written), the window never opens, and `ownerKeysFor` answers the owner as given. The
 * change that finishes the retype flips it.
 */
import { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { PERSON_KEY_MIGRATION_ID } from "#lib/types/PersonKeyMigration.ts";
import type { OwnerKey, PersonId } from "#lib/types/OwnerKey.ts";
import type { User } from "#lib/types/User.ts";

export type { OwnerKey, PersonId };

export const PERSON_KEY_MIGRATION_ENABLED = false;

let enabledOverride: boolean | undefined;

/** For specs only: switch the re-key on or off without editing the constant. `undefined` restores it. */
export function setPersonKeyMigrationEnabledForTests(value: boolean | undefined): void {
	enabledOverride = value;
}

export function personKeyMigrationEnabled(): boolean {
	return enabledOverride ?? PERSON_KEY_MIGRATION_ENABLED;
}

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

/** Whether the re-key's progress record says it is not finished. False when it is not enabled, and without a gateway. */
export async function personKeyWindowOpen(): Promise<boolean> {
	if (!personKeyMigrationEnabled()) return false;
	// Loaded when used: `gatewayLogin.ts` imports this module (to pause its merges), and a static
	// import back would make the two a cycle.
	const { isGatewayPreset } = await import("./gatewayLogin");
	if (!isGatewayPreset()) return false;
	const record = await collections.personKeyMigration.findOne(
		{ _id: PERSON_KEY_MIGRATION_ID },
		{ projection: { state: 1 } }
	);
	return record?.state !== "done";
}

/**
 * The keys to read a user's rows by, from their `ObjectId`. Only the `ObjectId` while the re-key is
 * not enabled, so a caller that adopts this today behaves exactly as before.
 */
export async function ownerKeysForUserId(userId: ObjectId): Promise<(string | ObjectId)[]> {
	if (!personKeyMigrationEnabled()) return [userId];
	const user = await collections.users.findOne(
		{ _id: userId },
		{ projection: { gatewayUserId: 1, personKeyPending: 1, personKeyFormer: 1 } }
	);
	if (!user) return [userId];
	return ownerKeys(user as User, await personKeyWindowOpen());
}

/**
 * A write's filter during the window: the rest of the row's key, plus the owner in any of its keys.
 * `{ userId: { $in: [...] } }` matches an `ObjectId` and a string in one clause.
 */
export function windowedFilter(
	field: string,
	keys: readonly (string | ObjectId)[],
	rest: Record<string, unknown> = {}
): Record<string, unknown> {
	return { ...rest, [field]: { $in: [...keys] } };
}

/** The `$set` that goes with `windowedFilter`: the owner field takes the new key, so the row is re-keyed by being written. */
export function windowedSet(
	field: string,
	newKey: PersonId,
	set: Record<string, unknown> = {}
): Record<string, unknown> {
	return { ...set, [field]: newKey };
}

/**
 * The key a window-time write sets on a user's row, or `undefined` while the re-key is not enabled
 * (the caller then keeps writing what it always wrote) and for a user with no gateway id yet.
 */
export async function windowWriteKeyForUserId(userId: ObjectId): Promise<PersonId | undefined> {
	if (!personKeyMigrationEnabled()) return undefined;
	const user = await collections.users.findOne(
		{ _id: userId },
		{ projection: { gatewayUserId: 1 } }
	);
	return user?.gatewayUserId || undefined;
}

/**
 * The keys to read an owner's rows by, whichever form the caller holds: the `ObjectId` of a user,
 * or a person key (a string). While the re-key is not enabled: `[owner]` for an `ObjectId`, without
 * a database read, so a caller that adopts this behaves as before. Otherwise every key the person's
 * rows may carry now (`ownerKeys`), the owner given first, or `[owner]` when no user matches.
 */
export async function ownerKeysFor(owner: OwnerKey): Promise<OwnerKey[]> {
	// A person key that is the hex of a Cerea user id (the blobs' `cas.owner`, a no-gateway install's
	// key) also names the rows still keyed by that `ObjectId`: BSON does not match one for the other.
	const hexAlias: OwnerKey[] =
		typeof owner === "string" && /^[0-9a-f]{24}$/.test(owner) ? [new ObjectId(owner)] : [];
	if (!personKeyMigrationEnabled()) return [owner, ...hexAlias];
	const user =
		typeof owner === "string"
			? await userOfPersonKey(owner)
			: await collections.users.findOne(
					{ _id: owner },
					{ projection: { gatewayUserId: 1, personKeyPending: 1, personKeyFormer: 1 } }
				);
	if (!user) return [owner, ...hexAlias];
	const keys: OwnerKey[] = [owner];
	for (const k of [...hexAlias, ...ownerKeys(user as User, await personKeyWindowOpen())]) {
		if (!keys.some((have) => sameKey(have, k))) keys.push(k);
	}
	return keys;
}

/**
 * `ownerKeysFor` for a user record already in hand (a request's `locals.user`), without a database
 * read: only the `ObjectId` while the re-key is not enabled. Enabled, the `ObjectId` stays in the
 * list after the window closes too (nothing but this user's own rows can carry it).
 */
export function keysOfUser(user: KeyedUser & Pick<User, "personKeyPending">): OwnerKey[] {
	if (!personKeyMigrationEnabled()) return [user._id];
	const keys: OwnerKey[] = [user._id];
	// `windowOpen` is always true: telling needs a database read, and a key too many only matches this user's own rows.
	for (const k of ownerKeys(user, true)) {
		if (!keys.some((have) => sameKey(have, k))) keys.push(k);
	}
	return keys;
}

/** Whether `owner` is one of `keys` (type included). */
export function hasOwnerKey(
	keys: readonly OwnerKey[],
	owner: OwnerKey | undefined | null
): boolean {
	return owner !== undefined && owner !== null && keys.some((k) => sameKey(k, owner));
}

/** Whether a row's owner field names this user, under any of their keys. */
export function isKeyOfUser(
	owner: OwnerKey | undefined | null,
	user: KeyedUser & Pick<User, "personKeyPending">
): boolean {
	return hasOwnerKey(keysOfUser(user), owner);
}

/** The same key, type included: an `ObjectId` and its hex string are two keys. */
function sameKey(a: OwnerKey, b: OwnerKey): boolean {
	return typeof a === typeof b && ownerKeyOf(a) === ownerKeyOf(b);
}

function ownerKeyOf(key: OwnerKey): string {
	return typeof key === "string" ? key : key.toHexString();
}

/**
 * The value of an owner field in a read filter: the key itself when there is one (the query is
 * then the one it always was), `{ $in: keys }` when the person's rows may sit under several.
 */
export function ownerMatch(keys: readonly OwnerKey[]): OwnerKey | { $in: OwnerKey[] } {
	return keys.length === 1 ? keys[0] : { $in: [...keys] };
}

/** `ownerMatch(await ownerKeysFor(owner))`: the owner field of a read filter. */
export async function ownerFilterValue(owner: OwnerKey): Promise<OwnerKey | { $in: OwnerKey[] }> {
	return ownerMatch(await ownerKeysFor(owner));
}

/**
 * The key a write sets on a new or touched row of this owner: the person key once the re-key is
 * enabled and the user has one (a touched row is re-keyed by being written), else the owner as
 * given. A string owner is already a person key.
 */
export async function writeOwnerKey(owner: OwnerKey): Promise<OwnerKey> {
	if (typeof owner === "string") return owner;
	return (await windowWriteKeyForUserId(owner)) ?? owner;
}

/**
 * What an upsert stores as the owner of a row it creates. Re-key enabled: `writeOwnerKey`. Not
 * enabled: the owner as given, except that the hex of a Cerea user id becomes its `ObjectId`, so an
 * install that has not re-keyed never stores a hex string beside the `ObjectId` rows.
 */
export async function ownerToStore(owner: OwnerKey): Promise<OwnerKey> {
	if (personKeyMigrationEnabled()) return writeOwnerKey(owner);
	return typeof owner === "string" && /^[0-9a-f]{24}$/.test(owner) ? new ObjectId(owner) : owner;
}

/**
 * The user a person key (a string) names: by gateway id or hex `_id`, else, with the re-key on, by
 * an id they carried before (`personKeyFormer`). Two accounts can share a gateway id mid-merge: the
 * surviving one (no `mergedInto`) answers.
 */
async function userOfPersonKey(owner: string) {
	const options = {
		projection: { gatewayUserId: 1, personKeyPending: 1, personKeyFormer: 1 },
		sort: { mergedInto: 1 },
	} as const;
	const user = await collections.users.findOne(
		{
			$or: [
				{ gatewayUserId: owner },
				...(/^[0-9a-f]{24}$/.test(owner) ? [{ _id: new ObjectId(owner) }] : []),
			],
		},
		options
	);
	if (user || !personKeyMigrationEnabled()) return user;
	return collections.users.findOne({ personKeyFormer: owner }, options);
}

/**
 * The Cerea user id behind an owner key: the `ObjectId` itself, or the user the person key names.
 * Null when no user has it. For the callers that still hold per-user state keyed by `users._id`
 * (the gateway outcome caches).
 */
export async function userIdOfOwner(owner: OwnerKey): Promise<ObjectId | null> {
	if (typeof owner !== "string") return owner;
	return (await userOfPersonKey(owner))?._id ?? null;
}

/**
 * The keys a `codeDevices` row of this owner may carry: every key of the owner's rows (`ownerKeysFor`)
 * and the Cerea user id behind it. `codeDevices` writes are not retyped (a machine's row stays keyed
 * by `users._id`), so a device is found by the `ObjectId` even when the owner is a person key.
 */
export async function deviceOwnerKeys(owner: OwnerKey): Promise<OwnerKey[]> {
	const keys = await ownerKeysFor(owner);
	const userId = await userIdOfOwner(owner);
	if (userId && !keys.some((k) => sameKey(k, userId))) keys.push(userId);
	return keys;
}

/** A key as a map key: type included, so an `ObjectId` and its hex string stay two. */
export function ownerIdentity(key: OwnerKey): string {
	return `${typeof key === "string" ? "s" : "o"}:${ownerKeyOf(key)}`;
}

/**
 * Which of these owner keys belong to a user that still exists, as `ownerIdentity` strings, for the
 * orphan sweeps that delete the rows of a user who is gone: they must not take a person key for an
 * unknown owner. An `ObjectId` is checked against `users._id` alone (what they always did); a
 * string against `gatewayUserId` and the hex of `_id`.
 */
export async function existingOwnerKeys(owners: readonly OwnerKey[]): Promise<Set<string>> {
	const objectIds = owners.filter((k): k is ObjectId => typeof k !== "string");
	const strings = owners.filter((k): k is string => typeof k === "string");
	const live = new Set<string>();
	const hexIds = strings.filter((s) => /^[0-9a-f]{24}$/.test(s)).map((s) => new ObjectId(s));
	const ors: Record<string, unknown>[] = [];
	if (objectIds.length) ors.push({ _id: { $in: objectIds } });
	if (strings.length) ors.push({ gatewayUserId: { $in: strings } });
	// An orphan sweep must not take a row still under an earlier gateway id for nobody's.
	if (strings.length && personKeyMigrationEnabled())
		ors.push({ personKeyFormer: { $in: strings } });
	if (hexIds.length) ors.push({ _id: { $in: hexIds } });
	if (!ors.length) return live;
	const users = await collections.users
		.find(ors.length === 1 ? ors[0] : { $or: ors })
		.project<KeyedUser>({ _id: 1, gatewayUserId: 1, personKeyFormer: 1 })
		.toArray();
	for (const u of users) {
		live.add(ownerIdentity(u._id));
		live.add(ownerIdentity(u._id.toHexString()));
		if (u.gatewayUserId) live.add(ownerIdentity(u.gatewayUserId));
		for (const id of u.personKeyFormer ?? []) live.add(ownerIdentity(id));
	}
	return live;
}

type NamedUser = { _id: ObjectId; name?: string; username?: string; email?: string };

/**
 * The users behind a set of owner keys (`ObjectId`, gateway id or hex `_id`), looked up by
 * `ownerIdentity`, for showing who wrote something. A key with no user is absent. Where two
 * accounts carry one gateway id (mid-merge), the surviving one answers.
 */
export async function usersByOwnerKey(
	owners: readonly OwnerKey[]
): Promise<Map<string, NamedUser>> {
	const found = new Map<string, NamedUser>();
	const objectIds = owners.filter((k): k is ObjectId => typeof k !== "string");
	const strings = owners.filter((k): k is string => typeof k === "string");
	const ids = [
		...objectIds,
		...strings.filter((s) => /^[0-9a-f]{24}$/.test(s)).map((s) => new ObjectId(s)),
	];
	const ors: Record<string, unknown>[] = [];
	if (ids.length) ors.push({ _id: { $in: ids } });
	if (strings.length) ors.push({ gatewayUserId: { $in: strings } });
	if (strings.length && personKeyMigrationEnabled())
		ors.push({ personKeyFormer: { $in: strings } });
	if (!ors.length) return found;
	const users = await collections.users
		.find(ors.length === 1 ? ors[0] : { $or: ors })
		.project<NamedUser & Pick<User, "gatewayUserId" | "mergedInto" | "personKeyFormer">>({
			name: 1,
			username: 1,
			email: 1,
			gatewayUserId: 1,
			mergedInto: 1,
			personKeyFormer: 1,
		})
		.toArray();
	// Merged strays first, so the survivor's entry replaces theirs.
	users.sort((a, b) => Number(!a.mergedInto) - Number(!b.mergedInto));
	for (const u of users) {
		found.set(ownerIdentity(u._id), u);
		found.set(ownerIdentity(u._id.toHexString()), u);
		if (u.gatewayUserId) found.set(ownerIdentity(u.gatewayUserId), u);
		for (const id of u.personKeyFormer ?? []) found.set(ownerIdentity(id), u);
	}
	return found;
}
