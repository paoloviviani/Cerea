<!--
	The /code explorer (ADR 0090, F1): the workspace's files, read-only,
	served by galopin from inside the workspace directory. A tree with git
	badges; picking a file opens it in place (a back link returns to the
	tree), as text in a read-only CodeMirror view with "Load more" past
	1 MiB, as a raster image (SVG stays a text view; anything over the
	8 MB image cap gets a message, not a viewer), or as a note for
	binaries. Refreshed by hand and at every turn boundary, when an agent
	may have written.

	When the machine allows saving (`writable`), a text file can be edited in
	place (CodeFileViewer): each save carries the revision the file was read
	at, so a change on disk since then (an agent's edit) is a conflict to
	resolve, never silently overwritten. Leaving the file, the pane or the page
	with unsaved edits asks first; a refresh keeps the edits and re-reads only
	the tree.

	ADR 0135: quick open (Ctrl/Cmd-P) and search in files (Ctrl/Cmd-Shift-F)
	over the files pane (CodeFileSearch), and live refresh: while the pane is
	visible the galopin tells Cerea what changed under the folders in view and
	under the open file (`files.watch`), so the tree and the file follow the
	agent without a poll. A file the person has edited and that changed on
	disk meanwhile is a question (keep mine / load theirs), never a silent
	overwrite either way.

	ADR 0135 part 4: several files are open at once, as tabs (CodeFileTabs;
	a compact switcher on a phone). The tab being shown keeps its state in the
	variables below (`open`, `file`, `text`, `dirty`, ...); leaving it (another
	tab, the tree, the git panel) stores that state, unsaved text included, in
	its record, and showing it again restores it (the editor starts on the
	unsaved text). The records live in `stores/codeFileTabs`, so a switch to
	the chat and back keeps them. The live-refresh and conflict rules above
	apply per tab: the watch covers every open file's folder, a clean tab that
	changed on disk is read again when it is shown, a tab with unsaved edits
	that changed gets the keep-mine / load-theirs question. Closing a tab with
	unsaved edits asks in the page (save, don't save, keep editing). The
	Changes button swaps the pane for CodeGitPanel; the files stay mounted
	underneath.
-->
<script lang="ts">
	import { m } from "$lib/paraglide/messages";
	import { onDestroy, untrack } from "svelte";
	import { beforeNavigate } from "$app/navigation";
	import { sidePane } from "$lib/stores/sidePane.svelte";
	import IconRenew from "~icons/carbon/renew";
	import IconSearch from "~icons/carbon/search";
	import IconUpload from "~icons/carbon/upload";
	import IconDownload from "~icons/carbon/download";
	import IconFolderAdd from "~icons/carbon/folder-add";
	import IconZip from "~icons/carbon/zip";
	import { UPLOAD_MAX_FILE_BYTES } from "$lib/constants/transfer";
	import { formatNumber } from "$lib/i18n/format";
	import {
		batchProblem,
		dirOf,
		itemsFromDrop,
		itemsFromFiles,
		joinPath,
		overFileLimit,
		type UploadItem,
	} from "$lib/utils/codeUpload";
	import IconArrowLeft from "~icons/carbon/arrow-left";
	import IconLocked from "~icons/carbon/locked";
	import CodeFileTree from "./CodeFileTree.svelte";
	import CodeFileViewer, { type SaveOutcome } from "./CodeFileViewer.svelte";
	import CodeFileSearch, { type SearchMode } from "./CodeFileSearch.svelte";
	import CodeFileTabs from "./CodeFileTabs.svelte";
	import CodeGitPanel from "./CodeGitPanel.svelte";
	import IconBranch from "~icons/carbon/branch";
	import { recallTabs, rememberTabs, tabsKey, type FileTab } from "$lib/stores/codeFileTabs";
	import { watchWorkspaceFiles } from "$lib/utils/codeFileWatch";
	import {
		CodeApiError,
		FileConflictError,
		listWorkspaceFiles,
		readWorkspaceFile,
		statWorkspaceFile,
		workspaceFileRawUrl,
		workspaceFileStatus,
		uploadWorkspaceFile,
		workspaceFileDownloadUrl,
		workspaceFileZipUrl,
		writeWorkspaceFile,
	} from "$lib/codeApi";
	import type { FileEntry, FilesReadResult } from "$lib/types/machineProtocol";
	import { gitBadges, humanSize, type FileSaveBlock, type GitBadge } from "$lib/utils/codeFiles";
	import { isInlineRasterMime } from "$lib/utils/filePreview";

	interface Props {
		deviceId: string;
		workspaceId: string;
		/** Bumped by the view at each turn boundary. */
		turnKey?: number;
		/** Files may be saved here: the deployment's switch, the machine's
		 * fileWrite policy and its galopin all allow it. */
		writable?: boolean;
		/** Why saving is off, shown above a text file so a read-only editor says
		 * why and how to turn saving on. */
		saveBlocked?: FileSaveBlock | null;
		/** Files may be uploaded into the folder shown: saving is allowed and
		 * this galopin implements `files.upload`. */
		uploadable?: boolean;
		/** Files may be downloaded: this galopin implements `files.download`. */
		downloadable?: boolean;
		/** Folders may be downloaded as a zip: the galopin has `folderDownload`. */
		folderDownloadable?: boolean;
		/** This galopin has `fileSearch`. False still shows the search button,
		 * which then says to update galopin. */
		searchable?: boolean;
		/** This galopin has `fileWatch`: the tree and the open file refresh when
		 * something changes. False keeps the manual refresh and the turn boundary. */
		watchable?: boolean;
		/** "Ask about this": selected lines of the open file go to the composer. */
		onask?: (path: string, from: number, to: number, text: string) => void;
		/** This galopin has `git`: the Changes button works (else it says to update). */
		gitCapable?: boolean;
	}

	let {
		deviceId,
		workspaceId,
		turnKey = 0,
		writable = false,
		saveBlocked = null,
		uploadable = false,
		downloadable = false,
		folderDownloadable = false,
		searchable = false,
		watchable = false,
		onask,
		gitCapable = false,
	}: Props = $props();

	const SAVE_BLOCKED: Record<FileSaveBlock, () => string> = {
		policy: m["code.files.save_blocked.policy"],
		machine: m["code.files.save_blocked.machine"],
		deployment: m["code.files.save_blocked.deployment"],
	};

	/** files.write's cap (§9.3): a larger text file stays read-only. */
	const MAX_EDIT_BYTES = 1024 * 1024;

	let refreshKey = $state(0);
	let badges = $state<Map<string, GitBadge>>(new Map());
	let branch = $state<string | null>(null);
	let open = $state<FileEntry | null>(null);
	let file = $state<FilesReadResult | null>(null);
	let text = $state("");
	let loading = $state(false);
	let failure = $state<string | null>(null);
	/** The editor holds edits not saved yet. */
	let dirty = $state(false);
	/** What is on disk after a save answered "changed on disk": Overwrite saves
	 * against it. */
	let conflictRevision = $state<string | null>(null);

	/** The open files (ADR 0135 part 4). The tab shown keeps its live state in the
	 * variables above; its record here is brought up to date when it is left. */
	const tabsId = untrack(() => tabsKey(deviceId, workspaceId));
	let tabs = $state<FileTab[]>([]);
	/** The unsaved text of the file shown, bound out of its editor. */
	let liveDraft = $state<string | null>(null);
	/** The unsaved text a tab had when it was left: the editor starts on it. */
	let resumeDraft = $state<string | null>(null);
	/** The path of the tab whose close is waiting for an answer, and what went wrong with a save. */
	let closeAsk = $state<{ path: string; error: string | null; saving: boolean } | null>(null);
	/** The git panel is shown instead of the files. */
	let gitOpen = $state(false);
	let gitRefreshKey = $state(0);
	/** The first refresh must not read a restored tab's file over its unsaved text. */
	let skipFirstReload = false;

	/** Quick open / search in files (ADR 0135). */
	let searchOpen = $state(false);
	let searchMode = $state<SearchMode>("files");
	/** The line a search hit asked for, in the file it named. */
	let goLine = $state<{ path: string; line: number; key: number } | null>(null);
	let goLineSeq = 0;
	/** Bumped to remount the viewer after the file was re-read under it. */
	let viewerSeq = $state(0);
	/** What is on disk when the open file changed there while it had unsaved edits. */
	let externalRevision = $state<string | null>(null);
	/** Counts the starts and ends of saves: a stat taken across one is stale. */
	let saveSeq = 0;
	/** A save is in flight: its own notice must not read as someone else's edit. */
	let savingNow = false;
	/** Per folder, bumped when the galopin said something changed in it. */
	let changed = $state<Record<string, number>>({});
	/** The folders the tree shows right now (kept as a plain set; the version re-runs the watch). */
	const shownDirs = new Set<string>();
	let shownVersion = $state(0);
	let stopWatch: (() => void) | null = null;
	let watchKey = "";
	let skipOpenRefresh = true;

	/** The folder uploads go into: the last folder clicked in the tree, or the
	 * parent of the file open ("." is the workspace folder). */
	let uploadDir = $state(".");
	let dragging = $state(false);
	let fileInput = $state<HTMLInputElement>();
	let folderInput = $state<HTMLInputElement>();

	/** One pick or drop: its files go up one at a time, and it shows as one row. */
	interface UploadBatch {
		id: number;
		state: "working" | "done" | "error";
		text: string;
		/** Why files failed, by name (the first few are shown). */
		failures: string[];
		cancel: () => void;
	}
	let uploads = $state<UploadBatch[]>([]);
	let uploadSeq = 0;
	let uploadChain: Promise<void> = Promise.resolve();
	/** The batch conflict dialog: how many files already exist, and the answer. */
	let conflictAsk = $state<{
		count: number;
		name: string;
		answer: (choice: "replace" | "skip" | "cancel") => void;
	} | null>(null);
	const uploadFolder = $derived(uploadDir === "." ? m["code.files.upload_root"]() : uploadDir);

	function parentOf(path: string): string {
		const i = path.lastIndexOf("/");
		return i < 0 ? "." : path.slice(0, i);
	}

	/** The files already in the folders a batch targets, by full path. A folder
	 * that does not exist yet has none; a listing that fails or is cut short
	 * leaves its files to the conflict galopin answers at the start of each. */
	async function existingPaths(dir: string, items: UploadItem[]): Promise<Set<string>> {
		const folders = new Set(items.map((item) => dirOf(joinPath(dir, item.rel))));
		const found = new Set<string>();
		for (const folder of folders) {
			try {
				const res = await listWorkspaceFiles(deviceId, workspaceId, folder);
				for (const entry of res.entries) if (entry.type !== "dir") found.add(entry.path);
			} catch {
				/* a folder that is not there has nothing in it */
			}
		}
		return found;
	}

	function askConflicts(count: number, name: string): Promise<"replace" | "skip" | "cancel"> {
		return new Promise((resolve) => {
			conflictAsk = {
				count,
				name,
				answer: (choice) => {
					conflictAsk = null;
					resolve(choice);
				},
			};
		});
	}

	/** Queue a pick or drop for upload into the folder shown. */
	function startUploads(items: UploadItem[]) {
		if (!uploadable || items.length === 0) return;
		const dir = uploadDir;
		const abort = new AbortController();
		const batch: UploadBatch = {
			id: ++uploadSeq,
			state: "working",
			text: "",
			failures: [],
			cancel: () => abort.abort(),
		};
		uploads.push(batch);
		const live = uploads[uploads.length - 1];
		uploadChain = uploadChain.then(() => runBatch(live, dir, items, abort.signal));
	}

	async function runBatch(row: UploadBatch, dir: string, items: UploadItem[], signal: AbortSignal) {
		const problem = batchProblem(items);
		if (problem) {
			row.state = "error";
			row.text =
				problem.kind === "too_many"
					? m["code.files.upload_too_many"]({
							count: formatNumber(problem.count),
							limit: formatNumber(problem.limit),
						})
					: m["code.files.upload_too_big_total"]({
							size: humanSize(problem.bytes),
							limit: humanSize(problem.limit),
						});
			return;
		}
		const sendable: UploadItem[] = [];
		for (const item of items) {
			if (overFileLimit(item)) {
				row.failures.push(
					m["code.files.upload_too_large"]({
						name: item.rel,
						limit: UPLOAD_MAX_FILE_BYTES / 1024 / 1024,
					})
				);
			} else sendable.push(item);
		}
		row.text = m["code.files.checking"]();
		const existing = await existingPaths(dir, sendable);
		const clashes = sendable.filter((item) => existing.has(joinPath(dir, item.rel)));
		let replace = false;
		let skipClashes = false;
		if (clashes.length > 0) {
			const choice = await askConflicts(clashes.length, clashes[0].rel);
			if (choice === "cancel") {
				row.state = "error";
				row.text = m["code.files.upload_cancelled"]({ done: 0, total: items.length });
				return;
			}
			replace = choice === "replace";
			skipClashes = choice === "skip";
		}
		const clashSet = new Set(clashes);
		let done = 0;
		let skipped = 0;
		const bytesTotal = sendable.reduce((n, item) => n + item.file.size, 0);
		let bytesDone = 0;
		const percent = (current: number) =>
			bytesTotal === 0 ? 100 : Math.floor(((bytesDone + current) / bytesTotal) * 100);
		const label = (current: number) =>
			sendable.length === 1
				? m["code.files.uploading_one"]({ name: sendable[0].rel, percent: percent(current) })
				: m["code.files.uploading_many"]({
						done: done + skipped,
						total: sendable.length,
						percent: percent(current),
					});
		for (const item of sendable) {
			if (signal.aborted) break;
			if (skipClashes && clashSet.has(item)) {
				skipped += 1;
				continue;
			}
			row.text = label(0);
			try {
				await uploadWorkspaceFile(deviceId, workspaceId, dir, item.rel, item.file, {
					overwrite: replace && clashSet.has(item),
					mkdirs: true,
					signal,
					onProgress: (sent) => (row.text = label(sent)),
				});
				done += 1;
			} catch (err) {
				if (signal.aborted) break;
				row.failures.push(
					err instanceof FileConflictError
						? m["code.files.upload_exists"]({ name: item.rel })
						: m["code.files.upload_failed"]({
								name: item.rel,
								reason: err instanceof Error ? err.message : "",
							})
				);
			}
			bytesDone += item.file.size;
		}
		refreshKey += 1;
		void loadStatus();
		const failed = row.failures.length;
		if (signal.aborted) {
			row.state = "error";
			row.text = m["code.files.upload_cancelled"]({ done, total: items.length });
		} else if (failed === 0 && skipped === 0) {
			row.state = "done";
			row.text =
				done === 1
					? m["code.files.uploaded"]({ name: sendable[0].rel })
					: m["code.files.uploaded_many"]({ count: formatNumber(done) });
		} else {
			row.state = failed > 0 ? "error" : "done";
			row.text = m["code.files.upload_summary"]({
				done: formatNumber(done),
				total: formatNumber(items.length),
				failed: formatNumber(failed),
				skipped: formatNumber(skipped),
			});
		}
	}

	async function onDrop(event: DragEvent) {
		if (!uploadable) return;
		event.preventDefault();
		dragging = false;
		if (!event.dataTransfer) return;
		startUploads(await itemsFromDrop(event.dataTransfer));
	}
	function onDragOver(event: DragEvent) {
		if (!uploadable || !event.dataTransfer?.types.includes("Files")) return;
		event.preventDefault();
		dragging = true;
	}

	/** Why an open text file cannot be edited here, or null. */
	let readOnlyReason = $derived(
		!file
			? null
			: file.kind !== "text"
				? m["code.files.edit.binary_read_only"]()
				: file.size > MAX_EDIT_BYTES || file.offset !== 0 || !file.eof
					? m["code.files.edit.too_large"]()
					: null
	);

	/** Some file, shown or not, holds unsaved edits. */
	function anyUnsaved(): boolean {
		return dirty || tabs.some((t) => t.path !== open?.path && t.draft !== null);
	}

	/** Asks before the pane or the page is left with unsaved edits (the
	 * browser's own question: this one cannot be a page dialog). True when
	 * there are none. */
	function mayLeave(): boolean {
		return !anyUnsaved() || confirm(m["code.files.edit.leave_confirm"]());
	}

	/** Stores what the shown tab holds into its record. */
	function snapshotActive() {
		if (!open) return;
		const path = open.path;
		const tab = tabs.find((t) => t.path === path);
		if (!tab) return;
		tab.entry = open;
		tab.file = file ? { ...file } : null;
		tab.text = text;
		tab.draft = dirty ? liveDraft : null;
		tab.externalRevision = externalRevision;
	}

	function persistTabs() {
		snapshotActive();
		rememberTabs(tabsId, { tabs: $state.snapshot(tabs) as FileTab[], active: open?.path ?? null });
	}

	/** Shows a tab: its stored state comes back, unsaved text and all. */
	function showTab(tab: FileTab) {
		open = tab.entry;
		file = tab.file ? { ...tab.file } : null;
		text = tab.text;
		resumeDraft = tab.draft;
		liveDraft = tab.draft;
		dirty = false;
		externalRevision = tab.externalRevision;
		conflictRevision = null;
		goLine = null;
		failure = null;
		uploadDir = parentOf(tab.path);
		viewerSeq += 1;
		if (tab.entry.redacted) return;
		if (!tab.file) void loadFile(tab.entry);
		else void checkOpenFile(); // it may have changed while another tab was shown, or the pane was away
	}

	function activate(path: string) {
		if (open?.path === path) return;
		snapshotActive();
		const tab = tabs.find((t) => t.path === path);
		if (!tab) return;
		showTab(tab);
		persistTabs();
	}

	/** Closing a tab with unsaved edits asks first, in the page. */
	function closeTab(path: string) {
		const tab = tabs.find((t) => t.path === path);
		if (!tab) return;
		snapshotActive();
		const unsaved = open?.path === path ? dirty : tab.draft !== null;
		if (unsaved) {
			activate(path);
			closeAsk = { path, error: null, saving: false };
			return;
		}
		dropTab(path);
	}

	function dropTab(path: string) {
		closeAsk = null;
		const index = tabs.findIndex((t) => t.path === path);
		if (index < 0) return;
		const wasShown = open?.path === path;
		tabs = tabs.filter((t) => t.path !== path);
		if (wasShown) {
			dirty = false;
			liveDraft = null;
			resumeDraft = null;
			conflictRevision = null;
			externalRevision = null;
			const next = tabs[Math.min(index, tabs.length - 1)];
			if (next) showTab(next);
			else {
				open = null;
				file = null;
				text = "";
			}
		}
		persistTabs();
	}

	async function saveAndClose() {
		const ask = closeAsk;
		if (!ask || ask.saving || open?.path !== ask.path || liveDraft === null) return;
		closeAsk = { ...ask, error: null, saving: true };
		try {
			const outcome = await saveFile(liveDraft, false);
			if (outcome === "conflict") {
				closeAsk = { ...ask, saving: false, error: m["code.tabs.close_conflict"]() };
				return;
			}
			dropTab(ask.path);
		} catch (err) {
			closeAsk = {
				...ask,
				saving: false,
				error: err instanceof Error ? err.message : m["code.files.edit.save_failed"](),
			};
		}
	}

	$effect(() => {
		sidePane.filesLeaveGuard = mayLeave;
	});
	// A file open is one step into the pane: Back (the phone's too) returns to the tree.
	$effect(() => {
		if (!open) return;
		sidePane.setViewBack(back);
		return () => sidePane.clearViewBack(back);
	});
	onDestroy(() => {
		if (sidePane.filesLeaveGuard === mayLeave) sidePane.filesLeaveGuard = null;
		persistTabs();
	});

	// The tabs this workspace had when the pane was last left (a switch to the
	// chat and back): show the one that was shown, with its unsaved text.
	{
		const kept = recallTabs(tabsId);
		if (kept.tabs.length > 0) {
			tabs = kept.tabs;
			const shown = kept.tabs.find((t) => t.path === kept.active);
			if (shown) {
				skipFirstReload = true;
				showTab(shown);
			}
		}
	}
	beforeNavigate((navigation) => {
		if (!anyUnsaved()) return;
		// A reload or a closed tab can only get the browser's own question.
		if (navigation.willUnload) {
			navigation.cancel();
			return;
		}
		if (!mayLeave()) navigation.cancel();
	});

	async function saveFile(content: string, overwrite: boolean): Promise<SaveOutcome> {
		if (!open || !file) return "conflict";
		const entry = open;
		const base = overwrite ? conflictRevision : file.revision;
		savingNow = true;
		saveSeq += 1;
		try {
			const res = await writeWorkspaceFile(deviceId, workspaceId, entry.path, content, base);
			conflictRevision = null;
			// What was on disk when a notice was looked at is not what is there now:
			// the file is ours. A left-over "changed on disk" would turn the editor
			// into a re-read of the file as soon as the edits are saved.
			externalRevision = null;
			if (open === entry && file) {
				const size = new TextEncoder().encode(content).length;
				file = {
					...file,
					revision: res.entry.revision ?? file.revision,
					size,
					length: size,
					eof: true,
				};
				text = content;
			}
			void loadStatus();
			return "saved";
		} catch (err) {
			if (err instanceof FileConflictError) {
				conflictRevision = err.revision;
				// The editor's own Reload / Overwrite bar answers it; two bars would be one too many.
				externalRevision = null;
				return "conflict";
			}
			throw err;
		} finally {
			savingNow = false;
			saveSeq += 1;
		}
	}

	async function loadStatus() {
		try {
			const status = await workspaceFileStatus(deviceId, workspaceId);
			badges = gitBadges(status.entries);
			branch = status.branch ?? null;
		} catch {
			badges = new Map();
		}
	}

	async function loadFile(entry: FileEntry, append = false) {
		loading = true;
		failure = null;
		try {
			const res = await readWorkspaceFile(
				deviceId,
				workspaceId,
				entry.path,
				append && file ? file.offset + file.length : 0
			);
			if (!append) text = "";
			text += res.content ?? "";
			file = res;
		} catch (err) {
			failure = failureMessage(err);
		} finally {
			loading = false;
		}
	}

	/**
	 * What a failed read tells the person. An image past galopin's 8 MB cap
	 * answers `too_large` (413): the raw route serves from the same read, so
	 * no download link could succeed either — the message says the limit
	 * instead of showing the wire error.
	 */
	function failureMessage(err: unknown): string {
		if (err instanceof CodeApiError && err.status === 413) {
			return m["code.files.too_large"]();
		}
		return err instanceof Error ? err.message : m["code.files.could_not_read"]();
	}

	/** A file picked in the tree or found by a search: its tab is shown, made if there is none. */
	function select(entry: FileEntry) {
		const existing = tabs.find((t) => t.path === entry.path);
		if (existing) {
			if (open?.path === entry.path) return;
			activate(entry.path);
			return;
		}
		snapshotActive();
		const tab: FileTab = {
			path: entry.path,
			entry,
			file: null,
			text: "",
			draft: null,
			externalRevision: null,
		};
		tabs = [...tabs, tab];
		showTab(tabs[tabs.length - 1]);
		persistTabs();
	}

	function refresh() {
		refreshKey += 1;
		void loadStatus();
		// Unsaved edits stay: the editor is not re-read under them. A save
		// still finds out about a change on disk (the revision check).
		if (skipFirstReload) skipFirstReload = false;
		else if (open && !open.redacted && !dirty) void loadFile(open);
		gitRefreshKey += 1;
	}

	/** The conflict's Reload: the file as it is on disk now. */
	async function reloadOpen() {
		conflictRevision = null;
		if (open) await loadFile(open);
	}

	/** Back to the tree: the file's tab stays, with its unsaved text. */
	function back() {
		snapshotActive();
		persistTabs();
		dirty = false;
		liveDraft = null;
		resumeDraft = null;
		conflictRevision = null;
		externalRevision = null;
		goLine = null;
		open = null;
		file = null;
		text = "";
	}

	/** A search result: open the file, at the line when a text hit named one. */
	async function openFound(path: string, line?: number) {
		searchOpen = false;
		gitOpen = false;
		const asked = line ? { path, line, key: ++goLineSeq } : null;
		if (open?.path === path) {
			goLine = asked;
			return;
		}
		try {
			const { entry } = await statWorkspaceFile(deviceId, workspaceId, path);
			select(entry);
			goLine = asked;
		} catch (err) {
			failure = failureMessage(err);
		}
	}

	function openSearch(mode: SearchMode) {
		searchMode = mode;
		searchOpen = true;
	}

	function onKeydown(event: KeyboardEvent) {
		if (!(event.ctrlKey || event.metaKey) || event.altKey || !searchable) return;
		const key = event.key.toLowerCase();
		if (key === "p" && !event.shiftKey) {
			event.preventDefault();
			openSearch("files");
		} else if (key === "f" && event.shiftKey) {
			event.preventDefault();
			openSearch("text");
		}
	}

	/** The galopin said something changed (ADR 0135): list the folders it named
	 * again, the badges, and look at the open file. */
	function onFilesChanged(change: { paths: string[]; overflow: boolean }) {
		void loadStatus();
		gitRefreshKey += 1;
		if (change.overflow) {
			refreshKey += 1;
			void checkOpenFile();
			for (const tab of tabs) if (tab.path !== open?.path) void checkBackgroundTab(tab.path);
			return;
		}
		for (const p of change.paths) {
			if (p !== open?.path && tabs.some((t) => t.path === p)) void checkBackgroundTab(p);
		}
		const next = { ...changed };
		for (const p of change.paths) {
			const dir = parentOf(p);
			if (shownDirs.has(dir)) next[dir] = (next[dir] ?? 0) + 1;
		}
		changed = next;
		if (open && change.paths.includes(open.path)) void checkOpenFile();
	}

	/** Has the open file changed on disk since it was read? If it has no edits
	 * it is read again; if it has, the person is asked. */
	async function checkOpenFile() {
		const entry = open;
		// A save conflicted: the editor's own Reload / Overwrite bar is the question.
		if (!entry || entry.redacted || !file || savingNow || conflictRevision !== null) return;
		const seen = saveSeq;
		let revision: string | undefined;
		try {
			revision = (await statWorkspaceFile(deviceId, workspaceId, entry.path)).entry.revision;
		} catch {
			return; // gone or unreadable: the tree shows it, the next save says so
		}
		// A save began or ended meanwhile: what was read may be from before it.
		if (seen !== saveSeq || conflictRevision !== null) return;
		if (open !== entry || !file || savingNow || !revision || revision === file.revision) return;
		if (dirty) {
			externalRevision = revision;
			return;
		}
		await loadFile(entry);
		viewerSeq += 1;
	}

	/** A tab that is not shown changed on disk? A clean one forgets what it read
	 * (it is read again when shown); one with unsaved edits is marked, and asks
	 * its keep-mine / load-theirs question when shown. */
	async function checkBackgroundTab(path: string) {
		const tab = tabs.find((t) => t.path === path);
		if (!tab || !tab.file || tab.entry.redacted) return;
		let revision: string | undefined;
		try {
			revision = (await statWorkspaceFile(deviceId, workspaceId, path)).entry.revision;
		} catch {
			return;
		}
		const now = tabs.find((t) => t.path === path);
		if (!now || open?.path === path || !now.file || !revision || revision === now.file.revision)
			return;
		if (now.draft !== null) now.externalRevision = revision;
		else {
			now.file = null;
			now.text = "";
		}
		persistTabs();
	}

	function keepMine() {
		// The edits stay, and the next save goes over what is on disk now.
		if (file && externalRevision) file = { ...file, revision: externalRevision };
		externalRevision = null;
	}

	async function loadTheirs() {
		externalRevision = null;
		conflictRevision = null;
		dirty = false;
		liveDraft = null;
		resumeDraft = null;
		if (open) await loadFile(open);
		viewerSeq += 1;
	}

	// The edits went away some other way (Discard, a save): the file is the disk's again.
	$effect(() => {
		if (!dirty && externalRevision) untrack(() => void loadTheirs());
	});

	// Called from the tree's effects: it must not read what it writes.
	function onWatchDir(dir: string, on: boolean) {
		if (on) shownDirs.add(dir);
		else shownDirs.delete(dir);
		untrack(() => (shownVersion += 1));
	}

	// Watch the folders in view and the open file's, while the panel is
	// visible (the stream itself pauses with the tab). The stream restarts when
	// that set changes, after a short pause so a burst of expands is one.
	$effect(() => {
		if (!watchable) return;
		void shownVersion;
		// Every open file's folder, not only the shown one's: a tab behind the shown one is kept honest too.
		const tabDirs = tabs.map((t) => parentOf(t.path));
		const timer = setTimeout(() => {
			const dirs = new Set(shownDirs);
			for (const dir of tabDirs) dirs.add(dir);
			const paths = [...dirs].sort().slice(0, 64);
			if (paths.length === 0) return;
			const key = paths.join("\n");
			if (key === watchKey && stopWatch) return;
			watchKey = key;
			stopWatch?.();
			skipOpenRefresh = true; // a deliberate restart: what is shown was just listed
			stopWatch = watchWorkspaceFiles({
				deviceId,
				workspaceId,
				paths,
				onChange: onFilesChanged,
				onOpen: () => {
					if (skipOpenRefresh) skipOpenRefresh = false;
					else untrack(refresh); // a reconnect: notices may have been missed
				},
			});
		}, 300);
		return () => clearTimeout(timer);
	});
	onDestroy(() => {
		stopWatch?.();
		stopWatch = null;
	});

	// Only the turn key re-runs this: refresh() reads and bumps its own state.
	$effect(() => {
		void turnKey;
		untrack(refresh);
	});
</script>

<svelte:window onkeydown={onKeydown} />

<div class="relative flex h-full min-h-0 flex-col" data-testid="code-files">
	<div
		class="flex h-9 shrink-0 items-center gap-2 border-b border-gray-200 px-3 dark:border-gray-700"
	>
		{#if open}
			<button
				type="button"
				class="flex items-center gap-1 text-xs text-gray-600 hover:text-gray-900 max-md:hidden dark:text-gray-300 dark:hover:text-white"
				aria-label={m["code.files.back_label"]()}
				onclick={back}
			>
				<IconArrowLeft class="size-3.5" />
				{m["code.files.back"]()}
			</button>
			<span
				class="min-w-0 flex-1 truncate font-mono text-xs text-gray-600 dark:text-gray-300"
				title={open.path}>{open.path}</span
			>
			{#if downloadable && !open.redacted}
				<a
					href={workspaceFileDownloadUrl(deviceId, workspaceId, open.path)}
					download={open.name}
					class="flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
					data-testid="file-download-open"
				>
					<IconDownload class="size-3.5" />
					{m["code.files.download"]()}
				</a>
			{/if}
		{:else}
			<span class="min-w-0 flex-1 truncate text-xs text-gray-500">
				{branch ? m["code.files.on_branch"]({ branch }) : m["code.files.workspace_files"]()}
			</span>
		{/if}
		{#if folderDownloadable && !open}
			<a
				href={workspaceFileZipUrl(deviceId, workspaceId, uploadDir)}
				download
				class="flex size-6 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
				title={m["code.files.zip_title"]({ folder: uploadFolder })}
				aria-label={m["code.files.zip_title"]({ folder: uploadFolder })}
				data-testid="folder-zip"
			>
				<IconZip class="size-3.5" />
			</a>
		{/if}
		{#if uploadable}
			<input
				bind:this={fileInput}
				type="file"
				multiple
				class="hidden"
				aria-label={m["code.files.upload_input_label"]()}
				data-testid="file-upload-input"
				onchange={(event) => {
					startUploads(itemsFromFiles(event.currentTarget.files ?? []));
					event.currentTarget.value = "";
				}}
			/>
			<input
				bind:this={folderInput}
				type="file"
				multiple
				webkitdirectory
				class="hidden"
				aria-label={m["code.files.upload_folder"]()}
				data-testid="folder-upload-input"
				onchange={(event) => {
					startUploads(itemsFromFiles(event.currentTarget.files ?? []));
					event.currentTarget.value = "";
				}}
			/>
			<button
				type="button"
				class="flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
				title={m["code.files.upload_title"]({ folder: uploadFolder })}
				data-testid="file-upload"
				onclick={() => fileInput?.click()}
			>
				<IconUpload class="size-3.5" />
				{m["code.files.upload"]()}
			</button>
			<button
				type="button"
				class="flex size-6 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
				title={m["code.files.upload_folder_title"]({ folder: uploadFolder })}
				aria-label={m["code.files.upload_folder"]()}
				data-testid="folder-upload"
				onclick={() => folderInput?.click()}
			>
				<IconFolderAdd class="size-3.5" />
			</button>
		{/if}
		<button
			type="button"
			class="flex size-6 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 max-sm:size-9 dark:text-gray-300 dark:hover:bg-gray-700 {gitOpen
				? 'bg-gray-100 dark:bg-gray-700'
				: ''}"
			title={m["code.git.open"]()}
			aria-label={m["code.git.open"]()}
			aria-pressed={gitOpen}
			data-testid="git-open"
			onclick={() => (gitOpen = !gitOpen)}
		>
			<IconBranch class="size-3.5" />
		</button>
		<button
			type="button"
			class="flex size-6 items-center justify-center rounded-md text-gray-600 hover:bg-gray-100 max-sm:size-9 dark:text-gray-300 dark:hover:bg-gray-700"
			title={m["code.files.search_open"]()}
			aria-label={m["code.files.search_open"]()}
			data-testid="file-search-open"
			onclick={() => openSearch("files")}
		>
			<IconSearch class="size-3.5" />
		</button>
		<button
			type="button"
			class="flex size-6 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700"
			title={m["code.files.refresh"]()}
			aria-label={m["code.files.refresh_label"]()}
			onclick={refresh}
		>
			<IconRenew class="size-3.5 {loading ? 'animate-spin' : ''}" />
		</button>
	</div>

	{#if conflictAsk}
		<div
			class="shrink-0 border-b border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-100"
			role="alertdialog"
			aria-label={m["code.files.conflict_label"]()}
			data-testid="upload-conflicts"
		>
			<p class="mb-2 font-medium">
				{conflictAsk.count === 1
					? m["code.files.conflict_one"]({ name: conflictAsk.name })
					: m["code.files.conflict_many"]({ count: formatNumber(conflictAsk.count) })}
			</p>
			<div class="flex flex-wrap gap-2">
				<button
					type="button"
					class="rounded-md border border-amber-400 px-2 py-0.5 font-medium hover:bg-amber-100 dark:hover:bg-amber-900/40"
					data-testid="conflict-replace"
					onclick={() => conflictAsk?.answer("replace")}
					>{conflictAsk.count === 1
						? m["code.files.conflict_replace"]()
						: m["code.files.conflict_replace_all"]()}</button
				>
				<button
					type="button"
					class="rounded-md border border-amber-400 px-2 py-0.5 hover:bg-amber-100 dark:hover:bg-amber-900/40"
					data-testid="conflict-skip"
					onclick={() => conflictAsk?.answer("skip")}>{m["code.files.conflict_skip"]()}</button
				>
				<button
					type="button"
					class="rounded-md border border-amber-400 px-2 py-0.5 hover:bg-amber-100 dark:hover:bg-amber-900/40"
					data-testid="conflict-cancel"
					onclick={() => conflictAsk?.answer("cancel")}>{m["code.files.conflict_cancel"]()}</button
				>
			</div>
		</div>
	{/if}
	{#if uploads.length > 0}
		<ul
			class="shrink-0 border-b border-gray-200 text-xs dark:border-gray-700"
			data-testid="uploads"
		>
			{#each uploads as row (row.id)}
				<li
					class="px-3 py-1 {row.state === 'error'
						? 'text-red-600 dark:text-red-400'
						: 'text-gray-500'}"
					data-state={row.state}
				>
					<div class="flex items-center gap-2">
						<span class="min-w-0 flex-1 truncate" title={row.text}>{row.text}</span>
						{#if row.state === "working"}
							<button type="button" class="shrink-0 hover:underline" onclick={row.cancel}
								>{m["code.files.conflict_cancel"]()}</button
							>
						{:else}
							<button
								type="button"
								class="shrink-0 hover:underline"
								onclick={() => (uploads = uploads.filter((u) => u.id !== row.id))}
								>{m["code.files.upload_dismiss"]()}</button
							>
						{/if}
					</div>
					{#each row.failures.slice(0, 5) as failure (failure)}
						<p class="truncate text-red-600 dark:text-red-400" title={failure}>{failure}</p>
					{/each}
					{#if row.failures.length > 5}
						<p class="text-gray-500">
							{m["code.files.upload_more_failures"]({ count: row.failures.length - 5 })}
						</p>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}

	{#if tabs.length > 0 && !gitOpen}
		<CodeFileTabs
			tabs={tabs.map((t) => ({
				path: t.path,
				name: t.entry.name,
				dirty: open?.path === t.path ? dirty : t.draft !== null,
			}))}
			active={open?.path ?? null}
			onselect={activate}
			onclose={closeTab}
		/>
	{/if}

	{#if gitOpen}
		<div class="min-h-0 flex-1">
			<CodeGitPanel
				{deviceId}
				{workspaceId}
				capable={gitCapable}
				{writable}
				blockedNote={saveBlocked ? SAVE_BLOCKED[saveBlocked]() : null}
				refreshKey={gitRefreshKey}
				onopenfile={(path) => {
					gitOpen = false;
					void openFound(path);
				}}
				onchanged={() => {
					refreshKey += 1;
					void loadStatus();
					void checkOpenFile();
					for (const tab of tabs) if (tab.path !== open?.path) void checkBackgroundTab(tab.path);
				}}
			/>
		</div>
	{/if}

	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="relative min-h-0 flex-1 overflow-auto {gitOpen ? 'hidden' : ''}"
		ondragover={onDragOver}
		ondragleave={() => (dragging = false)}
		ondrop={onDrop}
		data-testid="file-drop-zone"
	>
		{#if dragging}
			<div
				class="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-blue-500 bg-blue-50/80 text-sm text-blue-700 dark:bg-blue-900/40 dark:text-blue-200"
				data-testid="file-drop-hint"
			>
				{m["code.files.drop_hint"]({ folder: uploadFolder })}
			</div>
		{/if}
		<div class={open ? "hidden" : "p-1"}>
			<CodeFileTree
				{deviceId}
				{workspaceId}
				path="."
				depth={0}
				{badges}
				selected={open?.path ?? null}
				{refreshKey}
				onselect={select}
				ondir={(dir) => (uploadDir = dir)}
				{downloadable}
				{folderDownloadable}
				{changed}
				onwatch={onWatchDir}
			/>
		</div>
		{#if open}
			{#if open.redacted}
				<p class="flex items-center gap-2 p-4 text-sm text-gray-500">
					<IconLocked class="size-4 shrink-0" />
					{m["code.files.redacted"]()}
				</p>
			{:else if failure}
				<p class="p-4 text-sm text-red-600 dark:text-red-400">{failure}</p>
			{:else if !file}
				<p class="p-4 text-sm text-gray-400">{m["code.files.loading"]()}</p>
			{:else if file.kind === "image" && isInlineRasterMime(file.mime)}
				<!-- Raster only: an SVG never takes this branch (it reads as
				     text), and the raw route 415s anything non-raster — this
				     MIME check is the Cerea-side backstop. -->
				<div class="flex justify-center p-4">
					<img
						src={workspaceFileRawUrl(deviceId, workspaceId, open.path)}
						alt={open.name}
						class="max-w-full rounded-sm border border-gray-200 dark:border-gray-700"
					/>
				</div>
				{#if writable}
					<p class="px-4 text-center text-xs text-gray-500" data-testid="file-read-only">
						{m["code.files.edit.image_read_only"]()}
					</p>
				{/if}
			{:else if file.kind === "binary"}
				<p class="p-4 text-sm text-gray-500">
					{m["code.files.binary"]({ size: humanSize(file.size) })}
				</p>
				{#if writable}
					<p class="px-4 text-xs text-gray-500" data-testid="file-read-only">
						{m["code.files.edit.binary_read_only"]()}
					</p>
				{/if}
			{:else}
				{#if !writable && saveBlocked}
					<p
						class="flex items-start gap-2 border-b border-gray-200 px-3 py-2 text-xs text-gray-500 dark:border-gray-700"
						data-testid="file-save-blocked"
					>
						<IconLocked class="mt-0.5 size-3.5 shrink-0" />
						{SAVE_BLOCKED[saveBlocked]()}
					</p>
				{/if}
				{#if externalRevision}
					<!-- Narrow: the text takes the whole width and the buttons sit under it
					     (beside it they squeezed the text into a column on a phone). -->
					<div
						class="flex flex-col gap-2 border-b border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-900 sm:flex-row sm:items-center dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
						role="alert"
						data-testid="file-changed-on-disk"
					>
						<span class="min-w-0 sm:flex-1">
							<span class="font-medium">{m["code.files.changed_title"]()}</span>
							{m["code.files.changed_text"]()}
						</span>
						<span class="flex shrink-0 gap-2">
							<button
								type="button"
								class="rounded-md border border-amber-400 px-2 py-0.5 font-medium hover:bg-amber-100 max-sm:min-h-9 dark:hover:bg-amber-900/40"
								data-testid="file-changed-keep"
								onclick={keepMine}>{m["code.files.changed_keep"]()}</button
							>
							<button
								type="button"
								class="rounded-md border border-amber-400 px-2 py-0.5 hover:bg-amber-100 max-sm:min-h-9 dark:hover:bg-amber-900/40"
								data-testid="file-changed-load"
								onclick={loadTheirs}>{m["code.files.changed_load"]()}</button
							>
						</span>
					</div>
				{/if}
				{#key open.path + ":" + viewerSeq}
					<CodeFileViewer
						path={open.path}
						content={text}
						{writable}
						{readOnlyReason}
						onsave={saveFile}
						onreload={reloadOpen}
						{onask}
						bind:dirty
						bind:draftOut={liveDraft}
						resume={resumeDraft}
						line={goLine && goLine.path === open.path ? goLine.line : null}
						lineKey={goLine?.key ?? 0}
					/>
				{/key}
				{#if !file.eof}
					<div
						class="flex items-center gap-2 border-t border-gray-200 p-2 text-xs dark:border-gray-700"
					>
						<span class="text-gray-500"
							>{m["code.files.showing"]({
								shown: humanSize(file.offset + file.length),
								total: humanSize(file.size),
							})}</span
						>
						<button
							type="button"
							class="rounded-md border border-gray-200 px-2 py-0.5 hover:bg-gray-50 dark:border-gray-600 dark:hover:bg-gray-700"
							disabled={loading}
							onclick={() => open && loadFile(open, true)}
						>
							{m["code.files.load_more"]()}
						</button>
					</div>
				{/if}
			{/if}
		{/if}
	</div>

	{#if closeAsk}
		{@const name = tabs.find((t) => t.path === closeAsk?.path)?.entry.name ?? ""}
		<div
			class="absolute inset-0 z-30 flex items-end justify-center bg-black/30 p-3 sm:items-center"
			data-testid="tab-close-prompt"
		>
			<div
				class="w-full max-w-sm rounded-xl border border-gray-200 bg-white p-4 text-sm shadow-lg dark:border-gray-600 dark:bg-gray-800"
				role="alertdialog"
				aria-modal="true"
				aria-labelledby="tab-close-title"
			>
				<p id="tab-close-title" class="font-medium">{m["code.tabs.close_title"]({ name })}</p>
				<p class="mt-1 text-xs text-gray-500">{m["code.tabs.close_text"]()}</p>
				{#if closeAsk.error}
					<p class="mt-2 text-xs text-red-600 dark:text-red-400" role="alert">{closeAsk.error}</p>
				{/if}
				<div class="mt-3 flex flex-wrap justify-end gap-2">
					<button
						type="button"
						class="rounded-md border border-gray-200 px-3 py-1 hover:bg-gray-50 max-sm:min-h-10 dark:border-gray-600 dark:hover:bg-gray-700"
						data-testid="tab-close-cancel"
						onclick={() => (closeAsk = null)}>{m["code.tabs.close_keep"]()}</button
					>
					<button
						type="button"
						class="rounded-md border border-gray-200 px-3 py-1 hover:bg-gray-50 max-sm:min-h-10 dark:border-gray-600 dark:hover:bg-gray-700"
						data-testid="tab-close-discard"
						disabled={closeAsk.saving}
						onclick={() => closeAsk && dropTab(closeAsk.path)}
						>{m["code.tabs.close_discard"]()}</button
					>
					<button
						type="button"
						class="rounded-md border border-gray-300 px-3 py-1 font-medium hover:bg-gray-50 disabled:opacity-50 max-sm:min-h-10 dark:border-gray-500 dark:hover:bg-gray-700"
						data-testid="tab-close-save"
						disabled={closeAsk.saving || !writable}
						onclick={saveAndClose}>{m["code.tabs.close_save"]()}</button
					>
				</div>
			</div>
		</div>
	{/if}

	{#if searchOpen}
		<CodeFileSearch
			{deviceId}
			{workspaceId}
			bind:mode={searchMode}
			supported={searchable}
			onopen={openFound}
			onclose={() => (searchOpen = false)}
		/>
	{/if}
</div>
