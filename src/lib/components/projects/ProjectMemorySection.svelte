<!--
	A project's shared notes, as a section of the project page.

	Everyone who can see the project can read and add here; a note's author and
	the project's owner can edit or delete it (see `#lib/types/ProjectMemory.ts`),
	so each note carries its author, the chat it
	came from when the assistant wrote it, and its date: with more than one
	person writing into one list, "who put that there" is the first question.

	Like the personal Memory screen, what is drawn is exactly what the model is
	given. The whole list is injected, and notes past the prompt budget are
	marked as no longer sent using the same arithmetic the server builds the
	block with (`#lib/utils/memoryBudget.ts`) — two copies of it would drift, and a
	screen that disagreed with the prompt would be worse than none.

	Loads in `onMount` for the reason every manager does: this renders under
	SSR as part of a page, where a relative fetch has no origin.
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "#lib/components/skeleton/SkeletonRows.svelte";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDate, formatNumber } from "#lib/i18n/format.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import {
		PROJECT_MEMORY_BLOCK_MAX_CHARS,
		PROJECT_MEMORY_MAX_NOTES,
		PROJECT_MEMORY_TEXT_MAX_CHARS,
	} from "#lib/types/Memory.ts";
	import type { z } from "zod";
	import type { listProjectNotesEndpoint } from "#lib/api/v3/projectContent.ts";
	import { apiV3 } from "#lib/utils/apiV3.ts";
	import { errorSentence } from "#lib/utils/apiV3Sentence.ts";
	import { allPages, projectPath } from "#lib/utils/projectsApi.ts";
	import { fitMemoriesToBudget } from "#lib/utils/memoryBudget.ts";
	import LucideBrain from "~icons/lucide/brain";
	import LucidePlus from "~icons/lucide/plus";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideX from "~icons/lucide/x";
	import Modal from "#lib/components/Modal.svelte";

	type NotesPage = z.output<typeof listProjectNotesEndpoint.response>;
	type ProjectNote = NotesPage["items"][number];

	interface Props {
		projectId: string;
	}

	let { projectId }: Props = $props();

	let notes = $state<ProjectNote[]>([]);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let failure = $state<string | null>(null);
	let adding = $state(false);
	let draft = $state("");
	let editingId = $state<string | null>(null);
	let editDraft = $state("");
	let busy = $state(false);
	/** The note shown in full in the overlay; the row only previews it. */
	let openId = $state<string | null>(null);
	const openNote = $derived(notes.find((note) => note.id === openId) ?? null);

	const budget = $derived(
		fitMemoriesToBudget(
			notes.map((note) => note.text),
			PROJECT_MEMORY_BLOCK_MAX_CHARS
		)
	);
	const omitted = $derived(
		new Set(notes.map((_, index) => index).filter((index) => !budget.included.includes(index)))
	);

	const root = $derived(`${projectPath(projectId)}/memory`);
	const notePath = (id: string) => `${root}/${encodeURIComponent(id)}`;

	/** The server's sentence, or the status where something else answered. */
	const sentence = (err: unknown, fallback: string) =>
		errorSentence(err, fallback, (status) => m["projects.notes.error_status"]({ status }));

	onMount(async () => {
		try {
			notes = (await allPages<NotesPage>(root, 100)).items;
		} catch (err) {
			failure = sentence(err, m["projects.notes.load_failed"]());
		} finally {
			loading = false;
		}
	});

	async function add() {
		const text = draft.trim();
		if (!text || busy) return;
		busy = true;
		failure = null;
		try {
			const created = await apiV3<ProjectNote>(root, { method: "POST", body: { text } });
			// Appended, not reloaded: oldest-first, and this is the newest. A
			// duplicate the server recognised comes back as the existing row.
			notes = notes.some((note) => note.id === created.id) ? notes : [...notes, created];
			draft = "";
			adding = false;
		} catch (err) {
			failure = sentence(err, m["projects.notes.add_failed"]());
		} finally {
			busy = false;
		}
	}

	async function saveEdit(id: string) {
		const text = editDraft.trim();
		if (!text || busy) return;
		busy = true;
		failure = null;
		try {
			const updated = await apiV3<ProjectNote>(notePath(id), { method: "PATCH", body: { text } });
			notes = notes.map((note) => (note.id === id ? updated : note));
			editingId = null;
		} catch (err) {
			failure = sentence(err, m["projects.notes.edit_failed"]());
		} finally {
			busy = false;
		}
	}

	async function remove(note: ProjectNote) {
		if (busy) return;
		busy = true;
		failure = null;
		try {
			await apiV3(notePath(note.id), { method: "DELETE" });
			notes = notes.filter((row) => row.id !== note.id);
			if (openId === note.id) closeNote();
		} catch (err) {
			failure = sentence(err, m["projects.notes.delete_failed"]());
		} finally {
			busy = false;
		}
	}

	function openFull(note: ProjectNote, edit = false) {
		openId = note.id;
		editingId = edit ? note.id : null;
		editDraft = note.text;
	}

	function closeNote() {
		openId = null;
		editingId = null;
	}

	function who(note: ProjectNote): string {
		const name = note.mine ? m["projects.notes.you"]() : note.author;
		return note.source === "user"
			? m["projects.notes.added_by"]({ who: name })
			: m["projects.notes.remembered_by"]({ who: name });
	}

	function date(iso: string): string {
		return formatDate(iso, { year: "numeric", month: "short", day: "numeric" });
	}
</script>

<div data-testid="project-memory">
	<div class="mb-3 flex items-center justify-between gap-3">
		<h3 class="{s.SECTION_TITLE} mb-0">{m["projects.notes.title"]({ count: notes.length })}</h3>
		<button
			type="button"
			class={s.SECONDARY}
			disabled={loading || notes.length >= PROJECT_MEMORY_MAX_NOTES}
			onclick={() => {
				adding = true;
				draft = "";
			}}
		>
			<LucidePlus class="size-4" />
			{m["projects.notes.add"]()}
		</button>
	</div>

	{#if failure}
		<p class="{s.ERROR} mb-3" role="alert">{failure}</p>
	{/if}

	{#if adding}
		<div class="mb-3 rounded-lg bg-sunken p-4">
			<label class={s.LABEL} for="project-memory-draft">{m["projects.notes.new.label"]()}</label>
			<textarea
				id="project-memory-draft"
				class={s.INPUT}
				rows="3"
				bind:value={draft}
				maxlength={PROJECT_MEMORY_TEXT_MAX_CHARS}
				placeholder={m["projects.notes.new.placeholder"]()}
			></textarea>
			<p class={s.HINT}>
				{m["projects.notes.new.hint"]()}
			</p>
			<div class="mt-3 flex gap-2">
				<button type="button" class={s.PRIMARY} disabled={!draft.trim() || busy} onclick={add}>
					{m["projects.notes.save"]()}
				</button>
				<button type="button" class={s.SECONDARY} onclick={() => (adding = false)}>
					{m["projects.notes.cancel"]()}
				</button>
			</div>
		</div>
	{/if}

	{#if sk.visible}
		<SkeletonBusy label={m["projects.notes.loading"]()}>
			<SkeletonRows count={3} rowHeight="3rem" />
		</SkeletonBusy>
	{:else if loading}
		<!-- inside the delay: nothing yet -->
	{:else if notes.length === 0}
		<div class={s.EMPTY}>
			<LucideBrain class={s.EMPTY_ICON} />
			<p class={s.EMPTY_TITLE}>{m["projects.notes.empty.title"]()}</p>
			<p class={s.EMPTY_DETAIL}>
				{m["projects.notes.empty.detail"]()}
			</p>
		</div>
	{:else}
		{#if budget.omitted > 0}
			<p class="{s.NOTICE} mb-3">
				{m["projects.notes.budget"]({
					used: budget.included.length,
					omitted: budget.omitted,
				})}
			</p>
		{/if}
		<ul class="divide-y divide-line">
			{#each notes as note, index (note.id)}
				<li class="flex flex-col gap-2 py-1 sm:flex-row sm:items-start sm:gap-3">
					<button
						type="button"
						class="-mx-2 min-w-0 flex-1 rounded-lg px-2 py-2 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
						data-testid="project-memory-row"
						onclick={() => openFull(note)}
					>
						<span
							class="line-clamp-2 text-sm break-words whitespace-pre-wrap text-ink {omitted.has(
								index
							)
								? 'opacity-60'
								: ''}"
						>
							{note.text}
						</span>
						<span class="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-ink-muted">
							<span>{who(note)} · {date(note.createdAt)}</span>
							{#if omitted.has(index)}
								<span class="{s.PILL} {s.PILL_TONES.bad}">{m["projects.notes.unused"]()}</span>
							{/if}
						</span>
					</button>
					{#if note.canManage}
						<div class="flex flex-wrap gap-2 pb-2 sm:shrink-0 sm:pt-2">
							<button type="button" class={s.CARD_ACTION} onclick={() => openFull(note, true)}>
								<LucidePencil class="size-3.5" />
								{m["projects.notes.edit"]()}
							</button>
							<button
								type="button"
								class={s.CARD_ACTION_DANGER}
								disabled={busy}
								onclick={() => remove(note)}
							>
								<LucideTrash2 class="size-3.5" />
								{m["projects.notes.delete"]()}
							</button>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
	<p class="{s.HINT} mt-2">
		{m["projects.notes.footer"]({ max: formatNumber(PROJECT_MEMORY_MAX_NOTES) })}
	</p>
</div>

{#if openNote}
	<Modal sheet width="w-full sm:max-w-xl" labelledBy="project-note-title" onclose={closeNote}>
		<div
			class="flex flex-col gap-4 p-5 max-sm:min-h-[90dvh] sm:p-6"
			data-testid="project-note-dialog"
		>
			<div class="flex items-start justify-between gap-3">
				<h2 id="project-note-title" class="text-md font-semibold text-ink">
					{m["projects.notes.detail_title"]()}
				</h2>
				<button
					type="button"
					class="rounded-lg p-1 text-ink-muted hover:bg-hover hover:text-ink"
					aria-label={m["projects.notes.close"]()}
					onclick={closeNote}
				>
					<LucideX class="size-5" />
				</button>
			</div>
			{#if failure}
				<p class={s.ERROR} role="alert">{failure}</p>
			{/if}
			{#if editingId === openNote.id}
				<textarea
					class={s.INPUT}
					rows="8"
					aria-label={m["projects.notes.edit_label"]()}
					bind:value={editDraft}
					maxlength={PROJECT_MEMORY_TEXT_MAX_CHARS}
				></textarea>
				<div class="flex gap-2">
					<button
						type="button"
						class={s.PRIMARY}
						disabled={!editDraft.trim() || busy}
						onclick={() => saveEdit(openNote.id)}
					>
						{m["projects.notes.save"]()}
					</button>
					<button type="button" class={s.SECONDARY} onclick={() => (editingId = null)}>
						{m["projects.notes.cancel"]()}
					</button>
				</div>
			{:else}
				<p class="text-sm break-words whitespace-pre-wrap text-ink">{openNote.text}</p>
				<div class="flex flex-wrap items-center gap-1.5 text-xs text-ink-muted">
					<span>{who(openNote)} · {date(openNote.createdAt)}</span>
					{#if openNote.conversationId}
						<a class="underline" href="{base}/conversation/{openNote.conversationId}">
							{m["projects.notes.source_chat"]()}
						</a>
					{/if}
				</div>
				<div class="mt-auto flex flex-wrap gap-2">
					{#if openNote.canManage}
						<button
							type="button"
							class={s.CARD_ACTION}
							onclick={() => {
								editingId = openNote.id;
								editDraft = openNote.text;
							}}
						>
							<LucidePencil class="size-3.5" />
							{m["projects.notes.edit"]()}
						</button>
						<button
							type="button"
							class={s.CARD_ACTION_DANGER}
							disabled={busy}
							onclick={() => remove(openNote)}
						>
							<LucideTrash2 class="size-3.5" />
							{m["projects.notes.delete"]()}
						</button>
					{/if}
				</div>
			{/if}
		</div>
	</Modal>
{/if}
