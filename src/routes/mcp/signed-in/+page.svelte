<!--
	The end of a connector sign-in started by an app: the browser it opened says how it went. It
	covers the app's shell, as the app sign-in pages do (docs/dev/app-sign-in.md).
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { PRIMARY } from "#lib/components/overlay/styles.ts";

	let { data } = $props();

	const PROBLEMS = {
		declined: m["mcp.signed_in.declined"],
		"wrong-user": m["mcp.signed_in.wrong_user"],
		"no-session": m["mcp.signed_in.no_session"],
		failed: m["mcp.signed_in.failed"],
	};

	const title = $derived(
		data.connected ? m["mcp.signed_in.title_done"]() : m["mcp.signed_in.title_not_done"]()
	);
</script>

<svelte:head><title>{title}</title></svelte:head>

<div class="fixed inset-0 z-50 overflow-y-auto bg-page p-4">
	<main
		class="mx-auto my-8 flex w-full max-w-md flex-col gap-4 rounded-lg border border-line bg-surface p-6"
	>
		<h1 class="text-md font-semibold text-ink">{title}</h1>
		{#if data.connected}
			<p class="text-sm break-words text-ink" role="status">
				{m["mcp.signed_in.done"]({ name: data.name ?? "" })}
			</p>
			<p class="text-sm text-ink-muted">{m["mcp.signed_in.go_back"]()}</p>
		{:else}
			{#if data.name}
				<p class="text-sm font-semibold break-words text-ink"><bdi>{data.name}</bdi></p>
			{/if}
			<p class="text-sm text-ink-muted" role="alert">{PROBLEMS[data.problem]()}</p>
			{#if data.signIn}
				<a class="{PRIMARY} self-start pl-3" href={data.signIn} data-sveltekit-reload>
					{m["mcp.signed_in.sign_in"]()}
				</a>
			{:else}
				<p class="text-sm text-ink-muted">{m["mcp.signed_in.try_again"]()}</p>
			{/if}
		{/if}
		<a class="text-sm text-ink-muted underline" href="{base}/" data-sveltekit-reload>
			{m["mcp.signed_in.home"]()}
		</a>
	</main>
</div>
