<script lang="ts">
	interface Option {
		value: string;
		label: string;
	}

	interface Props {
		/** The group's accessible name (used when no visible title is referenced). */
		label: string;
		/** Ids of the visible title and description, when the group has them. */
		labelledby?: string;
		describedby?: string;
		options: Option[];
		value: string;
		onchange: (value: string) => void;
	}

	let { label, labelledby, describedby, options, value, onchange }: Props = $props();

	let buttons = $state<HTMLButtonElement[]>([]);

	// An unknown stored value must not leave the group with no tab stop.
	const selectedIndex = $derived(
		Math.max(
			0,
			options.findIndex((o) => o.value === value)
		)
	);

	/** The radio-group keyboard pattern (as SwatchGroup): arrows move choice and focus together. */
	function onKeydown(event: KeyboardEvent, index: number) {
		const last = options.length - 1;
		// In a right-to-left page the arrows point the other way round.
		const rtl = getComputedStyle(event.currentTarget as HTMLElement).direction === "rtl";
		const forward = rtl ? "ArrowLeft" : "ArrowRight";
		const back = rtl ? "ArrowRight" : "ArrowLeft";
		let next: number;
		switch (event.key) {
			case forward:
			case "ArrowDown":
				next = index === last ? 0 : index + 1;
				break;
			case back:
			case "ArrowUp":
				next = index === 0 ? last : index - 1;
				break;
			case "Home":
				next = 0;
				break;
			case "End":
				next = last;
				break;
			default:
				return;
		}
		event.preventDefault();
		buttons[next]?.focus();
		onchange(options[next].value);
	}
</script>

<div
	role="radiogroup"
	aria-label={labelledby ? undefined : label}
	aria-labelledby={labelledby}
	aria-describedby={describedby}
	class="inline-flex rounded-lg bg-sunken p-0.5"
>
	{#each options as option, index (option.value)}
		{@const checked = option.value === value}
		<button
			bind:this={buttons[index]}
			type="button"
			role="radio"
			aria-checked={checked}
			tabindex={index === selectedIndex ? 0 : -1}
			onclick={() => onchange(option.value)}
			onkeydown={(event) => onKeydown(event, index)}
			class="rounded-md border px-3 py-1 text-sm focus-visible:ring-2 focus-visible:ring-line-strong focus-visible:outline-hidden
				{checked
				? 'border-line-strong bg-surface font-medium text-ink dark:text-white forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]'
				: 'border-transparent text-ink-muted hover:text-ink dark:hover:text-white'}"
		>
			{option.label}
		</button>
	{/each}
</div>
