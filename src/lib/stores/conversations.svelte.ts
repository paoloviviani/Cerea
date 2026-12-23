/**
 * Client-owned conversations sidebar store.
 *
 * SSR safety: this module exports a factory function and context helpers
 * (createConversationsStore / useConversationsStore). The store instance is
 * held inside Svelte component context (keyed by CONVERSATIONS_CONTEXT_KEY)
 * and is therefore per-request on the server and per-layout on the client.
 * There is NO module-level mutable $state, so concurrent SSR requests do not
 * share data.
 *
 * Seeding strategy: +layout.svelte calls init() whenever data.conversations
 * reference changes. The store performs a last-write-wins merge from the
 * server — local optimistic mutations (delete/rename/title) are intentionally
 * overwritten on the next server resync. This is acceptable because:
 *   - delete/rename mutations are immediately visible and the server round-trip
 *     is fast (< 500 ms typical);
 *   - title updates from streaming are ephemeral until the store is next
 *     refreshed, which happens after generation completes.
 * If we wanted to preserve local mutations across resyncs we would need to
 * track "dirty" ids — the complexity is not justified at this stage.
 */

import { browser } from "$app/env";
import { getContext, setContext } from "svelte";
import type { ConvSidebar } from "#lib/types/ConvSidebar.ts";
import { listChats } from "#lib/utils/chatApi.ts";

export const CONVERSATIONS_CONTEXT_KEY = "conversationsStore";

class ConversationsStore {
	#list = $state<ConvSidebar[]>([]);
	#titles = $state<Record<string, string>>({});
	#nextCursor = $state<string | null>();

	get list(): ConvSidebar[] {
		return this.#list;
	}

	/** Where the page after the listed one starts; null when there is none. */
	get nextCursor(): string | null | undefined {
		return this.#nextCursor;
	}

	/** Replace the entire list (called from layout when data.conversations changes). */
	init(conversations: ConvSidebar[], nextCursor?: string | null): void {
		this.#list = conversations;
		this.#nextCursor = nextCursor;
	}

	/**
	 * Apply a partial patch to a single conversation by id.
	 * Silently ignores unknown ids (e.g. race between title update and delete).
	 */
	update(id: string, patch: Partial<Omit<ConvSidebar, "id">>): void {
		// Titles are kept for every id, listed or not: a project's chats are left
		// out of this list (they live under their project in the sidebar), so the
		// title a generation gives one must reach the project branch some other
		// way, or it shows "New Chat" until a reload.
		if (patch.title !== undefined) this.#titles = { ...this.#titles, [id]: patch.title };
		const idx = this.#list.findIndex((c) => String(c.id) === id);
		if (idx === -1) return;
		this.#list[idx] = { ...this.#list[idx], ...patch };
	}

	/**
	 * Put a conversation in a project, or (undefined) back in the loose list.
	 * Replaces the array rather than patching an element: the sidebar list
	 * assigns its own copy of the prop once it pages, and only a new array
	 * reaches it.
	 */
	setProject(id: string, projectId: string | undefined): void {
		this.#list = this.#list.map((c) => (String(c.id) === id ? { ...c, projectId } : c));
	}

	/**
	 * A project is gone: its chats leave the list, or (kept) lose the project. Always a new
	 * array, so a sidebar that paged its own copy starts over from this one.
	 */
	dropProject(projectId: string, keepChats: boolean): void {
		this.#list = keepChats
			? this.#list.map((c) => (c.projectId === projectId ? { ...c, projectId: undefined } : c))
			: this.#list.filter((c) => c.projectId !== projectId);
	}

	/** The latest title set for each conversation this session, by id. */
	get titles(): Readonly<Record<string, string>> {
		return this.#titles;
	}

	/** Remove a conversation by id (optimistic delete). */
	remove(id: string): void {
		this.#list = this.#list.filter((c) => String(c.id) !== id);
	}

	/** Prepend a new conversation to the top of the list. */
	prepend(conv: ConvSidebar): void {
		this.#list = [conv, ...this.#list];
	}

	/**
	 * Re-fetch the first page of chats and reconcile with the local list.
	 * Performs a last-write-wins replace so updatedAt ordering reflects the server.
	 * No-op on the server (browser guard).
	 */
	async refresh(): Promise<void> {
		if (!browser) return;
		try {
			const page = await listChats();
			this.#list = page.chats;
			this.#nextCursor = page.nextCursor;
		} catch (err) {
			// Non-fatal: keep the existing list rather than blanking the sidebar.
			console.error("[conversationsStore] refresh failed", err);
		}
	}
}

/** A store not registered anywhere: for a test that supplies the context itself. */
export function newConversationsStore(): ConversationsStore {
	return new ConversationsStore();
}

/** Call once in +layout.svelte to create and register the store in context. */
export function createConversationsStore(): ConversationsStore {
	const store = new ConversationsStore();
	setContext(CONVERSATIONS_CONTEXT_KEY, store);
	return store;
}

/** Call in any descendant component to access the store. */
export function useConversationsStore(): ConversationsStore {
	return getContext<ConversationsStore>(CONVERSATIONS_CONTEXT_KEY);
}
