<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import type { MCPServer } from "$lib/types/Tool";
	import { healthCheckServer } from "$lib/stores/mcpServers";
	import { setConnectorEnabled } from "$lib/stores/mcpConnectors";
	import LucideCircleCheck from "~icons/lucide/circle-check";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideClock from "~icons/lucide/clock";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import LucideHammer from "~icons/lucide/hammer";
	import LucideSettings from "~icons/lucide/settings";
	import Switch from "$lib/components/Switch.svelte";
	import * as s from "$lib/components/overlay/styles";
	import type { PillTone } from "$lib/components/overlay/styles";
	import ServerCardFrame from "./ServerCardFrame.svelte";
	import { getMcpServerFaviconUrl } from "$lib/utils/favicon";

	interface Props {
		server: MCPServer;
		/** Marks a server the deployment's `.env` defines (shown to administrators). */
		fromEnv?: boolean;
	}

	let { server, fromEnv = false }: Props = $props();

	const locked = $derived(server.mode === "locked");
	const isOn = $derived(server.enabled !== false);
	let switchError = $state<string | null>(null);

	let isLoadingHealth = $state(false);

	// Show a quick-access link ONLY for the exact HF MCP login endpoint
	import { isStrictHfMcpLogin as isStrictHfMcpLoginUrl } from "$lib/utils/hf";
	const isHfMcp = $derived.by(() => isStrictHfMcpLoginUrl(server.url));

	const statusInfo = $derived.by(() => {
		switch (server.status) {
			case "connected":
				return {
					label: m["mcp.card.status.connected"](),
					tone: "good" as PillTone,
					icon: LucideCircleCheck,
				};
			case "connecting":
				return {
					label: m["mcp.card.status.connecting"](),
					tone: "busy" as PillTone,
					icon: LucideClock,
				};
			case "error":
				return {
					label: m["mcp.card.status.problem"](),
					tone: "bad" as PillTone,
					icon: LucideTriangleAlert,
				};
			case "disconnected":
			default:
				return {
					label: m["mcp.card.status.not_checked"](),
					tone: "neutral" as PillTone,
					icon: LucideClock,
				};
		}
	});

	// Switch setter: the server keeps the choice (ADR 0104); shown at once, put back if refused.
	function setEnabled(v: boolean) {
		if (v === isOn || !server.key) return;
		switchError = null;
		setConnectorEnabled(server.key, v).catch((err: unknown) => {
			switchError = err instanceof Error ? err.message : m["mcp.connectors.switch_failed"]();
		});
	}

	async function handleHealthCheck() {
		isLoadingHealth = true;
		try {
			await healthCheckServer(server);
		} finally {
			isLoadingHealth = false;
		}
	}
</script>

{#snippet statusPills()}
	{#if fromEnv}
		<span
			data-testid="from-env"
			title={m["mcp.card.from_env_title"]()}
			class="{s.PILL} {s.PILL_TONES.neutral}"
		>
			{m["mcp.card.from_env"]()}
		</span>
	{/if}
	{#if server.status}
		<span class="{s.PILL} {s.PILL_TONES[statusInfo.tone]}">
			{#if server.status === "connected"}
				<LucideCircleCheck class="size-3" />
			{:else if server.status === "connecting"}
				<LucideClock class="size-3" />
			{:else if server.status === "error"}
				<LucideTriangleAlert class="size-3" />
			{:else}
				<LucideClock class="size-3" />
			{/if}
			{statusInfo.label}
		</span>
	{/if}

	{#if server.tools && server.tools.length > 0}
		<span class="inline-flex items-center gap-1 text-xs text-ink-muted">
			<LucideHammer class="size-3" />
			{m["mcp.card.tools_count"]({ count: server.tools.length })}
		</span>
	{/if}
{/snippet}

{#snippet enableSwitch()}
	<!-- Enable Switch (function binding per Svelte 5 docs) -->
	<Switch name={`enable-${server.id}`} bind:checked={() => isOn, setEnabled} />
{/snippet}

<ServerCardFrame
	pills={server.status || fromEnv ? statusPills : undefined}
	name={server.name}
	iconSrc={getMcpServerFaviconUrl(server.url)}
	description={server.url}
	toggleLabel={m["mcp.card.toggle_label"]()}
	toggleLabelShort={m["mcp.card.toggle_label_short"]()}
	toggle={locked ? undefined : enableSwitch}
	fixedLabel={locked ? m["mcp.card.locked"]() : undefined}
	toggleTitle={locked ? m["mcp.card.locked_title"]() : undefined}
>
	{#if switchError}
		<p class="mb-2 text-xs text-danger">{switchError}</p>
	{/if}

	<!-- Error Message -->
	{#if server.errorMessage}
		<div class="mb-2 flex items-center gap-2">
			<div
				class="line-clamp-6 rounded-sm bg-danger-subtle px-2 py-1 text-xs wrap-break-word text-danger"
			>
				{server.errorMessage}
			</div>
		</div>
	{/if}

	<!-- Actions -->
	<div class="flex flex-wrap gap-1">
		<button
			onclick={handleHealthCheck}
			disabled={isLoadingHealth}
			class="flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-hover disabled:opacity-50 max-sm:min-h-11"
		>
			<LucideRefreshCw class="size-3 {isLoadingHealth ? 'animate-spin' : ''}" />
			{m["mcp.card.check"]()}
		</button>

		{#if isHfMcp}
			<a
				href="https://huggingface.co/settings/mcp"
				target="_blank"
				rel="noopener noreferrer"
				class="flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink-muted hover:bg-hover max-sm:min-h-11"
				aria-label={m["mcp.card.hf_settings_label"]()}
			>
				<LucideSettings class="size-3" />
				{m["mcp.card.settings"]()}
			</a>
		{/if}
	</div>

	<!-- Tools List (Expandable) -->
	{#if server.tools && server.tools.length > 0}
		<details class="mt-3">
			<summary class="cursor-pointer text-xs font-medium text-ink-muted">
				{m["mcp.card.available_tools"]({ count: server.tools.length })}
			</summary>
			<ul class="mt-2 space-y-1 text-xs wrap-break-word">
				{#each server.tools as tool}
					<li class="text-ink-muted">
						<span class="font-medium text-ink">{tool.name}</span>
						{#if tool.description}
							<span class="text-ink-faint">- {tool.description}</span>
						{/if}
					</li>
				{/each}
			</ul>
		</details>
	{/if}
</ServerCardFrame>
