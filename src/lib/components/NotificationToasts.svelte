<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { fade } from "svelte/transition";
	import Portal from "./Portal.svelte";
	import { useNotificationsStore } from "#lib/stores/notifications.svelte.ts";
	import type { GenerationStatus } from "#lib/types/Generation.ts";

	const notifications = useNotificationsStore();

	/** At most two at once: a column of them covers the chat in a narrow panel. Errors go first,
	 * then the newest of the rest. A hidden one keeps its own timer, so it comes back only if a
	 * shown one goes first. Both lists draw their ids from one counter. */
	const MAX_SHOWN = 2;
	const shown = $derived(
		new Set(
			[
				...notifications.messages.map((n) => ({ id: n.id, error: n.tone === "error" })),
				...notifications.items.map((n) => ({ id: n.id, error: n.status === "error" })),
			]
				.sort((a, b) => Number(b.error) - Number(a.error) || b.id - a.id)
				.slice(0, MAX_SHOWN)
				.map((n) => n.id)
		)
	);
	const messages = $derived(notifications.messages.filter((notice) => shown.has(notice.id)));
	const items = $derived(notifications.items.filter((notice) => shown.has(notice.id)));

	function label(status: GenerationStatus): string {
		if (status === "completed") return m["app.notification.completed"]();
		if (status === "interrupted") return m["app.notification.interrupted"]();
		return m["app.notification.failed"]();
	}

	function dotClass(status: GenerationStatus): string {
		if (status === "completed") return "bg-green-500";
		if (status === "error") return "bg-red-500";
		return "bg-gray-400";
	}
</script>

<!-- Bottom right only where a full-width notice clears the centred composer with the sidebar open.
     Narrower than that, down to the browser extension's side panel, it took the clicks meant for
     Send and Stop. -->
<Portal>
	<div
		class="pointer-events-none fixed right-0 bottom-0 z-50 flex flex-col items-end gap-2 p-4 max-[108rem]:top-[calc(4rem+env(safe-area-inset-top))] max-[108rem]:bottom-auto max-sm:text-sm"
	>
		{#each messages as message (message.id)}
			<div
				role="status"
				transition:fade|global={{ duration: 200 }}
				class="pointer-events-auto flex max-w-xs items-center gap-2 rounded-lg bg-white/95 px-3 py-2 text-sm text-gray-800 shadow-lg ring-1 ring-gray-200 dark:bg-gray-800/95 dark:text-gray-100 dark:ring-gray-700"
			>
				<span
					class="size-2 flex-none rounded-full {message.tone === 'error'
						? 'bg-red-500'
						: 'bg-green-500'}"
				></span>
				<span class="min-w-0">{message.text}</span>
			</div>
		{/each}
		{#each items as item (item.id)}
			<a
				href="{base}/conversation/{item.conversationId}"
				transition:fade|global={{ duration: 200 }}
				onclick={() => notifications.dismiss(item.id)}
				class="pointer-events-auto flex max-w-xs items-center gap-2 rounded-lg bg-white/95 px-3 py-2 text-sm text-gray-800 shadow-lg ring-1 ring-gray-200 hover:bg-white dark:bg-gray-800/95 dark:text-gray-100 dark:ring-gray-700 dark:hover:bg-gray-700"
			>
				<span class="size-2 flex-none rounded-full {dotClass(item.status)}"></span>
				<span class="min-w-0 truncate">
					<span class="font-semibold">{label(item.status)}</span>
					{#if item.title}
						<span class="text-gray-500 dark:text-gray-400">
							· <span class="first-letter:uppercase">{item.title}</span>
						</span>
					{/if}
				</span>
			</a>
		{/each}
	</div>
</Portal>
