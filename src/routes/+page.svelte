<script lang="ts">
	import { ApiV3Error } from "#lib/utils/apiV3.ts";
	import { deleteChat } from "#lib/utils/chatApi.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { goto } from "$app/navigation";
	import { takeAbandonedFirstChat } from "#lib/stores/abandonedChat.ts";
	import { base } from "#lib/utils/base.ts";
	import { page } from "$app/state";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";

	const publicConfig = usePublicConfig();

	import ChatWindow from "#lib/components/chat/ChatWindow.svelte";
	import { ERROR_MESSAGES, error } from "#lib/stores/errors.ts";
	import { storePendingFiles } from "#lib/utils/pendingFiles.ts";
	import superjson from "superjson";
	import {
		seedPendingConversation,
		type ConversationData,
	} from "#lib/utils/pendingConversation.ts";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { findCurrentModel } from "#lib/utils/models.ts";
	import { sanitizeUrlParam } from "#lib/utils/urlParams.ts";
	import { onMount, tick } from "svelte";
	import { loading } from "#lib/stores/loading.ts";
	import { loadAttachmentsFromUrls } from "#lib/utils/loadAttachmentsFromUrls.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";
	import AgentsFirstRun from "#lib/components/code/AgentsFirstRun.svelte";
	import { codeNav } from "#lib/stores/codeNav.svelte.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";

	let { data } = $props();

	const convsStore = useConversationsStore();

	let hasModels = $derived(Boolean(data.models?.length));
	// The sidebar is on Agents but no computer is paired: say what an agent is
	// instead of showing the ordinary chat first screen.
	let agentsFirstRun = $derived(
		data.codeAgentsEnabled === true &&
			codeNav.view === "agents" &&
			codeReauth.checked &&
			!codeReauth.required &&
			!codeDeviceList.loading &&
			codeDeviceList.devices.length === 0
	);
	let files: File[] = $state([]);
	let draft = $state("");
	// Bases picked from the composer's knowledge submenu while no conversation
	// exists yet: they ride into the create request, so the conversation is
	// attached before its first turn is ever generated.
	let knowledgeBases: { id: string; name: string }[] = $state([]);
	// Deciding up front: the composer pill for the chat about to be created,
	// starting at the app default. Only an explicit toggle rides into the
	// create request (tracked separately below) — untouched, the new chat
	// simply inherits the setting live, so a later default change still
	// applies to it. The toggle changes only this draft, never the default.
	let autoApproveTools: boolean = $state(false);
	let toolApprovalSeeded = $state(false);
	let toolApprovalBaseline = $state(false);
	let toolApprovalTouched = $state(false);

	const settings = useSettingsStore();

	async function createConversation(message: string, opts?: { dictated?: boolean }) {
		try {
			$loading = true;

			// The last first-send that failed left an empty chat behind: drop it so
			// retrying here does not pile up chats with the same title.
			const leftover = takeAbandonedFirstChat();
			if (leftover) {
				try {
					// An answer of any kind means there is nothing left to show.
					await deleteChat(leftover).catch((err) => {
						if (!(err instanceof ApiV3Error)) throw err;
					});
					convsStore.remove(leftover);
				} catch {
					// Best effort: a stray empty chat is only clutter.
				}
			}

			// check if $settings.activeModel is a valid model
			// else check if it's an assistant, and use that model
			// else use the first model

			const validModels = data.models.map((model) => model.id);

			let model;
			if (validModels.includes($settings.activeModel)) {
				model = $settings.activeModel;
			} else {
				model = data.models[0].id;
			}
			const createBody = JSON.stringify({
				model,
				knowledgeBaseIds: knowledgeBases.map((base) => base.id),
				// An explicit up-front choice becomes the new chat's override;
				// untouched, the field stays absent and the chat inherits.
				...(toolApprovalTouched
					? {
							toolApprovalOverride: autoApproveTools ? "always-allow" : "manual",
						}
					: {}),
			});

			let res = await fetch(`${base}/conversation`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: createBody,
			});

			if (!res.ok) {
				let errorMessage = ERROR_MESSAGES.default;
				try {
					const json = await res.json();
					errorMessage = json.message || errorMessage;
				} catch {
					// Response wasn't JSON (e.g., HTML error page)
					if (res.status === 401) {
						errorMessage = ERROR_MESSAGES.authOnly;
					}
				}
				error.set(errorMessage);
				console.error("Error while creating conversation: ", errorMessage);
				// A failed send keeps its draft: the composer already cleared,
				// so put the text back (persistence re-saves it from there).
				draft = message;
				return;
			}

			const { conversationId, conversation, replaced } = await res.json();
			// Failed first chats the server replaced with this one.
			if (Array.isArray(replaced)) for (const id of replaced) convsStore.remove(id);

			// The create response embeds the conversation payload; hand it to the
			// conversation page as a one-shot seed so its load skips the GET and
			// the first generation request starts one round-trip sooner.
			if (typeof conversation === "string") {
				try {
					seedPendingConversation(conversationId, superjson.parse<ConversationData>(conversation));
				} catch {
					// Malformed seed: the page load falls back to a normal fetch.
				}
			}

			// Pass the first message text via SvelteKit history state (JSON-serializable).
			// File objects are not serializable, so they are stored in a client-side Map
			// keyed by a random nonce; the nonce travels with the history state and is
			// consumed once by the conversation page.
			const pendingFilesNonce = files.length > 0 ? storePendingFiles(files) : undefined;

			// Optimistically prepend the new conversation to the sidebar immediately so
			// it appears before the first message starts streaming. "New Chat" matches
			// the server-side default title; the real title arrives via a Title stream
			// update once the LLM generates one.
			convsStore.prepend({
				id: conversationId,
				title: m["app.default_chat_title"](),
				model,
				updatedAt: new Date(),
				lastActivityAt: new Date(),
			});
			await goto(`${base}/conversation/${conversationId}`, {
				state: {
					pendingMessage: message,
					pendingFilesNonce,
					...(opts?.dictated ? { pendingDictated: true } : {}),
				},
			});
		} catch (err) {
			error.set((err as Error).message || ERROR_MESSAGES.default);
			console.error(err);
			// A failed send keeps its draft — see above.
			draft = message;
		} finally {
			$loading = false;
		}
	}

	onMount(async () => {
		try {
			// Check if auth is required before processing any query params
			const hasQ = page.url.searchParams.has("q");
			const hasPrompt = page.url.searchParams.has("prompt");
			const hasAttachments = page.url.searchParams.has("attachments");

			if ((hasQ || hasPrompt || hasAttachments) && requireAuthUser()) {
				return; // Redirecting to login, will return to this URL after
			}

			// Handle attachments parameter first
			if (hasAttachments) {
				const result = await loadAttachmentsFromUrls(page.url.searchParams);
				files = result.files;

				// Show errors if any
				if (result.errors.length > 0) {
					console.error("Failed to load some attachments:", result.errors);
					error.set(m["app.home.attachments_failed"]({ count: result.errors.length }));
				}

				// Clean up URL
				const url = new URL(page.url.href);
				url.searchParams.delete("attachments");
				history.replaceState({}, "", url);
			}

			const query = sanitizeUrlParam(page.url.searchParams.get("q"));
			if (query) {
				void createConversation(query);
				const url = new URL(page.url.href);
				url.searchParams.delete("q");
				tick().then(() => {
					goto(url, { shallow: true, replace: true, state: page.state });
				});
				return;
			}

			const promptQuery = sanitizeUrlParam(page.url.searchParams.get("prompt"));
			if (promptQuery) {
				// An explicit shared prompt wins over a restored home draft.
				draft = promptQuery;
				const url = new URL(page.url.href);
				url.searchParams.delete("prompt");
				tick().then(() => {
					goto(url, { shallow: true, replace: true, state: page.state });
				});
			}
		} catch (err) {
			console.error("Failed to process URL parameters:", err);
		}
	});

	let currentModel = $derived(findCurrentModel(data.models, data.oldModels, $settings.activeModel));

	// Same guard for the tool-approval pill: it starts at the setting, and
	// the baseline remembers what "untouched" looked like so toggling twice
	// back counts as untouched again.
	$effect(() => {
		if (toolApprovalSeeded) return;
		autoApproveTools = $settings.toolApprovalPolicy === "always-allow";
		toolApprovalBaseline = autoApproveTools;
		toolApprovalSeeded = true;
	});
	$effect(() => {
		if (!toolApprovalSeeded) return;
		toolApprovalTouched = autoApproveTools !== toolApprovalBaseline;
	});
</script>

<svelte:head>
	<title>{publicConfig.PUBLIC_APP_NAME}</title>
</svelte:head>

{#if agentsFirstRun}
	<div class="flex h-full min-h-0 flex-1"><AgentsFirstRun /></div>
{:else if hasModels}
	<ChatWindow
		onmessage={(message, opts) => createConversation(message, opts)}
		loading={$loading}
		{currentModel}
		models={data.models}
		bind:files
		bind:draft
		bind:knowledgeBases
		bind:autoApproveTools
	/>
{:else}
	<div class="mx-auto my-20 max-w-xl rounded-xl border p-6 text-center dark:border-gray-700">
		<h2 class="mb-2 text-xl font-semibold">{m["app.home.no_models"]()}</h2>
		<p class="text-gray-600 dark:text-gray-300">
			{m["app.home.no_models_detail"]()}
		</p>
	</div>
{/if}
