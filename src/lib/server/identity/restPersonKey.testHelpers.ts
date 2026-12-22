/** Shared set-up of the `*PersonKey.spec.ts` files: two users, and the re-key on with its window open. */
import { ObjectId } from "mongodb";

import { collections } from "#lib/server/database.ts";
import { PERSON_KEY_MIGRATION_ID } from "#lib/types/PersonKeyMigration.ts";
import { setPersonKeyMigrationEnabledForTests } from "./personKey.ts";
import { USER_KEYED_COLLECTIONS } from "./userKeyedCollections.ts";

export type Person = { _id: ObjectId; gatewayUserId: string };

export async function seedUser(gatewayUserId: string): Promise<Person> {
	const user = {
		_id: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		name: gatewayUserId,
		hfUserId: new ObjectId().toString(),
		gatewayUserId,
	};
	await collections.users.insertOne(user as never);
	return user;
}

export async function enableRekey(): Promise<void> {
	setPersonKeyMigrationEnabledForTests(true);
	await collections.personKeyMigration.insertOne({
		_id: PERSON_KEY_MIGRATION_ID,
		state: "running",
		mode: "gateway",
		startedAt: new Date(),
		updatedAt: new Date(),
		targets: {},
	} as never);
}

/** The re-key's record as a finished run leaves it: the window is closed. */
export async function finishRekey(): Promise<void> {
	await collections.personKeyMigration.updateOne(
		{ _id: PERSON_KEY_MIGRATION_ID },
		{ $set: { state: "done", updatedAt: new Date() } }
	);
}

/** The off state, for the specs that are about it (the re-key is on by default). */
export function switchOffRekey(): void {
	setPersonKeyMigrationEnabledForTests(false);
}

/** After a test: the switch back to the constant, no record, no users. */
export async function disableRekey(): Promise<void> {
	setPersonKeyMigrationEnabledForTests(undefined);
	await collections.personKeyMigration.deleteMany({});
	await collections.users.deleteMany({});
}

export const localsOf = (user: Person) =>
	({ user, sessionId: "s", isAdmin: false }) as unknown as App.Locals;

export function entryFor(name: string) {
	const entry = USER_KEYED_COLLECTIONS.find((e) => e.name === name);
	if (!entry) throw new Error(`no ${name} entry`);
	return entry;
}

export const NO_CONVERSATIONS = { conversationIds: [] };
