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
	import { editorTypeFor } from "$lib/utils/officeViewer";
	import { loadEuroOfficeApi, type DocEditorHandle } from "./euroOffice/loadApi";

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

	let host: HTMLDivElement;
	let editor: DocEditorHandle | undefined;
	let phase = $state<"loading" | "ready" | "error">("loading");
	// The assistant wrote a newer version while the user has unsaved changes in the editor.
	let changedMeanwhile = $state(false);
	// This version holds the user's changes made while the assistant was editing the same file.
	let keptBoth = $state(false);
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
	const POLL_MS = 4000;
	const endpoint = $derived(`${base}/conversation/${conversationId}/euro-office`);

	function fail() {
		if (gone || phase === "ready") return;
		phase = "error";
		onfail();
	}

	async function open(shaToOpen: string, messageToOpen: string) {
		const mobile = editorTypeFor(window.matchMedia("(max-width: 767px)").matches) === "mobile";
		const res = await fetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name,
				sha256: shaToOpen,
				messageId: messageToOpen,
				mode: editable ? "edit" : "view",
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
		};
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
			const query = new URLSearchParams({ name, sha: openedSha, shown: sha256 });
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
				update: {
					messageId: string;
					runKey: string;
					files: MessageCodeExecutionOutputsUpdate["files"];
				} | null;
			};
			// The editor was reopened while this was in flight: the answer is about the one that went.
			if (asked !== openedSha) return;
			if (body.update) {
				runFiles.add(body.update.messageId, {
					type: MessageUpdateType.CodeExecution,
					subtype: MessageCodeExecutionUpdateType.Outputs,
					runKey: body.update.runKey,
					files: body.update.files,
				});
			}
			if (!body.shownOwn) {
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

	onMount(() => {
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
			const query = new URLSearchParams({ name, sha: openedSha });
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

<div class="flex h-full flex-col" data-testid="office-editor" data-phase={phase}>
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
		<div bind:this={host} class="h-full w-full" data-testid="office-editor-host"></div>
	</div>
</div>
