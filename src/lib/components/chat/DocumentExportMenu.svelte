<script lang="ts">
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import { UrlDependency } from "$lib/types/UrlDependency";
	import { safeInvalidate } from "$lib/utils/safeInvalidate";
	import { paneHistory } from "$lib/utils/paneHistory.svelte";
	import CarbonDocumentExport from "~icons/carbon/document-export";
	import CarbonChevronDown from "~icons/carbon/chevron-down";

	/**
	 * "Export" of a document in the pane (native documents, C273): download it as Word or PDF, or
	 * make a Word file that stays in the chat as a card.
	 */
	interface Props {
		conversationId: string;
		identifier: string;
		version: number;
		/** The answer the displayed version belongs to: where the Word file's card goes. */
		messageId: string;
		loading?: boolean;
	}
	let { conversationId, identifier, version, messageId, loading = false }: Props = $props();

	let open = $state(false);
	let busy = $state(false);
	let note = $state<{ kind: "ok" | "error"; text: string } | null>(null);
	let root: HTMLDivElement | undefined = $state();
	let noteTimer: ReturnType<typeof setTimeout> | undefined;

	/** A refusal by the server, kept with its response so the reason can be read. */
	const refused = (response: Response) =>
		Object.assign(new Error(String(response.status)), { response });
	/** What to tell the person: the server's own sentence when it gave one (a picture it cannot reach, raw HTML), else a plain one. */
	async function reasonOf(err: unknown): Promise<string> {
		const response = (err as { response?: Response }).response;
		if (response && [413, 422, 501].includes(response.status)) {
			const body = (await response.json().catch(() => null)) as { message?: string } | null;
			if (body?.message) return body.message;
		}
		return m["chat.panel.export.failed"]();
	}

	const endpoint = $derived(`${base}/conversation/${conversationId}/artifact-export`);

	function say(kind: "ok" | "error", text: string) {
		note = { kind, text };
		clearTimeout(noteTimer);
		noteTimer = setTimeout(() => (note = null), 6000);
	}

	async function download(format: "docx" | "pdf") {
		open = false;
		busy = true;
		note = null;
		try {
			const query = new URLSearchParams({ identifier, version: String(version), format });
			const res = await fetch(`${endpoint}?${query}`);
			if (!res.ok) throw refused(res);
			const blob = await res.blob();
			const link = document.createElement("a");
			const href = URL.createObjectURL(blob);
			link.href = href;
			link.download = `${identifier.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || "document"}.${format}`;
			document.body.appendChild(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(href), 60_000);
		} catch (err) {
			say("error", await reasonOf(err));
		} finally {
			busy = false;
		}
	}

	async function makeWord() {
		open = false;
		busy = true;
		note = null;
		try {
			const res = await fetch(endpoint, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ identifier, version, messageId }),
			});
			if (!res.ok) throw refused(res);
			await paneHistory.holdThrough(() => safeInvalidate(UrlDependency.Conversation));
			say("ok", m["chat.panel.export.made_word"]());
		} catch (err) {
			say("error", await reasonOf(err));
		} finally {
			busy = false;
		}
	}

	function onwindowclick(event: MouseEvent) {
		if (open && root && !root.contains(event.target as Node)) open = false;
	}
	function onwindowkeydown(event: KeyboardEvent) {
		if (event.key === "Escape" && open) {
			open = false;
			event.stopPropagation();
		}
	}
	const item =
		"btn w-full justify-start rounded-md px-3 py-2 text-left text-sm hover:bg-gray-100 disabled:opacity-50 dark:hover:bg-gray-700";
</script>

<svelte:window onclick={onwindowclick} onkeydown={onwindowkeydown} />

<div bind:this={root} class="relative flex flex-none items-center" data-testid="export-menu">
	<button
		type="button"
		class="btn gap-1 rounded-md p-1.5 text-xs hover:bg-gray-100 hover:text-gray-600 disabled:opacity-40 dark:hover:bg-gray-800 dark:hover:text-gray-300"
		title={m["chat.panel.export.menu_title"]()}
		aria-label={m["chat.panel.export.menu_title"]()}
		aria-haspopup="menu"
		aria-expanded={open}
		data-testid="export-button"
		disabled={busy}
		onclick={() => (open = !open)}
	>
		<CarbonDocumentExport />
		<span class="font-medium max-md:hidden">{m["chat.panel.export.menu"]()}</span>
		<CarbonChevronDown class="text-[0.6rem]" />
	</button>
	{#if open}
		<div
			role="menu"
			class="absolute top-full right-0 z-30 mt-1 w-60 rounded-lg border border-gray-200 bg-white p-1 shadow-lg dark:border-gray-700 dark:bg-gray-800"
		>
			<button
				type="button"
				role="menuitem"
				class={item}
				data-testid="export-docx"
				onclick={() => void download("docx")}
			>
				{m["chat.panel.export.word_title"]()}
			</button>
			<button
				type="button"
				role="menuitem"
				class={item}
				data-testid="export-pdf"
				onclick={() => void download("pdf")}
			>
				{m["chat.panel.export.pdf_title"]()}
			</button>
			<button
				type="button"
				role="menuitem"
				class={item}
				data-testid="export-make-word"
				disabled={loading}
				onclick={() => void makeWord()}
			>
				{m["chat.panel.export.make_word"]()}
			</button>
		</div>
	{/if}
	{#if busy}
		<span class="sr-only" role="status">{m["chat.panel.export.working"]()}</span>
	{/if}
	{#if note}
		<span
			class="absolute top-full right-0 z-30 mt-1 w-56 rounded-md px-2 py-1 text-xs shadow-md {note.kind ===
			'error'
				? 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300'
				: 'bg-gray-900 text-white dark:bg-gray-100 dark:text-gray-900'}"
			role={note.kind === "error" ? "alert" : "status"}
			data-testid="export-note"
		>
			{note.text}
		</span>
	{/if}
</div>
