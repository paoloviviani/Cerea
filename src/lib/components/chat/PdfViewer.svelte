<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { tick, untrack } from "svelte";
	import { dataUrlBytes, openPdf } from "#lib/utils/pdfRender.ts";
	import {
		createPdfViewer,
		type PdfMatches,
		type PdfOutlineItem,
		type PdfViewerHandle,
	} from "#lib/utils/pdfViewer.ts";
	import { triggerBrowserDownload } from "#lib/utils/fileBytes.ts";
	import ExternalLinkModal from "../ExternalLinkModal.svelte";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import LucideChevronUp from "~icons/lucide/chevron-up";
	import LucideDownload from "~icons/lucide/download";
	import LucideExternalLink from "~icons/lucide/external-link";
	import LucideListTree from "~icons/lucide/list-tree";
	import LucideMinus from "~icons/lucide/minus";
	import LucideMoveHorizontal from "~icons/lucide/move-horizontal";
	import LucidePlus from "~icons/lucide/plus";
	import LucideSearch from "~icons/lucide/search";
	import LucideX from "~icons/lucide/x";

	/**
	 * A PDF read in the page with pdf.js's viewer, the same on a desktop and a
	 * phone (the browser's own viewer draws nothing in a phone's frame): pages
	 * drawn as they are reached, selectable text, search, zoom, page number,
	 * contents and links. It never changes the file. pdf.js is loaded the first
	 * time a PDF is opened; the setup is in `#lib/utils/pdfViewer.ts`.
	 */
	interface Props {
		title: string;
		bytes?: Uint8Array;
		/** The same PDF as a `data:` URL, for callers that carry it that way. */
		dataUrl?: string;
		/**
		 * Offer a "PDF" download in the toolbar (the default). Off when the PDF is
		 * itself the file the panel header already downloads, so there is only one button.
		 */
		showDownload?: boolean;
	}

	let { title, bytes, dataUrl, showDownload = true }: Props = $props();

	let container: HTMLDivElement | undefined = $state();
	let pages: HTMLDivElement | undefined = $state();
	let status = $state<"loading" | "password" | "ready" | "error">("loading");
	let failure = $state("");
	let handle = $state.raw<PdfViewerHandle | undefined>(undefined);
	let pageCount = $state(0);
	let page = $state(1);
	let pageInput = $state("1");

	let password = $state("");
	let wrongPassword = $state(false);
	let submitPassword: ((password: string) => void) | undefined;

	let findOpen = $state(false);
	let query = $state("");
	let matches = $state<PdfMatches>({ current: 0, total: 0, pending: false });
	let findInput: HTMLInputElement | undefined = $state();

	let outline = $state.raw<PdfOutlineItem[]>([]);
	let outlineOpen = $state(false);
	let linkUrl = $state.raw<URL | null>(null);
	let passwordInput: HTMLInputElement | undefined = $state();
	let outlineNav: HTMLElement | undefined = $state();
	let outlineButton: HTMLButtonElement | undefined = $state();

	function source(): Uint8Array {
		if (bytes) return bytes;
		if (dataUrl) return dataUrlBytes(dataUrl);
		throw new Error("no PDF");
	}

	function reset(): void {
		status = "loading";
		failure = "";
		handle = undefined;
		pageCount = 0;
		page = 1;
		pageInput = "1";
		password = "";
		wrongPassword = false;
		submitPassword = undefined;
		findOpen = false;
		query = "";
		matches = { current: 0, total: 0, pending: false };
		outline = [];
		outlineOpen = false;
		linkUrl = null;
	}

	/** Open the document and attach a viewer; the returned function undoes both. */
	function open(box: HTMLDivElement, holder: HTMLDivElement): () => void {
		const abort = new AbortController();
		const { signal } = abort;
		let viewer: PdfViewerHandle | undefined;
		let destroy: (() => Promise<void>) | undefined;
		reset();
		void (async () => {
			try {
				if (!bytes && !dataUrl) {
					status = "error";
					failure = m["chat.pdf.nothing"]();
					return;
				}
				const opened = await openPdf(source(), {
					signal,
					onPassword: (submit, wrong) => {
						// A late question from a document that has since been replaced.
						if (signal.aborted) return;
						submitPassword = submit;
						wrongPassword = wrong;
						password = "";
						status = "password";
						// Submitting moved the focus away; a second try starts in the field.
						if (wrong) void tick().then(() => passwordInput?.focus());
					},
				});
				destroy = opened.destroy;
				signal.throwIfAborted();
				pageCount = opened.doc.numPages;
				viewer = await createPdfViewer(
					{
						container: box,
						pages: holder,
						doc: opened.doc,
						labels: {
							page: (n, total) => m["chat.pdf.page_label"]({ title, page: n, total }),
							note: () => m["chat.pdf.note"](),
							date: (date) => formatDateTime(date),
						},
						onExternalLink: (url) => (linkUrl = url),
						onPage: (n) => {
							page = n;
							pageInput = String(n);
						},
						onMatches: (found) => (matches = found),
					},
					signal
				);
				handle = viewer;
				status = "ready";
				// The viewer is usable without the contents: a damaged outline is left out.
				const items = await opened.doc.getOutline().catch(() => null);
				if (!signal.aborted) outline = items ?? [];
			} catch {
				// Closing the pane while loading rejects too, and is not an error.
				if (signal.aborted) return;
				status = "error";
				failure = m["chat.pdf.error"]();
			}
		})();
		return () => {
			viewer?.destroy();
			viewer = undefined;
			abort.abort();
			void destroy?.();
		};
	}

	$effect(() => {
		// Reopen when the document changes, and only then.
		void bytes;
		void dataUrl;
		const box = container;
		const holder = pages;
		if (!box || !holder) return;
		return untrack(() => open(box, holder));
	});

	function sendPassword(event: SubmitEvent): void {
		event.preventDefault();
		if (!password) return;
		// The form goes away: keep the focus in the viewer.
		container?.focus({ preventScroll: true });
		status = "loading";
		submitPassword?.(password);
	}

	function jumpToPage(): void {
		const wanted = Number(pageInput.trim());
		if (Number.isInteger(wanted) && wanted > 0) handle?.goToPage(wanted);
		pageInput = String(wanted > 0 && Number.isInteger(wanted) ? Math.min(wanted, pageCount) : page);
	}

	async function openFind(): Promise<void> {
		findOpen = true;
		await tick();
		findInput?.focus();
		findInput?.select();
		if (query) handle?.find(query);
	}

	function closeFind(): void {
		findOpen = false;
		matches = { current: 0, total: 0, pending: false };
		handle?.endFind();
		container?.focus({ preventScroll: true });
	}

	function findStep(previous: boolean): void {
		if (query) handle?.find(query, { again: true, previous });
	}

	/**
	 * On the scroll container, before pdf.js's own handlers: Escape on a note closes the note
	 * and nothing else. Escape in the search field or the contents never comes here.
	 */
	function onKeydownCapture(event: KeyboardEvent): void {
		if (event.key !== "Escape" || !handle?.closePopups()) return;
		event.preventDefault();
		event.stopPropagation();
	}

	function onKeydown(event: KeyboardEvent): void {
		if (status !== "ready") return;
		// Ctrl/Cmd+F only reaches this while the focus is inside the viewer;
		// anywhere else the browser's own search stays.
		if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
			if (event.key.toLowerCase() !== "f") return;
			event.preventDefault();
			void openFind();
		} else if (event.key === "Escape" && (findOpen || outlineOpen)) {
			// Consumed here, so it does not also close the side pane.
			event.preventDefault();
			if (findOpen) closeFind();
			else {
				if (outlineNav?.contains(document.activeElement)) outlineButton?.focus();
				outlineOpen = false;
			}
		}
	}

	function pick(item: PdfOutlineItem): void {
		handle?.goToOutline(item);
		// On a narrow pane the list covers the page it just jumped to.
		if ((container?.clientWidth ?? 0) < 520) {
			outlineOpen = false;
			container?.focus({ preventScroll: true });
		}
	}

	function openInNewTab(): void {
		try {
			const blob = new Blob([source() as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
			window.open(URL.createObjectURL(blob), "_blank", "noopener,noreferrer");
		} catch {
			// The pane stays useful as it is.
		}
	}

	function download(): void {
		try {
			const data = source();
			triggerBrowserDownload(
				title.toLowerCase().endsWith(".pdf") ? title : `${title}.pdf`,
				data.slice() as Uint8Array<ArrayBuffer>
			);
		} catch {
			// Nothing to download.
		}
	}

	const button =
		"flex h-8 min-w-8 flex-none items-center justify-center gap-1 rounded-md px-1.5 hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent aria-pressed:bg-hover aria-pressed:text-ink aria-expanded:bg-hover aria-expanded:text-ink";
	const field =
		"h-7 rounded-md border border-line bg-surface px-1.5 text-ink focus:outline-hidden focus:ring-2 focus:ring-line-strong";
</script>

{#snippet contents(items: PdfOutlineItem[])}
	<ul class="pl-3 first:pl-0">
		{#each items as item}
			<li>
				<button
					type="button"
					class="w-full rounded-md px-2 py-1 text-left break-words text-ink-muted hover:bg-hover hover:text-ink"
					onclick={() => pick(item)}
				>
					{item.title}
				</button>
				{#if item.items.length > 0}{@render contents(item.items as PdfOutlineItem[])}{/if}
			</li>
		{/each}
	</ul>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="cerea-pdf @container flex h-full min-h-0 flex-col bg-sunken"
	data-testid="pdf-viewer"
	onkeydown={onKeydown}
>
	<div
		class="flex flex-none flex-wrap items-center gap-x-1 gap-y-0.5 border-b border-line px-1.5 py-1 text-xs text-ink-faint"
		role="toolbar"
		aria-label={m["chat.pdf.toolbar"]({ title })}
	>
		{#if status === "ready"}
			{#if outline.length > 0}
				<button
					bind:this={outlineButton}
					type="button"
					class={button}
					aria-label={m["chat.pdf.contents"]()}
					title={m["chat.pdf.contents"]()}
					aria-expanded={outlineOpen}
					onclick={() => (outlineOpen = !outlineOpen)}
				>
					<LucideListTree class="size-4" />
				</button>
			{/if}
			<button
				type="button"
				class={button}
				aria-label={m["chat.pdf.search"]()}
				title={m["chat.pdf.search"]()}
				aria-expanded={findOpen}
				onclick={() => (findOpen ? closeFind() : void openFind())}
			>
				<LucideSearch class="size-4" />
			</button>
			<span class="flex flex-none items-center gap-1 px-1">
				<input
					type="text"
					inputmode="numeric"
					class="{field} w-11 text-center"
					aria-label={m["chat.pdf.page_number"]()}
					bind:value={pageInput}
					onchange={jumpToPage}
					onkeydown={(event) => event.key === "Enter" && jumpToPage()}
					onblur={() => (pageInput = String(page))}
				/>
				<span data-testid="pdf-page-total">{m["chat.pdf.page_total"]({ total: pageCount })}</span>
			</span>
			<span class="flex flex-none items-center">
				<button
					type="button"
					class={button}
					aria-label={m["chat.pdf.zoom_out"]()}
					title={m["chat.pdf.zoom_out"]()}
					onclick={() => handle?.zoomOut()}
				>
					<LucideMinus class="size-4" />
				</button>
				<button
					type="button"
					class={button}
					aria-label={m["chat.pdf.fit_width"]()}
					title={m["chat.pdf.fit_width"]()}
					onclick={() => handle?.fitWidth()}
				>
					<LucideMoveHorizontal class="size-4" />
				</button>
				<button
					type="button"
					class={button}
					aria-label={m["chat.pdf.zoom_in"]()}
					title={m["chat.pdf.zoom_in"]()}
					onclick={() => handle?.zoomIn()}
				>
					<LucidePlus class="size-4" />
				</button>
			</span>
		{:else if status === "loading"}
			<span class="px-1.5" role="status">{m["chat.pdf.loading"]()}</span>
		{/if}
		<span class="ml-auto flex flex-none items-center">
			<button
				type="button"
				class={button}
				onclick={openInNewTab}
				aria-label={m["chat.pdf.open_label"]({ title })}
				title={m["chat.pdf.open_title"]()}
			>
				<LucideExternalLink class="size-4" />
				<span class="hidden @xl:inline">{m["chat.pdf.new_tab"]()}</span>
			</button>
			{#if showDownload}
				<button
					type="button"
					class={button}
					onclick={download}
					aria-label={m["chat.pdf.download_label"]({ title })}
					title={m["chat.pdf.download_as"]()}
					data-testid="pdf-download"
				>
					<LucideDownload class="size-4" />
					<span class="hidden @xl:inline">{m["chat.pdf.download"]()}</span>
				</button>
			{/if}
		</span>
	</div>

	{#if findOpen}
		<div
			class="flex flex-none items-center gap-1 border-b border-line px-1.5 py-1 text-xs text-ink-faint"
			role="search"
		>
			<input
				bind:this={findInput}
				bind:value={query}
				type="search"
				class="{field} min-w-0 flex-1"
				aria-label={m["chat.pdf.search"]()}
				placeholder={m["chat.pdf.search"]()}
				enterkeyhint="search"
				oninput={() => handle?.find(query)}
				onkeydown={(event) => {
					if (event.key !== "Enter") return;
					event.preventDefault();
					findStep(event.shiftKey);
				}}
			/>
			<span class="flex-none px-1 whitespace-nowrap" aria-live="polite" data-testid="pdf-matches">
				{#if !query}{:else if matches.total > 0}
					{m["chat.pdf.matches"]({ current: matches.current, total: matches.total })}
				{:else if matches.pending}
					{m["chat.pdf.searching"]()}
				{:else}
					{m["chat.pdf.no_matches"]()}
				{/if}
			</span>
			<button
				type="button"
				class={button}
				aria-label={m["chat.pdf.search_previous"]()}
				title={m["chat.pdf.search_previous"]()}
				disabled={matches.total === 0}
				onclick={() => findStep(true)}
			>
				<LucideChevronUp class="size-4" />
			</button>
			<button
				type="button"
				class={button}
				aria-label={m["chat.pdf.search_next"]()}
				title={m["chat.pdf.search_next"]()}
				disabled={matches.total === 0}
				onclick={() => findStep(false)}
			>
				<LucideChevronDown class="size-4" />
			</button>
			<button
				type="button"
				class={button}
				aria-label={m["chat.pdf.search_close"]()}
				title={m["chat.pdf.search_close"]()}
				onclick={closeFind}
			>
				<LucideX class="size-4" />
			</button>
		</div>
	{/if}

	<div class="relative min-h-0 flex-1">
		<!-- pdf.js requires an absolutely positioned scroll container. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div
			bind:this={container}
			class="absolute inset-0 scrollbar-custom overflow-x-auto overflow-y-scroll"
			tabindex="0"
			role="region"
			aria-label={title}
			data-testid="pdf-scroll"
			onkeydowncapture={onKeydownCapture}
		>
			<div bind:this={pages} class="pdfViewer"></div>
		</div>

		{#if outlineOpen}
			<nav
				bind:this={outlineNav}
				class="absolute inset-y-0 left-0 z-10 scrollbar-custom w-64 max-w-[85%] overflow-auto border-r border-line bg-surface p-2 text-xs shadow-lg"
				aria-label={m["chat.pdf.contents"]()}
				data-testid="pdf-outline"
			>
				{@render contents(outline)}
			</nav>
		{/if}

		{#if status === "error"}
			<div class="absolute inset-0 flex items-center justify-center bg-sunken px-6 py-8">
				<p class="max-w-sm text-center text-sm text-warn" role="alert">{failure}</p>
			</div>
		{:else if status === "password"}
			<div class="absolute inset-0 flex items-center justify-center bg-sunken px-6 py-8">
				<form class="flex w-full max-w-xs flex-col gap-2 text-sm" onsubmit={sendPassword}>
					<p class="text-ink" id="pdf-password-note">{m["chat.pdf.password_title"]()}</p>
					{#if wrongPassword}
						<p class="text-warn" role="alert">{m["chat.pdf.password_wrong"]()}</p>
					{/if}
					<input
						bind:this={passwordInput}
						type="password"
						class="{field} h-9"
						autocomplete="off"
						aria-label={m["chat.pdf.password_label"]()}
						aria-describedby="pdf-password-note"
						bind:value={password}
					/>
					<button
						type="submit"
						class="h-9 rounded-lg bg-accent-solid px-3 font-medium text-white hover:bg-accent-solid-hover disabled:opacity-40"
						disabled={!password}
					>
						{m["chat.pdf.password_open"]()}
					</button>
				</form>
			</div>
		{/if}
	</div>
</div>

{#if linkUrl}
	<ExternalLinkModal url={linkUrl} onclose={() => (linkUrl = null)} />
{/if}

<style>
	/*
	 * The app resets every element to border-box; pdf.js sizes a page by its content. `:where`
	 * gives this no weight, so pdf.js's own box-sizing rules (bordered links) win over it, and
	 * it still wins over the reset, which is in a cascade layer.
	 */
	:global(:where(.cerea-pdf .pdfViewer .page, .cerea-pdf .pdfViewer .page *)) {
		box-sizing: content-box;
	}
	/* pdf.js's play button for embedded media, which `pdfViewer.ts` gives nothing to play. */
	:global(.cerea-pdf .mediaAnnotation) {
		display: none;
	}
	/* The viewer's stylesheet sets `color-scheme` on its root; follow the app's theme. */
	:global(.cerea-pdf.cerea-pdf) {
		color-scheme: inherit;
	}
</style>
