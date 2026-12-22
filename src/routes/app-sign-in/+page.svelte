<!--
	The consent page of app sign-in (ADR 0169). Server-rendered with no script of its own: the two
	buttons are a plain form, pressed by the user. It covers the app's shell, which has nothing to do
	with this decision.
-->
<script lang="ts">
	import { onMount } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { PRIMARY, SECONDARY } from "#lib/components/overlay/styles.ts";

	let { data, form } = $props();

	// Only a client-side navigation gets here with `reload`: a document load carries the form.
	onMount(() => {
		if (data.view === "reload") location.reload();
	});

	const problem = $derived(form?.problem ?? (data.view === "problem" ? data.problem : null));

	// The answer to a form counts, not the page loaded under it.
	const back: string | undefined = $derived.by(() => {
		if (form) return "back" in form && typeof form.back === "string" ? form.back : undefined;
		return data.view === "problem" && "back" in data ? data.back : undefined;
	});

	const PROBLEMS: Record<string, () => string> = {
		parameters: m["app_sign_in.problem.request"],
		redirect_uri: m["app_sign_in.problem.request"],
		pkce: m["app_sign_in.problem.request"],
		name: m["app_sign_in.problem.name"],
		renew: m["app_sign_in.problem.renew"],
		reauth: m["app_sign_in.problem.reauth"],
		access: m["app_sign_in.problem.access"],
		expired: m["app_sign_in.problem.expired"],
		limited: m["app_sign_in.problem.limited"],
		unavailable: m["app_sign_in.problem.unavailable"],
	};
</script>

<svelte:head><title>{m["app_sign_in.title"]()}</title></svelte:head>

<div class="fixed inset-0 z-50 overflow-y-auto bg-page p-4">
	<main
		class="mx-auto my-8 flex w-full max-w-md flex-col gap-4 rounded-lg border border-line bg-surface p-6"
	>
		{#if problem}
			<h1 class="text-md font-semibold text-ink">{m["app_sign_in.problem.title"]()}</h1>
			<p class="text-sm text-ink-muted" role="alert">{(PROBLEMS[problem] ?? PROBLEMS.expired)()}</p>
			{#if data.view === "problem" && "signInAgain" in data && data.signInAgain}
				<a class="{SECONDARY} self-start" href={data.signInAgain} data-sveltekit-reload>
					{m["app_sign_in.sign_in_again"]()}
				</a>
			{/if}
			{#if back}
				<a class="{SECONDARY} self-start" href={back}>{m["app_sign_in.back_to_app"]()}</a>
			{/if}
			<a class="text-sm text-ink-muted underline" href="{base}/" data-sveltekit-reload>
				{m["app_sign_in.home"]()}
			</a>
		{:else if data.view === "consent"}
			<h1 class="text-md font-semibold text-ink">
				{data.renew ? m["app_sign_in.renew_title"]() : m["app_sign_in.title"]()}
			</h1>
			{#if data.renew}
				<p class="text-sm text-ink-muted">{m["app_sign_in.renew_reason"]()}</p>
			{/if}
			<dl class="flex flex-col gap-3 text-sm">
				<!-- The two names are the app's own words: boxed, and isolated from the text around
				     them in whatever direction they are written. -->
				{#each [{ label: m["app_sign_in.app"](), value: data.appName, testid: "app-sign-in-name" }, { label: m["app_sign_in.device"](), value: data.deviceName, testid: "app-sign-in-device" }] as name (name.testid)}
					<div>
						<dt class="text-xs text-ink-faint">{name.label}</dt>
						<dd
							class="my-1 overflow-hidden rounded-lg border border-line px-3 py-2 font-semibold break-all text-ink"
							data-testid={name.testid}
						>
							<bdi class="[unicode-bidi:isolate]">{name.value}</bdi>
						</dd>
						<dd class="text-xs text-warn">{m["app_sign_in.not_verified"]()}</dd>
					</div>
				{/each}
				<div>
					<dt class="text-xs text-ink-faint">{m["app_sign_in.return_address"]()}</dt>
					<dd class="font-mono text-xs break-all text-ink">{data.redirectUri}</dd>
				</div>
				<div>
					<dt class="text-xs text-ink-faint">{m["app_sign_in.account"]()}</dt>
					<dd class="break-all text-ink">{data.account}</dd>
				</div>
			</dl>
			<p class="rounded-lg bg-hover px-3 py-2 text-sm text-ink">{m["app_sign_in.warning"]()}</p>
			<form method="POST" class="flex justify-end gap-2">
				<input type="hidden" name="request" value={data.nonce} />
				<button class={SECONDARY} type="submit" name="decision" value="cancel">
					{m["app_sign_in.cancel"]()}
				</button>
				<!-- PRIMARY leaves less room on the left, for an icon; this one has none. -->
				<button class="{PRIMARY} pl-3" type="submit" name="decision" value="allow">
					{m["app_sign_in.allow"]()}
				</button>
			</form>
		{/if}
	</main>
</div>
