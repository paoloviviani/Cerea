<!--
	The computers that wait for the user's Confirm, each with Confirm and Reject:
	in the pairing dialog, and on the Agents start page, where an app sends the
	user to confirm the computer it runs on.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import LucideLaptop from "~icons/lucide/laptop";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideCheck from "~icons/lucide/check";
	import LucideX from "~icons/lucide/x";
	import { confirmDevice, revokeDevice, type CodeDeviceView } from "#lib/codeApi.ts";
	import {
		codeDeviceList,
		refreshCodeDevices,
		dropCodeDevice,
	} from "#lib/stores/codeDeviceList.svelte.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import CodeConfirmDialog from "./CodeConfirmDialog.svelte";

	interface Props {
		/** Said when none waits; without it nothing is drawn then. */
		empty?: string;
		onpaired?: (device: CodeDeviceView) => void;
		/** Ask before rejecting. Not for use inside another dialog. */
		askReject?: boolean;
	}
	let { empty, onpaired, askReject = false }: Props = $props();

	let busy = $state<string | null>(null);
	let failure = $state<string | null>(null);
	let asking = $state<CodeDeviceView | null>(null);

	const pending = $derived(codeDeviceList.devices.filter((device) => device.status === "pending"));

	// With no computer left waiting there is nothing for a failure or a question to be about.
	$effect(() => {
		if (pending.length === 0 && failure) failure = null;
		if (asking && !pending.some((device) => device.id === asking?.id)) asking = null;
	});

	async function confirm(device: CodeDeviceView) {
		busy = device.id;
		failure = null;
		try {
			await confirmDevice(device.id);
			await refreshCodeDevices();
			onpaired?.(device);
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.pair.could_not_confirm"]();
			void refreshCodeDevices();
		} finally {
			busy = null;
		}
	}

	/** A refusal re-reads the list too: the computer may no longer be waiting. */
	async function revoke(device: CodeDeviceView) {
		try {
			await revokeDevice(device.id, device.cloudEnvironmentId);
			dropCodeDevice(device.id);
		} finally {
			void refreshCodeDevices();
		}
	}

	async function reject(device: CodeDeviceView) {
		if (askReject) {
			asking = device;
			return;
		}
		busy = device.id;
		failure = null;
		try {
			await revoke(device);
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.pair.could_not_reject"]();
		} finally {
			busy = null;
		}
	}
</script>

{#if pending.length > 0 || empty}
	<div data-testid="pending-computers">
		<p class={s.LABEL}>{m["code.pair.waiting"]()}</p>
		{#if failure}
			<div class="{s.ERROR} mt-2">
				<p class="flex items-center gap-1.5 font-medium">
					<LucideTriangleAlert class="size-4" />
					{failure}
				</p>
			</div>
		{/if}
		{#if pending.length === 0}
			{#if empty}<p class="mt-1 text-xs text-ink-muted">{empty}</p>{/if}
		{:else}
			<ul class="mt-2 flex flex-col gap-2">
				{#each pending as device (device.id)}
					<li class="flex items-center gap-2 rounded-lg border border-line bg-surface p-2">
						<LucideLaptop class="size-4 shrink-0 text-ink-muted" />
						<span class="min-w-0 flex-1 truncate text-sm text-ink">{device.name}</span>
						<button
							type="button"
							class="flex h-7 items-center gap-1 rounded-lg bg-accent-solid px-2 text-xs font-medium text-white hover:bg-accent-solid-hover disabled:opacity-60"
							disabled={busy === device.id}
							onclick={() => void confirm(device)}
						>
							<LucideCheck class="size-3.5" />
							{m["code.pair.confirm"]()}
						</button>
						<button
							type="button"
							class="flex h-7 items-center gap-1 rounded-lg border border-line px-2 text-xs font-medium text-ink-muted hover:bg-sunken disabled:opacity-60"
							disabled={busy === device.id}
							onclick={() => void reject(device)}
						>
							<LucideX class="size-3.5" />
							{m["code.pair.reject"]()}
						</button>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
{/if}

{#if asking}
	{@const device = asking}
	<CodeConfirmDialog
		title={m["code.nav.reject_title"]()}
		target={device.name}
		message={m["code.nav.reject_message"]()}
		confirmLabel={m["code.nav.reject_machine"]()}
		busyLabel={m["code.nav.revoking"]()}
		onconfirm={() => revoke(device)}
		onclose={() => (asking = null)}
	/>
{/if}
