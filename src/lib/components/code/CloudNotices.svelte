<!--
	What the cloud environments feature has to say that a button cannot: that the user is at their
	limit, that their sign-in must be renewed (with the way to do it, never a raw error), and what
	the last failed create or action said.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { cloud } from "$lib/stores/cloudEnvironments.svelte";
	import { codeReauth } from "$lib/stores/codeReauth.svelte";

	const atLimit = $derived(cloud.enabled && cloud.used >= cloud.limit);
</script>

{#if cloud.enabled}
	{#if cloud.signInAgain}
		<div
			class="mx-2 mb-1 rounded-lg bg-sunken px-3 py-2 text-xs text-ink-muted"
			data-testid="cloud-sign-in-again"
			role="alert"
		>
			<p class="flex items-start gap-1.5 font-medium">
				<LucideTriangleAlert class="mt-px size-3.5 shrink-0" />
				{m["code.cloud.sign_in_again"]()}
			</p>
			<p class="mt-1">{m["code.cloud.sign_in_again_detail"]()}</p>
			<a
				class="mt-2 inline-flex h-7 items-center rounded-lg bg-accent-solid px-2.5 font-medium text-white hover:bg-accent-solid-hover"
				href={codeReauth.reauthPath}
				data-testid="cloud-sign-in-again-action"
			>
				{m["code.cloud.sign_in_again_action"]()}
			</a>
		</div>
	{:else if atLimit}
		<p class="px-2 pb-1 text-xs text-ink-faint" data-testid="cloud-limit">
			{m["code.cloud.limit"]({ used: cloud.used, limit: cloud.limit })}. {m[
				"code.cloud.limit_hint"
			]()}
		</p>
	{/if}
	{#if cloud.error}
		<div
			class="mx-2 mb-1 rounded-lg bg-danger-subtle p-2 text-xs text-danger"
			data-testid="cloud-error"
			role="alert"
		>
			<p class="flex items-start gap-1.5 font-medium">
				<LucideTriangleAlert class="mt-px size-3.5 shrink-0" />
				{cloud.error}
			</p>
		</div>
	{/if}
{/if}
