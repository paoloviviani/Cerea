<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { onDestroy, tick, untrack } from "svelte";
	import { SvelteSet } from "svelte/reactivity";
	import { beforeNavigate } from "$app/navigation";
	import { dataUrlBytes, openPdf } from "#lib/utils/pdfRender.ts";
	import commentIcon from "pdfjs-dist/legacy/web/images/comment-editButton.svg?url";
	import {
		createPdfViewer,
		type PdfMatches,
		type PdfOutlineItem,
		type PdfViewerHandle,
		type PdfViewState,
	} from "#lib/utils/pdfViewer.ts";
	import type { PdfDocument } from "#lib/utils/pdfRender.ts";
	import {
		DEFAULT_TOOL_SETTINGS,
		type AltTextValue,
		type CommentView,
		type PdfEditing,
		type PdfEditState,
		type PdfTool,
		type PdfToolSettings,
		type SignatureInput,
	} from "#lib/utils/pdfEditor.ts";
	import { getPdfAttachmentHost } from "#lib/utils/pdfAttachment.ts";
	import {
		newSaveKey,
		pdfReadOnlyReason,
		readOnlyText,
		savePdf,
		type PdfReadOnlyReason,
	} from "#lib/utils/pdfSave.ts";
	import type { FileArtifactVersion } from "#lib/utils/fileArtifacts.ts";
	import { cacheFileBytes, sha256HexSync } from "#lib/utils/execution/fileIdentity.ts";
	import { runFiles } from "#lib/stores/runFiles.svelte.ts";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { pdfDraft } from "#lib/stores/pdfDraft.svelte.ts";
	import { MessageCodeExecutionUpdateType, MessageUpdateType } from "#lib/types/MessageUpdate.ts";
	import PdfEditBar from "./pdf/PdfEditBar.svelte";
	import PdfCommentDialog from "./pdf/PdfCommentDialog.svelte";
	import PdfSignatureDialog from "./pdf/PdfSignatureDialog.svelte";
	import PdfAltTextDialog from "./pdf/PdfAltTextDialog.svelte";
	import { editorLabel } from "./pdf/editLabels.ts";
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
	 * contents and links. With `edit`, an Edit button turns on pdf.js's editors
	 * and form fields, and Save stores the result as a new version of the file.
	 * pdf.js is loaded the first time a PDF is opened; the setup is in
	 * `#lib/utils/pdfViewer.ts` and `#lib/utils/pdfEditor.ts`.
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
		/**
		 * The newest stored version of a PDF of the user's own conversation (or the newest
		 * attachment): it may be edited, unless it is signed or encrypted. Absent everywhere else.
		 */
		edit?: {
			conversationId: string;
			version: FileArtifactVersion;
			/** Asked on Edit, when the props do not follow newer versions (an attachment). */
			stillLatest?: () => Promise<boolean>;
		};
		/** The hash of a newer version that arrived while this one is being edited. */
		newer?: string;
	}

	let { title, bytes, dataUrl, showDownload = true, edit, newer }: Props = $props();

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

	// ----- editing -----
	/** What Save writes to, taken when the file is opened: it does not follow the props. */
	let target: { conversationId: string; version: FileArtifactVersion } | undefined;
	let canEdit = $state(false);
	let readOnly = $state<PdfReadOnlyReason | null>(null);
	let editing = $state(false);
	let editState = $state<PdfEditState>({
		tool: "select",
		dirty: false,
		canUndo: false,
		canRedo: false,
		hasSelected: false,
	});
	let toolSettings = $state<PdfToolSettings>({ ...DEFAULT_TOOL_SETTINGS });
	let saving = $state(false);
	let saveError = $state("");
	/** The save that failed, with the bytes it made: for Download and for sending it again. */
	let failed = $state.raw<{ state: string; bytes: Uint8Array; key: string } | null>(null);
	/** The component is gone: a save that comes back then still lists its version. */
	let destroyed = false;
	// The chat, for the branch it shows; absent where there is none.
	const chat = getPdfAttachmentHost();
	let notice = $state("");
	let commentView = $state.raw<CommentView | null>(null);
	let commentDialog = $state.raw<{ initial: string; done: (v: string | null) => void } | null>(
		null
	);
	let signatureDialog = $state.raw<{ done: (v: SignatureInput | null) => void } | null>(null);
	let altDialog = $state.raw<{
		initial: AltTextValue;
		done: (v: AltTextValue | null) => void;
	} | null>(null);
	let alertElement: HTMLDivElement | undefined = $state();
	let commentAnchor: HTMLDivElement | undefined = $state();
	/** The open document and what builds viewers on it, for switching to editing. */
	let attach: ((editable: boolean, view?: PdfViewState) => Promise<void>) | undefined;
	/** Offers Edit on the open document when `edit` arrives after it was opened. */
	let offerEdit: (() => Promise<void>) | undefined;
	let reopen: ((view?: PdfViewState) => void) | undefined;
	const unsaved = $derived(editState.dirty);

	// While editing, nothing may move or resize the page area (`pdf-scroll`): a message that
	// comes or goes would move the page under the pen. So messages float over its bottom.
	/** How long a plain notice stays. */
	const NOTICE_MS = 8000;
	$effect(() => {
		if (!notice) return;
		const timer = setTimeout(() => (notice = ""), NOTICE_MS);
		return () => clearTimeout(timer);
	});
	/** The newer version whose message was closed; a later one, or editing again, says it again. */
	let newerClosed = $state<string>();
	$effect(() => {
		if (!(newer && editing)) newerClosed = undefined;
	});

	/** The pointers that went down on the page and are still down. */
	const pointers = new SvelteSet<number>();
	/** Forgets a pointer that is up, however that was learned. */
	const lift = (event: PointerEvent) => pointers.delete(event.pointerId);

	/** One dialog at a time: whatever pdf.js asked for before is cancelled. */
	function ask<T>(open: (done: (value: T | null) => void) => void): Promise<T | null> {
		closeDialogs();
		return new Promise((resolve) => open((value) => resolve(value)));
	}
	function closeDialogs(): void {
		commentDialog?.done(null);
		signatureDialog?.done(null);
		altDialog?.done(null);
		commentDialog = signatureDialog = altDialog = null;
	}

	function editingSetup(): PdfEditing {
		return {
			alert: alertElement as HTMLDivElement,
			commentAnchor: commentAnchor as HTMLDivElement,
			signatureDescription: m["chat.pdf.edit.signature_description"](),
			label: editorLabel,
			onState: (state) => {
				// A change is what the user went on to do: the notice has been read.
				if (state.dirty && !editState.dirty) notice = "";
				editState = state;
			},
			dialogs: {
				comment: (initial) =>
					ask<string>((resolve) => {
						commentDialog = {
							initial,
							done: (value) => {
								commentDialog = null;
								resolve(value);
							},
						};
					}),
				signature: () =>
					ask<SignatureInput>((resolve) => {
						signatureDialog = {
							done: (value) => {
								signatureDialog = null;
								resolve(value);
							},
						};
					}),
				altText: (initial) =>
					ask<AltTextValue>((resolve) => {
						altDialog = {
							initial,
							done: (value) => {
								altDialog = null;
								resolve(value);
							},
						};
					}),
				showComment: (view) => (commentView = view),
			},
		};
	}

	/**
	 * Stops editing and drops the changes: the document is read again from the file, so nothing
	 * of them stays, even where what asked shows the same file.
	 */
	function discard(): void {
		editState = { ...editState, dirty: false };
		reopen?.(handle?.viewState());
	}

	function confirmDiscard(): boolean {
		if (!confirm(m["chat.pdf.edit.leave_confirm"]())) return false;
		discard();
		return true;
	}

	/** Keeps the version shown in place of a newer one (see `pdfDraft`). */
	function hold(): void {
		if (target) pdfDraft.held = { identifier: sidePane.identifier, version: target.version };
	}
	// A newer version does not take the document away from somebody editing it, changed or not:
	// it is held until editing ends (stop, a version that did not open for editing, the viewer
	// going away), the user opens another (the file panel), or a save makes a new one. Nothing
	// that opens by itself replaces it either.
	$effect(() => {
		if (!editing || !target) return;
		const sha256 = target.version.sha256;
		untrack(hold);
		const guard = {
			editing: true,
			dirty: () => unsaved,
			newer: () => !!newer,
			confirm: confirmDiscard,
		};
		sidePane.artifactEditGuard = guard;
		return () => {
			if (pdfDraft.held?.version.sha256 === sha256) pdfDraft.held = null;
			if (sidePane.artifactEditGuard === guard) sidePane.artifactEditGuard = null;
		};
	});

	// Leaving with unsaved changes asks first: another file or version and closing the pane ask
	// the side pane's guard, navigating in the app and closing the tab are caught below.
	$effect(() => {
		if (!unsaved) return;
		untrack(hold);
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	});
	beforeNavigate((navigation) => {
		if (navigation.shallow && navigation.type === "goto") return;
		if (!unsaved) return;
		// A full page load: the browser asks its own question (`beforeunload`).
		if (navigation.willUnload) return;
		if (!confirmDiscard()) navigation.cancel();
	});
	onDestroy(() => {
		destroyed = true;
	});

	async function startEditing(): Promise<void> {
		if (!canEdit || editing || !handle) return;
		notice = "";
		const current = handle;
		if (edit?.stillLatest && !(await edit.stillLatest())) {
			canEdit = false;
			return;
		}
		if (handle !== current || editing) return;
		await attach?.(true, handle.viewState());
		container?.focus({ preventScroll: true });
	}

	function stopEditing(): void {
		if (unsaved) confirmDiscard();
		else discard();
	}

	function runTool(tool: PdfTool): void {
		notice = "";
		commentView = null;
		void handle?.editor?.setTool(tool);
	}

	function comment(): void {
		notice = handle?.editor?.comment() ? "" : m["chat.pdf.edit.comment_hint"]();
	}

	function useSettings(next: PdfToolSettings): void {
		toolSettings = next;
		handle?.editor?.setSettings(next);
	}

	async function save(): Promise<void> {
		const current = handle;
		const editor = current?.editor;
		if (!current || !editor || !target || saving) return;
		saving = true;
		saveError = "";
		notice = "";
		const { conversationId, version } = target;
		// Another file, or no viewer at all, by the time the answer comes.
		const movedOn = () => destroyed || handle !== current;
		let attempt: typeof failed = null;
		try {
			commentView = null;
			closeDialogs();
			if (!editor.commit()) {
				failed = null;
				notice = m["chat.pdf.edit.unchanged"]();
				return;
			}
			// Nothing changes the document until the answer is here.
			editor.lock(true);
			const state = editor.state();
			// Sent again unchanged: the same bytes under the same name, which the server knows.
			attempt =
				failed?.state === state
					? failed
					: { state, bytes: await editor.bytes(), key: newSaveKey() };
			const data = attempt.bytes;
			const result = await savePdf({
				conversationId,
				name: version.name,
				baseSha: version.sha256,
				messageId: version.messageId,
				leafId: chat?.answerMessageId(),
				saveKey: attempt.key,
				bytes: data,
			});
			if (!result.ok) {
				if (movedOn()) return;
				failed = attempt;
				saveError = result.message;
				return;
			}
			if (!movedOn()) {
				failed = null;
				editState = { ...editState, dirty: false };
				editor.markSaved(attempt.state);
			}
			if (result.unchanged) {
				if (!movedOn()) notice = m["chat.pdf.edit.unchanged"]();
				return;
			}
			if (sha256HexSync(data) === result.sha256) cacheFileBytes(result.sha256, data);
			// Listed as a file of the answer it came from, whether or not the pane is still here:
			// the server has the version either way.
			const list = () =>
				runFiles.add(result.update.messageId, {
					type: MessageUpdateType.CodeExecution,
					subtype: MessageCodeExecutionUpdateType.Outputs,
					runKey: result.update.runKey,
					files: result.update.files,
				});
			if (movedOn()) {
				list();
				return;
			}
			const kept = result.supersededVersion ? ` ${m["chat.pdf.edit.superseded"]()}` : "";
			notice = m["chat.pdf.edit.saved"]() + kept;
			pdfDraft.restore = {
				sha256: result.sha256,
				view: current.viewState(),
				notice,
			};
			// The pane moves on to what was saved.
			pdfDraft.held = null;
			list();
			// An attachment is edited in the plain preview: its new version is in the file panel.
			// A file in a folder is stored, and so listed, under its base name.
			if (sidePane.view === "preview" || sidePane.identifier !== result.name) {
				sidePane.openArtifact(result.name);
			} else sidePane.version = null;
		} catch {
			if (!movedOn()) {
				failed = attempt;
				saveError = m["chat.pdf.edit.error_failed"]();
			}
		} finally {
			editor.lock(false);
			// A new document has its own flag (`reset`), maybe for a save of its own.
			if (!movedOn()) saving = false;
		}
	}

	/** The file with the unsaved changes, after a save that failed. */
	async function downloadMine(): Promise<void> {
		const editor = handle?.editor;
		if (!editor || !failed || !target) return;
		try {
			editor.commit();
			// Changed since: the bytes are made again.
			const data = editor.state() === failed.state ? failed.bytes : await editor.bytes();
			const name = target.version.name;
			triggerBrowserDownload(
				name.slice(name.lastIndexOf("/") + 1),
				data.slice() as Uint8Array<ArrayBuffer>
			);
		} catch {
			// Nothing to download.
		}
	}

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
		canEdit = false;
		readOnly = null;
		editing = false;
		editState = {
			tool: "select",
			dirty: false,
			canUndo: false,
			canRedo: false,
			hasSelected: false,
		};
		toolSettings = { ...DEFAULT_TOOL_SETTINGS };
		saveError = "";
		failed = null;
		saving = false;
		notice = "";
		commentView = null;
		closeDialogs();
	}

	/** Open the document and attach a viewer; the returned function undoes both. */
	function open(box: HTMLDivElement, holder: HTMLDivElement, view?: PdfViewState): () => void {
		const abort = new AbortController();
		const { signal } = abort;
		let viewer: PdfViewerHandle | undefined;
		let destroy: (() => Promise<void>) | undefined;
		reset();
		target = edit;
		// After a save the pane opens the new version where the old one was, still editing.
		const saved = pdfDraft.restore?.sha256 === edit?.version.sha256 ? pdfDraft.restore : null;
		if (saved) {
			pdfDraft.restore = null;
			notice = saved.notice;
			view = saved.view;
			// The bar is there from the start, so the page area is the same size as before the save.
			editing = true;
		}

		async function build(doc: PdfDocument, editable: boolean, state?: PdfViewState) {
			viewer?.destroy();
			viewer = handle = undefined;
			editing = editable;
			const built = await createPdfViewer(
				{
					container: box,
					pages: holder,
					doc,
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
					editing: editable ? editingSetup() : undefined,
				},
				signal
			);
			if (state) built.restore(state);
			viewer = handle = built;
		}

		void (async () => {
			try {
				if (!bytes && !dataUrl) {
					status = "error";
					failure = m["chat.pdf.nothing"]();
					return;
				}
				const data = source();
				const opened = await openPdf(data, {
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
				// A file that cannot be checked stays read only.
				const check = async () => {
					if (!target || opened.doc.isPureXfa) return;
					const reason = await pdfReadOnlyReason(opened.doc, data).catch(() => undefined);
					signal.throwIfAborted();
					readOnly = reason ?? null;
					canEdit = reason === null;
				};
				offerEdit = check;
				await check();
				await build(opened.doc, !!saved && canEdit, view);
				attach = (editable, state) => build(opened.doc, editable, state);
				status = "ready";
				// The viewer is usable without the contents: a damaged outline is left out.
				const items = await opened.doc.getOutline().catch(() => null);
				if (!signal.aborted) outline = items ?? [];
			} catch {
				// Closing the pane while loading rejects too, and is not an error.
				if (signal.aborted) return;
				status = "error";
				failure = m["chat.pdf.error"]();
				// Set before loading after a save: there is nothing to edit, or to hold.
				editing = false;
			}
		})();
		return () => {
			attach = offerEdit = undefined;
			viewer?.destroy();
			viewer = handle = undefined;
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
		return untrack(() => {
			let close = open(box, holder);
			reopen = (view) => {
				close();
				close = open(box, holder, view);
			};
			return () => {
				reopen = undefined;
				close();
			};
		});
	});

	// An attachment's `edit` can arrive after the document is open: the file was still being sent
	// when the user opened it. The document is not read again, so its place and zoom stay.
	$effect(() => {
		const late = edit;
		if (!late) return;
		untrack(() => {
			if (target) return;
			target = late;
			// Closed meanwhile rejects, which is not an error.
			void offerEdit?.().catch(() => undefined);
		});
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
	// A card over the page takes no presses while one is down on it: pdf.js draws with the moves
	// that reach the page, so a card that came under the pen would cut the stroke.
	const pointer = $derived(pointers.size > 0 ? "pointer-events-none" : "pointer-events-auto");
	const card =
		"flex min-h-0 w-full max-w-sm items-start gap-1 overflow-auto rounded-xl border border-warn/30 bg-warn-subtle py-1 pr-1 pl-3 text-xs text-warn shadow-lg";
</script>

<svelte:window
	onpointerupcapture={lift}
	onpointercancelcapture={lift}
	onpointermovecapture={(event) => {
		// A release that never reached the page (a menu, another window).
		if (event.buttons === 0) lift(event);
	}}
/>

{#snippet close(onclose: () => void)}
	<button
		type="button"
		class="flex size-8 flex-none items-center justify-center rounded-md hover:bg-hover"
		aria-label={m["app.close"]()}
		title={m["app.close"]()}
		onclick={() => {
			onclose();
			// The button goes away with its card: keep the focus in the viewer.
			container?.focus({ preventScroll: true });
		}}
	>
		<LucideX class="size-4" />
	</button>
{/snippet}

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
	style:--comment-edit-button-icon={`url("${commentIcon}")`}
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
		<span class="ml-auto flex flex-none items-center gap-1">
			{#if status === "ready" && canEdit && !editing}
				<button
					type="button"
					class="btn rounded-lg border border-accent bg-accent-solid px-3 py-1 font-semibold text-white hover:bg-accent-solid-hover"
					aria-label={m["chat.pdf.edit.edit_label"]({ title })}
					onclick={() => void startEditing()}
					data-testid="pdf-edit"
				>
					{m["chat.pdf.edit.edit"]()}
				</button>
			{/if}
			<button
				type="button"
				class={button}
				onclick={openInNewTab}
				aria-label={unsaved
					? `${m["chat.pdf.open_label"]({ title })}. ${m["chat.pdf.edit.open_saved"]()}`
					: m["chat.pdf.open_label"]({ title })}
				title={unsaved ? m["chat.pdf.edit.open_saved"]() : m["chat.pdf.open_title"]()}
			>
				<LucideExternalLink class="size-4" />
				<span class="hidden @xl:inline">{m["chat.pdf.new_tab"]()}</span>
			</button>
			{#if showDownload}
				<button
					type="button"
					class={button}
					onclick={download}
					aria-label={unsaved
						? `${m["chat.pdf.download_label"]({ title })}. ${m["chat.pdf.edit.download_saved"]()}`
						: m["chat.pdf.download_label"]({ title })}
					title={unsaved ? m["chat.pdf.edit.download_saved"]() : m["chat.pdf.download_as"]()}
					data-testid="pdf-download"
				>
					<LucideDownload class="size-4" />
					<span class="hidden @xl:inline">{m["chat.pdf.download"]()}</span>
				</button>
			{/if}
		</span>
	</div>

	{#if editing && (status === "ready" || status === "loading")}
		<PdfEditBar
			{editState}
			settings={toolSettings}
			saving={saving || status !== "ready"}
			ontool={runTool}
			onimage={() => void handle?.editor?.addImage()}
			onsignature={() => void handle?.editor?.addSignature()}
			oncomment={comment}
			onsettings={useSettings}
			onundo={() => handle?.editor?.undo()}
			onredo={() => handle?.editor?.redo()}
			ondelete={() => handle?.editor?.removeSelected()}
			onsave={() => void save()}
			onstop={stopEditing}
		/>
	{/if}
	{#if readOnly && status === "ready"}
		<p
			class="flex-none border-b border-line bg-sunken px-3 py-1.5 text-xs text-ink-muted"
			role="status"
			data-testid="pdf-read-only"
		>
			{readOnlyText(readOnly)}
		</p>
	{/if}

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
			onpointerdowncapture={(event) => pointers.add(event.pointerId)}
		>
			<!-- Nothing is typed or drawn while a save is being made: it would be lost. -->
			<div bind:this={pages} class="pdfViewer" inert={saving}></div>
		</div>
		<div bind:this={alertElement} class="sr-only" aria-live="polite"></div>
		<div bind:this={commentAnchor} id="commentPopup" class="sr-only"></div>

		<!-- Messages float over the bottom of the page and take no room; the comment is the
		     lowest, so nothing covers it and it covers nothing. -->
		<div
			class="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-end gap-2"
		>
			{#if newer && editing && newer !== newerClosed}
				<div class="{card} {pointer}" role="status" data-testid="pdf-newer">
					<p class="min-w-0 flex-1 self-center">
						{unsaved ? m["chat.pdf.edit.newer"]() : m["chat.pdf.edit.newer_clean"]()}
					</p>
					{@render close(() => (newerClosed = newer))}
				</div>
			{/if}
			{#if saveError}
				<div class="{card} {pointer}" role="alert" data-testid="pdf-save-error">
					<p class="min-w-0 flex-1 self-center">
						{saveError}
						{#if failed}
							<button
								type="button"
								class="ml-1 font-semibold underline"
								onclick={() => void downloadMine()}
								data-testid="pdf-download-mine"
							>
								{m["chat.pdf.edit.download_mine"]()}
							</button>
						{/if}
					</p>
					{@render close(() => (saveError = ""))}
				</div>
			{:else if notice}
				<p
					class="max-w-full rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-ink-muted shadow-md"
					role="status"
					data-testid="pdf-notice"
				>
					{notice}
				</p>
			{/if}
			{#if commentView}
				<div
					class="{pointer} flex max-h-[60%] w-full max-w-sm flex-col gap-2 rounded-xl border border-line bg-surface p-3 text-sm shadow-lg"
					role="dialog"
					aria-label={m["chat.pdf.edit.comment_title"]()}
					data-testid="pdf-comment-view"
				>
					<p class="min-h-0 overflow-auto break-words whitespace-pre-wrap text-ink">
						{commentView.text}
					</p>
					<div class="flex flex-wrap justify-end gap-1 text-xs">
						<button type="button" class={button} onclick={() => commentView?.edit()}>
							{m["chat.pdf.edit.comment_edit"]()}
						</button>
						<button type="button" class={button} onclick={() => commentView?.remove()}>
							{m["chat.pdf.edit.comment_delete"]()}
						</button>
						<button type="button" class={button} onclick={() => (commentView = null)}>
							{m["chat.pdf.edit.comment_close"]()}
						</button>
					</div>
				</div>
			{/if}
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

{#if commentDialog}
	<PdfCommentDialog
		initial={commentDialog.initial}
		onclose={(value) => commentDialog?.done(value)}
	/>
{/if}
{#if signatureDialog}
	<PdfSignatureDialog onclose={(value) => signatureDialog?.done(value)} />
{/if}
{#if altDialog}
	<PdfAltTextDialog initial={altDialog.initial} onclose={(value) => altDialog?.done(value)} />
{/if}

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
	/*
	 * pdf.js's own buttons on a note (its toolbar, the comment mark). The app's reset has buttons
	 * inherit the font, and inside a page that is the note's: a line far taller than the button,
	 * which put its icon outside it.
	 */
	:global(.cerea-pdf .pdfViewer button),
	:global(.cerea-pdf .editToolbar) {
		font:
			13px/normal system-ui,
			sans-serif;
	}
	:global(.cerea-pdf .pdfViewer button::before) {
		vertical-align: top;
	}
	/*
	 * The comment mark sits on a white page and takes the note's colour: the dark theme's pale
	 * icon would not show on it.
	 */
	:global(.cerea-pdf.cerea-pdf .pdfViewer .annotationCommentButton) {
		color-scheme: light;
	}
	/* The viewer's stylesheet sets `color-scheme` on its root; follow the app's theme. */
	:global(.cerea-pdf.cerea-pdf) {
		color-scheme: inherit;
	}
</style>
