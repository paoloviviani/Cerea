<!--
	Knowledge bases, in this app's own dialog language, as a workspace tab.

	Three views in one screen rather than three pages: the list, the form that
	creates a base already full of documents, and one base's contents. The MCP
	manager does the same thing with `currentView`, and for the same reason — a
	person managing knowledge is doing one task, and switching screens for each
	step of it would lose their place.

	The gateway owns all of this (ADR 0062): files, extraction, embedding, the
	vector store and the sharing. Everything here is a call to `/api/v3`, which
	uses the session's token server-side.
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonCard from "#lib/components/skeleton/SkeletonCard.svelte";
	import SkeletonRows from "#lib/components/skeleton/SkeletonRows.svelte";
	import { onMount, untrack } from "svelte";
	import { base as appBase } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatNumber } from "#lib/i18n/format.ts";
	import FileDrop from "#lib/components/FileDrop.svelte";
	import { KNOWLEDGE_ACCEPT } from "#lib/constants/mime.ts";
	import type { z } from "zod";
	import type {
		getKnowledgeBaseEndpoint,
		getKnowledgeDocumentTextEndpoint,
		getKnowledgeStatusEndpoint,
		listKnowledgeDocumentsEndpoint,
	} from "#lib/api/v3/knowledge.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import { apiV3All } from "#lib/utils/apiV3Pages.ts";
	import { accountSentence } from "#lib/utils/accountSentence.ts";
	import { removeUploads, uploadAttachment, uploadsSent } from "#lib/utils/apiUpload.ts";
	import { randomUUID } from "#lib/utils/randomUuid.ts";
	import LucidePlus from "~icons/lucide/plus";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import RowMenu from "#lib/components/nav/RowMenu.svelte";
	import EmbeddingModelPicker from "./EmbeddingModelPicker.svelte";
	import DocumentReaderPicker from "./DocumentReaderPicker.svelte";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideCircleCheck from "~icons/lucide/circle-check";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideClock from "~icons/lucide/clock";
	import LucideArrowLeft from "~icons/lucide/arrow-left";
	import LucideShare2 from "~icons/lucide/share-2";
	import LucideFileText from "~icons/lucide/file-text";
	import LucideEye from "~icons/lucide/eye";
	import LucideDownload from "~icons/lucide/download";
	import LucideLibrary from "~icons/lucide/library";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		/** Open straight onto one base, for `/knowledge/<id>`. */
		initialId?: string;
	}

	let { initialId }: Props = $props();

	type View = "list" | "create" | "detail";

	type KnowledgeBase = z.output<typeof getKnowledgeBaseEndpoint.response>;
	type KnowledgeDocument = z.output<
		typeof listKnowledgeDocumentsEndpoint.response
	>["items"][number];
	type KnowledgeStatus = z.output<typeof getKnowledgeStatusEndpoint.response> & {
		/** The document readers this user may choose among. */
		readerIds: string[];
	};

	const sentence = (err: unknown, fallback: string) =>
		err instanceof ApiV3Error
			? accountSentence(err, fallback, () => m["app.login_required"]())
			: fallback;

	const one = (id: string) => `/knowledge-bases/${encodeURIComponent(id)}`;
	const documentPath = (id: string, documentId: string) =>
		`${one(id)}/documents/${encodeURIComponent(documentId)}`;

	const listStores = () => apiV3All<KnowledgeBase>("/knowledge-bases", 500);
	const listDocuments = (id: string) => apiV3All<KnowledgeDocument>(`${one(id)}/documents`, 500);

	/**
	 * The document readers, read when the screen opens: the gateway is not asked at every poll,
	 * only until it has answered once.
	 */
	let readerIds: string[] = [];
	let readersRead = false;
	async function readReaders(): Promise<void> {
		try {
			const readers = await apiV3All<{ id: string }>("/document-readers", 200);
			readerIds = readers.map((reader) => reader.id);
			readersRead = true;
		} catch {
			// What was read before stays offered; with nothing, only the default.
		}
	}

	async function getStatus(): Promise<KnowledgeStatus> {
		const state =
			await apiV3<z.output<typeof getKnowledgeStatusEndpoint.response>>("/knowledge-bases/status");
		return { ...state, readerIds };
	}

	/** Uploaded first, then named: an upload no document takes is given up. */
	async function addDocument(storeId: string, file: File) {
		const signal = new AbortController().signal;
		const uploadId = await uploadAttachment(file, signal, randomUUID(), "knowledge");
		try {
			// No title: the filename stands in, which is what somebody recognises in a citation.
			await apiV3(`${one(storeId)}/documents`, { method: "POST", body: { uploadId } });
		} catch (err) {
			removeUploads([uploadId]);
			throw err;
		}
		uploadsSent([uploadId]);
	}
	// Read once: `initialId` is the address somebody arrived on. A `$derived`
	// here would drag them back to the detail view every time they navigated
	// to the list inside the dialog.
	let view = $state<View>(untrack(() => (initialId ? "detail" : "list")));

	// Everything the person can reach, memory bases included; the screen uses
	// `knowledgeBases` and `memoryBases`, never this directly.
	let allStores = $state<KnowledgeBase[]>([]);
	// A project's past-chat index is not one of the person's knowledge bases:
	// listed apart, read-only, below.
	const stores = $derived(allStores.filter((store) => !store.project));
	const memoryStores = $derived(allStores.filter((store) => store.project));
	let status = $state<KnowledgeStatus | null>(null);
	// The embedder chosen on the create form: "" is the deployment's default.
	let embeddingChoice = $state("");
	// The reader chosen on the create form: "" is the deployment's default.
	let readerChoice = $state("");
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	// The detail view's first load (a base opened from the list, or arrived on by address): its
	// own region. Reopening the same base after an upload or a re-index keeps what is on screen.
	let detailLoading = $state(untrack(() => Boolean(initialId)));
	const detailSk = delayedLoading(() => detailLoading);
	let failure = $state<string | null>(null);

	const indexed = $derived(
		stores.reduce((total, store) => total + store.documentCounts.completed, 0)
	);
	const working = $derived(
		stores.reduce((total, store) => total + store.documentCounts.inProgress, 0)
	);

	// The list's own failure belongs to the list view: with a base opened beside it (a deep link) a
	// list that could not load must not put its banner above a detail that did.
	async function load() {
		if (view === "list") failure = null;
		try {
			const [listed, state] = await Promise.all([listStores(), getStatus(), readReaders()]);
			allStores = listed;
			status = { ...state, readerIds };
		} catch (err) {
			if (view === "list") failure = sentence(err, m["knowledge.manager.unreachable"]());
		} finally {
			loading = false;
		}
	}

	// `onMount`, not the component body: these managers are also rendered as
	// pages (`/knowledge`, `/projects`), and a page body runs on the
	// server, where a relative fetch has no origin to resolve against.
	// `initialId` is the address somebody arrived on, not a prop that changes
	// under the dialog.
	onMount(() => {
		// A base arrived on by address loads beside the list, not after it.
		if (initialId) void openDetail(initialId);
		return load();
	});

	function tone(store: KnowledgeBase): { tone: s.PillTone; label: string } {
		if (store.documentCounts.failed > 0)
			return {
				tone: "bad",
				label: m["knowledge.manager.tone.failed"]({ count: store.documentCounts.failed }),
			};
		if (store.documentCounts.inProgress > 0)
			return {
				tone: "busy",
				label: m["knowledge.manager.tone.indexing"]({ count: store.documentCounts.inProgress }),
			};
		if (store.documentCounts.completed > 0)
			return {
				tone: "good",
				label: m["knowledge.manager.tone.ready"]({ count: store.documentCounts.completed }),
			};
		return { tone: "neutral", label: m["knowledge.manager.tone.empty"]() };
	}

	// ---- create -------------------------------------------------------------
	//
	// One submit, several requests, and that shows rather than hides: a file
	// cannot attach to a base that does not exist, so the base is made first
	// and every later failure is reported *against* it. Discarding a base
	// holding four of five files would be worse than naming the fifth.

	let name = $state("");
	let description = $state("");
	let pending = $state<File[]>([]);
	let note = $state("");
	let busy = $state(false);
	let progress = $state<string | null>(null);
	let rejected = $state<string[]>([]);

	function resetForm() {
		name = "";
		description = "";
		pending = [];
		note = "";
		rejected = [];
		failure = null;
		readerChoice = "";
	}

	// With no deployment default there is nothing to follow: a model is required.
	$effect(() => {
		const first = status?.embeddingModelIds[0];
		if (status && !status.embeddingModelId && !embeddingChoice && first) embeddingChoice = first;
	});

	async function create(event: SubmitEvent) {
		event.preventDefault();
		if (!name.trim()) return;
		busy = true;
		failure = null;
		rejected = [];

		let store: KnowledgeBase;
		try {
			progress = m["knowledge.manager.progress.creating"]();
			store = await apiV3<KnowledgeBase>("/knowledge-bases", {
				method: "POST",
				body: {
					name: name.trim(),
					description: description.trim(),
					...(embeddingChoice ? { embeddingModelId: embeddingChoice } : {}),
					...(readerChoice ? { documentReaderId: readerChoice } : {}),
				},
			});
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.create_failed"]());
			busy = false;
			progress = null;
			return;
		}

		let done = 0;
		for (const file of pending) {
			progress = m["knowledge.manager.progress.uploading"]({
				index: ++done,
				total: pending.length,
				name: file.name,
			});
			try {
				await addDocument(store.id, file);
			} catch (err) {
				rejected = [
					...rejected,
					m["knowledge.manager.rejected.file"]({
						name: file.name,
						reason: sentence(err, m["knowledge.manager.rejected.upload_failed"]()),
					}),
				];
			}
		}

		if (note.trim()) {
			progress = m["knowledge.manager.progress.adding_note"]();
			try {
				await apiV3(`${one(store.id)}/documents/text`, {
					method: "POST",
					body: {
						text: note.trim(),
						// The first line. A note still needs a title to be findable in
						// a list and nameable in a citation; asking for one was
						// busywork on the way to the thing somebody wanted.
						title: note.trim().split("\n")[0].slice(0, 80),
					},
				});
			} catch (err) {
				rejected = [
					...rejected,
					m["knowledge.manager.rejected.note"]({
						reason: sentence(err, m["knowledge.manager.rejected.note_failed"]()),
					}),
				];
			}
		}

		busy = false;
		progress = null;
		await load();
		if (rejected.length === 0) {
			resetForm();
			await openDetail(store.id);
		} else {
			// Held on the form: it is the only place the list of what failed is
			// shown, and closing would take it away.
			failure = m["knowledge.manager.created_partial"]();
		}
	}

	// ---- one base -----------------------------------------------------------

	let current = $state<KnowledgeBase | null>(null);
	let documents = $state<KnowledgeDocument[]>([]);
	// A reindex answers when every document is done, so the list is polled
	// meanwhile: pending, then ready or failed, document by document.
	let reindexing = $state(false);

	/**
	 * Whether anything is still being indexed.
	 *
	 * "Not finished and not failed" rather than a list of the in-progress
	 * names: a status this screen does not know yet is still polled.
	 */
	const indexing = $derived(
		reindexing ||
			working > 0 ||
			documents.some((document) => document.status !== "ready" && document.status !== "failed")
	);

	/**
	 * Refresh the data without disturbing what is on screen.
	 *
	 * Deliberately not `openDetail`, which the Refresh button used to call: that
	 * sets the view and clears `notice` and `failure`, which is right for a
	 * click and wrong on a timer — it would wipe the "Updateing…" line the
	 * reader is in the middle of reading, every few seconds.
	 */
	async function pollOnce() {
		try {
			const [listed, state] = await Promise.all([
				listStores(),
				getStatus(),
				readersRead ? undefined : readReaders(),
			]);
			allStores = listed;
			status = { ...state, readerIds };
			if (current) {
				const [base, docs] = await Promise.all([
					apiV3<KnowledgeBase>(one(current.id)),
					listDocuments(current.id),
				]);
				current = base;
				documents = docs;
			}
		} catch {
			// Swallowed on purpose. A poll is unasked-for, so a failed one must
			// not put an error in front of somebody who did not press anything;
			// the next tick either recovers or the work finishes and polling
			// stops. A failure the reader *caused* still surfaces, because those
			// paths set `failure` themselves.
		}
	}

	/**
	 * Poll while work is outstanding, and only then.
	 *
	 * Ingestion is asynchronous by design — the gateway answers `in_progress`
	 * and the document's status *is* the progress bar — and there was no
	 * polling, so the only way to see a document finish was to press Refresh.
	 * A progress bar that advances when you ask it to is not a progress bar.
	 *
	 * The interval backs off from two seconds to fifteen. A document that has
	 * been extracting for a minute is not about to finish within the next two,
	 * and a dialog left open on a stuck ingestion should not keep asking at the
	 * same rate forever. It is never cancelled on a timeout, though: closing the
	 * dialog stops it, and that is a bound the reader controls. Giving up while
	 * work is genuinely outstanding would put back the state this replaced —
	 * something in progress, and no way to watch it.
	 */
	$effect(() => {
		if (!indexing) return;
		let delay = 2_000;
		let timer: ReturnType<typeof setTimeout>;
		let stopped = false;
		const tick = async () => {
			await pollOnce();
			if (stopped) return;
			delay = Math.min(delay * 1.5, 15_000);
			timer = setTimeout(() => void tick(), delay);
		};
		timer = setTimeout(() => void tick(), delay);
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	});
	/** The groups the user may share with, by name. */
	let groups = $state<{ id: string }[]>([]);
	let shareWith = $state("");
	let shareKind = $state<"user" | "group">("user");
	let notice = $state<string | null>(null);

	async function openDetail(id: string) {
		failure = null;
		notice = null;
		preview = null;
		view = "detail";
		if (current?.id !== id) detailLoading = true;
		try {
			const [base, docs] = await Promise.all([apiV3<KnowledgeBase>(one(id)), listDocuments(id)]);
			current = base;
			documents = docs;
			if (groups.length === 0) {
				try {
					groups = await apiV3All<{ id: string }>("/billing-accounts", 200);
				} catch {
					/* a convenience: the group field falls back to free text */
				}
			}
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.open_failed"]());
		} finally {
			detailLoading = false;
		}
	}

	function backToList() {
		view = "list";
		current = null;
		documents = [];
		failure = null;
		notice = null;
		preview = null;
		void load();
	}

	const canEdit = $derived(current !== null && current.owned);
	// Built with another embedding model or passage prefix than the deployment
	// uses now: the server applies the admin screen's rule.
	const olderModel = $derived(current?.stale === true);
	const anyFailed = $derived(
		documents.some((document) => document.status === "failed") ||
			(current?.documentCounts.failed ?? 0) > 0
	);
	// The owner is offered Reindex up front when it would help, and in the ⋯
	// menu otherwise. Only the owner may run it (the server says so too).
	const reindexNeeded = $derived(olderModel || anyFailed);

	async function addFiles() {
		if (!current || pending.length === 0) return;
		busy = true;
		failure = null;
		const failed: string[] = [];
		let done = 0;
		for (const file of pending) {
			progress = m["knowledge.manager.progress.uploading"]({
				index: ++done,
				total: pending.length,
				name: file.name,
			});
			try {
				await addDocument(current.id, file);
			} catch (err) {
				failed.push(
					m["knowledge.manager.rejected.file"]({
						name: file.name,
						reason: sentence(err, m["knowledge.manager.rejected.upload_failed"]()),
					})
				);
			}
		}
		progress = null;
		pending = [];
		busy = false;
		rejected = failed;
		failure = failed.length > 0 ? m["knowledge.manager.some_failed"]() : null;
		await openDetail(current.id);
	}

	async function addNote(event: SubmitEvent) {
		event.preventDefault();
		if (!current || !note.trim()) return;
		busy = true;
		failure = null;
		try {
			await apiV3(`${one(current.id)}/documents/text`, {
				method: "POST",
				body: { text: note.trim(), title: note.trim().split("\n")[0].slice(0, 80) },
			});
			note = "";
			await openDetail(current.id);
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.add_failed"]());
		} finally {
			busy = false;
		}
	}

	async function removeDocument(id: string) {
		if (!current) return;
		busy = true;
		try {
			await apiV3(documentPath(current.id, id), { method: "DELETE" });
			await openDetail(current.id);
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.remove_failed"]());
		} finally {
			busy = false;
		}
	}

	// ---- open and download --------------------------------------------------
	//
	// The row's two reads. Preview is the stored extracted markdown — what
	// retrieval actually sees — fetched as JSON and shown below the list.
	// Download is the original bytes, served as an attachment by the route, so
	// it goes through a plain anchor rather than the JSON helpers: the browser
	// carries the session and handles the disposition itself.

	type DocumentPreview = z.output<typeof getKnowledgeDocumentTextEndpoint.response>;

	let preview = $state<DocumentPreview | null>(null);
	let previewBusy = $state(false);

	/**
	 * How much of an extract the panel shows. A base can hold megabytes of
	 * markdown and the panel is a glance, not a reader; the count beside the
	 * title keeps the cut honest, and the download below it has no such cut.
	 */
	const PREVIEW_CHARS = 50_000;

	async function openPreview(id: string) {
		if (!current) return;
		previewBusy = true;
		failure = null;
		try {
			preview = await apiV3<DocumentPreview>(`${documentPath(current.id, id)}/text`);
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.preview_failed"]());
		} finally {
			previewBusy = false;
		}
	}

	function closePreview() {
		preview = null;
	}

	function downloadDocument(document: KnowledgeDocument) {
		if (!current) return;
		const link = window.document.createElement("a");
		link.href = `${appBase}/api/v3${documentPath(current.id, document.id)}/content`;
		link.download = document.filename || document.title || m["knowledge.manager.document"]();
		link.rel = "noopener";
		window.document.body.appendChild(link);
		link.click();
		link.remove();
	}

	async function reindex(embeddingModel?: string) {
		if (!current) return;
		const count = documents.length;
		// Moving to another embedder was confirmed inline, by the picker.
		if (embeddingModel === undefined && !confirm(m["knowledge.manager.reindex_confirm"]({ count })))
			return;
		const id = current.id;
		busy = true;
		failure = null;
		reindexing = true;
		try {
			await apiV3(`${one(id)}/reindex`, {
				method: "POST",
				body: embeddingModel === undefined ? {} : { embeddingModelId: embeddingModel },
			});
			notice = null;
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.update_failed"]());
		} finally {
			reindexing = false;
		}
		try {
			await openDetail(id);
		} finally {
			busy = false;
		}
	}

	// A base's reader applies to new uploads only, so no prompt: the choice is
	// saved as it is made, and the hint under the picker says what it covers.
	async function saveReader(choice: string) {
		if (!current) return;
		busy = true;
		failure = null;
		try {
			const saved = await apiV3<KnowledgeBase>(one(current.id), {
				method: "PATCH",
				body: { documentReaderId: choice },
			});
			current = { ...current, documentReaderId: saved.documentReaderId };
			notice = m["knowledge.reader.base_saved"]();
		} catch (err) {
			failure = sentence(err, m["knowledge.reader.save_failed"]());
		} finally {
			busy = false;
		}
	}

	// "Re-read with…": one document at a time, from the stored original.
	let rereading = $state<string | null>(null);
	let rereadChoice = $state("");

	function startReread(document: KnowledgeDocument) {
		rereading = document.id;
		rereadChoice = current?.documentReaderId ?? "";
	}

	async function rereadDocument(id: string) {
		if (!current) return;
		busy = true;
		failure = null;
		try {
			await apiV3(`${documentPath(current.id, id)}/reread`, {
				method: "POST",
				body: { documentReaderId: rereadChoice },
			});
			rereading = null;
			await openDetail(current.id);
		} catch (err) {
			failure = sentence(err, m["knowledge.reader.reread_failed"]());
		} finally {
			busy = false;
		}
	}

	async function retryDocument(id: string) {
		if (!current) return;
		busy = true;
		failure = null;
		try {
			await apiV3(`${documentPath(current.id, id)}/retry`, { method: "POST" });
			await openDetail(current.id);
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.retry_failed"]());
		} finally {
			busy = false;
		}
	}

	async function share(event: SubmitEvent) {
		event.preventDefault();
		if (!current || !shareWith.trim()) return;
		busy = true;
		failure = null;
		notice = null;
		try {
			await apiV3(`${one(current.id)}/shares`, {
				method: "POST",
				body: { kind: shareKind, principal: shareWith.trim() },
			});
			shareWith = "";
			notice = m["knowledge.manager.shared_notice"]();
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.share_failed"]());
		} finally {
			busy = false;
		}
	}

	async function destroy() {
		if (!current) return;
		if (!confirm(m["knowledge.manager.delete_confirm"]({ name: current.name }))) return;
		busy = true;
		try {
			await apiV3(one(current.id), { method: "DELETE" });
			backToList();
		} catch (err) {
			failure = sentence(err, m["knowledge.manager.delete_failed"]());
			busy = false;
		}
	}

	const DOC_STATES = {
		pending: m["knowledge.manager.doc.pending"],
		extracting: m["knowledge.manager.doc.extracting"],
		embedding: m["knowledge.manager.doc.embedding"],
	} as const;

	function docTone(document: KnowledgeDocument): { tone: s.PillTone; label: string } {
		switch (document.status) {
			case "ready":
				return {
					tone: "good",
					label: m["knowledge.manager.doc.passages"]({ count: document.chunkCount }),
				};
			case "failed":
				return { tone: "bad", label: m["knowledge.manager.doc.failed"]() };
			case "pending":
			case "extracting":
			case "embedding":
				return { tone: "busy", label: DOC_STATES[document.status]() };
			default:
				// A status the pipeline added that this screen does not know yet:
				// shown as it came. i18n: server text
				return { tone: "neutral", label: document.status };
		}
	}
</script>

<!-- The workspace tab's card, where the overlay shell used to be. -->
<div class={s.EMBEDDED}>
	<div class={s.PANEL}>
		<div class={s.HEADER}>
			<h2 id="knowledge-panel-title" class={s.TITLE}>
				{#if view === "list"}
					{m["knowledge.manager.title"]()}
				{:else if view === "create"}
					{m["knowledge.manager.new_title"]()}
				{:else}
					{current?.name ?? m["knowledge.manager.fallback_title"]()}
				{/if}
			</h2>
			<p class={s.SUBTITLE}>
				{#if view === "list"}
					{m["knowledge.manager.subtitle"]()}
				{:else if view === "create"}
					{m["knowledge.manager.create_subtitle"]()}
				{:else}
					{current?.description || m["knowledge.manager.detail_subtitle"]()}
				{/if}
			</p>
		</div>

		{#if failure}
			<p class="{s.ERROR} mb-4">{failure}</p>
		{/if}
		{#if rejected.length > 0}
			<ul class="mb-4 {s.TIPS_LIST}">
				{#each rejected as line (line)}
					<li>• {line}</li>
				{/each}
			</ul>
		{/if}

		{#if view === "list"}
			<div class="{s.STRIP} {indexed > 0 ? s.STRIP_ACTIVE : s.STRIP_IDLE}">
				<div class="flex items-center gap-3">
					<div class={s.STRIP_TILE} class:grayscale={indexed === 0}>
						<LucideLibrary class="size-5 text-accent" />
					</div>
					<div>
						<p class={s.STRIP_HEADLINE}>
							{m["knowledge.manager.count"]({ count: stores.length })}
						</p>
						<p class={s.STRIP_DETAIL}>
							{working > 0
								? m["knowledge.manager.ready_working"]({ count: indexed, working })
								: m["knowledge.manager.ready"]({ count: indexed })}
						</p>
					</div>
				</div>
				<div class="flex gap-2">
					<button
						onclick={() => {
							resetForm();
							view = "create";
						}}
						class={s.PRIMARY}
					>
						<LucidePlus class="size-4" />
						{m["knowledge.manager.new"]()}
					</button>
				</div>
			</div>

			<div class={s.STACK}>
				{#if status && !status.ready}
					<p class={s.NOTICE}>
						{m["knowledge.manager.not_ready"]({
							detail: status.detail ?? m["knowledge.manager.not_ready_default"](),
						})}
					</p>
				{/if}

				{#if sk.visible}
					<SkeletonBusy label={m["knowledge.manager.loading"]()}>
						<SkeletonCard count={3} />
					</SkeletonBusy>
				{:else if loading}
					<!-- inside the delay: nothing yet -->
				{:else if stores.length === 0}
					<div class={s.EMPTY}>
						<LucideLibrary class={s.EMPTY_ICON} />
						<p class={s.EMPTY_TITLE}>{m["knowledge.manager.empty.title"]()}</p>
						<p class={s.EMPTY_DETAIL}>{m["knowledge.manager.empty.detail"]()}</p>
						<button
							onclick={() => {
								resetForm();
								view = "create";
							}}
							class={s.PRIMARY}
						>
							<LucidePlus class="size-4" />
							{m["knowledge.manager.empty.create"]()}
						</button>
					</div>
				{:else}
					<div>
						<h3 class={s.SECTION_TITLE}>
							{m["knowledge.manager.list_heading"]({ count: stores.length })}
						</h3>
						<div class={s.GRID}>
							{#each stores as store (store.id)}
								{@const state = tone(store)}
								<button
									type="button"
									onclick={() => openDetail(store.id)}
									class="{s.card(store.documentCounts.completed > 0)} text-left"
								>
									<div class={s.CARD_BODY}>
										<div class="mb-3 min-w-0">
											<div class="mb-0.5 flex items-center gap-2">
												<LucideFileText class="size-4 flex-shrink-0 text-ink-faint" />
												<h3 class={s.CARD_TITLE}>{store.name}</h3>
											</div>
											<p class={s.CARD_SUBTITLE}>
												{store.description ||
													m["knowledge.manager.card.documents"]({
														count: store.documentCounts.total,
													})}
											</p>
										</div>
										<div class="flex flex-wrap items-center gap-2">
											<span class="{s.PILL} {s.PILL_TONES[state.tone]}">
												{#if state.tone === "good"}
													<LucideCircleCheck class="size-3" />
												{:else if state.tone === "busy"}
													<LucideClock class="size-3" />
												{:else if state.tone === "bad"}
													<LucideTriangleAlert class="size-3" />
												{:else}
													<LucideClock class="size-3" />
												{/if}
												{state.label}
											</span>
											{#if !store.owned}
												<span class="{s.PILL} {s.PILL_TONES.neutral}">
													{m["knowledge.manager.card.shared"]({ role: store.role })}
												</span>
											{/if}
										</div>
									</div>
								</button>
							{/each}
						</div>
					</div>
				{/if}

				{#if !loading && memoryStores.length > 0}
					<details class="text-sm" data-testid="memory-bases">
						<summary class="cursor-pointer text-ink-muted">
							{m["knowledge.manager.memory.title"]({ count: memoryStores.length })}
						</summary>
						<p class="mt-2 text-xs text-ink-muted">{m["knowledge.manager.memory.detail"]()}</p>
						<ul class="mt-2 space-y-1">
							{#each memoryStores as store (store.id)}
								<li class="flex flex-wrap items-center justify-between gap-2">
									<span class="min-w-0 truncate">{store.project?.name}</span>
									<a href="{appBase}/projects/{store.project?.id}" class="text-xs text-accent">
										{m["knowledge.manager.memory.open"]()}
									</a>
								</li>
							{/each}
						</ul>
					</details>
				{/if}

				<div class={s.TIPS}>
					<h4 class={s.TIPS_TITLE}>{m["knowledge.manager.tips.title"]()}</h4>
					<ul class={s.TIPS_LIST}>
						<li>{m["knowledge.manager.tips.project"]()}</li>
						<li>{m["knowledge.manager.tips.sharing"]()}</li>
						<li>{m["knowledge.manager.tips.scan"]()}</li>
					</ul>
				</div>
			</div>
		{:else if view === "create"}
			<form class="flex flex-col gap-4" onsubmit={create}>
				<div>
					<label for="kb-name" class={s.LABEL}>{m["knowledge.manager.form.name"]()}</label>
					<input
						id="kb-name"
						class={s.INPUT}
						placeholder={m["knowledge.manager.form.name_placeholder"]()}
						maxlength="128"
						bind:value={name}
						required
						disabled={busy}
					/>
				</div>
				<div>
					<label for="kb-description" class={s.LABEL}>
						{m["knowledge.manager.form.description"]()}
						<span class="font-normal text-ink-faint">{m["knowledge.manager.form.optional"]()}</span>
					</label>
					<input
						id="kb-description"
						class={s.INPUT}
						maxlength="500"
						bind:value={description}
						disabled={busy}
					/>
				</div>

				<EmbeddingModelPicker
					id="kb-embedder"
					models={status?.embeddingModelIds ?? []}
					defaultModel={status?.embeddingModelId ?? null}
					bind:value={embeddingChoice}
					required={!status?.embeddingModelId}
					disabled={busy}
				/>

				<DocumentReaderPicker
					id="kb-reader"
					models={status?.readerIds ?? []}
					defaultReader={status?.defaultDocumentReaderId ?? null}
					bind:value={readerChoice}
					disabled={busy}
				/>

				<div>
					<span class={s.LABEL}>{m["knowledge.manager.form.documents"]()}</span>
					<FileDrop
						bind:files={pending}
						maxBytes={status?.maxDocumentBytes}
						disabled={busy}
						accept={KNOWLEDGE_ACCEPT}
					/>
					<p class={s.HINT}>
						{m["knowledge.manager.form.documents_hint"]()}
					</p>
				</div>

				<div>
					<label for="kb-note" class={s.LABEL}>
						{m["knowledge.manager.form.note"]()}
						<span class="font-normal text-ink-faint">{m["knowledge.manager.form.optional"]()}</span>
					</label>
					<textarea
						id="kb-note"
						class="{s.INPUT} min-h-24"
						placeholder={m["knowledge.manager.form.note_placeholder"]()}
						bind:value={note}
						disabled={busy}
					></textarea>
				</div>

				{#if progress}
					<p class={s.NOTICE}>{progress}</p>
				{/if}

				<div class="flex justify-end gap-2">
					<button type="button" onclick={backToList} disabled={busy} class={s.SECONDARY}>
						{m["knowledge.manager.form.cancel"]()}
					</button>
					<button type="submit" disabled={busy || !name.trim()} class={s.PRIMARY}>
						<LucidePlus class="size-4" />
						{busy ? m["knowledge.manager.form.working"]() : m["knowledge.manager.form.create"]()}
					</button>
				</div>
			</form>
		{:else if detailSk.visible}
			<SkeletonBusy region="knowledge-detail" label={m["knowledge.manager.loading"]()}>
				<div class={s.STACK}>
					<SkeletonCard count={1} />
					<SkeletonRows count={3} rowHeight="3.5rem" />
				</div>
			</SkeletonBusy>
		{:else if !current && detailLoading}
			<!-- inside the delay: nothing yet -->
		{:else if current}
			<div class={s.STACK}>
				<div
					class="{s.STRIP} {current.documentCounts.completed > 0 ? s.STRIP_ACTIVE : s.STRIP_IDLE}"
				>
					<div class="flex items-center gap-3">
						<div class={s.STRIP_TILE} class:grayscale={current.documentCounts.completed === 0}>
							<LucideLibrary class="size-5 text-accent" />
						</div>
						<div>
							<p class={s.STRIP_HEADLINE}>
								{m["knowledge.manager.detail.count"]({ count: current.documentCounts.total })}
							</p>
							<p class={s.STRIP_DETAIL}>
								{m["knowledge.manager.detail.ready"]({ count: current.documentCounts.completed })}
								{#if current.documentCounts.inProgress > 0}
									{m["knowledge.manager.detail.in_progress"]({
										count: current.documentCounts.inProgress,
									})}
								{/if}
								{#if !current.owned}{m["knowledge.manager.detail.shared_as"]({
										role: current.role,
									})}{/if}
							</p>
						</div>
					</div>
					<div class="flex flex-wrap items-center gap-2">
						<button onclick={backToList} class={s.SECONDARY}>
							<LucideArrowLeft class="size-4" />
							{m["knowledge.manager.detail.all"]()}
						</button>
						{#if current.owned && reindexNeeded}
							<button onclick={() => reindex()} disabled={busy} class={s.SECONDARY}>
								<LucideRefreshCw class="size-4" />
								{m["knowledge.manager.detail.reindex"]()}
							</button>
						{/if}
						{#if canEdit}
							<!-- Next to Reindex, where the person looking for it is:
							     the bottom-of-page placement hid it under Share, and
							     a base's owner deletes it once but looks for it more
							     often than that. The confirm says what "everything
							     in it" means, wherever the button sits. -->
							<button onclick={destroy} disabled={busy} class={s.CARD_DESTRUCTIVE}>
								<LucideTrash2 class="size-3" />
								{m["knowledge.manager.detail.delete"]()}
							</button>
						{/if}
						{#if current.owned && !reindexNeeded}
							<RowMenu label={current.name}>
								{#snippet children(close)}
									<button
										type="button"
										role="menuitem"
										disabled={busy}
										onclick={() => {
											close();
											void reindex();
										}}
										class="flex h-8 w-full items-center gap-2 px-3 text-left text-sm text-ink-muted hover:bg-hover disabled:opacity-50"
									>
										<LucideRefreshCw class="size-3.5" />
										{m["knowledge.manager.detail.reindex"]()}
									</button>
								{/snippet}
							</RowMenu>
						{/if}
					</div>
				</div>

				{#if olderModel}
					<p class={s.NOTICE} data-testid="kb-older-model">
						{m["knowledge.manager.older_model"]()}
					</p>
				{/if}
				{#if notice}
					<p class={s.NOTICE}>{notice}</p>
				{/if}

				{#if canEdit}
					<div>
						<h3 class={s.SECTION_TITLE}>{m["knowledge.manager.add.title"]()}</h3>
						<FileDrop
							bind:files={pending}
							maxBytes={status?.maxDocumentBytes}
							disabled={busy}
							accept={KNOWLEDGE_ACCEPT}
						/>
						{#if progress}
							<p class="{s.NOTICE} mt-2">{progress}</p>
						{/if}
						{#if pending.length > 0}
							<div class="mt-2 flex justify-end">
								<button onclick={addFiles} disabled={busy} class={s.PRIMARY}>
									<LucidePlus class="size-4" />
									{m["knowledge.manager.add.files"]({ count: pending.length })}
								</button>
							</div>
						{/if}
						<form class="mt-3 flex flex-col gap-2" onsubmit={addNote}>
							<textarea
								class="{s.INPUT} min-h-20"
								placeholder={m["knowledge.manager.add.note_placeholder"]()}
								bind:value={note}
								disabled={busy}
							></textarea>
							<div class="flex justify-end">
								<button type="submit" disabled={busy || !note.trim()} class={s.SECONDARY}>
									{m["knowledge.manager.add.note"]()}
								</button>
							</div>
						</form>
					</div>
				{/if}

				<div>
					<h3 class={s.SECTION_TITLE}>
						{m["knowledge.manager.docs.title"]({ count: documents.length })}
					</h3>
					{#if documents.length === 0}
						<div class={s.EMPTY}>
							<LucideFileText class={s.EMPTY_ICON} />
							<p class={s.EMPTY_TITLE}>{m["knowledge.manager.docs.empty.title"]()}</p>
							<p class={s.EMPTY_DETAIL}>
								{m["knowledge.manager.docs.empty.detail"]()}
							</p>
						</div>
					{:else}
						<ul class="space-y-2">
							{#each documents as document (document.id)}
								{@const state = docTone(document)}
								<li class={s.card(false)}>
									<div
										class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5"
									>
										<div class="min-w-0 flex-1 basis-40">
											<p class={s.CARD_TITLE}>
												{document.title ||
													document.filename ||
													m["knowledge.manager.docs.untitled"]()}
											</p>
											<div class="mt-1 flex flex-wrap items-center gap-2">
												<span class="{s.PILL} {s.PILL_TONES[state.tone]}">
													{#if state.tone === "good"}
														<LucideCircleCheck class="size-3" />
													{:else if state.tone === "bad"}
														<LucideTriangleAlert class="size-3" />
													{:else}
														<LucideClock class="size-3" />
													{/if}
													{state.label}
												</span>
												{#if document.error}
													<span class="text-xs text-danger">
														{document.error}
													</span>
												{/if}
												{#if document.readerFallback && document.documentReaderId}
													<span class="text-xs text-warn" data-testid="reader-fallback">
														{m["knowledge.reader.fallback"]({ name: document.documentReaderId })}
													</span>
												{:else if document.documentReaderId && document.status !== "failed"}
													<span class="text-xs text-ink-muted" data-testid="reader-used">
														{m["knowledge.reader.read_with"]({ name: document.documentReaderId })}
													</span>
												{/if}
											</div>
										</div>
										<div class="flex flex-wrap items-center gap-1.5">
											<button
												onclick={() => openPreview(document.id)}
												disabled={previewBusy}
												class={s.CARD_ACTION}
												aria-label={m["knowledge.manager.docs.open_label"]({
													name:
														document.title ||
														document.filename ||
														m["knowledge.manager.document"](),
												})}
											>
												<LucideEye class="size-3" />
												{m["knowledge.manager.docs.open"]()}
											</button>
											{#if document.hasFile}
												<button
													onclick={() => downloadDocument(document)}
													class={s.CARD_ACTION}
													aria-label={m["knowledge.manager.docs.download_label"]({
														name:
															document.title ||
															document.filename ||
															m["knowledge.manager.document"](),
													})}
												>
													<LucideDownload class="size-3" />
													{m["knowledge.manager.docs.download"]()}
												</button>
											{/if}
											{#if canEdit && document.status === "failed"}
												<button
													onclick={() => retryDocument(document.id)}
													disabled={busy}
													class={s.CARD_ACTION}
													aria-label={m["knowledge.manager.docs.retry_label"]({
														name:
															document.title ||
															document.filename ||
															m["knowledge.manager.document"](),
													})}
												>
													<LucideRefreshCw class="size-3" />
													{m["knowledge.manager.docs.retry"]()}
												</button>
											{/if}
											{#if canEdit && document.hasFile && (document.status === "ready" || document.status === "failed")}
												<button
													onclick={() => startReread(document)}
													disabled={busy}
													class={s.CARD_ACTION}
													aria-label={m["knowledge.reader.reread_label"]({
														name:
															document.title ||
															document.filename ||
															m["knowledge.manager.document"](),
													})}
												>
													<LucideRefreshCw class="size-3" />
													{m["knowledge.reader.reread"]()}
												</button>
											{/if}
											{#if canEdit}
												<button
													onclick={() => removeDocument(document.id)}
													disabled={busy}
													class={s.CARD_DESTRUCTIVE}
												>
													<LucideTrash2 class="size-3" />
													{m["knowledge.manager.docs.remove"]()}
												</button>
											{/if}
										</div>
									</div>
									{#if rereading === document.id}
										<div
											class="flex flex-wrap items-end gap-2 border-t border-line px-4 py-2.5"
											data-testid="reread-form"
										>
											<div class="min-w-0 flex-1 basis-56">
												<DocumentReaderPicker
													id="kb-reread-{document.id}"
													models={status?.readerIds ?? []}
													defaultReader={status?.defaultDocumentReaderId ?? null}
													bind:value={rereadChoice}
													disabled={busy}
													label={m["knowledge.reader.reread_pick"]({
														name:
															document.title ||
															document.filename ||
															m["knowledge.manager.document"](),
													})}
												/>
											</div>
											<button
												type="button"
												class={s.PRIMARY}
												disabled={busy}
												onclick={() => rereadDocument(document.id)}
											>
												{m["knowledge.reader.reread_go"]()}
											</button>
											<button type="button" class={s.SECONDARY} onclick={() => (rereading = null)}>
												{m["knowledge.reader.reread_cancel"]()}
											</button>
										</div>
									{/if}
								</li>
							{/each}
						</ul>
					{/if}
				</div>

				{#if preview}
					<div class={s.card(false)}>
						<div class="flex items-center justify-between gap-3 px-4 py-2.5">
							<div class="min-w-0">
								<p class={s.CARD_TITLE}>{preview.title}</p>
								<p class={s.CARD_SUBTITLE}>
									{m["knowledge.manager.preview.subtitle"]({
										name: preview.filename ?? m["knowledge.manager.preview.pasted"](),
										count: formatNumber(preview.chars),
									})}
								</p>
							</div>
							<div class="flex shrink-0 items-center gap-1.5">
								<button onclick={closePreview} class={s.CARD_ACTION}>
									{m["knowledge.manager.preview.close"]()}
								</button>
							</div>
						</div>
						<pre
							class="mx-4 mb-4 scrollbar-custom max-h-96 overflow-auto rounded-lg bg-sunken p-3 text-xs break-words whitespace-pre-wrap text-ink">{preview.text.slice(
								0,
								PREVIEW_CHARS
							)}{preview.text.length > PREVIEW_CHARS
								? `\n\n${m["knowledge.manager.preview.cut"]({
										shown: formatNumber(PREVIEW_CHARS),
										total: formatNumber(preview.chars),
									})}`
								: ""}</pre>
					</div>
				{/if}

				{#if current.owned}
					<div>
						<h3 class={s.SECTION_TITLE}>{m["knowledge.manager.share.title"]()}</h3>
						<form
							class="grid gap-3 sm:grid-cols-[9rem_minmax(0,1fr)_auto] sm:items-end"
							onsubmit={share}
						>
							<div>
								<label for="kb-share-kind" class={s.LABEL}
									>{m["knowledge.manager.share.with"]()}</label
								>
								<select id="kb-share-kind" class={s.SELECT_NATIVE} bind:value={shareKind}>
									<option value="user">{m["knowledge.manager.share.person"]()}</option>
									<option value="group">{m["knowledge.manager.share.group"]()}</option>
								</select>
							</div>
							<div class="min-w-0">
								<label for="kb-share-who" class={s.LABEL}>
									{shareKind === "user"
										? m["knowledge.manager.share.email"]()
										: m["knowledge.manager.share.group_name"]()}
								</label>
								{#if shareKind === "group" && groups.length > 0}
									<select id="kb-share-who" class={s.SELECT_NATIVE} bind:value={shareWith}>
										<option value="">{m["knowledge.manager.share.choose"]()}</option>
										{#each groups as group (group.id)}
											<option value={group.id}>{group.id}</option>
										{/each}
									</select>
								{:else}
									<input
										id="kb-share-who"
										class={s.INPUT}
										placeholder={shareKind === "user"
											? m["knowledge.manager.share.email_placeholder"]()
											: m["knowledge.manager.share.group_placeholder"]()}
										bind:value={shareWith}
									/>
								{/if}
							</div>
							<button
								type="submit"
								disabled={busy || !shareWith.trim()}
								class="{s.PRIMARY} max-sm:justify-center"
							>
								<LucideShare2 class="size-4" />
								{m["knowledge.manager.share.button"]()}
							</button>
						</form>
					</div>
				{/if}

				<details class="rounded-lg border border-line bg-surface" data-testid="kb-advanced">
					<summary
						class="flex min-h-11 cursor-pointer items-center px-4 text-sm font-medium text-ink"
					>
						{m["knowledge.manager.advanced"]()}
					</summary>
					<div class="space-y-4 border-t border-line p-4">
						<EmbeddingModelPicker
							id="kb-embedder-current"
							models={status?.embeddingModelIds ?? []}
							defaultModel={status?.embeddingModelId ?? null}
							value={current.embeddingModelChosen ? (current.embeddingModelId ?? "") : ""}
							current={current.embeddingModelId}
							readonly={!current.owned}
							disabled={busy}
							confirmCount={documents.length}
							onconfirm={(choice) => void reindex(choice)}
						/>

						<DocumentReaderPicker
							id="kb-reader-current"
							models={status?.readerIds ?? []}
							defaultReader={status?.defaultDocumentReaderId ?? null}
							value={current.documentReaderId ?? ""}
							readonly={!canEdit}
							disabled={busy}
							hint={m["knowledge.reader.base_hint"]()}
							onchange={(choice) => void saveReader(choice)}
						/>
					</div>
				</details>
			</div>
		{/if}
	</div>
</div>
