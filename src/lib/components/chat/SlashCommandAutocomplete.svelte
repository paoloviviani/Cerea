<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import type { SlashCommand, SlashCommandGroup } from "$lib/utils/slashCommand.svelte";
	import LucideTerminal from "~icons/lucide/terminal";

	interface Props {
		results: SlashCommand[];
		activeIndex: number;
		/**
		 * Where the `/` sits, relative to the composer box — the same anchor
		 * the hub mention panel uses, so the menu reads as an autocomplete for
		 * that word and floats above the composer (clear of the mobile
		 * send/stop overlay, which sits at its bottom edge).
		 */
		caretAnchor: { left: number; bottom: number };
		onselect: (command: SlashCommand) => void;
		onactivechange: (index: number) => void;
	}

	let { results, activeIndex, caretAnchor, onselect, onactivechange }: Props = $props();
	let listboxElement: HTMLDivElement | undefined = $state();

	const labels: Record<SlashCommandGroup, string> = {
		get panel() {
			return m["chat.slash.group.panel"]();
		},
		get project() {
			return m["chat.slash.group.project"]();
		},
		get machine() {
			return m["chat.slash.group.machine"]();
		},
		get skill() {
			return m["chat.slash.group.skill"]();
		},
		get mcp() {
			return m["chat.slash.group.mcp"]();
		},
	};

	/**
	 * Group once, carrying each option's flat index with it — the same
	 * single-pass grouping the hub listbox does, so arrow-key navigation
	 * stays O(1) per row.
	 */
	let groups = $derived(
		(["panel", "project", "machine", "skill", "mcp"] as SlashCommandGroup[])
			.map((group) => ({
				group,
				options: results
					.map((result, index) => ({ result, index }))
					.filter((option) => option.result.group === group),
			}))
			.filter((entry) => entry.options.length > 0)
	);

	$effect(() => {
		void activeIndex;
		listboxElement
			?.querySelector<HTMLElement>(`[data-result-index="${activeIndex}"]`)
			?.scrollIntoView({ block: "nearest" });
	});
</script>

<!-- The live region is a sibling of the listbox, not a child — the same
     rule the hub panel's notes: a listbox may only own options and groups. -->
<div class="sr-only" role="status" aria-live="polite">
	{#if results.length === 0}
		{m["chat.slash.none"]()}
	{:else}
		{m["chat.slash.available"]({ count: results.length })}
	{/if}
</div>

<div
	class="pointer-events-none absolute z-30"
	style="left: {caretAnchor.left}px; bottom: {caretAnchor.bottom}px;"
>
	<div
		bind:this={listboxElement}
		id="slash-command-listbox"
		role="listbox"
		aria-label={m["chat.slash.label"]()}
		class="pointer-events-auto scrollbar-custom max-h-64 w-72 max-w-[min(20rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-line bg-surface py-1 text-xs shadow-lg"
	>
		{#if results.length === 0}
			<p class="px-2.5 py-1.5 text-ink-faint">{m["chat.slash.none"]()}</p>
		{:else}
			{#each groups as entry (entry.group)}
				<div role="group" aria-label={labels[entry.group]}>
					<div
						data-command-header={entry.group}
						class="px-2.5 pt-2 pb-1 text-xxs font-medium tracking-wide text-ink-faint uppercase"
					>
						{labels[entry.group]}
					</div>
					{#each entry.options as option (option.result.name)}
						<button
							id={`slash-command-option-${option.index}`}
							data-result-index={option.index}
							data-command-name={option.result.name}
							type="button"
							role="option"
							aria-selected={option.index === activeIndex}
							aria-disabled={option.result.shadowed ? "true" : undefined}
							class={[
								"flex w-full items-center gap-2 px-2.5 py-1 text-left focus:outline-hidden",
								option.result.shadowed
									? "cursor-not-allowed text-ink-faint"
									: option.index === activeIndex
										? "bg-sunken"
										: "hover:bg-hover",
							]}
							onpointerdown={(event) => event.preventDefault()}
							onmouseenter={() => onactivechange(option.index)}
							onclick={() => {
								// A shadowed name is the panel's own: the row is
								// information, not a second way to run it.
								if (!option.result.shadowed) onselect(option.result);
							}}
						>
							{#if option.result.shell}
								<!-- The machine's own word (backend.commands' shell
								     fact): the snippets themselves live in the
								     confirmation sheet, not here. -->
								<LucideTerminal class="size-3.5 shrink-0 text-warn" aria-hidden="true" />
								<span class="sr-only">{m["chat.slash.runs_shell"]()}</span>
							{/if}
							<span class="font-mono text-ink">
								/{option.result.name}
							</span>
							{#if option.result.shadowed}
								<span class="min-w-0 flex-1 truncate text-right text-ink-faint">
									{m["chat.slash.shadowed"]()}
								</span>
							{:else}
								<span class="min-w-0 flex-1 truncate text-right text-ink-faint">
									{option.result.description}
								</span>
							{/if}
						</button>
					{/each}
				</div>
			{/each}
		{/if}
	</div>
</div>
