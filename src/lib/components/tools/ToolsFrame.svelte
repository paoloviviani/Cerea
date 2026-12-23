<!--
	Tools: one sidebar entry with four sections, each its own address (`/tools/schedules`,
	`/tools/extraction`, `/tools/transcription`, `/tools/speech`). Same frame as Resources: a title, a tab row from
	`md` up and the phone's section switcher below it, and the section's page underneath, which
	scrolls in its own pane.

	Schedules leads and is left out when scheduled actions are switched off; the three standalone
	tools always show and explain themselves on their page when nothing backs them. `/tools` itself
	redirects to the first section.
-->
<script lang="ts">
	import type { Snippet } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import PageChrome from "#lib/components/settings/PageChrome.svelte";
	import {
		availableToolsSections,
		type ToolsFlags,
		type ToolsSection,
	} from "#lib/utils/toolsSections.ts";
	import LucideCalendarClock from "~icons/lucide/calendar-clock";
	import LucideScanText from "~icons/lucide/scan-text";
	import LucideAudioLines from "~icons/lucide/audio-lines";
	import LucideVolume2 from "~icons/lucide/volume-2";

	interface Props {
		flags: ToolsFlags;
		children: Snippet;
	}

	let { flags, children }: Props = $props();

	const META = {
		schedules: { label: () => m["tools.section.schedules"](), icon: LucideCalendarClock },
		extraction: { label: () => m["tools.section.extraction"](), icon: LucideScanText },
		transcription: { label: () => m["tools.section.transcription"](), icon: LucideAudioLines },
		speech: { label: () => m["tools.section.speech"](), icon: LucideVolume2 },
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
	const tabs = $derived(
		switcherSections.map((section, i) => ({ ...section, active: sections[i] === current }))
	);
</script>

<PageChrome
	title={m["tools.title"]()}
	label={m["tools.sections_label"]()}
	sections={tabs}
	current={`${base}/tools/${current}`}
	scroll={false}
	testid="tools-tabs"
>
	{@render children()}
</PageChrome>
