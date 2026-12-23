<!--
	A sub-agent's transcript in order: what it was asked, what it wrote, and each call with how it
	went. A call's arguments and result open on demand; why one failed or was refused shows at once.
	Tool output comes from outside and is only ever plain text.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { TranscriptEntry, TranscriptOutcome } from "#lib/types/SubAgentTranscript.ts";
	import { toolStep } from "#lib/utils/toolStep.ts";
	import MarkdownRenderer from "./MarkdownRenderer.svelte";
	import LucideCheck from "~icons/lucide/check";
	import LucideX from "~icons/lucide/x";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideChevronRight from "~icons/lucide/chevron-right";

	interface Props {
		entries: TranscriptEntry[];
		/** Whether the run is still going: a call without a result is then working, not lost. */
		live?: boolean;
	}
	let { entries, live = false }: Props = $props();

	// Which calls are open, by a key that stays the same when the list is read again: entries are
	// only ever added at the end.
	let open = $state<Record<string, boolean>>({});

	const keyed = $derived.by(() => {
		const seen: Record<string, number> = {};
		return entries.map((entry) => {
			const base = entry.kind === "call" ? `call:${entry.id}` : entry.kind;
			const n = (seen[base] = (seen[base] ?? 0) + 1);
			return { key: `${base}#${n}`, entry };
		});
	});

	const outcomeLabel = (outcome: TranscriptOutcome): string =>
		({
			ok: m["chat.transcript.outcome_ok"],
			error: m["chat.transcript.outcome_error"],
			refused: m["chat.transcript.outcome_refused"],
			pending: live ? m["chat.transcript.outcome_working"] : m["chat.transcript.outcome_none"],
		})[outcome]();

	/** The call in words, as the chat's own rows name it; the server's label for any other tool. */
	const stepOf = (entry: Extract<TranscriptEntry, { kind: "call" }>) => {
		let args: Record<string, unknown> = {};
		try {
			const parsed: unknown = JSON.parse(entry.args);
			if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
		} catch {
			// Arguments cut off or left out: the form without an object.
		}
		const state =
			entry.outcome === "ok" ? "done" : entry.outcome === "pending" ? "running" : "failed";
		return entry.builtin ? toolStep(entry.tool, args, state) : null;
	};

	const HEADINGS = {
		asked: m["chat.background.asked"],
		wrote: m["chat.background.wrote"],
		note: m["chat.transcript.note"],
	} as const;
</script>

<ol class="space-y-2" data-testid="transcript">
	{#each keyed as { key, entry } (key)}
		<li class="min-w-0 text-xs" data-kind={entry.kind}>
			{#if entry.kind === "call"}
				{@const bad = entry.outcome === "error" || entry.outcome === "refused"}
				{@const step = stepOf(entry)}
				<div class="overflow-hidden rounded-lg border border-line" data-outcome={entry.outcome}>
					<button
						type="button"
						class="flex w-full min-w-0 cursor-pointer items-start gap-1.5 px-2 py-1.5 text-left hover:bg-sunken"
						aria-expanded={open[key] === true}
						onclick={() => (open[key] = !open[key])}
					>
						<LucideChevronRight
							class="mt-0.5 size-3 shrink-0 text-ink-faint transition-transform {open[key]
								? 'rotate-90'
								: ''}"
						/>
						<span
							class="min-w-0 flex-1 break-words text-ink {step ? '' : 'font-mono'}"
							title={step?.title}>{step?.label ?? entry.label}</span
						>
						<span class="flex shrink-0 items-center gap-1 {bad ? 'text-warn' : 'text-ink-faint'}">
							{#if entry.outcome === "ok"}
								<LucideCheck class="size-3 text-ok" />
							{:else if entry.outcome === "refused"}
								<LucideX class="size-3" />
							{:else if entry.outcome === "error"}
								<LucideTriangleAlert class="size-3" />
							{/if}
							{outcomeLabel(entry.outcome)}
						</span>
					</button>
					{#if bad && entry.result}
						<pre
							class="mx-2 mb-2 scrollbar-custom max-h-40 overflow-auto rounded-md bg-warn-subtle p-2 font-mono break-words whitespace-pre-wrap text-warn"
							data-testid="transcript-reason">{entry.result}</pre>
					{/if}
					{#if open[key]}
						<div class="space-y-1 border-t border-line px-2 py-1.5">
							{#if step}
								<p class="text-ink-muted">
									{m["chat.step.tool_name"]()}
									<code class="font-mono">{entry.tool}</code>
								</p>
							{/if}
							<p class="font-medium text-ink-muted">{m["chat.transcript.arguments"]()}</p>
							<pre
								class="scrollbar-custom max-h-48 overflow-auto rounded-md bg-sunken p-2 font-mono break-words whitespace-pre-wrap text-ink"
								data-testid="transcript-arguments">{entry.args}</pre>
							{#if !bad && entry.result}
								<p class="font-medium text-ink-muted">{m["chat.background.result"]()}</p>
								<pre
									class="scrollbar-custom max-h-80 overflow-auto rounded-md bg-sunken p-2 font-mono break-words whitespace-pre-wrap text-ink"
									data-testid="transcript-result">{entry.result}</pre>
							{/if}
							{#if entry.dropped}
								<p class="text-ink-faint">{m["chat.transcript.left_out"]()}</p>
							{/if}
						</div>
					{/if}
				</div>
			{:else}
				<span class="block font-medium text-ink-muted">
					{entry.failed ? m["chat.background.why_stopped"]() : HEADINGS[entry.kind]()}
				</span>
				{#if entry.dropped}
					<span class="block text-ink-faint">{m["chat.transcript.left_out"]()}</span>
				{:else if entry.kind === "wrote"}
					<div class="prose prose-sm max-w-none text-sm break-words dark:prose-invert">
						<MarkdownRenderer content={entry.text} />
					</div>
				{:else}
					<span
						class="block break-words whitespace-pre-wrap {entry.failed ? 'text-warn' : 'text-ink'}"
						>{entry.text}</span
					>
				{/if}
			{/if}
		</li>
	{/each}
</ol>
