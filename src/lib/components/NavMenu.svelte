<script lang="ts" module>
	import { m } from "#lib/paraglide/messages.js";
	export const titles: { [key: string]: string } = {
		get today() {
			return m["app.nav.group_today"]();
		},
		get week() {
			return m["app.nav.group_week"]();
		},
		get month() {
			return m["app.nav.group_month"]();
		},
		get older() {
			return m["app.nav.group_older"]();
		},
	};
</script>

<!--
	The left panel, top to bottom: the logo and the app's name, "New chat", the two branches
	(Projects and Computers), one list by date, then the foot (Tools, Resources, the user row with
	its menu).

	**One list** (`nav/SidebarList.svelte`): chats, project chats included, and the agent sessions
	no chat started. A chat that started sessions does not list them; its row carries a mark while
	one of them waits for the user or works. There is no switch between chats and agents.

	**Projects and Computers are trees**, because they have contents worth expanding. **Tools and
	Resources are rows**, because each is one address and has no hierarchy. Settings and Admin are
	not rows: they, with the quota summary, the Console link, the theme switch, Reload and Sign
	out, live in the user menu (`nav/NavFooter.svelte`).

	**A tree's contents are fetched when it is opened**, never on load: the panel is drawn on every
	page, and a dozen projects would otherwise be a dozen requests to draw a sidebar nobody
	expanded. The computers are the exception: their session states are what the marks and the
	standalone rows are made of (`stores/codeComputers.svelte.ts`).

	**Managing a project happens on its own row**, through the `⋯`: Project settings goes to that
	project's page (`/projects/<id>`), Delete removes it. The `+` on the Projects header goes to
	`/projects/new`.
-->
<script lang="ts">
	import { listProjects } from "#lib/utils/projectsApi.ts";
	import { untrack } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";

	import Logo from "#lib/components/icons/Logo.svelte";

	import ProjectsBranch from "./nav/ProjectsBranch.svelte";
	import ComputersBranch from "./nav/ComputersBranch.svelte";
	import SidebarList from "./nav/SidebarList.svelte";
	import NewMenu from "./nav/NewMenu.svelte";
	import LucideWrench from "~icons/lucide/wrench";
	import LucideLayers from "~icons/lucide/layers";
	import {
		scheduleAttention,
		watchScheduleAttention,
	} from "#lib/stores/scheduleAttention.svelte.ts";
	import NavFooter from "./nav/NavFooter.svelte";
	import { onMount } from "svelte";
	import { mock, readMock } from "#lib/stores/mock.svelte.ts";
	import { pairedComputers } from "#lib/stores/codeComputers.svelte.ts";
	import LucideMessagesSquare from "~icons/lucide/messages-square";
	import LucideFolder from "~icons/lucide/folder";
	import LucideLaptop from "~icons/lucide/laptop";
	import type { LayoutData } from "../../routes/$types";
	import type { ConvSidebar } from "#lib/types/ConvSidebar.ts";
	import { CONV_NUM_PER_PAGE } from "#lib/constants/pagination.ts";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";
	import { listChats } from "#lib/utils/chatApi.ts";
	import { chatDrag } from "#lib/stores/chatDrag.svelte.ts";
	import { useMoveConversation } from "#lib/utils/useMoveConversation.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import LucideSettings from "~icons/lucide/settings";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import { useComputers } from "#lib/stores/codeComputers.svelte.ts";
	import { useActiveGenerationsStore } from "#lib/stores/activeGenerations.svelte.ts";
	import { loading } from "#lib/stores/loading.ts";
	import { get } from "svelte/store";
	import { bindCodeCacheOwner } from "#lib/stores/codeTreeCache.svelte.ts";
	import { loadCodeStatus } from "#lib/codeApi.ts";

	/** The bottom block's rows, which are all the same shape. */
	const ROW =
		"flex h-9 flex-none items-center gap-2.5 rounded-lg px-2.5 text-left text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden max-sm:h-10";
	const ROW_ACTIVE =
		"flex h-9 flex-none items-center gap-2.5 rounded-lg px-2.5 text-left bg-selected font-medium text-ink focus-visible:shadow-focus focus-visible:outline-hidden max-sm:h-10";

	const publicConfig = usePublicConfig();
	onMount(readMock);
	const on = (path: string) =>
		page.url.pathname === `${base}${path}` || page.url.pathname.startsWith(`${base}${path}/`);
	const computersOnline = $derived(pairedComputers().filter((d) => d.online !== false).length);

	interface Props {
		conversations: ConvSidebar[];
		user: LayoutData["user"];
		/** The gateway's own answer — the chat's user flag means nothing here. */
		gatewayIsAdmin: LayoutData["gatewayIsAdmin"];
		/** Deployment flag for the agents panel in this list (off unless deployed). */
		codeAgentsEnabled?: boolean;
		/** Where the page after `conversations` starts; null when there is none. */
		nextCursor?: string | null;
		ondeleteConversation?: (id: string) => void;
		oneditConversationTitle?: (payload: { id: string; title: string }) => void;
		onregenerateTitle?: (id: string) => void;
	}

	let {
		conversations = $bindable(),
		user,
		gatewayIsAdmin,
		codeAgentsEnabled = false,
		nextCursor,
		ondeleteConversation,
		oneditConversationTitle,
		onregenerateTitle,
	}: Props = $props();

	// The pages read on are kept by the store where there is one, so that a list read again from
	// the top does not drop them.
	const convs = useConversationsStore();
	// Where the next page starts. Undefined: not known, so the first page is read again.
	let ownAfter = $state(untrack(() => nextCursor));
	const after = $derived(convs ? nextCursor : ownAfter);
	const hasMore = $derived(after !== null);

	const moveConversation = useMoveConversation();
	const activeGenerations = useActiveGenerationsStore();

	/** A project chat was dropped on the list: take it out of its project. */
	async function dropOut() {
		const dragged = chatDrag.current;
		chatDrag.current = null;
		if (!dragged?.projectId) return;
		const projects = await listProjects().catch(() => []);
		const from = projects.find((project) => project.id === dragged.projectId)?.name;
		await moveConversation(
			{ id: dragged.id, title: dragged.title, model: dragged.model },
			null,
			from
		);
	}

	const signedIn = $derived(Boolean(user?.username || user?.email));

	// One page request at a time: the scroll marker fires every 250 ms while it
	// is on screen, and a second request would ask for a page the first is
	// already fetching.
	let loadingMore = false;
	async function handleVisible() {
		if (loadingMore || !hasMore) return;
		loadingMore = true;
		try {
			let result: Awaited<ReturnType<typeof listChats>> | null;
			for (;;) {
				if (!hasMore) return;
				const from = after;
				// A failed read ends the paging.
				result = await listChats({ cursor: from }).catch(() => null);
				// A list refreshed while waiting has another cursor: this page was the old list's.
				if (after === from) break;
			}
			const newConvs = result?.chats ?? [];
			if (convs) {
				convs.append(newConvs, result?.nextCursor ?? null);
				return;
			}
			ownAfter = result?.nextCursor ?? null;

			// A list that shifted between pages can hand back a chat already shown:
			// keep one row per id (the keyed list would throw on a duplicate).
			const seen = new Set(conversations.map((c) => String(c.id)));
			conversations = [...conversations, ...newConvs.filter((c) => !seen.has(String(c.id)))];
			paged = conversations.length;
		} finally {
			loadingMore = false;
		}
	}

	/** How long the list was when paging last added to it. */
	let paged = 0;
	const listed = $derived(conversations.length);
	$effect(() => {
		// Back to one page of content, which a data invalidation causes: page on from it again.
		if (listed !== paged && listed <= CONV_NUM_PER_PAGE) ownAfter = nextCursor;
	});

	// Ask `/status` once the sidebar is live: nothing may ask a computer (the server refuses it to
	// a stale sign-in) before it knows.
	$effect(() => {
		if (codeAgentsEnabled) void loadCodeStatus();
	});
	const agentsOn = $derived(codeAgentsEnabled && codeReauth.checked && !codeReauth.required);
	// The one owner of the computers' loading, shared by the sidebar's two mounts.
	$effect(() => {
		bindCodeCacheOwner(page.data.user?.id);
	});
	$effect(() => {
		if (agentsOn) {
			return untrack(() =>
				useComputers(() => (activeGenerations?.ids().length ?? 0) > 0 || get(loading))
			);
		}
	});

	const toolsActive = $derived(
		page.url.pathname === `${base}/tools` || page.url.pathname.startsWith(`${base}/tools/`)
	);
	// One Schedules page for both kinds. The row opens it filtered to where you are (agents on
	// /code, chats elsewhere); the page's own filter changes that.
	const schedulesOn = $derived(
		signedIn && (page.data.chatSchedulesEnabled === true || page.data.codeSchedulesEnabled === true)
	);
	// The one Tools row (Schedules, Document extraction, Transcription) opens on Schedules, filtered
	// to where you are; without schedules `/tools` picks the first section that is there.
	const toolsHref = $derived(
		!schedulesOn
			? `${base}/tools`
			: page.data.chatSchedulesEnabled === true && page.data.codeSchedulesEnabled === true
				? `${base}/tools/schedules?kind=${page.route.id === "/code" ? "agent" : "chat"}`
				: `${base}/tools/schedules`
	);
	$effect(() => {
		if (schedulesOn) return watchScheduleAttention();
	});
</script>

{#snippet toolRows()}
	{#if signedIn}
		<a
			href={toolsHref}
			class="{toolsActive ? ROW_ACTIVE : ROW} no-underline"
			data-testid="tools-link"
			aria-label={scheduleAttention.count > 0
				? m["app.nav.schedules_attention"]({ count: scheduleAttention.count })
				: undefined}
		>
			<LucideWrench class="size-4 shrink-0" />
			<span class="min-w-0 flex-1 truncate">{m["app.nav.tools"]()}</span>
			{#if scheduleAttention.count > 0}
				<span
					data-testid="schedules-attention"
					aria-hidden="true"
					class="min-w-4 rounded-full bg-amber-500 px-1 text-center text-xs leading-4 font-semibold text-white"
					>{scheduleAttention.count}</span
				>
			{/if}
		</a>
	{/if}
	<a
		href="{base}/resources"
		class="{page.url.pathname === `${base}/resources` ? ROW_ACTIVE : ROW} no-underline"
		data-testid="workspace-link"
	>
		<LucideLayers class="size-4 shrink-0" />
		{m["app.nav.workspace"]()}
	</a>
{/snippet}
{#snippet row(
	href: string,
	label: string,
	Icon: typeof LucideFolder,
	active: boolean,
	note?: string
)}
	<a href="{base}{href}" class="{active ? ROW_ACTIVE : ROW} no-underline">
		<Icon class="size-4 shrink-0" />
		<span class="min-w-0 flex-1 truncate">{label}</span>
		{#if note}<span class="shrink-0 text-xs font-normal text-ink-faint">{note}</span>{/if}
	</a>
{/snippet}

<div class="sticky top-0 flex flex-none touch-none flex-col gap-3 px-2.5 pt-4 pb-3 max-sm:pt-0">
	<!-- The logo and the app's name, one link home. -->
	<div class="flex" data-testid="sidebar-head">
		<a
			class="flex min-w-0 items-center gap-2 rounded-lg px-2.5 select-none focus-visible:shadow-focus focus-visible:outline-hidden"
			href="{publicConfig.PUBLIC_ORIGIN}{base}/"
			data-testid="sidebar-logo"
		>
			<Logo variant="tile" decorative classNames="h-8 w-8 flex-none max-sm:h-9 max-sm:w-9" />
			<span class="truncate text-base font-semibold text-ink" data-testid="sidebar-wordmark"
				>{publicConfig.PUBLIC_APP_NAME}</span
			>
		</a>
	</div>

	<NewMenu agents={codeAgentsEnabled} />
</div>

<div
	class="scrollbar-custom flex touch-pan-y flex-col gap-0.5 overflow-y-auto px-2.5 pt-1 pb-3 text-sm"
>
	{#if mock.mode}
		<div class="mock-rows flex flex-col gap-0.5 max-sm:text-smd">
			{@render row("/chats", m["app.nav.all_chats"](), LucideMessagesSquare, on("/chats"))}
			{#if mock.mode === "a"}
				{@render row("/projects", "Projects", LucideFolder, on("/projects"))}
				{@render row(
					"/code",
					"Computers",
					LucideLaptop,
					on("/code") && !page.url.searchParams.get("agent"),
					`${computersOnline} online`
				)}
			{/if}
			{@render toolRows()}
		</div>
	{/if}
	{#if mock.mode !== "a"}
		{#if signedIn}
			<ProjectsBranch />
		{/if}
		{#if codeAgentsEnabled}
			<ComputersBranch />
		{/if}
	{/if}
	<SidebarList
		{conversations}
		{hasMore}
		onloadmore={handleVisible}
		ondropout={dropOut}
		{titles}
		{agentsOn}
		{oneditConversationTitle}
		{ondeleteConversation}
		{onregenerateTitle}
	/>
</div>

<div class="flex touch-none flex-col gap-0.5 border-t border-line p-3 text-base sm:text-sm">
	<!-- Rows, not branches: each is one address and contains nothing to expand.
	     Tools holds Schedules (one page for chats and agents) beside Document extraction and
	     Transcription; Resources is the tabbed page
	     that hosts the managers (models, MCP servers, knowledge bases). -->
	{#if !mock.mode}{@render toolRows()}{/if}
	{#if signedIn}
		<div class="mt-1 pt-1">
			<NavFooter {user} {gatewayIsAdmin} />
		</div>
	{:else}
		<!-- No account, so no user menu: Settings stays one click away as a row. -->
		<a href="{base}/settings/application" class="{ROW} no-underline">
			<LucideSettings class="size-4 shrink-0" />
			{m["app.nav.settings"]()}
		</a>
	{/if}
</div>
