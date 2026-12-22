import { chatReplicas } from "#lib/server/code/relay/facts.ts";
import { getBus } from "#lib/server/bus/index.ts";

/**
 * Liveness and readiness. Fails in one case only (ADR 0160, Decision 6): more than one chat
 * replica is configured and Valkey is unset or unreachable, because machine routing, tickets and
 * rate limits have no Mongo fallback. One replica always answers OK, with Valkey or without.
 */
export async function GET() {
	if (chatReplicas() > 1 && !getBus().isUp()) {
		return new Response("Valkey is required with more than one chat replica", { status: 503 });
	}
	return new Response("OK", { status: 200 });
}
