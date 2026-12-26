<!--
	One line under a cloud environment's machine row: what state it is in (running, stopped by
	idle, starting, or the error), its disk use, and the note when the administrator has turned
	the feature off. An environment on its way up shows its progress steps instead.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { EnvironmentView } from "#lib/types/CloudEnvironment.ts";
	import { cloudStep, formatMb } from "#lib/utils/cloudEnvironmentSteps.ts";
	import CloudProgress from "./CloudProgress.svelte";

	interface Props {
		env: EnvironmentView;
		/** Where the line starts: under a tree row by default. */
		indent?: string;
	}
	let { env, indent = "ml-7" }: Props = $props();

	const stateText = $derived(
		env.state === "ready"
			? m["code.cloud.state_ready"]()
			: env.state === "starting"
				? m["code.cloud.state_starting"]()
				: env.state === "failed"
					? env.error
						? m["code.cloud.error"]({ message: env.error })
						: m["code.cloud.error_unknown"]()
					: env.stopped === "idle"
						? env.machine?.idleStopMinutes
							? m["code.cloud.state_stopped_idle"]({ minutes: env.machine.idleStopMinutes })
							: m["code.cloud.state_stopped_idle_plain"]()
						: m["code.cloud.state_stopped"]()
	);
	const disk = $derived(
		env.machine?.diskMb == null
			? null
			: env.machine.limits.diskMb
				? m["code.cloud.disk"]({
						used: formatMb(env.machine.diskMb),
						limit: formatMb(env.machine.limits.diskMb),
					})
				: m["code.cloud.disk_used"]({ used: formatMb(env.machine.diskMb) })
	);
</script>

<div
	class="mb-1 {indent} pr-1 text-xs {env.state === 'failed' ? 'text-danger' : 'text-ink-faint'}"
	data-testid="cloud-status"
	data-state={env.state}
>
	{#if env.state === "starting"}
		<CloudProgress step={cloudStep(env)} name={env.name} />
	{:else}
		<p class="flex flex-wrap items-center gap-x-1.5">
			<span data-testid="cloud-state">{stateText}</span>
			{#if disk}<span aria-hidden="true">·</span><span data-testid="cloud-disk">{disk}</span>{/if}
		</p>
	{/if}
	{#if env.note}
		<p class="mt-0.5" data-testid="cloud-note">
			{env.note === "admin_off"
				? m["code.cloud.note_admin_off"]()
				: m["code.cloud.note_not_deployed"]()}
		</p>
	{/if}
</div>
