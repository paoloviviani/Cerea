<!--
	Tools: one sidebar entry with three sections, each its own address (`/tools/schedules`,
	`/tools/extraction`, `/tools/transcription`). Same frame as Resources: a title, a tab row from
	`md` up and the phone's section switcher below it, and the section's page underneath, which
	scrolls in its own pane.

	Schedules leads and is left out when scheduled actions are switched off; the two standalone
	tools always show and explain themselves on their page when nothing backs them. `/tools` itself
	redirects to the first section.
-->
<script lang="ts">
	import type { Snippet } from "svelte";
	import { page } from "$app/state";
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import SectionSwitcher from "$lib/components/nav/SectionSwitcher.svelte";
	import {
		availableToolsSections,
		type ToolsFlags,
		type ToolsSection,
	} from "$lib/utils/toolsSections";
	import LucideCalendarClock from "~icons/lucide/calendar-clock";
	import LucideScanText from "~icons/lucide/scan-text";
	import LucideAudioLines from "~icons/lucide/audio-lines";

	interface Props {
		flags: ToolsFlags;
		children: Snippet;
	}

	let { flags, children }: Props = $props();

	const META = {
		schedules: { label: () => m["tools.section.schedules"](), icon: LucideCalendarClock },
		extraction: { label: () => m["tools.section.extraction"](), icon: LucideScanText },
		transcription: { label: () => m["tools.section.transcription"](), icon: LucideAudioLines },
	} satisfies Record<ToolsSection, { label: () => string; icon: unknown }>;

	const sections = $derived(availableToolsSections(flags));
	const current = $derived(
		sections.find((key) => page.url.pathname === `${base}/tools/${key}`) ?? sections[0]
	);
	const switcherSections = $derived(
		sections.map((key) => ({
			href: `${base}/tools/${key}`,
			label: META[key].label(),
			icon: META[key].icon,
		}))
	);
</script>

<div class="mx-auto flex h-full min-h-0 w-full max-w-5xl flex-col">
	<header class="flex flex-col gap-1 px-3 pt-4 pb-3 sm:px-6 sm:pt-6">
		<h1 class="text-xl font-semibold">{m["tools.title"]()}</h1>
		<SectionSwitcher
			label={m["tools.sections_label"]()}
			sections={switcherSections}
			current={`${base}/tools/${current}`}
		/>
		<nav
			aria-label={m["tools.sections_label"]()}
			class="mt-2 hidden flex-wrap gap-0.5 border-b border-gray-200 sm:gap-1 md:flex dark:border-gray-700"
			data-testid="tools-tabs"
		>
			{#each sections as key (key)}
				{@const Icon = META[key].icon}
				{@const active = current === key}
				<a
					href="{base}/tools/{key}"
					aria-current={active ? "page" : undefined}
					class="flex items-center gap-1.5 rounded-t-lg border-b-2 px-3 py-2 text-sm font-medium transition-colors {active
						? 'border-blue-600 text-blue-700 dark:text-blue-400'
						: 'border-transparent text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'}"
				>
					<Icon class="size-4" />
					{META[key].label()}
				</a>
			{/each}
		</nav>
	</header>

	<div class="flex min-h-0 flex-1 flex-col">
		{@render children()}
	</div>
</div>
