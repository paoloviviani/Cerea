<!--
	The side view of one background task (ADR 0143): what it was asked, the steps it took, what it
	wrote and how it ended. Opened from a row in Background work; Back returns to the list. It reads
	again every few seconds while the task is working.
-->
<script lang="ts">
	import { page } from "$app/state";
	import { m } from "#lib/paraglide/messages.js";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { getChatTask } from "#lib/backgroundTasksApi.ts";
	import { TASK_STATE_TONE, taskIsLive } from "#lib/utils/backgroundWork.ts";
	import type { BackgroundTaskDetail } from "#lib/types/BackgroundTask.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import SidePane from "./SidePane.svelte";
	import TranscriptEntries from "./TranscriptEntries.svelte";
	import LucideArrowLeft from "~icons/lucide/arrow-left";

	const POLL_MS = 3_000;
	const LABELS = {
		running: m["chat.background.state_working"],
		needs_user: m["chat.background.state_needs_you"],
		done: m["chat.background.state_done"],
		failed: m["chat.background.state_failed"],
		cancelled: m["chat.background.state_cancelled"],
		interrupted: m["chat.background.state_interrupted"],
	} as const;

	let conversationId = $derived(page.params?.id);
	let taskId = $derived(sidePane.backgroundTaskId);
	let task = $state<BackgroundTaskDetail | null>(null);
	let loaded = $state(false);

	async function load(chat: string, id: string): Promise<void> {
		try {
			const next = await getChatTask(chat, id);
			if (id === sidePane.backgroundTaskId) task = next;
		} catch {
			// No task to show: the empty state says so.
		}
		loaded = true;
	}

	$effect(() => {
		if (!(sidePane.open && sidePane.view === "backgroundTask" && conversationId && taskId)) return;
		const chat = conversationId;
		const id = taskId;
		task = null;
		loaded = false;
		void load(chat, id);
		const timer = setInterval(() => {
			if (!task || taskIsLive(task.state)) void load(chat, id);
		}, POLL_MS);
		return () => clearInterval(timer);
	});
</script>

{#if sidePane.open && sidePane.view === "backgroundTask"}
	<SidePane
		label={m["chat.background.panel_label"]()}
		title={task?.title ?? m["chat.background.panel_title"]()}
	>
		{#snippet children()}
			<div
				class="scrollbar-custom min-h-0 flex-1 overflow-y-auto bg-surface p-4"
				data-testid="background-task-pane"
			>
				<button
					type="button"
					class="mb-3 flex items-center gap-1 text-xs text-accent hover:underline"
					onclick={() => sidePane.openLibrary()}
				>
					<LucideArrowLeft class="size-3.5" />
					{m["chat.background.back"]()}
				</button>
				{#if !task && !loaded}
					<p class="py-8 text-center text-sm text-ink-muted">{m["chat.background.loading"]()}</p>
				{:else if !task}
					<p class="py-8 text-center text-sm text-ink-muted">
						{m["chat.background.load_failed"]()}
					</p>
				{:else}
					<p class="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-muted">
						<span
							class="{s.PILL} {s.PILL_TONES[TASK_STATE_TONE[task.state]]}"
							role="status"
							data-testid="background-task-pane-state"
						>
							{LABELS[task.state]()}
						</span>
						{#if task.progress && task.progress.steps > 0}
							<span>{m["chat.background.steps"]({ count: task.progress.steps })}</span>
						{/if}
						{#if task.runs > 1}
							<span>{m["chat.background.run_number"]({ count: task.runs })}</span>
						{/if}
					</p>
					{#if task.blocked && task.blocked.length > 0}
						<p class="mb-3 rounded-lg bg-warn-subtle p-2 text-xs text-warn">
							{m["chat.background.needs_approval"]({ tools: task.blocked.join(", ") })}
						</p>
					{/if}
					{#if task.error}
						<p class={s.SECTION_TITLE}>{m["chat.background.why_stopped"]()}</p>
						<p class="mb-3 text-sm wrap-break-word whitespace-pre-wrap text-ink">{task.error}</p>
					{/if}
					{#if task.result}
						<p class={s.SECTION_TITLE}>{m["chat.background.result"]()}</p>
						<p
							class="mb-4 rounded-lg bg-sunken p-3 text-sm wrap-break-word whitespace-pre-wrap text-ink"
							data-testid="background-task-result"
						>
							{task.result}
						</p>
					{/if}
					{#if task.thread.length === 0}
						<p class="text-xs text-ink-muted">{m["chat.background.empty_thread"]()}</p>
					{:else}
						<div data-testid="background-task-thread">
							{#key taskId}
								<TranscriptEntries entries={task.thread} live={taskIsLive(task.state)} />
							{/key}
						</div>
					{/if}
				{/if}
			</div>
		{/snippet}
	</SidePane>
{/if}
