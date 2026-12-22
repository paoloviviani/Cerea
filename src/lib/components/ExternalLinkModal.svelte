<script lang="ts">
	import { SECONDARY } from "#lib/components/overlay/styles.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Modal from "#lib/components/Modal.svelte";

	import LucideX from "~icons/lucide/x";
	import LucideArrowUpRight from "~icons/lucide/arrow-up-right";

	interface Props {
		/**
		 * Must already be validated by the caller: http(s) without userinfo (parseExternalUrl),
		 * or also mailto (parsePdfLink).
		 */
		url: URL;
		onclose?: () => void;
		/** Called when the user confirms, before the dialog closes (a caller that must answer someone). */
		onconfirm?: () => void;
	}

	let { url, onclose, onconfirm }: Props = $props();

	let mail = $derived(url.protocol === "mailto:");

	function close() {
		onclose?.();
	}

	function confirmOpen() {
		window.open(url.href, "_blank", "noopener,noreferrer");
		onconfirm?.();
		close();
	}

	// Unlike user-initiated confirm dialogs, this one is triggered by untrusted
	// preview content, so the confirm button is deliberately NOT auto-focused: a
	// modal popping up mid-typing must not let a stray Enter open the link.
</script>

<Modal onclose={close} width="w-[90dvh] md:w-[480px]">
	<div class="flex w-full flex-col gap-5 p-6">
		<div class="flex items-start justify-between">
			<h2 class="text-md font-semibold text-ink">
				{m["app.external_link.title"]()}
			</h2>
			<button
				type="button"
				class="group outline-hidden"
				onclick={close}
				aria-label={m["app.close"]()}
			>
				<LucideX class="size-5 text-ink-muted group-hover:text-ink-faint" />
			</button>
		</div>

		<p class="text-sm text-ink-muted">
			{mail ? m["app.external_link.mail_body"]() : m["app.external_link.body"]()}
		</p>

		<!-- Built from URL components (host has no userinfo ambiguity) so the
		     rendered string is byte-identical to the URL that window.open gets -->
		<p
			class="rounded-lg border border-line bg-sunken px-3.5 py-2.5 font-mono text-xs break-all text-ink-faint"
		>
			{#if mail}
				<!-- A mail address has no host: the whole link is what opens. -->
				{url.href}
			{:else}
				{url.protocol}//<span class="font-semibold text-ink">{url.host}</span>{url.pathname +
					url.search +
					url.hash}
			{/if}
		</p>

		<div class="flex items-center justify-end gap-2">
			<button type="button" class={SECONDARY} onclick={close}>
				{m["app.cancel"]()}
			</button>
			<button
				type="button"
				class="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-accent-solid px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-solid-hover focus:ring-2 focus:ring-line-strong focus:ring-offset-2 focus:outline-hidden max-sm:min-h-11"
				onclick={confirmOpen}
			>
				{m["app.external_link.open"]()}
				<LucideArrowUpRight class="size-3.5" />
			</button>
		</div>
	</div>
</Modal>
