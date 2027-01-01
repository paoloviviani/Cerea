<!--
	The items of a computer's ⋯ menu, the same in the Computers tree and on the Computers page.
	What opens a dialog is asked of the caller (`DeviceDialogs`), and so is the form of a cloud
	environment, which opens under the computer's own row.
-->
<script lang="ts">
	import { page } from "$app/state";
	import { m } from "#lib/paraglide/messages.js";
	import { DropdownMenu } from "bits-ui";
	import { MENU_ITEM, MENU_ITEM_DANGER } from "./RowMenu.svelte";
	import LucidePlus from "~icons/lucide/plus";
	import LucideUsers from "~icons/lucide/users";
	import LucideInfo from "~icons/lucide/info";
	import LucideShield from "~icons/lucide/shield";
	import LucideCheck from "~icons/lucide/check";
	import LucidePlay from "~icons/lucide/play";
	import LucideSquare from "~icons/lucide/square";
	import LucidePencil from "~icons/lucide/pencil";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucideUnplug from "~icons/lucide/unplug";
	import { setNeverReview, type CodeDeviceView } from "#lib/codeApi.ts";
	import { refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
	import { cloud, cloudFor, startCloud, stopCloud } from "#lib/stores/cloudEnvironments.svelte.ts";
	import { displayRunMode } from "#lib/galopinRunMode.ts";
	import { error as errorToast } from "#lib/stores/errors.ts";
	import type { DeviceRequest } from "./DeviceDialogs.svelte";

	interface Props {
		device: CodeDeviceView;
		/** A computer used only for connectors: it can only be removed from here. */
		connectorsOnly?: boolean;
		onrequest: (request: DeviceRequest) => void;
		oncloudpanel?: (panel: { id: string; kind: "rename" | "delete" }) => void;
	}
	let { device, connectorsOnly = false, onrequest, oncloudpanel }: Props = $props();

	const cloudEnv = $derived(cloudFor(device.cloudEnvironmentId));
	const busy = $derived(cloudEnv ? cloud.busy[cloudEnv.id] : undefined);
	const online = $derived(device.online !== false);

	/** Only where the computer would still be good for something: its connectors. */
	const canStopAgents = $derived(
		page.data.localConnectorsEnabled === true && !page.data.localConnectorsDenied
	);

	async function toggleNeverReview(value: boolean) {
		try {
			await setNeverReview(device.id, value);
			await refreshCodeDevices();
		} catch (err) {
			errorToast.set(err instanceof Error ? err.message : m["code.auto.device.failed"]());
		}
	}
</script>

{#if connectorsOnly}
	<DropdownMenu.Item
		class={MENU_ITEM_DANGER}
		onSelect={() => onrequest({ kind: "remove", device, connectorsOnly: true })}
	>
		<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
		{m["code.nav.remove_machine_button"]()}
	</DropdownMenu.Item>
{:else if device.reenroll === "revoked"}
	<!-- A tombstone (never reconnects under this machineId): removal from the list is its only
	     action. -->
	<DropdownMenu.Item
		class={MENU_ITEM_DANGER}
		onSelect={() => onrequest({ kind: "remove", device })}
	>
		<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
		{m["code.nav.remove"]()}
	</DropdownMenu.Item>
{:else}
	<DropdownMenu.Item
		class={MENU_ITEM}
		disabled={!online}
		onSelect={() => onrequest({ kind: "workspace", device })}
	>
		<LucidePlus class="size-4 opacity-90 dark:opacity-80" />
		{m["code.nav.add_workspace"]()}
	</DropdownMenu.Item>
	<!-- An online computer that lists its agents has its profiles on the Computers page. -->
	{#if !(device.online !== false && device.machine?.capabilities?.agents && device.machine.capabilities.delegateProfiles)}
		<DropdownMenu.Item class={MENU_ITEM} onSelect={() => onrequest({ kind: "profiles", device })}>
			<LucideUsers class="size-4 opacity-90 dark:opacity-80" />
			{m["code.nav.profiles"]()}
		</DropdownMenu.Item>
	{/if}
	{#if !cloudEnv && displayRunMode(device)}
		<DropdownMenu.Item
			class={MENU_ITEM}
			data-testid="run-mode-details"
			onSelect={() => onrequest({ kind: "run-mode", device })}
		>
			<LucideInfo class="size-4 opacity-90 dark:opacity-80" />
			{m["code.nav.run_mode_details"]()}
		</DropdownMenu.Item>
	{/if}
	<!-- ADR 0107: this machine's asks never go to the decision-model reviewer. -->
	<DropdownMenu.CheckboxItem
		class={MENU_ITEM}
		checked={device.neverReview === true}
		title={m["code.auto.device.never_review_detail"]()}
		data-testid="never-review"
		onCheckedChange={(value) => void toggleNeverReview(value)}
	>
		<LucideShield class="size-4 opacity-90 dark:opacity-80" />
		<span class="min-w-0 flex-1">{m["code.auto.device.never_review"]()}</span>
		{#if device.neverReview}<LucideCheck class="size-4" />{/if}
	</DropdownMenu.CheckboxItem>
	<DropdownMenu.Separator class="my-1 h-px bg-sunken" />
	{#if cloudEnv}
		<!-- A cloud environment: its own lifecycle. Delete replaces Remove (it removes the machine
		     and the environment together). -->
		{#if cloudEnv.state === "stopped"}
			<DropdownMenu.Item
				class={MENU_ITEM}
				disabled={!!busy || cloudEnv.note !== null}
				data-testid="cloud-menu-start"
				onSelect={() => void startCloud(cloudEnv.id)}
			>
				<LucidePlay class="size-4 fill-current opacity-90 dark:opacity-80" />
				{m["code.cloud.start"]()}
			</DropdownMenu.Item>
		{:else}
			<DropdownMenu.Item
				class={MENU_ITEM}
				disabled={!!busy || cloudEnv.creating}
				title={cloudEnv.creating ? m["code.cloud.busy_reason"]() : undefined}
				data-testid="cloud-menu-stop"
				onSelect={() => void stopCloud(cloudEnv.id)}
			>
				<LucideSquare class="size-4 fill-current opacity-90 dark:opacity-80" />
				{m["code.cloud.stop"]()}
			</DropdownMenu.Item>
		{/if}
		<DropdownMenu.Item
			class={MENU_ITEM}
			data-testid="cloud-menu-rename"
			onSelect={() => oncloudpanel?.({ id: cloudEnv.id, kind: "rename" })}
		>
			<LucidePencil class="size-4 opacity-90 dark:opacity-80" />
			{m["code.cloud.rename"]()}
		</DropdownMenu.Item>
		<DropdownMenu.Item
			class={MENU_ITEM_DANGER}
			disabled={!!busy || cloudEnv.creating}
			title={cloudEnv.creating ? m["code.cloud.busy_reason"]() : undefined}
			data-testid="cloud-menu-delete"
			onSelect={() => oncloudpanel?.({ id: cloudEnv.id, kind: "delete" })}
		>
			<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
			{m["code.cloud.delete"]()}
		</DropdownMenu.Item>
	{:else}
		{#if canStopAgents && !device.cloudEnvironmentId}
			<DropdownMenu.Item
				class={MENU_ITEM}
				data-testid="stop-agents"
				onSelect={() => onrequest({ kind: "agents-off", device })}
			>
				<LucideUnplug class="size-4 opacity-90 dark:opacity-80" />
				{m["code.nav.stop_agents"]()}
			</DropdownMenu.Item>
		{/if}
		<DropdownMenu.Item
			class={MENU_ITEM_DANGER}
			onSelect={() => onrequest({ kind: "remove", device })}
		>
			<LucideTrash2 class="size-4 opacity-90 dark:opacity-80" />
			{m["code.nav.remove_machine_button"]()}
		</DropdownMenu.Item>
	{/if}
{/if}
