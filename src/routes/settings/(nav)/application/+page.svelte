<script lang="ts">
	import { SELECT_NATIVE } from "$lib/components/overlay/styles";
	import Select from "$lib/components/Select.svelte";
	import { APP_VERSION } from "$lib/utils/appVersion";
	import LucideTrash2 from "~icons/lucide/trash-2";

	import { useSettingsStore } from "$lib/stores/settings";
	import { m } from "$lib/paraglide/messages";
	import { forgetLocaleCookie, localeLabel, rememberLocaleCookie } from "$lib/i18n/locale";
	import { parseLocale, selectableLocales } from "$lib/i18n/resolve";
	import type { StreamingMode } from "$lib/types/Settings";
	import LocationSettings from "$lib/components/settings/LocationSettings.svelte";
	import { parseLocationMode } from "$lib/utils/location";
	import Switch from "$lib/components/Switch.svelte";
	import SwatchGroup from "$lib/components/settings/SwatchGroup.svelte";
	import {
		ACCENTS,
		ACCENT_SWATCHES,
		DEFAULT_ACCENT,
		DEFAULT_NEUTRAL,
		NEUTRALS,
		NEUTRAL_SWATCHES,
		parseAccent,
		parseNeutral,
		parseSidebar,
		parseBackground,
		SIDEBARS,
		BACKGROUNDS,
		DEFAULT_SIDEBAR,
		DEFAULT_BACKGROUND,
		type Sidebar,
		type Background,
		type Accent,
		type Neutral,
	} from "$lib/utils/palettes";

	import { goto } from "$app/navigation";
	import { error } from "$lib/stores/errors";
	import { base } from "$app/paths";
	import { page } from "$app/state";
	import { webSearchUnavailableReason } from "$lib/utils/webSearchAvailability";
	import { usePublicConfig } from "$lib/utils/PublicConfig.svelte";
	import { useAPIClient, handleResponse } from "$lib/APIClient";
	import { onMount, tick } from "svelte";
	import { scrollToAnchor } from "$lib/utils/scrollToAnchor";
	import { MediaQuery } from "svelte/reactivity";
	import { browser } from "$app/environment";
	import { getThemePreference, setTheme, type ThemePreference } from "$lib/switchTheme";
	import { supportsHaptics } from "$lib/utils/haptics";
	import DeleteAllConversationsModal from "$lib/components/DeleteAllConversationsModal.svelte";
	import SegmentedGroup from "$lib/components/settings/SegmentedGroup.svelte";
	import ScheduleAccessSettings from "$lib/components/settings/ScheduleAccessSettings.svelte";
	import DocumentReaderSetting from "$lib/components/settings/DocumentReaderSetting.svelte";
	import { delayedLoading } from "$lib/utils/delayedLoading.svelte";
	import SkeletonBusy from "$lib/components/skeleton/SkeletonBusy.svelte";
	import SkeletonFormRow from "$lib/components/skeleton/SkeletonFormRow.svelte";

	// The pattern is off under these system settings (appearance.css); say so.
	const patternOff = new MediaQuery(
		"(prefers-reduced-transparency: reduce), (prefers-contrast: more)"
	);

	const publicConfig = usePublicConfig();

	// Accent and tone names, as messages (the palette module only knows ids).
	const ACCENT_LABELS: Record<Accent, () => string> = {
		blue: m["settings.application.accent.option.blue"],
		violet: m["settings.application.accent.option.violet"],
		teal: m["settings.application.accent.option.teal"],
		green: m["settings.application.accent.option.green"],
		rose: m["settings.application.accent.option.rose"],
		orange: m["settings.application.accent.option.orange"],
	};
	const NEUTRAL_LABELS: Record<Neutral, () => string> = {
		neutral: m["settings.application.neutral.option.neutral"],
		cool: m["settings.application.neutral.option.cool"],
		warm: m["settings.application.neutral.option.warm"],
	};

	const SIDEBAR_LABELS: Record<Sidebar, () => string> = {
		flat: m["settings.application.sidebar.option.flat"],
		contrast: m["settings.application.sidebar.option.contrast"],
	};
	const BACKGROUND_LABELS: Record<Background, () => string> = {
		none: m["settings.application.background.option.none"],
		glow: m["settings.application.background.option.glow"],
		bold: m["settings.application.background.option.bold"],
	};

	// The product's own name is not a word to translate. i18n: literal
	const PRODUCT_NAME = "Cerea";
	const CEREA_REPO = "https://github.com/paoloviviani/Cerea";
	// The image sets the full commit; a dev build may have "unknown" or nothing.
	const commitSha = $derived(
		/^[0-9a-f]{7,40}$/.test(publicConfig.PUBLIC_COMMIT_SHA ?? "")
			? publicConfig.PUBLIC_COMMIT_SHA
			: ""
	);
	let settings = useSettingsStore();

	// Functional bindings for store fields (Svelte 5): avoid mutating $settings directly
	function getStreamingMode() {
		return $settings.streamingMode;
	}
	function setStreamingMode(v: StreamingMode) {
		settings.update((s) => ({ ...s, streamingMode: v }));
	}
	function getDirectPaste() {
		return $settings.directPaste;
	}
	function setDirectPaste(v: boolean) {
		settings.update((s) => ({ ...s, directPaste: v }));
	}
	function getHapticsEnabled() {
		return $settings.hapticsEnabled;
	}
	function setHapticsEnabled(v: boolean) {
		settings.update((s) => ({ ...s, hapticsEnabled: v }));
	}
	function getShowRedactionValues() {
		return $settings.showRedactionValues === true;
	}
	function setShowRedactionValues(v: boolean) {
		settings.update((s) => ({ ...s, showRedactionValues: v }));
	}
	// The default new chats inherit. The composer's toggle writes per-chat
	// state instead — settings hold *defaults*, a chat holds *per-chat state*.
	const webSearchUnavailable = $derived(
		webSearchUnavailableReason(
			page.data as { webSearchAvailable?: boolean; gatewayIsAdmin?: boolean }
		)
	);

	function getWebSearchDefault() {
		// Display only: unavailable reads as off, the stored preference is untouched.
		if (webSearchUnavailable) return false;
		return $settings.webSearchEnabled !== false;
	}
	function setWebSearchDefault(v: boolean) {
		settings.update((s) => ({ ...s, webSearchEnabled: v }));
	}
	function getPyodidePyPiInstallEnabled() {
		return $settings.pyodidePyPiInstallEnabled !== false;
	}
	function setPyodidePyPiInstallEnabled(v: boolean) {
		settings.update((s) => ({ ...s, pyodidePyPiInstallEnabled: v }));
	}
	function getToolApprovalPolicy() {
		return $settings.toolApprovalPolicy ?? "manual";
	}
	function setToolApprovalPolicy(v: string) {
		settings.update((s) => ({
			...s,
			toolApprovalPolicy: v === "always-allow" ? "always-allow" : undefined,
		}));
	}

	const client = useAPIClient();

	let OPENAI_BASE_URL = $state<string | null>(null);

	// Three things on this pane come from requests of their own (the document reader row, the
	// background-access section, the gateway URL under "About"). The pane reveals once, when all
	// have answered: until then a skeleton stands in and the settings stay hidden, so none of them
	// pops in later and moves what is below it.
	// A request that hangs must not hide the theme and language controls with it: after this long
	// the pane shows anyway, and a row that is still on its way fills in when it arrives.
	const PANE_REVEAL_CAP_MS = 3000;
	let capReached = $state(false);
	onMount(() => {
		const timer = setTimeout(() => (capReached = true), PANE_REVEAL_CAP_MS);
		return () => clearTimeout(timer);
	});
	let configSettled = $state(false);
	let readerSettled = $state(false);
	let accessSettled = $state(!(page.data.user && page.data.chatSchedulesEnabled === true));
	const paneLoading = $derived(!capReached && !(configSettled && readerSettled && accessSettled));
	const sk = delayedLoading(() => paneLoading);
	// Hidden while loading and while a shown skeleton is still held: never both on screen.
	const paneHidden = $derived(paneLoading || sk.visible);

	onMount(async () => {
		// Fetch debug config
		try {
			const cfg = await client.debug.config.get().then(handleResponse);
			OPENAI_BASE_URL = (cfg as { OPENAI_BASE_URL?: string }).OPENAI_BASE_URL || null;
		} catch (e) {
			// ignore if debug endpoint is unavailable
		} finally {
			configSettled = true;
		}
	});

	let themePref = $state<ThemePreference>(browser ? getThemePreference() : "system");

	const taskModelId = $derived((page.data as { taskModelId?: string | null }).taskModelId ?? null);

	// The language selector. Only real locales are listed; the pseudo-locale
	// (en-XA) appears only where the server says it may (dev, or CHAT_PSEUDO_LOCALE).
	const pseudoAllowed = $derived(page.data.pseudoLocaleEnabled === true);
	const languages = $derived(selectableLocales(pseudoAllowed));

	function languageName(tag: string): string {
		return parseLocale(tag, false)
			? localeLabel(tag)
			: m["settings.application.language.pseudo_option"]({ tag });
	}

	// Whether the person has chosen a language (the saved setting), or follows the browser's.
	const languageChoice = $derived(parseLocale($settings.locale, pseudoAllowed) ?? "auto");

	async function chooseLanguage(value: string) {
		if (value === "auto") {
			if (languageChoice === "auto") return;
			forgetLocaleCookie();
			await settings.instantSet({ locale: "auto" });
			window.location.reload();
			return;
		}
		const next = parseLocale(value, pseudoAllowed);
		if (!next || next === languageChoice) return;
		rememberLocaleCookie(next);
		// Saved before the reload: the server reads the saved choice first, so a
		// reload that outran the save would come back in the old language.
		await settings.instantSet({ locale: next });
		window.location.reload();
	}

	let deleteAllOpen = $state(false);

	async function deleteAllConversations() {
		try {
			await client.conversations.delete().then(handleResponse);
			await goto(`${base}/`, { invalidateAll: true });
		} catch (err) {
			console.error(err);
			$error = err instanceof Error ? err.message : String(err);
		}
	}

	// Arriving at #tool-approvals (the composer shield's "Per-tool settings"):
	// scroll the settings pane only, never the fixed app shell.
	// Once the pane has revealed: the anchor is inside content that is hidden until then.
	let anchored = false;
	$effect(() => {
		if (paneHidden || anchored) return;
		anchored = true;
		const id = location.hash.slice(1);
		if (id) void tick().then(() => scrollToAnchor(id));
	});
</script>

{#snippet taskModelRow()}
	<div class="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
		<div>
			<div class="text-sm font-medium text-ink">
				{m["settings.application.task_model.title"]()}
			</div>
			<p class="text-xs text-ink-faint">
				{m["settings.application.task_model.description"]()}
			</p>
		</div>
		<select disabled class={[SELECT_NATIVE, "w-full"]}>
			<option>{taskModelId}</option>
		</select>
	</div>
{/snippet}

<div class="flex w-full flex-col gap-4">
	{#if sk.visible}
		<SkeletonBusy region="application" label={m["app.skeleton.loading"]()}>
			<SkeletonFormRow count={8} />
		</SkeletonBusy>
	{/if}
	<div class="flex h-full flex-col gap-4 max-sm:pt-0" class:hidden={paneHidden}>
		<section
			aria-labelledby="appearance-heading"
			class="rounded-lg border border-line bg-surface px-3"
		>
			<h2 id="appearance-heading" class="pt-3 text-sm font-medium text-ink">
				{m["settings.application.appearance.heading"]()}
			</h2>
			<div class="divide-y divide-line">
				<div class="flex items-start justify-between gap-3 py-3 max-sm:flex-col">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.theme.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.theme.description"]()}
						</p>
					</div>
					<Select
						class="sm:w-44"
						label={m["settings.application.theme.title"]()}
						value={themePref}
						options={[
							{ value: "system", label: m["settings.application.theme.option.system"]() },
							{ value: "light", label: m["settings.application.theme.option.light"]() },
							{ value: "dark", label: m["settings.application.theme.option.dark"]() },
						]}
						onchange={(v) => {
							setTheme(v as ThemePreference);
							themePref = v as ThemePreference;
						}}
					/>
				</div>

				<div class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.accent.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.accent.description"]()}
						</p>
					</div>
					<SwatchGroup
						label={m["settings.application.accent.title"]()}
						value={$settings.accent ?? DEFAULT_ACCENT}
						options={ACCENTS.map((a) => ({
							value: a,
							label: ACCENT_LABELS[a](),
							colour: ACCENT_SWATCHES[a],
						}))}
						onchange={(v) => settings.instantSet({ accent: parseAccent(v) })}
					/>
				</div>

				<div class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.neutral.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.neutral.description"]()}
						</p>
					</div>
					<SwatchGroup
						label={m["settings.application.neutral.title"]()}
						value={parseNeutral($settings.neutral) ?? DEFAULT_NEUTRAL}
						options={NEUTRALS.map((n) => ({
							value: n,
							label: NEUTRAL_LABELS[n](),
							colour: NEUTRAL_SWATCHES[n],
						}))}
						onchange={(v) => settings.instantSet({ neutral: parseNeutral(v) })}
					/>
				</div>

				<div class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
					<div>
						<div id="sidebar-title" class="text-sm font-medium text-ink">
							{m["settings.application.sidebar.title"]()}
						</div>
						<p id="sidebar-desc" class="text-xs text-ink-faint">
							{m["settings.application.sidebar.description"]()}
						</p>
					</div>
					<SegmentedGroup
						label={m["settings.application.sidebar.title"]()}
						labelledby="sidebar-title"
						describedby="sidebar-desc"
						value={parseSidebar($settings.sidebar) ?? DEFAULT_SIDEBAR}
						options={SIDEBARS.map((v) => ({ value: v, label: SIDEBAR_LABELS[v]() }))}
						onchange={(v) => settings.instantSet({ sidebar: parseSidebar(v) })}
					/>
				</div>

				<div class="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
					<div>
						<div id="background-title" class="text-sm font-medium text-ink">
							{m["settings.application.background.title"]()}
						</div>
						<p id="background-desc" class="text-xs text-ink-faint">
							{m["settings.application.background.description"]()}
						</p>
						{#if patternOff.current}
							<p class="text-xs text-ink-faint">
								{m["settings.application.background.hint"]()}
							</p>
						{/if}
					</div>
					<SegmentedGroup
						label={m["settings.application.background.title"]()}
						labelledby="background-title"
						describedby="background-desc"
						value={parseBackground($settings.background) ?? DEFAULT_BACKGROUND}
						options={BACKGROUNDS.map((v) => ({ value: v, label: BACKGROUND_LABELS[v]() }))}
						onchange={(v) => settings.instantSet({ background: parseBackground(v) })}
					/>
				</div>

				<div class="flex items-start justify-between gap-3 py-3 max-sm:flex-col">
					<div>
						<label for="language-select" class="text-sm font-medium text-ink">
							{m["settings.application.language.title"]()}
						</label>
						<p class="text-xs text-ink-faint">
							{m["settings.application.language.description"]()}
						</p>
					</div>
					<select
						id="language-select"
						name="locale"
						class={SELECT_NATIVE}
						value={languageChoice}
						onchange={(e) => chooseLanguage(e.currentTarget.value)}
					>
						<option value="auto">{m["settings.application.language.auto_option"]()}</option>
						{#each languages as tag (tag)}
							<option value={tag}>{languageName(tag)}</option>
						{/each}
					</select>
				</div>
			</div>
		</section>

		<LocationSettings
			mode={parseLocationMode($settings.locationMode)}
			place={$settings.locationPlace ?? ""}
			onchange={(next) =>
				settings.update((s) => ({
					...s,
					...(next.mode !== undefined && { locationMode: next.mode }),
					...(next.place !== undefined && { locationPlace: next.place }),
				}))}
		/>

		<div class="rounded-lg border border-line bg-surface px-3">
			<div class="divide-y divide-line">
				<div class="flex items-start justify-between gap-3 py-3 max-sm:flex-col">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.streaming.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.streaming.description"]()}
						</p>
					</div>
					<Select
						class="sm:w-44"
						label={m["settings.application.streaming.title"]()}
						value={getStreamingMode()}
						options={[
							{ value: "smooth", label: m["settings.application.streaming.option.smooth"]() },
							{ value: "raw", label: m["settings.application.streaming.option.raw"]() },
						]}
						onchange={(v) => setStreamingMode(v as StreamingMode)}
					/>
				</div>

				<div class="flex items-start justify-between gap-3 py-3">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.paste.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.paste.description"]()}
						</p>
					</div>
					<Switch name="directPaste" bind:checked={getDirectPaste, setDirectPaste} />
				</div>

				{#if supportsHaptics()}
					<div class="flex items-start justify-between gap-3 py-3">
						<div>
							<div class="text-sm font-medium text-ink">
								{m["settings.application.haptics.title"]()}
							</div>
							<p class="text-xs text-ink-faint">
								{m["settings.application.haptics.description"]()}
							</p>
						</div>
						<Switch name="hapticsEnabled" bind:checked={getHapticsEnabled, setHapticsEnabled} />
					</div>
				{/if}

				<div class="flex items-start justify-between gap-3 py-3">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.redaction_values.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.redaction_values.description"]()}
						</p>
					</div>
					<Switch
						name="showRedactionValues"
						bind:checked={getShowRedactionValues, setShowRedactionValues}
					/>
				</div>

				<DocumentReaderSetting onsettled={() => (readerSettled = true)} />

				<div class="flex items-start justify-between gap-3 py-3">
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.web_search.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.web_search.description"]()}
						</p>
						{#if webSearchUnavailable}
							<p class="text-xs text-warn">{webSearchUnavailable}</p>
						{/if}
					</div>
					<Switch
						name="webSearchEnabled"
						disabled={!!webSearchUnavailable}
						bind:checked={getWebSearchDefault, setWebSearchDefault}
					/>
				</div>

				<div
					id="tool-approvals"
					class="flex scroll-mt-4 flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between"
				>
					<div>
						<div class="text-sm font-medium text-ink">
							{m["settings.application.tool_approvals.title"]()}
						</div>
						<p class="text-xs text-ink-faint">
							{m["settings.application.tool_approvals.description"]()}
						</p>
					</div>
					<Select
						class="sm:w-64"
						label={m["settings.application.tool_approvals.title"]()}
						value={getToolApprovalPolicy()}
						options={[
							{ value: "manual", label: m["settings.application.tool_approvals.option.manual"]() },
							{
								value: "always-allow",
								label: m["settings.application.tool_approvals.option.always_allow"](),
							},
						]}
						onchange={(v) => setToolApprovalPolicy(v)}
					/>
				</div>

				{#if page.data.pyodidePyPiInstallAllowed && !page.data.modelCodeOnServer}
					<div class="flex items-start justify-between gap-3 py-3">
						<div>
							<div class="text-sm font-medium text-ink">
								{m["settings.application.pypi.title"]()}
							</div>
							<p class="text-xs text-ink-faint">
								{m["settings.application.pypi.description_allowed"]()}
							</p>
						</div>
						<Switch
							name="pyodidePyPiInstallEnabled"
							bind:checked={getPyodidePyPiInstallEnabled, setPyodidePyPiInstallEnabled}
						/>
					</div>
				{/if}

				{#if taskModelId}
					{@render taskModelRow()}
				{/if}
			</div>
		</div>

		{#if page.data.user && page.data.chatSchedulesEnabled === true}
			<ScheduleAccessSettings onsettled={() => (accessSettled = true)} />
		{/if}

		<!-- Developer strings (version, commit, gateway URL) live here, folded away:
		     the first thing on a settings page should be a setting. -->
		<details
			data-testid="about-server"
			class="min-h-9 rounded-lg border border-line bg-surface px-3 py-2 text-sm focus:border-line-strong focus:outline-hidden focus-visible:shadow-focus max-sm:min-h-11"
		>
			<summary class="cursor-pointer text-sm font-medium text-ink select-none">
				{m["settings.application.about"]()}
			</summary>
			<div class="mt-2 flex flex-col gap-2 text-xs text-ink-muted">
				<p data-testid="app-version">
					<a
						href={`${CEREA_REPO}/releases/tag/v${APP_VERSION}`}
						target="_blank"
						rel="noreferrer"
						class="hover:underline">{PRODUCT_NAME} {APP_VERSION}</a
					>{#if commitSha}<span aria-hidden="true">{"\u00a0·\u00a0"}</span><a
							href={`${CEREA_REPO}/commit/${commitSha}`}
							target="_blank"
							rel="noreferrer"
							class="font-mono hover:underline">{commitSha.slice(0, 7)}</a
						>{/if}
				</p>
				{#if OPENAI_BASE_URL !== null}
					<p>
						<span class="font-medium">{m["settings.application.api_base_url"]()}</span>
						<code class="ml-1 font-mono text-xs break-all text-ink">{OPENAI_BASE_URL}</code>
					</p>
				{/if}
				{#if page.data.isAdmin}
					<p>
						<span
							class="inline-block rounded-md bg-sunken px-2 py-0.5 text-xs font-medium text-ink-muted"
						>
							{m["settings.application.admin_mode"]()}
						</span>
					</p>
				{/if}
			</div>
		</details>

		<div class="mt-6 flex flex-col gap-2 self-start text-sm">
			<button
				onclick={(e) => {
					e.preventDefault();
					deleteAllOpen = true;
				}}
				type="button"
				class="flex items-center underline decoration-red-200 underline-offset-2 hover:decoration-red-500"
				><LucideTrash2 class="mr-2 inline text-sm text-danger" />{m[
					"settings.application.delete_all.button"
				]()}</button
			>
		</div>
	</div>
</div>

<DeleteAllConversationsModal
	open={deleteAllOpen}
	onclose={() => (deleteAllOpen = false)}
	ondelete={deleteAllConversations}
/>
