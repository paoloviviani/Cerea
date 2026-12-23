/**
 * Whether a stream on one of the user's computers may go on. Asked as a new request would ask,
 * with a token that is current, so that the answer is the gateway's (cached a minute) and not the
 * last one this process happens to remember.
 */
import type { RequestEvent } from "@sveltejs/kit";
import { appGatewayToken } from "#lib/server/appSignIn/bearer.ts";
import { authenticateRequest } from "#lib/server/auth.ts";
import { getPairedDevice, requireCodeAgents } from "#lib/server/codeDevices.ts";
import { logger } from "#lib/server/logger.ts";

/** How often the right to follow is asked again. Changed by specs only. */
export const followTimings = { accessMs: 30_000 };

async function currentToken({ locals, cookies, url }: RequestEvent) {
	if (!locals.user) return null;
	if (locals.appSignIn) return appGatewayToken(locals.user._id, locals.appSignIn.id);
	const auth = await authenticateRequest(cookies, url);
	return auth.user?._id.equals(locals.user._id) ? { token: auth.token } : null;
}

export async function mayStillFollow(event: RequestEvent, deviceId: string): Promise<boolean> {
	try {
		const current = await currentToken(event);
		if (!current) return false;
		const locals = { ...event.locals, token: current.token };
		await requireCodeAgents(locals);
		await getPairedDevice(locals, deviceId);
		return true;
	} catch (err) {
		logger.debug({ err, deviceId }, "api: ending a stream on a computer");
		return false;
	}
}
