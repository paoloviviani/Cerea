<!--
	A project's files, as a section of the project page (ADR 0137).

	The documents of the project's own searchable space: every file is read,
	indexed and searched by the chats of the project, and a member can **pin**
	one so its whole text goes into every prompt instead, under a budget with a
	bar and a warning that large context costs on every message. Individual files
	only (no folders). The quota (files, size) is fixed and shown.

	Everyone who can see the project can add, so each row carries who added it;
	the person who added a file and the owner can pin, retry and remove it (the
	server decides, `canManage` is only what the page shows). One request per
	file, so each file gets its own outcome and a refusal of the third does not
	discard the first two. A file is read and indexed behind its upload: the page
	follows the list while any file is still preparing.

	The space's search index (its state, reindex and the embedding model) sits
	under the list for everyone who can see it.

	Loads in `onMount`, like every manager: a page body runs under SSR, where a
	relative fetch has no origin.
-->
<script lang="ts">
	import { delayedLoading } from "$lib/utils/delayedLoading.svelte";
	import SkeletonBusy from "$lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "$lib/components/skeleton/SkeletonRows.svelte";
	import { onMount } from "svelte";
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import Rich from "$lib/i18n/Rich.svelte";
	import { formatNumber } from "$lib/i18n/format";
	import * as s from "$lib/components/overlay/styles";
	import { KNOWLEDGE_ACCEPT } from "$lib/constants/mime";
	import {
		PROJECT_DOCUMENTS_MAX_CHARS,
		PROJECT_DOCUMENTS_WARN_CHARS,
		PROJECT_FILE_MAX_MB,
		PROJECT_FILES_MAX_COUNT,
	} from "$lib/types/Memory";
	import type { ProjectFilesPage, ProjectFileView } from "$lib/types/ProjectFile";
	import { readDrop } from "$lib/utils/droppedFiles";
	import { visibleInterval } from "$lib/utils/visibleInterval";
	import ProjectPastChatsIndex from "./ProjectPastChatsIndex.svelte";
	import LucideFileText from "~icons/lucide/file-text";
	import CarbonAdd from "~icons/carbon/add";
	import CarbonTrashCan from "~icons/carbon/trash-can";
	import CarbonWarning from "~icons/carbon/warning-alt";
	import CarbonPin from "~icons/carbon/pin";

	interface Props {
		projectId: string;
		/** The project has been shared: members may lack the index's model. */
		shared?: boolean;
		/** Show the search index card (the knowledge pipeline is on). */
		showIndex?: boolean;
	}

	let { projectId, shared = false, showIndex = true }: Props = $props();

	let documents = $state<ProjectFileView[]>([]);
	let used = $state(0);
	let maxFiles = $state(PROJECT_FILES_MAX_COUNT);
	let maxMb = $state(PROJECT_FILE_MAX_MB);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let busy = $state(false);
	let dragging = $state(false);
	let failure = $state<string | null>(null);
	/** One line per refused file, kept until the next upload. */
	let refused = $state<string[]>([]);
	let input: HTMLInputElement | undefined = $state();

	const number = (n: number) => formatNumber(n);
	const percent = $derived(Math.min(100, (used / PROJECT_DOCUMENTS_MAX_CHARS) * 100));
	const warn = $derived(used > PROJECT_DOCUMENTS_WARN_CHARS);
	const fileCount = $derived(documents.length);

	async function api<T>(
		path: string,
		init?: { method?: string; body?: FormData; json?: unknown }
	): Promise<T> {
		const response = await fetch(`${base}/api/v2/projects/${projectId}/documents${path}`, {
			method: init?.method,
			...(init?.json === undefined
				? { body: init?.body }
				: { headers: { "content-type": "application/json" }, body: JSON.stringify(init.json) }),
		});
		if (!response.ok) {
			const parsed = (await response.json().catch(() => null)) as { message?: string } | null;
			throw new Error(
				parsed?.message ?? m["projects.documents.error_status"]({ status: response.status })
			);
		}
		return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
	}

	function applyPage(page: ProjectFilesPage) {
		documents = page.documents;
		used = page.usedChars;
		maxFiles = page.maxFiles;
		maxMb = page.maxFileMb;
	}

	// A file is read and indexed behind its upload: follow the list until none is preparing.
	$effect(() => {
		if (!documents.some((doc) => doc.status === "pending")) return;
		return visibleInterval(() => {
			void api<{ data: ProjectFilesPage }>("")
				.then((page) => applyPage(page.data))
				.catch(() => undefined);
		}, 3000);
	});

	onMount(async () => {
		try {
			applyPage((await api<{ data: ProjectFilesPage }>("")).data);
		} catch (err) {
			failure = err instanceof Error ? err.message : m["projects.documents.load_failed"]();
		} finally {
			loading = false;
		}
	});

	async function upload(files: File[]) {
		if (files.length === 0 || busy) return;
		busy = true;
		failure = null;
		refused = [];
		for (const file of files) {
			if (file.size > maxMb * 1024 * 1024) {
				refused = [
					...refused,
					m["projects.documents.too_large"]({ name: file.name, mb: formatNumber(maxMb) }),
				];
				continue;
			}
			try {
				const body = new FormData();
				body.set("file", file);
				const added = (
					await api<{ data: { document: ProjectFileView; usedChars: number } }>("", {
						method: "POST",
						body,
					})
				).data;
				documents = [...documents, added.document];
				used = added.usedChars;
			} catch (err) {
				refused = [
					...refused,
					err instanceof Error
						? err.message
						: m["projects.documents.upload_failed"]({ name: file.name }),
				];
			}
		}
		busy = false;
	}

	function picked() {
		const files = [...(input?.files ?? [])];
		if (input) input.value = "";
		void upload(files);
	}

	function dropped(event: DragEvent) {
		event.preventDefault();
		dragging = false;
		if (!event.dataTransfer) return;
		const { files, folders } = readDrop(event.dataTransfer);
		if (folders > 0) {
			failure = m["projects.documents.folder_refusal"]();
			refused = [];
		}
		void upload(files);
	}

	async function remove(doc: ProjectFileView) {
		if (!confirm(m["projects.documents.remove_confirm"]({ name: doc.name }))) return;
		failure = null;
		try {
			await api(`/${doc.id}`, { method: "DELETE" });
			documents = documents.filter((entry) => entry.id !== doc.id);
			recount();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["projects.documents.remove_failed"]();
		}
	}

	function recount() {
		used = documents.reduce((sum, entry) => sum + (entry.pinned ? entry.chars : 0), 0);
	}

	async function pin(doc: ProjectFileView, pinned: boolean) {
		failure = null;
		try {
			const changed = (
				await api<{ data: ProjectFileView }>(`/${doc.id}`, { method: "PATCH", json: { pinned } })
			).data;
			documents = documents.map((entry) => (entry.id === doc.id ? changed : entry));
			recount();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["projects.documents.pin_failed"]();
		}
	}

	async function retry(doc: ProjectFileView) {
		failure = null;
		try {
			const changed = (await api<{ data: ProjectFileView }>(`/${doc.id}/retry`, { method: "POST" }))
				.data;
			documents = documents.map((entry) => (entry.id === doc.id ? changed : entry));
		} catch (err) {
			failure = err instanceof Error ? err.message : m["projects.documents.pin_failed"]();
		}
	}
</script>

{#snippet strong(text: string)}<strong>{text}</strong>{/snippet}

<div data-testid="project-documents">
	<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
		<h3 class="{s.SECTION_TITLE} mb-0">
			{m["projects.documents.title"]({ count: documents.length })}
		</h3>
		<button type="button" class={s.SECONDARY} disabled={busy} onclick={() => input?.click()}>
			<CarbonAdd class="size-4" />
			{busy ? m["projects.documents.adding"]() : m["projects.documents.add"]()}
		</button>
		<!-- Files only, any number: no `webkitdirectory`, on purpose. -->
		<input
			bind:this={input}
			type="file"
			multiple
			accept={KNOWLEDGE_ACCEPT}
			class="hidden"
			data-testid="project-documents-input"
			onchange={picked}
		/>
	</div>

	<p class="mb-3 text-xs text-ink-muted">
		<Rich
			parts={m["projects.documents.description"].parts({
				mb: formatNumber(maxMb),
				max: formatNumber(maxFiles),
			})}
			tags={{ strong }}
		/>
	</p>
	<p class="mb-3 text-xs text-ink-muted" data-testid="project-files-quota">
		{m["projects.documents.quota"]({ count: number(fileCount), max: number(maxFiles) })}
	</p>

	<div class="mb-3">
		<div class="mb-1 flex justify-between text-xs text-ink-muted">
			<span>
				{m["projects.documents.usage"]({
					used: number(used),
					max: number(PROJECT_DOCUMENTS_MAX_CHARS),
				})}
			</span>
		</div>
		<div
			class="h-2 overflow-hidden rounded-full bg-sunken"
			role="progressbar"
			aria-label={m["projects.documents.usage_label"]()}
			aria-valuemin={0}
			aria-valuemax={PROJECT_DOCUMENTS_MAX_CHARS}
			aria-valuenow={used}
		>
			<div
				class="h-full rounded-full {warn ? 'bg-amber-500' : 'bg-accent-solid'}"
				style="width: {percent}%"
			></div>
		</div>
		{#if warn}
			<p class="mt-1.5 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
				<CarbonWarning class="mt-0.5 size-3.5 shrink-0" />
				{m["projects.documents.warn"]()}
			</p>
		{/if}
	</div>

	{#if failure}
		<p class="{s.ERROR} mb-3" role="alert">{failure}</p>
	{/if}
	{#each refused as line (line)}
		<p class="{s.ERROR} mb-2" role="alert">{line}</p>
	{/each}

	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		ondragover={(event) => {
			event.preventDefault();
			dragging = true;
		}}
		ondragleave={() => (dragging = false)}
		ondrop={dropped}
		class={dragging ? "rounded-lg ring-2 ring-accent" : ""}
		data-testid="project-documents-drop"
	>
		{#if sk.visible}
			<SkeletonBusy label={m["projects.documents.loading"]()}>
				<SkeletonRows count={3} rowHeight="3rem" />
			</SkeletonBusy>
		{:else if loading}
			<!-- inside the delay: nothing yet -->
		{:else if documents.length === 0}
			<div class={s.EMPTY}>
				<LucideFileText class={s.EMPTY_ICON} />
				<p class={s.EMPTY_TITLE}>{m["projects.documents.empty.title"]()}</p>
				<p class={s.EMPTY_DETAIL}>
					{m["projects.documents.empty.detail"]()}
				</p>
				<button type="button" class={s.PRIMARY} disabled={busy} onclick={() => input?.click()}>
					<CarbonAdd class="size-4" />
					{m["projects.documents.add"]()}
				</button>
			</div>
		{:else}
			<ul class="space-y-2">
				{#each documents as doc (doc.id)}
					<li class={s.card(doc.status !== "failed")}>
						<div
							class="flex flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
						>
							<div class="min-w-0 flex-1">
								<p class="flex items-center gap-1.5 text-sm font-medium">
									<span class="truncate" title={doc.name}>{doc.name}</span>
									{#if doc.pinned}
										<span
											class="{s.PILL} {s.PILL_TONES.neutral} shrink-0"
											title={m["projects.documents.pinned"]()}
											data-testid="project-file-pinned"
										>
											<CarbonPin class="mr-0.5 inline size-3" />
											{m["projects.documents.pinned"]()}
										</span>
									{/if}
								</p>
								<p class="text-xs text-ink-muted">
									{#if doc.status === "pending"}
										<span class="{s.PILL} {s.PILL_TONES.busy}"
											>{m["projects.documents.preparing"]()}</span
										>
									{:else if doc.status === "ready"}
										<span class="{s.PILL} {s.PILL_TONES.neutral}"
											>{m["projects.documents.searchable"]()}</span
										>
									{:else}
										<span class="{s.PILL} {s.PILL_TONES.bad}"
											>{doc.hasText
												? m["projects.documents.not_searchable"]()
												: m["projects.documents.unreadable"]()}</span
										>
									{/if}
									{#if doc.chars > 0}
										· {m["projects.documents.chars"]({ count: number(doc.chars) })}
									{/if}
									· {#if doc.origin === "assistant"}
										{doc.mine
											? m["projects.documents.added_by_assistant_mine"]()
											: m["projects.documents.added_by_assistant"]({ who: doc.addedBy })}
										{#if doc.chatId}
											· <a class="underline" href="{base}/conversation/{doc.chatId}"
												>{m["projects.documents.from_chat"]()}</a
											>
										{/if}
									{:else}
										{m["projects.documents.added_by"]({
											who: doc.mine ? m["projects.documents.you"]() : doc.addedBy,
										})}
									{/if}
								</p>
								{#if doc.status === "failed" && doc.error}
									<p class="mt-1 text-xs text-danger">
										{doc.hasText
											? m["projects.documents.failure_note_pinnable"]({ reason: doc.error })
											: m["projects.documents.failure_note"]({ reason: doc.error })}
									</p>
								{/if}
							</div>
							{#if doc.canManage}
								<div class="flex flex-wrap gap-2 self-start sm:shrink-0">
									{#if doc.status === "failed"}
										<button
											type="button"
											class={s.CARD_ACTION}
											aria-label={m["projects.documents.retry_label"]({ name: doc.name })}
											onclick={() => retry(doc)}
										>
											{m["projects.documents.retry"]()}
										</button>
									{/if}
									<button
										type="button"
										class={s.CARD_ACTION}
										disabled={!doc.pinned && !doc.hasText}
										aria-pressed={doc.pinned}
										aria-label={doc.pinned
											? m["projects.documents.unpin_label"]({ name: doc.name })
											: m["projects.documents.pin_label"]({ name: doc.name })}
										onclick={() => pin(doc, !doc.pinned)}
									>
										<CarbonPin class="size-3" />
										{doc.pinned ? m["projects.documents.unpin"]() : m["projects.documents.pin"]()}
									</button>
									<button
										type="button"
										class={s.CARD_DESTRUCTIVE}
										aria-label={m["projects.documents.remove_label"]({ name: doc.name })}
										onclick={() => remove(doc)}
									>
										<CarbonTrashCan class="size-3" />
										{m["projects.documents.remove"]()}
									</button>
								</div>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
	{#if showIndex}
		<div class="mt-4">
			<ProjectPastChatsIndex {projectId} {shared} enabled />
		</div>
	{/if}
</div>
