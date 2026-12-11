<!--
	The composer's model pill, in the style of Claude's: one popover that
	switches the model for this chat and, for a model that thinks, how hard.
	The pill itself shows only the model; the effort is read and set in the
	popover.

	- A short list: the current model and the ones the
	  person picked recently (at most six), each with its one-line
	  description and a check on the current one.
	- "Effort ▸": the model's effort levels plus Default, only for a model
	  that takes one.
	- "More models ▸": the full searchable picker, only when the catalog has
	  more than ten models; up to ten, the list above simply shows them all.

	Callbacks, not writes: the chat and /code wire picks differently (a
	conversation PATCH or the new-chat default here; machine ops there).
-->
<script lang="ts">
	import * as s from "$lib/components/overlay/styles";
	import { m } from "$lib/paraglide/messages";
	import { MENU_CONTENT, MENU_ITEM } from "$lib/components/overlay/styles";
	import { DropdownMenu } from "bits-ui";
	import type { Snippet } from "svelte";
	import { delayedLoading } from "$lib/utils/delayedLoading.svelte";
	import SkeletonBusy from "$lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonRows from "$lib/components/skeleton/SkeletonRows.svelte";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideCheck from "~icons/lucide/check";
	import {
		effortLabel,
		listsEveryModel,
		shortList,
		type PickerModel,
	} from "$lib/utils/modelEffortPicker";

	interface Props {
		models: PickerModel[];
		currentId: string;
		recentIds: string[];
		/** The levels this model takes, or null when it takes none. */
		efforts: string[] | null;
		/** The effort in force; undefined = Default. */
		effort?: string;
		onpickModel: (id: string) => void;
		onpickEffort: (effort: string | undefined) => void;
		onmore: () => void;
		/** The pill's own content (model name, logo, badges). */
		children: Snippet;
		disabled?: boolean;
		/** The trigger's own class list — chat's underline-text pill by
		 * default; /code passes its composer's own pill classes so the
		 * control reads like the mode and feature pills beside it. */
		triggerClass?: string;
		/** Rendered inside the menu, after the model rows and before the
		 * effort/"More models" section: the /code-only notes (a
		 * machine-policy veto, "N non-gateway models hidden…") that have no
		 * home in the shared list itself. Chat renders nothing here. */
		footer?: Snippet;
		/** Bindable so a caller can open the picker programmatically — the
		 * agent composer's `/model` command with no argument opens it. Chat's
		 * own use passes nothing and keeps the internal default. */
		open?: boolean;
		/** The lists (models, efforts) have not arrived yet: the menu shows placeholder rows
		 * and then the models and the effort levels together, never one before the other. */
		loading?: boolean;
	}

	let {
		models,
		currentId,
		recentIds,
		efforts,
		effort,
		onpickModel,
		onpickEffort,
		onmore,
		children,
		disabled = false,
		triggerClass = "inline-flex min-w-0 items-center gap-1 hover:underline disabled:no-underline",
		footer,
		open = $bindable(false),
		loading = false,
	}: Props = $props();

	const sk = delayedLoading(() => loading);

	// No search field here: on phones focusing one opens the keyboard and
	// shoves the menu up. The full list ("More models") keeps its search.
	let rows = $derived(shortList(models, currentId, recentIds, ""));

	function pick(id: string) {
		open = false;
		if (id !== currentId) onpickModel(id);
	}
</script>

<DropdownMenu.Root bind:open>
	<DropdownMenu.Trigger
		class={triggerClass}
		aria-label={m["chat.effort_picker.label"]()}
		{disabled}
	>
		{@render children()}
		<LucideChevronDown class="-ml-0.5 size-3.5 shrink-0" />
	</DropdownMenu.Trigger>
	<DropdownMenu.Portal>
		<DropdownMenu.Content class={`${MENU_CONTENT} w-72`} side="top" align="start" sideOffset={6}>
			{#if sk.visible}
				<SkeletonBusy region="model-picker" label={m["code.composer.loading_models"]()}>
					<SkeletonRows count={4} rowHeight="2.5rem" />
				</SkeletonBusy>
			{:else if loading}
				<!-- inside the delay: an empty box of the same height -->
				<div class="h-40"></div>
			{:else}
				{#each rows as row (row.id)}
					<DropdownMenu.Item
						class={`${MENU_ITEM} items-start py-1.5`}
						onSelect={() => pick(row.id)}
					>
						<span class="min-w-0 flex-1">
							<span class="flex items-center gap-1.5">
								<span class="truncate"
									>{row.name}{#if row.baseName}
										<span class="text-ink-faint"> · {row.baseName}</span>{/if}</span
								>
								{#if row.baseName}
									<span class="{s.PILL} {s.PILL_TONES.busy}"
										>{m["chat.effort_picker.custom"]()}</span
									>
								{/if}
								{#if row.byok}
									<span
										class="{s.PILL} {s.PILL_TONES.neutral}"
										title={m["app.model_picker.byok_tooltip"]()}
										>{m["app.model_picker.byok_badge"]()}</span
									>
								{/if}
							</span>
							{#if row.description}
								<span class="block truncate text-xs text-ink-faint">{row.description}</span>
							{/if}
						</span>
						{#if row.id === currentId}
							<LucideCheck class="mt-0.5 size-4 shrink-0 text-ink-faint" />
						{/if}
					</DropdownMenu.Item>
				{:else}
					<p class="px-2 py-1.5 text-xs text-ink-faint">{m["chat.effort_picker.none"]()}</p>
				{/each}
				{@render footer?.()}
				<DropdownMenu.Separator class="my-1 h-px bg-line" />
				{#if efforts}
					<DropdownMenu.Sub>
						<DropdownMenu.SubTrigger class="{MENU_ITEM} justify-between">
							<span>{m["chat.effort_picker.effort"]()}</span>
							<span class="flex items-center gap-1 text-ink-faint">
								{effortLabel(effort)}
								<LucideChevronRight class="size-3.5" />
							</span>
						</DropdownMenu.SubTrigger>
						<DropdownMenu.SubContent class={`${MENU_CONTENT} min-w-36`} sideOffset={4}>
							{#each [undefined, ...efforts] as level (level ?? "default")}
								<DropdownMenu.Item
									class="{MENU_ITEM} justify-between"
									onSelect={() => onpickEffort(level)}
								>
									<span>{effortLabel(level)}</span>
									{#if effort === level}
										<LucideCheck class="size-4 text-ink-faint" />
									{/if}
								</DropdownMenu.Item>
							{/each}
						</DropdownMenu.SubContent>
					</DropdownMenu.Sub>
				{/if}
				{#if !listsEveryModel(models)}
					<DropdownMenu.Item
						class="{MENU_ITEM} justify-between"
						onSelect={() => {
							open = false;
							onmore();
						}}
					>
						<span>{m["chat.effort_picker.more"]()}</span>
						<LucideChevronRight class="size-3.5 text-ink-faint" />
					</DropdownMenu.Item>
				{/if}
			{/if}
		</DropdownMenu.Content>
	</DropdownMenu.Portal>
</DropdownMenu.Root>
