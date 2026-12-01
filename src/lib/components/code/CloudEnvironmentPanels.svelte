<!--
	The two things an environment's menu opens in place under its row: the rename form and the
	delete confirmation. Inline, not a dialog: the words are short and the row stays in view.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { cloud, deleteCloud, renameCloud } from "$lib/stores/cloudEnvironments.svelte";
	import type { EnvironmentView } from "$lib/types/CloudEnvironment";

	interface Props {
		env: EnvironmentView;
		kind: "rename" | "delete";
		onclose: () => void;
	}
	let { env, kind, onclose }: Props = $props();

	// The name is only read when the form opens: later server answers must not overwrite typing.
	// svelte-ignore state_referenced_locally
	let name = $state(env.name);
	const busy = $derived(cloud.busy[env.id]);

	async function save(event: SubmitEvent) {
		event.preventDefault();
		const next = name.trim();
		if (!next || next === env.name) return onclose();
		if (await renameCloud(env.id, next)) onclose();
	}
	async function remove() {
		if (await deleteCloud(env.id)) onclose();
	}

	const BTN = "h-7 rounded-lg px-2.5 text-xs font-medium disabled:opacity-50";
</script>

{#if kind === "rename"}
	<form
		class="mb-1.5 ml-7 flex items-center gap-1.5 pr-1"
		onsubmit={save}
		data-testid="cloud-rename"
	>
		<input
			class="h-7 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2 text-xs text-ink"
			bind:value={name}
			maxlength={60}
			aria-label={m["code.cloud.rename_label"]()}
			disabled={busy === "rename"}
		/>
		<button
			type="submit"
			class="{BTN} bg-blue-600 text-white hover:bg-blue-700"
			disabled={busy === "rename" || !name.trim()}
		>
			{m["code.cloud.rename_save"]()}
		</button>
		<button
			type="button"
			class="{BTN} border border-line bg-surface text-ink hover:bg-sunken"
			onclick={onclose}
		>
			{m["code.cloud.rename_cancel"]()}
		</button>
	</form>
{:else}
	<div
		class="mb-1.5 ml-7 rounded-lg border border-red-200 bg-red-50 p-2 text-xs text-red-900 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-200"
		role="alertdialog"
		aria-label={m["code.cloud.delete"]()}
		data-testid="cloud-delete-confirm"
	>
		<p>{m["code.cloud.delete_confirm"]()}</p>
		<div class="mt-2 flex items-center gap-1.5">
			<button
				type="button"
				class="{BTN} bg-red-600 text-white hover:bg-red-700"
				disabled={busy === "delete"}
				onclick={remove}
			>
				{busy === "delete" ? m["code.cloud.deleting"]() : m["code.cloud.delete_confirm_action"]()}
			</button>
			<button
				type="button"
				class="{BTN} border border-line bg-surface text-ink hover:bg-sunken"
				disabled={busy === "delete"}
				onclick={onclose}
			>
				{m["code.cloud.rename_cancel"]()}
			</button>
		</div>
	</div>
{/if}
