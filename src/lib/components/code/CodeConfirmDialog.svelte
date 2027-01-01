<!--
	Deliberate removals in the agents tree ask once, here. The dialog owns
	only the question and the failure: the caller's `onconfirm` does the
	work and resolves when the daemon has answered, so a refusal keeps the
	question on screen with the daemon's own words under it — the person
	decides again with the reason in view, the same failure-banner idiom as
	the creation dialogs. Nothing is optimistically removed here; the tree
	is redrawn from the daemon after the daemon says yes.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { onDestroy, onMount, type Snippet } from "svelte";
	import Modal from "#lib/components/Modal.svelte";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		title: string;
		/** The row the question is about, so "this" always names something. */
		target: string;
		/** What disappears and what does not, written for the person asked. */
		message: string;
		confirmLabel: string;
		busyLabel?: string;
		/** The question's tile and button icon; a removal's bin by default. */
		icon?: typeof LucideTrash2;
		/** An extra opt-in the question can carry, e.g. "also remove the
		 * worktree" — unset when the question has nothing beyond the removal
		 * itself. `onconfirm` receives whatever it was last set to. */
		checkboxLabel?: string;
		/** More of the question, under `message`. */
		children?: Snippet;
		/** The answer cannot be given yet: the question is still being put together. */
		confirmDisabled?: boolean;
		/** false for a question that removes nothing. */
		danger?: boolean;
		onconfirm: (checked: boolean) => Promise<void>;
		onclose: () => void;
	}

	let {
		title,
		target,
		message,
		confirmLabel,
		busyLabel,
		icon: Icon = LucideTrash2,
		checkboxLabel,
		children,
		confirmDisabled = false,
		danger = true,
		onconfirm,
		onclose,
	}: Props = $props();

	let busy = $state(false);
	let failure = $state<string | null>(null);
	let checked = $state(false);
	let confirmButtonEl = $state<HTMLButtonElement | undefined>();

	// Dismissed while the answer was on its way: the caller may show another
	// dialog by then, and closing would take that one down.
	let gone = false;
	onDestroy(() => (gone = true));

	// A button that was disabled could not take the focus on opening: give it now, unless the
	// person has moved on from the dialog's surface.
	$effect(() => {
		if (confirmDisabled) return;
		if (document.activeElement?.getAttribute("role") === "dialog") confirmButtonEl?.focus();
	});

	async function confirm() {
		if (busy) return;
		busy = true;
		failure = null;
		try {
			await onconfirm(checked);
			if (!gone) onclose();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.confirm.refused"]();
		} finally {
			busy = false;
		}
	}

	onMount(() => {
		// The dangerous button takes focus, so Enter on an opened question
		// confirms it. Delayed like DeleteConversationModal does: the Modal
		// focuses its own surface on mount, after this component's children
		// mount, and would take the focus straight back.
		setTimeout(() => {
			confirmButtonEl?.focus();
		}, 100);
	});
</script>

<Modal width="max-w-md" closeButton labelledBy="code-confirm-title" {onclose}>
	<div class="p-6">
		<div class="mb-6 flex items-center gap-3">
			<!-- The tile shape is the strip tile's; the wash is the danger tone,
				because the question is not an accent-coloured one. -->
			<div
				class={[
					"flex size-10 shrink-0 items-center justify-center rounded-xl",
					danger ? "bg-danger/15" : "bg-sunken",
				]}
			>
				<Icon class={["size-5", danger ? "text-danger" : "text-ink-muted"]} />
			</div>
			<div>
				<h2 id="code-confirm-title" class={s.TITLE}>{title}</h2>
				<p class={s.SUBTITLE}>{target}</p>
			</div>
		</div>

		{#if failure}
			<div class="{s.ERROR} mb-4">
				<p class="flex items-center gap-1.5 font-medium">
					<LucideTriangleAlert class="size-4" />
					{m["code.confirm.failed"]()}
				</p>
				<p class="mt-1">{failure}</p>
			</div>
		{/if}

		<p class="text-sm text-ink-muted">{message}</p>

		{@render children?.()}

		{#if checkboxLabel}
			<label class="mt-3 flex items-center gap-2 text-sm text-ink-muted">
				<input type="checkbox" bind:checked disabled={busy} />
				{checkboxLabel}
			</label>
		{/if}

		<div class="mt-4 flex justify-end gap-2">
			<button type="button" onclick={onclose} class={s.SECONDARY} disabled={busy}>
				{m["code.common.cancel"]()}
			</button>
			<!-- Destructive borrows the danger text tone rather than a red
				fill, per the palette's own convention (styles.ts). -->
			<button
				bind:this={confirmButtonEl}
				type="button"
				class={danger
					? "btn flex items-center gap-1.5 rounded-lg border border-danger/25 bg-danger-subtle px-3 py-1.5 text-sm font-medium text-danger hover:border-danger/50 disabled:opacity-50"
					: s.PRIMARY}
				disabled={busy || confirmDisabled}
				onclick={() => void confirm()}
			>
				{busy ? (busyLabel ?? confirmLabel) : confirmLabel}
			</button>
		</div>
	</div>
</Modal>
