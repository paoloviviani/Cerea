<!--
	A new coding session on one workspace of one paired device.

	The daemon decides what is possible: the provider list is fetched from
	it (never hardcoded here — the panel would drift from what the daemon
	can actually run), and creation is scoped to the workspace so the
	agent lands in the tree it was opened from. The first prompt is not
	asked here; the agent view's composer is that surface, so the person
	enrolls the device once and does everything else through Cerea.

	The dialog is phone-sized first: the operator's primary surface is a
	264px viewport, where the workspace path in the subtitle — one
	unbreakable word — used to drive the modal's fit-content width past
	the screen and clip the posture pills and the footer buttons. The
	path wraps (`break-words` breaks only words that cannot fit a line,
	so normal subtitles are untouched), the header text column can
	shrink (`min-w-0`, plus the right inset that keeps it clear of the
	close button), the padding steps down on phones, and the footer may
	wrap rather than clip.

	The provider select and the title input carry an inline
	`font-size: 16px` because their shared `s.INPUT` class is `text-sm`
	(14px) — WebKit auto-zooms the whole page on focus of any control
	under 16px, and `user-scalable=no` in the viewport meta does not stop
	it (WebKit ignores that attribute for accessibility).

	What actually broke on the operator's Safari after clicking Create,
	confirmed against a real WebKit engine (not just modern-Safari-should-
	support-it assumptions): a failed create mounts the error banner above
	the form, and on a short viewport (her 264x568 screenshot) that pushes
	the dialog's total content past the shell's `max-height` cap. The
	shell's own `overflow-y-auto` then clips the overflow rather than
	resizing — normal, expected behaviour — but the clip starts at
	scrollTop 0, so the newly-relevant footer (Cancel/Create) is exactly
	what falls into the clipped region, with no visible cue that scrolling
	the dialog itself would reveal it. Chromium and WebKit render this
	scenario at nearly the same total height, but WebKit's native
	`<select>` — at this 16px font size — measures 8px taller than
	Chromium's for the same markup (39px vs 47px, confirmed via
	`getBoundingClientRect`), which is exactly enough to tip the footer
	from "fits" (Chromium) to "clipped" (WebKit) at this viewport height.
	The fix does not fight the `<select>` sizing (that is native chrome,
	not something to override without its own cross-engine risk) — it
	makes the footer `sticky` to the bottom of the scrollable shell, so it
	is pinned in view regardless of how tall the content above it renders
	on a given engine.
-->
<script lang="ts">
	import { findOfferedModel } from "#lib/utils/activeModel.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount } from "svelte";
	import Modal from "#lib/components/Modal.svelte";
	import { engineLabel } from "#lib/utils/engineLabel.ts";
	import LucideCodeXml from "~icons/lucide/code-xml";
	import LucidePlus from "~icons/lucide/plus";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideX from "~icons/lucide/x";
	import {
		createAgent,
		getAutoApproval,
		getDelegateProfiles,
		listProviderModels,
		listProviders,
		setAgentModel,
		setPermissionMode,
		type CodeProviderModel,
	} from "#lib/codeApi.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import {
		MAX_SESSION_PLUGINS,
		isValidPluginSpec,
		parsePluginList,
		stepToWire,
		type PermissionStep,
	} from "#lib/types/machineProtocolConstants.ts";
	import type { DelegateProfiles } from "#lib/types/machineProtocol.ts";
	import type { CodeAgentSession, CodeWorkspace } from "#lib/types/CodeAgent.ts";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		deviceId: string;
		workspace: CodeWorkspace;
		onclose: () => void;
		oncreated: (agent: CodeAgentSession) => void;
	}

	let { deviceId, workspace, onclose, oncreated }: Props = $props();

	let providers = $state<Array<{ id: string; available: boolean }>>([]);
	let provider = $state("");
	// Plan · Ask · Auto · Allow, as in the session's own selector. The session starts on the
	// plan or build agent; every step but Ask sets its permission word right after.
	// It starts from the user's "Begin in" (Settings → Agents), Ask until that has loaded.
	let posture = $state<"plan" | "ask" | "auto" | "allow">("ask");
	let defaultModelId = $state<string | null>(null);
	// "" is the computer's default; else a model id the computer offers.
	let modelId = $state("");
	let models = $state<CodeProviderModel[]>([]);
	let modelNote = $state(false);
	/** The panel's four words for the stored steps ("deny" is Plan). */
	const POSTURE_OF: Record<PermissionStep, "plan" | "ask" | "auto" | "allow"> = {
		deny: "plan",
		ask: "ask",
		auto: "auto",
		allow: "allow",
	};
	const POSTURES = ["plan", "ask", "auto", "allow"] as const;
	const LABELS = {
		plan: () => m["code.agent_dialog.plan"](),
		ask: () => m["code.agent_dialog.build"](),
		auto: () => m["code.agent_dialog.auto"](),
		allow: () => m["code.agent_dialog.allow"](),
	};
	const HINTS = {
		plan: () => m["code.agent_dialog.plan_hint"](),
		ask: () => m["code.agent_dialog.build_hint"](),
		auto: () => m["code.agent_dialog.auto_hint"](),
		allow: () => m["code.agent_dialog.allow_hint"](),
	};
	let title = $state("");
	let profiles = $state<DelegateProfiles>({ default: null, profiles: [] });
	let selectedProfile = $state("");
	let plugins = $state<string[]>([]);
	let pluginInput = $state("");
	let pluginError = $state<string | null>(null);
	let busy = $state(true);
	let failure = $state<string | null>(null);

	const device = $derived(codeDeviceList.devices.find((d) => d.id === deviceId));
	const pluginsSupported = $derived.by(() => {
		const backend = device?.backends?.find((b) => b.id === provider);
		if (backend) return Boolean(backend.capabilities?.plugins);
		return provider === "opencode";
	});

	function applyProfile(name: string) {
		selectedProfile = name;
		pluginError = null;
		const prof = profiles.profiles.find((p) => p.name === name);
		if (!prof) return;
		const offered = findOfferedModel(models, prof.model);
		if (offered) {
			modelId = offered.id;
			modelNote = false;
		}
		if (pluginsSupported) {
			plugins = [...(prof.plugins ?? [])];
		}
	}

	function addPluginsFromInput(): boolean {
		pluginError = null;
		const incoming = parsePluginList(pluginInput);
		if (incoming.length === 0) return true;
		for (const spec of incoming) {
			if (!isValidPluginSpec(spec)) {
				pluginError = m["code.agent_dialog.plugins_invalid"]({ plugin: spec });
				return false;
			}
		}
		const merged = [...plugins];
		for (const spec of incoming) {
			if (!merged.includes(spec)) merged.push(spec);
		}
		if (merged.length > MAX_SESSION_PLUGINS) {
			pluginError = m["code.agent_dialog.plugins_limit"]({ max: MAX_SESSION_PLUGINS });
			return false;
		}
		plugins = merged;
		pluginInput = "";
		return true;
	}

	function removePlugin(spec: string) {
		plugins = plugins.filter((p) => p !== spec);
		pluginError = null;
	}

	onMount(async () => {
		// The user's defaults for new sessions; best effort, the dialog works without them.
		const defaults = getAutoApproval()
			.then((a) => {
				if (a.sessionStart) {
					posture = POSTURE_OF[a.sessionStart.step] ?? "ask";
					defaultModelId = a.sessionStart.modelId;
				}
			})
			.catch(() => {});
		const loadedProfiles = device?.machine?.capabilities?.delegateProfiles
			? getDelegateProfiles(deviceId)
					.then((set) => {
						profiles = set;
					})
					.catch(() => {})
			: Promise.resolve();
		try {
			const result = await listProviders(deviceId);
			providers = result.providers.filter((p) => p.available);
			provider = providers[0]?.id ?? "opencode";
			await Promise.all([defaults, loadedProfiles]);
			await loadModels();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.agent_dialog.could_not_providers"]();
		} finally {
			busy = false;
		}
	});

	/** The computer's models for this provider; the user's default is preselected when it offers it. */
	async function loadModels() {
		models = [];
		modelId = "";
		modelNote = false;
		try {
			models = (await listProviderModels(deviceId, provider, workspace.id)).models;
		} catch {
			// The list is optional: without it the session uses the computer's default.
		}
		if (defaultModelId) {
			const offered = findOfferedModel(models, defaultModelId);
			if (offered) modelId = offered.id;
			else modelNote = models.length > 0;
		}
	}

	async function handleCreate() {
		if (busy) return;
		if (pluginsSupported && pluginInput.trim() && !addPluginsFromInput()) return;
		busy = true;
		failure = null;
		try {
			const created = await createAgent(deviceId, {
				provider,
				posture: posture === "plan" ? "plan" : "build",
				...(title.trim() ? { title: title.trim() } : {}),
				...(pluginsSupported && plugins.length > 0 ? { plugins } : {}),
				workspaceId: workspace.id,
			});
			if (posture !== "ask") {
				try {
					await setPermissionMode(
						deviceId,
						created.agent.id,
						stepToWire(posture === "plan" ? "deny" : posture, undefined).mode,
						{
							auto: posture === "auto",
						}
					);
				} catch {
					// The session exists. One made on Plan already only reads (the create holds it so
					// on an engine without a plan agent); any other starts on Ask, which changes
					// nothing unasked. The selector inside shows what it is and can change it.
				}
			}
			if (modelId) {
				try {
					await setAgentModel(deviceId, created.agent.id, modelId);
				} catch {
					// The session exists on the computer's default; its model pill can change it.
				}
			}
			oncreated(created.agent);
			onclose();
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.agent_dialog.could_not_create"]();
		} finally {
			busy = false;
		}
	}
</script>

<Modal width="max-w-md" closeButton labelledBy="agent-title" {onclose}>
	<div class="p-4 sm:p-6">
		<div class="mb-6 flex items-center gap-3">
			<div class="{s.STRIP_TILE} shrink-0">
				<LucideCodeXml class="size-5 text-accent" />
			</div>
			<!-- min-w-0 lets the column shrink below the path's min-content —
			     without it the flex row stays as wide as the unbreakable path
			     and everything past the first line clips. pr-8 keeps the
			     wrapped lines clear of the close button floating at top-right. -->
			<div class="min-w-0 pr-8">
				<h2 id="agent-title" class={s.TITLE}>{m["code.agent_dialog.title"]()}</h2>
				<p class="{s.SUBTITLE} break-words">
					{m["code.agent_dialog.subtitle"]({ name: workspace.name, path: workspace.path })}
				</p>
			</div>
		</div>

		{#if failure}
			<div class="{s.ERROR} mb-4">
				<p class="flex items-center gap-1.5 font-medium">
					<LucideTriangleAlert class="size-4" />
					{m["code.agent_dialog.failed"]()}
				</p>
				<p class="mt-1">{failure}</p>
			</div>
		{/if}

		<form
			onsubmit={(e) => {
				e.preventDefault();
				void handleCreate();
			}}
		>
			{#if !busy && providers.length <= 1}
				<!-- galopin runs one backend per machine (its --backend flag), so there is
				     usually nothing to choose: name it rather than offer a one-item list. -->
				<p class="text-sm text-ink-muted" data-testid="agent-backend">
					{m["code.agent_dialog.runs_on"]({
						provider: engineLabel(providers[0]?.id) ?? "opencode",
					})}
				</p>
			{:else}
				<label class={s.LABEL} for="agent-provider">{m["code.agent_dialog.provider"]()}</label>
				{#if busy && providers.length === 0}
					<p class="text-sm text-ink-muted">{m["code.agent_dialog.reading_providers"]()}</p>
				{:else}
					<select
						id="agent-provider"
						class={s.INPUT}
						style="font-size: 16px;"
						bind:value={provider}
						onchange={() => void loadModels()}
						disabled={busy || providers.length === 0}
					>
						{#if providers.length === 0}
							<!-- i18n: literal (the backend's name) -->
							<option value="opencode">opencode</option>
						{/if}
						{#each providers as p (p.id)}
							<option value={p.id}>{p.id}</option>
						{/each}
					</select>
					<p class={s.HINT}>
						{providers.length > 0
							? m["code.agent_dialog.provider_configured"]()
							: m["code.agent_dialog.provider_none"]()}
					</p>
				{/if}
			{/if}

			<label class="{s.LABEL} mt-4" for="agent-title-input"
				>{m["code.agent_dialog.title_label"]()}</label
			>
			<input
				id="agent-title-input"
				class={s.INPUT}
				style="font-size: 16px;"
				placeholder={m["code.agent_dialog.title_placeholder"]()}
				maxlength={120}
				bind:value={title}
				disabled={busy}
			/>

			<span class="{s.LABEL} mt-4">{m["code.agent_dialog.posture"]()}</span>
			<div class="flex flex-wrap gap-2" role="group" aria-label={m["code.agent_dialog.posture"]()}>
				{#each POSTURES as step (step)}
					<button
						type="button"
						class={posture === step ? s.PRIMARY : s.SECONDARY}
						aria-pressed={posture === step}
						onclick={() => (posture = step)}
						disabled={busy}
					>
						{LABELS[step]()}
					</button>
				{/each}
			</div>
			<p class={s.HINT}>{HINTS[posture]()}</p>

			{#if profiles.profiles.length > 0}
				<label class="{s.LABEL} mt-4" for="agent-profile">{m["code.agent_dialog.profile"]()}</label>
				<select
					id="agent-profile"
					class={s.INPUT}
					style="font-size: 16px;"
					value={selectedProfile}
					onchange={(e) => applyProfile((e.currentTarget as HTMLSelectElement).value)}
					disabled={busy}
					data-testid="agent-profile"
				>
					<option value="">{m["code.agent_dialog.profile_none"]()}</option>
					{#each profiles.profiles as prof (prof.name)}
						<option value={prof.name}>
							{prof.name === profiles.default
								? m["code.agent_dialog.profile_default"]({ name: prof.name })
								: prof.name}
						</option>
					{/each}
				</select>
			{/if}

			{#if models.length > 0}
				<label class="{s.LABEL} mt-4" for="agent-model">{m["code.agent_dialog.model"]()}</label>
				<select
					id="agent-model"
					class={s.INPUT}
					style="font-size: 16px;"
					bind:value={modelId}
					disabled={busy}
					data-testid="agent-model"
				>
					<option value="">{m["code.agent_dialog.model_default"]()}</option>
					{#each models as model (model.id)}
						<option value={model.id}>{model.label}</option>
					{/each}
				</select>
				{#if modelNote}
					<p class={s.HINT} data-testid="agent-model-note">
						{m["code.agent_dialog.model_unavailable"]()}
					</p>
				{/if}
			{/if}

			{#if pluginsSupported}
				<label class="{s.LABEL} mt-4" for="agent-plugins-input">
					{m["code.agent_dialog.plugins"]()}
				</label>
				<div class="flex gap-2">
					<input
						id="agent-plugins-input"
						class="{s.INPUT} min-w-0 flex-1"
						style="font-size: 16px;"
						placeholder={m["code.agent_dialog.plugins_placeholder"]()}
						autocapitalize="none"
						autocomplete="off"
						autocorrect="off"
						spellcheck={false}
						bind:value={pluginInput}
						onkeydown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								addPluginsFromInput();
							}
						}}
						disabled={busy}
						data-testid="agent-plugins-input"
					/>
					<button
						type="button"
						class="{s.SECONDARY} shrink-0"
						onclick={() => addPluginsFromInput()}
						disabled={busy || !pluginInput.trim()}
						data-testid="agent-plugins-add"
					>
						<LucidePlus class="size-4" />
						{m["code.agent_dialog.plugins_add"]()}
					</button>
				</div>
				{#if pluginError}
					<p class="{s.HINT} text-danger" data-testid="agent-plugins-error">{pluginError}</p>
				{:else}
					<p class={s.HINT}>{m["code.agent_dialog.plugins_hint"]()}</p>
				{/if}
				{#if plugins.length > 0}
					<ul class="mt-2 flex flex-wrap gap-1.5" data-testid="agent-plugins-list">
						{#each plugins as spec (spec)}
							<li
								class="inline-flex max-w-full items-center gap-1 rounded-full border border-line bg-sunken px-2.5 py-0.5 text-xs text-ink"
							>
								<span class="truncate font-mono">{spec}</span>
								<button
									type="button"
									class="rounded-full p-0.5 text-ink-faint hover:bg-hover hover:text-ink"
									aria-label={m["code.agent_dialog.plugins_remove"]({ plugin: spec })}
									onclick={() => removePlugin(spec)}
									disabled={busy}
								>
									<LucideX class="size-3" />
								</button>
							</li>
						{/each}
					</ul>
				{/if}
			{/if}

			<!-- flex-wrap, not fixed widths: side-by-side whenever both buttons
			     fit (they do from ~264px viewports up with the reduced
			     padding), wrapped instead of clipped when they do not.
			     `sticky bottom-0`, not a plain `mt-4` row: the modal shell
			     above this is `overflow-y-auto` with its own `max-height`,
			     and on a short viewport a failed create's error banner can
			     push the footer past that cap. A non-sticky footer then
			     sits in the clipped-and-unscrolled-to region — reachable
			     only by scrolling the dialog itself, with nothing to
			     suggest that's needed. Pinning it to the shell's own bottom
			     edge keeps Cancel/Create in view no matter how tall the
			     content above renders (this is what varies by engine —
			     WebKit's native `<select>` measures taller than Chromium's
			     for the same markup, which is what turned this from a
			     latent bug into a visible one on Safari). The negative
			     margins cancel this dialog's own `p-4 sm:p-6` so the
			     footer's background reaches the shell's edges instead of
			     leaving its padding as a gap below the buttons. -->
			<div
				class="sticky bottom-0 -mx-4 mt-4 -mb-4 flex flex-wrap justify-end gap-2 border-t border-line bg-surface px-4 py-3 sm:-mx-6 sm:-mb-6 sm:px-6"
			>
				<button type="button" onclick={onclose} class={s.SECONDARY} disabled={busy}>
					{m["code.common.cancel"]()}
				</button>
				<button type="submit" class={s.PRIMARY} disabled={busy}>
					{busy ? m["code.agent_dialog.creating"]() : m["code.agent_dialog.create"]()}
				</button>
			</div>
		</form>
	</div>
</Modal>
