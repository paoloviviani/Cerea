<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";

	interface Props {
		/** Changes whenever the live message receives anything (text, an update, progress). */
		signature: string | number;
		/** A turn is running and this is its live message. */
		active: boolean;
		/** True while the line is showing, so a stale progress line can step aside. */
		quiet?: boolean;
	}

	let { signature, active, quiet = $bindable(false) }: Props = $props();

	/** Quiet this long before the line shows. */
	const SHOW_AFTER_MS = 20_000;
	/** The shown figure moves in steps this size. */
	const STEP_S = 15;

	let lastChange = $state(Date.now());
	let now = $state(Date.now());

	// Any new content restarts the count and clears the line, and so does the turn moving again
	// after it was held (`active` false while it waits for the user).
	$effect(() => {
		void signature;
		void active;
		lastChange = Date.now();
		now = lastChange;
	});

	$effect(() => {
		if (!active) return;
		const id = setInterval(() => {
			now = Date.now();
		}, 5_000);
		return () => clearInterval(id);
	});

	let quietMs = $derived(now - lastChange);
	let text = $derived.by(() => {
		if (quietMs < SHOW_AFTER_MS) return "";
		const seconds = Math.floor(quietMs / 1000 / STEP_S) * STEP_S;
		return seconds < 60
			? m["chat.silence.seconds"]({ n: seconds })
			: m["chat.silence.minutes"]({ n: Math.floor(seconds / 60) });
	});

	$effect(() => {
		quiet = active && text !== "";
	});
</script>

{#if active && text}
	<p class="mt-1 text-xs text-ink-faint" role="status" aria-live="off" data-testid="silence-notice">
		{text}
	</p>
{/if}
