/**
 * One run of Tools → Transcription: the model resolved, the stored transcript reused, the result
 * kept in the user's history. Both `/api/v2/tools/transcribe` and `/api/v3/tools/transcripts` call it.
 */
import type { ObjectId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { resolveTranscriptionModel, transcriptionModelsFor } from "#lib/server/transcription.ts";
import { classifyMedia, transcribeFileForUser } from "#lib/server/transcribeFile.ts";
import type { OwnerKey } from "#lib/types/OwnerKey.ts";
import {
	addToolRunResult,
	createToolRun,
	normalizeOptions,
	readToolRunResult,
	resultKey,
	toView,
} from "./runs.ts";
import { refused, type RunOutcome, type ToolSource } from "./source.ts";

const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

/**
 * The model a call would use and the options its result is kept by: picking the default and picking
 * it by name are the same result.
 */
export async function transcriptionOptions(
	token: string | undefined,
	asked: { model?: string; language?: string }
) {
	const resolved =
		asked.model?.trim() || (token ? (await resolveTranscriptionModel(token)).model : null);
	const options = normalizeOptions({ model: resolved ?? "", language: asked.language });
	return { resolved, options };
}

export async function runTranscription(input: {
	userId: OwnerKey;
	token: string | undefined;
	billHeaders: Record<string, string>;
	source: ToolSource;
	/** The id a new history entry takes, when the caller needs to find it again. */
	newId?: ObjectId;
	language?: string;
	model?: string;
	signal?: AbortSignal;
}): Promise<RunOutcome> {
	const { userId, token, source } = input;
	const { run, bytes, name } = source;
	const language = input.language?.trim() ?? "";
	if (language && !LANGUAGE.test(language)) {
		return refused(
			400,
			`"${language}" is not a language code. Use one like "en", "it" or "pt-BR".`,
			"unsupported",
			"language"
		);
	}
	const model = input.model?.trim() ?? "";
	if (model) {
		const allowed = token ? await transcriptionModelsFor(token) : [];
		if (!allowed.includes(model)) {
			return refused(
				400,
				`The transcription model "${model}" is not available to you.`,
				"refused",
				"model"
			);
		}
	}

	const { resolved, options } = await transcriptionOptions(token, input);
	if (run && resolved) {
		const stored = await readToolRunResult(run, resultKey(options));
		if (stored) {
			return {
				ok: true,
				value: { ...stored.payload, cached: true, filename: run.name, run: toView(run) },
			};
		}
	}

	const heard = await transcribeFileForUser({
		token,
		bytes,
		name,
		...(language ? { language } : {}),
		...(resolved ? { model: resolved } : {}),
		billHeaders: input.billHeaders,
		signal: input.signal,
	});
	if (!heard.ok) {
		logger.info({ kind: heard.kind, status: heard.status }, "tools_transcribe_failed");
		return {
			ok: false,
			status: heard.status,
			error: heard.reason,
			kind: heard.kind,
			...(heard.gatewayText ? { gatewayText: true } : {}),
		};
	}
	const payload = {
		text: heard.text,
		model: heard.model,
		...(heard.language ? { language: heard.language } : {}),
		...(heard.durationSeconds ? { durationSeconds: heard.durationSeconds } : {}),
	};
	let view = null;
	try {
		const kept = run
			? await addToolRunResult(run, { options, producedBy: heard.model, payload })
			: await createToolRun({
					...(input.newId ? { id: input.newId } : {}),
					userId,
					tool: "transcription",
					name,
					mime: (await classifyMedia(bytes, name))?.mime ?? "audio/*",
					bytes,
					options,
					producedBy: heard.model,
					payload,
				});
		view = toView(kept);
	} catch (err) {
		// The user paid for this: they get the transcript even when it could not be kept.
		logger.error({ err }, "tools_transcribe_keep_failed");
	}
	return { ok: true, value: { ...payload, cached: false, filename: name, run: view } };
}
