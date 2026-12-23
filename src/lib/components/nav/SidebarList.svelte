<!--
	The sidebar's one list, under the date headings: the chats (project chats included, with their
	project's name) and the agent sessions no chat started, newest first (`utils/sidebarList.ts`).
	A chat's sessions are not listed: its row carries their mark. It is also where a project chat is
	dropped to take it out of its project. "All chats" (search) sits on the first heading's line.
-->
<script lang="ts">
	import { onMount, untrack } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucideLaptop from "~icons/lucide/laptop";
	import LucideCloud from "~icons/lucide/cloud";
	import NavConversationItem from "../NavConversationItem.svelte";
	import InfiniteScroll from "../InfiniteScroll.svelte";
	import TreeLeaf from "./TreeLeaf.svelte";
	import SessionMark from "./SessionMark.svelte";
	import type { ConvSidebar } from "#lib/types/ConvSidebar.ts";
	import type { ProjectView } from "#lib/types/Project.ts";
	import type { ConversationGroup } from "#lib/utils/conversationGroups.ts";
	import { buildSidebarList, type SidebarRow } from "#lib/utils/sidebarList.ts";
	import { agentDisplayTitle } from "#lib/utils/codeAgentTitle.ts";
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { reconcileById } from "#lib/utils/reconcileById.ts";
	import { chatDrag } from "#lib/stores/chatDrag.svelte.ts";
	import { useActiveGenerationsStore } from "#lib/stores/activeGenerations.svelte.ts";
	import { isStandalone, refreshSessionChats } from "#lib/stores/codeSessionChats.svelte.ts";
	import { markOfSession, sidebarMachines } from "#lib/stores/codeComputers.svelte.ts";
	import {
		bindProjectsCacheOwner,
		projectsTreeCache,
	} from "#lib/stores/projectsTreeCache.svelte.ts";

	interface Props {
		conversations: ConvSidebar[];
		/** More chats exist than the sidebar has loaded. */
		hasMore: boolean;
		onloadmore: () => void;
		/** Take the dragged project chat out of its project. */
		ondropout: () => void;
		titles: Record<string, string>;
		/** The deployment has coding agents and the sign-in is fresh. */
		agentsOn: boolean;
		oneditConversationTitle?: (payload: { id: string; title: string }) => void;
		ondeleteConversation?: (id: string) => void;
		onregenerateTitle?: (id: string) => void;
	}

	let {
		conversations,
		hasMore,
		onloadmore,
		ondropout,
		titles,
		agentsOn,
		oneditConversationTitle,
		ondeleteConversation,
		onregenerateTitle,
	}: Props = $props();

	// The date headings and the 30 days move with the clock.
	let now = $state(Date.now());
	onMount(() => visibleInterval(() => (now = Date.now()), 30_000));

	const rows = $derived<SidebarRow[]>(
		buildSidebarList({
			chats: conversations,
			chatsComplete: !hasMore,
			machines: agentsOn ? sidebarMachines() : [],
			standalone: isStandalone,
			needsYou: (deviceId, sessionId) => markOfSession(deviceId, sessionId) === "needs-you",
			now: new Date(now),
		})
	);
	const firstHeading = $derived(rows[0]?.key);

	// A chat whose turn has ended may have started a session. (Archiving, unarchiving and deleting
	// say so themselves: `chatsChanged`.)
	const activeGenerations = useActiveGenerationsStore();
	let running: string[] = [];
	$effect(() => {
		const next = activeGenerations?.ids?.() ?? [];
		const ended = running.some((id) => !next.includes(id));
		running = next;
		if (agentsOn && ended) untrack(() => void refreshSessionChats());
	});

	// Project names: the Projects branch's own cache, filled here when the branch has not.
	const projectNames = $derived(
		Object.fromEntries(projectsTreeCache.projects.map((project) => [project.id, project.name]))
	);
	// Which listed chats name a project the cache does not know. Read again only when that set
	// changes: a project that is gone would otherwise be asked for for ever.
	const unknownProjects = $derived(
		[
			...new Set(
				conversations.flatMap((conv) =>
					conv.projectId && !(conv.projectId in projectNames) ? [conv.projectId] : []
				)
			),
		]
			.sort()
			.join(",")
	);
	let projectsRead = 0;
	let askedFor = "";
	let owner: string | undefined;
	$effect(() => {
		const userId = page.data.user?.id as string | undefined;
		bindProjectsCacheOwner(userId);
		if (owner !== userId) {
			// A read begun before the account changed must not land in the next one's cache.
			owner = userId;
			projectsRead += 1;
			askedFor = "";
		}
	});
	async function loadProjects() {
		const read = ++projectsRead;
		try {
			const response = await fetch(`${base}/api/v2/projects`);
			if (!response.ok || read !== projectsRead) return;
			const found = ((await response.json()) as { data: ProjectView[] }).data;
			if (read !== projectsRead) return;
			const merged = reconcileById(projectsTreeCache.projects, found);
			if (merged !== projectsTreeCache.projects) projectsTreeCache.projects = merged;
			projectsTreeCache.fetchedAt = Date.now();
			projectsTreeCache.failed = false;
			projectsTreeCache.loaded = true;
		} catch {
			// Project chats then show without their badge: the list still works.
		}
	}
	$effect(() => {
		if (unknownProjects && unknownProjects !== askedFor) {
			askedFor = unknownProjects;
			void loadProjects();
		}
	});

	let dropOver = $state(false);
	// Only a drag from somewhere else: a project chat is listed here too, and a small drag of its
	// own row must not take it out of its project.
	const accepts = () => chatDrag.current?.projectId !== undefined && !chatDrag.current.fromList;
</script>

{#snippet allChats()}
	<a
		href="{base}/chats"
		class="ml-auto rounded-sm text-xs font-normal text-ink-faint no-underline hover:text-ink hover:underline focus-visible:shadow-focus focus-visible:outline-hidden"
		data-testid="all-chats">{m["app.nav.all_chats"]()}</a
	>
{/snippet}

<div
	class="flex flex-col gap-0.5 rounded-lg {dropOver ? 'ring-2 ring-accent' : ''}"
	role="presentation"
	data-testid="sidebar-list"
	ondragover={(event) => {
		if (!accepts()) return;
		event.preventDefault();
		dropOver = true;
	}}
	ondragleave={(event) => {
		if (!event.currentTarget.contains(event.relatedTarget as Node | null)) dropOver = false;
	}}
	ondrop={(event) => {
		if (!accepts()) return;
		event.preventDefault();
		dropOver = false;
		ondropout();
	}}
>
	{#if rows.length === 0}
		<div class="mt-3 flex px-2.5">{@render allChats()}</div>
		<TreeLeaf label={m["app.nav.no_chats"]()} depth={0} href="{base}/" />
	{/if}
	{#each rows as row (row.key)}
		{#if row.kind === "heading"}
			<div class="mt-3 mb-1 flex items-baseline gap-2 px-2.5">
				<h4 class="min-w-0 truncate text-xs font-medium text-ink-faint">
					{titles[row.group as ConversationGroup]}
				</h4>
				{#if row.key === firstHeading}{@render allChats()}{/if}
			</div>
		{:else if row.kind === "chat"}
			<NavConversationItem
				conv={row.conv}
				inList
				projectName={row.conv.projectId ? projectNames[row.conv.projectId] : undefined}
				{oneditConversationTitle}
				{ondeleteConversation}
				{onregenerateTitle}
			/>
		{:else}
			{@const workspace = row.machine.workspaces.find((w) => w.id === row.session.workspaceId)}
			{@const title = agentDisplayTitle(row.session.title, workspace, m["code.nav.new_session"]())}
			{@const mark = markOfSession(row.machine.id, row.session.id)}
			{@const active =
				page.route.id === "/code" && page.url.searchParams.get("agent") === row.session.id}
			<a
				href="{base}/code?device={row.machine.id}&ws={row.session.workspaceId}&agent={row.session
					.id}"
				class="flex h-9 min-w-0 flex-none items-center gap-2 rounded-lg pr-2 pl-2.5 text-smd no-underline max-sm:h-10 sm:text-sm {active
					? 'bg-selected font-medium text-ink'
					: 'text-ink-muted hover:bg-hover hover:text-ink'}"
				{title}
				data-testid="session-list-row"
			>
				<LucideCodeXml class="size-3.5 shrink-0" aria-hidden="true" />
				<span class="sr-only">{m["app.nav.session_row"]()}</span>
				<span class="min-w-0 flex-1 truncate">{title}</span>
				{#if mark}
					<SessionMark {mark} />
				{:else}
					<span
						class="inline-flex max-w-[10rem] shrink-0 items-center gap-1 rounded-full bg-sunken px-1.5 text-xs leading-5 font-normal text-ink-faint"
						title={row.machine.name}
						data-testid="session-computer"
					>
						{#if row.machine.cloud}
							<LucideCloud class="size-3 shrink-0" aria-hidden="true" />
						{:else}
							<LucideLaptop class="size-3 shrink-0" aria-hidden="true" />
						{/if}
						<span class="truncate">{row.machine.name}</span>
					</span>
				{/if}
			</a>
		{/if}
	{/each}
	{#if hasMore}
		<InfiniteScroll onvisible={onloadmore} />
	{/if}
</div>
