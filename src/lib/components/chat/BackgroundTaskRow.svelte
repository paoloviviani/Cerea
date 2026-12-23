<!--
	One background task in the side pane's "Background work" section (ADR 0143): its state, how far
	it has got, and Open (its thread), Resume and Cancel; once it is not working, also Archive and
	Delete. The state is the server's: the section
	reads it again while a task is working.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { BackgroundTaskView } from "#lib/types/BackgroundTask.ts";
	import {
		TASK_STATE_TONE,
		taskCanCancel,
		taskCanResume,
		taskIsLive,
	} from "#lib/utils/backgroundWork.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import TypeTile from "#lib/components/artifacts/TypeTile.svelte";
	import EntryMenu from "./EntryMenu.svelte";
	import LucideListChecks from "~icons/lucide/list-checks";
	import LucideExternalLink from "~icons/lucide/external-link";
	import LucidePlay from "~icons/lucide/play";
	import LucideX from "~icons/lucide/x";

	interface Props {
		task: BackgroundTaskView;
		onopen: (task: BackgroundTaskView) => void;
		onresume?: (task: BackgroundTaskView) => void;
		oncancel: (task: BackgroundTaskView) => void;
		/** A cancel is on its way for this task. */
		busy?: boolean;
		onarchive?: (task: BackgroundTaskView, archived: boolean) => void;
		ondelete?: (task: BackgroundTaskView) => Promise<void>;
	}
	let { task, onopen, onresume, oncancel, busy = false, onarchive, ondelete }: Props = $props();

	const LABELS = {
		running: m["chat.background.state_working"],
		needs_user: m["chat.background.state_needs_you"],
		done: m["chat.background.state_done"],
		failed: m["chat.background.state_failed"],
		cancelled: m["chat.background.state_cancelled"],
		interrupted: m["chat.background.state_interrupted"],
	} as const;
</script>

<li
	class="flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-line bg-surface px-2 py-1.5 text-xs"
	data-testid="background-task-row"
	data-state={task.state}
>
	<TypeTile icon={LucideListChecks} tag={m["chat.background.tag_task"]()} />
	<span class="min-w-40 flex-1">
		<span class="block truncate font-medium text-ink" title={task.title}>{task.title}</span>
		<span class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ink-muted">
			<span
				class="{s.PILL} {s.PILL_TONES[TASK_STATE_TONE[task.state]]}"
				role="status"
				data-testid="background-task-state"
			>
				{LABELS[task.state]()}
			</span>
			{#if task.progress && task.progress.steps > 0}
				<span data-testid="background-task-progress">
					{m["chat.background.steps"]({ count: task.progress.steps })}
				</span>
			{/if}
			{#if task.runs > 1}
				<span>{m["chat.background.run_number"]({ count: task.runs })}</span>
			{/if}
			{#if task.state === "running" && task.progress?.activity}
				<span class="min-w-0 truncate" title={task.progress.activity}>{task.progress.activity}</span
				>
			{/if}
		</span>
	</span>
	<span class="ml-auto flex shrink-0 items-center gap-1">
		<button
			type="button"
			class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
			aria-label={m["chat.background.open_label"]({ title: task.title })}
			title={m["chat.background.open_label"]({ title: task.title })}
			data-testid="background-task-open"
			onclick={() => onopen(task)}
		>
			<LucideExternalLink class="size-3.5" />
			{m["chat.background.open"]()}
		</button>
		{#if onresume && taskCanResume(task.state)}
			<button
				type="button"
				class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
				aria-label={m["chat.background.resume_label"]({ title: task.title })}
				title={m["chat.background.resume_label"]({ title: task.title })}
				data-testid="background-task-resume"
				onclick={() => onresume(task)}
			>
				<LucidePlay class="size-3.5" />
				{m["chat.background.resume"]()}
			</button>
		{/if}
		{#if taskCanCancel(task.state)}
			<button
				type="button"
				class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-ink-muted hover:bg-sunken hover:text-ink disabled:opacity-50"
				aria-label={m["chat.background.cancel_label"]({ title: task.title })}
				title={m["chat.background.cancel_label"]({ title: task.title })}
				data-testid="background-task-cancel"
				disabled={busy}
				onclick={() => oncancel(task)}
			>
				<LucideX class="size-3.5" />
				{m["chat.background.cancel"]()}
			</button>
		{/if}
		{#if !taskIsLive(task.state) && onarchive && ondelete}
			<EntryMenu
				title={task.title}
				archived={task.archived === true}
				deleteLabel={m["chat.entries.delete_task"]()}
				deleteMessage={m["chat.entries.delete_task_message"]()}
				onarchive={(next) => onarchive(task, next)}
				ondelete={() => ondelete(task)}
			/>
		{/if}
	</span>
</li>
