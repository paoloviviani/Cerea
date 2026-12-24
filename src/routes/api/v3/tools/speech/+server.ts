import { createSpeechEndpoint } from "#lib/api/v3/tools.ts";
import { signedIn } from "#lib/server/api/v3/owned.ts";
import { ApiProblem } from "#lib/server/api/v3/problem.ts";
import { apiMethodNotAllowed, apiRoute } from "#lib/server/api/v3/route.ts";
import { isWebSession } from "#lib/server/api/v3/serialize/web.ts";
import { UPSTREAM_FAILED, upstreamCode } from "#lib/server/api/v3/tools.ts";
import { billToHeader } from "#lib/server/billTo.ts";
import { attachmentDisposition } from "#lib/server/files/contentDisposition.ts";
import { PROTECTIVE_HEADERS } from "#lib/server/files/downloadFile.ts";
import { logger } from "#lib/server/logger.ts";
import { synthesizeSpeech } from "#lib/server/speech.ts";

export const POST = apiRoute(createSpeechEndpoint, async ({ event, locals, body }) => {
	signedIn(locals);
	const result = await synthesizeSpeech({
		token: locals.token,
		input: body.input,
		voice: body.voice,
		speed: body.speed,
		format: body.format,
		model: body.model ?? null,
		billHeaders: billToHeader(locals.billingOrganization),
		signal: event.request.signal,
	});
	if (!result.ok) {
		logger.info({ kind: result.kind, status: result.status }, "tools_speech_failed");
		// The web interface shows what the gateway said; an app is not given it.
		const hidden = result.gatewayText && !isWebSession(locals);
		const detail = hidden ? UPSTREAM_FAILED : result.reason;
		if (result.status === 400 && !result.gatewayText) {
			throw new ApiProblem("invalid_request", detail);
		}
		// Too long a text is the request's size here, not a file's.
		if (result.status === 413) throw new ApiProblem("body_too_large", detail);
		throw new ApiProblem(upstreamCode(result.status, result.kind), detail);
	}
	return new Response(Buffer.from(result.audio), {
		headers: {
			...PROTECTIVE_HEADERS,
			"Content-Type": result.contentType,
			"Content-Disposition": attachmentDisposition(result.filename),
			"Content-Length": String(result.audio.byteLength),
		},
	});
});

export const fallback = apiMethodNotAllowed;
