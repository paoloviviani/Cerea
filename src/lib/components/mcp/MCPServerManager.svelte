<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { usePublicConfig } from "$lib/utils/PublicConfig.svelte";
	import ConnectorsSection from "./ConnectorsSection.svelte";
	import { allMcpServers, refreshMcpServers, healthCheckServer } from "$lib/stores/mcpServers";
	import { connectors, enabledConnectorsCount } from "$lib/stores/mcpConnectors";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import IconMCP from "$lib/components/icons/IconMCP.svelte";
	import * as s from "$lib/components/overlay/styles";

	const publicConfig = usePublicConfig();

	let isRefreshing = $state(false);

	// What is on for this person: their switches, the administrator's locked ones included.
	const enabledCount = $derived($enabledConnectorsCount);
	const onMachines = $derived($connectors.filter((c) => c.local));
	const onMachinesReady = $derived(onMachines.filter((c) => c.local?.state === "ready").length);
	// Everything listed below: the built-in servers, the connectors in Resources and the ones on machines.
	const serverCount = $derived($allMcpServers.length + $connectors.length);

	async function handleRefresh() {
		if (isRefreshing) return;
		isRefreshing = true;
		try {
			await refreshMcpServers();
			// After refreshing the list, re-run health checks for all known servers
			const servers = $allMcpServers;
			await Promise.allSettled(servers.map((s) => healthCheckServer(s)));
		} finally {
			isRefreshing = false;
		}
	}
</script>

<!-- The workspace tab's card, where the overlay shell used to be. -->
<div class={s.EMBEDDED}>
	<div class={s.PANEL}>
		<!-- Header -->
		<div class="mb-6">
			<h2 class={s.TITLE}>
				{m["mcp.manager.title"]()}
			</h2>
			<p class="text-sm text-ink-muted">
				{m["mcp.manager.intro"]({ name: publicConfig.PUBLIC_APP_NAME })}
			</p>
		</div>

		<!-- Content -->
		<div
			class="mb-6 flex justify-between rounded-lg p-4 max-sm:flex-col max-sm:gap-4 sm:items-center {!enabledCount
				? 'bg-sunken'
				: 'bg-sunken'}"
		>
			<div class="flex items-center gap-3">
				<div
					class="flex size-10 items-center justify-center rounded-md border border-line bg-surface"
					class:grayscale={!enabledCount}
				>
					<IconMCP classNames="size-8 text-accent" />
				</div>
				<div>
					<p class="text-sm font-semibold text-ink">
						{m["mcp.manager.set_up"]({ count: serverCount })}
					</p>
					<p class="text-xs text-ink-muted">
						{onMachines.length
							? m["mcp.manager.enabled_machines"]({
									count: enabledCount,
									ready: onMachinesReady,
									total: onMachines.length,
								})
							: m["mcp.manager.enabled"]({ count: enabledCount })}
					</p>
				</div>
			</div>

			<div class="flex gap-2">
				<button
					onclick={handleRefresh}
					disabled={isRefreshing}
					class="btn min-h-9 gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink-muted hover:bg-hover disabled:opacity-50 max-sm:min-h-11"
				>
					<LucideRefreshCw class="size-4 {isRefreshing ? 'animate-spin' : ''}" />
					{isRefreshing ? m["mcp.manager.refreshing"]() : m["mcp.manager.refresh"]()}
				</button>
			</div>
		</div>
		<div class="space-y-5">
			<!-- Connectors: remote servers with OAuth or a server-side token
			     (ADR 0064). The way a person brings their own server — the
			     user-added custom-server form this dialog used to carry is gone,
			     because a second credential path beside connectors was the
			     redundancy. The deployment's own servers (the `.env` base list and
			     the administrator's connectors) sit in one group inside it. -->
			<ConnectorsSection />

			<!-- Help Text -->
			<div class="rounded-lg bg-sunken p-4">
				<h4 class="mb-2 text-sm font-medium text-ink">
					{m["mcp.manager.tips_heading"]()}
				</h4>
				<ul class="space-y-1 text-xs text-ink-muted">
					<li>{m["mcp.manager.tip_trust"]()}</li>
					<li>{m["mcp.manager.tip_enable"]()}</li>
					<li>{m["mcp.manager.tip_on_demand"]()}</li>
					<li>{m["mcp.manager.tip_check"]()}</li>
				</ul>
			</div>
		</div>
	</div>
</div>
