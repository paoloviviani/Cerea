/** An app's answer to a code run, on the logic the web's answer route uses. */
import { createHash } from "node:crypto";
import type { ObjectId } from "mongodb";
import type { z } from "zod";
import type { answerCodeRunEndpoint } from "#lib/api/v3/codeRuns.ts";
import { findCodeRun, recordClientRun } from "#lib/server/codeExecution/answer.ts";
import {
	MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION,
	markStoredRefs,
	storeDeliverable,
} from "#lib/server/execution/deliverables.ts";
import { executionBackend } from "#lib/server/codeExecution/backend.ts";
import { confirmUploads, takeUploadBytes } from "#lib/server/uploads/userUploads.ts";
import type { ParkedCall, PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { OUTPUT_ROOT } from "#lib/utils/execution/protocol.ts";
import { ownedConversationId } from "./owned.ts";
import { ApiProblem } from "./problem.ts";
import { isWebSession } from "./serialize/web.ts";

type Answer = z.output<typeof answerCodeRunEndpoint.body>;

const answeredOtherwise = () =>
	new ApiProblem("already_answered", "This code run has another answer already.");
const notWaiting = () =>
	new ApiProblem("no_longer_waiting", "The reply is not waiting for this run any more.");

/** Why this run takes no answer, or undefined; a repeat of the recorded one is not refused. */
function refusal(run: ParkedCall, answerHash: string): ApiProblem | undefined {
	if (run.outcome) return run.answerHash === answerHash ? undefined : answeredOtherwise();
	return run.status === "waiting" ? undefined : notWaiting();
}

/** A file's name without what an upload's name may carry of a path. */
const baseName = (name: string) => {
	const last = name.split(/[/\\]/).pop();
	return last && last !== "." && last !== ".." ? last : "file";
};

/** One run's answers at a time in this process: a repeat waits and reads no file again. */
const answering = new Map<string, Promise<unknown>>();

async function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
	const turn = (answering.get(key) ?? Promise.resolve()).then(work, work);
	answering.set(key, turn);
	try {
		return await turn;
	} finally {
		if (answering.get(key) === turn) answering.delete(key);
	}
}

export async function answerCodeRun(
	locals: App.Locals,
	params: { id: string; executionId: string },
	body: Answer
): Promise<{ messageId: string }> {
	const conversationId = await ownedConversationId(locals, params.id);
	const { executionId } = params;
	return inTurn(`${conversationId}:${executionId}`, () =>
		record(locals, conversationId, executionId, body)
	);
}

async function record(
	locals: App.Locals,
	conversationId: ObjectId,
	executionId: string,
	body: Answer
): Promise<{ messageId: string }> {
	const run = await findCodeRun(conversationId, executionId);
	if (!run) throw new ApiProblem("not_found", "There is no such code run.");
	if (run.runner === "server") {
		throw new ApiProblem("conflict", "This run belongs to the server sandbox.");
	}

	const { uploads, notSent, web: claimed, ...fields } = body;
	const web = isWebSession(locals) ? claimed : undefined;
	// As it was before `notSent`, so that a repeat of an answer recorded then still matches.
	const answerHash = createHash("sha256")
		.update(
			JSON.stringify({
				...fields,
				uploads,
				...(notSent.length ? { notSent } : {}),
				...(web ? { web } : {}),
			})
		)
		.digest("hex");
	const userId = locals.user?._id;
	// Who the uploads belong to: the user, or the web's visitor where there is no sign-in.
	const owner = userId ?? (isWebSession(locals) ? locals.sessionId : undefined);
	if (uploads.length && !owner) {
		throw new ApiProblem("unauthenticated", "Sign in to send files.");
	}
	const claimKey = `code-run:${executionId}`;
	const done = async () => {
		// The first call may have stopped between recording the answer and keeping its uploads.
		if (owner && uploads.length) {
			await confirmUploads(owner, uploads, conversationId, claimKey);
		}
		return { messageId: run.messageId };
	};

	const refused = refusal(run, answerHash);
	if (refused) throw refused;
	if (run.outcome) return done();

	const taken =
		owner && uploads.length
			? await takeUploadBytes(
					owner,
					uploads,
					conversationId,
					claimKey,
					// What a conversation keeps of runs' files in all.
					MAX_DELIVERABLE_TOTAL_BYTES_PER_CONVERSATION,
					[undefined, "code_output"]
				)
			: undefined;
	let recorded = false;
	try {
		const fileRefs: PersistedDeliverableRef[] = [];
		const produced: { path: string; size: number }[] = [];
		for (const file of taken?.files ?? []) {
			const name = baseName(file.name);
			const bytes = await file.read();
			const stored = await storeDeliverable({
				conversationId,
				userId,
				name,
				mime: file.mime,
				bytes,
				messageId: run.messageId,
				current: true,
			});
			// Over a limit: recorded as produced and not kept, as the web does.
			fileRefs.push(
				stored.ok
					? { ...stored.ref, uploaded: true }
					: {
							name,
							size: bytes.byteLength,
							sha256: createHash("sha256").update(bytes).digest("hex"),
							uploaded: false,
						}
			);
			produced.push({ path: `${OUTPUT_ROOT}/${name}`, size: bytes.byteLength });
		}
		for (const { size, ...file } of notSent) {
			const name = baseName(file.name);
			// No bytes to name it by: a stand-in no stored file has, its own so that cards stay apart.
			const sha256 = createHash("sha256")
				.update(JSON.stringify(["not sent", executionId, name, size]))
				.digest("hex");
			fileRefs.push({ name, size, sha256, uploaded: false });
			produced.push({ path: `${OUTPUT_ROOT}/${name}`, size });
		}
		if (web) {
			fileRefs.push(...(await markStoredRefs(conversationId, web.fileRefs)));
			produced.push(...web.files);
		}
		const result = await recordClientRun({
			conversationId,
			executionId,
			answerHash,
			outcome: {
				...fields,
				files: produced,
				...(fileRefs.length ? { fileRefs } : {}),
			},
		});
		if (!result.ok) {
			// Another call got there first: the same answer is a success all the same.
			const now = await findCodeRun(conversationId, executionId);
			if (!now || now.answerHash !== answerHash) {
				throw (now && refusal(now, answerHash)) ?? notWaiting();
			}
		}
		recorded = true;
		await taken?.confirm();
		return { messageId: run.messageId };
	} finally {
		if (!recorded) await taken?.release();
	}
}

export async function pauseCodeRun(
	locals: App.Locals,
	params: { id: string; executionId: string }
): Promise<{ resumeAt: Date }> {
	const conversationId = await ownedConversationId(locals, params.id);
	const backend = executionBackend();
	const run = await findCodeRun(conversationId, params.executionId);
	if (!backend.supportsPause || !run) {
		throw new ApiProblem("not_found", "There is no such code run.");
	}
	// A server-sandbox run is paced by the server alone: a client must not stretch its deadline.
	if (run.runner === "server") {
		throw new ApiProblem("conflict", "This run belongs to the server sandbox.");
	}
	const result = await backend.pause(conversationId, params.executionId);
	if (!result.ok) throw notWaiting();
	return { resumeAt: result.resumeAt };
}
