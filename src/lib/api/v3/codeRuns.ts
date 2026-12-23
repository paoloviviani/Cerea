/**
 * An app's answer to Python it was asked to run (ADR 0169, section 9): the `codeExecution`
 * update `request` of a reply's stream, without `runner`, names the run.
 */
import { z } from "zod";
import { outcomeFieldsSchema } from "../../utils/execution/outcomeSchema.ts";
import { defineEndpoint } from "./define.ts";
import { MAX_OPEN_UPLOADS } from "./uploads.ts";

const uploadId = z.string().regex(/^[0-9a-f]{24}$/);

export const answerCodeRunEndpoint = defineEndpoint({
	name: "answerCodeRun",
	method: "POST",
	path: "/api/v3/conversations/{id}/code-runs/{executionId}",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Answer a code run the reply asked this app for. Upload the files the run made first (`/uploads`, with `purpose` `code_output`) and name them in `uploads`; name those you do not send in `notSent`. The same answer again succeeds.",
	params: z.object({ id: z.string(), executionId: z.string() }),
	body: outcomeFieldsSchema.omit({ files: true }).extend({
		uploads: z
			.array(uploadId)
			.max(MAX_OPEN_UPLOADS)
			.default([])
			.describe("Ids of the finished uploads of the files the run saved, each under its name."),
		notSent: z
			.array(z.object({ name: z.string().min(1).max(255), size: z.number().int().nonnegative() }))
			.max(200 - MAX_OPEN_UPLOADS)
			.default([])
			.describe("Files the run saved that are not uploaded, too large for one say."),
	}),
	maxBodyBytes: 15 * 1024 * 1024,
	response: z.object({
		messageId: z.string().describe("The reply that goes on."),
	}),
	errors: [
		"not_found",
		"already_answered",
		"no_longer_waiting",
		"conflict",
		"file_too_large",
		"gone",
		"unsupported_file_type",
	],
});
