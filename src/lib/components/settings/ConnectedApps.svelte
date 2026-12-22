<!-- Settings → Application: the apps signed in as the user, and Remove (ADR 0169). -->
<script lang="ts">
	import { onMount } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { listAppSignIns, removeAppSignIn, type AppSignInView } from "#lib/appSignInApi.ts";
	import { CARD_ACTION_DANGER, DANGER_SOLID, SECONDARY } from "#lib/components/overlay/styles.ts";
	import Modal from "#lib/components/Modal.svelte";

	let apps = $state<AppSignInView[]>([]);
	let loaded = $state(false);
	let failure = $state(false);
	let confirming = $state<AppSignInView | null>(null);
	let busy = $state(false);

	async function load() {
		try {
			apps = await listAppSignIns();
			loaded = true;
		} catch {
			failure = true;
		}
	}
	onMount(load);

	async function remove(app: AppSignInView) {
		busy = true;
		failure = false;
		try {
			await removeAppSignIn(app.id);
			apps = apps.filter((a) => a.id !== app.id);
		} catch {
			failure = true;
		} finally {
			busy = false;
			confirming = null;
		}
	}
</script>

<section
	aria-labelledby="connected-apps-heading"
	class="rounded-lg border border-line bg-surface px-3 py-3"
	data-testid="connected-apps"
>
	<h2 id="connected-apps-heading" class="text-sm font-medium text-ink">
		{m["settings.connected_apps.title"]()}
	</h2>
	<p class="text-xs text-ink-faint">{m["settings.connected_apps.intro"]()}</p>
	{#if failure}
		<p class="mt-2 text-xs text-danger" role="alert">{m["settings.connected_apps.failed"]()}</p>
	{/if}
	{#if loaded && apps.length === 0}
		<p class="mt-2 text-xs text-ink-muted">{m["settings.connected_apps.empty"]()}</p>
	{:else if apps.length > 0}
		<ul class="mt-2 divide-y divide-line">
			{#each apps as app (app.id)}
				<li class="flex items-center justify-between gap-3 py-2" data-testid="connected-app">
					<div class="min-w-0">
						<div class="text-sm font-medium break-all text-ink"><bdi>{app.appName}</bdi></div>
						<div class="text-xs break-all text-ink-muted"><bdi>{app.deviceName}</bdi></div>
						<div class="text-xs text-ink-faint">
							{m["settings.connected_apps.added"]({ date: formatDateTime(app.createdAt) })}
							·
							{m["settings.connected_apps.last_used"]({ date: formatDateTime(app.lastUsedAt) })}
						</div>
					</div>
					<button type="button" class={CARD_ACTION_DANGER} onclick={() => (confirming = app)}>
						{m["settings.connected_apps.remove"]()}
					</button>
				</li>
			{/each}
		</ul>
	{/if}
</section>

{#if confirming}
	<Modal onclose={() => (confirming = null)} width="w-[90dvh] md:w-[480px]">
		<div class="flex w-full flex-col gap-5 p-6">
			<h2 class="text-md font-semibold break-all text-ink">
				{m["settings.connected_apps.confirm_title"]({ app: confirming.appName })}
			</h2>
			<p class="text-sm text-ink-muted">
				{m["settings.connected_apps.confirm_body"]({ device: confirming.deviceName })}
			</p>
			<div class="flex items-center justify-end gap-2">
				<button type="button" class={SECONDARY} onclick={() => (confirming = null)}>
					{m["settings.connected_apps.cancel"]()}
				</button>
				<button
					type="button"
					class={DANGER_SOLID}
					disabled={busy}
					onclick={() => confirming && remove(confirming)}
					data-testid="connected-app-confirm"
				>
					{m["settings.connected_apps.remove"]()}
				</button>
			</div>
		</div>
	</Modal>
{/if}
