<script lang="ts">
	import type { SessionsDecision } from "#lib/stores/startedSessions.svelte.ts";
	import { changeChat, deleteChat, refusalMessage, renameRefusal } from "#lib/utils/chatApi.ts";
	import { m } from "#lib/paraglide/messages.js";
	import "../styles/main.css";

	import { onDestroy, onMount } from "svelte";
	import { browser } from "$app/env";
	import { afterNavigate, beforeNavigate, goto, invalidateAll } from "$app/navigation";
	import { base } from "#lib/utils/base.ts";
	import { page, updated } from "$app/state";

	import { error } from "#lib/stores/errors.ts";
	import { createSettingsStore } from "#lib/stores/settings.ts";
	import { applyPalette } from "#lib/utils/palettes.ts";
	import { settleStalePaneEntries } from "#lib/utils/paneHistory.svelte.ts";
	import { setHapticsEnabled } from "#lib/utils/haptics.ts";
	import { initWithServers } from "#lib/stores/mcpServers.ts";
	import { getExecutionSession } from "#lib/utils/execution/runtime.ts";
	import { pypiInstallEffective } from "#lib/utils/execution/pypiInstall.ts";
	import {
		setClientCodeFencesRun,
		setClientExecutionBackend,
	} from "#lib/utils/execution/backend.svelte.ts";
	import { runTimeoutMsFromSeconds } from "#lib/utils/execution/protocol.ts";

	import Toast from "#lib/components/Toast.svelte";
	import NotificationToasts from "#lib/components/NotificationToasts.svelte";
	import GenerationLiveWatcher from "#lib/components/GenerationLiveWatcher.svelte";
	import UpdateBanner from "#lib/components/UpdateBanner.svelte";
	import { watchChunkErrors } from "#lib/utils/appReload.ts";
	import { onAppResume } from "#lib/utils/appResume.ts";
	import NavMenu from "#lib/components/NavMenu.svelte";
	import CommandPalette from "#lib/components/CommandPalette.svelte";
	import HelpSpotlight from "#lib/components/help/HelpSpotlight.svelte";
	import { regenerateChatTitle } from "#lib/utils/regenerateTitle.ts";
	import NeedsYouShell from "#lib/components/code/NeedsYouShell.svelte";
	import NavigationLoadingBar from "#lib/components/NavigationLoadingBar.svelte";
	import MobileNav from "#lib/components/MobileNav.svelte";
	import ExpandNavigation from "#lib/components/ExpandNavigation.svelte";
	import DynamicBackground from "#lib/components/DynamicBackground.svelte";
	import { setContext } from "svelte";
	import { isAborted } from "#lib/stores/isAborted.ts";
	import { codeNav } from "#lib/stores/codeNav.svelte.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";
	import { createConversationsStore } from "#lib/stores/conversations.svelte.ts";
	import { chatDeleted, chatRenamed } from "#lib/stores/chatSync.ts";
	import { lastChat } from "#lib/stores/lastChat.svelte.ts";
	import { followChats, readingEverything } from "#lib/stores/chatFollow.ts";
	import { createActiveGenerationsStore } from "#lib/stores/activeGenerations.svelte.ts";
	import { projectTitle } from "#lib/stores/projectTitle.ts";
	import { createNotificationsStore } from "#lib/stores/notifications.svelte.ts";
	import { initAppViewport } from "#lib/utils/appViewport.ts";
	import { adoptServerLocale } from "#lib/i18n/locale.ts";

	let { data = $bindable(), children } = $props();

	// Before anything below reads a message: the browser answers with the language
	// the server rendered in, so hydration produces the HTML it was sent.
	adoptServerLocale(data.locale);

	setContext("publicConfig", data.publicConfig);

	const publicConfig = data.publicConfig;

	const convsStore = createConversationsStore();
	// Cross-conversation generation liveness: the watcher (mounted below) feeds both.
	createActiveGenerationsStore();
	createNotificationsStore();
	// Synchronous seed for SSR: $effect is stripped by the server-side compiler,
	// so we must call init() immediately to populate the list on first paint.
	// The $effect below handles client-side resyncs when data.conversations
	// reference changes after subsequent invalidations.
	// Last-write-wins from server is acceptable; see conversations.svelte.ts.
	convsStore.init(data.conversations, data.conversationsNextCursor);

	$effect(() => {
		convsStore.init(data.conversations, data.conversationsNextCursor);
	});

	let isNavCollapsed = $state(false);
	let cleanupAppViewport: (() => void) | undefined;

	let errorToastTimeout: ReturnType<typeof setTimeout>;
	let currentError: string | undefined = $state();

	async function onError() {
		// If a new different error comes, wait for the current error to hide first
		if ($error && currentError && $error !== currentError) {
			clearTimeout(errorToastTimeout);
			currentError = undefined;
			await new Promise((resolve) => setTimeout(resolve, 300));
		}

		currentError = $error;

		errorToastTimeout = setTimeout(() => {
			$error = undefined;
			currentError = undefined;
		}, 5000);
	}

	async function deleteConversation(id: string, sessions: SessionsDecision) {
		deleteChat(id, sessions.agents)
			.then(async () => {
				sessions.deleted();
				chatDeleted(convsStore, id);

				if (page.params.id === id) {
					await goto(`${base}/`, { refreshAll: true });
				}
			})
			.catch((err) => {
				console.error(err);
				$error = refusalMessage(err, m["nav.projects.delete_chat_failed"]());
			});
	}

	async function editConversationTitle(id: string, title: string) {
		changeChat(id, { title })
			.then(async () => {
				chatRenamed(convsStore, id, title);
			})
			.catch((err) => {
				console.error(err);
				$error = renameRefusal(err, m["nav.projects.rename_failed"]());
			});
	}

	async function regenerateTitle(id: string) {
		try {
			convsStore.update(id, { title: await regenerateChatTitle(id) });
		} catch (err) {
			$error = refusalMessage(err, m["app.nav_item.regenerate_failed"]());
		}
	}

	// Global keyboard shortcut: New Chat (Ctrl/Cmd + Shift + O)
	const onKeydown = (e: KeyboardEvent) => {
		// Ignore when a modal has focus (app is inert)
		const appEl = document.getElementById("app");
		if (appEl?.hasAttribute("inert")) return;

		const oPressed = e.key?.toLowerCase() === "o";
		const metaOrCtrl = e.metaKey || e.ctrlKey;
		if (oPressed && e.shiftKey && metaOrCtrl) {
			e.preventDefault();
			isAborted.set(true);
			if (requireAuthUser()) return;
			goto(`${base}/`, { refreshAll: true });
		}
	};

	// A deploy happened since this tab loaded (see kit.version in
	// vite.config.ts): load the next page from the server, with the new
	// client, instead of navigating inside the old one.
	beforeNavigate(({ willUnload, to, shallow, type }) => {
		if (shallow && type === "goto") return;
		if (updated.current && !willUnload && to?.url) location.href = to.url.href;
	});

	// Settings, Resources and Administration offer the way back to the chat the user came from.
	afterNavigate(({ to, type }) => {
		if (type === "enter") lastChat.restore();
		if (to?.url) lastChat.visit(to.url);
	});

	const cleanups: Array<() => void> = [];

	onDestroy(() => {
		for (const stop of cleanups) stop();
		clearTimeout(errorToastTimeout);
		cleanupAppViewport?.();
		if (browser) window.removeEventListener("keydown", onKeydown, { capture: true });
	});

	$effect(() => {
		if ($error) onError();
	});

	// Where code runs, before any child decides whether to run, resume or hint.
	setClientExecutionBackend(data.codeExecution);
	setClientCodeFencesRun(data.codeFencesRun);
	$effect(() => {
		setClientExecutionBackend(data.codeExecution);
		setClientCodeFencesRun(data.codeFencesRun);
	});

	const settings = createSettingsStore(data.settings);

	$effect(() => {
		setHapticsEnabled($settings.hapticsEnabled);
	});

	// The server renders <html> with the saved palette; this keeps it in step
	// when the person picks another one, so a choice applies without a reload.
	$effect(() => {
		applyPalette(document.documentElement, $settings);
	});

	// The effective PyPI-install flag is on unless the user turned it off AND the
	// deployment not having killed it (data.pyodidePyPiInstallAllowed, from
	// FeatureFlags — computed server-side from CHAT_PYODIDE_PYPI_DISABLED).
	// Re-evaluated on every relevant change so toggling the setting takes
	// effect immediately, without a page reload or a fresh sandbox session.
	$effect(() => {
		getExecutionSession()?.configure(
			pypiInstallEffective(data.pyodidePyPiInstallAllowed, $settings.pyodidePyPiInstallEnabled),
			runTimeoutMsFromSeconds(data.codeRunTimeoutSeconds)
		);
	});

	onMount(async () => {
		// The page is interactive: every component has mounted and its handlers are
		// attached. Until now the server-rendered HTML is visible but a click on it
		// is lost. `load` does not say so (nothing delays it once no image is in the
		// shell), so the e2e fixtures wait for this attribute after a navigation.
		document.documentElement.dataset.hydrated = "true";
		// A reload with the phone's side pane open left its history entry behind.
		settleStalePaneEntries();
		// A lazily loaded chunk that 404s after a deploy: reload the page once.
		const stopChunkWatch = watchChunkErrors();
		// A tab or PWA that slept (or lost the network) re-reads what the
		// server knows — session, conversations — instead of showing a stale,
		// broken shell until someone reloads.
		const stopResume = onAppResume(() => readingEverything(invalidateAll()));
		cleanups.push(stopChunkWatch, stopResume);
		// The user's other windows and devices change chats too.
		if (data.user) cleanups.push(followChats(convsStore));
		// Measure the window's real height for the shell (see appViewport):
		// `100dvh` can go stale when an Android PWA returns from the login
		// Custom Tab, cutting the composer off with no way to scroll it back.
		cleanupAppViewport = initAppViewport();
		// Seed the MCP store from the SSR payload before anything else runs.
		// onMount never fires during SSR, so this matches the server-rendered HTML
		// (stores at defaults) and avoids hydration mismatches in NavMenu / ChatWindow.
		// The layout onMount fires after child onMounts (Svelte 5 order), but that
		// is fine: writeMessage's mcpServersLoaded gate is an async Promise/subscriber,
		// so when initWithServers sets mcpServersLoaded=true synchronously here, the
		// subscriber resolves immediately without any added network latency.
		initWithServers(data.mcpBaseServers ?? []);

		if (page.url.searchParams.has("model")) {
			await settings
				.instantSet({
					activeModel: page.url.searchParams.get("model") ?? $settings.activeModel,
				})
				.then(async () => {
					const query = new URLSearchParams(page.url.searchParams.toString());
					query.delete("model");
					await goto(`${base}/?${query.toString()}`, {
						refreshAll: true,
					});
				});
		}

		if (page.url.searchParams.has("token")) {
			const token = page.url.searchParams.get("token");

			await fetch(`${base}/api/user/validate-token`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token }),
			}).then(() => {
				goto(`${base}/`, { refreshAll: true });
			});
		}

		window.addEventListener("keydown", onKeydown, { capture: true });
	});

	let mobileNavTitle = $derived(
		["/models", "/privacy"].includes(page.route.id ?? "")
			? ""
			: page.route.id === "/projects/[id]"
				? $projectTitle || m["app.layout.project"]()
				: page.route.id === "/code"
					? // The agent screen names itself once the daemon answers.
						codeNav.agentTitle || m["app.layout.agents"]()
					: // An older chat is not among those the sidebar has loaded: the page knows its title.
						(convsStore.list.find((conv) => conv.id === page.params.id)?.title ??
						convsStore.titles[page.params.id ?? ""] ??
						(page.route.id === "/conversation/[id]" ? page.data.title : undefined))
	);
</script>

<svelte:head>
	<title>{m["app.layout.title"]({ name: publicConfig.PUBLIC_APP_NAME })}</title>
	<meta name="description" content={publicConfig.PUBLIC_APP_DESCRIPTION} />

	<!-- use those meta tags everywhere except on special listing pages -->
	<!-- feel free to refacto if there's a better way -->
	{#if !page.url.pathname.includes("/models/")}
		<meta name="twitter:card" content="summary_large_image" />
		<meta
			name="twitter:title"
			content={m["app.layout.title"]({ name: publicConfig.PUBLIC_APP_NAME })}
		/>
		<meta name="twitter:description" content={publicConfig.PUBLIC_APP_DESCRIPTION} />
		<meta
			name="twitter:image"
			content="{publicConfig.PUBLIC_ORIGIN ||
				page.url.origin}{publicConfig.assetPath}/thumbnail.png"
		/>
		<meta
			name="twitter:image:alt"
			content={m["app.layout.preview"]({ name: publicConfig.PUBLIC_APP_NAME })}
		/>
		<meta
			property="og:title"
			content={m["app.layout.title"]({ name: publicConfig.PUBLIC_APP_NAME })}
		/>
		<meta property="og:type" content="website" />
		<meta property="og:url" content="{publicConfig.PUBLIC_ORIGIN || page.url.origin}{base}" />
		<meta property="og:image" content="{publicConfig.assetPath}/thumbnail.png" />
		<meta property="og:description" content={publicConfig.PUBLIC_APP_DESCRIPTION} />
		<meta property="og:site_name" content={publicConfig.PUBLIC_APP_NAME} />
		<meta property="og:locale" content={data.locale === "it" ? "it_IT" : "en_US"} />
	{/if}
	<link rel="icon" href="{publicConfig.assetPath}/icon.svg?v=2" type="image/svg+xml" />
	{#if publicConfig.PUBLIC_ORIGIN}
		<link
			rel="icon"
			href="{publicConfig.assetPath}/favicon.svg?v=2"
			type="image/svg+xml"
			media="(prefers-color-scheme: light)"
		/>
		<link
			rel="icon"
			href="{publicConfig.assetPath}/favicon-dark.svg?v=2"
			type="image/svg+xml"
			media="(prefers-color-scheme: dark)"
		/>
	{:else}
		<link rel="icon" href="{publicConfig.assetPath}/favicon-dev.svg?v=2" type="image/svg+xml" />
	{/if}
	<link rel="apple-touch-icon" href="{publicConfig.assetPath}/apple-touch-icon.png?v=2" />
	<!-- The manifest is served from a route (base-aware URLs). -->
	<link rel="manifest" href="{base}/manifest.webmanifest" />

	{#if publicConfig.PUBLIC_PLAUSIBLE_SCRIPT_URL}
		<script async src={publicConfig.PUBLIC_PLAUSIBLE_SCRIPT_URL}></script>
	{/if}

	{#if publicConfig.PUBLIC_APPLE_APP_ID}
		<meta name="apple-itunes-app" content={`app-id=${publicConfig.PUBLIC_APPLE_APP_ID}`} />
	{/if}
</svelte:head>

<NavigationLoadingBar />
<CommandPalette conversations={convsStore.list} gatewayIsAdmin={data.gatewayIsAdmin} />
<HelpSpotlight />

<!--
	The Starlight pattern paints the page behind everything (Settings →
	Appearance → Background pattern). A fixed layer at z-index 0, so the shell
	above it keeps every surface it owns; mounted only while chosen.
-->
{#if $settings.background === "starlight"}
	<DynamicBackground />
{/if}

<!--
	The shell is overflow-hidden and must never scroll, but the browser still
	scrolls such boxes for a hash jump, scrollIntoView or a focus — which slid
	the whole app up and left the screen blank under it (Settings →
	#tool-approvals on a phone). Snap it back whenever that happens.
-->
<div
	onscroll={(e) => {
		const shell = e.currentTarget;
		if (shell.scrollTop !== 0) shell.scrollTop = 0;
		if (shell.scrollLeft !== 0) shell.scrollLeft = 0;
	}}
	class="fixed grid h-[var(--app-dvh,100dvh)] w-screen grid-cols-1 grid-rows-[auto_1fr] overflow-hidden pb-[env(safe-area-inset-bottom)] text-smd {!isNavCollapsed
		? 'md:grid-cols-[var(--nav-width)_1fr]'
		: 'md:grid-cols-[0px_1fr]'} transition-[300ms] [transition-property:grid-template-columns] md:grid-rows-[1fr] dark:text-gray-300"
>
	<ExpandNavigation
		isCollapsed={isNavCollapsed}
		onClick={() => (isNavCollapsed = !isNavCollapsed)}
		classNames="absolute inset-y-0 z-10 my-auto {!isNavCollapsed
			? 'left-(--nav-width)'
			: 'left-0'} *:transition-transform"
	/>

	<MobileNav title={mobileNavTitle}>
		<NavMenu
			conversations={convsStore.list}
			nextCursor={convsStore.nextCursor}
			user={data.user}
			gatewayIsAdmin={data.gatewayIsAdmin}
			codeAgentsEnabled={data.codeAgentsEnabled}
			ondeleteConversation={(id, sessions) => deleteConversation(id, sessions)}
			oneditConversationTitle={(payload) => editConversationTitle(payload.id, payload.title)}
			onregenerateTitle={(id) => regenerateTitle(id)}
		/>
	</MobileNav>
	<nav
		class="app-sidebar grid max-h-dvh grid-cols-1 grid-rows-[auto_1fr_auto] overflow-hidden *:w-(--nav-width) max-md:hidden"
	>
		<NavMenu
			conversations={convsStore.list}
			nextCursor={convsStore.nextCursor}
			user={data.user}
			gatewayIsAdmin={data.gatewayIsAdmin}
			codeAgentsEnabled={data.codeAgentsEnabled}
			ondeleteConversation={(id, sessions) => deleteConversation(id, sessions)}
			oneditConversationTitle={(payload) => editConversationTitle(payload.id, payload.title)}
			onregenerateTitle={(id) => regenerateTitle(id)}
		/>
	</nav>
	{#if currentError}
		<Toast message={currentError} />
	{/if}
	<GenerationLiveWatcher />
	<NotificationToasts />
	<UpdateBanner show={updated.current} />
	<!-- The main column: the app-wide Needs-you bar (nothing, until an agent
	     asks) above the page. The inner grid is the cell the page always had,
	     so a page lays out exactly as it did when it was a child of the shell.
	     Both wrappers are pointer-events-none and hand the page's own roots
	     pointer events back (at zero specificity, so a root that sets its own,
	     like the chat's, keeps it): the chat's message column paints below
	     in-flow boxes, and a wrapper that took clicks would swallow the
	     composer's. The bar re-enables its own. -->
	<div class="pointer-events-none flex min-h-0 min-w-0 flex-col">
		<NeedsYouShell enabled={data.codeAgentsEnabled === true} />
		<div
			class="pointer-events-none grid min-h-0 min-w-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] [:where(&)>*]:pointer-events-auto"
		>
			{@render children?.()}
		</div>
	</div>

	{#if publicConfig.PUBLIC_PLAUSIBLE_SCRIPT_URL}
		<script>
			((window.plausible =
				window.plausible ||
				function () {
					(plausible.q = plausible.q || []).push(arguments);
				}),
				(plausible.init =
					plausible.init ||
					function (i) {
						plausible.o = i || {};
					}));
			plausible.init();
		</script>
	{/if}
</div>
