import superjson from "superjson";
import { base } from "#lib/utils/base.ts";

/** `/api/v2/user/app-sign-ins`: the apps signed in as the user. */
export interface AppSignInView {
	id: string;
	appName: string;
	deviceName: string;
	createdAt: Date;
	lastUsedAt: Date;
}

export async function listAppSignIns(): Promise<AppSignInView[]> {
	const res = await fetch(`${base}/api/v2/user/app-sign-ins`);
	if (!res.ok) throw new Error("Could not read the connected apps.");
	return superjson.parse<{ data: AppSignInView[] }>(await res.text()).data;
}

export async function removeAppSignIn(id: string): Promise<void> {
	const res = await fetch(`${base}/api/v2/user/app-sign-ins/${id}`, { method: "DELETE" });
	// Already gone is what was asked for.
	if (!res.ok && res.status !== 404) throw new Error("Could not remove the app.");
}
