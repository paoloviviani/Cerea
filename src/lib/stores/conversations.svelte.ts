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
import { mergeHead } from "#lib/utils/mergeHead.ts";
import { listChats, type ChatPage } from "#lib/utils/chatApi.ts";

export const CONVERSATIONS_CONTEXT_KEY = "conversationsStore";

class ConversationsStore {
	#list = $state<ConvSidebar[]>([]);
	#titles = $state<Record<string, string>>({});
	#nextCursor = $state<string | null>();
	/** Not reactive: it only tells a read that the list moved on while it was out. */
	#revision = 0;

	get revision(): number {
		return this.#revision;
	}

	get list(): ConvSidebar[] {
		return this.#list;
	}

	/** Where the page after the listed one starts; null when there is none. */
	get nextCursor(): string | null | undefined {
		return this.#nextCursor;
	}

	/** Replace the entire list (called from layout when data.conversations changes). */
	init(conversations: ConvSidebar[], nextCursor?: string | null): void {
		this.#revision += 1;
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
		// Only a real change: a running chat's title is said again and again.
		const row = this.#list[idx];
		if (Object.entries(patch).some(([key, value]) => row[key as keyof ConvSidebar] !== value)) {
			this.#revision += 1;
		}
		this.#list[idx] = { ...this.#list[idx], ...patch };
	}

	/**
	 * Put a conversation in a project, or (undefined) back in the loose list.
	 * Replaces the array rather than patching an element: the sidebar list
	 * assigns its own copy of the prop once it pages, and only a new array
	 * reaches it.
	 */
	setProject(id: string, projectId: string | undefined): void {
		this.#revision += 1;
		this.#list = this.#list.map((c) => (String(c.id) === id ? { ...c, projectId } : c));
	}

	/**
	 * A project is gone: its chats leave the list, or (kept) lose the project. Always a new
	 * array, so a sidebar that paged its own copy starts over from this one.
	 */
	dropProject(projectId: string, keepChats: boolean): void {
		this.#revision += 1;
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
		this.#revision += 1;
		this.#list = this.#list.filter((c) => String(c.id) !== id);
	}

	/** Prepend a new conversation to the top of the list. */
	prepend(conv: ConvSidebar): void {
		this.#revision += 1;
		this.#list = [conv, ...this.#list];
	}

	/** The next page of the list, as the sidebar is scrolled down. */
	append(conversations: ConvSidebar[], nextCursor: string | null): void {
		this.#revision += 1;
		// A list that shifted between pages can hand back a chat already shown: one row per id.
		const seen = new Set(this.#list.map((c) => String(c.id)));
		this.#list = [...this.#list, ...conversations.filter((c) => !seen.has(String(c.id)))];
		this.#nextCursor = nextCursor;
	}

	/**
	 * Fold a fresh read of the top of the list into it. Rows paged in below what was read stay, so
	 * a sidebar scrolled down does not jump.
	 */
	follow(head: ChatPage): void {
		const merged = mergeHead(this.#list, this.#nextCursor, head);
		for (const chat of head.chats) {
			const id = String(chat.id);
			// The project branches prefer this title to their own row's.
			if (this.#titles[id] !== undefined && this.#titles[id] !== chat.title) {
				this.#titles = { ...this.#titles, [id]: chat.title };
			}
		}
		if (merged.rows !== this.#list) this.#list = merged.rows;
		this.#nextCursor = merged.nextCursor;
	}

	/** A title set here is out of date: whatever lists the chat next says what it is called. */
	forgetTitle(id: string): void {
		if (this.#titles[id] === undefined) return;
		this.#titles = Object.fromEntries(Object.entries(this.#titles).filter(([key]) => key !== id));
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
			this.#revision += 1;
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
