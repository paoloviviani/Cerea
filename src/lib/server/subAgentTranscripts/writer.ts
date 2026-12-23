/**
 * Writes a foreground sub-agent's transcript while it runs (`delegateTool.ts`). Every write is
 * queued in order and none can change, delay or fail the run: a storage failure is a warning.
 * A row is only ever inserted once, at the start and only for a conversation that is there, and
 * then updated without upsert, so a deleted conversation's row does not come back. The orphan
 * sweep (`knowledge/orphanSweep.ts`) removes one that slipped through anyway.
 */

import { ObjectId } from "mongodb";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { collections } from "#lib/server/database.ts";
import { logger } from "#lib/server/logger.ts";
import type { SubAgentStatus } from "#lib/types/MessageUpdate.ts";
import type { PausedNestedRun } from "#lib/types/SubAgentRun.ts";
import type { SubAgentTranscript, TranscriptEntry } from "#lib/types/SubAgentTranscript.ts";
import { buildEntries, capEntries, cleanText } from "./entries";

/** The longest a tool call waits for its transcript's last write before it returns. */
export const FINAL_WRITE_WAIT_MS = 1_500;

export interface TranscriptWriterInput {
	conversationId?: ObjectId;
	messageId?: string;
	uuid: string;
	title: string;
	model: string;
	preset?: "research";
	/** Cerea's own tools of the turn, by name. */
	builtins?: ReadonlySet<string>;
	/** The paused run being carried on: the row exists, and this is what it holds so far. */
	resumed?: PausedNestedRun;
}

export interface TranscriptWriter {
	/** Insert the row, with the brief the sub-agent starts from. */
	start(task: string): void;
	/** The thread after a round (`NestedAgentSpec.onThread`). */
	thread(thread: ChatCompletionMessageParam[]): void;
	/** The loop is about to stop and ask the person: what the round did so far. */
	paused(paused: PausedNestedRun): void;
	/** The last write, with the answer or why there is none. Waits for it, but not for long. */
	finish(status: SubAgentStatus, end?: { answer?: string; error?: string }): Promise<void>;
}

async function conversationExists(_id: ObjectId): Promise<boolean> {
	return (await collections.conversations.countDocuments({ _id }, { limit: 1 })) > 0;
}

export function createTranscriptWriter(input: TranscriptWriterInput): TranscriptWriter {
	const { conversationId, messageId, uuid, resumed } = input;
	let latest: ChatCompletionMessageParam[] = resumed
		? [...resumed.thread, ...resumed.round.done]
		: [];
	let chain: Promise<void> = Promise.resolve();
	let closed = false;

	const queue = (write: () => Promise<unknown>) => {
		chain = chain.then(async () => {
			try {
				await write();
			} catch (err) {
				logger.warn({ err: String(err), uuid }, "[sub-agent] could not keep the transcript");
			}
		});
	};

	/** Build now, from the thread as it is now; write in turn. */
	const update = (status: SubAgentStatus, last?: TranscriptEntry) => {
		if (!conversationId || !messageId) return;
		try {
			const built = buildEntries(latest, input.builtins);
			const capped = capEntries(last ? [...built, last] : built);
			queue(() =>
				collections.subAgentTranscripts.updateOne(
					{ conversationId, uuid },
					{
						$set: {
							status,
							entries: capped.entries,
							...(capped.truncated ? { truncated: true } : {}),
							updatedAt: new Date(),
						},
					}
				)
			);
		} catch (err) {
			logger.warn({ err: String(err), uuid }, "[sub-agent] could not keep the transcript");
		}
	};

	return {
		start(task) {
			latest = [{ role: "user", content: task }];
			if (!conversationId || !messageId) return;
			try {
				const now = new Date();
				const row: SubAgentTranscript = {
					_id: new ObjectId(),
					conversationId,
					messageId,
					uuid,
					title: cleanText(input.title, 200),
					model: input.model,
					...(input.preset ? { preset: input.preset } : {}),
					status: "running",
					entries: capEntries(buildEntries(latest, input.builtins)).entries,
					createdAt: now,
					updatedAt: now,
				};
				queue(async () => {
					// A chat can be deleted while its turn still works: its transcript must not come
					// back. Looked for again afterwards, for a delete that landed in between.
					if (!(await conversationExists(row.conversationId))) return;
					await collections.subAgentTranscripts.insertOne(row);
					if (!(await conversationExists(row.conversationId))) {
						await collections.subAgentTranscripts.deleteOne({ _id: row._id });
					}
				});
			} catch (err) {
				logger.warn({ err: String(err), uuid }, "[sub-agent] could not keep the transcript");
			}
		},
		thread(thread) {
			if (closed) return;
			// A resumed run first emits the stored thread, without what the paused round had done.
			latest =
				resumed && thread.length === resumed.thread.length
					? [...thread, ...resumed.round.done]
					: thread;
			update("running");
		},
		paused(paused) {
			if (closed) return;
			latest = [...paused.thread, ...paused.round.done];
			update("running");
		},
		async finish(status, end) {
			if (closed) return;
			closed = true;
			let last: TranscriptEntry | undefined;
			try {
				if (end?.answer) last = { kind: "wrote", text: cleanText(end.answer) };
				else if (end?.error) last = { kind: "note", text: cleanText(end.error), failed: true };
			} catch (err) {
				logger.warn({ err: String(err), uuid }, "[sub-agent] could not keep the transcript");
			}
			update(status, last);
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				chain,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, FINAL_WRITE_WAIT_MS);
				}),
			]);
			clearTimeout(timer);
		},
	};
}
