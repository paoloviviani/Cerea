<!--
	What a session's menu (`SessionMenuItems`) opens: Permissions, Rename, and the two removals
	with their confirmations and after-effects. A list mounts ONE of these, outside its rows, so a
	dialog stays when its row moves or goes. The request holds the device and session the menu was
	used on.

	The removals confirm first, then ask the daemon and redraw the device's subtree from its
	answer. When the session that went is the one open in the address, the user is navigated away.
-->
<script module lang="ts">
	import type { CodeDeviceView } from "#lib/codeApi.ts";
	import type { CodeAgentSession } from "#lib/types/CodeAgent.ts";

	export interface SessionRequest {
		kind: "permissions" | "rename" | "archive" | "delete";
		device: CodeDeviceView;
		agent: CodeAgentSession;
	}
</script>

<script lang="ts">
	import { page } from "$app/state";
	import { goto } from "$app/navigation";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { archiveAgent, deleteAgent } from "#lib/codeApi.ts";
	import { dropCachedAgent, loadDeviceTree } from "#lib/stores/codeTreeCache.svelte.ts";
	import { forgetTranscript, transcriptKey } from "#lib/stores/agentTranscriptCache.ts";
	import { stepOf } from "#lib/types/machineProtocolConstants.ts";
	import PermissionsDialog from "./PermissionsDialog.svelte";
	import AgentRenameDialog from "./AgentRenameDialog.svelte";
	import CodeConfirmDialog from "./CodeConfirmDialog.svelte";

	interface Props {
		request: SessionRequest | null;
		onclose: () => void;
	}
	let { request, onclose }: Props = $props();

	// Only on /code does the address name an open session.
	const onCodePage = $derived(page.route.id === "/code");
	const selectedDeviceId = $derived(onCodePage ? page.url.searchParams.get("device") : null);
	const selectedAgentId = $derived(onCodePage ? page.url.searchParams.get("agent") : null);

	function reloadDevice(deviceId: string) {
		// After a mutation: never folded into a read that began before it.
		return loadDeviceTree(deviceId, { force: true });
	}

	/** The daemon said the session is gone: forget it, leave its address if it is the open one,
	 * and let the daemon's listings decide what the lists show. */
	async function afterRemoval(device: CodeDeviceView, agent: CodeAgentSession) {
		forgetTranscript(transcriptKey(device.id, agent.id));
		dropCachedAgent(device.id, agent.id);
		if (selectedDeviceId === device.id && selectedAgentId === agent.id) {
			void goto(`${base}/code?device=${device.id}&ws=${agent.workspaceId}`, { reset: false });
		}
		await reloadDevice(device.id);
	}

	/** Throws on failure: the confirm dialog holds the question open with the daemon's own words. */
	async function handleArchiveAgent(device: CodeDeviceView, agent: CodeAgentSession) {
		await archiveAgent(device.id, agent.id);
		await afterRemoval(device, agent);
	}

	/** Delete one session for good: unlike archive, its attachments go with it. */
	async function handleDeleteAgent(device: CodeDeviceView, agent: CodeAgentSession) {
		await deleteAgent(device.id, agent.id);
		await afterRemoval(device, agent);
	}
</script>

{#if request?.kind === "permissions"}
	<!-- The Permissions detail renders as a dialog over the panel: the user usually opens it
	     mid-turn and keeps the transcript and its approval cards in view. It reads its session's
	     rules itself, so it can be opened for any row's menu, selected or not. -->
	<PermissionsDialog
		deviceId={request.device.id}
		agentId={request.agent.id}
		mode={stepOf(request.agent.permissionMode, request.agent.autoClasses)}
		device={request.device}
		subagent={Boolean(request.agent.parentId)}
		{onclose}
	/>
{:else if request?.kind === "rename"}
	<AgentRenameDialog
		deviceId={request.device.id}
		agent={request.agent}
		{onclose}
		onrenamed={() => {
			if (request) void reloadDevice(request.device.id);
		}}
	/>
{:else if request?.kind === "archive"}
	<CodeConfirmDialog
		title={m["code.nav.archive_session"]()}
		target={request.agent.title}
		message={m["code.nav.archive_session_message"]()}
		confirmLabel={m["code.nav.archive_session"]()}
		busyLabel={m["code.nav.archiving"]()}
		onconfirm={async () => {
			if (request) await handleArchiveAgent(request.device, request.agent);
		}}
		{onclose}
	/>
{:else if request?.kind === "delete"}
	<CodeConfirmDialog
		title={m["code.nav.delete_session"]()}
		target={request.agent.title}
		message={m["code.nav.delete_session_message"]()}
		confirmLabel={m["code.nav.delete_session"]()}
		busyLabel={m["code.nav.deleting"]()}
		onconfirm={async () => {
			if (request) await handleDeleteAgent(request.device, request.agent);
		}}
		{onclose}
	/>
{/if}
