<script lang="ts">
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { goto } from "$app/navigation";
	import { onMount, tick } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";

	import { createChat } from "#lib/utils/chatApi.ts";
	import { ApiV3Error } from "#lib/utils/apiV3.ts";
	import ChatWindow from "#lib/components/chat/ChatWindow.svelte";
	import { findCurrentModel } from "#lib/utils/models.ts";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import { useConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { ERROR_MESSAGES, error } from "#lib/stores/errors.ts";
	import { storePendingFiles } from "#lib/utils/pendingFiles.ts";
	import { sanitizeUrlParam } from "#lib/utils/urlParams.ts";
	import { loadAttachmentsFromUrls } from "#lib/utils/loadAttachmentsFromUrls.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";

	let { data } = $props();

	const convsStore = useConversationsStore();

	let loading = $state(false);
	let files: File[] = $state([]);
	let draft = $state("");

	const settings = useSettingsStore();
	let modelId = $derived(page.params.model ?? "");
	const publicConfig = usePublicConfig();
	let modelPath = $derived(
		modelId
			.split("/")
			.map((segment) => encodeURIComponent(segment))
			.join("/")
	);

	async function createConversation(message: string, opts?: { dictated?: boolean }) {
		try {
			loading = true;

			let conversationId: string;
			try {
				conversationId = (await createChat({ model: modelId })).id;
			} catch (err) {
				if (!(err instanceof ApiV3Error)) throw err;
				error.set(m["models.chat.start_failed"]());
				console.error("Error while creating conversation: " + err.message);
				return;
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
				// The server-side default title, not a word to translate. i18n: literal
				title: "New Chat",
				model: modelId,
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
			error.set(ERROR_MESSAGES.default);
			console.error(err);
		} finally {
			loading = false;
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
					error.set(m["models.chat.attachments_failed"]({ count: result.errors.length }));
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
			if (promptQuery && !draft) {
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

		settings.instantSet({ activeModel: modelId });
	});
</script>

<svelte:head>
	<title>{modelId} - {publicConfig.PUBLIC_APP_NAME}</title>
	<meta property="og:title" content="{modelId} - {publicConfig.PUBLIC_APP_NAME}" />
	<meta property="og:type" content="website" />
	<meta
		property="og:description"
		content={m["models.chat.og_description"]({
			model: modelId,
			app: publicConfig.PUBLIC_APP_NAME,
		})}
	/>
	<meta
		property="og:image"
		content="{publicConfig.PUBLIC_ORIGIN || page.url.origin}{base}/models/{modelPath}/thumbnail.png"
	/>
	<meta property="og:image:alt" content="{modelId} - {publicConfig.PUBLIC_APP_NAME}" />
	<meta property="og:image:width" content="1200" />
	<meta property="og:image:height" content="648" />
	<meta property="og:url" content={page.url.href} />
	<meta property="og:site_name" content={publicConfig.PUBLIC_APP_NAME} />
	<meta name="twitter:card" content="summary_large_image" />

	<meta name="twitter:title" content="{modelId} - {publicConfig.PUBLIC_APP_NAME}" />

	<meta
		name="twitter:description"
		content={m["models.chat.og_description"]({
			model: modelId,
			app: publicConfig.PUBLIC_APP_NAME,
		})}
	/>
	<meta
		name="twitter:image"
		content="{publicConfig.PUBLIC_ORIGIN || page.url.origin}{base}/models/{modelPath}/thumbnail.png"
	/>
	<meta name="twitter:image:alt" content="{modelId} - {publicConfig.PUBLIC_APP_NAME}" />
</svelte:head>

<ChatWindow
	onmessage={(message, opts) => createConversation(message, opts)}
	{loading}
	currentModel={findCurrentModel(data.models, data.oldModels, modelId)}
	models={data.models}
	bind:files
	bind:draft
/>
