/**
 * What the standalone tools (Tools → Document extraction, Transcription, Speech) can do for this
 * user right now: the models they may pick and the default used when they pick none. The page reads
 * it to enable a section or to explain why it cannot work, and the routes never trust it: they
 * resolve the same things again when a file or text arrives.
 */
import { directOcrConfigured, resolveExtractorModel } from "#lib/server/files/extractDocument.ts";
import { readerModelsFor } from "#lib/server/knowledge/readers.ts";
import { probeTranscriptionModels, resolveTranscriptionModel } from "#lib/server/transcription.ts";
import { speechStatus, type SpeechStatus } from "#lib/server/speech.ts";
import { MAX_ATTACHMENT_BYTES, MAX_AUDIO_ATTACHMENT_BYTES } from "#lib/constants/mime.ts";

export interface ToolsStatus {
	speech: SpeechStatus;
	transcription: {
		/** A model would transcribe this user's file. */
		available: boolean;
		/** The gateway answered when the models were listed. */
		reachable: boolean;
		models: string[];
		/** What a file is transcribed with when none is picked. */
		default: string | null;
		maxBytes: number;
	};
	extraction: {
		available: boolean;
		/** The gateway answered when the readers were listed. */
		reachable: boolean;
		readers: { id: string; local: boolean }[];
		default: string | null;
		/** A direct OCR endpoint reads PDFs only: the page says so and offers no images. */
		pdfOnly: boolean;
		maxBytes: number;
	};
}

export async function toolsStatus(token: string | undefined): Promise<ToolsStatus> {
	const transcriptionLimit = MAX_AUDIO_ATTACHMENT_BYTES;
	const extractionLimit = MAX_ATTACHMENT_BYTES;
	if (!token) {
		return {
			speech: await speechStatus(undefined),
			transcription: {
				available: false,
				reachable: false,
				models: [],
				default: null,
				maxBytes: transcriptionLimit,
			},
			extraction: {
				available: false,
				reachable: false,
				readers: [],
				default: null,
				pdfOnly: directOcrConfigured(),
				maxBytes: extractionLimit,
			},
		};
	}
	const [probe, defaultTranscription, readers, defaultReader, speech] = await Promise.all([
		probeTranscriptionModels(token).catch(() => ({ models: [], reachable: false })),
		resolveTranscriptionModel(token)
			.then((r) => r.model)
			.catch(() => null),
		readerModelsFor(token).catch(() => null),
		resolveExtractorModel(token).catch(() => null),
		speechStatus(token),
	]);
	return {
		speech,
		transcription: {
			available: defaultTranscription !== null,
			reachable: probe.reachable,
			models: probe.models,
			default: defaultTranscription,
			maxBytes: transcriptionLimit,
		},
		extraction: {
			available: defaultReader !== null,
			reachable: readers !== null,
			readers: readers ?? [],
			default: defaultReader,
			pdfOnly: directOcrConfigured(),
			maxBytes: extractionLimit,
		},
	};
}
