<!--
	A Word, Excel or PowerPoint file in the connected Office editor (a Euro-Office server), inside
	the side pane.

	The page asks Cerea for a signed editor configuration (`POST /conversation/<id>/euro-office`),
	loads the server's `api.js` from its public URL and mounts `DocsAPI.DocEditor`. Saving is the
	server's: it calls Cerea back, and Cerea stores what it sends as a version of the file (one per
	editing session: docs/dev/euro-office.md). This component only watches for what that did to the
	file: a save of its own it lists in the panel; a newer version the assistant wrote it loads at
	once when there is nothing unsaved, and otherwise says that the user's changes will be kept as
	a new version. When the editor cannot load the file, `onfail` lets the caller show the
	ordinary preview instead.

	The user and the assistant take turns on a file (ADR 0135): when the assistant first reads or
	writes it during a turn, the status route says so (`assistantWorking`), the editor is reopened in
	reading with a note, and when the turn ends it is reopened for editing again.

	Phones get the server's phone editor (`type: "mobile"`: reflowed, reading first), desktops the
	page layout. Older versions open read-only.
-->
<script lang="ts">
	import { onDestroy, onMount } from "svelte";
	import { base } from "$app/paths";
	import { m } from "$lib/paraglide/messages";
	import { activeLocale } from "$lib/i18n/locale";
	import Skeleton from "$lib/components/skeleton/Skeleton.svelte";
	import { runFiles } from "$lib/stores/runFiles.svelte";
	import {
		MessageCodeExecutionUpdateType,
		MessageUpdateType,
		type MessageCodeExecutionOutputsUpdate,
	} from "$lib/types/MessageUpdate";
	import { page } from "$app/state";
	import { editorTypeFor } from "$lib/utils/officeViewer";
	import {
		DEFAULT_OFFICE_EDITOR_PREFS,
		loadOfficeEditorPrefs,
		saveOfficeEditorPrefs,
		type OfficeEditorPrefs,
	} from "$lib/utils/officeEditorPrefs";
	import { loadEuroOfficeApi, type DocEditorHandle } from "./euroOffice/loadApi";

	interface ListedVersion {
		messageId: string;
		runKey: string;
		files: MessageCodeExecutionOutputsUpdate["files"];
	}

	interface Props {
		conversationId: string;
		/** The version the panel shows (the newest, or an older one opened read-only). */
		name: string;
		sha256: string;
		messageId: string;
		/** The owner's chat and the newest version: the editor may change the file. */
		editable: boolean;
		/** The editor could not load or open the file. */
		onfail: () => void;
	}

	let { conversationId, name, sha256, messageId, editable, onfail }: Props = $props();

	// A desktop opens a file for reading and edits after the Edit button, in the full editor or the text
	// view; a phone's editor has its own reading view and its own edit button.
	const phone = () => editorTypeFor(window.matchMedia("(max-width: 767px)").matches) === "mobile";
	const userKey = $derived(
		String(
			(page.data?.user as { id?: string; _id?: string; username?: string } | undefined)?.id ??
				(page.data?.user as { username?: string } | undefined)?.username ??
				"anonymous"
		)
	);
	let prefs = $state<OfficeEditorPrefs>({ ...DEFAULT_OFFICE_EDITOR_PREFS });
	let editing = $state(false);
	// The server's phone editor inside the desktop pane: it reads and edits by itself.
	const textView = $derived(prefs.layout === "text");
	let onPhone = $state(false);

	let host: HTMLDivElement;
	let editor: DocEditorHandle | undefined;
	let phase = $state<"loading" | "ready" | "error">("loading");
	// The assistant wrote a newer version while the user has unsaved changes in the editor.
	let changedMeanwhile = $state(false);
	// This version holds the user's changes made while the assistant was editing the same file.
	let keptBoth = $state(false);
	// The assistant has the file for its turn (ADR 0135, turn-based editing): the editor is in reading
	// until it is done, then reopens for editing if the user was editing.
	let assistantWorking = $state(false);
	// Typing that reached the server after the assistant had the file is kept as a version of its own: say so once.
	let typingKept = $state(false);
	const sideSeen = new Set<string>();
	let sideStarted = false;
	let resumeEditing = false;
	// Versions already handed to the panel (the poll answers with them again until the editor closes).
	const listedKeys = new Set<string>();
	/** The version the open session's document key stands for: the live document's working copy when it was ahead. */
	let sessionSha = "";
	// The page lost its sign-in while the editor was open: editing and saving go on, the page cannot tell.
	let signedOut = $state(false);
	let gone = false;
	// The version the editor was opened on, and the versions the panel has shown since (saves of its own).
	let openedSha = "";
	let dirty = false;
	let readyTimer: ReturnType<typeof setTimeout> | undefined;
	let poll: ReturnType<typeof setInterval> | undefined;
	// A big workbook takes a while to open; past this the preview takes over.
	const OPEN_TIMEOUT_MS = 60_000;
	const POLL_MS = 2000;
	// The editor sends what was typed to its server when typing pauses (about a second and a half on
	// the real server), not keystroke by keystroke: after the lock, input stops at once and the editor
	// is left this long to send before it is reopened in reading, so the last words are kept.
	const FLUSH_MS = 10_000;
	const endpoint = $derived(`${base}/conversation/${conversationId}/euro-office`);

	function fail() {
		if (gone || phase === "ready") return;
		phase = "error";
		onfail();
	}

	async function open(shaToOpen: string, messageToOpen: string) {
		// The text view is the phone editor in the desktop pane: reflowed, with its own pencil.
		const mobile = phone() || prefs.layout === "text";
		const res = await fetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name,
				sha256: shaToOpen,
				messageId: messageToOpen,
				mode: editable && (editing || mobile) ? "edit" : "view",
				mobile,
				lang: activeLocale().startsWith("it") ? "it" : "en",
				dark: document.documentElement.classList.contains("dark"),
			}),
		});
		if (!res.ok) throw new Error(`session ${res.status}`);
		const session = (await res.json()) as {
			apiUrl: string;
			config: Record<string, unknown>;
			keptBoth?: boolean;
			sessionSha?: string;
			assistantWorking?: boolean;
		};
		sessionSha = session.sessionSha ?? shaToOpen;
		assistantWorking = session.assistantWorking === true;
		keptBoth = session.keptBoth === true;
		const DocsAPI = await loadEuroOfficeApi(session.apiUrl);
		if (gone) return;
		editor?.destroyEditor();
		host.replaceChildren();
		const mount = document.createElement("div");
		mount.id = `eo_${Math.random().toString(36).slice(2)}`;
		mount.style.height = "100%";
		host.appendChild(mount);
		openedSha = shaToOpen;
		dirty = false;
		changedMeanwhile = false;
		phase = "loading";
		clearTimeout(readyTimer);
		readyTimer = setTimeout(fail, OPEN_TIMEOUT_MS);
		editor = new DocsAPI.DocEditor(mount.id, {
			...session.config,
			events: {
				onDocumentReady: () => {
					phase = "ready";
					clearTimeout(readyTimer);
				},
				onDocumentStateChange: (event: { data: boolean }) => {
					dirty = event.data === true;
					if (!dirty && changedMeanwhile && !gone) void reload();
				},
				onError: () => {
					clearTimeout(readyTimer);
					fail();
				},
				onSwitchEditorType,
			},
		});
	}

	/** Open the version the panel now shows (the model wrote one, or a restore happened). */
	let reloading = false;
	async function reload() {
		// Already open on the version the panel shows (a status answer that crossed a reload).
		if (reloading || openedSha === sha256) return;
		reloading = true;
		try {
			await open(sha256, messageId);
		} catch {
			fail();
		} finally {
			reloading = false;
		}
	}

	/** Tell the panel about versions the server stored for this editor session. */
	async function checkStatus() {
		if (gone || !openedSha) return;
		const asked = openedSha;
		try {
			const query = new URLSearchParams({ name, sha: sessionSha || openedSha, shown: sha256 });
			const res = await fetch(`${endpoint}/status?${query}`);
			// A sign-in that ended answers with a redirect to the sign-in page (or a 401/403).
			const signedOutNow =
				res.status === 401 ||
				res.status === 403 ||
				res.redirected ||
				!(res.headers.get("content-type") ?? "").includes("json");
			if (signedOutNow) {
				// Signed out while editing: the editor keeps its own session and its saves still arrive.
				signedOut = true;
				clearInterval(poll);
				return;
			}
			if (!res.ok || gone) return;
			const body = (await res.json()) as {
				shownOwn: boolean;
				assistantWorking?: boolean;
				sideKept?: string[];
				update: ListedVersion | null;
				/** Every version of this session the panel may not list yet, oldest first. */
				updates?: ListedVersion[];
			};
			// The editor was reopened while this was in flight: the answer is about the one that went.
			if (asked !== openedSha) return;
			// All of the session's versions, oldest first: the panel numbers the ones it knows, so a
			// version it missed (the user's own before the assistant's) would shift every number.
			for (const listed of body.updates ?? (body.update ? [body.update] : [])) {
				const once = `${listed.messageId}:${listed.runKey}`;
				if (listedKeys.has(once)) continue;
				listedKeys.add(once);
				runFiles.add(listed.messageId, {
					type: MessageUpdateType.CodeExecution,
					subtype: MessageCodeExecutionUpdateType.Outputs,
					runKey: listed.runKey,
					files: listed.files,
				});
			}
			// The user's last typing arrived after the assistant had the file: kept as a version of its own.
			for (const sha of body.sideKept ?? []) {
				if (!sideSeen.has(sha)) {
					sideSeen.add(sha);
					if (sideStarted) typingKept = true;
				}
			}
			sideStarted = true;
			// The assistant took the file, or gave it back: the editor changes with it.
			if ((body.assistantWorking === true) !== assistantWorking) {
				await turnChanged(body.assistantWorking === true);
				return;
			}
			// Reading shows a version, not a session: it follows the panel to the user's own saves too.
			if (!body.shownOwn || (!editing && !onPhone && !textView && sha256 !== openedSha)) {
				// Another version than the one the editor holds is on show. An older one opens read-only
				// at once; a newer one replaces the open editor unless it has unsaved changes.
				if (!editable || !dirty) void reload();
				else changedMeanwhile = true;
			}
		} catch {
			// The next poll tries again.
		}
	}

	// The panel shows another version of this file: is the open editor still current?
	$effect(() => {
		const shown = sha256;
		if (!openedSha || shown === openedSha) return;
		void checkStatus();
	});

	/**
	 * The assistant's turn took the file or gave it back. Taking: the editor saved what the user typed
	 * (the server asked it to, before locking), so it reopens in reading, whatever was typed since is
	 * kept by the close. Giving back: it reopens for editing when the user was editing.
	 */
	async function turnChanged(working: boolean) {
		// The phone's editor and the text view open for editing by themselves (their own pencil).
		const typing = editable && (editing || onPhone || textView);
		if (working) {
			assistantWorking = true;
			resumeEditing = typing;
			editing = false;
			naming = false;
			// A pane that was only reading has nothing to close.
			if (!typing) return;
			// Nothing more is typed from here; let the editor send what it holds, then reopen.
			host.inert = true;
			const until = Date.now() + FLUSH_MS;
			while (dirty && Date.now() < until && !gone) await new Promise((r) => setTimeout(r, 200));
			if (gone) return;
		} else {
			assistantWorking = false;
			const again = resumeEditing;
			resumeEditing = false;
			editing = again && !onPhone && !textView;
			if (!again) return;
		}
		try {
			await reopen();
		} finally {
			host.inert = false;
		}
	}

	/** Reopen the version on show with the editor now asked for (reading or editing, compact or full). */
	async function reopen() {
		if (reloading) return;
		reloading = true;
		try {
			await open(sha256, messageId);
		} catch {
			fail();
		} finally {
			reloading = false;
		}
	}

	/** "Save a version": keep what the live document holds now as a version, named when the user names it. */
	let naming = $state(false);
	let versionName = $state("");
	let versionNote = $state("");
	async function saveVersion() {
		const label = versionName.trim();
		naming = false;
		versionName = "";
		try {
			const res = await fetch(`${endpoint}/snapshot`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name, ...(label ? { label } : {}) }),
			});
			if (!res.ok) throw new Error(String(res.status));
			const body = (await res.json()) as { result: "saved" | "unchanged" };
			versionNote =
				body.result === "saved"
					? m["chat.file_view.editor_version_saved"]()
					: m["chat.file_view.editor_version_nothing"]();
		} catch {
			versionNote = "";
		}
		if (versionNote) setTimeout(() => (versionNote = ""), 4000);
	}

	function startEditing() {
		editing = true;
		void reopen();
	}
	function startReading() {
		editing = false;
		void reopen();
	}
	function setLayout(layout: OfficeEditorPrefs["layout"]) {
		if (prefs.layout !== layout) {
			prefs = { ...prefs, layout };
			saveOfficeEditorPrefs(userKey, prefs);
		}
		// Both views read and edit, so the file reopens in the one asked for, in the mode it is in.
		// Clicking the view that is already chosen reopens it too: it is the way back when the editor
		// has put itself in another view (its own "desktop mode" button, a stale browser flag).
		void reopen();
	}

	/**
	 * The text view is the server's phone editor, which has a "desktop mode" button of its own that
	 * cannot be hidden in v9.3.8. Without a handler for it the API script stores a sticky "desktop"
	 * flag in this page's localStorage and reloads the whole page. With one, the press is the user
	 * asking for the full editor: the switch says Full and the file reopens in it.
	 */
	function onSwitchEditorType(event: { data?: { type?: unknown } }) {
		if (event?.data?.type !== "desktop" || onPhone || prefs.layout === "full") return;
		setLayout("full");
	}

	onMount(() => {
		onPhone = phone();
		prefs = loadOfficeEditorPrefs(userKey);
		// A flag the editor's own "desktop mode" left in an earlier version of this page would open the
		// phone editor as the full one for good.
		try {
			localStorage.removeItem("asc-force-editor-type");
		} catch {
			// No storage: nothing to clear.
		}
		void open(sha256, messageId).catch(() => fail());
		poll = setInterval(() => void checkStatus(), POLL_MS);
	});

	onDestroy(() => {
		gone = true;
		clearTimeout(readyTimer);
		clearInterval(poll);
		editor?.destroyEditor();
		editor = undefined;
		// The server saves after the editor closes; list that version in the panel once it exists.
		if (typeof window !== "undefined" && openedSha) {
			const query = new URLSearchParams({ name, sha: sessionSha || openedSha });
			const url = `${endpoint}/status?${query}`;
			let tries = 0;
			const later = setInterval(async () => {
				tries += 1;
				try {
					const res = await fetch(url);
					const body = (await res.json()) as {
						update: {
							messageId: string;
							runKey: string;
							files: MessageCodeExecutionOutputsUpdate["files"];
						} | null;
					};
					if (body.update) {
						runFiles.add(body.update.messageId, {
							type: MessageUpdateType.CodeExecution,
							subtype: MessageCodeExecutionUpdateType.Outputs,
							runKey: body.update.runKey,
							files: body.update.files,
						});
						clearInterval(later);
					}
				} catch {
					// Try again.
				}
				if (tries >= 10) clearInterval(later);
			}, 3000);
		}
	});
</script>

{#snippet layoutChoice()}
	<div
		class="ml-auto flex items-center rounded-lg border border-gray-300 p-0.5 dark:border-gray-600"
		role="group"
		aria-label={m["chat.file_view.editor_layout"]()}
	>
		{#each ["full", "text"] as const as option (option)}
			<button
				type="button"
				class="btn rounded-md px-2 py-0.5 {prefs.layout === option
					? 'bg-gray-200 font-semibold dark:bg-gray-700'
					: 'text-gray-600 dark:text-gray-300'}"
				aria-pressed={prefs.layout === option}
				onclick={() => setLayout(option)}
				data-testid="office-editor-layout-{option}"
			>
				{option === "full" ? m["chat.file_view.editor_full"]() : m["chat.file_view.editor_text"]()}
			</button>
		{/each}
	</div>
{/snippet}

<div
	class="flex h-full flex-col"
	data-testid="office-editor"
	data-phase={phase}
	data-editing={editing}
>
	{#if editable && !onPhone}
		<div
			class="flex flex-none items-center gap-2 border-b border-gray-200 px-3 py-1.5 text-xs dark:border-gray-700"
			data-testid="office-editor-bar"
		>
			{#if textView}
				<!-- The text view has its own pencil: no Edit or Reading button here. -->
				{@render layoutChoice()}
			{:else if editing}
				<button
					type="button"
					class="btn rounded-lg border border-gray-300 bg-white px-2.5 py-1 font-medium text-gray-800 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
					onclick={startReading}
					data-testid="office-editor-read"
				>
					{m["chat.file_view.editor_reading"]()}
				</button>
				{#if naming}
					<input
						type="text"
						maxlength="120"
						class="min-w-0 flex-1 rounded-lg border border-gray-300 bg-white px-2 py-1 dark:border-gray-600 dark:bg-gray-800"
						placeholder={m["chat.file_view.editor_version_name"]()}
						bind:value={versionName}
						onkeydown={(event) => {
							if (event.key === "Enter") void saveVersion();
							if (event.key === "Escape") naming = false;
						}}
						data-testid="office-editor-version-name"
					/>
					<button
						type="button"
						class="btn rounded-lg border border-blue-600 bg-blue-600 px-2.5 py-1 font-semibold text-white"
						onclick={() => void saveVersion()}
						data-testid="office-editor-version-confirm"
					>
						{m["chat.file_view.editor_version_save"]()}
					</button>
					<button type="button" class="btn px-2 py-1" onclick={() => (naming = false)}>
						{m["chat.file_view.editor_version_cancel"]()}
					</button>
				{:else}
					<button
						type="button"
						class="btn rounded-lg border border-gray-300 bg-white px-2.5 py-1 font-medium text-gray-800 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
						onclick={() => (naming = true)}
						data-testid="office-editor-save-version"
					>
						{m["chat.file_view.editor_save_version"]()}
					</button>
					{#if versionNote}
						<span role="status" class="text-gray-600 dark:text-gray-300">{versionNote}</span>
					{/if}
				{/if}
				{@render layoutChoice()}
			{:else}
				<button
					type="button"
					class="btn rounded-lg border border-blue-600 bg-blue-600 px-3 py-1 font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
					onclick={startEditing}
					disabled={assistantWorking}
					data-testid="office-editor-edit"
				>
					{m["chat.file_view.editor_edit"]()}
				</button>
				{@render layoutChoice()}
			{/if}
		</div>
	{/if}
	{#if assistantWorking}
		<div
			class="flex flex-none items-center gap-2 border-b border-blue-200 bg-blue-50 px-3 py-1.5 text-xs text-blue-900 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-200"
			role="status"
			data-testid="office-editor-assistant-working"
		>
			<span class="size-2 flex-none animate-pulse rounded-full bg-blue-600" aria-hidden="true"
			></span>
			{m["chat.file_view.editor_assistant_working"]()}
		</div>
	{/if}
	{#if typingKept}
		<div
			class="flex flex-none items-center justify-between gap-2 border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
			role="status"
			data-testid="office-editor-typing-kept"
		>
			{m["chat.file_view.editor_typing_kept"]()}
			<button type="button" class="btn px-1.5" onclick={() => (typingKept = false)}>
				{m["chat.file_view.editor_typing_kept_dismiss"]()}
			</button>
		</div>
	{/if}
	{#if changedMeanwhile}
		<div
			class="flex-none border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
			role="status"
			data-testid="office-editor-changed"
		>
			{m["chat.file_view.editor_changed_meanwhile"]()}
		</div>
	{:else if keptBoth && phase === "ready"}
		<div
			class="flex-none border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
			role="status"
			data-testid="office-editor-kept-both"
		>
			{m["chat.file_view.editor_kept_both"]()}
		</div>
	{:else if signedOut}
		<div
			class="flex-none border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
			role="status"
			data-testid="office-editor-signed-out"
		>
			{m["chat.file_view.editor_signed_out"]()}
		</div>
	{:else if !editable && phase === "ready"}
		<div
			class="flex-none border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs text-gray-600 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300"
			role="status"
			data-testid="office-editor-read-only"
		>
			{m["chat.file_view.editor_read_only"]()}
		</div>
	{/if}
	<div class="relative min-h-0 flex-1">
		{#if phase === "loading"}
			<div class="absolute inset-0 z-10 flex flex-col gap-3 bg-white p-6 dark:bg-gray-900">
				<Skeleton variant="block" height="2rem" />
				<Skeleton variant="line" width="60%" />
				<Skeleton variant="line" />
				<Skeleton variant="line" width="80%" />
			</div>
		{/if}
		<div bind:this={host} class="relative h-full w-full" data-testid="office-editor-host"></div>
	</div>
</div>

<style>
	/*
	 * The phone editor (`type: "mobile"`) puts its frame at `position: fixed`, which the full-screen
	 * pane turns into the whole window, starting below the pane's header: its bottom edge, and the
	 * round pencil that switches Word to editing, end up off the screen. The frame belongs inside
	 * the pane that holds it.
	 */
	[data-testid="office-editor-host"] :global(iframe) {
		position: absolute !important;
		inset: 0;
		width: 100%;
		height: 100%;
	}
</style>
