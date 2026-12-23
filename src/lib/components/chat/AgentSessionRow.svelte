<!--
	One coding-agent session in the side pane's "Agent sessions" section: what
	this chat started or prompted. It reads its live state the way the chat card
	does (the shared machine poll and the machine's session tree, through
	`agentSessionState`), so a list of rows on one computer costs one read.

	- Without /code for this user (`codeAgentsEnabled`) the row is the record only: no
	  state, no link to a page that would 404.
	- A computer that is no longer in the user's list (removed or revoked) shows
	  "Computer removed" and no link.
-->
<script lang="ts">
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDateTime } from "#lib/i18n/format.ts";
	import { archiveAgent, deleteAgent, loadCodeStatus } from "#lib/codeApi.ts";
	import { forgetTranscript, transcriptKey } from "#lib/stores/agentTranscriptCache.ts";
	import { markAgentSessionRemoved } from "#lib/stores/agentSessionRemovals.svelte.ts";
	import RowMenu from "#lib/components/nav/RowMenu.svelte";
	import CodeConfirmDialog from "#lib/components/code/CodeConfirmDialog.svelte";
	import LucideArchive from "~icons/lucide/archive";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import { codeDeviceList, useCodeDevicePoll } from "#lib/stores/codeDeviceList.svelte.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import {
		codeTreeCache,
		dropCachedAgent,
		loadDeviceTree,
		useCodeTreePoll,
	} from "#lib/stores/codeTreeCache.svelte.ts";
	import {
		agentSessionGone,
		agentSessionState,
		type AgentSessionState,
	} from "#lib/utils/agentSessionState.ts";
	import type { ChatAgentSession } from "#lib/utils/agentSessions.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import TypeTile from "#lib/components/artifacts/TypeTile.svelte";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideExternalLink from "~icons/lucide/external-link";
	import LucidePanelRight from "~icons/lucide/panel-right";
	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { getAgentSessionChat } from "#lib/utils/agentSessionChat.ts";

	let { session }: { session: ChatAgentSession } = $props();

	let live = $derived(page.data.codeAgentsEnabled === true && !codeReauth.required);
	/** Set in the chat that holds the sessions: only there can one be followed beside it. */
	const chat = getAgentSessionChat();
	let device = $derived(codeDeviceList.devices.find((d) => d.id === session.deviceId));
	let tree = $derived(codeTreeCache.trees[session.deviceId]);
	/** The list has been read and this computer is not in it: removed or revoked. */
	let removed = $derived(!device && !codeDeviceList.loading && codeDeviceList.fetchedAt > 0);
	/** Only a list read after this row appeared can say the session is gone. */
	const shownAt = Date.now();
	let gone = $derived(
		agentSessionGone(
			device,
			tree,
			codeTreeCache.fetchedAt[session.deviceId],
			session.sessionId,
			shownAt
		)
	);
	let liveState = $derived<AgentSessionState>(
		(() => {
			const state = agentSessionState(device, tree, session.sessionId, codeDeviceList.loading);
			// Absent from a list that may predate the row: not yet known to be gone.
			return state === "missing" && !gone ? "checking" : state;
		})()
	);

	const TONES: Record<AgentSessionState, keyof typeof s.PILL_TONES> = {
		checking: "neutral",
		offline: "neutral",
		missing: "neutral",
		"needs-you": "warn",
		working: "busy",
		error: "bad",
		idle: "neutral",
	};
	const LABELS: Record<AgentSessionState, () => string> = {
		checking: m["chat.agent_session.state_checking"],
		offline: m["chat.agent_session.state_offline"],
		missing: m["chat.deliverables.agent_ended"],
		"needs-you": m["chat.agent_session.state_needs_you"],
		working: m["chat.agent_session.state_working"],
		error: m["chat.agent_session.state_error"],
		idle: m["chat.agent_session.state_idle"],
	};

	let href = $derived(
		`${base}/code?device=${encodeURIComponent(session.deviceId)}&ws=${encodeURIComponent(session.workspaceId)}&agent=${encodeURIComponent(session.sessionId)}`
	);
	let when = $derived.by(() => {
		const date = new Date(session.at);
		if (!session.at || Number.isNaN(date.getTime())) return null;
		return formatDateTime(date, {
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
		});
	});

	/** The same two removals as the /code session menu, confirmed the same way; a refusal (an
	 * offline computer, say) stays in the dialog in the computer's own words. */
	let confirming = $state<"archive" | "delete" | null>(null);
	async function remove(kind: "archive" | "delete") {
		if (kind === "archive") await archiveAgent(session.deviceId, session.sessionId);
		else await deleteAgent(session.deviceId, session.sessionId);
		forgetTranscript(transcriptKey(session.deviceId, session.sessionId));
		dropCachedAgent(session.deviceId, session.sessionId);
		markAgentSessionRemoved(
			session.deviceId,
			session.sessionId,
			kind === "archive" ? "archived" : "deleted"
		);
		await loadDeviceTree(session.deviceId);
	}

	onMount(() => {
		if (page.data.codeAgentsEnabled !== true) return;
		void loadCodeStatus();
		const stopPoll = useCodeDevicePoll();
		// The shared tree poll (one request per computer for every card and row): a row asks only
		// while its session is moving.
		const stopRead = useCodeTreePoll(() =>
			live && device?.online && (liveState === "working" || liveState === "needs-you")
				? [session.deviceId]
				: []
		);
		return () => {
			stopPoll();
			stopRead();
		};
	});
	// Ask the computer once it is known to be online, so the list can confirm the session.
	let asked = false;
	$effect(() => {
		if (!live || !device?.online || asked) return;
		asked = true;
		void loadDeviceTree(session.deviceId);
	});
	// The computer says it is gone (removed from /code or elsewhere): the panel drops the row.
	$effect(() => {
		if (gone) markAgentSessionRemoved(session.deviceId, session.sessionId, "gone");
	});
</script>

<li
	class="flex items-center gap-2.5 rounded-lg border border-line bg-surface px-2 py-1.5 text-xs"
	data-testid="agent-session-row"
	data-state={live && !removed ? liveState : undefined}
>
	<TypeTile icon={LucideCodeXml} tag={m["chat.deliverables.agent_tag"]()} />
	<span class="min-w-0 flex-1">
		<span class="block truncate font-medium text-ink" title={session.title}>{session.title}</span>
		<span class="block truncate text-ink-muted" data-testid="agent-session-row-route">
			{session.device} › {session.workspace}
		</span>
		<span class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-ink-muted">
			{#if removed}
				<span class="{s.PILL} {s.PILL_TONES.neutral}" data-testid="agent-session-row-removed">
					{m["chat.deliverables.agent_removed"]()}
				</span>
			{:else if live}
				<span
					class="{s.PILL} {s.PILL_TONES[TONES[liveState]]}"
					role="status"
					data-testid="agent-session-row-state"
				>
					{LABELS[liveState]()}
				</span>
			{/if}
			{#if when}
				<time datetime={session.at} title={session.at}>{when}</time>
			{/if}
		</span>
	</span>
	{#if live && !removed}
		{#if chat && device}
			<button
				type="button"
				class="flex min-h-8 shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
				aria-label={m["chat.agent_session.follow_label"]({ title: session.title })}
				data-testid="agent-session-row-follow"
				onclick={() =>
					sidePane.openAgentSession({
						deviceId: session.deviceId,
						workspaceId: session.workspaceId,
						sessionId: session.sessionId,
						title: session.title,
					})}
			>
				<LucidePanelRight class="size-3.5" />
				{m["chat.agent_session.follow"]()}
			</button>
		{/if}
		<a
			{href}
			class="flex size-8 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
			aria-label={m["chat.agent_session.open_label"]({ title: session.title })}
			title={m["chat.agent_session.open_label"]({ title: session.title })}
		>
			<LucideExternalLink class="size-3.5" />
		</a>
	{/if}
	{#if live && !removed}
		<RowMenu label={session.title}>
			{#snippet children(close)}
				<button
					type="button"
					role="menuitem"
					data-testid="agent-session-row-archive"
					onclick={() => {
						close();
						confirming = "archive";
					}}
					class="flex h-8 w-full items-center gap-2 px-3 text-left text-sm whitespace-nowrap text-ink-muted hover:bg-hover"
				>
					<LucideArchive class="size-3.5" />
					{m["code.nav.archive"]()}
				</button>
				<button
					type="button"
					role="menuitem"
					data-testid="agent-session-row-delete"
					onclick={() => {
						close();
						confirming = "delete";
					}}
					class="flex h-8 w-full items-center gap-2 px-3 text-left text-sm whitespace-nowrap text-danger hover:bg-hover"
				>
					<LucideTrash2 class="size-3.5" />
					{m["code.nav.delete"]()}
				</button>
			{/snippet}
		</RowMenu>
	{/if}
</li>

{#if confirming}
	{@const kind = confirming}
	<CodeConfirmDialog
		title={kind === "archive" ? m["code.nav.archive_session"]() : m["code.nav.delete_session"]()}
		target={session.title}
		message={kind === "archive"
			? m["code.nav.archive_session_message"]()
			: m["code.nav.delete_session_message"]()}
		confirmLabel={kind === "archive"
			? m["code.nav.archive_session"]()
			: m["code.nav.delete_session"]()}
		busyLabel={kind === "archive" ? m["code.nav.archiving"]() : m["code.nav.deleting"]()}
		onconfirm={() => remove(kind)}
		onclose={() => (confirming = null)}
	/>
{/if}
