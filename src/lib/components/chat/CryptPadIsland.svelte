<!--
	A Word, Excel or PowerPoint file in CryptPad's editors, inside the side pane.

	The page asks Cerea for the session (`POST /conversation/<id>/cryptpad`: script URL, collaborative
	key, document link), loads CryptPad's `cryptpad-api.js` and calls it. CryptPad frames its own editor
	(its origin, not Cerea's), converts the file in the browser and hands the whole file back every few
	seconds while it changes (`onSave`). Those autosaves go to Cerea as the file's working copy, not as
	versions; closing the editor (or the model reading the file) turns the working copy into a version.
	A newer version written by someone else (the model) is reloaded into the editor at once when
	nothing is unsaved, else offered. When the editor cannot load the file, `onfail` lets the caller
	show the ordinary preview instead.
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
	import { loadCryptpadApi } from "./cryptpad/loadApi";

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
	let phase = $state<"loading" | "ready" | "error">("loading");
	let newer = $state(false);
	let gone = false;
	// The version the editor was opened on, and the versions the panel has shown since (saves of its own).
	let openedSha = "";
	let openedMessageId = "";
	let dirty = false;
	// At least one autosave reached Cerea in this session: closing commits it as a version.
	let saved = false;
	let readyTimer: ReturnType<typeof setTimeout> | undefined;
	let poll: ReturnType<typeof setInterval> | undefined;
	// A big workbook takes a while to open; past this the preview takes over.
	const OPEN_TIMEOUT_MS = 90_000;
	const POLL_MS = 4000;
	const endpoint = $derived(`${base}/conversation/${conversationId}/cryptpad`);

	function fail() {
		if (gone || phase === "ready") return;
		phase = "error";
		onfail();
	}

	async function open(shaToOpen: string, messageToOpen: string) {
		const res = await fetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name,
				sha256: shaToOpen,
				messageId: messageToOpen,
				lang: activeLocale().startsWith("it") ? "it" : "en",
			}),
		});
		if (!res.ok) throw new Error(`session ${res.status}`);
		const session = (await res.json()) as {
			apiUrl: string;
			publicUrl: string;
			config: Record<string, unknown>;
		};
		const api = await loadCryptpadApi(session.apiUrl);
		if (gone) return;
		host.replaceChildren();
		const mount = document.createElement("div");
		mount.id = `cp_${Math.random().toString(36).slice(2)}`;
		mount.style.height = "100%";
		host.appendChild(mount);
		openedSha = shaToOpen;
		openedMessageId = messageToOpen;
		dirty = false;
		newer = false;
		phase = "loading";
		clearTimeout(readyTimer);
		readyTimer = setTimeout(fail, OPEN_TIMEOUT_MS);
		const saveUrl = `${endpoint}/save?${new URLSearchParams({
			name,
			sha: shaToOpen,
			messageId: messageToOpen,
		})}`;
		void api(session.publicUrl, mount.id, {
			...session.config,
			events: {
				onDocumentReady: () => {
					phase = "ready";
					clearTimeout(readyTimer);
				},
				// CryptPad's autosave: the whole file, every few seconds while it changes.
				onSave: (blob: Blob, done?: () => void) => {
					void fetch(saveUrl, { method: "POST", body: blob })
						.then(() => {
							saved = true;
						})
						.catch(() => undefined)
						.finally(() => done?.());
				},
				onHasUnsavedChanges: (unsaved: boolean) => {
					dirty = unsaved === true;
					if (!dirty && newer && !gone) void reload();
				},
				onError: () => {
					clearTimeout(readyTimer);
					fail();
				},
			},
		}).catch(() => fail());
	}

	/** Open the version the panel now shows (the model wrote one, or a restore happened). */
	let reloading = false;
	async function reload() {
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

	/** Tell the panel about versions the server stored for this editor session. */
	async function checkStatus() {
		if (gone || !openedSha) return;
		try {
			const query = new URLSearchParams({
				name,
				sha: openedSha,
				messageId: openedMessageId,
				shown: sha256,
			});
			const res = await fetch(`${endpoint}/status?${query}`);
			if (!res.ok || gone) return;
			const body = (await res.json()) as {
				shownOwn: boolean;
				update: { runKey: string; files: MessageCodeExecutionOutputsUpdate["files"] } | null;
			};
			if (body.update) {
				runFiles.add(openedMessageId, {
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
				else newer = true;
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

	/** Turn the working copy into a version (the editor is closing, or the file is being replaced). */
	function commit() {
		if (!saved) return;
		saved = false;
		void fetch(`${endpoint}/commit?${new URLSearchParams({ name })}`, {
			method: "POST",
			keepalive: true,
		}).catch(() => undefined);
	}

	onDestroy(() => {
		gone = true;
		clearTimeout(readyTimer);
		clearInterval(poll);
		host?.replaceChildren();
		commit();
		// List the version the commit stored in the panel once it exists.
		if (typeof window !== "undefined" && openedSha) {
			const query = new URLSearchParams({ name, sha: openedSha, messageId: openedMessageId });
			const url = `${endpoint}/status?${query}`;
			let tries = 0;
			const later = setInterval(async () => {
				tries += 1;
				try {
					const res = await fetch(url);
					const body = (await res.json()) as {
						update: { runKey: string; files: MessageCodeExecutionOutputsUpdate["files"] } | null;
					};
					if (body.update) {
						runFiles.add(openedMessageId, {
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

<div class="flex h-full flex-col" data-testid="cryptpad-editor" data-phase={phase}>
	{#if newer}
		<div
			class="flex flex-none items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
			role="status"
		>
			<span class="min-w-0 flex-1">{m["chat.file_view.newer_version"]()}</span>
			<button
				type="button"
				class="inline-flex flex-none items-center rounded-lg border border-amber-600 bg-white px-2.5 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100 dark:bg-amber-900 dark:text-amber-50"
				onclick={() => void reload()}
				data-testid="cryptpad-reload"
			>
				{m["chat.file_view.reload"]()}
			</button>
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
		<div bind:this={host} class="h-full w-full" data-testid="cryptpad-host"></div>
	</div>
</div>
