import { listVoicesEndpoint } from "#lib/api/v3/tools.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { upstreamCode } from "#lib/server/api/v3/tools.ts";
import { GatewayCallFailed } from "#lib/server/gatewayServer.ts";
import { logger } from "#lib/server/logger.ts";
import { listSpeechVoices } from "#lib/server/speech.ts";

export const GET = apiRoute(listVoicesEndpoint, async ({ locals, query: { model } }) => {
	signedIn(locals);
	if (!locals.token) {
		throw new ApiProblem("unavailable", "The server's models are not available to this sign-in.");
	}
	try {
		return await listSpeechVoices(locals.token, model);
	} catch (err) {
		logger.warn({ err, model }, "speech_voices_failed");
		const status = err instanceof GatewayCallFailed ? err.status : 502;
		const code = upstreamCode(status, "unreachable");
		throw new ApiProblem(
			code === "forbidden" || code === "rate_limited" || code === "upstream_timeout"
				? code
				: "upstream_error",
			"The voices of this model could not be listed."
		);
	}
});

export const fallback = apiMethodNotAllowed;
