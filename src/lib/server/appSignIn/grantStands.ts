import type { ObjectId } from "mongodb";

import { grantGenerationOf } from "#lib/server/schedules/grants.ts";
import type { AppSignIn } from "#lib/types/AppSignIn.ts";

/** Whether the background grant an app's sign-in was made on is still there. A bounded sign-in was
 * made without one. */
export async function grantStands(
	signIn: Pick<AppSignIn, "boundUntil" | "grantGeneration">,
	userId: ObjectId
): Promise<boolean> {
	if (signIn.boundUntil) return true;
	const grant = await grantGenerationOf(userId);
	return Boolean(grant) && grant?.generation === signIn.grantGeneration;
}
