<!--
	What a computer's menu (`DeviceMenuItems`) and its "add workspace" and Reject buttons open: the
	workspace, subagent-profile and "How it runs" dialogs, and the two confirmations with their
	after-effects. A screen mounts ONE of these, outside its rows, so a dialog stays when its row
	moves or goes.
-->
<script module lang="ts">
	import type { CodeDeviceView } from "#lib/codeApi.ts";

	export interface DeviceRequest {
		kind: "workspace" | "profiles" | "run-mode" | "remove" | "agents-off";
		device: CodeDeviceView;
		/** The computer is used only for connectors (the words of its removal differ). */
		connectorsOnly?: boolean;
		/** With "profiles": the profile to open on; no name is a new one. */
		edit?: { name?: string };
	}
</script>

<script lang="ts">
	import { page } from "$app/state";
	import { goto } from "$app/navigation";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import LucideUnplug from "~icons/lucide/unplug";
	import { removeComputerText } from "#lib/code/removeComputerText.ts";
	import { revokeDevice, setAgentUse } from "#lib/codeApi.ts";
	import { dropCodeDevice, refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
	import { dropCachedTree, loadDeviceTree } from "#lib/stores/codeTreeCache.svelte.ts";
	import WorkspaceDialog from "./WorkspaceDialog.svelte";
	import MachineProfilesDialog from "./MachineProfilesDialog.svelte";
	import DeviceRunModeDialog from "./DeviceRunModeDialog.svelte";
	import CodeConfirmDialog from "./CodeConfirmDialog.svelte";

	interface Props {
		request: DeviceRequest | null;
		onclose: () => void;
	}
	let { request, onclose }: Props = $props();

	// Only on /code does the address name a computer.
	const selectedDeviceId = $derived(
		page.route.id === "/code" ? page.url.searchParams.get("device") : null
	);

	const mayUseConnectors = $derived(
		page.data.localConnectorsEnabled === true && !page.data.localConnectorsDenied
	);

	async function handleRevoke({ id, cloudEnvironmentId }: CodeDeviceView) {
		// A failure propagates to the confirm dialog, which stays open with the
		// reason under it (and a retry) rather than closing on a silent banner.
		await revokeDevice(id, cloudEnvironmentId);
		leaveDevice(id);
	}

	async function handleStopAgents(id: string) {
		await setAgentUse(id, false);
		leaveDevice(id);
	}

	/** A computer that is no longer in the Agents panel. */
	function leaveDevice(id: string) {
		// The server said yes: the card goes now. The list is re-read in the
		// background, never awaited: a slow or failing re-read must not hold
		// the dialog busy (or report a revoke that happened as a failure).
		dropCodeDevice(id);
		void refreshCodeDevices();
		dropCachedTree(id);
		if (selectedDeviceId === id) {
			void goto(`${base}/code`, { reset: false });
		}
	}
</script>

{#if request?.kind === "workspace"}
	{@const id = request.device.id}
	<WorkspaceDialog
		deviceId={id}
		{onclose}
		oncreated={(workspace) => {
			// The daemon owns the truth; reload the tree and drop the person
			// on the workspace they just made — staying wherever they were
			// would leave the fresh row unselected and the panel pointing at
			// something they have already moved past. Navigation also closes
			// the drawer. Read `id` before closing: it is derived from the request.
			const deviceId = id;
			onclose();
			void loadDeviceTree(deviceId, { force: true });
			void goto(`${base}/code?device=${deviceId}&ws=${workspace.id}`, { reset: false });
		}}
	/>
{:else if request?.kind === "profiles"}
	<MachineProfilesDialog device={request.device} edit={request.edit} {onclose} />
{:else if request?.kind === "run-mode"}
	<DeviceRunModeDialog device={request.device} {onclose} />
{:else if request?.kind === "remove"}
	{@const device = request.device}
	<CodeConfirmDialog
		title={device.status === "pending"
			? m["code.nav.reject_title"]()
			: m["code.nav.remove_machine"]()}
		target={device.name}
		message={device.status === "pending"
			? m["code.nav.reject_message"]()
			: device.reenroll === "revoked"
				? m["code.nav.remove_message"]()
				: removeComputerText({
						agents: !request.connectorsOnly ? "on" : device.agentsOff ? "off" : "never",
						connectors: request.connectorsOnly === true || mayUseConnectors,
						desktopApp: device.desktopApp === true,
					})}
		confirmLabel={device.status === "pending"
			? m["code.nav.reject_machine"]()
			: m["code.nav.remove_machine_button"]()}
		busyLabel={device.status === "pending" ? m["code.nav.revoking"]() : m["code.nav.removing"]()}
		onconfirm={() => handleRevoke(device)}
		{onclose}
	/>
{:else if request?.kind === "agents-off"}
	{@const device = request.device}
	<CodeConfirmDialog
		title={m["code.nav.stop_agents_title"]()}
		target={device.name}
		message={m["code.nav.stop_agents_message"]()}
		confirmLabel={m["code.nav.stop_agents"]()}
		busyLabel={m["code.nav.stopping"]()}
		icon={LucideUnplug}
		onconfirm={() => handleStopAgents(device.id)}
		{onclose}
	/>
{/if}
