<!--
	The Word editor inside the artifact panel. A Svelte wrapper around a React island:
	`docxEditor/mountDocxEditor` (React, the editor and its styles) is imported only when this
	component mounts, i.e. when the user pressed Edit, so nothing of it is in the page before.
	This is the viewer of a Word file the user may edit: it opens ready to edit, Save appears
	once there are changes and stores a new version (`saveEditedDocx`), and closing the panel
	or stepping to another version asks before dropping changes. When the editor cannot load
	or the file cannot be read, `onfail` lets the caller show the ordinary preview instead.
-->
<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import { activeLocale } from "$lib/i18n/locale";
	import Skeleton from "$lib/components/skeleton/Skeleton.svelte";
	import { docxEdit } from "$lib/stores/docxEdit.svelte";
	import { saveEditedDocx } from "$lib/utils/docxEdit";
	import type { DocxEditorHandle } from "./docxEditor/mountDocxEditor";
	import CarbonDocument from "~icons/carbon/document";
	import EosIconsLoading from "~icons/eos-icons/loading";

	interface Props {
		bytes: Uint8Array;
		name: string;
		conversationId: string;
		messageId: string;
		/** The editor could not load or open the file. */
		onfail: () => void;
	}

	let { bytes, name, conversationId, messageId, onfail }: Props = $props();

	let host: HTMLDivElement;
	let handle: DocxEditorHandle | undefined;
	let phase = $state<"loading" | "ready" | "error">("loading");
	let saving = $state(false);
	let saveFailed = $state(false);
	let opened = false;
	// Set when this island is taken down (a version switch): late results are then dropped, not reported as failures.
	let gone = false;
	let readyTimer: ReturnType<typeof setTimeout> | undefined;
	// A file the editor cannot parse never reports ready: after this long the preview takes over.
	const OPEN_TIMEOUT_MS = 30_000;

	function fail() {
		if (gone || phase === "ready") return;
		phase = "error";
		onfail();
	}

	async function save() {
		if (!handle || saving) return;
		saving = true;
		saveFailed = false;
		try {
			const out = await handle.save();
			if (!out) throw new Error("editor not ready");
			await saveEditedDocx({ conversationId, messageId, name, bytes: out });
			docxEdit.dirty = false;
		} catch {
			saveFailed = true;
		} finally {
			saving = false;
		}
	}

	function beforeUnload(event: BeforeUnloadEvent) {
		if (docxEdit.dirty) event.preventDefault();
	}

	onMount(() => {
		docxEdit.reset();
		docxEdit.editing = true;
		window.addEventListener("beforeunload", beforeUnload);
		readyTimer = setTimeout(fail, OPEN_TIMEOUT_MS);
		void (async () => {
			try {
				const { mountDocxEditor } = await import("./docxEditor/mountDocxEditor");
				if (gone) return;
				const mounted = await mountDocxEditor(host, {
					bytes,
					title: name,
					fontBase: `${base}/fonts/office`,
					locale: activeLocale().startsWith("it") ? "it" : "en",
					dark: document.documentElement.classList.contains("dark"),
					onChange: () => {
						if (opened) docxEdit.dirty = true;
					},
					// The first change callbacks come from opening the document itself.
					onReady: () => {
						phase = "ready";
						clearTimeout(readyTimer);
						setTimeout(() => (opened = true), 400);
					},
					onOpenFailed: () => {
						clearTimeout(readyTimer);
						fail();
					},
					onSaveRequest: () => void save(),
				});
				if (gone || !host.isConnected) mounted.destroy();
				else handle = mounted;
			} catch (err) {
				if (gone) return;
				clearTimeout(readyTimer);
				fail();
			}
		})();
	});

	onDestroy(() => {
		gone = true;
		if (typeof window !== "undefined") window.removeEventListener("beforeunload", beforeUnload);
		clearTimeout(readyTimer);
		handle?.destroy();
		handle = undefined;
		docxEdit.reset();
	});
</script>

<div class="flex h-full flex-col" data-testid="docx-editor">
	<div
		class="flex flex-none items-center gap-2 border-b border-gray-200 px-3 py-1.5 dark:border-gray-700"
	>
		<CarbonDocument class="size-4 flex-none text-gray-400" />
		<span class="min-w-0 flex-1 truncate font-mono text-xs text-gray-600 dark:text-gray-300">
			{name}
		</span>
		{#if saveFailed}
			<span class="text-xs text-amber-600 dark:text-amber-400" role="alert">
				{m["chat.file_view.edit_save_failed"]()}
			</span>
		{/if}
		{#if docxEdit.dirty || saving}
			<button
				type="button"
				class="inline-flex items-center gap-1 rounded-lg border border-blue-600 bg-blue-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
				disabled={saving}
				onclick={save}
				data-testid="docx-save"
			>
				{#if saving}<EosIconsLoading class="size-3.5" />{/if}
				{m["chat.file_view.edit_save"]()}
			</button>
		{/if}
	</div>
	<div class="relative min-h-0 flex-1">
		{#if phase === "loading"}
			<div class="absolute inset-0 z-10 flex flex-col gap-3 bg-white p-6 dark:bg-gray-900">
				<Skeleton variant="block" height="2rem" />
				<Skeleton variant="line" width="60%" />
				<Skeleton variant="line" />
				<Skeleton variant="line" width="80%" />
			</div>
		{/if}
		<div bind:this={host} class="h-full w-full" data-testid="docx-editor-host"></div>
	</div>
</div>
