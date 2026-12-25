<script lang="ts">
	import { onDestroy, onMount, untrack } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { ApiV3Error } from "#lib/utils/apiV3.ts";
	import {
		addDocumentPicture,
		documentEditorCall,
		savedDocumentVersion,
		type DocumentEditorCall,
	} from "#lib/utils/documentEditorApi.ts";
	import { m } from "#lib/paraglide/messages.js";
	import type { ArtifactEdit } from "#lib/types/Message.ts";
	import type { ImageProblem, MarkdownEditor } from "#lib/utils/markdownEditor.ts";
	import { fileUrl, parseFileRef } from "#lib/utils/documentFiles.ts";
	import { AgentEditRefused, agentEditMessage } from "#lib/utils/agentEdit.ts";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";

	/**
	 * The Markdown editor in the artifact pane (native documents, C273): Milkdown Crepe in place, a
	 * fixed toolbar on top, the slash menu in the text. It is one editing session: the first save
	 * makes a `user` version and later saves of the session change that version. While the
	 * assistant's turn holds the document the editor saves, goes read-only and says so; when the
	 * turn ends the parent opens a new session on the result (`onreopen`).
	 *
	 * For a file an agent showed (`agentSave`, ADR 0150 item 4) the same editor saves through the
	 * agent view instead: no conversation, no heartbeat or lock (the guard is the file's revision on
	 * the computer, checked by the write), no pictures uploaded to a chat, and nothing is saved
	 * behind the user's back: leaving the document without Done discards the changes.
	 */
	interface Props {
		conversationId?: string;
		identifier: string;
		/** The answer the edited version belongs to (where the edit is recorded). */
		messageId?: string;
		/** The last message of the branch shown. */
		leafId?: string;
		/** The version number the session opens on. */
		baseVersion?: number;
		content: string;
		/** The assistant's turn is running: a lock is released only once it has ended. */
		loading?: boolean;
		onclose: () => void;
		onsaved?: (messageId: string, edit: ArtifactEdit) => void;
		/** The assistant is done with the document: open the editor again on the result. */
		onreopen?: () => void;
		/**
		 * A file an agent showed: write the whole document back to the computer (throws
		 * `AgentEditRefused` when it did not land). `session` is the same for every save of this editor.
		 */
		agentSave?: (markdown: string, session: string) => Promise<void>;
		/**
		 * The assistant's turn ran in another window: fetch the conversation so this window has its
		 * answer before the document opens again.
		 */
		onrefresh?: () => Promise<void>;
	}

	let {
		conversationId = "",
		identifier,
		messageId = "",
		leafId,
		baseVersion = 0,
		content,
		loading = false,
		onclose,
		onsaved,
		onreopen,
		agentSave,
		onrefresh,
	}: Props = $props();

	const key = crypto.randomUUID();
	// What this session edits, as it opened: the words stay on the version and branch they were
	// typed over, whatever the pane is given later (Try again, the branch arrows).
	const opened = untrack(() => ({ messageId, leafId, baseVersion, content }));
	let host = $state<HTMLDivElement>();
	let editor: MarkdownEditor | undefined;
	let status = $state<"loading" | "ready" | "failed">("loading");
	let locked = $state(false);
	let released = $state(false);
	let saving = $state(false);
	let note = $state<"conflict" | "save-failed" | ImageProblem | null>(null);
	/** A refused write to the computer, in words (agent files). */
	let agentNote = $state<string | null>(null);
	let reopening = $state(false);
	let askDiscard = $state(false);
	let baseline = "";
	let destroyed = false;
	// Every decision asks the document itself (the editor reports changes only after a short pause).
	const message = $derived(
		agentNote !== null
			? agentNote
			: note === "conflict"
				? m["chat.panel.edit.version_conflict"]()
				: note === "too_large"
					? m["chat.panel.edit.image_too_large"]({ size: 30 })
					: note === "unsupported"
						? m["chat.panel.edit.image_unsupported"]()
						: note === "failed"
							? m["chat.panel.edit.image_failed"]()
							: note === "save-failed"
								? m["chat.panel.edit.failed"]()
								: status === "loading"
									? m["chat.panel.edit.loading"]()
									: status === "failed"
										? m["chat.panel.edit.load_failed"]()
										: saving
											? m["chat.panel.edit.saving"]()
											: ""
	);
	const isDirty = () => !!editor && editor.getMarkdown() !== baseline;
	/** Words typed and not saved: the panel asks before it switches away from them. */
	export function hasUnsaved(): boolean {
		return isDirty() && !locked;
	}
	let beatTimer: ReturnType<typeof setInterval> | undefined;

	type Unnamed<C> = C extends unknown ? Omit<C, "identifier" | "key"> : never;

	function post(call: Unnamed<DocumentEditorCall>, keepalive = false) {
		return documentEditorCall(
			conversationId,
			{ identifier, key, ...call } as DocumentEditorCall,
			keepalive
		);
	}

	/** A picture added by hand: stored as a file of the chat, the document holds its reference. */
	async function uploadImage(file: File): Promise<string> {
		try {
			return await addDocumentPicture(conversationId, file, key);
		} catch (err) {
			const status = err instanceof ApiV3Error ? err.status : 0;
			if (status === 413) note = "too_large";
			if (status === 415) note = "unsupported";
			throw err;
		}
	}

	function showImage(reference: string): string {
		const sha = parseFileRef(reference);
		return sha ? fileUrl(base, conversationId, sha) : reference;
	}

	function labels() {
		return {
			toolbar: m["chat.panel.edit.toolbar"](),
			more: m["chat.panel.edit.more"](),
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
			inlineEquation: m["chat.panel.edit.inline_equation"](),
			equationBlock: m["chat.panel.edit.equation_block"](),
			bold: m["chat.panel.edit.bold"](),
			italic: m["chat.panel.edit.italic"](),
			strikethrough: m["chat.panel.edit.strikethrough"](),
			code: m["chat.panel.edit.code"](),
			link: m["chat.panel.edit.link"](),
			linkConfirm: m["chat.panel.edit.link_confirm"](),
			linkPlaceholder: m["chat.panel.edit.link_placeholder"](),
			preview: m["chat.panel.edit.preview"](),
			previewHide: m["chat.panel.edit.preview_hide"](),
			previewEdit: m["chat.panel.edit.preview_edit"](),
			diagramDrawing: m["chat.panel.diagram.drawing"](),
			diagramError: (reason: string) => m["chat.panel.diagram.error"]({ reason }),
			diagramErrorGeneric: m["chat.panel.diagram.error_generic"](),
		};
	}

	onMount(() => {
		void (async () => {
			try {
				const { createMarkdownEditor } = await import("#lib/utils/markdownEditor.ts");
				if (destroyed || !host) return;
				const made = await createMarkdownEditor(
					host,
					opened.content,
					labels(),
					agentSave
						? {}
						: {
								uploadImage,
								showImage,
								onImageProblem: (problem) => (note = problem),
							}
				);
				if (destroyed) {
					await made.destroy();
					return;
				}
				editor = made;
				baseline = made.getMarkdown();
				status = "ready";
				if (!agentSave) {
					void post({ action: "beat" });
					beatTimer = setInterval(() => void beat(), 1500);
				}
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

	/** A file an agent showed: write it to the computer. True when it landed (or nothing changed). */
	async function saveToComputer(): Promise<boolean> {
		if (!editor || !agentSave) return true;
		const markdown = editor.getMarkdown();
		if (markdown === baseline) return true;
		try {
			await agentSave(markdown, key);
		} catch (err) {
			agentNote = agentEditMessage(err instanceof AgentEditRefused ? err.reason : "failed");
			return false;
		}
		baseline = markdown;
		return true;
	}

	/** Saves the document as this session's version. Returns the edit, or null when nothing changed or it failed. */
	async function save(beforeAssistant = false): Promise<ArtifactEdit | null> {
		if (!editor) return null;
		const markdown = editor.getMarkdown();
		if (markdown === baseline) return null;
		const res = await post({
			action: "save",
			messageId: opened.messageId,
			leafId: opened.leafId,
			baseVersion: opened.baseVersion,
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
		const body = await savedDocumentVersion(res);
		if (body.unchanged) return null;
		baseline = markdown;
		onsaved?.(opened.messageId, body.edit);
		return body.edit;
	}

	export async function done() {
		if (saving || locked) return;
		saving = true;
		note = null;
		agentNote = null;
		try {
			if (agentSave) {
				if (!(await saveToComputer())) return;
			} else if (isDirty()) {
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
		if (!agentSave) await post({ action: "close" }).catch(() => undefined);
		onclose();
	}

	/** Cancel and Done live in the pane's header (one row with Copy, Download and Export). */
	export function cancel() {
		if (isDirty() && !locked) askDiscard = true;
		else void finish();
	}
	/** What the header's buttons need to know. */
	export function controls() {
		return {
			canFinish: status === "ready" && !saving,
			busy: locked || reopening || askDiscard,
		};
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
				if (!destroyed) onreopen?.();
			})();
		}
	});

	onDestroy(() => {
		destroyed = true;
		clearInterval(beatTimer);
		window.removeEventListener("beforeunload", onBeforeUnload);
		// A file on the user's computer is never written behind their back: leaving without Done
		// discards (the page asks before it unloads with unsaved words).
		if (!agentSave) {
			if (editor && isDirty() && !locked && !released) {
				// Leaving with unsaved words (another document, the pane closed) keeps them as the session's version.
				const { messageId, leafId, baseVersion } = opened;
				void post(
					{ action: "save", messageId, leafId, baseVersion, content: editor.getMarkdown() },
					true
				).catch(() => undefined);
			} else {
				void post({ action: "close" }, true).catch(() => undefined);
			}
		}
		void editor?.destroy();
	});
</script>

<div
	class="cerea-md flex h-full min-h-0 flex-col"
	data-testid="artifact-editor"
	data-state={locked ? "locked" : status}
>
	{#if reopening || locked || askDiscard || message}
		<div class="flex flex-none items-center gap-2 border-b border-line px-3 py-1.5">
			{#if reopening}
				<p class="min-w-0 flex-1 text-xs text-ink-muted" role="status">
					{m["chat.panel.edit.updating"]()}
				</p>
			{:else if locked}
				<p
					class="min-w-0 flex-1 text-xs text-ink-muted"
					data-testid="artifact-editor-locked"
					role="status"
				>
					{m["chat.panel.edit.locked"]()}
				</p>
			{:else if askDiscard}
				<p class="min-w-0 flex-1 text-xs text-ink-muted">
					{m["chat.panel.edit.discard"]()}
				</p>
				<button
					type="button"
					class="btn rounded-md px-2 py-1 text-xs hover:bg-hover"
					onclick={() => (askDiscard = false)}
				>
					{m["chat.panel.edit.keep_editing"]()}
				</button>
				<button
					type="button"
					class="btn rounded-md px-2 py-1 text-xs text-danger hover:bg-hover"
					data-testid="artifact-editor-discard"
					onclick={() => void finish()}
				>
					{m["chat.panel.edit.discard_yes"]()}
				</button>
			{:else}
				<p class="min-w-0 flex-1 text-xs leading-tight text-ink-faint" role="status">
					{message}
				</p>
			{/if}
		</div>
	{/if}
	<div class="cerea-md-scroll relative min-h-0 flex-1 overflow-y-auto">
		{#if status === "loading"}
			<div class="absolute inset-0 flex items-center justify-center text-ink-faint">
				<LucideLoaderCircle class="animate-spin text-xl" />
			</div>
		{/if}
		<div bind:this={host} class="h-full"></div>
	</div>
</div>
