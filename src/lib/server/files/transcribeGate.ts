import { logger } from "$lib/server/logger";
import { resolveTranscriptionModel } from "$lib/server/transcription";

export interface TranscribeGate {
	token: string;
	model: string;
}

/**
 * Whether `transcribe` is offered for this turn: the same resolution an audio attachment's
 * transcription uses (`resolveTranscriptionModel`: the administrator's choice, the env value, else the
 * first transcription model the user may use; the catalogue read is remembered 30 s per token).
 * No credential, no model or no answer: undefined, and the tool is absent (never an error at call time).
 */
export async function transcribeGate(
	token: string | undefined
): Promise<TranscribeGate | undefined> {
	if (!token) return undefined;
	try {
		const { model } = await resolveTranscriptionModel(token);
		return model ? { token, model } : undefined;
	} catch (err) {
		logger.warn({ err }, "transcribe_gate_failed");
		return undefined;
	}
}
