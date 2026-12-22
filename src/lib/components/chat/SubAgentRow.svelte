<!--
	One sub-agent in the side pane's "Helpers" list: its state, how many steps it took, what it is
	doing while it works, and Open (its transcript). Once it has finished, also Archive and Delete.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { SubAgentRow } from "#lib/utils/subAgents.ts";
	import { SUBAGENT_PHASE_LABELS, SUBAGENT_PHASE_TONE } from "#lib/utils/subAgentLabels.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import TypeTile from "#lib/components/artifacts/TypeTile.svelte";
	import EntryMenu from "./EntryMenu.svelte";
	import LucideBot from "~icons/lucide/bot";
	import LucideSearch from "~icons/lucide/search";
	import LucideExternalLink from "~icons/lucide/external-link";

	interface Props {
		subAgent: SubAgentRow;
		onopen: (uuid: string) => void;
		archived?: boolean;
		onarchive?: (uuid: string, archived: boolean) => void;
		ondelete?: (uuid: string) => Promise<void>;
	}
	let { subAgent, onopen, archived = false, onarchive, ondelete }: Props = $props();
	let finished = $derived(subAgent.phase !== "working" && subAgent.phase !== "waiting");
</script>

<li
	class="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-line bg-surface px-2 py-1.5 text-xs"
	data-testid="subagent-row"
	data-state={subAgent.phase}
>
	<TypeTile
		icon={subAgent.preset === "research" ? LucideSearch : LucideBot}
		tag={m["chat.helpers.tag"]()}
	/>
	<span class="min-w-40 flex-1">
		<span class="block truncate font-medium text-ink" title={subAgent.title}>{subAgent.title}</span>
		<span class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ink-muted">
			<span
				class="{s.PILL} {s.PILL_TONES[SUBAGENT_PHASE_TONE[subAgent.phase]]}"
				role="status"
				data-testid="subagent-row-state"
			>
				{SUBAGENT_PHASE_LABELS[subAgent.phase]()}
			</span>
			{#if subAgent.steps.length > 0}
				<span>{m["chat.background.steps"]({ count: subAgent.steps.length })}</span>
			{/if}
			{#if subAgent.phase === "working" && subAgent.activity}
				<span class="min-w-0 truncate" title={subAgent.activity}>{subAgent.activity}</span>
			{/if}
		</span>
	</span>
	<button
		type="button"
		class="ml-auto flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
		aria-label={m["chat.background.open_label"]({ title: subAgent.title })}
		title={m["chat.background.open_label"]({ title: subAgent.title })}
		data-testid="subagent-row-open"
		onclick={() => onopen(subAgent.uuid)}
	>
		<LucideExternalLink class="size-3.5" />
		{m["chat.background.open"]()}
	</button>
	{#if finished && onarchive && ondelete}
		<EntryMenu
			title={subAgent.title}
			{archived}
			deleteLabel={m["chat.entries.delete_helper"]()}
			deleteMessage={m["chat.entries.delete_helper_message"]()}
			onarchive={(next) => onarchive(subAgent.uuid, next)}
			ondelete={() => ondelete(subAgent.uuid)}
		/>
	{/if}
</li>
