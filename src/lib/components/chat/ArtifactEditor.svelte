<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import type { ArtifactEdit } from "$lib/types/Message";
	import type { ImageProblem, MarkdownEditor } from "$lib/utils/markdownEditor";
	import { fileUrl, parseFileRef } from "$lib/utils/documentFiles";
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
		/**
		 * The assistant's turn ran in another window: fetch the conversation so this window has its
		 * answer before the document opens again.
		 */
		onrefresh?: () => Promise<void>;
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
		onrefresh,
	}: Props = $props();

	const key = crypto.randomUUID();
	const url = $derived(`${base}/conversation/${conversationId}/artifact-edit`);
	let host = $state<HTMLDivElement>();
	let editor: MarkdownEditor | undefined;
	let status = $state<"loading" | "ready" | "failed">("loading");
	let locked = $state(false);
	let released = $state(false);
	let saving = $state(false);
	let note = $state<"conflict" | "save-failed" | ImageProblem | null>(null);
	let reopening = $state(false);
	let askDiscard = $state(false);
	let baseline = "";
	let destroyed = false;
	// Every decision asks the document itself (the editor reports changes only after a short pause).
	const isDirty = () => !!editor && editor.getMarkdown() !== baseline;
	let beatTimer: ReturnType<typeof setInterval> | undefined;

	async function post(body: Record<string, unknown>, keepalive = false) {
		return fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ identifier, key, ...body }),
			keepalive,
		});
	}

	/** A picture added by hand: stored as a file of the chat, the document holds its reference. */
	async function uploadImage(file: File): Promise<string> {
		const form = new FormData();
		form.append("file", file);
		const res = await fetch(`${url}/image`, { method: "POST", body: form });
		if (res.status === 413) {
			note = "too_large";
			throw new Error("too large");
		}
		if (res.status === 415) {
			note = "unsupported";
			throw new Error("unsupported");
		}
		if (!res.ok) throw new Error(String(res.status));
		return ((await res.json()) as { ref: string }).ref;
	}

	function showImage(reference: string): string {
		const sha = parseFileRef(reference);
		return sha ? fileUrl(base, conversationId, sha) : reference;
	}

	function labels() {
		return {
			toolbar: m["chat.panel.edit.toolbar"](),
			imageUpload: m["chat.panel.edit.image_upload"](),
			imagePlaceholder: m["chat.panel.edit.image_placeholder"](),
			imageCaption: m["chat.panel.edit.image_caption"](),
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

	onMount(() => {
		void (async () => {
			try {
				const { createMarkdownEditor } = await import("$lib/utils/markdownEditor");
				if (destroyed || !host) return;
				const made = await createMarkdownEditor(host, content, labels(), {
					uploadImage,
					showImage,
					onImageProblem: (problem) => (note = problem),
				});
				if (destroyed) {
					await made.destroy();
					return;
				}
				editor = made;
				baseline = made.getMarkdown();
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
		if (isDirty() && !locked) event.preventDefault();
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
			if (isDirty()) {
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
		if (markdown === baseline) return null;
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
		onsaved(messageId, body.edit);
		return body.edit;
	}

	async function done() {
		if (saving || locked) return;
		saving = true;
		note = null;
		try {
			if (isDirty()) {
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
		if (isDirty() && !locked) askDiscard = true;
		else void finish();
	}

	// Back to the document when the assistant has finished and the answer is in. The turn ran in
	// this window (it saw `loading`), or in another window or device of the user: then this page
	// fetches the conversation first, so the document opens on the assistant's result.
	let sawTurn = false;
	$effect(() => {
		if (locked && loading) sawTurn = true;
	});
	$effect(() => {
		if (released && !loading && !reopening) {
			reopening = true;
			clearInterval(beatTimer);
			void post({ action: "close" }).catch(() => undefined);
			void (async () => {
				if (!sawTurn) await onrefresh?.().catch(() => undefined);
				if (!destroyed) onreopen();
			})();
		}
	});

	onDestroy(() => {
		destroyed = true;
		clearInterval(beatTimer);
		window.removeEventListener("beforeunload", onBeforeUnload);
		// Leaving with unsaved words (another document, the pane closed) keeps them as the session's version.
		if (editor && isDirty() && !locked && !released) {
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
		{#if reopening}
			<p class="min-w-0 flex-1 text-xs text-gray-600 dark:text-gray-300" role="status">
				{m["chat.panel.edit.updating"]()}
			</p>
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
			<p
				class="min-w-0 flex-1 text-xs leading-tight text-gray-500 dark:text-gray-400"
				role="status"
			>
				{#if note === "conflict"}{m["chat.panel.edit.version_conflict"]()}
				{:else if note === "too_large"}{m["chat.panel.edit.image_too_large"]({ size: 30 })}
				{:else if note === "unsupported"}{m["chat.panel.edit.image_unsupported"]()}
				{:else if note === "failed"}{m["chat.panel.edit.image_failed"]()}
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
	<div class="cerea-md-scroll relative min-h-0 flex-1 overflow-y-auto">
		{#if status === "loading"}
			<div class="absolute inset-0 flex items-center justify-center text-gray-400">
				<EosIconsLoading class="text-xl" />
			</div>
		{/if}
		<div bind:this={host} class="h-full"></div>
	</div>
</div>
