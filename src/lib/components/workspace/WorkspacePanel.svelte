<!--
	Resources (once "Workspace"): models, memory, knowledge, skills, connectors and agent
	settings as the six tabs of one page. Custom models are a section of Models
	("Your custom models") and Local connectors a section of Connectors ("On your
	machines"); `?tab=custom` and `?tab=local` redirect to them (`workspaceRedirect`).

	The three managers were overlays, each opened from a different corner of the
	app (sidebar rows, the composer, the models list) and each mounted wherever
	its opener lived. They are now tabs of this one panel: one address to link,
	one place to look for them, and the sidebar loses three rows to one. The
	managers are reused as they are — their inner cards keep the dialog language
	(`overlay/styles.ts`); only the overlay shell is gone, replaced by the card
	this panel draws around whichever tab is showing.

	**The tab and the item are the address.** `?tab=models|mcp|kb|skills|memory|agents` picks the
	tab, an `?id=` opens one item's own view — so the programmatic openers that
	used to open an overlay navigate here instead, and old `/knowledge/…` links
	redirect to `?tab=kb&id=…`. `id` is read once by
	the manager it belongs to (`initialId`, see each manager), so the tab
	contents are keyed on `tab` + `id`: a new address remounts, exactly as a
	fresh dialog open used to.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { page } from "$app/state";
	import { base } from "$app/paths";
	import type { LayoutData } from "../../../routes/$types";

	import ModelsManager from "$lib/components/models/ModelsManager.svelte";
	import CustomModelsManager from "$lib/components/models/CustomModelsManager.svelte";
	import MCPServerManager from "$lib/components/mcp/MCPServerManager.svelte";
	import KnowledgeManager from "$lib/components/knowledge/KnowledgeManager.svelte";
	import SkillsManager from "$lib/components/skills/SkillsManager.svelte";
	import MemoryManager from "$lib/components/memory/MemoryManager.svelte";
	import LocalConnectors from "$lib/components/workspace/LocalConnectors.svelte";
	import AgentsSettings from "$lib/components/workspace/AgentsSettings.svelte";
	import LucideBot from "~icons/lucide/bot";
	import LucideBoxes from "~icons/lucide/boxes";
	import LucideLibrary from "~icons/lucide/library";
	import IconMCP from "$lib/components/icons/IconMCP.svelte";
	import LucideFileText from "~icons/lucide/file-text";
	import LucideBrain from "~icons/lucide/brain";
	import { CUSTOM_MODELS_ID, ON_YOUR_MACHINES_ID } from "$lib/utils/workspaceTabs";
	import { scrollWithin } from "$lib/utils/scrollWithin";
	import PageChrome from "$lib/components/settings/PageChrome.svelte";

	interface Props {
		data: LayoutData;
	}

	let { data }: Props = $props();

	// The labels are the rows this page's tabs replace — the sidebar said
	// "Models", "MCP Servers" and "Knowledge" and nothing is gained by renaming
	// them under a new roof. "Skills" is new with this panel: the fourth
	// manager, and the first one that needed no sidebar row to replace.
	//
	// The Knowledge tab hides when the deployment switch says the pipeline is
	// off (FeatureFlags.knowledgeEnabled, on unless explicitly "false"): a
	// deployment without the chat's Postgres has no store behind it, and a tab
	// that only errors is worse than none. Anything else in the query — a bare
	// `/resources`, a mistyped `?tab=...`, or `?tab=kb` while hidden — lands on
	// Models.
	const ALL_TABS = [
		{ key: "models", label: m["workspace.tab.models"], icon: LucideBoxes },
		{ key: "memory", label: m["workspace.tab.memory"], icon: LucideBrain },
		{ key: "kb", label: m["workspace.tab.kb"], icon: LucideLibrary },
		{ key: "skills", label: m["workspace.tab.skills"], icon: LucideFileText },
		{ key: "mcp", label: m["workspace.tab.mcp"], icon: IconMCP },
		{ key: "agents", label: m["workspace.tab.agents"], icon: LucideBot },
	] as const;
	// Memory hides on the same terms as Knowledge, for the same reason: with
	// `CHAT_MEMORY_ENABLED=false` its routes answer 404, so the tab would only
	// ever show an error. Its per-user switch is a different thing and lives
	// inside the tab — an operator withdrawing the feature is not the same
	// decision as a person declining it.
	const TABS = $derived(
		ALL_TABS.filter(
			(t) =>
				(t.key !== "kb" || data.knowledgeEnabled !== false) &&
				(t.key !== "memory" || data.memoryEnabled !== false) &&
				// Auto-approval is the signed-in user's, where coding agents exist (ADR 0109).
				(t.key !== "agents" || (Boolean(data.user) && data.codeAgentsEnabled === true))
		)
	);
	type TabKey = (typeof ALL_TABS)[number]["key"];

	// Anything else in the query means the default tab, so a bare `/resources`
	// and a mistyped `?tab=...` both land on Models.
	const tab = $derived(
		TABS.find((candidate) => candidate.key === page.url.searchParams.get("tab"))?.key ??
			("models" satisfies TabKey)
	);
	// The same sections, for the phone's switcher (below `md`, where the tab row hides).
	const switcherSections = $derived(
		TABS.map((t) => ({ href: `${base}/resources?tab=${t.key}`, label: t.label(), icon: t.icon }))
	);
	const tabsActive = $derived(
		switcherSections.map((section, i) => ({ ...section, active: TABS[i].key === tab }))
	);
	const initialId = $derived(page.url.searchParams.get("id") ?? undefined);
	// MCP servers are a flat list with no per-item view, so an `id` beside
	// `?tab=mcp` has nothing to open and is ignored.
	const initialItemId = $derived(tab === "mcp" || tab === "agents" ? undefined : initialId);
	// A custom model's own view, in its section of the Models tab (`?tab=models&custom=<id>`).
	const customId = $derived(
		tab === "models" ? (page.url.searchParams.get("custom") ?? undefined) : undefined
	);

	// A section address (`#on-your-machines`, `#custom-models`) scrolls the page's own
	// column, never the window, once the tab has drawn its sections.
	$effect(() => {
		void tab;
		void customId;
		const hash = page.url.hash.slice(1);
		if (!hash) return;
		const timer = setTimeout(() => {
			const el = document.getElementById(hash);
			if (el) scrollWithin(el, { offset: 8 });
		}, 0);
		return () => clearTimeout(timer);
	});
</script>

<!--
	h-full and min-h-0 bound this frame to the row the root layout gives it,
	mirroring `routes/settings/+layout.svelte` and `routes/admin/+layout.svelte`:
	the root shell is `fixed h-dvh overflow-hidden` by design, so the page
	scrolls in its own pane, under the pinned tabs.
-->
<PageChrome
	title={m["workspace.title"]()}
	label={m["workspace.sections_label"]()}
	sections={tabsActive}
	current={`${base}/resources?tab=${tab}`}
>
	{#key `${tab}:${initialItemId ?? ""}:${customId ?? ""}`}
		{#if tab === "models"}
			<ModelsManager models={data.models} initialId={initialItemId} />
			<!-- Custom models: the user's own models, a section of this tab. -->
			<section id={CUSTOM_MODELS_ID} class="mt-8 scroll-mt-2" data-testid="custom-models-section">
				<CustomModelsManager
					models={data.models}
					customModels={data.customModels ?? []}
					initialId={customId}
				/>
			</section>
		{:else if tab === "mcp"}
			<MCPServerManager />
			<!-- Connectors on the user's own machines, offered over the machine link
				     (LOCAL_CONNECTORS_ENABLED: off, the endpoints answer 404 and the section is not drawn). -->
			{#if data.localConnectorsEnabled === true}
				<section id={ON_YOUR_MACHINES_ID} class="mt-8 scroll-mt-2" data-testid="on-your-machines">
					<LocalConnectors />
				</section>
			{/if}
		{:else if tab === "agents"}
			<AgentsSettings />
		{:else if tab === "kb"}
			<KnowledgeManager initialId={initialItemId} />
		{:else if tab === "memory"}
			<MemoryManager />
		{:else}
			<SkillsManager initialId={initialItemId} />
		{/if}
	{/key}
</PageChrome>
