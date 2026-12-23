<!--
	The sign-in behind a user's cloud environments has run out, with the way to renew it. Shown when
	it matters now: they have an environment (it cannot reach the models), or they tried to create
	one. The limit and a failed create or action are messages that go away by themselves (the store).
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { cloud } from "#lib/stores/cloudEnvironments.svelte.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";

	const show = $derived(
		cloud.enabled && cloud.signInAgain && (cloud.signInAsked || cloud.environments.length > 0)
	);
</script>

{#if show}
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
{/if}
