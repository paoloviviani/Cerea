<!--
	User-facing application settings, as a main-screen page.

	Deliberately mirrors `routes/admin/+layout.svelte`: a centred frame with
	an `h1` title, a subtitle, a tab bar, and a scroll container — rather than
	the modal overlay this used to be. More tabs are entries in `sections`,
	the way the admin side does it.
-->
<script lang="ts">
	import { page } from "$app/state";
	import { base } from "$app/paths";
	import { useSettingsStore } from "$lib/stores/settings";
	import { m } from "$lib/paraglide/messages";
	import LucideCheck from "~icons/lucide/check";
	import LucideCircleCheck from "~icons/lucide/circle-check";
	import LucideSettings from "~icons/lucide/settings";
	import LucideGauge from "~icons/lucide/gauge";
	import LucideBell from "~icons/lucide/bell";
	import LucideLink from "~icons/lucide/link";
	import PageChrome from "$lib/components/settings/PageChrome.svelte";

	interface Props {
		children?: import("svelte").Snippet;
	}

	let { children }: Props = $props();

	const settings = useSettingsStore();

	// Only what exists. A tab leading to a 404 is worse than a tab that is
	// not there — Usage & billing only appears once the deployment flag says
	// there is a provider behind it.
	const sections = $derived([
		{
			href: "/settings/application",
			label: m["settings.tabs.application"](),
			icon: LucideSettings,
		},
		// Push needs a person to notify: no tab for an anonymous session.
		...(page.data.user
			? [
					{
						href: "/settings/notifications",
						label: m["settings.tabs.notifications"](),
						icon: LucideBell,
					},
				]
			: []),
		// The user's public artifact links (ADR 0120); the tab stays when sharing is off so links can still be revoked.
		...(page.data.user
			? [
					{
						href: "/settings/shared-links",
						label: m["settings.tabs.shared_links"](),
						icon: LucideLink,
					},
				]
			: []),
		// The Auto reviewer's decisions for the user's own requests: only where coding agents exist.
		...(page.data.user && page.data.codeAgentsEnabled
			? [
					{
						href: "/settings/review-log",
						label: m["settings.tabs.review_log"](),
						icon: LucideCircleCheck,
					},
				]
			: []),
		// Gated on the deployment flag (FeatureFlags.usageEnabled, computed
		// server-side from CHAT_USAGE_ENABLED and OPENAI_BASE_URL): a
		// deployment without Pystino has no usage provider to show here.
		...(page.data.usageEnabled
			? [{ href: "/settings/usage", label: m["settings.tabs.usage"](), icon: LucideGauge }]
			: []),
	]);

	const current = $derived(page.url.pathname);
	const switcherSections = $derived(sections.map((s) => ({ ...s, href: `${base}${s.href}` })));
	const currentSection = $derived(
		switcherSections.find((s) => current.startsWith(s.href))?.href ?? ""
	);
	const tabs = $derived(switcherSections.map((s) => ({ ...s, active: s.href === currentSection })));
</script>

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
	title={m["settings.title"]()}
	label={m["settings.sections_label"]()}
	sections={tabs}
	current={currentSection}
>
	{@render children?.()}
</PageChrome>

{#if $settings.recentlySaved}
	<div
		class="fixed right-4 bottom-4 m-2 flex items-center gap-1.5 rounded-lg border border-line bg-raised px-3 py-2 text-sm text-ink shadow-md"
	>
		<LucideCheck class="size-4 text-ok" />
		{m["settings.saved"]()}
	</div>
{/if}
