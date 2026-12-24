/** What only `/api/v3/tools` needs: the file from an upload or the history, and its refusals. */
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { z } from "zod";
import {
	claimToolResult,
	getToolRun,
	listToolRuns,
	readToolRunResult,
	toView,
} from "#lib/server/tools/runs.ts";
import {
	GONE_ENTRY,
	storedSource,
	type RunOutcome,
	type ToolSource,
} from "#lib/server/tools/source.ts";
import { takeUploadBytes } from "#lib/server/uploads/userUploads.ts";
import type { ToolRunItem } from "#lib/api/v3/tools.ts";
import type { ToolRun, ToolRunKind, ToolRunView } from "#lib/types/ToolRun.ts";
import type { ErrorCode } from "#lib/api/v3/problem.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { ApiProblem } from "./problem.ts";

/** Extractions and transcriptions of one user at once: each holds its whole file in memory. */
const MAX_RUNS_AT_ONCE = 3;
const running = new Map<string, number>();

/** Does `act` once `signal` aborts, or now if it has; the answer stops listening. */
function onAbort(signal: AbortSignal | undefined, act: () => void): () => void {
	if (signal?.aborted) act();
	else signal?.addEventListener("abort", act, { once: true });
	return () => signal?.removeEventListener("abort", act);
}

/** A run whose request was aborted no longer counts, though the reading below goes on. */
async function counted<T>(
	userId: ObjectId,
	signal: AbortSignal | undefined,
	work: () => Promise<T>
): Promise<T> {
	const user = userId.toString();
	const count = running.get(user) ?? 0;
	if (count >= MAX_RUNS_AT_ONCE) {
		throw new ApiProblem("rate_limited", "Wait for a file to be read, then send the next one.", {
			headers: { "retry-after": "10" },
		});
	}
	running.set(user, count + 1);
	let held = true;
	const leave = () => {
		if (!held) return;
		held = false;
		const left = (running.get(user) ?? 1) - 1;
		if (left) running.set(user, left);
		else running.delete(user);
	};
	const unlisten = onAbort(signal, leave);
	try {
		return await work();
	} finally {
		unlisten();
		leave();
	}
}

/** The uploads each tool takes: a message's, and for a transcript a recording. */
const PURPOSES = {
	extraction: [undefined],
	transcription: [undefined, "recording"],
} as const;

/** An error sentence that quotes the gateway or provider is not passed on to an app. */
export const UPSTREAM_FAILED = "The model could not do this. Try again, or pick another one.";

/** The code for a model's refusal or failure, from its status. */
export function upstreamCode(status: number, kind: string): ErrorCode {
	if (kind === "no-reader" || kind === "no-model" || kind === "no-credential") return "unavailable";
	if (status === 403) return "forbidden";
	if (status === 413) return "file_too_large";
	if (status === 415) return "unsupported_file_type";
	// The file itself: a page it does not have, or nothing to read in it.
	if (status === 422) return "invalid_request";
	if (status === 429) return "rate_limited";
	if (status === 504) return "upstream_timeout";
	return "upstream_error";
}

const position = z.object({ before: z.string().regex(/^[0-9a-f]{24}$/) });

/** A page of the history: the list route's, and the web's first one, whose cursor the route takes. */
export async function toolRunPage(
	userId: ObjectId,
	tool: ToolRunKind,
	query: { cursor?: string; limit?: number } = {}
) {
	const list = `tool-runs:${tool}`;
	const before = query.cursor ? decodeCursor(list, position, query.cursor).before : undefined;
	const { runs, hasMore } = await listToolRuns(userId, tool, { before, limit: query.limit });
	const last = runs.at(-1);
	return {
		runs,
		nextCursor: hasMore && last ? encodeCursor(list, position, { before: last.id }) : null,
	};
}

/** `web`: the web interface's own session, which is shown what the gateway said. */
function refusalOf(outcome: Extract<RunOutcome, { ok: false }>, web: boolean): ApiProblem {
	const { status, error, kind, field, gatewayText, withheld } = outcome;
	if (field) return new ApiProblem("invalid_request", error, { fields: [`body.${field}`] });
	const detail = gatewayText && !web ? UPSTREAM_FAILED : error;
	if (withheld) return new ApiProblem("file_withheld", detail);
	return new ApiProblem(upstreamCode(status, kind), detail);
}

/** A document reader's id, under the name the rest of the API gives it. */
export const wireReader = (reader: string | undefined) =>
	reader ? { documentReaderId: reader } : {};

export function runItem(view: ToolRunView): ToolRunItem {
	const { mime, ...rest } = view;
	return { ...rest, type: mime };
}

export const entryItem = (run: ToolRun) => runItem(toView(run));

/**
 * Runs a tool on the file a call names, and answers its result in the wire's names. An upload's
 * history entry takes the upload's id, so that the same call again finds the entry instead of
 * being billed again; the upload is held meanwhile, and freed if nothing was kept. On an entry, the
 * result being made is held the same way, by `resultKeyOf`.
 */
export async function runTool(
	userId: ObjectId,
	tool: ToolRunKind,
	named: { uploadId?: string; runId?: string },
	web: boolean,
	maxBytes: number,
	resultKeyOf: () => Promise<string | null>,
	run: (source: ToolSource, newId?: ObjectId) => Promise<RunOutcome>,
	/** Aborted when the caller gives the run up: it then frees its place and its claim. */
	signal?: AbortSignal
) {
	const { uploadId, runId } = named;
	if (Boolean(uploadId) === Boolean(runId)) {
		throw new ApiProblem("invalid_request", "Name a file: `uploadId` or `runId`, one of them.", {
			fields: ["body.uploadId", "body.runId"],
		});
	}
	const answer = async (source: ToolSource, newId?: ObjectId) => {
		const outcome = await run(source, newId);
		if (!outcome.ok) throw refusalOf(outcome, web);
		const {
			filename,
			mime,
			run: view,
			reader,
			...value
		} = outcome.value as {
			reader?: string;
			filename: string;
			mime?: string;
			run: ToolRunView | null;
		};
		return {
			...value,
			...wireReader(reader),
			name: filename,
			...(mime ? { type: mime } : {}),
			...(view ? { run: runItem(view) } : {}),
		};
	};

	const earlier = runId ?? uploadId ?? "";
	const entry = await getToolRun(userId, earlier, tool);
	if (entry) {
		const key = await resultKeyOf();
		// A stored result costs nothing to answer: only making one is held.
		const made = key ? await readToolRunResult(entry, key) : null;
		const free = key && !made ? await claimToolResult(entry, key) : undefined;
		if (free === null) throw new ApiProblem("conflict", "This is already being done.");
		const unlisten = free ? onAbort(signal, () => void free()) : undefined;
		try {
			// Read once the claim is held, so that a result made just before is seen.
			const read = async () => {
				const stored = await storedSource(userId, earlier, tool);
				return stored ? { value: await answer(stored) } : undefined;
			};
			const done = made ? await read() : await counted(userId, signal, read);
			if (done) return done.value;
		} finally {
			unlisten?.();
			await free?.();
		}
	}
	if (runId) throw new ApiProblem("not_found", GONE_ENTRY);
	if (await getToolRun(userId, earlier)) {
		throw new ApiProblem("conflict", "This upload was already used.");
	}

	// A claim of this call's own: a second call at the same time is refused, not billed.
	const taken = await takeUploadBytes(
		userId,
		[earlier],
		userId,
		`tool:${tool}:${randomUUID()}`,
		maxBytes,
		PURPOSES[tool]
	);
	try {
		const [file] = taken.files;
		const value = await counted(userId, signal, async () =>
			answer({ run: null, bytes: await file.read(), name: file.name }, new ObjectId(earlier))
		);
		// Nothing kept: the upload stays, to be sent again.
		await ("run" in value ? taken.confirm() : taken.release());
		return value;
	} catch (err) {
		await taken.release();
		throw err;
	}
}
