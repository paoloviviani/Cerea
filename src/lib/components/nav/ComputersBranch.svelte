<!--
	The Computers branch: the label opens the Agents panel, the chevron opens today's machine tree.
	Closed until the user opens it, and navigation never opens it. Closed, it says how many are
	online, or that the sign-in has to be renewed.
-->
<script lang="ts">
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import LucideLaptop from "~icons/lucide/laptop";
	import TreeBranch from "./TreeBranch.svelte";
	import CodeNavTree from "../code/CodeNavTree.svelte";
	import CodeReauthCard from "../code/CodeReauthCard.svelte";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import {
		computersBranch,
		pairedComputers,
		restoreComputersOpen,
		setComputersOpen,
	} from "#lib/stores/codeComputers.svelte.ts";

	onMount(restoreComputersOpen);

	const paired = $derived(pairedComputers());
	const online = $derived(paired.filter((device) => device.online !== false).length);
</script>

<TreeBranch
	label={m["app.nav.computers"]()}
	href="{base}/code"
	prominent
	active={page.url.pathname === `${base}/code` && !page.url.searchParams.get("agent")}
	open={computersBranch.open}
	onactivate={() => setComputersOpen(!computersBranch.open)}
>
	{#snippet icon()}
		<LucideLaptop class="size-4 shrink-0" />
	{/snippet}
	{#snippet actions()}
		{#if !computersBranch.open}
			{#if codeReauth.required}
				<a
					href="{base}/code"
					class="shrink-0 text-xs font-normal text-ink-faint hover:underline"
					data-testid="computers-sign-in">{m["app.nav.computers_sign_in"]()}</a
				>
			{:else if codeReauth.checked && paired.length > 0}
				<span class="shrink-0 text-xs font-normal text-ink-faint" data-testid="computers-online"
					>{m["app.nav.computers_online"]({ count: online })}</span
				>
			{/if}
		{/if}
	{/snippet}
	<!-- While the sign-in is stale the tree draws no machines and no counts; on /code the panel
	     already shows the card beside this column: one prompt there, not two. Before /status has
	     answered nothing is drawn, or a card would flash for every signed-in user. -->
	{#if codeReauth.required}
		{#if page.route.id !== "/code"}
			<CodeReauthCard compact />
		{/if}
	{:else if codeReauth.checked}
		<div class="pl-2">
			<CodeNavTree inSidebar />
		</div>
	{/if}
</TreeBranch>
