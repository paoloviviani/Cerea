<!--
	A single-choice select: Bits UI `Select` dressed with the `SELECT_*` recipe in `overlay/styles.ts`.
	Bits gives the listbox semantics, typeahead, arrow keys, Home/End, Escape and focus return; this
	is the trigger (reads as an input, 36px, 44px on a phone) and the popup (a menu on `md`
	elevation). Used where a native `<select>` would show the OS popup in the middle of a designed
	page; a form that needs a native control (a phone's own picker, `selectOption` in a test) keeps
	`SELECT_NATIVE`.
-->
<script lang="ts">
	import { Select } from "bits-ui";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import LucideCheck from "~icons/lucide/check";
	import { SELECT_CONTENT, SELECT_ITEM, SELECT_TRIGGER } from "$lib/components/overlay/styles";

	interface Option {
		value: string;
		label: string;
	}

	interface Props {
		value: string;
		options: Option[];
		/** The accessible name when no visible label points at the trigger. */
		label?: string;
		id?: string;
		disabled?: boolean;
		/** Extra classes for the trigger (width in a settings row). */
		class?: string;
		onchange?: (value: string) => void;
	}

	let {
		value = $bindable(),
		options,
		label,
		id,
		disabled = false,
		class: className = "",
		onchange,
	}: Props = $props();

	const current = $derived(options.find((option) => option.value === value));
</script>

<Select.Root
	type="single"
	{value}
	items={options}
	{disabled}
	onValueChange={(next) => {
		value = next;
		onchange?.(next);
	}}
>
	<Select.Trigger {id} aria-label={label} class="{SELECT_TRIGGER} {className}">
		<span class="truncate">{current?.label ?? ""}</span>
		<LucideChevronDown class="size-4 shrink-0 text-ink-muted" />
	</Select.Trigger>
	<Select.Portal>
		<Select.Content class={SELECT_CONTENT} sideOffset={4}>
			<Select.Viewport>
				{#each options as option (option.value)}
					<Select.Item value={option.value} label={option.label} class={SELECT_ITEM}>
						{#snippet children({ selected })}
							<span class="truncate">{option.label}</span>
							{#if selected}<LucideCheck class="size-4 shrink-0" />{/if}
						{/snippet}
					</Select.Item>
				{/each}
			</Select.Viewport>
		</Select.Content>
	</Select.Portal>
</Select.Root>
