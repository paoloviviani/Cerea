<!--
	The list of projects, as the `/projects` page.

	It used to be an overlay with three views (list, form, detail) and was the
	only way to edit a project. A project is a page now (`ProjectPage`), so this
	is only the list: each card is a link to that page, and "New project" is a
	link to `/projects/new`. The sidebar tree is still where people mostly get
	to a project; this is for whoever arrives from a link, or wants all of them
	with their counts.

	Loads in `onMount`: this renders as a page, and a page body runs on the
	server, where a relative fetch has no origin.
-->
<script lang="ts">
	import { delayedLoading } from "#lib/utils/delayedLoading.svelte.ts";
	import SkeletonBusy from "#lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonCard from "#lib/components/skeleton/SkeletonCard.svelte";
	import { onMount } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { m } from "#lib/paraglide/messages.js";
	import Rich from "#lib/i18n/Rich.svelte";
	import { page } from "$app/state";
	import type { ProjectView } from "#lib/types/Project.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import LucidePlus from "~icons/lucide/plus";
	import LucideMessageSquare from "~icons/lucide/message-square";
	import LucideFolderOpen from "~icons/lucide/folder-open";
	import LucideListChecks from "~icons/lucide/list-checks";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import BulkDeleteModal from "#lib/components/BulkDeleteModal.svelte";
	import SelectionBar from "#lib/components/SelectionBar.svelte";
	import { projectsDeleted } from "#lib/stores/chatSync.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { useNotificationsStore } from "#lib/stores/notifications.svelte.ts";

	const knowledgeOn = $derived(
		(page.data as { knowledgeEnabled?: boolean }).knowledgeEnabled !== false
	);

	let projects = $state<ProjectView[]>([]);
	let loading = $state(true);
	const sk = delayedLoading(() => loading);
	let failure = $state<string | null>(null);

	const toasts = useNotificationsStore();

	/**
	 * Selecting several projects to delete them at once. Only the projects the
	 * person created can be deleted, so a shared one has no checkbox. The same
	 * request as the project page's Delete, one per project.
	 */
	let selecting = $state(false);
	let selected = $state<Record<string, true>>({});
	let confirmingDelete = $state(false);
	const selectedIds = $derived(Object.keys(selected));
	const ownedProjects = $derived(projects.filter((project) => project.owned));

	function stopSelecting() {
		selecting = false;
		selected = {};
	}
	function toggle(id: string) {
		if (selected[id]) {
			selected = Object.fromEntries(
				Object.entries(selected).filter(([key]) => key !== id)
			) as Record<string, true>;
		} else selected = { ...selected, [id]: true };
	}

	const convsStore = useConversationsStore();

	async function deleteSelected(keepChats: boolean) {
		const done: string[] = [];
		const failed: string[] = [];
		for (const id of selectedIds) {
			try {
				const response = await fetch(
					`${base}/api/v2/projects/${id}${keepChats ? "?keepChats=1" : ""}`,
					{
						method: "DELETE",
					}
				);
				if (!response.ok) throw new Error(String(response.status));
				done.push(id);
			} catch {
				failed.push(id);
			}
		}
		projectsDeleted(convsStore, done, keepChats);
		if (done.length > 0) {
			const gone = new Set(done);
			projects = projects.filter((project) => !gone.has(project.id));
			toasts?.pushMessage(m["select.projects.deleted"]({ count: done.length }));
		}
		selected = Object.fromEntries(failed.map((id) => [id, true as const]));
		if (failed.length > 0) {
			toasts?.pushMessage(m["select.projects.failed"]({ count: failed.length }), "error");
		} else {
			stopSelecting();
		}
	}

	const conversationTotal = $derived(
		projects.reduce((total, project) => total + project.conversationCount, 0)
	);

	onMount(async () => {
		try {
			const response = await fetch(`${base}/api/v2/projects`);
			if (!response.ok)
				throw new Error(m["projects.manager.error_status"]({ status: response.status }));
			projects = ((await response.json()) as { data: ProjectView[] }).data;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["projects.manager.load_failed"]();
		} finally {
			loading = false;
		}
	});
</script>

{#snippet strong(text: string)}<strong>{text}</strong>{/snippet}

{#if confirmingDelete}
	<BulkDeleteModal
		title={m["select.projects.delete_title"]({ count: selectedIds.length })}
		body={m["select.projects.delete_body"]({ count: selectedIds.length })}
		checkbox={m["projects.delete.keep_chats"]()}
		onclose={() => (confirmingDelete = false)}
		ondelete={deleteSelected}
	/>
{/if}

<div class={s.PAGE_FRAME}>
	<header class="flex flex-col gap-1">
		<h1 class={s.PAGE_TITLE}>{m["projects.manager.title"]()}</h1>
		<p class={s.SUBTITLE}>{m["projects.manager.subtitle"]()}</p>
	</header>

	<div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto">
		{#if failure}
			<p class="{s.ERROR} mb-4">{failure}</p>
		{/if}

		<div class="{s.STRIP} {projects.length > 0 ? s.STRIP_ACTIVE : s.STRIP_IDLE}">
			<div class="flex items-center gap-3">
				<div class={s.STRIP_TILE} class:grayscale={projects.length === 0}>
					<LucideFolderOpen class="size-5 text-accent" />
				</div>
				<div>
					<p class={s.STRIP_HEADLINE}>
						{m["projects.manager.count"]({ count: projects.length })}
					</p>
					<p class={s.STRIP_DETAIL}>
						{m["projects.manager.chats_in_them"]({ count: conversationTotal })}
					</p>
				</div>
			</div>
			<div class="flex items-center gap-2">
				{#if ownedProjects.length > 0 && !selecting}
					<button
						type="button"
						class={s.SECONDARY}
						data-testid="projects-select"
						onclick={() => (selecting = true)}
					>
						<LucideListChecks class="size-4" />
						{m["select.start"]()}
					</button>
				{/if}
				<!-- With no project the empty state below offers it, once. -->
				{#if projects.length > 0}
					<a href="{base}/projects/new" class={s.PRIMARY}>
						<LucidePlus class="size-4" />
						{m["projects.manager.new"]()}
					</a>
				{/if}
			</div>
		</div>

		{#if selecting}
			<div class="mt-4">
				<SelectionBar
					count={selectedIds.length}
					total={ownedProjects.length}
					onall={() =>
						(selected = Object.fromEntries(ownedProjects.map((p) => [p.id, true as const])))}
					onnone={() => (selected = {})}
					oncancel={stopSelecting}
				>
					<button
						type="button"
						class={s.SECONDARY}
						disabled={selectedIds.length === 0}
						data-testid="projects-bulk-delete"
						onclick={() => (confirmingDelete = true)}
					>
						<LucideTrash2 class="size-4" />
						{m["app.delete"]()}
					</button>
				</SelectionBar>
			</div>
		{/if}

		<div class={s.STACK}>
			{#if sk.visible}
				<SkeletonBusy region="projects" label={m["projects.manager.loading"]()}>
					<SkeletonCard count={3} />
				</SkeletonBusy>
			{:else if loading}
				<!-- inside the delay: nothing yet -->
			{:else if projects.length === 0}
				<div class={s.EMPTY}>
					<LucideFolderOpen class={s.EMPTY_ICON} />
					<p class={s.EMPTY_TITLE}>{m["projects.manager.empty.title"]()}</p>
					<p class={s.EMPTY_DETAIL}>{m["projects.manager.empty.detail"]()}</p>
					<a href="{base}/projects/new" class={s.PRIMARY}>
						<LucidePlus class="size-4" />
						{m["projects.manager.empty.create"]()}
					</a>
				</div>
			{:else}
				<div>
					<h2 class={s.SECTION_TITLE}>
						{m["projects.manager.list_heading"]({ count: projects.length })}
					</h2>
					<div class={s.GRID}>
						{#each projects as project (project.id)}
							<div class="relative">
								<!-- `block h-full`: inside the wrapper the link is no longer a grid item, so
								     it would render inline and its border would break around the body. -->
								<a
									href="{base}/projects/{project.id}"
									class="{s.card(
										project.conversationCount > 0
									)} block h-full text-left no-underline {selected[project.id]
										? 'border-accent!'
										: ''}"
									onclick={(event) => {
										if (!selecting) return;
										event.preventDefault();
										if (project.owned) toggle(project.id);
									}}
								>
									<div class="{s.CARD_BODY} {selecting && project.owned ? 'pr-12' : ''}">
										<div class="mb-3 min-w-0">
											<div class="mb-0.5 flex items-center gap-2">
												<LucideFolderOpen class="size-4 flex-shrink-0 text-ink-faint" />
												<h3 class={s.CARD_TITLE}>{project.name}</h3>
											</div>
											<p class={s.CARD_SUBTITLE}>
												{project.description || m["projects.manager.no_description"]()}
											</p>
										</div>
										<div class="flex flex-wrap items-center gap-2">
											<span class="{s.PILL} {s.PILL_TONES.busy}">
												<LucideMessageSquare class="size-3" />
												{project.conversationCount}
											</span>
											{#if knowledgeOn && project.knowledgeBaseIds.length > 0}
												<span class="text-xs text-ink-muted">
													{m["projects.manager.bases"]({ count: project.knowledgeBaseIds.length })}
												</span>
											{/if}
											{#if knowledgeOn && project.indexPastChats}
												<span class="{s.PILL} {s.PILL_TONES.good}"
													>{m["projects.manager.past_chats"]()}</span
												>
											{/if}
											{#if !project.owned}
												<span class="{s.PILL} {s.PILL_TONES.neutral}"
													>{m["projects.manager.shared_with_you"]()}</span
												>
											{/if}
										</div>
									</div>
								</a>
								{#if selecting && project.owned}
									<input
										type="checkbox"
										class="absolute top-3 right-3 size-4"
										checked={!!selected[project.id]}
										onchange={() => toggle(project.id)}
										aria-label={m["select.row"]({ title: project.name })}
										data-testid="projects-row-check"
									/>
								{/if}
							</div>
						{/each}
					</div>
				</div>
			{/if}

			<div class={s.TIPS}>
				<h4 class={s.TIPS_TITLE}>{m["projects.manager.tips.title"]()}</h4>
				<ul class={s.TIPS_LIST}>
					<li>{m["projects.manager.tips.instructions"]()}</li>
					<li>{m["projects.manager.tips.shared"]()}</li>
					<li>
						<Rich parts={m["projects.manager.tips.knowledge"].parts({})} tags={{ strong }} />
					</li>
					<li>{m["projects.manager.tips.delete"]()}</li>
				</ul>
			</div>
		</div>
	</div>
</div>
