<script lang="ts">
	import { base } from "#lib/utils/base.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import {
		sidebarMachines,
		markOfSession,
		pairedComputers,
	} from "#lib/stores/codeComputers.svelte.ts";
	import { topLevelSessions } from "#lib/utils/sessionMark.ts";
	import { formatCompactAge } from "#lib/utils/relativeTime.ts";
	import SessionMark from "../nav/SessionMark.svelte";
	import LucidePlus from "~icons/lucide/plus";
	import LucideFolder from "~icons/lucide/folder";
	import LucideGitBranch from "~icons/lucide/git-branch";
	import LucideEllipsis from "~icons/lucide/ellipsis";
	import LucideCloud from "~icons/lucide/cloud";

	const SHOWN = 3;
	const time = (at: unknown) => new Date(at as string).getTime() || 0;
	const trees = $derived(new Map(sidebarMachines().map((machine) => [machine.id, machine])));
	const computers = $derived(
		pairedComputers()
			.map((device) => {
				const tree = trees.get(device.id);
				const sessions = topLevelSessions(tree?.agents ?? []).sort(
					(a, b) => time(b.updatedAt) - time(a.updatedAt)
				);
				return {
					id: device.id,
					name: device.name,
					cloud: !!device.cloudEnvironmentId,
					online: device.online !== false,
					seen: formatCompactAge(device.lastSeenAt),
					workspaces: (tree?.workspaces ?? []).map((w) => ({
						...w,
						sessions: sessions.filter((x) => x.workspaceId === w.id),
					})),
				};
			})
			.sort((a, b) => Number(b.online) - Number(a.online))
	);
	const waiting = $derived(
		computers.flatMap((c) =>
			c.workspaces.flatMap((w) =>
				w.sessions
					.filter((x) => markOfSession(c.id, x.id) === "needs-you")
					.map((session) => ({ c, w, session }))
			)
		)
	);
	const href = (c: string, w: string, a: string) => `${base}/code?device=${c}&ws=${w}&agent=${a}`;
	const ICON =
		"flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-hover hover:text-ink";
</script>

{#snippet block(c: (typeof computers)[number])}
	<section class={c.online ? "" : "opacity-60"}>
		<div class="mb-1.5 flex items-center gap-2">
			<span class="size-2 shrink-0 rounded-full {c.online ? 'bg-ok' : 'border border-line-strong'}"
			></span>
			<h2 class="min-w-0 truncate text-sm font-medium text-ink">{c.name}</h2>
			{#if c.cloud}<LucideCloud class="size-3.5 text-ink-faint" />{/if}
			<span class="flex-1 text-xs text-ink-faint"
				>{c.online ? "Online" : `Offline, last seen ${c.seen} ago`}</span
			>
			<button type="button" class={ICON} aria-label="Computer actions"
				><LucideEllipsis class="size-4" /></button
			>
		</div>
		{#if c.workspaces.length}
			<div class="divide-y divide-line rounded-lg border border-line bg-surface">
				{#each c.workspaces as w (w.id)}
					<div class="px-2 py-1.5">
						<div class="flex h-8 items-center gap-2 px-2">
							<LucideFolder class="size-4 shrink-0 text-ink-muted" />
							<a
								href="{base}/code?device={c.id}&ws={w.id}"
								class="min-w-0 truncate text-sm font-medium text-ink no-underline hover:underline"
								>{w.name}</a
							>
							{#if w.branch}
								<span class="flex min-w-0 items-center gap-1 text-xs text-ink-faint"
									><LucideGitBranch class="size-3 shrink-0" /><span class="truncate"
										>{w.branch}</span
									></span
								>
							{/if}
							<span class="flex-1"></span>
							{#if c.online}<button
									type="button"
									class={ICON}
									aria-label="New session in {w.name}"
									title="New session"><LucidePlus class="size-4" /></button
								>{/if}
						</div>
						{#each w.sessions.slice(0, SHOWN) as session (session.id)}
							{@const mark = markOfSession(c.id, session.id)}
							<a
								href={href(c.id, w.id, session.id)}
								class="flex h-8 items-center gap-3 rounded-md pr-2 pl-8 text-sm text-ink-muted no-underline hover:bg-hover hover:text-ink"
							>
								<span class="min-w-0 flex-1 truncate">{session.title}</span>
								{#if mark}<SessionMark {mark} />{:else}<span class="shrink-0 text-xs text-ink-faint"
										>{formatCompactAge(session.updatedAt)}</span
									>{/if}
							</a>
						{/each}
						{#if w.sessions.length > SHOWN}
							<a
								href="{base}/code?device={c.id}&ws={w.id}"
								class="flex h-7 items-center pl-8 text-xs text-ink-faint no-underline hover:text-ink hover:underline"
								>All {w.sessions.length} sessions</a
							>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	</section>
{/snippet}

<div
	class="pointer-events-auto scrollbar-custom min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-8 sm:py-8"
>
	<div class="mx-auto flex w-full max-w-3xl flex-col gap-6" data-testid="mock-computers">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<h1 class={s.PAGE_TITLE}>Computers</h1>
			<div class="flex gap-2">
				<button type="button" class={s.SECONDARY}>Pair a computer</button>
				<button type="button" class={s.PRIMARY}><LucidePlus class="size-4" />New session</button>
			</div>
		</div>
		{#if waiting.length}
			<section>
				<h2 class="mb-1.5 text-sm font-medium text-ink">Waiting for you</h2>
				<ul class="divide-y divide-line rounded-lg border border-line bg-surface">
					{#each waiting as { c, w, session } (session.id)}
						<li>
							<a
								href={href(c.id, w.id, session.id)}
								class="flex min-w-0 items-center gap-3 px-4 py-2 no-underline hover:bg-hover"
							>
								<span class="min-w-0 flex-1">
									<span class="block truncate text-sm text-ink">{session.title}</span>
									<span class="block truncate text-xs text-ink-faint">{c.name} · {w.name}</span>
								</span>
								<SessionMark mark="needs-you" />
							</a>
						</li>
					{/each}
				</ul>
			</section>
		{/if}
		{#each computers as c (c.id)}{#if c.online}{@render block(c)}{/if}{/each}
		<section class="-mt-2">
			<div class="flex items-center gap-2">
				<span class="size-2 shrink-0 rounded-full bg-ok"></span>
				<h2 class="min-w-0 truncate text-sm font-medium text-ink">office-desktop</h2>
				<span class="flex-1 text-xs text-ink-faint">Online, connectors only</span>
				<button type="button" class={ICON} aria-label="Computer actions"
					><LucideEllipsis class="size-4" /></button
				>
			</div>
		</section>

		{#each computers as c (c.id)}{#if !c.online}{@render block(c)}{/if}{/each}
	</div>
</div>
