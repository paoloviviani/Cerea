<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import type { ArtifactEdit } from "$lib/types/Message";
	import type { MarkdownEditor } from "$lib/utils/markdownEditor";
	import EosIconsLoading from "~icons/eos-icons/loading";

	/**
	 * The Markdown editor in the artifact pane (native documents, C273): Milkdown Crepe in place, a
	 * fixed toolbar on top, the slash menu in the text. It is one editing session: the first save
	 * makes a `user` version and later saves of the session change that version. While the
	 * assistant's turn holds the document the editor saves, goes read-only and says so; when the
	 * turn ends the parent opens a new session on the result (`onreopen`).
	 */
	interface Props {
		conversationId: string;
		identifier: string;
		/** The answer the edited version belongs to (where the edit is recorded). */
		messageId: string;
		/** The version number the session opens on. */
		baseVersion: number;
		content: string;
		/** The assistant's turn is running: a lock is released only once it has ended. */
		loading?: boolean;
		onclose: () => void;
		onsaved: (messageId: string, edit: ArtifactEdit) => void;
		/** The assistant is done with the document: open the editor again on the result. */
		onreopen: () => void;
	}

	let {
		conversationId,
		identifier,
		messageId,
		baseVersion,
		content,
		loading = false,
		onclose,
		onsaved,
		onreopen,
	}: Props = $props();

	const key = crypto.randomUUID();
	const url = $derived(`${base}/conversation/${conversationId}/artifact-edit`);
	let host = $state<HTMLDivElement>();
	let editor: MarkdownEditor | undefined;
	let status = $state<"loading" | "ready" | "failed">("loading");
	let locked = $state(false);
	let released = $state(false);
	let saving = $state(false);
	let note = $state<"conflict" | "save-failed" | null>(null);
	let askDiscard = $state(false);
	let baseline = "";
	let dirty = $state(false);
	let destroyed = false;
	let beatTimer: ReturnType<typeof setInterval> | undefined;

	async function post(body: Record<string, unknown>, keepalive = false) {
		return fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier, key, ...body }),
			keepalive,
		});
	}

	function labels() {
		return {
			placeholder: m["chat.panel.edit.placeholder"](),
			paragraph: m["chat.panel.edit.paragraph"](),
			heading: (level: number) => m["chat.panel.edit.heading"]({ level }),
			text: m["chat.panel.edit.text"](),
			quote: m["chat.panel.edit.quote"](),
			divider: m["chat.panel.edit.divider"](),
			lists: m["chat.panel.edit.lists"](),
			bulletList: m["chat.panel.edit.bullet_list"](),
			orderedList: m["chat.panel.edit.ordered_list"](),
			taskList: m["chat.panel.edit.task_list"](),
			advanced: m["chat.panel.edit.advanced"](),
			codeBlock: m["chat.panel.edit.code_block"](),
			table: m["chat.panel.edit.table"](),
			image: m["chat.panel.edit.image"](),
			math: m["chat.panel.edit.math"](),
			bold: m["chat.panel.edit.bold"](),
			italic: m["chat.panel.edit.italic"](),
			strikethrough: m["chat.panel.edit.strikethrough"](),
			code: m["chat.panel.edit.code"](),
			link: m["chat.panel.edit.link"](),
			linkConfirm: m["chat.panel.edit.link_confirm"](),
			linkPlaceholder: m["chat.panel.edit.link_placeholder"](),
		};
	}

	/** Names the fixed toolbar's icon buttons (Crepe gives them no text), in the order it draws them. */
	function nameToolbar(root: HTMLElement) {
		const names = [
			m["chat.panel.edit.bold"](),
			m["chat.panel.edit.italic"](),
			m["chat.panel.edit.strikethrough"](),
			m["chat.panel.edit.code"](),
			m["chat.panel.edit.bullet_list"](),
			m["chat.panel.edit.ordered_list"](),
			m["chat.panel.edit.task_list"](),
			m["chat.panel.edit.link"](),
			m["chat.panel.edit.image"](),
			m["chat.panel.edit.table"](),
			m["chat.panel.edit.code_block"](),
			m["chat.panel.edit.math"](),
			m["chat.panel.edit.quote"](),
			m["chat.panel.edit.divider"](),
		];
		root.querySelectorAll<HTMLElement>(".milkdown-top-bar .top-bar-item").forEach((button, i) => {
			if (names[i] && button.getAttribute("aria-label") !== names[i]) {
				button.setAttribute("aria-label", names[i]);
				button.setAttribute("title", names[i]);
			}
		});
	}

	onMount(() => {
		void (async () => {
			try {
				const { createMarkdownEditor } = await import("$lib/utils/markdownEditor");
				if (destroyed || !host) return;
				const made = await createMarkdownEditor(host, content, labels());
				if (destroyed) {
					await made.destroy();
					return;
				}
				editor = made;
				baseline = made.getMarkdown();
				made.onChange((md) => {
					dirty = md !== baseline;
				});
				if (host) nameToolbar(host);
				for (const delay of [200, 800, 2000]) setTimeout(() => host && nameToolbar(host), delay);
				status = "ready";
				void post({ action: "beat" });
				beatTimer = setInterval(() => void beat(), 1500);
			} catch {
				status = "failed";
			}
		})();
		window.addEventListener("beforeunload", onBeforeUnload);
	});

	function onBeforeUnload(event: BeforeUnloadEvent) {
		if (dirty && !locked) event.preventDefault();
	}

	async function beat() {
		if (destroyed || saving) return;
		try {
			const res = await post({ action: "beat" });
			if (!res.ok) return;
			const state = (await res.json()) as { locked: boolean };
			if (state.locked && !locked) await onLock();
			else if (!state.locked && locked) released = true;
		} catch {
			// The next beat tries again.
		}
	}

	/** The assistant's turn holds the document: say what you have, then stop. */
	async function onLock() {
		locked = true;
		editor?.setReadonly(true);
		try {
			if (dirty) {
				const res = await save(true);
				if (!res) await post({ action: "ack" });
			} else {
				await post({ action: "ack" });
			}
		} catch {
			await post({ action: "ack" }).catch(() => undefined);
		}
	}

	/** Saves the document as this session's version. Returns the edit, or null when nothing changed or it failed. */
	async function save(beforeAssistant = false): Promise<ArtifactEdit | null> {
		if (!editor) return null;
		const markdown = editor.getMarkdown();
		if (markdown === baseline && !dirty) return null;
		const res = await post({
			action: "save",
			messageId,
			baseVersion,
			content: markdown,
			...(beforeAssistant ? { beforeAssistant: true } : {}),
		});
		if (res.status === 409) {
			note = "conflict";
			return null;
		}
		if (!res.ok) {
			note = "save-failed";
			return null;
		}
		const body = (await res.json()) as { unchanged: boolean; edit: ArtifactEdit };
		if (body.unchanged) return null;
		baseline = markdown;
		dirty = false;
		onsaved(messageId, body.edit);
		return body.edit;
	}

	async function done() {
		if (saving || locked) return;
		saving = true;
		note = null;
		try {
			if (dirty) {
				const edit = await save();
				if (!edit && note) return;
			}
			await finish();
		} catch {
			note = "save-failed";
		} finally {
			saving = false;
		}
	}

	async function finish() {
		clearInterval(beatTimer);
		await post({ action: "close" }).catch(() => undefined);
		onclose();
	}

	function cancel() {
		if (dirty && !locked) askDiscard = true;
		else void finish();
	}

	// Back to the document when the assistant has finished and the answer is in.
	// The turn ran in this window (it saw `loading`), or in another window or device of the user.
	// This page then has not seen the answer: the editor stays read-only and says to reload.
	let sawTurn = false;
	let elsewhere = $state(false);
	$effect(() => {
		if (locked && loading) sawTurn = true;
	});
	$effect(() => {
		if (released && !loading) {
			clearInterval(beatTimer);
			void post({ action: "close" }).catch(() => undefined);
			if (sawTurn) onreopen();
			else elsewhere = true;
		}
	});

	onDestroy(() => {
		destroyed = true;
		clearInterval(beatTimer);
		window.removeEventListener("beforeunload", onBeforeUnload);
		// Leaving with unsaved words (another document, the pane closed) keeps them as the session's version.
		if (editor && dirty && !locked && !released) {
			void post(
				{ action: "save", messageId, baseVersion, content: editor.getMarkdown() },
				true
			).catch(() => undefined);
		} else {
			void post({ action: "close" }, true).catch(() => undefined);
		}
		void editor?.destroy();
	});
</script>

<div
	class="cerea-md flex h-full min-h-0 flex-col"
	data-testid="artifact-editor"
	data-state={locked ? "locked" : status}
>
	<div
		class="flex flex-none items-center gap-2 border-b border-gray-100 px-3 py-1.5 dark:border-gray-800"
	>
		{#if elsewhere}
			<p
				class="min-w-0 flex-1 text-xs text-gray-600 dark:text-gray-300"
				data-testid="artifact-editor-elsewhere"
				role="status"
			>
				{m["chat.panel.edit.other_window"]()}
			</p>
			<button
				type="button"
				class="btn rounded-md px-2.5 py-1 text-xs hover:bg-gray-100 dark:hover:bg-gray-800"
				onclick={() => onclose()}
			>
				{m["chat.panel.edit.close"]()}
			</button>
		{:else if locked}
			<p
				class="min-w-0 flex-1 text-xs text-gray-600 dark:text-gray-300"
				data-testid="artifact-editor-locked"
				role="status"
			>
				{m["chat.panel.edit.locked"]()}
			</p>
		{:else if askDiscard}
			<p class="min-w-0 flex-1 text-xs text-gray-700 dark:text-gray-200">
				{m["chat.panel.edit.discard"]()}
			</p>
			<button
				type="button"
				class="btn rounded-md px-2 py-1 text-xs hover:bg-gray-100 dark:hover:bg-gray-800"
				onclick={() => (askDiscard = false)}
			>
				{m["chat.panel.edit.keep_editing"]()}
			</button>
			<button
				type="button"
				class="btn rounded-md px-2 py-1 text-xs text-red-600 hover:bg-gray-100 dark:text-red-400 dark:hover:bg-gray-800"
				data-testid="artifact-editor-discard"
				onclick={() => void finish()}
			>
				{m["chat.panel.edit.discard_yes"]()}
			</button>
		{:else}
			<p class="min-w-0 flex-1 truncate text-xs text-gray-500 dark:text-gray-400" role="status">
				{#if note === "conflict"}{m["chat.panel.edit.conflict"]()}
				{:else if note === "save-failed"}{m["chat.panel.edit.failed"]()}
				{:else if status === "loading"}{m["chat.panel.edit.loading"]()}
				{:else if status === "failed"}{m["chat.panel.edit.load_failed"]()}
				{:else if saving}{m["chat.panel.edit.saving"]()}{/if}
			</p>
			<button
				type="button"
				class="btn rounded-md px-2.5 py-1 text-xs hover:bg-gray-100 dark:hover:bg-gray-800"
				data-testid="artifact-editor-cancel"
				onclick={cancel}
			>
				{m["chat.panel.edit.cancel"]()}
			</button>
			<button
				type="button"
				class="btn rounded-md bg-gray-900 px-2.5 py-1 text-xs text-white hover:bg-gray-700 disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-300"
				data-testid="artifact-editor-done"
				disabled={status !== "ready" || saving}
				onclick={() => void done()}
			>
				{m["chat.panel.edit.done"]()}
			</button>
		{/if}
	</div>
	<div class="relative min-h-0 flex-1 overflow-y-auto">
		{#if status === "loading"}
			<div class="absolute inset-0 flex items-center justify-center text-gray-400">
				<EosIconsLoading class="text-xl" />
			</div>
		{/if}
		<div bind:this={host} class="h-full"></div>
	</div>
</div>
