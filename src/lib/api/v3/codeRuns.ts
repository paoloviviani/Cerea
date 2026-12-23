/**
 * An app's answer to Python it was asked to run (ADR 0169, section 9): the `codeExecution`
 * update `request` of a reply's stream, without `runner`, names the run.
 */
import { z } from "zod";
import { fileRefsSchema, outcomeFieldsSchema } from "../../utils/execution/outcomeSchema.ts";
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
		web: z
			.object({ files: outcomeFieldsSchema.shape.files, fileRefs: fileRefsSchema.default([]) })
			.optional()
			.describe(
				"Only for the web interface's own session, ignored from an app: the run's files by their paths, and those it stored by hash. No part of the contract."
			),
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

/** The app holding a run goes to the background, or is back and starting the run again. */
export const pauseCodeRunEndpoint = defineEndpoint({
	name: "pauseCodeRun",
	method: "POST",
	path: "/api/v3/conversations/{id}/code-runs/{executionId}/paused",
	area: "conversations",
	access: "user",
	recentSignIn: false,
	summary:
		"Say that the run this app was asked for is paused (the app left the screen) or starting again (it is back): the reply then waits longer for the answer, never shorter. `not_found` also where the server never waits longer.",
	params: z.object({ id: z.string(), executionId: z.string() }),
	response: z.object({ resumeAt: z.string().describe("Until when the reply now waits.") }),
	errors: ["not_found", "conflict", "no_longer_waiting"],
});
