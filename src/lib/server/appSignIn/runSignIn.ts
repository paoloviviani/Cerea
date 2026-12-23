/** The sign-in an app's run goes on under, for what outlives the request that started it. */
import { ObjectId } from "mongodb";
import { collections } from "#lib/server/database.ts";
import { grantGenerationOf } from "#lib/server/schedules/grants.ts";
import type { AppSignIn } from "#lib/types/AppSignIn.ts";
import { signInActive } from "./active.ts";
import { APP_SESSION_PREFIX } from "./sessionId.ts";

/** What a background task says once the app that started it cannot act any more. */
export const APP_SIGNED_OUT = "The app that started this task is no longer signed in.";

/**
 * The sign-in named by an app's `sessionId`, or null once it has ended: removed, lapsed, or made
 * over a grant the user no longer has.
 */
export async function runSignIn(userId: ObjectId, appSession: string): Promise<AppSignIn | null> {
	const id = appSession.slice(APP_SESSION_PREFIX.length);
	if (!ObjectId.isValid(id)) return null;
	const signIn = await collections.appSignIns.findOne({ _id: new ObjectId(id), ...signInActive() });
	if (!signIn || signIn.boundUntil) return signIn;
	const grant = await grantGenerationOf(userId);
	return grant && grant.generation === signIn.grantGeneration ? signIn : null;
}
