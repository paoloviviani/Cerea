<!--
	The Agents panel with no session open, once a computer is paired: the sessions
	that wait for you, the ones working, the latest others, and New session. On a
	phone it is the first thing seen, so it does not depend on the sidebar.

	It reads what the sidebar fills (the device list and the tree cache) and, as
	on a phone no sidebar list may be mounted, asks for the trees through the same
	shared reads and the same shared poll: no endpoint and no loop of its own.
-->
<script lang="ts">
	import { onMount } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { agentDisplayTitle } from "#lib/utils/codeAgentTitle.ts";
	import {
		groupSessions,
		pendingSessions,
		type StartMachine,
		type StartRow,
	} from "#lib/utils/agentsStart.ts";
	import { formatRelativeTime } from "#lib/utils/relativeTime.ts";
	import { visibleInterval } from "#lib/utils/visibleInterval.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import { codeNeedsYou } from "#lib/stores/codeNeedsYou.svelte.ts";
	import {
		bindCodeCacheOwner,
		codeTreeCache,
		isCodeTreeFresh,
		loadDeviceTree,
		useCodeTreePoll,
	} from "#lib/stores/codeTreeCache.svelte.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonCard from "#lib/components/skeleton/SkeletonCard.svelte";
	import NewAgentSession from "./NewAgentSession.svelte";
	import PendingComputers from "./PendingComputers.svelte";
	import LucidePlus from "~icons/lucide/plus";
	import LucideCodeXml from "~icons/lucide/code-xml";

	interface Props {
		/** Opens the drawer with the Agents panel: its workspaces, terminals and files. */
		onopenpanel: () => void;
	}
	let { onopenpanel }: Props = $props();

	const paired = $derived(
		codeDeviceList.devices.filter((d) => d.status === "paired" && d.reenroll !== "revoked")
	);
	const online = $derived(paired.filter((d) => d.online !== false));
	const allOffline = $derived(paired.length > 0 && online.length === 0);

	$effect(() => {
		bindCodeCacheOwner(page.data.user?.id);
	});
	$effect(() => {
		for (const device of online) {
			if (!isCodeTreeFresh(device.id) && !(device.id in codeTreeCache.trees))
				void loadDeviceTree(device.id);
		}
	});

	let now = $state(Date.now());
	onMount(() => {
		const stopClock = visibleInterval(() => (now = Date.now()), 30_000);
		for (const device of online) {
			if (!isCodeTreeFresh(device.id)) void loadDeviceTree(device.id);
		}
		const stopPoll = useCodeTreePoll(() => online.map((d) => d.id));
		return () => {
			stopClock();
			stopPoll();
		};
	});

	const machines = $derived<StartMachine[]>(
		paired.flatMap((device) => {
			const tree = codeTreeCache.trees[device.id];
			return tree
				? [
						{
							id: device.id,
							name: device.name,
							online: device.online !== false,
							agents: tree.agents,
							workspaces: tree.workspaces,
						},
					]
				: [];
		})
	);
	const groups = $derived(groupSessions(machines, pendingSessions(codeNeedsYou.pending)));
	const count = $derived(groups.waiting.length + groups.working.length + groups.recent.length);
	const loading = $derived(online.some((d) => !(d.id in codeTreeCache.trees)));
	// Every online computer was asked and none answered.
	const unreachable = $derived(
		online.length > 0 && !loading && online.every((d) => codeTreeCache.trees[d.id]?.off)
	);

	const sections = $derived(
		[
			{ key: "waiting", heading: m["code.start.waiting"](), rows: groups.waiting },
			{ key: "working", heading: m["code.start.working"](), rows: groups.working },
			{ key: "recent", heading: m["code.start.recent"](), rows: groups.recent },
		].filter((section) => section.rows.length > 0)
	);

	const titleOf = (row: StartRow) =>
		agentDisplayTitle(row.session.title, row.workspace, m["code.nav.new_session"]());
	const href = (row: StartRow) =>
		`${base}/code?device=${row.machine.id}&ws=${row.session.workspaceId}&agent=${row.session.id}`;

	let newOpen = $state(false);
</script>

<div
	class="pointer-events-auto scrollbar-custom min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-8 sm:py-8"
	data-testid="agents-start"
>
	<div class="mx-auto flex w-full max-w-2xl flex-col gap-5">
		<div class="flex items-center justify-between gap-3">
			<h1 class={s.TITLE}>{m["code.start.title"]()}</h1>
			<button
				type="button"
				class={s.PRIMARY}
				disabled={allOffline}
				onclick={() => (newOpen = true)}
			>
				<LucidePlus class="size-4" />
				{m["code.nav.new_session"]()}
			</button>
		</div>
		<PendingComputers askReject />
		{#if allOffline}
			<p class="text-sm text-ink-muted" data-testid="agents-start-offline">
				{m["code.start.all_offline"]()}
			</p>
		{:else if unreachable}
			<p class="text-sm text-warn" data-testid="agents-start-unreachable">
				{m["code.start.unreachable"]()}
			</p>
		{/if}
		{#each sections as section (section.key)}
			<section data-testid="agents-start-{section.key}">
				<h2 class="mb-1 text-xs font-semibold text-ink-faint uppercase">{section.heading}</h2>
				<ul class="flex flex-col divide-y divide-line rounded-lg border border-line bg-surface">
					{#each section.rows as row (`${row.machine.id}:${row.session.id}`)}
						<!-- A computer may send no usable time: the row then shows none. -->
						{@const updated = new Date(row.session.updatedAt).getTime()}
						<li class="min-w-0">
							<a
								href={href(row)}
								class="flex min-w-0 items-center gap-3 px-3 py-2 no-underline hover:bg-hover {row
									.machine.online
									? ''
									: 'opacity-70'}"
								data-testid="agents-start-row"
							>
								<span class="min-w-0 flex-1">
									<span class="block truncate text-sm text-ink">{titleOf(row)}</span>
									<span class="block truncate text-xs text-ink-faint">
										{[
											row.machine.name,
											row.workspace?.name,
											row.machine.online ? "" : m["code.nav.not_connected"](),
										]
											.filter(Boolean)
											.join(" · ")}
									</span>
								</span>
								{#if !Number.isNaN(updated)}
									<time
										class="shrink-0 text-xs text-ink-faint"
										datetime={new Date(updated).toISOString()}
										>{formatRelativeTime(updated, now)}</time
									>
								{/if}
							</a>
						</li>
					{/each}
				</ul>
			</section>
		{/each}
		{#if count === 0}
			{#if loading}
				<SkeletonBusy label={m["code.panel.loading"]()} class="flex flex-col gap-4">
					<SkeletonCard count={3} />
				</SkeletonBusy>
			{:else if !allOffline && !unreachable}
				<p class="py-6 text-center text-sm text-ink-muted" data-testid="agents-start-empty">
					{m["code.start.empty"]()}
				</p>
			{/if}
		{/if}
		<!-- On a wider screen the Agents panel is beside this; on a phone it is in the drawer. -->
		<button type="button" class="{s.SECONDARY} self-center md:hidden" onclick={onopenpanel}>
			<LucideCodeXml class="size-4" />
			{m["code.panel.open_agents"]()}
		</button>
	</div>
</div>

{#if newOpen}
	<NewAgentSession onclose={() => (newOpen = false)} />
{/if}
