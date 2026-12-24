/** Text extraction, speech and transcripts, with their history (the web's Tools). No server imports. */
import { z } from "zod";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { pageOf, pageQuery } from "./pagination.ts";
import { openEnum } from "./schema.ts";

export const SPEECH_FORMAT_NAMES = ["mp3", "wav", "opus", "flac", "aac", "pcm"] as const;

const common = { area: "files", access: "user", recentSignIn: false } as const;

/** Where a model stands for this user: offered, or why not. */
const offered = {
	available: z.boolean().describe("A model would do this for the user."),
	reachable: z.boolean().describe("False: the server could not list the models just now."),
};

const tools = z.object({
	extraction: z
		.object({
			...offered,
			documentReaders: z
				.array(
					z.object({
						id: z.string(),
						local: z.boolean().describe("Runs on the deployment's own reader."),
					})
				)
				.describe("The document readers the user may pick."),
			defaultDocumentReaderId: z.string().nullable().describe("Used when none is picked."),
			pdfOnly: z.boolean().describe("Only PDFs can be read, not images or office files."),
			maxBytes: z.number().int().describe("The largest document."),
		})
		.meta({ id: "ExtractionTool" }),
	transcription: z
		.object({
			...offered,
			modelIds: z.array(z.string()).describe("The models the user may pick."),
			defaultModelId: z.string().nullable(),
			maxBytes: z.number().int().describe("The largest recording."),
		})
		.meta({ id: "TranscriptionTool" }),
	speech: z
		.object({
			...offered,
			modelIds: z.array(z.string()),
			defaultModelId: z.string().nullable(),
			maxChars: z.number().int().describe("The longest text for one request."),
		})
		.meta({ id: "SpeechTool" }),
});

export type ToolsItem = z.input<typeof tools>;

export const getToolsEndpoint = defineEndpoint({
	...common,
	name: "getTools",
	method: "GET",
	path: "/api/v3/tools",
	summary:
		"What the tools can do for the user now: whether each works and which models it offers. Languages of a transcription are not listed: a model takes any language code, or detects it.",
	errors: [],
	response: tools,
});

const run = z
	.object({
		id: z.string(),
		tool: openEnum(["extraction", "transcription"]),
		name: z.string().describe("The file's name."),
		type: z.string().describe("The file's media type."),
		size: z.number().int().describe("The file's bytes."),
		createdAt: z.string(),
		updatedAt: z.string(),
		producedBy: z.string().optional().describe("The model or reader of the latest result."),
		results: z
			.array(
				z
					.object({
						key: z.string().describe("Names the result in `GET /tools/runs/{id}`."),
						options: z
							.object({
								model: z.string().describe("The model or reader asked for; empty: the default."),
								language: z.string().describe("Empty: detected."),
								pages: z.string().describe("Empty: all."),
							})
							.meta({ id: "ToolOptions" }),
						producedBy: z.string().optional(),
						chars: z.number().int().describe("Length of the text."),
						createdAt: z.string(),
					})
					.meta({ id: "ToolResultSummary" })
			)
			.describe("One per set of options asked for, oldest first; the oldest go past 20."),
	})
	.meta({ id: "ToolRun" });

export type ToolRunItem = z.input<typeof run>;

const extractionFields = {
	pages: z.number().int().describe("Pages the reader processed."),
	type: z.string().describe("The media type the document was read as."),
	documentReaderId: z
		.string()
		.optional()
		.describe("The reader that produced the text, when known."),
	pagesSelected: z.boolean().describe("Only the pages asked for were read."),
	wholeRead: z.boolean().describe("Pages were asked for, but the reader read the whole document."),
	pagesIgnored: z
		.boolean()
		.describe("The text could not be cut to the pages asked for: it is the whole document's."),
	unpaged: z.boolean().describe("The reader gave the text with no page boundaries."),
	readerFallback: z.boolean().describe("The reader picked was not available: the default read it."),
};

const transcriptFields = {
	model: z.string(),
	language: z.string().optional().describe("As the model reported it."),
	durationSeconds: z.number().optional().describe("Length of the recording, when reported."),
};

const fresh = {
	text: z.string().describe("Markdown where a document reader gives it."),
	name: z.string().describe("The file's name."),
	cached: z.boolean().describe("A stored result was answered: nothing was sent or billed."),
	run: run.optional().describe("The history entry. Absent when it could not be kept."),
};

const extraction = z.object({ ...fresh, ...extractionFields }).meta({ id: "Extraction" });
const transcript = z.object({ ...fresh, ...transcriptFields }).meta({ id: "Transcript" });

export type ExtractionItem = z.input<typeof extraction>;
export type TranscriptItem = z.input<typeof transcript>;

/** Exactly one of the two, checked by the server. */
const source = {
	uploadId: z
		.string()
		.max(64)
		.optional()
		.describe("A finished upload (`/uploads`). Exactly one of `uploadId` and `runId`."),
	runId: z
		.string()
		.max(64)
		.optional()
		.describe("A history entry, to run its stored file again. No upload needed."),
};

// What a call on a file can answer beyond the usual.
const runErrors = [
	"not_found",
	"conflict",
	"gone",
	"file_too_large",
	"unsupported_file_type",
	"file_withheld",
	"forbidden",
	"rate_limited",
	"unavailable",
	"upstream_error",
	"upstream_timeout",
] as const;

const REPEAT =
	"A history entry made from an upload has the upload's id: sending the same `uploadId` again with the same options (after a lost answer, say) answers the stored result, so it is not billed twice; other options are another run. While a call on an upload is running, another naming the same upload answers `conflict`. On a history entry, a call whose result is being made through this API answers `conflict` to a second one with the same options, while other options run alongside. An upload is used up once its result is kept; a call that failed, or whose answer has no `run`, leaves it free, and sending it again is billed again. At most 3 extractions and transcriptions of a user run at once: one more answers `rate_limited`.";

export const createExtractionEndpoint = defineEndpoint({
	...common,
	name: "createExtraction",
	method: "POST",
	path: "/api/v3/tools/extractions",
	summary: `The text of a document. It is kept, with the file, in the user's history until they delete it. The answer comes when the reader has finished: up to the server's reader timeout (3 minutes unless the operator changed it), so give the request at least 5. ${REPEAT}`,
	body: z.object({
		...source,
		pages: z
			.string()
			.max(2000)
			.optional()
			.describe('A PDF\'s pages, such as "3" or "2-4, 7"; absent: all.'),
		documentReaderId: z
			.string()
			.max(512)
			.optional()
			.describe("One of `GET /tools`'s readers; absent: the default."),
	}),
	maxBodyBytes: 8192,
	errors: runErrors,
	response: extraction,
});

export const createTranscriptEndpoint = defineEndpoint({
	...common,
	name: "createTranscript",
	method: "POST",
	path: "/api/v3/tools/transcripts",
	summary: `The transcript of a recording (audio or video), kept with the recording in the user's history. Not dictation: for the words of a short recording that is not to be kept, use \`POST /transcriptions\`. Upload a video with \`purpose\` \`recording\`. The answer comes when the model has finished: up to 6 minutes. ${REPEAT}`,
	body: z.object({
		...source,
		language: z
			.string()
			.max(16)
			.optional()
			.describe('A code such as "it" or "pt-BR"; absent: detected.'),
		model: z
			.string()
			.max(512)
			.optional()
			.describe("One of `GET /tools`'s models; absent: the default."),
	}),
	maxBodyBytes: 8192,
	errors: runErrors,
	response: transcript,
});

export const listVoicesEndpoint = defineEndpoint({
	...common,
	name: "listSpeechVoices",
	method: "GET",
	path: "/api/v3/tools/voices",
	summary: "The voices of a speech model.",
	query: z.object({ model: z.string().trim().min(1).max(512) }),
	errors: ["forbidden", "rate_limited", "unavailable", "upstream_error", "upstream_timeout"],
	response: z.object({
		voices: z
			.array(z.object({ id: z.string(), label: z.string() }))
			.describe("Empty when the provider lists none: a voice id may still be typed."),
		defaultVoice: z.string().nullable(),
	}),
});

export const createSpeechEndpoint = defineEndpoint({
	...common,
	name: "createSpeech",
	method: "POST",
	path: "/api/v3/tools/speech",
	summary:
		"Text read aloud, as one audio file. Nothing is kept. The answer comes when the whole file is made: up to 5 minutes. Closing the request cancels it.",
	body: z.object({
		input: z.string().describe("The text; `GET /tools` gives the longest."),
		model: z.string().max(512).optional().describe("Absent: the default."),
		voice: z.string().max(200).optional().describe("Absent: the model's own default."),
		speed: z.number().min(0.25).max(4).default(1),
		format: z
			.enum(SPEECH_FORMAT_NAMES)
			.default("mp3")
			.describe("What is asked for; some models answer WAV whatever is asked: see the type."),
	}),
	maxBodyBytes: 262_144,
	response: z.undefined(),
	raw: {
		description: "The audio. Ranges are not served: the file is made anew by every call.",
		responseType: "audio/*",
		responseHeaders: {
			"Content-Disposition": "`attachment`, with a name whose extension is what came back.",
		},
	},
	errors: ["forbidden", "rate_limited", "unavailable", "upstream_error", "upstream_timeout"],
});

const storedResult = z
	.object({
		key: z.string(),
		text: z.string(),
		name: z.string(),
		pages: extractionFields.pages.optional(),
		type: extractionFields.type.optional(),
		documentReaderId: extractionFields.documentReaderId,
		pagesSelected: extractionFields.pagesSelected.optional(),
		wholeRead: extractionFields.wholeRead.optional(),
		pagesIgnored: extractionFields.pagesIgnored.optional(),
		unpaged: extractionFields.unpaged.optional(),
		readerFallback: extractionFields.readerFallback.optional(),
		model: transcriptFields.model.optional(),
		language: transcriptFields.language,
		durationSeconds: transcriptFields.durationSeconds,
	})
	.meta({ id: "StoredToolResult" });

const runDetail = z
	.object({
		run,
		result: storedResult
			.optional()
			.describe(
				"Absent when the stored text cannot be read. An extraction has the fields of `Extraction`, a transcript those of `Transcript`, as `run.tool` says."
			),
	})
	.meta({ id: "ToolRunDetail" });

export type ToolRunDetailItem = z.input<typeof runDetail>;

export const listToolRunsEndpoint = defineEndpoint({
	...common,
	name: "listToolRuns",
	method: "GET",
	path: "/api/v3/tools/runs",
	summary: "The user's history of one tool, newest first.",
	query: z.object({ tool: z.enum(["extraction", "transcription"]), ...pageQuery(20, 100) }),
	errors: ["invalid_cursor"],
	response: pageOf(run),
});

const runParams = z.object({ id: z.string() });

export const getToolRunEndpoint = defineEndpoint({
	...common,
	name: "getToolRun",
	method: "GET",
	path: "/api/v3/tools/runs/{id}",
	summary: "One history entry and a stored result of it, the latest unless `result` names one.",
	params: runParams,
	query: z.object({ result: z.string().max(64).optional().describe("A result's `key`.") }),
	errors: ["not_found"],
	response: runDetail,
});

export const deleteToolRunEndpoint = defineEndpoint({
	...common,
	name: "deleteToolRun",
	method: "DELETE",
	path: "/api/v3/tools/runs/{id}",
	summary: "Deletes a history entry with its file and every result.",
	params: runParams,
	status: 204,
	errors: ["not_found"],
	response: z.undefined(),
});

export const toolEndpoints: readonly Endpoint[] = [
	getToolsEndpoint,
	createExtractionEndpoint,
	createTranscriptEndpoint,
	listVoicesEndpoint,
	createSpeechEndpoint,
	listToolRunsEndpoint,
	getToolRunEndpoint,
	deleteToolRunEndpoint,
];
