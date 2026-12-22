/**
 * The one way a stored update becomes a published one. What leaves is what the contract's schema
 * of that kind names: stored hashes, replay data for the model and the text a final answer repeats
 * are dropped, and marks inside text never go out here (the text is in the message's parts).
 */
import { updateSchemas, type Update, type UpdateKind } from "#lib/api/v3/events.ts";
import { logger } from "#lib/server/logger.ts";
import {
	MessageCodeExecutionUpdateType,
	MessageElicitationUpdateType,
	MessageReasoningUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";
import type { PersistedDeliverableRef } from "#lib/types/ParkedCall.ts";
import { thinkTagPattern } from "#lib/utils/thinkTags.ts";
import type { FileRefs } from "./files.ts";

/** Holds what a tool was given or answered: passed as it is, nulls included. */
const FREE_FORM = new Set(["parameters", "args", "outputs", "content", "browse", "fields"]);

/** Stored updates hold `null` where a field was `undefined` when written. */
function withoutNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutNulls);
	if (!value || typeof value !== "object" || value instanceof Date) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, child]) => child !== null && child !== undefined)
			.map(([key, child]) => [key, FREE_FORM.has(key) ? child : withoutNulls(child)])
	);
}

/** What the update is about. */
export function updateId(update: MessageUpdate): string {
	switch (update.type) {
		case MessageUpdateType.Tool:
		case MessageUpdateType.Plan:
		case MessageUpdateType.SubAgent:
		case MessageUpdateType.Browse:
		case MessageUpdateType.Memory:
			return update.uuid;
		case MessageUpdateType.Elicitation:
			return update.subtype === MessageElicitationUpdateType.Request
				? update.request?.elicitationId
				: update.elicitationId;
		case MessageUpdateType.CodeExecution:
			return update.subtype === MessageCodeExecutionUpdateType.Outputs
				? update.runKey
				: update.executionId;
		case MessageUpdateType.BackgroundTask:
			return update.taskId;
		case MessageUpdateType.AgentSession:
			return update.sessionId;
		case MessageUpdateType.ArtifactDraft:
		case MessageUpdateType.ToolDraft:
			return update.toolCallId;
		case MessageUpdateType.File:
			return update.name;
		default:
			return update.type;
	}
}

async function producedFiles(files: FileRefs, refs: PersistedDeliverableRef[] | undefined) {
	if (!refs) return undefined;
	return Promise.all(
		refs.map(async (ref) => ({
			...ref,
			...(await files.produced(ref.name, ref.sha256)),
		}))
	);
}

/** Null for what is not published: keep-alives, text (it is parts) and unknown kinds. */
export async function publishUpdate(
	update: MessageUpdate,
	afterPart: number,
	files: FileRefs
): Promise<Update | null> {
	if (update.type === MessageUpdateType.Stream) return null;
	if (
		update.type === MessageUpdateType.Reasoning &&
		update.subtype === MessageReasoningUpdateType.Stream
	) {
		return null;
	}
	if (update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.KeepAlive) {
		return null;
	}

	let source: object = update;
	if (update.type === MessageUpdateType.Title) {
		// The stored title has the think marks a reasoning model leaves in it removed too.
		source = { ...update, title: update.title.replace(thinkTagPattern("gi"), "").trim() };
	} else if (update.type === MessageUpdateType.File) {
		source = { ...update, ...(await files.produced(update.name, update.sha)) };
	} else if (
		update.type === MessageUpdateType.CodeExecution &&
		update.subtype !== MessageCodeExecutionUpdateType.Request
	) {
		source = { ...update, files: await producedFiles(files, update.files) };
	}

	const schema = updateSchemas[update.type as UpdateKind];
	const parsed = schema?.safeParse(
		withoutNulls({ ...source, id: updateId(update), afterPart }) as object
	);
	if (!parsed?.success) {
		// Field paths only, never content.
		logger.warn(
			{
				type: update.type,
				issues: parsed?.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.code}`),
			},
			"api: a stored update is off contract"
		);
		return null;
	}
	return parsed.data as Update;
}
