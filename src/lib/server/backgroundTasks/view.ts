/** A task as the side view reads it: its thread as a transcript, redacted and capped. */

import type { BackgroundTask, BackgroundTaskDetail } from "#lib/types/BackgroundTask.ts";
import { buildEntries, capEntries } from "#lib/server/subAgentTranscripts/entries.ts";
import { stripLoneSurrogates } from "#lib/server/textGeneration/utils/loneSurrogates.ts";
import { toView } from "./store";

const clip = (text: string, max: number) =>
	text.length > max ? `${stripLoneSurrogates(text.slice(0, max))}…` : text;

export function toDetail(task: BackgroundTask): BackgroundTaskDetail {
	return {
		...toView(task),
		thread: capEntries(buildEntries(task.thread ?? [], new Set(task.builtins))).entries,
		...(task.result ? { result: clip(task.result, 20_000) } : {}),
		...(task.error ? { error: task.error } : {}),
	};
}
