<!--
	The side view of one sub-agent: its state and its transcript (what it was asked, what it wrote,
	what each call returned). Opened from its card or from the list in In this chat; Back returns to
	the list. Its state comes from the chat's messages, like the card's; the transcript is read from
	the server again every few seconds while it works and once more when it ends. A sub-agent with no
	stored transcript shows the steps and the answer the message has.
-->
<script lang="ts">
	import { untrack } from "svelte";
	import { page } from "$app/state";
	import { m } from "#lib/paraglide/messages.js";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { getSubAgentTranscript } from "#lib/backgroundTasksApi.ts";
	import { subAgentMarks } from "#lib/stores/subAgentMarks.svelte.ts";
	import type { SubAgentRow } from "#lib/utils/subAgents.ts";
	import { SUBAGENT_PHASE_LABELS, SUBAGENT_PHASE_TONE } from "#lib/utils/subAgentLabels.ts";
	import type { SubAgentTranscriptView } from "#lib/types/SubAgentTranscript.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import SidePane from "./SidePane.svelte";
	import TranscriptEntries from "./TranscriptEntries.svelte";
	import MarkdownRenderer from "./MarkdownRenderer.svelte";
	import LucideArrowLeft from "~icons/lucide/arrow-left";

	interface Props {
		subAgents?: SubAgentRow[];
		/** How often a working sub-agent's transcript is read again. */
		pollMs?: number;
	}
	let { subAgents = [], pollMs = 3_000 }: Props = $props();

	/** How many times a failed read is tried again while the pane stays open. */
	const RETRY_READS = 3;
	/** After the end: how many more reads while the stored state has not caught up. */
	const SETTLE_READS = 3;

	let conversationId = $derived(page.params?.id);
	let uuid = $derived(sidePane.subAgentUuid);
	let shown = $derived(sidePane.open && sidePane.view === "subAgent");
	let row = $derived(subAgents.find((r) => r.uuid === uuid));
	let phase = $derived(row?.phase);

	let transcript = $state<SubAgentTranscriptView | null>(null);
	let loaded = $state(false);
	let failed = $state(false);
	/** Which sub-agent `transcript` belongs to. */
	let readFor = $state<string | null>(null);

	async function load(chat: string, id: string): Promise<void> {
		// Deleted from the list since it was read here: what this pane still holds goes too.
		if (subAgentMarks.isDeleted(id)) {
			transcript = null;
			failed = false;
			loaded = true;
			return;
		}
		try {
			const held = transcript?.uuid === id ? transcript.updatedAt : undefined;
			const next = await (held
				? getSubAgentTranscript(chat, id, held)
				: getSubAgentTranscript(chat, id));
			if (id !== sidePane.subAgentUuid || subAgentMarks.isDeleted(id)) return;
			// A read that finds nothing does not take away what an earlier one showed.
			if (next !== "unchanged" && (next || !transcript)) transcript = next;
			failed = false;
		} catch {
			if (id !== sidePane.subAgentUuid || subAgentMarks.isDeleted(id)) return;
			failed = true;
		}
		loaded = true;
	}

	// Another sub-agent: start afresh. The same one read again keeps its place and what is open.
	$effect(() => {
		const key = shown && conversationId && uuid ? `${conversationId}/${uuid}` : null;
		untrack(() => {
			if (key === null || key === readFor) return;
			readFor = key;
			transcript = null;
			loaded = false;
			failed = false;
		});
	});

	// Read on opening, at every change of state and on deletion (`load` then drops what is shown);
	// while it works, on a clock too.
	$effect(() => {
		if (!(shown && conversationId && uuid)) return;
		const chat = conversationId;
		const id = uuid;
		const now = phase;
		void subAgentMarks.isDeleted(id);
		untrack(() => void load(chat, id));
		let settling = 0;
		let retries = 0;
		const timer = setInterval(() => {
			const behind = transcript?.status === "running" && settling < SETTLE_READS;
			if (now === "working") void load(chat, id);
			else if (failed && retries < RETRY_READS) {
				retries += 1;
				void load(chat, id);
			} else if (behind) {
				settling += 1;
				void load(chat, id);
			}
		}, pollMs);
		return () => clearInterval(timer);
	});

	let live = $derived(phase === "working" || phase === "waiting");
	let entries = $derived(transcript?.entries ?? []);
	let notKept = $derived(loaded && !transcript && !failed && phase !== "working");
</script>

{#if shown}
	<SidePane
		label={m["chat.transcript.panel_label"]()}
		title={row?.title ?? transcript?.title ?? m["chat.transcript.panel_title"]()}
	>
		{#snippet children()}
			<div
				class="scrollbar-custom min-h-0 flex-1 overflow-y-auto bg-surface p-4"
				data-testid="subagent-pane"
			>
				<button
					type="button"
					class="mb-3 flex items-center gap-1 text-xs text-accent hover:underline"
					onclick={() => sidePane.openLibrary()}
				>
					<LucideArrowLeft class="size-3.5" />
					{m["chat.background.back"]()}
				</button>
				{#if row}
					<p class="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
						<span
							class="{s.PILL} {s.PILL_TONES[SUBAGENT_PHASE_TONE[row.phase]]}"
							role="status"
							data-testid="subagent-pane-state"
						>
							{SUBAGENT_PHASE_LABELS[row.phase]()}
						</span>
						<span class="rounded-sm bg-sunken px-1 py-px font-mono">{row.model}</span>
						{#if row.steps.length > 0}
							<span>{m["chat.background.steps"]({ count: row.steps.length })}</span>
						{/if}
						{#if live && row.activity}
							<span class="min-w-0 break-words" data-testid="subagent-pane-activity"
								>{row.activity}</span
							>
						{/if}
					</p>
				{/if}

				{#if !loaded && !transcript}
					<p class="py-8 text-center text-sm text-ink-muted">{m["chat.background.loading"]()}</p>
				{:else}
					{#if failed}
						<p class="mb-3 text-xs text-ink-muted" role="alert">
							{m["chat.transcript.load_failed"]()}
						</p>
					{/if}
					{#if transcript}
						{#if transcript.truncated}
							<p class="mb-2 text-xs text-ink-muted">{m["chat.transcript.truncated"]()}</p>
						{/if}
						{#if entries.length === 0}
							<p class="text-xs text-ink-muted">{m["chat.background.empty_thread"]()}</p>
						{:else}
							{#key readFor}
								<TranscriptEntries {entries} {live} />
							{/key}
						{/if}
					{:else if row}
						{#if notKept}
							<p class="mb-3 text-xs text-ink-muted" data-testid="subagent-not-kept">
								{uuid && subAgentMarks.isDeleted(uuid)
									? m["chat.transcript.deleted"]()
									: m["chat.transcript.not_kept"]()}
							</p>
						{/if}
						{#if row.steps.length > 0}
							<ul class="mb-4 space-y-1" data-testid="subagent-pane-steps">
								{#each row.steps as step, i (i)}
									<li class="flex items-start gap-2 text-xs" data-outcome={step.outcome}>
										<span class="min-w-0 flex-1 font-mono break-words text-ink">{step.label}</span>
										{#if step.outcome === "refused"}
											<span class="shrink-0 text-warn"
												>{m["chat.transcript.outcome_refused"]()}</span
											>
										{:else if step.outcome === "error"}
											<span class="shrink-0 text-warn">{m["chat.transcript.outcome_error"]()}</span>
										{/if}
									</li>
								{/each}
							</ul>
						{/if}
						{#if row.answer}
							<p class={s.SECTION_TITLE}>{m["chat.background.result"]()}</p>
							<div
								class="prose prose-sm max-w-none text-sm break-words dark:prose-invert"
								data-testid="subagent-pane-answer"
							>
								<MarkdownRenderer content={row.answer} />
							</div>
						{:else if row.failure}
							<p class={s.SECTION_TITLE}>{m["chat.background.why_stopped"]()}</p>
							<p class="text-xs break-words whitespace-pre-wrap text-warn">{row.failure}</p>
						{/if}
					{/if}
				{/if}
			</div>
		{/snippet}
	</SidePane>
{/if}
