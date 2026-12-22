<!--
	One sub-agent (`delegate` or the `research` preset), as a card of its own:
	title, model, a live status line while it works, its answer, and the list of
	steps it took. Never folded into the "Used N tools" summary: what a
	sub-agent found is the content of the turn, not a detail of it.

	The state comes from `MessageSubAgentUpdate` (re-sent whole as it works, so
	the stored message holds one per sub-agent); the answer or the failure is the
	delegate call's own Tool result or error, passed in as `tool`. Both are plain
	props, so the card renders the same while streaming, in a finished message,
	after a reload and on the server.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { MessageSubAgentUpdate, MessageToolUpdate } from "#lib/types/MessageUpdate.ts";
	import { getContext } from "svelte";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import {
		SUBAGENT_TRANSCRIPTS,
		subAgentAnswer,
		subAgentFailure,
		subAgentPhase,
	} from "#lib/utils/subAgents.ts";
	import { subAgentMarks } from "#lib/stores/subAgentMarks.svelte.ts";
	import LucideScrollText from "~icons/lucide/scroll-text";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideCheck from "~icons/lucide/check";
	import LucideX from "~icons/lucide/x";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideBot from "~icons/lucide/bot";
	import LucideSearch from "~icons/lucide/search";
	import MarkdownRenderer from "./MarkdownRenderer.svelte";
	import { page } from "$app/state";
	import { moveSubAgentToBackground } from "#lib/backgroundTasksApi.ts";
	import LucideListChecks from "~icons/lucide/list-checks";

	interface Props {
		update: MessageSubAgentUpdate;
		/** The delegate call's own updates (call, result, error). */
		tool?: MessageToolUpdate[];
		/** Whether the turn is still streaming. */
		loading?: boolean;
	}

	let { update, tool = [], loading = false }: Props = $props();

	let isOpen = $state(false);
	let stepsOpen = $state(false);

	// "Continue in background" (ADR 0143): only while the call works in a chat that exists.
	let moving = $state(false);
	let moveError = $state<string | null>(null);
	const conversationId = $derived(page.params?.id);
	async function moveToBackground() {
		if (!conversationId || moving) return;
		moving = true;
		moveError = null;
		const result = await moveSubAgentToBackground(conversationId, update.uuid);
		if (result === "gone") moveError = m["chat.subagent.to_background_gone"]();
		else if (result === "limit") moveError = m["chat.subagent.to_background_limit"]();
		else if (result === "failed") moveError = m["chat.subagent.to_background_failed"]();
		moving = false;
	}

	const failure = $derived(subAgentFailure(tool));
	const answer = $derived(subAgentAnswer(update.status, tool));
	const phase = $derived(subAgentPhase(update.status, answer, failure, loading));

	// Only the chat's owner's own surface offers the transcript (`SUBAGENT_TRANSCRIPTS`).
	const canOpenTranscript = getContext<boolean | undefined>(SUBAGENT_TRANSCRIPTS) === true;
	// A sub-agent moved to the background is a row of Background work, not a transcript of its own.
	function openTranscript() {
		if (phase === "background") sidePane.openLibrary();
		else sidePane.openSubAgent(update.uuid);
	}

	const label = $derived(
		{
			working: m["chat.subagent.phase.working"](),
			waiting: m["chat.subagent.phase.waiting"](),
			done: m["chat.subagent.phase.done"](),
			failed: m["chat.subagent.phase.failed"](),
			stopped: m["chat.subagent.phase.stopped"](),
			background: m["chat.subagent.phase.background"](),
		}[phase]
	);
	// The closed card's one-line taste of the answer: markdown marks off, so it
	// reads as prose. The open card renders the real thing.
	// A table has no one-line form, so it is left out: a header row, its `---|---` row, its rows.
	const TABLE =
		/^.*\|.*\n(?=.*\|)[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*(?:\n|$)(?:.*\|.*(?:\n|$))*/gm;
	const plain = (text: string): string =>
		text
			.replace(TABLE, "")
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/^\s*(?:[-+*]|\d+\.)\s+/gm, "")
			.replace(/^\s*#{1,6}\s+/gm, "")
			.replace(/(\*\*|__|[*`])/g, "")
			.replace(/\s+/g, " ")
			.trim();
	const preview = $derived(plain(answer ?? failure ?? ""));
	const stepCount = $derived(update.steps.length);
	const live = $derived(phase === "working" || phase === "waiting");
	// The live status line, with the offer to move the call to the background.
	const showActivity = $derived(live && Boolean(update.activity || (loading && conversationId)));
</script>

<div
	class="my-1.5 flex w-full max-w-full min-w-0 min-w-[17rem] flex-col rounded-lg border border-line bg-surface sm:min-w-[28rem]"
	data-testid="subagent-card"
	data-status={phase}
>
	<div class="flex min-w-0 items-center">
		<button
			type="button"
			class="group/header flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 py-2 text-left select-none focus:outline-hidden"
			onclick={() => (isOpen = !isOpen)}
			aria-expanded={isOpen}
			aria-label={isOpen
				? m["chat.subagent.collapse"]({ title: update.title })
				: m["chat.subagent.expand"]({ title: update.title })}
		>
			{#if update.preset === "research"}
				<LucideSearch class="size-3.5 shrink-0 text-ink-faint" />
			{:else}
				<LucideBot class="size-3.5 shrink-0 text-ink-faint" />
			{/if}
			<span class="min-w-0 truncate text-sm font-medium text-ink-muted" data-testid="subagent-title"
				>{update.title}</span
			>
			<span
				class="hidden min-w-0 shrink-[4] truncate rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-faint sm:inline"
				data-testid="subagent-model">{update.model}</span
			>
			<span class="ml-auto flex shrink-0 items-center gap-1 text-xs" data-testid="subagent-status">
				{#if phase === "working"}
					<span class="router-shimmer text-ink-faint">{label}</span>
				{:else if phase === "waiting"}
					<span class="text-ink-faint" data-testid="subagent-waiting">{label}</span>
				{:else if phase === "done"}
					<LucideCheck class="size-3.5 text-ok" />
					<span class="text-ink-faint">{label}</span>
				{:else if phase === "background"}
					<LucideListChecks class="size-3.5 text-ink-faint" />
					<span class="text-ink-faint">{label}</span>
				{:else if phase === "failed"}
					<LucideTriangleAlert class="size-3.5 text-warn" />
					<span class="text-ink-faint">{label}</span>
				{:else}
					<LucideX class="size-3.5 text-ink-faint" />
					<span class="text-ink-faint">{label}</span>
				{/if}
			</span>
			<LucideChevronRight
				class="size-3.5 shrink-0 transition-all duration-200 group-hover/header:text-gray-600 dark:group-hover/header:text-gray-300 {isOpen
					? 'rotate-90 text-ink-muted'
					: 'text-ink-faint'}"
			/>
		</button>
	</div>

	{#if !live && !isOpen && preview}
		<!-- The padding sits on the wrapper: on the clamped line itself it would
		     show the start of a third line under the clamp. -->
		<div class="px-2.5 pb-1.5">
			<p
				class="line-clamp-2 text-xs break-words {failure !== undefined && answer === undefined
					? 'text-warn'
					: 'text-ink-faint'}"
				data-testid="subagent-preview"
			>
				{preview}
			</p>
		</div>
	{/if}

	<!-- What can be done with the call sits on a line of its own, so the title keeps the room
	     in the header. It wraps rather than squeeze the activity on a narrow card. -->
	{#if canOpenTranscript || showActivity}
		<div class="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 px-2.5 pb-2">
			{#if showActivity}
				<p class="min-w-32 flex-1 truncate text-xs text-ink-faint" data-testid="subagent-activity">
					{update.activity ?? ""}
				</p>
			{/if}
			{#if showActivity && phase === "working" && loading && conversationId}
				<button
					type="button"
					class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-accent hover:bg-accent-subtle disabled:opacity-50"
					data-testid="subagent-to-background"
					aria-label={m["chat.subagent.to_background_label"]({ title: update.title })}
					title={m["chat.subagent.to_background_label"]({ title: update.title })}
					disabled={moving}
					onclick={moveToBackground}
				>
					<LucideListChecks class="size-3.5" />
					{m["chat.subagent.to_background"]()}
				</button>
			{/if}
			{#if canOpenTranscript && subAgentMarks.isDeleted(update.uuid)}
				<span
					class="px-1.5 py-0.5 text-xs text-ink-faint"
					data-testid="subagent-transcript-deleted"
				>
					{m["chat.transcript.deleted_label"]()}
				</span>
			{:else if canOpenTranscript}
				<button
					type="button"
					class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-accent hover:bg-accent-subtle"
					data-testid="subagent-open-transcript"
					aria-label={m["chat.transcript.open_label"]({ title: update.title })}
					title={m["chat.transcript.open_label"]({ title: update.title })}
					onclick={openTranscript}
				>
					<LucideScrollText class="size-3.5" />
					{m["chat.transcript.open"]()}
				</button>
			{/if}
		</div>
	{/if}
	{#if showActivity && moveError}
		<p
			class="px-2.5 pb-2 text-xs text-warn"
			role="alert"
			data-testid="subagent-to-background-error"
		>
			{moveError}
		</p>
	{/if}

	{#if isOpen}
		<div class="flex flex-col gap-2 border-t border-line px-2.5 py-2">
			<span class="font-mono text-xs text-ink-faint sm:hidden">{update.model}</span>
			{#if answer !== undefined && answer.length > 0}
				<div
					class="prose prose-sm max-w-none text-sm dark:prose-invert prose-pre:bg-gray-800 dark:prose-pre:bg-gray-900"
					data-testid="subagent-result"
				>
					<MarkdownRenderer content={answer} />
				</div>
			{:else if failure !== undefined}
				<pre
					class="rounded-lg bg-warn-subtle p-2 font-mono text-xs break-words whitespace-pre-wrap text-warn"
					data-testid="subagent-failure">{failure}</pre>
			{:else if phase === "working"}
				<p class="text-xs text-ink-faint">{m["chat.subagent.no_answer"]()}</p>
			{/if}

			{#if stepCount > 0}
				<div class="flex flex-col gap-1">
					<button
						type="button"
						class="flex w-fit cursor-pointer items-center gap-1 text-xs text-ink-faint select-none hover:text-ink"
						onclick={() => (stepsOpen = !stepsOpen)}
						aria-expanded={stepsOpen}
						data-testid="subagent-steps-toggle"
					>
						<LucideChevronRight
							class="size-3 transition-transform duration-200 {stepsOpen ? 'rotate-90' : ''}"
						/>
						{m["chat.subagent.steps"]({ count: stepCount })}
					</button>
					{#if stepsOpen}
						<ol class="flex list-none flex-col gap-0.5" data-testid="subagent-steps">
							{#each update.steps as step, i (i)}
								<li
									class="flex min-w-0 items-start gap-1.5 text-xs text-ink-muted"
									data-outcome={step.outcome}
								>
									<span class="mt-px w-3 shrink-0 text-center" aria-hidden="true">
										{#if step.outcome === "ok"}
											<LucideCheck class="size-3 text-ok" />
										{:else if step.outcome === "running"}
											<span class="text-ink-faint">…</span>
										{:else if step.outcome === "refused"}
											<LucideX class="size-3 text-warn" />
										{:else}
											<LucideTriangleAlert class="size-3 text-warn" />
										{/if}
									</span>
									<span class="min-w-0 break-words">{step.label}</span>
									{#if step.outcome === "refused"}
										<span class="shrink-0 text-ink-faint">{m["chat.subagent.refused"]()}</span>
									{:else if step.outcome === "error"}
										<span class="shrink-0 text-ink-faint">{m["chat.subagent.step_failed"]()}</span>
									{/if}
								</li>
							{/each}
						</ol>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</div>
