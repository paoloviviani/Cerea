<!--
	The "On your machines" section of the workspace's Connectors tab (ADR 0102): MCP servers that run on the
	person's own machines, offered to their chat over the machine link.

	Three jobs, in the order a user meets them. **Connect a machine**: the complete how-to
	(install galopin from this deployment, enroll it as a connectors machine, run it, write
	`mcp.json`), shown in full while there is no paired machine and folded behind "Add a machine"
	once there is one. **Approve it** (only a machine that was already waiting from before
	connectors machines paired themselves): a connectors machine arrives `paired` at its first
	check-in with no Confirm, so a `pending` row here is a legacy one, and the Approve control stays
	for it. **See what it offers**: each paired machine with its
	servers and their states, and a revoke (also for a computer that runs coding agents; not for a
	cloud environment, which is deleted in the Agents panel).

	The servers themselves are used from the MCP panel and the composer; a connectors machine never
	appears in the Agents panel.
-->
<script lang="ts">
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { formatDate } from "#lib/i18n/format.ts";
	import { dropCodeDevice, refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
	import { CodeApiError, setAgentUse } from "#lib/codeApi.ts";
	import { dropCachedTree } from "#lib/stores/codeTreeCache.svelte.ts";
	import { useNotificationsStore } from "#lib/stores/notifications.svelte.ts";
	import { openBrowser, setBrowserDefault } from "#lib/browserApi.ts";
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import Rich from "#lib/i18n/Rich.svelte";
	import * as s from "#lib/components/overlay/styles.ts";
	import LocalConnectorCard from "#lib/components/mcp/LocalConnectorCard.svelte";
	import { connectors, refreshConnectors } from "#lib/stores/mcpConnectors.ts";
	import CopyToClipBoardBtn from "#lib/components/CopyToClipBoardBtn.svelte";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";
	import { onAppResume } from "#lib/utils/appResume.ts";
	import { buildConnectorsCommands, GALOPIN_BIN } from "#lib/codeEnrollCommand.ts";
	import {
		LocalConnectorsApiError,
		confirmLocalMachine,
		listLocalMachines,
		revokeLocalMachine,
	} from "#lib/localConnectorsApi.ts";
	import type { LocalMachineView } from "#lib/types/LocalConnectors.ts";
	import LucideGlobe from "~icons/lucide/globe";
	import LucideLaptop from "~icons/lucide/laptop";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideCheck from "~icons/lucide/check";
	import LucideX from "~icons/lucide/x";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import LucidePlug from "~icons/lucide/plug";

	/** The page that explains all of this, for the "more" link. */
	const DOCS_URL = "https://paoloviviani.github.io/Cerea/docs/local-connectors/";
	const POLL_MS = 8000;

	const publicConfig = usePublicConfig();
	const origin = $derived(publicConfig.origin);
	/** What the sentence calls this deployment: its name, else the host the machine dials. */
	const deploymentName = $derived.by(() => {
		if (publicConfig.PUBLIC_APP_NAME) return publicConfig.PUBLIC_APP_NAME;
		try {
			return new URL(origin || page.url.origin).host;
		} catch {
			return page.url.host;
		}
	});
	const commands = $derived(
		buildConnectorsCommands({
			origin,
			issuer: page.data.codeOidcIssuerUrl ?? "",
			clientId: page.data.codeOidcClientId,
			flow: page.data.codeMachineFlow,
		})
	);

	/** Pystino's `local_connectors` capability, per person (layout data): null when granted. */
	const denied = $derived<"not_granted" | "not_configured" | null>(
		page.data.localConnectorsDenied ?? null
	);

	/** Browser use (ADR 0116): the card that sets up a browser on a connectors computer. */
	const BROWSER_DOCS_URL = "https://paoloviviani.github.io/Cerea/docs/browser-use/";
	const showBrowserCard = $derived(Boolean(page.data.browserUseEnabled) && !denied);
	const EXTENSION_DOCS_URL = "https://paoloviviani.github.io/Cerea/docs/browser-extension/";
	const browserSetup = `${GALOPIN_BIN} browser setup`;
	const browserEnable = `${GALOPIN_BIN} browser enable`;

	let machines = $state<LocalMachineView[]>([]);
	let loading = $state(true);
	let failure = $state<string | null>(null);
	let busy = $state<string | null>(null);
	/** Which action asked for a fresh sign-in, for the card's words. */
	let needsFreshSignIn = $state<"approve" | "agents" | null>(null);

	const toasts = useNotificationsStore();
	let openingBrowser = $state<string | null>(null);

	/** "Open browser" on a computer's card: a page tied to no chat (a user tab for the agent). */
	async function openBrowserOn(machine: LocalMachineView) {
		openingBrowser = machine.id;
		failure = null;
		try {
			await openBrowser({ deviceId: machine.id });
			toasts?.pushMessage(m["workspace.local.browser.opened"]({ computer: machine.name }));
		} catch (err) {
			// i18n: server text (busy, offline)
			failure = err instanceof Error ? err.message : m["workspace.local.browser.open_failed"]();
		} finally {
			openingBrowser = null;
		}
	}

	/** One default per user: turning it on here turns it off on the others. */
	async function toggleBrowserDefault(machine: LocalMachineView, on: boolean) {
		failure = null;
		try {
			await setBrowserDefault(on ? machine.id : null);
			machines = machines.map((x) => ({
				...x,
				browserDefault: on && x.id === machine.id ? true : undefined,
			}));
		} catch (err) {
			failure = err instanceof Error ? err.message : m["workspace.local.browser.default_failed"]();
			void refresh();
		}
	}

	const pending = $derived(machines.filter((m) => m.status === "pending"));
	const paired = $derived(machines.filter((m) => m.status === "paired"));
	/** The how-to is the page until a connectors machine is paired. */
	const hasMachine = $derived(paired.some((m) => m.mode === "connectors" && !m.extension));
	let showAdd = $state(false);
	let showBrowserSetup = $state(false);
	let showHowto = $state(false);

	let epoch = 0;
	async function refresh() {
		const mine = ++epoch;
		try {
			const [list] = await Promise.all([listLocalMachines(), refreshConnectors()]);
			if (mine === epoch) {
				machines = list;
				failure = null;
			}
		} catch (err) {
			if (mine === epoch)
				failure = err instanceof Error ? err.message : m["workspace.local.could_not_load"]();
		} finally {
			loading = false;
		}
	}

	onMount(() => {
		void refresh();
		const stopPoll = visibleInterval(() => void refresh(), POLL_MS);
		const stopResume = onAppResume(() => void refresh());
		return () => {
			stopPoll();
			stopResume();
		};
	});

	async function approve(machine: LocalMachineView) {
		busy = machine.id;
		failure = null;
		needsFreshSignIn = null;
		try {
			await confirmLocalMachine(machine.id);
			await refresh();
		} catch (err) {
			if (err instanceof LocalConnectorsApiError && err.code === "reauth_required") {
				needsFreshSignIn = "approve";
			} else {
				failure = err instanceof Error ? err.message : m["workspace.local.could_not_approve"]();
			}
		} finally {
			busy = null;
		}
	}

	/** Coding agents back on for a computer they were switched off for. */
	async function useForAgents(machine: LocalMachineView) {
		busy = machine.id;
		failure = null;
		needsFreshSignIn = null;
		try {
			await setAgentUse(machine.id, true);
			void refreshCodeDevices();
			await refresh();
		} catch (err) {
			if (err instanceof CodeApiError && err.status === 401) {
				needsFreshSignIn = "agents";
			} else {
				failure =
					err instanceof Error ? err.message : m["workspace.local.could_not_use_for_agents"]();
			}
		} finally {
			busy = null;
		}
	}

	async function remove(machine: LocalMachineView, verb: "reject" | "revoke") {
		const question = machine.extension
			? m["workspace.local.extension.remove_confirm"]
			: machine.mode === "agent"
				? m["workspace.local.revoke_agent_confirm"]
				: m["workspace.local.revoke_confirm"];
		if (verb === "revoke" && !confirm(question({ name: machine.name }))) {
			return;
		}
		busy = machine.id;
		failure = null;
		try {
			await revokeLocalMachine(machine.id);
			if (machine.mode === "agent") {
				// The Agents sidebar lists it too: gone there now, then re-read as the sidebar does.
				dropCodeDevice(machine.id);
				dropCachedTree(machine.id);
				void refreshCodeDevices();
			}
			machines = machines.filter((m) => m.id !== machine.id);
			void refresh();
		} catch (err) {
			failure =
				err instanceof Error
					? err.message
					: verb === "reject"
						? m["workspace.local.could_not_reject"]()
						: m["workspace.local.could_not_revoke"]();
		} finally {
			busy = null;
		}
	}

	const reauthHref = $derived(`${base}/login?reauth=1&next=${base}/resources?tab=mcp`);

	// i18n: literal (sample files and commands the person copies: not words to translate)
	const MCP_JSON = `{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/notes"],
      "env": { "LOG_LEVEL": "warn" },
      "description": "My notes folder",
      "allowedTools": ["read_file", "list_directory"]
    },
    "crm": {
      "type": "http",
      "url": "http://127.0.0.1:9000/mcp",
      "headers": { "Authorization": "Bearer \${CRM_TOKEN}" }
    }
  }
}`;

	const SERVICE_UNIT = `[Unit]
Description=galopin: this machine's local connectors
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=%h/.local/bin/galopin run
# Another connectors file: ExecStart=%h/.local/bin/galopin run --mcp-config /path/to/file.json
Restart=on-failure
RestartSec=10
# 78 means this machine was revoked: restarting cannot fix it.
RestartPreventExitStatus=78
# Add the directories your servers' commands live in (npx, uvx, your own).
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target`;

	const SERVICE_COMMANDS = `mkdir -p ~/.config/systemd/user
# save the unit above as ~/.config/systemd/user/galopin.service, then:
systemctl --user daemon-reload
systemctl --user enable --now galopin
loginctl enable-linger "$USER"`;
</script>

{#snippet inlineCode(text: string)}<code class="font-mono">{text}</code>{/snippet}
{#snippet strong(text: string)}<strong>{text}</strong>{/snippet}
{#snippet docsLink(text: string)}<a
		class="text-accent hover:underline"
		href={DOCS_URL}
		target="_blank"
		rel="noopener noreferrer">{text}</a
	>{/snippet}
{#snippet nodeLink(text: string)}<a
		class="text-accent hover:underline"
		href="https://nodejs.org/en/download"
		target="_blank"
		rel="noopener noreferrer">{text}</a
	>{/snippet}
{#snippet extensionLink(text: string)}<a
		class="text-accent underline"
		href={EXTENSION_DOCS_URL}
		target="_blank"
		rel="noopener noreferrer">{text}</a
	>{/snippet}
{#snippet reauthLink(text: string)}<a class="underline" href={reauthHref}>{text}</a>{/snippet}
{#snippet code(text: string, testid?: string)}
	<div class="flex items-center gap-2 rounded-lg border border-line bg-surface p-3">
		<pre
			class="min-w-0 flex-1 overflow-x-auto font-mono text-xs whitespace-pre text-ink"
			data-testid={testid}>{text}</pre>
		<CopyToClipBoardBtn
			classNames="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
			value={text}
		/>
	</div>
{/snippet}

{#snippet step(n: number, title: string)}
	<p class="{s.LABEL} mt-5 mb-2 flex items-center gap-2">
		<span
			class="flex size-5 items-center justify-center rounded-full bg-accent-subtle text-xs font-semibold text-accent"
			>{n}</span
		>
		{title}
	</p>
{/snippet}

{#snippet instructions(collapsible: boolean)}
	<div class="rounded-lg border border-line bg-surface p-4 sm:p-6" data-testid="local-howto">
		<div class="flex items-start gap-3">
			<div class="{s.STRIP_TILE} shrink-0">
				<LucidePlug class="size-5 text-accent" />
			</div>
			<div class="min-w-0">
				<h3 class="{s.CARD_TITLE} leading-10 !whitespace-normal">
					{m["workspace.local.howto.title"]()}
				</h3>
				<p class="{s.SUBTITLE} mt-1 break-words">
					{m["workspace.local.howto.intro"]({ name: deploymentName })}
				</p>
			</div>
		</div>

		{#if collapsible}
			<button
				type="button"
				class="{s.SECONDARY} mt-3"
				aria-expanded={showHowto}
				data-testid="local-howto-toggle"
				onclick={() => (showHowto = !showHowto)}
			>
				{showHowto ? m["workspace.local.hide"]() : m["workspace.local.howto.setup_show"]()}
			</button>
		{/if}
		{#if !collapsible || showHowto}
			<div data-testid="local-howto-steps">
				{@render step(1, m["workspace.local.howto.step1"]())}
				{@render code(commands.install, "local-install-command")}
				<p class="mt-1 text-xs text-ink-muted">
					<Rich
						parts={m["workspace.local.howto.install_note"].parts()}
						tags={{ code: inlineCode }}
					/>
				</p>

				{@render step(2, m["workspace.local.howto.step2"]())}
				{@render code(commands.enroll, "local-enroll-command")}
				<details class="mt-2 text-xs text-ink-muted" data-testid="local-older">
					<summary class="cursor-pointer">{m["code.pair.older_galopin"]()}</summary>
					<p class="mt-2">{m["code.pair.older_galopin_note"]()}</p>
					<div class="mt-2">{@render code(commands.enrollExplicit, "local-explicit")}</div>
				</details>
				<p class="mt-1 text-xs text-ink-muted">
					{m["workspace.local.howto.enroll_note"]()}
				</p>

				{@render step(3, m["workspace.local.howto.step3"]())}
				<p class="mt-1 text-xs text-ink-muted">
					<Rich
						parts={m["workspace.local.howto.signin_note"].parts()}
						tags={{ code: inlineCode }}
					/>
				</p>

				{@render step(4, m["workspace.local.howto.step4"]())}
				{@render code(commands.run, "local-run-command")}
				<details class="mt-2 text-xs text-ink-muted">
					<summary class="cursor-pointer">{m["workspace.local.howto.service"]()}</summary>
					<div class="mt-2 space-y-2">
						<p>
							<Rich
								parts={m["workspace.local.howto.service_save"].parts()}
								tags={{ code: inlineCode }}
							/>
						</p>
						{@render code(SERVICE_UNIT)}
						{@render code(SERVICE_COMMANDS)}
						<p>
							<Rich
								parts={m["workspace.local.howto.service_note"].parts({ var: "${VAR}" })}
								tags={{ code: inlineCode }}
							/>
						</p>
					</div>
				</details>

				{@render step(5, m["workspace.local.howto.step5"]())}
				<p class="mb-2 text-xs text-ink-muted">
					<Rich
						parts={m["workspace.local.howto.config_note"].parts()}
						tags={{ code: inlineCode }}
					/>
				</p>
				{@render code(MCP_JSON, "local-mcp-json")}
				<ul class="mt-2 list-disc space-y-1 pl-5 text-xs text-ink-muted">
					<li>
						<Rich
							parts={m["workspace.local.howto.bullet_command"].parts({ var: "${VAR}" })}
							tags={{ code: inlineCode, strong }}
						/>
					</li>
					<li>
						<Rich
							parts={m["workspace.local.howto.bullet_allowed"].parts()}
							tags={{ code: inlineCode }}
						/>
					</li>
					<li>
						<Rich
							parts={m["workspace.local.howto.bullet_description"].parts()}
							tags={{ code: inlineCode }}
						/>
					</li>
					<li>
						{m["workspace.local.howto.bullet_edits"]()}
					</li>
				</ul>

				{@render step(6, m["workspace.local.howto.step6"]())}
				<p class="text-xs text-ink-muted">
					<Rich parts={m["workspace.local.howto.ready_note"].parts()} tags={{ link: docsLink }} />
				</p>
			</div>
		{/if}
	</div>
{/snippet}

{#snippet browserCard()}
	<div class="rounded-lg border border-line bg-surface p-4 sm:p-6" data-testid="local-browser-card">
		<h3 class="{s.CARD_TITLE} !whitespace-normal">{m["workspace.local.browser.title"]()}</h3>
		<p class="{s.SUBTITLE} mt-1 break-words">{m["workspace.local.browser.intro"]()}</p>
		<p class="mt-2 text-xs text-ink-muted" data-testid="local-browser-extension">
			<Rich parts={m["workspace.local.extension.hint"].parts()} tags={{ link: extensionLink }} />
		</p>

		<button
			type="button"
			class="{s.SECONDARY} mt-3"
			aria-expanded={showBrowserSetup}
			data-testid="local-browser-toggle"
			onclick={() => (showBrowserSetup = !showBrowserSetup)}
		>
			{showBrowserSetup ? m["workspace.local.hide"]() : m["workspace.local.browser.setup_show"]()}
		</button>
		{#if showBrowserSetup}
			<div data-testid="local-browser-setup-steps">
				{@render step(1, m["workspace.local.browser.step_install"]())}
				{@render code(commands.install, "local-browser-install")}
				{@render step(2, m["workspace.local.browser.step_enroll"]())}
				{@render code(commands.enroll, "local-browser-enroll")}
				<details class="mt-2 text-xs text-ink-muted" data-testid="local-browser-older">
					<summary class="cursor-pointer">{m["code.pair.older_galopin"]()}</summary>
					<p class="mt-2">{m["code.pair.older_galopin_note"]()}</p>
					<div class="mt-2">{@render code(commands.enrollExplicit, "local-browser-explicit")}</div>
				</details>
				{@render step(3, m["workspace.local.browser.step_setup"]())}
				{@render code(`${browserSetup}\n${browserEnable}`, "local-browser-setup")}
				<p class="mt-1 text-xs text-ink-muted">
					<Rich parts={m["workspace.local.browser.note_node"].parts()} tags={{ link: nodeLink }} />
				</p>
				{@render step(4, m["workspace.local.browser.step_run"]())}
				{@render code(commands.run, "local-browser-run")}
				<p class="mt-2 text-xs text-ink-muted">{m["workspace.local.browser.note_have"]()}</p>
				<p class="mt-1 text-xs">
					<a
						class="text-accent underline"
						href={BROWSER_DOCS_URL}
						target="_blank"
						rel="noopener noreferrer">{m["workspace.local.browser.more"]()}</a
					>
				</p>
			</div>
		{/if}
	</div>
{/snippet}

<div class="space-y-5 pb-6" data-testid="local-connectors">
	<header class="flex flex-wrap items-start justify-between gap-2">
		<div class="min-w-0">
			<h2 class={s.TITLE}>{m["workspace.local.title"]()}</h2>
			<p class="{s.SUBTITLE} max-w-2xl">
				<Rich parts={m["workspace.local.subtitle"].parts()} tags={{ link: docsLink }} />
			</p>
		</div>
	</header>

	{#if failure}
		<div class={s.ERROR}>
			<p class="flex items-center gap-1.5 font-medium">
				<LucideTriangleAlert class="size-4" />
				{failure}
			</p>
		</div>
	{/if}
	{#if needsFreshSignIn}
		<div class={s.ERROR} role="alert" data-testid="local-reauth">
			<p class="font-medium">
				{needsFreshSignIn === "agents"
					? m["workspace.local.reauth_agents_title"]()
					: m["workspace.local.reauth_title"]()}
			</p>
			<p class="mt-1 text-xs">
				<Rich
					parts={needsFreshSignIn === "agents"
						? m["workspace.local.reauth_agents_detail"].parts()
						: m["workspace.local.reauth_detail"].parts()}
					tags={{ link: reauthLink }}
				/>
			</p>
		</div>
	{/if}

	{#if denied}
		<!-- Not the how-to: a machine enrolled now would be refused, so say why instead. -->
		<div
			class="rounded-lg border border-line bg-surface p-4 text-sm sm:p-6"
			data-testid="local-denied"
		>
			{#if denied === "not_configured"}
				{m["workspace.local.denied_not_configured"]()}
			{:else}
				{m["workspace.local.denied_not_granted"]()}
			{/if}
		</div>
	{:else if loading}
		<p class="text-sm text-ink-muted">{m["workspace.local.loading"]()}</p>
	{:else}
		{#if !hasMachine}
			{@render instructions(true)}
		{/if}
		{#if showBrowserCard}
			{@render browserCard()}
		{/if}

		{#if pending.length > 0}
			<section aria-labelledby="local-pending-title">
				<h3 id="local-pending-title" class={s.SECTION_TITLE}>
					{m["workspace.local.pending_title_count"]({ count: pending.length })}
				</h3>
				<ul class="flex flex-col gap-2">
					{#each pending as machine (machine.id)}
						<li
							class="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-3"
							data-testid="local-pending-machine"
						>
							<LucideLaptop class="size-4 shrink-0 text-ink-muted" />
							<span class="min-w-0 flex-1 truncate text-sm font-medium text-ink"
								>{machine.name}</span
							>
							<span class="text-xs text-ink-muted">{m["workspace.local.pending_note"]()}</span>
							<button
								type="button"
								class="flex h-8 items-center gap-1 rounded-lg bg-accent-solid px-3 text-xs font-medium text-white hover:bg-accent-solid-hover disabled:opacity-60"
								disabled={busy === machine.id}
								onclick={() => void approve(machine)}
							>
								<LucideCheck class="size-3.5" />
								{m["workspace.local.approve"]()}
							</button>
							<button
								type="button"
								class="flex h-8 items-center gap-1 rounded-lg border border-line px-3 text-xs font-medium text-ink-muted hover:bg-sunken disabled:opacity-60"
								disabled={busy === machine.id}
								onclick={() => void remove(machine, "reject")}
							>
								<LucideX class="size-3.5" />
								{m["workspace.local.reject"]()}
							</button>
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		{#each paired as machine (machine.id)}
			{@const mine = $connectors.filter((c) => c.local?.deviceId === machine.id)}
			<section
				class="rounded-lg border border-line bg-surface p-4"
				aria-labelledby="local-machine-{machine.id}"
				data-testid="local-machine"
			>
				<div class="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
					<div class="flex min-w-0 items-start gap-2">
						{#if machine.extension}
							<LucideGlobe class="mt-0.5 size-4 shrink-0 text-ink-muted" />
						{:else}
							<LucideLaptop class="mt-0.5 size-4 shrink-0 text-ink-muted" />
						{/if}
						<div class="min-w-0">
							<h3 id="local-machine-{machine.id}" class="{s.SECTION_TITLE} !mb-0 break-words">
								{machine.name}
							</h3>
							<p class="text-xs text-ink-muted">
								{machine.extension
									? m["workspace.local.extension.mode"]()
									: machine.mode === "connectors"
										? m["workspace.local.mode_connectors"]()
										: m["workspace.local.mode_agent"]()}
							</p>
							<p class="text-xs text-ink-muted" data-testid="local-machine-added">
								{m["workspace.local.added"]({ date: formatDate(machine.createdAt) })}
							</p>
						</div>
					</div>
					<div class="flex flex-wrap items-center gap-2">
						<span class="{s.PILL} {s.PILL_TONES[machine.online ? 'good' : 'neutral']} shrink-0">
							{machine.online ? m["workspace.local.connected"]() : m["workspace.local.offline"]()}
						</span>
						{#if (machine.mode === "agent" || machine.cloud) && page.data.codeAgentsEnabled}
							<a
								class="text-xs text-accent hover:underline"
								href="{base}/code"
								data-testid="local-machine-managed"
							>
								{m["workspace.local.managed"]()}
							</a>
						{/if}
						{#if machine.canUseForAgents}
							<button
								type="button"
								class={s.CARD_ACTION}
								disabled={busy === machine.id}
								data-testid="local-machine-use-for-agents"
								onclick={() => void useForAgents(machine)}
							>
								{m["workspace.local.use_for_agents"]()}
							</button>
						{/if}
						{#if !machine.cloud}
							<button
								type="button"
								class={s.CARD_DESTRUCTIVE}
								disabled={busy === machine.id}
								data-testid="local-machine-revoke"
								onclick={() => void remove(machine, "revoke")}
							>
								<LucideTrash2 class="size-3" />
								{machine.extension
									? m["workspace.local.extension.remove"]()
									: m["workspace.local.revoke"]()}
							</button>
						{/if}
					</div>
				</div>

				{#if machine.browser}
					<div class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
						<p class="text-xs text-ink-muted" data-testid="local-machine-browser">
							{machine.browserRetired
								? m["workspace.local.browser.line_old"]()
								: machine.browser === "ready"
									? m["workspace.local.browser.line_ready"]()
									: machine.browser === "busy"
										? m["workspace.local.browser.line_busy"]()
										: machine.browser === "offline"
											? machine.extension
												? m["workspace.local.extension.line_offline"]()
												: m["workspace.local.browser.line_offline"]()
											: machine.extension
												? m["workspace.local.extension.line_unavailable"]()
												: m["workspace.local.browser.line_problem"]()}
						</p>
						{#if (machine.browser === "ready" || machine.browser === "busy") && machine.online && page.data.browserUseEnabled && !machine.browserRetired}
							<button
								type="button"
								class={s.CARD_ACTION}
								disabled={openingBrowser === machine.id || machine.browser === "busy"}
								data-testid="local-machine-open-browser"
								onclick={() => void openBrowserOn(machine)}
							>
								{openingBrowser === machine.id
									? m["workspace.local.browser.opening"]()
									: m["workspace.local.browser.open"]()}
							</button>
						{/if}
						{#if ((machine.browser === "ready" || machine.browser === "busy") && machine.online && page.data.browserUseEnabled && !machine.browserRetired) || machine.browserDefault}
							<!-- the choice stays visible (and removable) while the browser is not ready -->
							<label class="flex items-center gap-1.5 text-xs text-ink-muted">
								<input
									type="checkbox"
									checked={machine.browserDefault === true}
									data-testid="local-machine-browser-default"
									onchange={(e) => void toggleBrowserDefault(machine, e.currentTarget.checked)}
								/>
								{m["workspace.local.browser.default_label"]()}
							</label>
						{/if}
					</div>
				{/if}

				{#if !machine.online && mine.length > 0}
					<p class="mt-3 text-xs text-ink-muted" data-testid="local-machine-offline-note">
						{machine.extension
							? m["workspace.local.extension.offline_note"]()
							: m["workspace.local.offline_note"]()}
					</p>
				{/if}
				{#if mine.length > 0}
					<div class="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
						{#each mine as connector (connector.id)}
							{#if connector.local}
								<LocalConnectorCard {connector} local={connector.local} />
							{/if}
						{/each}
					</div>
				{:else if !machine.browser}
					<p class="mt-3 text-xs text-ink-muted">
						{machine.online
							? m["workspace.local.no_servers_online"]()
							: m["workspace.local.no_servers_offline"]()}
					</p>
				{/if}
			</section>
		{/each}

		{#if hasMachine}
			<section>
				<button
					type="button"
					class={s.SECONDARY}
					aria-expanded={showAdd}
					onclick={() => (showAdd = !showAdd)}
				>
					{showAdd ? m["workspace.local.hide"]() : m["workspace.local.add_machine"]()}
				</button>
				{#if showAdd}
					<div class="mt-3">
						{@render instructions(false)}
					</div>
				{/if}
			</section>
		{/if}
	{/if}
</div>
