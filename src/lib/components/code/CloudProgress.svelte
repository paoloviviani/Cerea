<!--
	The way a cloud environment comes up (creating, starting, pairing, ready): four dots in order,
	the finished ones ticked, the current one pulsing. Shown on the card of an environment that has
	no machine row yet, and under the row of one that is starting again.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import LucideCheck from "~icons/lucide/check";
	import { CLOUD_STEPS, type CloudStep } from "$lib/utils/cloudEnvironmentSteps";

	interface Props {
		step: CloudStep;
		name: string;
	}
	let { step, name }: Props = $props();
	const at = $derived(CLOUD_STEPS.indexOf(step));
	const label = (s: CloudStep) =>
		s === "creating"
			? m["code.cloud.step_creating"]()
			: s === "starting"
				? m["code.cloud.step_starting"]()
				: s === "pairing"
					? m["code.cloud.step_pairing"]()
					: m["code.cloud.step_ready"]();
</script>

<ol
	class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px]"
	aria-label={m["code.cloud.progress_label"]({ name })}
	data-testid="cloud-progress"
	data-step={step}
>
	{#each CLOUD_STEPS as s, i (s)}
		{@const done = i < at || step === "ready"}
		{@const current = i === at && step !== "ready"}
		<li
			class="flex items-center gap-1 {done
				? 'text-ok'
				: current
					? 'font-medium text-ink'
					: 'text-ink-faint'}"
			aria-current={current ? "step" : undefined}
			data-step-name={s}
			data-state={done ? "done" : current ? "current" : "todo"}
		>
			<span
				class="flex size-3.5 shrink-0 items-center justify-center rounded-full border {done
					? 'border-ok/30 bg-ok text-white'
					: current
						? 'animate-pulse border-accent bg-accent-solid'
						: 'border-line'}"
			>
				{#if done}<LucideCheck class="size-2.5" />{/if}
			</span>
			{label(s)}
		</li>
	{/each}
</ol>
