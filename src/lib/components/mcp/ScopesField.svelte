<script lang="ts">
	import { m } from "$lib/paraglide/messages";

	interface Props {
		/** What was typed: scopes separated by spaces or new lines. */
		value: string;
		disabled?: boolean;
	}

	let { value = $bindable(), disabled = false }: Props = $props();
</script>

<label class="flex flex-1 flex-col gap-1">
	<span class="text-xs font-medium text-ink-muted"
		>{m["mcp.connectors.scopes"]()}
		<span class="font-normal text-ink-faint">{m["mcp.connectors.scopes_optional"]()}</span></span
	>
	<textarea
		rows="3"
		autocomplete="off"
		spellcheck="false"
		maxlength="4000"
		class="w-full rounded-lg border border-line bg-surface px-3 py-2 font-mono text-xs focus:border-accent focus:ring-1 focus:ring-accent focus:outline-hidden"
		bind:value
		{disabled}
	></textarea>
	<span class="text-xs text-ink-faint">{m["mcp.connectors.scopes_hint"]()}</span>
</label>
