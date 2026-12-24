<!--
	"Needs you" or "Working", at the right of a sidebar row (a chat, a standalone session, a
	top-level session under Computers). Text and icon, so a screen reader reads it as it looks.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import LucideCircleHelp from "~icons/lucide/circle-help";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";
	import type { SessionMark } from "#lib/utils/sessionMark.ts";

	interface Props {
		mark: SessionMark;
		title?: string;
		testid?: string;
	}
	let { mark, title, testid = "session-mark" }: Props = $props();
</script>

<span
	class="flex shrink-0 items-center gap-1 text-xs font-medium whitespace-nowrap {mark ===
	'needs-you'
		? 'text-warn'
		: 'text-accent'}"
	{title}
	data-testid={testid}
	data-state={mark === "needs-you" ? "needs-you" : "running"}
>
	{#if mark === "needs-you"}
		<LucideCircleHelp class="size-3.5 shrink-0" aria-hidden="true" />
		{m["chat.agent_session.state_needs_you"]()}
	{:else}
		<LucideRefreshCw class="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
		{m["chat.agent_session.state_working"]()}
	{/if}
</span>
