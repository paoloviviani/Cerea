import type { ArtifactEdit, Message } from "$lib/types/Message";

/**
 * The hand edits saved in this page's lifetime, by the answer they follow. The conversation's
 * messages carry the same edits once the page reloads them; until then the registry reads them
 * from here (`withClientEdits`). An edit is never applied twice (its id is its identity).
 */
class ClientArtifactEdits {
	#byMessage = $state<Record<string, ArtifactEdit[]>>({});

	add(messageId: string, edit: ArtifactEdit): void {
		const list = this.#byMessage[messageId] ?? [];
		const at = list.findIndex((e) => e.id === edit.id);
		this.#byMessage[messageId] =
			at >= 0 ? list.map((e, i) => (i === at ? edit : e)) : [...list, edit];
	}

	/** The messages with this page's edits added to the ones they already hold. */
	merge<M extends Pick<Message, "id" | "artifactEdits">>(messages: M[]): M[] {
		return messages.map((message) => {
			const extra = this.#byMessage[message.id];
			if (!extra?.length) return message;
			const own = message.artifactEdits ?? [];
			const merged = [
				...own.map((e) => extra.find((x) => x.id === e.id) ?? e),
				...extra.filter((x) => !own.some((e) => e.id === x.id)),
			];
			return { ...message, artifactEdits: merged };
		});
	}
}

export const clientArtifactEdits = new ClientArtifactEdits();
