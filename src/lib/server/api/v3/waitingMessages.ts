/** `/api/v3/conversations/{id}/waiting-messages` (ADR 0172), over `generation/waitingMessages.ts`. */
import type { z } from "zod";
import type {
	addWaitingMessageBodySchema,
	waitingMessageSchema,
} from "#lib/api/v3/waitingMessages.ts";
import { MAX_OPEN_UPLOADS } from "#lib/api/v3/uploads.ts";
import {
	addWaitingMessage,
	listWaitingMessages,
	withdrawWaitingMessage,
} from "#lib/server/generation/waitingMessages.ts";
import type { WaitingMessage } from "#lib/types/WaitingMessage.ts";
import { isV4Uuid } from "#lib/utils/tree/isV4Uuid.ts";
import { ownedConversationId } from "./owned.ts";
import { ApiProblem } from "./problem.ts";
import { isWebSession } from "./serialize/web.ts";

const invalid = (field: string, detail: string) =>
	new ApiProblem("invalid_request", detail, { fields: [`body.${field}`] });

const publish = (row: WaitingMessage) => ({
	id: row.id,
	waitsFor: row.waitsFor,
	...(row.text ? { text: row.text } : {}),
	uploads: row.uploads ?? [],
	files: row.files ?? [],
	...(row.dictated ? { dictated: true } : {}),
	createdAt: row.createdAt,
});

const published = (row: WaitingMessage): z.input<typeof waitingMessageSchema> => ({
	...publish(row),
	createdAt: row.createdAt.toISOString(),
	// A withdrawn row is never published: a repeat of it answers `gone`.
	state: row.state as Exclude<WaitingMessage["state"], "withdrawn">,
	...(row.state === "sending" ? { sentMessageId: row.messageId, replyId: row.replyId } : {}),
	...(row.state === "held" && row.refusal ? { refusal: row.refusal } : {}),
});

export async function listWaiting(locals: App.Locals, id: string) {
	const conversationId = await ownedConversationId(locals, id);
	return { items: (await listWaitingMessages(conversationId)).map(published) };
}

export async function addWaiting(
	locals: App.Locals,
	ip: string,
	id: string,
	body: z.output<typeof addWaitingMessageBodySchema>
) {
	const web = isWebSession(locals);
	const text = body.text?.replace(/\r\n/g, "\n") || undefined;
	const uploads = body.uploads ?? [];
	const files = (body.files ?? []).map(({ fileId, versionId }) => ({ fileId, versionId }));
	if (!isV4Uuid(body.messageId)) throw invalid("messageId", "messageId must be a version 4 UUID.");
	for (const [field, list] of Object.entries({ uploads, files })) {
		if (!web && list.length > MAX_OPEN_UPLOADS) {
			throw invalid(field, `A message takes at most ${MAX_OPEN_UPLOADS} ${field}.`);
		}
	}
	if (!text && !uploads.length && !files.length) {
		throw invalid("text", "A message needs text or a file.");
	}
	const conversationId = await ownedConversationId(locals, id);
	const row = await addWaitingMessage({ locals, ip }, conversationId, {
		id: body.messageId,
		waitsFor: body.waitsFor,
		text,
		uploads,
		files,
		...(body.dictated ? { dictated: true } : {}),
		...(body.timezone ? { timezone: body.timezone } : {}),
		...(body.location ? { location: body.location } : {}),
		abilities: [...new Set(body.abilities ?? [])].filter((a) => a === "python"),
	});
	return published(row);
}

export async function withdrawWaiting(
	locals: App.Locals,
	id: string,
	messageId: string,
	take?: string
) {
	const conversationId = await ownedConversationId(locals, id);
	return publish(await withdrawWaitingMessage(locals, conversationId, messageId, take));
}
