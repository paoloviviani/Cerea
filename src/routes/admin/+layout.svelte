<!--
	The chat's administration area.

	Separate from the Pystino console on purpose, and the split is by *whose
	decision it is* rather than by which service stores the data (ADR 0062). The
	console owns providers, models, prices, quotas, redaction and users — how the
	platform is run. This owns what the product does: which model reads a
	document, what fetches a URL, which connectors everybody gets, what is
	published to everyone. Several of those are gateway rows underneath; the
	decision is still a product one, and this is where it is made.

	Who may be here is the gateway's answer (`GET /v1/me`), never the chat's own
	`user.isAdmin`, which comes from a HuggingFace organisation claim and means
	nothing in this deployment.
-->
<script lang="ts">
	import { page } from "$app/state";
	import { m } from "$lib/paraglide/messages";
	import { base } from "$app/paths";
	import LucideActivity from "~icons/lucide/activity";
	import LucideBookOpen from "~icons/lucide/book-open";
	import LucideDatabase from "~icons/lucide/database";
	import LucideGlobe from "~icons/lucide/globe";
	import LucideExternalLink from "~icons/lucide/external-link";
	import LucidePlug from "~icons/lucide/plug";
	import IconBot from "~icons/lucide/bot";
	import LucideWandSparkles from "~icons/lucide/wand-sparkles";
	import LucideShield from "~icons/lucide/shield";
	import PageChrome from "$lib/components/settings/PageChrome.svelte";
	import { SECONDARY } from "$lib/components/overlay/styles";
	import type { LayoutServerData } from "./$types";

	let { data, children }: { data: LayoutServerData; children: import("svelte").Snippet } = $props();

	// Eight tabs at most, so the row stays on one line. Web (search + fetching) and
	// Assistant (instructions + sub-agents + voice) each stack what used to be
	// separate tabs as sections with anchors; the old addresses redirect there.
	// Only what exists. A tab leading to a 404 is
	// worse than a tab that is not there. The Knowledge section hides when the
	// deployment switch says the pipeline is off (FeatureFlags.knowledgeEnabled,
	// on unless explicitly "false") — /admin itself redirects to the first
	// section that exists, so nothing lands on the missing one.
	const sections = $derived([
		...((page.data as { knowledgeEnabled?: boolean }).knowledgeEnabled !== false
			? [
					{
						href: "/admin/knowledge",
						label: m["admin.layout.section.knowledge"](),
						icon: LucideBookOpen,
					},
				]
			: []),
		{ href: "/admin/web", label: m["admin.layout.section.web"](), icon: LucideGlobe },
		{ href: "/admin/connectors", label: m["admin.layout.section.connectors"](), icon: LucidePlug },
		{ href: "/admin/skills", label: m["admin.layout.section.skills"](), icon: LucideWandSparkles },
		{ href: "/admin/assistant", label: m["admin.layout.section.assistant"](), icon: IconBot },
		{
			href: "/admin/agents",
			label: m["admin.layout.section.agents"](),
			icon: LucideShield,
		},
		{ href: "/admin/storage", label: m["admin.layout.section.storage"](), icon: LucideDatabase },
		{ href: "/admin/services", label: m["admin.layout.section.services"](), icon: LucideActivity },
	]);

	const current = $derived(page.url.pathname);
	const switcherSections = $derived(sections.map((s) => ({ ...s, href: `${base}${s.href}` })));
	const currentSection = $derived(
		switcherSections.find((s) => current.startsWith(s.href))?.href ?? ""
	);
	const tabs = $derived(switcherSections.map((s) => ({ ...s, active: s.href === currentSection })));
</script>

<!--
	`!isAdmin`, not `!identity`. The first version tested only whether the
	gateway answered at all, so a signed-in non-administrator was handed the
	whole panel and every button in it then 403'd — which is exactly the
	experience asking the gateway was supposed to prevent. Found by
	`scripts/test_admin_panel_live.py`, not by a unit test: the refusal depends
	on a real answer from a real gateway.
-->
{#if !data.identity?.isAdmin}
	<div class="mx-auto flex max-w-2xl flex-col gap-4 p-6">
		<h1 class="text-lg font-semibold">{m["admin.layout.title"]()}</h1>
		{#if !data.signedIn}
			<p class="text-sm text-ink-muted">{m["admin.layout.not_signed_in"]()}</p>
		{:else if data.identity}
			<!-- The gateway answered and said no. Said plainly, because this is
			     the common case and it is not an error. -->
			<div class="rounded-lg border border-line bg-sunken p-4 text-sm">
				<p class="font-medium">{m["admin.layout.denied.title"]()}</p>
				<p class="mt-1 text-ink-muted">
					{m["admin.layout.denied.body"]({
						who: data.identity.email ?? m["admin.layout.denied.yourself"](),
					})}
				</p>
			</div>
		{:else}
			<!-- Two different problems, said apart. A bare 403 would send somebody
			     to ask for a permission they may already have. -->
			<div class="rounded-lg border border-warn/20 bg-warn-subtle p-4 text-sm text-warn">
				<p class="font-medium">{m["admin.layout.needs_admin.title"]()}</p>
				<p class="mt-1">
					{m["admin.layout.needs_admin.body"]()}
				</p>
			</div>
		{/if}
	</div>
{:else}
	<!--
		h-full and min-h-0 bound this frame to the row the root layout gives it:
		the root shell is `fixed h-dvh overflow-hidden` by design — the chat
		scrolls inside its own panes — so a frame that merely grew with its
		content was clipped at the window edge with no scrollbar anywhere, and
		on the phone-sized viewport of the installed PWA most of a page simply
		did not exist. min-h-0 is what stops this frame's own height from
		inflating the 1fr row back out to its content: without it the row (and
		so the clipping) returns, whatever h-full says.
	-->
	<PageChrome
		title={m["admin.layout.title"]()}
		label={m["admin.layout.sections_label"]()}
		sections={tabs}
		current={currentSection}
	>
		{#snippet actions()}
			{#if (page.data as { consoleEnabled?: boolean }).consoleEnabled}
				<!-- Not a section of this panel but a way out of it: the platform side (providers,
				     models, prices, quotas, users) lives in the Pystino console, same origin. A
				     small outlined button, unlike the tabs below so nobody expects a panel to open
				     under it. The short label keeps the title row to one line; the full sentence is
				     its tooltip and accessible name. Gated on CHAT_CONSOLE_ENABLED: a standalone
				     profile's origin does not serve /console. -->
				<a
					href="/console"
					title={m["admin.layout.console_link"]()}
					aria-label={m["admin.layout.console_link"]()}
					class="{SECONDARY} shrink-0"
				>
					<LucideExternalLink class="size-4" />
					{m["admin.layout.console"]()}
				</a>
			{/if}
		{/snippet}
		{@render children()}
	</PageChrome>
{/if}
