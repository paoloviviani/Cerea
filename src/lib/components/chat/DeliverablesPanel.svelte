<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { formatDateTime, formatNumber } from "#lib/i18n/format.ts";
	import { onMount, untrack } from "svelte";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";

	import { sidePane } from "#lib/stores/sidePane.svelte.ts";
	import { exportConversation } from "#lib/stores/exportConversation.ts";
	import type { ArtifactKind, ArtifactRegistry } from "#lib/utils/artifacts.ts";
	import type { FileArtifactRegistry } from "#lib/utils/fileArtifacts.ts";
	import { dedupeDeliverablesByName, findFileVersionBySha } from "#lib/utils/fileArtifacts.ts";
	import { fileKindLabel } from "#lib/utils/filePreview.ts";
	import type { PaneItem } from "#lib/utils/paneItems.ts";
	import * as styles from "#lib/components/overlay/styles.ts";

	import SidePane from "./SidePane.svelte";
	import {
		agentSessionRemovals,
		markAgentSessionRemoved,
		removalKey,
	} from "#lib/stores/agentSessionRemovals.svelte.ts";
	import AgentSessionRow from "./AgentSessionRow.svelte";
	import BackgroundTaskRow from "./BackgroundTaskRow.svelte";
	import SubAgentRowItem from "./SubAgentRow.svelte";
	import type { SubAgentRow } from "#lib/utils/subAgents.ts";
	import BackgroundScheduleRow from "./BackgroundScheduleRow.svelte";
	import type { ChatAgentSession } from "#lib/utils/agentSessions.ts";
	import { agentSessionFinished, agentSessionGone } from "#lib/utils/agentSessionState.ts";
	import { codeAsks, isAskOf } from "#lib/stores/codeAsks.svelte.ts";
	import {
		codeDeviceList,
		isComputerRemoved,
		useCodeDevicePoll,
	} from "#lib/stores/codeDeviceList.svelte.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import {
		codeTreeCache,
		isCodeTreeFresh,
		loadDeviceTree,
		useCodeTreePoll,
	} from "#lib/stores/codeTreeCache.svelte.ts";
	import {
		archiveChatTask,
		archiveSubAgent,
		cancelChatTask,
		deleteChatTask,
		deleteSubAgent,
		listChatTasks,
	} from "#lib/backgroundTasksApi.ts";
	import { subAgentMarks } from "#lib/stores/subAgentMarks.svelte.ts";
	import { loading } from "#lib/stores/loading.ts";
	import { get } from "svelte/store";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import { listSchedules } from "#lib/codeApi.ts";
	import { taskIsLive } from "#lib/utils/backgroundWork.ts";
	import type { BackgroundTaskView } from "#lib/types/BackgroundTask.ts";
	import type { ScheduleView } from "#lib/types/Schedule.ts";

	import LucideLayoutDashboard from "~icons/lucide/layout-dashboard";
	import LucideFileText from "~icons/lucide/file-text";
	import { artifactIcon, fileIcon } from "#lib/utils/artifactIcons.ts";
	import LucideDownload from "~icons/lucide/download";
	import LucideExternalLink from "~icons/lucide/external-link";
	import LucideRefreshCw from "~icons/lucide/refresh-cw";

	// How long produced files are kept (Administration → Storage), 0 when they never expire.
	const retentionDays = $derived(
		(page.data as { fileRetentionDays?: number }).fileRetentionDays ?? 90
	);

	/**
	 * Everything this conversation produced, in the side pane — the one slot
	 * beside the chat, so the list coexists with the conversation rather than
	 * replacing it (a route) or covering it (a dialog). Also the chat export's
	 * new home: the toolbar button became the menu button that opens this
	 * pane, and the same store-driven action runs from here.
	 *
	 * One ordered list, in conversation order: real artifacts (the
	 * `<artifact>`-tag kind), persisted `execute_code` files, and Trackio
	 * dashboards. The order comes from `collectPaneItems` via the `items`
	 * prop, so this view agrees with the pane nav about what exists and what
	 * comes next. The persisted-files fetch still runs: it supplies the
	 * size/timestamp/sha behind each file row's Download link.
	 *
	 * Conversation-scoped by construction: the store keys rows by
	 * conversationId (no cross-conversation index exists), so this lists the
	 * open chat's files — persistent across reloads and devices for the
	 * retention period, not across conversations.
	 *
	 * Rows open the artifact in the panel (registry entry with versions and
	 * preview) rather than a bare new-tab open, so the same thing is never
	 * shown twice: this list and the pane nav are two doors into the same
	 * artifact view. The download stays per file row. A file row with no
	 * store entry yet (bytes uploaded but the outcome never recorded) opens
	 * the file-artifact view without a Download link.
	 */
	interface Props {
		fileRegistry?: FileArtifactRegistry;
		/** The conversation's text artifacts, for the kind badge and icon. */
		registry?: ArtifactRegistry;
		/**
		 * The conversation-ordered list to render. Undefined keeps the legacy
		 * files-only list (no caller passes pane items yet, e.g. in tests).
		 */
		items?: PaneItem[];
		/** The coding-agent sessions this chat started or prompted: part of its Background work. */
		agentSessions?: ChatAgentSession[];
		/** The sub-agents on the visible message path, newest first (`collectSubAgents`). */
		subAgents?: SubAgentRow[];
		/** Sends a message as the user (Resume asks the assistant to continue a task); false when it cannot now. */
		onsend?: (text: string) => boolean;
	}

	let {
		fileRegistry,
		registry,
		items,
		agentSessions: allAgentSessions = [],
		subAgents: allSubAgents = [],
		onsend,
	}: Props = $props();
	// A session archived or deleted from here (or just now, anywhere in this browser) leaves the
	// section, as it leaves the /code list.
	let keptSessions = $derived(
		allAgentSessions.filter((s) => !agentSessionRemovals[removalKey(s.deviceId, s.sessionId)])
	);
	let sessionsLive = $derived(page.data.codeAgentsEnabled === true && !codeReauth.required);
	// Nothing is left to do with a session whose computer was removed.
	let listedSessions = $derived(
		sessionsLive ? keptSessions.filter((s) => !isComputerRemoved(s.deviceId)) : keptSessions
	);
	/** The session whose Archive or Delete question is open: it stays where it is, as moving the
	 * row would close the question. */
	let asking = $state<{ key: string; completed: boolean } | null>(null);
	// Only a finished one goes under Completed: one that works, waits, failed or whose state is not
	// known stays in view.
	function sessionCompleted(s: ChatAgentSession): boolean {
		if (asking?.key === removalKey(s.deviceId, s.sessionId)) return asking.completed;
		if (!sessionsLive || codeAsks.items.some((a) => isAskOf(a, s.deviceId, s.sessionId))) {
			return false;
		}
		const device = codeDeviceList.devices.find((d) => d.id === s.deviceId);
		return agentSessionFinished(device, codeTreeCache.trees[s.deviceId], s.sessionId);
	}
	let completedSessions = $derived(listedSessions.filter(sessionCompleted));
	let agentSessions = $derived(listedSessions.filter((s) => !completedSessions.includes(s)));

	// One moved to the background is already a row of Background work.
	let listedSubAgents = $derived(
		allSubAgents.filter((s) => s.phase !== "background" && !subAgentMarks.isDeleted(s.uuid))
	);
	let keptSubAgents = $derived(listedSubAgents.filter((s) => !subAgentMarks.isArchived(s.uuid)));
	// Only what is done goes under Completed: one that failed, was stopped or waits stays in view.
	let subAgents = $derived(keptSubAgents.filter((s) => s.phase !== "done"));
	let completedSubAgents = $derived(keptSubAgents.filter((s) => s.phase === "done"));
	let archivedSubAgents = $derived(listedSubAgents.filter((s) => subAgentMarks.isArchived(s.uuid)));

	// Background work (ADR 0143): the chat's background tasks and schedules, read while the pane is
	// open on this list, and again every few seconds while one task is working.
	let allTasks = $state<BackgroundTaskView[]>([]);
	let tasks = $derived(allTasks.filter((task) => !task.archived && task.state !== "done"));
	let completedTasks = $derived(allTasks.filter((task) => !task.archived && task.state === "done"));
	let archivedTasks = $derived(allTasks.filter((task) => task.archived));
	let archivedCount = $derived(archivedSubAgents.length + archivedTasks.length);
	let archivedOpen = $state(false);
	let completedCount = $derived(
		completedSubAgents.length + completedTasks.length + completedSessions.length
	);
	let completedOpen = $state(false);
	let archiveError = $state<string | null>(null);
	let schedules = $state<ScheduleView[]>([]);
	let backgroundFailed = $state(false);
	let nothingLoaded = $derived(
		backgroundFailed && tasks.length === 0 && completedTasks.length === 0
	);
	let cancelling = $state<Record<string, boolean>>({});
	let cancelError = $state(false);
	const BACKGROUND_POLL_MS = 4_000;

	async function loadTasks(id: string): Promise<void> {
		try {
			const next = await listChatTasks(id);
			// A different chat opened while this was loading: its list is not this one's.
			if (id === conversationId) allTasks = next;
			backgroundFailed = false;
		} catch {
			backgroundFailed = true;
		}
	}

	async function loadSchedules(id: string): Promise<void> {
		try {
			const { schedules: all } = await listSchedules();
			if (id !== conversationId) return;
			schedules = all.filter(
				(row) =>
					row.kind === "chat" &&
					(row.target.conversationId === id || row.target.dedicatedConversationId === id)
			);
		} catch {
			// Schedules are an extra here: no list (a sign-in that is too old, no access) is no rows.
			schedules = [];
		}
	}

	async function cancelTask(task: BackgroundTaskView): Promise<void> {
		if (!conversationId) return;
		cancelling[task.id] = true;
		cancelError = false;
		try {
			await cancelChatTask(conversationId, task.id);
		} catch {
			cancelError = true;
		}
		cancelling[task.id] = false;
		await loadTasks(conversationId);
	}

	/** Archive or bring back a helper or a task; what went wrong is said in the panel. */
	async function archive(change: Promise<"ok" | "busy">, done: () => void): Promise<void> {
		archiveError = null;
		try {
			if ((await change) === "ok") done();
			else archiveError = m["chat.entries.busy"]();
		} catch {
			archiveError = m["chat.entries.archive_failed"]();
		}
	}

	/** Delete one; the dialog shows what a rejection says. */
	async function remove(change: Promise<"ok" | "busy">): Promise<void> {
		let result: "ok" | "busy";
		try {
			result = await change;
		} catch {
			throw new Error(m["chat.entries.delete_failed"]());
		}
		if (result === "busy") throw new Error(m["chat.entries.busy"]());
	}

	function archiveHelper(uuid: string, archived: boolean): void {
		if (!conversationId) return;
		void archive(archiveSubAgent(conversationId, uuid, archived), () =>
			subAgentMarks.markArchived(uuid, archived)
		);
	}

	async function deleteHelper(uuid: string): Promise<void> {
		if (!conversationId) return;
		await remove(deleteSubAgent(conversationId, uuid));
		subAgentMarks.markDeleted(uuid);
	}

	function archiveTask(task: BackgroundTaskView, archived: boolean): void {
		if (!conversationId) return;
		const id = conversationId;
		void archive(archiveChatTask(id, task.id, archived), () => void loadTasks(id));
	}

	async function deleteTask(task: BackgroundTaskView): Promise<void> {
		if (!conversationId) return;
		await remove(deleteChatTask(conversationId, task.id));
		allTasks = allTasks.filter((row) => row.id !== task.id);
		if (task.movedFrom) subAgentMarks.markDeleted(task.movedFrom);
	}

	function resumeTask(task: BackgroundTaskView): void {
		if (onsend?.(m["chat.background.resume_message"]({ title: task.title }))) sidePane.close();
	}

	/** A closed-by-default part at the end of the panel. */
	interface FoldedGroup {
		name: "completed" | "archived";
		label: string;
		toggle: string;
		open: boolean;
		ontoggle: () => void;
		helpers: SubAgentRow[];
		tasks: BackgroundTaskView[];
		sessions: ChatAgentSession[];
	}

	interface DeliverableFile {
		name: string;
		mime: string;
		size: number;
		sha256: string;
		createdAt: string;
		latestAt?: string;
	}

	let conversationId = $derived(page.params?.id);

	type LoadState = "idle" | "loading" | "ready" | "failed";
	let loadState = $state<LoadState>("idle");
	let files = $state<DeliverableFile[]>([]);
	let loadError = $state<string | null>(null);

	/** Unified mode renders `items`; without it the panel lists files only. */
	let unified = $derived(items !== undefined);
	let paneList = $derived(items ?? []);
	let fileByName = $derived(new Map(files.map((file) => [file.name, file])));
	let headerCount = $derived(unified ? paneList.length : files.length);
	// No "0" over a list that holds only helpers or agent sessions.
	let showCount = $derived(
		(unified || loadState === "ready") &&
			(headerCount > 0 || (keptSubAgents.length === 0 && listedSessions.length === 0))
	);
	let hasFileRows = $derived(paneList.some((item) => item.kind === "file"));

	async function load(id: string): Promise<void> {
		loadState = "loading";
		loadError = null;
		try {
			const res = await fetch(`${base}/conversation/${id}/code-execution/output`);
			if (!res.ok) throw new Error(m["chat.deliverables.list_failed"]({ status: res.status }));
			const data = (await res.json()) as { files?: DeliverableFile[] };
			// One row per filename (newest wins): older versions live in the
			// file artifact's own history, not as duplicate rows.
			files = dedupeDeliverablesByName(Array.isArray(data.files) ? data.files : []);
			loadState = "ready";
		} catch (err) {
			loadError = err instanceof Error ? err.message : m["chat.deliverables.load_failed"]();
			loadState = "failed";
		}
	}

	function refresh() {
		if (conversationId) void load(conversationId);
	}

	// Load on mount (tests render it already open) and whenever the pane opens
	// onto this view afterwards — files uploaded mid-conversation appear.
	onMount(refresh);
	$effect(() => {
		if (sidePane.open && sidePane.view === "library" && conversationId) {
			const id = conversationId;
			// A fresh conversation switch resets the pane, so a re-open always
			// re-reads rather than showing the previous chat's list.
			void load(id);
		}
	});

	// Another chat starts with both parts closed; coming back from a transcript keeps them.
	$effect(() => {
		void conversationId;
		completedOpen = false;
		archivedOpen = false;
	});

	$effect(() => {
		if (!(sidePane.open && sidePane.view === "library" && conversationId)) return;
		const id = conversationId;
		archiveError = null;
		void loadTasks(id);
		void loadSchedules(id);
		const timer = setInterval(() => {
			if (allTasks.some((task) => taskIsLive(task.state))) void loadTasks(id);
		}, BACKGROUND_POLL_MS);
		return () => clearInterval(timer);
	});

	// A folded session has no row to keep its state current: while the list is open the panel reads
	// the computers of its sessions, so one that starts working or waits comes back into view.
	let sessionComputers = $derived(
		sessionsLive && sidePane.open && sidePane.view === "library"
			? [...new Set(listedSessions.map((s) => s.deviceId))]
					.filter((id) => codeDeviceList.devices.some((d) => d.id === id && d.online))
					.sort()
					.join(" ")
			: ""
	);
	// Also for those left out: a newer list may hold their computer.
	let watchSessions = $derived(
		sessionsLive && sidePane.open && sidePane.view === "library" && keptSessions.length > 0
	);
	$effect(() => {
		if (!watchSessions) return;
		return untrack(() => useCodeDevicePoll());
	});
	$effect(() => {
		if (!sessionComputers) return;
		const ids = sessionComputers.split(" ");
		return untrack(() => {
			for (const id of ids) if (!isCodeTreeFresh(id)) void loadDeviceTree(id);
			return useCodeTreePoll(() => ids);
		});
	});

	// A folded session has no row to notice that it was deleted elsewhere. Its computer had listed it,
	// so a whole list without it says so: it goes now, rather than come back into view first.
	const wasFolded = new Set<string>();
	$effect(() => {
		for (const s of completedSessions) wasFolded.add(removalKey(s.deviceId, s.sessionId));
		for (const { deviceId, sessionId } of agentSessions) {
			if (!wasFolded.has(removalKey(deviceId, sessionId))) continue;
			const device = codeDeviceList.devices.find((d) => d.id === deviceId);
			const tree = codeTreeCache.trees[deviceId];
			if (agentSessionGone(device, tree, codeTreeCache.fetchedAt[deviceId], sessionId, 0)) {
				markAgentSessionRemoved(deviceId, sessionId, "gone");
			}
		}
	});

	// Read the tasks again when a turn starts or ends: the assistant may have changed them
	// (`helpers`). Opening the panel is the effect above.
	let readAtLoading = get(loading);
	$effect(() => {
		if ($loading === readAtLoading) return;
		readAtLoading = $loading;
		untrack(() => {
			if (sidePane.open && sidePane.view === "library" && conversationId) {
				void loadTasks(conversationId);
			}
		});
	});

	function downloadUrl(sha256: string): string {
		return `${base}/conversation/${conversationId}/code-execution/output/${sha256}`;
	}

	/**
	 * Where a file row opens: the file artifact at this row's version
	 * (following latest when it already is), or null when the row has no
	 * registry entry.
	 */
	function artifactTarget(file: DeliverableFile): { name: string; version: number | null } | null {
		if (!fileRegistry) return null;
		const found = findFileVersionBySha(fileRegistry, file.sha256);
		if (!found) return null;
		const total = fileRegistry.artifacts.get(found.name)?.versions.length ?? found.version;
		return { name: found.name, version: found.version >= total ? null : found.version };
	}

	const ARTIFACT_KIND_LABELS: Record<ArtifactKind, () => string> = {
		html: m["chat.artifact.kind.html"],
		react: m["chat.artifact.kind.react"],
		svg: m["chat.artifact.kind.svg"],
		markdown: m["chat.artifact.kind.markdown"],
		mermaid: m["chat.artifact.kind.mermaid"],
		slides: m["chat.artifact.kind.slides"],
		table: m["chat.artifact.kind.table"],
		code: m["chat.artifact.kind.code"],
	};

	function latestArtifactVersion(identifier: string) {
		const artifact = registry?.artifacts.get(identifier);
		return artifact?.versions[artifact.versions.length - 1];
	}

	/** The kind badge on an artifact row: the latest version's kind. */
	function artifactBadge(identifier: string): string {
		const latest = latestArtifactVersion(identifier);
		if (!latest) return m["chat.deliverables.artifact"]();
		if (latest.type === "code" && latest.language)
			return m["chat.artifact.card.code_lang"]({ language: latest.language });
		return ARTIFACT_KIND_LABELS[latest.type]();
	}

	function paneKey(item: PaneItem): string {
		if (item.kind === "artifact") return `artifact:${item.identifier}`;
		if (item.kind === "file") return `file:${item.name}`;
		return `trackio:${item.url}`;
	}

	/** Single-sourced in filePreview, shared with the inline file artifact card. */
	function kindLabel(file: DeliverableFile): string {
		return fileKindLabel(file.name, file.mime);
	}

	function formatSize(bytes: number): string {
		const tenth = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
		if (bytes < 1024) return m["chat.deliverables.size_b"]({ value: formatNumber(bytes) });
		if (bytes < 1024 * 1024) {
			return m["chat.deliverables.size_kb"]({ value: formatNumber(bytes / 1024, tenth) });
		}
		return m["chat.deliverables.size_mb"]({ value: formatNumber(bytes / (1024 * 1024), tenth) });
	}

	function formatWhen(iso: string): string {
		const date = new Date(iso);
		if (Number.isNaN(date.getTime())) return iso;
		return formatDateTime(date, {
			month: "short",
			day: "numeric",
			hour: "2-digit",
			minute: "2-digit",
		});
	}

	// The choice lives for this visit to the panel only: each save asks again.
	let saveFormat = $state<"markdown" | "json">("markdown");
	let saveWithTools = $state(true);
</script>

{#if sidePane.open && sidePane.view === "library"}
	<SidePane label={m["chat.deliverables.panel_label"]()} title={m["chat.deliverables.title"]()}>
		{#snippet actions()}
			{#if showCount}
				<span class="flex-none rounded-sm bg-sunken px-1 py-px font-mono text-xs text-ink-muted">
					{headerCount}
				</span>
			{/if}
			<button
				type="button"
				class="btn rounded-md p-1.5 text-xs text-ink-muted hover:bg-sunken hover:text-ink"
				title={m["chat.deliverables.reload_title"]()}
				aria-label={m["chat.deliverables.reload_label"]()}
				disabled={loadState === "loading"}
				onclick={refresh}
			>
				<LucideRefreshCw />
			</button>
		{/snippet}
		{#snippet children()}
			<div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto bg-surface p-4">
				{#snippet fileRow(file: DeliverableFile)}
					{@const target = artifactTarget(file)}
					{@const FileIcon = fileIcon(file.name)}
					<li
						class="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs"
					>
						<FileIcon class="size-3.5 shrink-0 text-ink-faint" />
						<span class="min-w-0 flex-1">
							<span class="block truncate font-mono text-ink" title={file.name}>
								{file.name}
							</span>
							<span class="block truncate text-ink-muted">
								{kindLabel(file)} · {formatSize(file.size)} ·
								<time datetime={file.createdAt} title={file.createdAt}>
									{formatWhen(file.createdAt)}
								</time>
							</span>
						</span>
						{#if target}
							<button
								type="button"
								class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
								aria-label={m["chat.deliverables.open_in_panel"]({ name: file.name })}
								title={m["chat.deliverables.open_in_panel"]({ name: file.name })}
								onclick={() => sidePane.openArtifact(target.name, target.version)}
							>
								<LucideExternalLink class="size-3.5" />
								{m["chat.deliverables.open"]()}
							</button>
						{:else}
							<a
								href={downloadUrl(file.sha256)}
								target="_blank"
								rel="noopener"
								class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
								aria-label={m["chat.deliverables.open_named"]({ name: file.name })}
								title={m["chat.deliverables.open_named"]({ name: file.name })}
							>
								<LucideExternalLink class="size-3.5" />
								{m["chat.deliverables.open"]()}
							</a>
						{/if}
						<a
							href={downloadUrl(file.sha256)}
							download={file.name}
							class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
							aria-label={m["chat.deliverables.download_named"]({ name: file.name })}
							title={m["chat.deliverables.download_named"]({ name: file.name })}
						>
							<LucideDownload class="size-3.5" />
							{m["chat.deliverables.download"]()}
						</a>
					</li>
				{/snippet}

				{#snippet sessionRow(session: ChatAgentSession, completed: boolean)}
					<AgentSessionRow
						{session}
						onasking={(open) => {
							const key = removalKey(session.deviceId, session.sessionId);
							if (open) asking = { key, completed };
							else if (asking?.key === key) asking = null;
						}}
					/>
				{/snippet}

				<!-- Completed and Archived: closed until clicked. An archived task has no Resume. -->
				{#snippet foldedEntries(group: FoldedGroup)}
					<section class="mt-6" aria-label={group.label}>
						<button
							type="button"
							class="flex items-center gap-1 text-xs text-ink-muted hover:text-ink"
							aria-expanded={group.open}
							data-testid="{group.name}-toggle"
							onclick={group.ontoggle}
						>
							<LucideChevronRight
								class="size-3.5 transition-transform duration-200 {group.open ? 'rotate-90' : ''}"
							/>
							{group.toggle}
						</button>
						{#if group.open}
							<ul class="mt-2 space-y-2" data-testid="{group.name}-entries">
								{#each group.helpers as subAgent (subAgent.uuid)}
									<SubAgentRowItem
										{subAgent}
										archived={group.name === "archived"}
										onopen={(uuid) => sidePane.openSubAgent(uuid)}
										onarchive={archiveHelper}
										ondelete={deleteHelper}
									/>
								{/each}
								{#each group.tasks as task (task.id)}
									<BackgroundTaskRow
										{task}
										onopen={(row) => sidePane.openBackgroundTask(row.id)}
										onresume={group.name === "completed" && onsend ? resumeTask : undefined}
										oncancel={cancelTask}
										onarchive={archiveTask}
										ondelete={deleteTask}
									/>
								{/each}
								{#each group.sessions as session (`${session.deviceId}:${session.sessionId}`)}
									{@render sessionRow(session, true)}
								{/each}
							</ul>
						{/if}
					</section>
				{/snippet}

				{#if unified}
					{@const list = paneList}
					{#if list.length === 0 && loadState === "loading"}
						<p class="py-8 text-center text-sm text-ink-muted">
							{m["chat.deliverables.loading"]()}
						</p>
					{:else if list.length === 0 && loadState === "failed"}
						<div class={styles.EMPTY}>
							<LucideFileText class={styles.EMPTY_ICON} />
							<p class={styles.EMPTY_TITLE}>{m["chat.deliverables.couldnt_load"]()}</p>
							<p class={styles.EMPTY_DETAIL}>{loadError}</p>
							<button type="button" class={styles.PRIMARY} onclick={refresh}>
								<LucideRefreshCw />
								{m["chat.deliverables.try_again"]()}
							</button>
						</div>
					{:else if list.length === 0 && files.length > 0}
						<!-- No pane entries but stored files exist: keep the files visible. -->
						<p class="{styles.SECTION_TITLE} flex items-center gap-1.5">
							{m["chat.deliverables.from_chat"]()}
							{#if retentionDays > 0}<span class="font-normal"
									>{m["chat.deliverables.kept"]({ days: retentionDays })}</span
								>{/if}
						</p>
						<ul class="space-y-2">
							{#each files as file (file.sha256)}
								{@render fileRow(file)}
							{/each}
						</ul>
					{:else if list.length === 0 && (listedSessions.length > 0 || keptSubAgents.length > 0)}
						<!-- Only helpers or agent sessions: the sections below are the content. -->
					{:else if list.length === 0}
						<div class={styles.EMPTY}>
							<LucideFileText class={styles.EMPTY_ICON} />
							<p class={styles.EMPTY_TITLE}>{m["chat.deliverables.empty"]()}</p>
							<p class={styles.EMPTY_DETAIL}>
								{m["chat.deliverables.empty_detail_unified"]()}
								{#if retentionDays > 0}{m["chat.deliverables.kept_note"]({
										days: retentionDays,
									})}{/if}
							</p>
						</div>
					{:else}
						<p class={styles.SECTION_TITLE}>{m["chat.deliverables.in_chat"]()}</p>
						{#if hasFileRows && retentionDays > 0}
							<p class="mb-3 text-xs text-ink-muted">
								{m["chat.deliverables.kept_note"]({ days: retentionDays })}
							</p>
						{/if}
						<ul class="space-y-2">
							{#each list as item (paneKey(item))}
								{#if item.kind === "artifact"}
									{@const Icon = artifactIcon(
										latestArtifactVersion(item.identifier)?.type ?? "markdown"
									)}
									<li
										class="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs"
									>
										<Icon class="size-3.5 shrink-0 text-ink-faint" />
										<span class="min-w-0 flex-1">
											<span class="block truncate font-medium text-ink" title={item.label}>
												{item.label}
											</span>
											<span class="mt-0.5 block truncate">
												<span class="{styles.PILL} {styles.PILL_TONES.neutral}">
													{artifactBadge(item.identifier)}
												</span>
											</span>
										</span>
										<button
											type="button"
											class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
											aria-label={m["chat.deliverables.open_in_panel"]({ name: item.label })}
											title={m["chat.deliverables.open_in_panel"]({ name: item.label })}
											onclick={() => sidePane.openArtifact(item.identifier, null)}
										>
											<LucideExternalLink class="size-3.5" />
											{m["chat.deliverables.open"]()}
										</button>
									</li>
								{:else if item.kind === "trackio"}
									<li
										class="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs"
									>
										<LucideLayoutDashboard class="size-3.5 shrink-0 text-ink-faint" />
										<span class="min-w-0 flex-1">
											<span class="block truncate font-medium text-ink" title={item.label}>
												{item.label}
											</span>
											<span class="mt-0.5 block truncate">
												<span class="{styles.PILL} {styles.PILL_TONES.neutral}">
													{m["chat.deliverables.dashboard"]()}
												</span>
											</span>
										</span>
										<button
											type="button"
											class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
											aria-label={m["chat.deliverables.open_in_panel"]({ name: item.label })}
											title={m["chat.deliverables.open_in_panel"]({ name: item.label })}
											onclick={() => sidePane.openTrackio(item.url, item.label)}
										>
											<LucideExternalLink class="size-3.5" />
											{m["chat.deliverables.open"]()}
										</button>
									</li>
								{:else}
									{@const stored = fileByName.get(item.name)}
									{#if stored}
										{@render fileRow(stored)}
									{:else}
										{@const FileIcon = fileIcon(item.name)}
										<li
											class="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-xs"
										>
											<FileIcon class="size-3.5 shrink-0 text-ink-faint" />
											<span class="min-w-0 flex-1">
												<span class="block truncate font-mono text-ink" title={item.name}>
													{item.name}
												</span>
												<span class="mt-0.5 block truncate">
													<span class="{styles.PILL} {styles.PILL_TONES.neutral}">
														{m["chat.deliverables.file"]()}
													</span>
												</span>
											</span>
											<button
												type="button"
												class="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-accent hover:bg-accent-subtle"
												aria-label={m["chat.deliverables.open_in_panel"]({ name: item.name })}
												title={m["chat.deliverables.open_in_panel"]({ name: item.name })}
												onclick={() => sidePane.openArtifact(item.name, null)}
											>
												<LucideExternalLink class="size-3.5" />
												{m["chat.deliverables.open"]()}
											</button>
										</li>
									{/if}
								{/if}
							{/each}
						</ul>
					{/if}
				{:else if loadState === "loading" && files.length === 0}
					<p class="py-8 text-center text-sm text-ink-muted">{m["chat.deliverables.loading"]()}</p>
				{:else if loadState === "failed" && files.length === 0}
					<div class={styles.EMPTY}>
						<LucideFileText class={styles.EMPTY_ICON} />
						<p class={styles.EMPTY_TITLE}>{m["chat.deliverables.couldnt_load"]()}</p>
						<p class={styles.EMPTY_DETAIL}>{loadError}</p>
						<button type="button" class={styles.PRIMARY} onclick={refresh}>
							<LucideRefreshCw />
							{m["chat.deliverables.try_again"]()}
						</button>
					</div>
				{:else if files.length === 0}
					<div class={styles.EMPTY}>
						<LucideFileText class={styles.EMPTY_ICON} />
						<p class={styles.EMPTY_TITLE}>{m["chat.deliverables.empty"]()}</p>
						<p class={styles.EMPTY_DETAIL}>
							{m["chat.deliverables.empty_detail"]()}
							{#if retentionDays > 0}{m["chat.deliverables.kept_note"]({
									days: retentionDays,
								})}{/if}
						</p>
					</div>
				{:else}
					<p class="{styles.SECTION_TITLE} flex items-center gap-1.5">
						{m["chat.deliverables.from_chat"]()}
						{#if retentionDays > 0}<span class="font-normal"
								>{m["chat.deliverables.kept"]({ days: retentionDays })}</span
							>{/if}
					</p>
					<ul class="space-y-2">
						{#each files as file (file.sha256)}
							{@render fileRow(file)}
						{/each}
					</ul>
				{/if}

				{#if unified && subAgents.length > 0}
					<section class="mt-6" aria-label={m["chat.helpers.heading"]()}>
						<p class={styles.SECTION_TITLE} data-testid="helpers-heading">
							{m["chat.helpers.heading"]()}
						</p>
						<ul class="space-y-2">
							{#each subAgents as subAgent (subAgent.uuid)}
								<SubAgentRowItem
									{subAgent}
									onopen={(uuid) => sidePane.openSubAgent(uuid)}
									onarchive={archiveHelper}
									ondelete={deleteHelper}
								/>
							{/each}
						</ul>
					</section>
				{/if}

				{#if unified && (tasks.length > 0 || agentSessions.length > 0 || schedules.length > 0 || nothingLoaded)}
					<section class="mt-6" aria-label={m["chat.background.heading"]()}>
						<p class={styles.SECTION_TITLE} data-testid="background-work-heading">
							{m["chat.background.heading"]()}
						</p>
						{#if nothingLoaded}
							<p class="mb-2 text-xs text-ink-muted" data-testid="background-work-failed">
								{m["chat.background.load_failed"]()}
							</p>
						{/if}
						{#if cancelError}
							<p class="mb-2 text-xs text-danger" role="alert">
								{m["chat.background.cancel_failed"]()}
							</p>
						{/if}
						<ul class="space-y-2">
							{#each tasks as task (task.id)}
								<BackgroundTaskRow
									{task}
									busy={cancelling[task.id] === true}
									onopen={(row) => sidePane.openBackgroundTask(row.id)}
									onresume={onsend ? resumeTask : undefined}
									oncancel={cancelTask}
									onarchive={archiveTask}
									ondelete={deleteTask}
								/>
							{/each}
							{#each agentSessions as session (`${session.deviceId}:${session.sessionId}`)}
								{@render sessionRow(session, false)}
							{/each}
							{#each schedules as schedule (schedule.id)}
								<BackgroundScheduleRow {schedule} />
							{/each}
						</ul>
					</section>
				{/if}

				{#if unified && archiveError}
					<p class="mt-4 text-xs text-danger" role="alert">{archiveError}</p>
				{/if}
				{#if unified && completedCount > 0}
					{@render foldedEntries({
						name: "completed",
						label: m["chat.entries.completed_label"](),
						toggle: m["chat.entries.completed"]({ count: completedCount }),
						open: completedOpen,
						ontoggle: () => (completedOpen = !completedOpen),
						helpers: completedSubAgents,
						tasks: completedTasks,
						sessions: completedSessions,
					})}
				{/if}
				{#if unified && archivedCount > 0}
					{@render foldedEntries({
						name: "archived",
						label: m["chat.list.tab.archived"](),
						toggle: m["chat.entries.archived"]({ count: archivedCount }),
						open: archivedOpen,
						ontoggle: () => (archivedOpen = !archivedOpen),
						helpers: archivedSubAgents,
						tasks: archivedTasks,
						sessions: [],
					})}
				{/if}

				<div class="mt-6 border-t border-line pt-4">
					<p class={styles.SECTION_TITLE}>{m["chat.deliverables.save_heading"]()}</p>
					<p class="mb-3 text-xs text-ink-muted">
						{m["chat.deliverables.save_hint"]()}
					</p>
					<fieldset class="mb-3 flex gap-4 text-sm text-ink">
						<legend class="sr-only">{m["chat.deliverables.save_format"]()}</legend>
						<label class="flex items-center gap-1.5">
							<input type="radio" name="save-format" value="markdown" bind:group={saveFormat} />
							{m["chat.deliverables.save_format_markdown"]()}
						</label>
						<label class="flex items-center gap-1.5">
							<input type="radio" name="save-format" value="json" bind:group={saveFormat} />
							{m["chat.deliverables.save_format_json"]()}
						</label>
					</fieldset>
					<label class="mb-3 flex items-center gap-2 text-sm text-ink">
						<input type="checkbox" bind:checked={saveWithTools} />
						{m["chat.deliverables.save_with_tools"]()}
					</label>
					<button
						type="button"
						class={styles.SECONDARY}
						disabled={!$exportConversation.canExport || $exportConversation.loading}
						aria-label={saveFormat === "json"
							? m["chat.deliverables.save_label_json"]()
							: m["chat.deliverables.save_label"]()}
						title={saveFormat === "json"
							? m["chat.deliverables.save_label_json"]()
							: m["chat.deliverables.save_label"]()}
						onclick={() =>
							$exportConversation.run({ format: saveFormat, includeToolCalls: saveWithTools })}
					>
						<LucideDownload />
						{m["chat.deliverables.save_heading"]()}
					</button>
				</div>
			</div>
		{/snippet}
	</SidePane>
{/if}
