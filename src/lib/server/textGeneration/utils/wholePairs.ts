/**
 * A model's piece of text can end between the two halves of a surrogate pair. The turn's log keeps
 * each piece as a document of its own, and the database writes half a pair as U+FFFD, so the
 * character would be lost there: a first half is held until the second arrives.
 */
import {
	MessageReasoningUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "#lib/types/MessageUpdate.ts";

const endsInHalf = (text: string) => {
	const last = text.charCodeAt(text.length - 1);
	return last >= 0xd800 && last <= 0xdbff;
};

export async function* wholePairs(
	events: AsyncIterable<MessageUpdate>
): AsyncGenerator<MessageUpdate, undefined, undefined> {
	/** The half held back of the answer's text, and of the reasoning beside it. */
	const held = { text: "", reasoning: "" };
	const join = (kind: keyof typeof held, token: string) => {
		const all = held[kind] + token;
		held[kind] = endsInHalf(all) ? all.slice(-1) : "";
		return all.slice(0, all.length - held[kind].length);
	};
	for await (const event of events) {
		if (event.type === MessageUpdateType.Stream) {
			yield { ...event, token: join("text", event.token) };
		} else if (
			event.type === MessageUpdateType.Reasoning &&
			event.subtype === MessageReasoningUpdateType.Stream
		) {
			yield { ...event, token: join("reasoning", event.token) };
		} else {
			// No second half is coming once the answer is final.
			if (event.type === MessageUpdateType.FinalAnswer && held.text) {
				yield { type: MessageUpdateType.Stream, token: held.text };
				held.text = "";
			}
			yield event;
		}
	}
}
