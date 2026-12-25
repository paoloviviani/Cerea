<script lang="ts">
	import { ApiV3Error, apiV3, apiV3Response } from "#lib/utils/apiV3.ts";
	import type { Problem } from "#lib/api/v3/problem.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { UrlDependency } from "#lib/types/UrlDependency.ts";
	import { safeInvalidate } from "#lib/utils/safeInvalidate.ts";
	import { paneHistory } from "#lib/utils/paneHistory.svelte.ts";
	import LucideFileOutput from "~icons/lucide/file-output";
	import LucideChevronDown from "~icons/lucide/chevron-down";

	/**
	 * "Export" of a document in the pane (native documents, C273): download it as Word or PDF, or
	 * make a Word file that stays in the chat as a card.
	 */
	interface Props {
		conversationId: string;
		identifier: string;
		version: number;
		/** The answer the displayed version belongs to: its branch, and where the Word file's card goes. */
		messageId: string;
		loading?: boolean;
	}
	let { conversationId, identifier, version, messageId, loading = false }: Props = $props();

	let open = $state(false);
	let busy = $state(false);
	let note = $state<{ kind: "ok" | "error"; text: string } | null>(null);
	let root: HTMLDivElement | undefined = $state();
	let noteTimer: ReturnType<typeof setTimeout> | undefined;

	/** What to tell the user: the server's own sentence when it gave one (a picture it cannot reach, raw HTML), else a plain one. */
	function reasonOf(err: unknown): string {
		if (
			err instanceof ApiV3Error &&
			(err.code === "file_too_large" ||
				err.code === "unavailable" ||
				(err.code === "invalid_request" && err.fields.length === 0))
		) {
			return err.message;
		}
		return m["chat.panel.export.failed"]();
	}

	const documents = $derived(`/conversations/${encodeURIComponent(conversationId)}/documents`);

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
			const query = new URLSearchParams({
				identifier,
				version: String(version),
				messageId,
				format,
			});
			const res = await apiV3Response(`${documents}/export?${query}`);
			if (!res.ok) {
				const problem = (await res.json().catch(() => null)) as Partial<Problem> | null;
				throw new ApiV3Error(res.status, problem, res.statusText);
			}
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
			say("error", reasonOf(err));
		} finally {
			busy = false;
		}
	}

	async function makeWord() {
		open = false;
		busy = true;
		note = null;
		try {
			await apiV3(`${documents}/files`, {
				method: "POST",
				body: { identifier, version, messageId },
			});
			await paneHistory.holdThrough(() => safeInvalidate(UrlDependency.Conversation));
			say("ok", m["chat.panel.export.made_word"]());
		} catch (err) {
			say("error", reasonOf(err));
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
		"btn w-full justify-start rounded-md px-3 py-2 text-left text-sm hover:bg-hover disabled:opacity-50";
</script>

<svelte:window onclick={onwindowclick} onkeydown={onwindowkeydown} />

<div bind:this={root} class="relative flex flex-none items-center" data-testid="export-menu">
	<button
		type="button"
		class="btn gap-1 rounded-md p-1.5 text-xs hover:bg-hover hover:text-ink disabled:opacity-40"
		title={m["chat.panel.export.menu_title"]()}
		aria-label={m["chat.panel.export.menu_title"]()}
		aria-haspopup="menu"
		aria-expanded={open}
		data-testid="export-button"
		disabled={busy}
		onclick={() => (open = !open)}
	>
		<LucideFileOutput />
		<span class="font-medium max-md:hidden">{m["chat.panel.export.menu"]()}</span>
		<LucideChevronDown class="text-xs" />
	</button>
	{#if open}
		<div
			role="menu"
			class="absolute top-full right-0 z-30 mt-1 w-60 rounded-lg border border-line bg-surface p-1 shadow-lg"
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
				? 'bg-danger-subtle text-danger'
				: 'bg-gray-900 text-white'}"
			role={note.kind === "error" ? "alert" : "status"}
			data-testid="export-note"
		>
			{note.text}
		</span>
	{/if}
</div>
