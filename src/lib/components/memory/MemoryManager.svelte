<!--
	The Memory tab of the workspace: what is remembered about you, and whether
	anything is remembered at all.

	**The switch lives here, not on the settings page.** Every other user
	preference sits under Settings, and this one deliberately does not: the
	question "is memory on" is inseparable from "what does it currently hold",
	and splitting them across two screens means turning it on without seeing
	what that means, or reading the list without knowing it is inert. The
	control belongs next to the thing it governs.

	**What the model sees is what is drawn here.** Because the whole list is
	injected rather than searched (see `#lib/types/Memory.ts`), this screen can
	be exact rather than indicative — including about the budget: facts past
	it are marked as no longer sent, using the *same* arithmetic the server
	builds the block with (`#lib/utils/memoryBudget.ts`). A screen that quietly
	disagreed with the prompt would be worse than one that said nothing.
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "#lib/components/skeleton/SkeletonRows.svelte";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { apiV3, ApiV3Error } from "#lib/utils/apiV3.ts";
	import { apiV3All } from "#lib/utils/apiV3Pages.ts";
	import { accountSentence } from "#lib/utils/accountSentence.ts";
	import { m } from "#lib/paraglide/messages.js";
	import * as s from "#lib/components/overlay/styles.ts";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import Switch from "#lib/components/Switch.svelte";
	import { MEMORY_MAX_FACTS, MEMORY_TEXT_MAX_CHARS, type MemoryView } from "#lib/types/Memory.ts";
	import { fitMemoriesToBudget } from "#lib/utils/memoryBudget.ts";
	import LucideBrain from "~icons/lucide/brain";
	import LucidePlus from "~icons/lucide/plus";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideX from "~icons/lucide/x";
	import Modal from "#lib/components/Modal.svelte";

	const settings = useSettingsStore();

	let memories = $state<MemoryView[]>([]);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let failure = $state<string | null>(null);
	let adding = $state(false);
	let draft = $state("");
	/** The row being rewritten, by id; at most one at a time. */
	let editingId = $state<string | null>(null);
	let editDraft = $state("");
	let busy = $state(false);
	/** The memory shown in full in the overlay; the row only previews it. */
	let openId = $state<string | null>(null);
	const openMemory = $derived(memories.find((memory) => memory.id === openId) ?? null);

	// The setting is read from the shared store rather than from the list
	// response, so a change made here is reflected everywhere at once and
	// saves through the one debounced path every other preference uses.
	function getEnabled() {
		return $settings.memoryEnabled === true;
	}
	function setEnabled(value: boolean) {
		settings.update((current) => ({ ...current, memoryEnabled: value }));
	}

	const budget = $derived(fitMemoriesToBudget(memories.map((memory) => memory.text)));
	const omitted = $derived(
		new Set(memories.map((_, index) => index).filter((index) => !budget.included.includes(index)))
	);

	const sentence = (err: unknown, fallback: string) =>
		err instanceof ApiV3Error
			? accountSentence(
					err,
					fallback,
					() => m["app.login_required"](),
					(status) => m["memory.manager.error_status"]({ status })
				)
			: err instanceof Error
				? err.message
				: fallback;

	async function load() {
		loading = true;
		failure = null;
		try {
			memories = await apiV3All<MemoryView>("/memories", 200);
		} catch (err) {
			failure = sentence(err, m["memory.manager.load_failed"]());
		} finally {
			loading = false;
		}
	}

	// `onMount`, not the component body: this manager renders under SSR as
	// part of the workspace page, where a relative fetch has no origin to
	// resolve against and answers 502.
	onMount(load);

	async function add() {
		const text = draft.trim();
		if (!text || busy) return;
		busy = true;
		failure = null;
		try {
			const added = await apiV3<MemoryView>("/memories", { method: "POST", body: { text } });
			// Appended rather than reloaded: the list is chronological and this
			// is the newest, so the order is already known.
			// One already there is answered as it is.
			memories = [...memories.filter((row) => row.id !== added.id), added];
			draft = "";
			adding = false;
		} catch (err) {
			failure = sentence(err, m["memory.manager.add_failed"]());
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
			const saved = await apiV3<MemoryView>(`/memories/${encodeURIComponent(id)}`, {
				method: "PATCH",
				body: { text },
			});
			memories = memories.map((memory) => (memory.id === id ? saved : memory));
			editingId = null;
		} catch (err) {
			failure = sentence(err, m["memory.manager.edit_failed"]());
		} finally {
			busy = false;
		}
	}

	async function remove(memory: MemoryView) {
		if (busy) return;
		// No confirmation dialog: one fact is one sentence, it is visible on
		// screen as it goes, and re-typing it costs seconds. A modal per
		// deletion would make tidying up the list the most tedious screen here.
		busy = true;
		failure = null;
		try {
			await apiV3(`/memories/${encodeURIComponent(memory.id)}`, { method: "DELETE" });
			memories = memories.filter((row) => row.id !== memory.id);
			if (openId === memory.id) closeMemory();
		} catch (err) {
			failure = sentence(err, m["memory.manager.delete_failed"]());
		} finally {
			busy = false;
		}
	}

	/**
	 * Grows the textarea with its content (the composer's trick: reset to
	 * auto, then read scrollHeight); the CSS max-height caps it and it then
	 * scrolls inside. Re-runs whenever the bound value changes.
	 */
	function autogrow(node: HTMLTextAreaElement, _value: string) {
		const fit = () => {
			node.style.height = "auto";
			node.style.height = `${node.scrollHeight}px`;
		};
		fit();
		return { update: fit };
	}

	/** Cmd/Ctrl+Enter saves, Escape cancels; plain Enter is a newline. */
	function editorKeys(event: KeyboardEvent, save: () => void, cancel: () => void) {
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			save();
		} else if (event.key === "Escape") {
			cancel();
		}
	}

	function openFull(memory: MemoryView, edit = false) {
		openId = memory.id;
		editingId = edit ? memory.id : null;
		editDraft = memory.text;
	}

	function closeMemory() {
		openId = null;
		editingId = null;
	}

	function sourceLabel(memory: MemoryView): string {
		return memory.source === "user"
			? m["memory.manager.source.user"]()
			: m["memory.manager.source.assistant"]();
	}
</script>

<div class={s.EMBEDDED}>
	<div class={s.PANEL}>
		<div class={s.HEADER}>
			<h2 class={s.TITLE}>{m["memory.manager.title"]()}</h2>
			<p class={s.SUBTITLE}>
				{m["memory.manager.subtitle"]()}
			</p>
		</div>

		{#if failure}
			<div class="{s.ERROR} mb-4" role="alert">{failure}</div>
		{/if}

		<div class="{s.STRIP} {getEnabled() && memories.length > 0 ? s.STRIP_ACTIVE : s.STRIP_IDLE}">
			<div class="flex items-center gap-3">
				<div class="{s.STRIP_TILE} {getEnabled() ? '' : 'grayscale'}">
					<LucideBrain class="size-5 text-accent" />
				</div>
				<div>
					<p class={s.STRIP_HEADLINE}>
						{m["memory.manager.count"]({ count: memories.length })}
					</p>
					<p class={s.STRIP_DETAIL}>
						{#if !getEnabled()}
							{m["memory.manager.status.off"]()}
						{:else if budget.omitted > 0}
							{m["memory.manager.status.partial"]({
								used: budget.included.length,
								omitted: budget.omitted,
							})}
						{:else if memories.length === 0}
							{m["memory.manager.status.empty"]()}
						{:else}
							{m["memory.manager.status.all"]()}
						{/if}
					</p>
				</div>
			</div>
			<div class="flex items-center gap-3">
				<Switch name="memoryEnabled" bind:checked={getEnabled, setEnabled} />
				<button
					type="button"
					class={s.PRIMARY}
					disabled={memories.length >= MEMORY_MAX_FACTS}
					onclick={() => {
						adding = true;
						draft = "";
					}}
				>
					<LucidePlus class="size-4" />
					{m["memory.manager.add"]()}
				</button>
			</div>
		</div>

		{#if !getEnabled()}
			<!--
				Said plainly, because the alternative is somebody editing a list
				that has no effect. Nothing is deleted by turning it off: that
				would make "let me try this off for a week" irreversible.
			-->
			<div class="{s.NOTICE} mb-4">
				{m["memory.manager.off_notice"]()}
			</div>
		{/if}

		{#if adding}
			<div class="{s.EMBEDDED} mb-4 p-4">
				<label class={s.LABEL} for="memory-draft">{m["memory.manager.new.label"]()}</label>
				<textarea
					id="memory-draft"
					class="{s.INPUT} max-h-[50vh] min-h-[4.5rem] resize-none overflow-y-auto"
					rows="3"
					use:autogrow={draft}
					bind:value={draft}
					maxlength={MEMORY_TEXT_MAX_CHARS}
					placeholder={m["memory.manager.new.placeholder"]()}
					onkeydown={(event) => editorKeys(event, add, () => (adding = false))}
				></textarea>
				<p class={s.HINT}>{m["memory.manager.new.hint"]()}</p>
				<div class="mt-3 flex gap-2">
					<button type="button" class={s.PRIMARY} disabled={!draft.trim() || busy} onclick={add}>
						{m["memory.manager.save"]()}
					</button>
					<button type="button" class={s.SECONDARY} onclick={() => (adding = false)}>
						{m["memory.manager.cancel"]()}
					</button>
				</div>
			</div>
		{/if}

		{#if sk.visible}
			<SkeletonBusy label={m["memory.manager.loading"]()}>
				<SkeletonRows count={4} rowHeight="3rem" />
			</SkeletonBusy>
		{:else if loading}
			<!-- inside the delay: nothing yet -->
		{:else if memories.length === 0}
			<div class={s.EMPTY}>
				<LucideBrain class={s.EMPTY_ICON} />
				<p class={s.EMPTY_TITLE}>{m["memory.manager.empty.title"]()}</p>
				<p class={s.EMPTY_DETAIL}>
					{m["memory.manager.empty.detail"]()}
				</p>
				<button type="button" class={s.PRIMARY} onclick={() => (adding = true)}>
					<LucidePlus class="size-4" />
					{m["memory.manager.add"]()}
				</button>
			</div>
		{:else}
			<ul class="divide-y divide-line">
				{#each memories as memory, index (memory.id)}
					<li class="flex flex-col gap-2 py-1 sm:flex-row sm:items-start sm:gap-3">
						<button
							type="button"
							class="-mx-2 min-w-0 flex-1 rounded-lg px-2 py-2 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
							data-testid="memory-row"
							onclick={() => openFull(memory)}
						>
							<span
								class="line-clamp-2 text-sm break-words whitespace-pre-wrap text-ink {omitted.has(
									index
								)
									? 'opacity-60'
									: ''}"
							>
								{memory.text}
							</span>
							<span class="mt-1.5 flex flex-wrap items-center gap-1.5">
								<span
									class="{s.PILL} {memory.source === 'user'
										? s.PILL_TONES.neutral
										: s.PILL_TONES.busy}"
								>
									{sourceLabel(memory)}
								</span>
								{#if omitted.has(index)}
									<!--
										The one thing this screen knows that nothing else
										can tell you: stored, but past the prompt budget
										and therefore no longer reaching the model.
									-->
									<span class="{s.PILL} {s.PILL_TONES.bad}">{m["memory.manager.unused"]()}</span>
								{/if}
							</span>
						</button>
						<div class="flex flex-wrap gap-2 pb-2 sm:shrink-0 sm:pt-2">
							<button type="button" class={s.CARD_ACTION} onclick={() => openFull(memory, true)}>
								<LucidePencil class="size-3.5" />
								{m["memory.manager.edit"]()}
							</button>
							<button
								type="button"
								class={s.CARD_DESTRUCTIVE}
								disabled={busy}
								onclick={() => remove(memory)}
							>
								<LucideTrash2 class="size-3.5" />
								{m["memory.manager.delete"]()}
							</button>
						</div>
					</li>
				{/each}
			</ul>
		{/if}

		<div class="{s.TIPS} mt-6">
			<p class={s.TIPS_TITLE}>{m["memory.manager.tips.title"]()}</p>
			<ul class={s.TIPS_LIST}>
				<li>
					{m["memory.manager.tips.all_seen"]()}
				</li>
				<li>
					{m["memory.manager.tips.edit_by_chat"]()}
				</li>
				<li>
					{m["memory.manager.tips.limit"]({ max: MEMORY_MAX_FACTS })}
				</li>
				<li>{m["memory.manager.tips.no_secrets"]()}</li>
			</ul>
		</div>
	</div>
</div>

{#if openMemory}
	<Modal sheet width="w-full sm:max-w-xl" labelledBy="memory-detail-title" onclose={closeMemory}>
		<div class="flex flex-col gap-4 p-5 max-sm:min-h-[90dvh] sm:p-6" data-testid="memory-dialog">
			<div class="flex items-start justify-between gap-3">
				<h2 id="memory-detail-title" class="text-md font-semibold text-ink">
					{m["memory.manager.detail_title"]()}
				</h2>
				<button
					type="button"
					class="rounded-lg p-1 text-ink-muted hover:bg-hover hover:text-ink"
					aria-label={m["memory.manager.close"]()}
					onclick={closeMemory}
				>
					<LucideX class="size-5" />
				</button>
			</div>
			{#if failure}
				<p class={s.ERROR} role="alert">{failure}</p>
			{/if}
			{#if editingId === openMemory.id}
				<textarea
					class="{s.INPUT} max-h-[50vh] min-h-[8rem] resize-none overflow-y-auto"
					rows="8"
					aria-label={m["memory.manager.edit"]()}
					use:autogrow={editDraft}
					bind:value={editDraft}
					maxlength={MEMORY_TEXT_MAX_CHARS}
					onkeydown={(event) =>
						editorKeys(
							event,
							() => saveEdit(openMemory.id),
							() => (editingId = null)
						)}
				></textarea>
				<div class="flex gap-2">
					<button
						type="button"
						class={s.PRIMARY}
						disabled={!editDraft.trim() || busy}
						onclick={() => saveEdit(openMemory.id)}
					>
						{m["memory.manager.save"]()}
					</button>
					<button type="button" class={s.SECONDARY} onclick={() => (editingId = null)}>
						{m["memory.manager.cancel"]()}
					</button>
				</div>
			{:else}
				<p class="text-sm break-words whitespace-pre-wrap text-ink">{openMemory.text}</p>
				<div class="flex flex-wrap items-center gap-1.5 text-xs text-ink-muted">
					<span>{sourceLabel(openMemory)}</span>
					{#if openMemory.conversationId}
						<a class="underline" href="{base}/conversation/{openMemory.conversationId}">
							{m["memory.manager.source_chat"]()}
						</a>
					{/if}
				</div>
				<div class="mt-auto flex flex-wrap gap-2">
					<button
						type="button"
						class={s.CARD_ACTION}
						onclick={() => {
							editingId = openMemory.id;
							editDraft = openMemory.text;
						}}
					>
						<LucidePencil class="size-3.5" />
						{m["memory.manager.edit"]()}
					</button>
					<button
						type="button"
						class={s.CARD_DESTRUCTIVE}
						disabled={busy}
						onclick={() => remove(openMemory)}
					>
						<LucideTrash2 class="size-3.5" />
						{m["memory.manager.delete"]()}
					</button>
				</div>
			{/if}
		</div>
	</Modal>
{/if}
