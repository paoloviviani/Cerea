import { downloadFile } from "$lib/server/files/downloadFile";
import { formatDuration } from "$lib/server/files/audioAttachment";
import { MAX_AUDIO_ATTACHMENT_BYTES } from "$lib/constants/mime";
import { logger } from "$lib/server/logger";
import {
	SUPPORTED_MEDIA_TEXT,
	transcribeFileForUser,
	type FileTranscription,
} from "$lib/server/transcribeFile";
import {
	VERSION_PROPERTY,
	branchOfCall,
	findConversationFile,
	listFileVersions,
	parseVersion,
} from "./conversationFiles";
import type { BuiltinTool } from "./types";

export const TRANSCRIBE_TOOL_NAME = "transcribe";

/** The result never grows past this many characters; `offset` continues from where it was cut. */
export const TRANSCRIBE_MAX_CHARS = 60_000;
/** Loop protection, not capability: transcription is billed per audio minute. */
export const MAX_TRANSCRIBE_CALLS_PER_TURN = 8;

export interface TranscribeParams {
	/** The turn's credential: the call is made, metered and routed as the user. */
	token?: string;
	/** The model the gate resolved (the same resolution as an attachment's). */
	model: string;
	billHeaders?: Record<string, string>;
}

const TURN_LIMIT_MESSAGE =
	`transcribe has reached its limit of ${MAX_TRANSCRIBE_CALLS_PER_TURN} calls for this turn ` +
	"(transcription is billed per minute of audio). Say what you transcribed and let the user ask for more.";

/** What a failed transcription tells the model: the reason, and what to do about it. */
export function failureMessage(
	name: string,
	failure: Extract<FileTranscription, { ok: false }>
): string {
	switch (failure.kind) {
		case "unsupported":
			return `"${name}" cannot be transcribed: ${failure.reason} Do not retry with the same file; if it is too large or in another format, shorten or convert it in the sandbox first.`;
		case "empty":
			return `No speech was found in "${name}": ${failure.reason} Do not retry.`;
		case "no-reader":
		case "no-credential":
			return `${failure.reason} Do not retry; tell the user.`;
		case "refused":
			return `The transcription of "${name}" was refused: ${failure.reason} Do not retry with the same file.`;
		default:
			return `"${name}" could not be transcribed: ${failure.reason} You may try once more later; do not loop.`;
	}
}

/**
 * `transcribe`: send a recording of the conversation to the speech-to-text model and get its text.
 *
 * For audio or video that did not arrive as an attachment: a file fetched into the sandbox, a
 * connector's result, a sandbox output. A recording attached by the user was transcribed at upload
 * and that text comes back with no call. Everything else goes through `transcribeFileForUser` (the
 * gateway, as the user); the transcript is kept by content hash in the conversation, so asking again
 * costs nothing.
 *
 * Offered only where an attachment would have been transcribed (the caller resolved a model).
 * A URL is not taken: the file must already be in the conversation (fetch it in the sandbox first).
 */
export function createTranscribeBuiltin(params: TranscribeParams): BuiltinTool[] {
	let calls = 0;
	return [
		{
			name: TRANSCRIBE_TOOL_NAME,
			definition: {
				type: "function",
				function: {
					name: TRANSCRIBE_TOOL_NAME,
					description:
						"Transcribe speech in an audio or video file of this conversation: a recording you downloaded or made in the " +
						"sandbox, or that a connector returned, not only an upload (a recording the user attached is already transcribed " +
						"and its text is in the message). " +
						`Takes ${SUPPORTED_MEDIA_TEXT}, up to ${MAX_AUDIO_ATTACHMENT_BYTES / 1024 / 1024} MB (about 25 minutes of audio). ` +
						"It takes a file name, not a URL: download the file in the sandbox first. " +
						"Transcription is billed per minute of audio; the text is kept, so asking again for the same file costs nothing. " +
						`Text is cut at ${TRANSCRIBE_MAX_CHARS.toLocaleString("en-US")} characters; \`offset\` continues.`,
					parameters: {
						type: "object",
						properties: {
							file: {
								type: "string",
								description:
									"Name of the file in the conversation, e.g. meeting.mp3 (or /mnt/data/meeting.mp3).",
							},
							language: {
								type: "string",
								description:
									'Language code of the speech, e.g. "en" or "pt-BR", when known (it improves accuracy). Default: detected.',
							},
							version: VERSION_PROPERTY,
							offset: {
								type: "integer",
								description:
									"Character to continue from, when an earlier result said the text was cut.",
							},
						},
						required: ["file"],
					},
				},
			},
			async execute(args, ctx) {
				if (!ctx.conversationId)
					return { error: "There is no conversation to take the file from." };
				if (calls >= MAX_TRANSCRIBE_CALLS_PER_TURN) return { error: TURN_LIMIT_MESSAGE };
				calls += 1;
				if (typeof args.file !== "string" || !args.file.trim()) {
					return {
						error: "Give `file`: the name of a file in this conversation, e.g. meeting.mp3.",
					};
				}
				if (/^[a-z][a-z0-9+.-]*:\/\//i.test(args.file.trim())) {
					return {
						error:
							"transcribe takes the name of a file in this conversation, not a URL. Download the file in the sandbox first, then pass its name.",
					};
				}
				const offset = args.offset === undefined || args.offset === null ? 0 : Number(args.offset);
				if (!Number.isInteger(offset) || offset < 0) {
					return { error: "`offset` is a whole number of characters, 0 or more." };
				}
				if (args.language !== undefined && typeof args.language !== "string") {
					return { error: '`language` is a language code such as "en".' };
				}
				const language = args.language?.trim() || undefined;
				const version = parseVersion(args.version);
				if (!version.ok) return { error: version.error };

				const conversationId = ctx.conversationId;
				const branch = await branchOfCall(ctx);
				const file = await findConversationFile(conversationId, args.file, {
					prefer: "output",
					version: version.version,
					branch,
				});
				if (!file.ok) return { error: file.error };
				const label = `${file.name}${file.version === file.currentVersion ? "" : ` (version ${file.version})`}`;
				const conv = conversationId.toString();

				// Transcribed at upload already: that text, no call (unless another language is asked for).
				if (file.origin === "attachment" && !language) {
					const listing = await listFileVersions(conversationId, file.name, branch);
					const attachment = listing?.attachment?.file;
					if (attachment?.extracted && attachment.value === file.sha256) {
						const uploaded = await downloadFile(attachment.extracted.value, conv)
							.then((stored) => Buffer.from(stored.value, "base64").toString("utf-8"))
							.catch(() => undefined);
						// What the upload kept beside the text (`MessageFile.audio`), when the row carries it.
						const facts = (
							attachment as { audio?: { language?: string; durationSeconds?: number } }
						).audio;
						if (uploaded?.trim()) {
							return render({
								label,
								body: uploaded,
								offset,
								language: facts?.language,
								durationSeconds: facts?.durationSeconds,
								origin: "transcribed when it was uploaded, no new call",
							});
						}
					}
				}

				const heard = await transcribeFileForUser({
					token: params.token,
					bytes: file.bytes,
					name: file.name,
					language,
					model: params.model,
					billHeaders: params.billHeaders,
					cacheConversationId: conv,
				});
				if (!heard.ok) {
					logger.info(
						{ file: file.name, kind: heard.kind, status: heard.status },
						"transcribe_failed"
					);
					return { error: failureMessage(file.name, heard) };
				}
				return render({
					label,
					body: heard.text,
					offset,
					model: heard.model,
					language: heard.language,
					durationSeconds: heard.durationSeconds,
					origin: heard.cached
						? "already transcribed, no new call"
						: "transcribed now; billed per minute of audio",
				});
			},
		},
	];
}

/** The result text: a header line, then the text from `offset`, cut at the character cap. */
function render(options: {
	label: string;
	body: string;
	offset: number;
	model?: string;
	language?: string;
	durationSeconds?: number;
	origin: string;
}): { resultText: string } | { error: string } {
	const { label, body, offset, model, language, durationSeconds, origin } = options;
	if (offset > 0 && offset >= body.length) {
		return {
			error: `The transcript has ${body.length} characters; there is nothing from ${offset}.`,
		};
	}
	const end = Math.min(body.length, offset + TRANSCRIBE_MAX_CHARS);
	const facts = [
		model ? `with ${model}` : "",
		language ? `language ${language}` : "",
		durationSeconds ? `duration ${formatDuration(durationSeconds)}` : "",
	]
		.filter(Boolean)
		.join(", ");
	const more =
		end < body.length
			? ` Cut at character ${end} of ${body.length}: call again with offset ${end} for the rest.`
			: "";
	return {
		resultText: `[Transcript of ${label}${facts ? ` ${facts}` : ""} (${origin}).${more}]\n\n${body.slice(offset, end)}`,
	};
}
