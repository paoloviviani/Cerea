<!--
	The frame of Settings, Resources, Tools and Administration: one title, the phone's section
	switcher, the tab strip from `md` up, and the page underneath. The four screens used to repeat
	this markup with small differences (a 29px title, 12px tabs on a phone, different gutters); they
	now share it, so the page header and the rhythm under it are the same everywhere. The classes are
	the recipes in `overlay/styles.ts`.

	The page scrolls in its own pane under the pinned tabs, not the window: the root shell is
	`fixed h-dvh overflow-hidden`, so `h-full min-h-0` bounds the frame to the row it is given.
-->
<script lang="ts">
	import type { Snippet } from "svelte";
	import SectionSwitcher, { type Section } from "$lib/components/nav/SectionSwitcher.svelte";
	import {
		PAGE_BODY,
		PAGE_FRAME,
		PAGE_TITLE,
		TAB,
		TABS_LIST,
		TAB_OFF,
		TAB_ON,
	} from "$lib/components/overlay/styles";

	interface Props {
		title: string;
		/** Names the tab strip and the phone's section sheet. */
		label: string;
		sections: (Section & { active: boolean })[];
		/** The `href` of the current section, for the phone switcher. */
		current: string;
		/** Something at the end of the title row (a link out). */
		actions?: Snippet;
		/** `false` when the page draws its own scroll pane and gutters (Tools). */
		scroll?: boolean;
		testid?: string;
		children?: Snippet;
	}

	let {
		title,
		label,
		sections,
		current,
		actions,
		scroll = true,
		testid,
		children,
	}: Props = $props();
</script>

<div class={scroll ? PAGE_FRAME : "mx-auto flex h-full min-h-0 w-full max-w-5xl flex-col"}>
	<header class={scroll ? "flex flex-col gap-2" : "flex flex-col gap-2 px-4 pt-5 pb-3 sm:px-6"}>
		<div class="flex items-center justify-between gap-3">
			<h1 class={PAGE_TITLE}>{title}</h1>
			{@render actions?.()}
		</div>
		<SectionSwitcher {label} {sections} {current} />
		<nav aria-label={label} class="{TABS_LIST} hidden md:flex" data-testid={testid}>
			{#each sections as section (section.href)}
				<a
					href={section.href}
					aria-current={section.active ? "page" : undefined}
					class="{TAB} {section.active ? TAB_ON : TAB_OFF}"
				>
					<section.icon class="size-4" />
					{section.label}
				</a>
			{/each}
		</nav>
	</header>

	{#if scroll}
		<div class={PAGE_BODY}>{@render children?.()}</div>
	{:else}
		<div class="flex min-h-0 flex-1 flex-col">{@render children?.()}</div>
	{/if}
</div>
