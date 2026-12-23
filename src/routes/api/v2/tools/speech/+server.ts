/** Tools → Speech: voices in JSON, synthesized audio as a binary response. */
import { json, type RequestHandler } from "@sveltejs/kit";
import { requireAuth } from "#lib/server/api/utils/requireAuth.ts";
import { billToHeader } from "#lib/server/billTo.ts";
import { GatewayCallFailed } from "#lib/server/gatewayServer.ts";
import { logger } from "#lib/server/logger.ts";
import { listSpeechVoices, synthesizeSpeech, type SpeechFormat } from "#lib/server/speech.ts";

function refusal(status: number, error: string, kind = "unsupported") {
	return json({ error, kind }, { status });
}

function gatewayFailure(err: unknown): { status: number; reason: string } {
	if (err instanceof GatewayCallFailed) return { status: err.status, reason: err.message };
	return { status: 502, reason: "The speech service could not be reached. Try again in a moment." };
}

export const GET: RequestHandler = async ({ locals, url }) => {
	requireAuth(locals);
	if (!locals.user || !locals.token) return refusal(401, "Sign in to use speech synthesis.");
	const model = url.searchParams.get("model")?.trim() ?? "";
	if (!model) return refusal(400, "Choose a speech model first.");
	try {
		return json({ voices: await listSpeechVoices(locals.token, model) });
	} catch (err) {
		const failure = gatewayFailure(err);
		logger.warn({ err, model }, "speech_voices_failed");
		return refusal(failure.status, failure.reason, "unreachable");
	}
};

export const POST: RequestHandler = async ({ locals, request }) => {
	requireAuth(locals);
	if (!locals.user || !locals.token) return refusal(401, "Sign in to use speech synthesis.");
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) return refusal(400, "Send text, a voice and a speaking speed as JSON.");
	const input = typeof body.input === "string" ? body.input : "";
	const voice = typeof body.voice === "string" ? body.voice : "";
	const speed = typeof body.speed === "number" ? body.speed : Number(body.speed);
	const format = (
		typeof body.response_format === "string" ? body.response_format : ""
	) as SpeechFormat;
	const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : null;
	const result = await synthesizeSpeech({
		token: locals.token,
		input,
		voice,
		speed,
		format,
		model,
		billHeaders: billToHeader(locals.billingOrganization),
	});
	if (!result.ok) {
		logger.info({ kind: result.kind, status: result.status }, "tools_speech_failed");
		return refusal(result.status, result.reason, result.kind);
	}
	return new Response(Buffer.from(result.audio), {
		headers: {
			"content-type": result.contentType,
			"content-disposition": `inline; filename="${result.filename}"`,
			"content-length": String(result.audio.byteLength),
			"x-speech-model": result.model,
			"x-speech-voice": result.voice,
			"x-speech-speed": String(result.speed),
			"cache-control": "no-store",
		},
	});
};
