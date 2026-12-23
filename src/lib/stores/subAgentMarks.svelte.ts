/**
 * The helpers the owner archived or deleted in the open conversation, by the uuid of their call.
 * Set from the conversation's load data and by the actions themselves; the list in In this chat
 * leaves them out, and a deleted one's card says its transcript is gone.
 */
class SubAgentMarksStore {
	#archived = $state<ReadonlySet<string>>(new Set());
	#deleted = $state<ReadonlySet<string>>(new Set());

	set(archived?: readonly string[], deleted?: readonly string[]): void {
		this.#archived = new Set(archived ?? []);
		this.#deleted = new Set(deleted ?? []);
	}

	isArchived(uuid: string): boolean {
		return this.#archived.has(uuid);
	}

	isDeleted(uuid: string): boolean {
		return this.#deleted.has(uuid);
	}

	markArchived(uuid: string, archived: boolean): void {
		const next = new Set(this.#archived);
		if (archived) next.add(uuid);
		else next.delete(uuid);
		this.#archived = next;
	}

	markDeleted(uuid: string): void {
		this.#deleted = new Set([...this.#deleted, uuid]);
		this.markArchived(uuid, false);
	}
}

export const subAgentMarks = new SubAgentMarksStore();
