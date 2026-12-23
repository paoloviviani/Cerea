/**
 * What only the web interface's own session gets, in the `web` object of a conversation, a
 * message, a file or an update: what its page keeps and the contract does not publish (stored
 * hashes, the values a redaction hid, internal records). An app's token never gets it.
 */
import { isDeepStrictEqual } from "node:util";
import type { Message, MessageFile } from "#lib/types/Message.ts";
import { MessageUpdateType } from "#lib/types/MessageUpdate.ts";

/**
 * Asks for the session the hook read from the cookie, or made where there is no sign-in: any other
 * way of calling the API gets nothing of this without being named here.
 */
export const isWebSession = (locals: App.Locals): boolean =>
	locals.webSession === true && !locals.appSignIn;

const some = (fields: Record<string, unknown>): Record<string, unknown> | undefined => {
	const set = Object.entries(fields).filter(([, value]) => value !== undefined);
	return set.length ? Object.fromEntries(set) : undefined;
};

/** The stored fields of an update that its published payload lacks or gives differently. */
export function webUpdate(
	stored: Record<string, unknown>,
	published: Record<string, unknown> | undefined,
	leftOut: readonly string[]
): Record<string, unknown> | undefined {
	return some(
		Object.fromEntries(
			Object.entries(stored).filter(
				([key, value]) => !leftOut.includes(key) && !isDeepStrictEqual(published?.[key], value)
			)
		)
	);
}

export function webFile(file: MessageFile): Record<string, unknown> | undefined {
	const { type, value, version, extracted, pageImages } = file;
	return some({ type, value, version, extracted, pageImages });
}

/** `unfinished`: the reply is still being written, so its stored previews are of use. */
export function webMessage(
	message: Message,
	deletedParts: Record<string, unknown> | undefined,
	unfinished: boolean
): Record<string, unknown> | undefined {
	const route = message.routerMetadata;
	const drafts = unfinished
		? message.updates?.filter(
				(update) =>
					update.type === MessageUpdateType.ArtifactDraft ||
					update.type === MessageUpdateType.ToolDraft
			)
		: undefined;
	return some({
		drafts: drafts?.length ? drafts : undefined,
		generationId: message.generationId,
		materializedSeq: message.materializedSeq,
		interrupted: message.interrupted,
		scheduledTurn: message.scheduledTurn,
		clientAbilities: message.clientAbilities,
		turnTagVersion: message.turnTagVersion,
		compaction: message.compaction,
		machineMessageId: message.machineMessageId,
		command: message.command,
		sentBy: message.sentBy,
		// Published as `route` only with a model.
		routerMetadata: route && !route.model ? route : undefined,
		redactionValues: message.stats?.redaction?.values,
		deletedParts,
	});
}
