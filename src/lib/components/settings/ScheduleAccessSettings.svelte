<!--
	Settings → Application: the background access scheduled chats run on.

	A chat schedule runs while its owner is away, so it needs an access of its own to the
	deployment's models (an OIDC refresh token the person gave once). This shows whether it is
	given, how many chat schedules depend on it, and revokes it: the access is revoked at the
	identity provider where that can be, and the chat schedules switch off until it is given again.
-->
<script lang="ts">
	import { onMount } from "svelte";
	import { m } from "$lib/paraglide/messages";
	import {
		getScheduleGrant,
		stopScheduleGrant,
		type ScheduleGrantStatus,
	} from "$lib/scheduleGrantApi";

	/** Called once the first request has answered (or failed), so the pane around this section
	 * can reveal in one step instead of the section appearing a beat later. */
	let { onsettled }: { onsettled?: () => void } = $props();

	let status = $state<ScheduleGrantStatus | null>(null);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let stoppedNote = $state<number | null>(null);

	async function load() {
		try {
			status = await getScheduleGrant();
		} catch {
			status = null;
		}
	}
	onMount(() => void load().finally(() => onsettled?.()));

	async function stop() {
		busy = true;
		failure = null;
		try {
			const { disabled } = await stopScheduleGrant();
			stoppedNote = disabled;
			await load();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["settings.schedule_access.could_not_stop"]();
		} finally {
			busy = false;
		}
	}
</script>

{#if status?.required}
	<div class="mt-6 flex flex-col gap-1.5" data-testid="schedule-access">
		<h2 class="text-sm font-medium text-ink">
			{m["settings.schedule_access.title"]()}
		</h2>
		<p class="text-xs text-ink-faint">
			{status.active
				? m["settings.schedule_access.granted"]({ count: status.chatSchedules })
				: status.granted
					? m["settings.schedule_access.stopped_state"]()
					: m["settings.schedule_access.not_granted"]()}
		</p>
		{#if status.active}
			<button
				type="button"
				class="min-h-9 self-start rounded-lg border border-line px-3 py-1.5 text-sm text-ink-muted hover:bg-hover disabled:opacity-50 max-sm:min-h-11"
				disabled={busy}
				onclick={stop}
				data-testid="schedule-access-stop"
			>
				{m["settings.schedule_access.stop"]()}
			</button>
			<p class="text-xs text-ink-faint">
				{m["settings.schedule_access.stop_hint"]()}
			</p>
		{/if}
		{#if stoppedNote !== null && !status.active}
			<p class="text-xs text-ink-faint" data-testid="schedule-access-stopped">
				{m["settings.schedule_access.stopped"]({ count: stoppedNote })}
			</p>
		{/if}
		{#if failure}
			<p class="text-xs text-danger" role="alert">{failure}</p>
		{/if}
	</div>
{/if}
