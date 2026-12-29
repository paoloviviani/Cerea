<!--
	Messages waiting above a composer, oldest first, each with a cancel and, where the caller can
	take one back into the box, an edit. In an agent session they are the follow-ups the machine
	holds until the running turn ends (hello capability `queue`); in a chat, what the user sent
	while a reply ran. A message is shown in the transcript only once it has been sent.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import LucideArrowUp from "~icons/lucide/arrow-up";
	import LucideClock from "~icons/lucide/clock";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideX from "~icons/lucide/x";

	interface Item {
		id: string;
		text: string;
		files?: number;
		/** Still on its way, or being sent: it cannot be taken back now. */
		busy?: boolean;
	}

	interface Props {
		queued: Item[];
		/** Withdraws one; the list itself comes back on the stream. */
		oncancel: (id: string) => void;
		onedit?: (id: string) => void;
		/** Forces one queued message to send right away, stopping the running turn. */
		onsendnow?: (id: string) => void;
		/** The words of a chat: what the message waits for, and what cancelling is called. */
		label?: string;
		waiting?: string;
		cancelLabel?: string;
		editLabel?: string;
		sendNowLabel?: string;
		/** What a message of files alone shows. */
		filesLabel?: (count: number) => string;
	}

	let {
		queued,
		oncancel,
		onedit,
		onsendnow,
		label = m["code.queued.label"](),
		waiting = m["code.queued.waiting"](),
		cancelLabel = m["code.queued.cancel"](),
		editLabel = "",
		sendNowLabel = m["code.queued.send_now"](),
		filesLabel,
	}: Props = $props();
</script>

{#if queued.length > 0}
	<ul
		class="mx-auto mb-2 flex w-full max-w-3xl flex-col gap-1.5 px-1"
		data-testid="queued-messages"
		aria-label={label}
	>
		{#each queued as item (item.id)}
			{@const shown = item.text || (item.files ? (filesLabel?.(item.files) ?? "") : "")}
			<li
				class="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm text-ink-muted"
				data-testid="queued-message"
			>
				<LucideClock class="size-3.5 flex-none" aria-hidden="true" />
				<span class="min-w-0 flex-1 truncate" title={shown}>{shown}</span>
				<span class="flex-none text-xs max-sm:sr-only">{waiting}</span>
				{#if onsendnow}
					<button
						type="button"
						class="flex-none rounded-full p-1 text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40"
						aria-label={sendNowLabel}
						title={sendNowLabel}
						data-testid="queued-send-now"
						disabled={item.busy}
						onclick={() => onsendnow(item.id)}
					>
						<LucideArrowUp class="size-3.5" />
					</button>
				{/if}
				{#if onedit}
					<button
						type="button"
						class="flex-none rounded-full p-1 hover:bg-hover disabled:opacity-40"
						aria-label={editLabel}
						title={editLabel}
						disabled={item.busy}
						onclick={() => onedit(item.id)}
					>
						<LucidePencil class="size-3.5" />
					</button>
				{/if}
				<button
					type="button"
					class="flex-none rounded-full p-1 hover:bg-hover disabled:opacity-40"
					aria-label={cancelLabel}
					title={cancelLabel}
					disabled={item.busy}
					onclick={() => oncancel(item.id)}
				>
					<LucideX class="size-3.5" />
				</button>
			</li>
		{/each}
	</ul>
{/if}
