<!--
	Pair a machine: run the command printed here.

	The command carries a one-time pairing code, minted by this signed-in page, so
	the computer it pairs needs no Confirm (spec §4). Without one (it could not be
	minted), or for a computer enrolled another way, the computer waits below for
	Confirm.

	`galopin` enrolls itself against this deployment's own OIDC issuer and
	dials out with that credential (spec §3-4) — there is nothing to paste
	and nothing to name here. One with no code appears below as soon as it checks in, in `pending`;
	nothing is forwarded to it until this dialog's Confirm click flips it to
	`paired` — the fresh human approval a phished device-code approval alone
	never reaches (review C2). Reject is the same tombstoning action as
	revoking a paired machine (spec §4): the row becomes `revoked` and a
	reconnect under the same machine id is refused from then on.

	The pending list here is the same shared poll `CodeNavTree` shows in the
	sidebar (`codeDeviceList.svelte.ts`) — a computer paired while the dialog is
	open, by its code or a Confirm anywhere, closes it via `onpaired`.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { onMount, untrack } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import Rich from "#lib/i18n/Rich.svelte";
	import Modal from "#lib/components/Modal.svelte";
	import CopyToClipBoardBtn from "#lib/components/CopyToClipBoardBtn.svelte";
	import LucideLaptop from "~icons/lucide/laptop";
	import { mintPairingCode, type CodeDeviceView } from "#lib/codeApi.ts";
	import {
		codeDeviceList,
		refreshCodeDevices,
		useCodeDevicePoll,
	} from "#lib/stores/codeDeviceList.svelte.ts";
	import { usePublicConfig } from "#lib/utils/PublicConfig.svelte.ts";
	import {
		buildDockerCommand,
		buildDockerDetachedCommand,
		buildDockerDetachedUndo,
		buildEnrollCommand,
		cleanContainerName,
		DEFAULT_CONTAINER_NAME,
		KEEP_RUNNING_INSTALL,
		KEEP_RUNNING_LINGER,
		KEEP_RUNNING_UNINSTALL,
	} from "#lib/codeEnrollCommand.ts";
	import { APP_VERSION, GALOPIN_LAST_CHANGED } from "#lib/utils/appVersion.ts";
	import { buildUpgradeCommand, galopinNeedsUpgrade } from "#lib/galopinUpgrade.ts";
	import SegmentedGroup from "#lib/components/settings/SegmentedGroup.svelte";
	import {
		defaultPolicyChoices,
		groupMustBeChosen,
		type BillingGroup,
	} from "#lib/codeEnrollPolicy.ts";
	import EnrollPolicyControls from "./EnrollPolicyControls.svelte";
	import { apiV3All } from "#lib/utils/apiV3Pages.ts";
	import PendingComputers from "./PendingComputers.svelte";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		onclose: () => void;
		onpaired: (device: CodeDeviceView) => void;
	}

	let { onclose, onpaired }: Props = $props();

	const publicConfig = usePublicConfig();
	// The deployment's own origin plus the app's base path (`PublicConfig`'s
	// `origin`) — the machine dials out to `<this>/api/v2/code/machine`
	// (`X-Pystino-Machine-*` headers, spec §3) over WSS. Behind the Pystino
	// stack the chat is built with APP_BASE=/chat while PUBLIC_ORIGIN is the
	// bare origin, so without the base the printed command would send the
	// machine to the gateway.
	const origin = $derived(publicConfig.origin);
	// `CODE_GATEWAY_ORIGIN` unset (a deployment that never set it, or one
	// still on an older compose) falls back to the browser's own origin here,
	// not on the server (§12): the server has no better guess, and this one
	// is at least the address the person is looking at right now.
	const gatewayOrigin = $derived(page.data.codeGatewayOrigin || page.url.origin);
	let policyChoices = $state(defaultPolicyChoices());
	let installOpencode = $state(true);
	/** The groups to choose a payer from. Left empty when they cannot be read: the command then
	 * bills the default group. */
	let groups = $state<BillingGroup[]>([]);
	// Until they are read, or could not be, the command's billing flag is a guess: none is shown.
	let groupsRead = $state(false);
	// No command to copy while enroll would refuse it: it has no group to bill.
	const needsGroup = $derived(groupMustBeChosen(groups, policyChoices.group));
	// Where the agent runs. Always opens on this computer: the choice is not
	// remembered, so a person who tried Docker once is not surprised by it later.
	let mode = $state<"native" | "docker">("native");
	const docker = $derived(mode === "docker");
	let containerName = $state(DEFAULT_CONTAINER_NAME);
	/** The command's one-time code; undefined when there is none, and the command is printed bare. */
	let pairingCode = $state<string>();
	// On by default in Docker: step 3's detached command starts from the saved pairing.
	let keepPairing = $state(true);
	const modes = [
		{ value: "native", label: m["code.pair.mode_native"]() },
		{ value: "docker", label: m["code.pair.mode_docker"]() },
	];

	function chooseMode(value: string) {
		mode = value === "docker" ? "docker" : "native";
		// The image has no goose or Vibe: such a choice made on this computer must not
		// leak into the container's command (or come back unseen).
		if (
			mode === "docker" &&
			(policyChoices.engine === "goose" || policyChoices.engine === "vibe")
		) {
			policyChoices.engine = "auto";
			installOpencode = true;
		}
	}

	// The administrator's switch (ADR 0180): off, the command never keeps other providers.
	const ownModels = $derived(page.data.codeOwnModels !== false);
	const enrollOptions = $derived({
		origin,
		issuer: page.data.codeOidcIssuerUrl ?? "",
		gatewayOrigin,
		clientId: page.data.codeOidcClientId,
		flow: page.data.codeMachineFlow,
		...policyChoices,
		allowOpencodeProvider: ownModels && policyChoices.allowOpencodeProvider,
		pairingCode,
	});
	const command = $derived(
		docker
			? buildDockerCommand({
					...enrollOptions,
					version: APP_VERSION,
					name: containerName,
					keepPairing,
				})
			: buildEnrollCommand({ ...enrollOptions, installOpencode })
	);
	// The long form, for a computer that already has an older galopin and installs nothing.
	const explicitCommand = $derived(
		buildEnrollCommand({ ...enrollOptions, installOpencode, explicit: true })
	);
	// Step 3, "Keep it running": which OS the service command is explained for. Both print the same
	// command; the Linux one adds the linger hint, the macOS one names the log.
	let keepOs = $state<"linux" | "macos">(
		typeof navigator !== "undefined" && /mac/i.test(navigator.platform ?? "") ? "macos" : "linux"
	);
	// i18n: literal (a file path)
	const MACOS_LOG = "~/Library/Logs/galopin.log";
	const keepOsOptions = [
		{ value: "linux", label: m["code.pair.keep_os_linux"]() },
		{ value: "macos", label: m["code.pair.keep_os_macos"]() },
	];
	const detachedCommand = $derived(
		buildDockerDetachedCommand({ version: APP_VERSION, name: containerName })
	);
	const detachedUndo = $derived(buildDockerDetachedUndo(containerName));
	const downloads = [
		{ name: "galopin-linux-amd64", label: m["code.pair.platform_linux_amd64"]() },
		{ name: "galopin-linux-arm64", label: m["code.pair.platform_linux_arm64"]() },
		{ name: "galopin-darwin-arm64", label: m["code.pair.platform_darwin_arm64"]() },
		{ name: "galopin-darwin-amd64", label: m["code.pair.platform_darwin_amd64"]() },
		// i18n: literal (a file name)
		{ name: "SHA256SUMS", label: "SHA256SUMS" },
	];

	// A paired computer whose galopin is older than the last release that changed it: it needs no new pairing, only this line.
	const upgradable = $derived(
		codeDeviceList.devices.filter(
			(device) =>
				device.status === "paired" &&
				!device.agentContainer &&
				galopinNeedsUpgrade(device.agentVersion, GALOPIN_LAST_CHANGED)
		)
	);
	const upgradeCommand = $derived(buildUpgradeCommand(origin));

	// A code lasts 15 minutes; a new one every 5 leaves whatever is copied at least 10, which is
	// what the note promises. One that could not be renewed is not printed any more.
	const CODE_RENEW_MS = 5 * 60_000;
	const CODE_RETRY_MS = 60_000;
	const CODE_CHECK_MS = 5_000;
	const CODE_SHOWN_MS = CODE_RENEW_MS + 2 * CODE_CHECK_MS;

	/** Replace the printed code now: Cerea has dropped it. */
	let renewCode = () => {};

	/** Keep `pairingCode` fresh until the returned stop is called. */
	function keepCodeFresh(): () => void {
		let stopped = false;
		let busy = false;
		let mintedAt = 0;
		let nextAt = 0;
		/** Goes up when the codes minted so far are dead. */
		let generation = 0;
		const tick = async () => {
			// By the clock, not by a long timer: one is late after the computer has slept.
			if (pairingCode && Date.now() - mintedAt >= CODE_SHOWN_MS) pairingCode = undefined;
			if (stopped || busy || Date.now() < nextAt) return;
			busy = true;
			const asked = Date.now();
			const current = generation;
			try {
				const { code } = await mintPairingCode();
				if (stopped || current !== generation) return;
				pairingCode = code;
				mintedAt = asked;
				nextAt = asked + CODE_RENEW_MS;
			} catch {
				// The command still works without one: the computer then waits for Confirm.
				pairingCode = undefined;
				nextAt = asked + CODE_RETRY_MS;
			} finally {
				busy = false;
				if (current !== generation) {
					nextAt = 0;
					void tick();
				}
			}
		};
		renewCode = () => {
			generation += 1;
			pairingCode = undefined;
			nextAt = 0;
			void tick();
		};
		void tick();
		const timer = setInterval(() => void tick(), CODE_CHECK_MS);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}

	// `onpaired` once, whether the pairing is seen in the list or comes from Confirm below.
	let announced = false;
	function paired(device: CodeDeviceView) {
		if (announced) return;
		announced = true;
		onpaired(device);
	}

	const openedAt = Date.now();
	/** The computers already paired when the dialog opened, from the first read made since. */
	let pairedAtOpen: Set<string> | undefined;
	$effect(() => {
		if (codeDeviceList.fetchedAt < openedAt) return;
		const now = codeDeviceList.devices.filter(
			(device) => device.status === "paired" && !device.cloudEnvironmentId
		);
		if (!pairedAtOpen) {
			pairedAtOpen = new Set(now.map((device) => device.id));
			return;
		}
		const fresh = now.find((device) => !pairedAtOpen?.has(device.id));
		if (fresh) untrack(() => paired(fresh));
	});

	onMount(() => {
		const stopPoll = useCodeDevicePoll({ fast: true });
		// Read now, not from the cache: what is already paired must not look new.
		void refreshCodeDevices();
		apiV3All<BillingGroup>("/billing-accounts", 200)
			.then((list) => (groups = list))
			.catch(() => {})
			.finally(() => (groupsRead = true));
		const stopCodes = keepCodeFresh();
		return () => {
			stopPoll();
			stopCodes();
		};
	});
</script>

{#snippet inlineCode(text: string)}<code class="font-mono">{text}</code>{/snippet}
<Modal width="max-w-xl" closeButton labelledBy="pair-device-title" {onclose}>
	<div class="p-4 sm:p-6">
		<div class="mb-6 flex items-center gap-3">
			<div class="{s.STRIP_TILE} shrink-0">
				<LucideLaptop class="size-5 text-accent" />
			</div>
			<div class="min-w-0 pr-8">
				<h2 id="pair-device-title" class={s.TITLE}>{m["code.pair.title"]()}</h2>
				<p class="{s.SUBTITLE} break-words">
					{m["code.pair.subtitle"]()}
				</p>
			</div>
		</div>

		<div class="mb-4">
			<SegmentedGroup
				label={m["code.pair.mode_label"]()}
				options={modes}
				value={mode}
				onchange={chooseMode}
			/>
		</div>

		<p class="{s.LABEL} mb-2">
			{docker ? m["code.pair.docker_label"]() : m["code.pair.install_label"]()}
		</p>
		{#if !groupsRead}
			<p class="mb-3 text-xs text-ink-muted" data-testid="pair-reading-groups">
				{m["code.pair.reading_groups"]()}
			</p>
		{:else if needsGroup}
			<p class="mb-3 text-xs text-warn" data-testid="pair-choose-group">
				{m["code.pair.choose_group"]()}
			</p>
		{:else}
			<div class="mb-2 flex items-center gap-2 rounded-lg border border-line bg-surface p-3">
				<pre
					class="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-ink"
					data-testid="galopin-enroll-command">{command}</pre>
				<CopyToClipBoardBtn
					classNames="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
					value={command}
				/>
			</div>
			{#if pairingCode}
				<p class="mb-3 text-xs text-ink-muted" data-testid="pair-code-note">
					{m["code.pair.code_note"]()}
				</p>
			{/if}
			{#if !docker}
				<details class="mb-3 text-xs text-ink-muted" data-testid="pair-older-galopin">
					<summary class="cursor-pointer">{m["code.pair.older_galopin"]()}</summary>
					<p class="mt-2">{m["code.pair.older_galopin_note"]()}</p>
					<div class="mt-2 flex items-center gap-2 rounded-lg border border-line bg-surface p-3">
						<pre
							class="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-ink"
							data-testid="galopin-enroll-command-explicit">{explicitCommand}</pre>
						<CopyToClipBoardBtn
							classNames="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
							value={explicitCommand}
						/>
					</div>
				</details>
			{/if}
		{/if}
		<p class="mb-4 text-xs text-ink-muted" data-testid="pair-explain">
			{#if docker}
				{m["code.pair.docker_explain"]()}
				<span class="mt-1 block" data-testid="pair-docker-no-detach">
					<Rich parts={m["code.pair.docker_no_detach"].parts()} tags={{ code: inlineCode }} />
				</span>
			{:else}
				<Rich parts={m["code.pair.explain"].parts()} tags={{ code: inlineCode }} />
			{/if}
		</p>
		{#if docker}
			<div class="mb-4 text-xs text-ink-muted" data-testid="pair-docker-options">
				<label class="mb-3 flex flex-col gap-1">
					<span class="font-medium text-ink">{m["code.pair.docker_name_label"]()}</span>
					<input
						type="text"
						class="w-full rounded-lg border border-line bg-surface px-2 py-1 text-xs text-ink focus:border-accent focus:outline-hidden sm:w-64"
						data-testid="pair-docker-name"
						autocomplete="off"
						spellcheck="false"
						maxlength="63"
						placeholder={DEFAULT_CONTAINER_NAME}
						bind:value={containerName}
						onblur={() => (containerName = cleanContainerName(containerName))}
					/>
					<span>{m["code.pair.docker_name_text"]()}</span>
				</label>
				<label class="mb-1 flex items-start gap-2">
					<input
						type="checkbox"
						class="mt-0.5"
						data-testid="pair-docker-keep"
						bind:checked={keepPairing}
					/>
					<span>
						<span class="font-medium text-ink">{m["code.pair.docker_keep_label"]()}</span>
						{m["code.pair.docker_keep_text"]()}
					</span>
				</label>
				{#if keepPairing}
					<p class="mb-1 ml-6" data-testid="pair-docker-keep-note">
						<Rich parts={m["code.pair.docker_keep_note"].parts()} tags={{ code: inlineCode }} />
					</p>
				{/if}
				<p class="mt-3" data-testid="pair-docker-paths">
					<Rich parts={m["code.pair.docker_paths"].parts()} tags={{ code: inlineCode }} />
				</p>
			</div>
		{:else}
			<details class="mb-4 text-xs text-ink-muted" data-testid="pair-download">
				<summary class="cursor-pointer">{m["code.pair.download"]()}</summary>
				<ul class="mt-2 flex flex-col gap-1 pl-2">
					{#each downloads as download (download.name)}
						<li>
							<a class="text-accent hover:underline" href="{base}/galopin/{download.name}"
								>{download.label}</a
							>
							<span class="font-mono">({download.name})</span>
						</li>
					{/each}
				</ul>
				<p class="mt-2">
					<Rich parts={m["code.pair.build"].parts()} tags={{ code: inlineCode }} />
				</p>
			</details>
		{/if}

		<p class="mb-3 text-xs text-ink-muted" data-testid="pair-allows">
			<Rich parts={m["code.pair.allows"].parts()} tags={{ code: inlineCode }} />
			{#if policyChoices.engine === "opencode" || policyChoices.engine === "auto"}
				{m["code.pair.allows_project"]()}
			{/if}
			<!-- A container without the volume starts from nothing each time. -->
			{#if !docker || keepPairing}
				<span class="mt-1 block" data-testid="pair-again-note">
					{m["code.pair.again_note"]()}
					{#if !docker}
						<Rich parts={m["code.pair.again_reset"].parts()} tags={{ code: inlineCode }} />
					{/if}
				</span>
			{/if}
		</p>
		<EnrollPolicyControls
			bind:choices={policyChoices}
			bind:installOpencode
			{docker}
			{groups}
			{ownModels}
		/>

		{#if !docker && upgradable.length > 0}
			<div class="mt-4 text-xs text-ink-muted" data-testid="pair-upgrade">
				<p class="mb-1 font-medium text-ink">{m["code.pair.upgrade_label"]()}</p>
				<p class="mb-2">
					{m["code.pair.upgrade_note"]({ names: upgradable.map((d) => d.name).join(", ") })}
				</p>
				<div class="flex items-center gap-2 rounded-lg border border-line bg-surface p-3">
					<pre
						class="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-ink"
						data-testid="galopin-upgrade-command">{upgradeCommand}</pre>
					<CopyToClipBoardBtn
						classNames="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
						value={upgradeCommand}
					/>
				</div>
			</div>
		{/if}

		<div class="mt-6">
			<PendingComputers
				empty={m["code.pair.none_yet"]()}
				onpaired={paired}
				onrejected={() => renewCode()}
			/>
		</div>

		<div class="mt-6" data-testid="pair-keep-running">
			<p class={s.LABEL}>{m["code.pair.keep_label"]()}</p>
			{#if docker}
				<p class="mt-1 mb-2 text-xs text-ink-muted">{m["code.pair.keep_docker_text"]()}</p>
				{#if !keepPairing}
					<p class="mb-2 text-xs text-ink-muted" data-testid="pair-keep-docker-unsaved">
						{m["code.pair.keep_docker_unsaved"]()}
					</p>
				{/if}
				<div class="mb-2 flex items-center gap-2 rounded-lg border border-line bg-surface p-3">
					<pre
						class="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-ink"
						data-testid="galopin-keep-command">{detachedCommand}</pre>
					<CopyToClipBoardBtn
						classNames="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
						value={detachedCommand}
					/>
				</div>
				<p class="text-xs text-ink-muted">
					{m["code.pair.keep_docker_undo"]()}
					<code class="font-mono" data-testid="galopin-keep-undo">{detachedUndo}</code>
				</p>
			{:else}
				<p class="mt-1 mb-2 text-xs text-ink-muted">{m["code.pair.keep_text"]()}</p>
				<div class="mb-2">
					<SegmentedGroup
						label={m["code.pair.keep_os_label"]()}
						options={keepOsOptions}
						value={keepOs}
						onchange={(value) => (keepOs = value === "macos" ? "macos" : "linux")}
					/>
				</div>
				<div class="mb-2 flex items-center gap-2 rounded-lg border border-line bg-surface p-3">
					<pre
						class="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-ink"
						data-testid="galopin-keep-command">{KEEP_RUNNING_INSTALL}</pre>
					<CopyToClipBoardBtn
						classNames="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
						value={KEEP_RUNNING_INSTALL}
					/>
				</div>
				<p class="mb-2 text-xs text-ink-muted">
					{m["code.pair.keep_undo"]()}
					<code class="font-mono" data-testid="galopin-keep-undo">{KEEP_RUNNING_UNINSTALL}</code>
				</p>
				{#if keepOs === "linux"}
					<div class="text-xs text-ink-muted" data-testid="pair-keep-linger">
						<p class="mb-1">{m["code.pair.keep_linux_note"]()}</p>
						<div class="flex items-center gap-2 rounded-lg border border-line bg-surface p-3">
							<pre
								class="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-ink"
								data-testid="galopin-keep-linger">{KEEP_RUNNING_LINGER}</pre>
							<CopyToClipBoardBtn
								classNames="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface text-ink-muted hover:bg-sunken"
								value={KEEP_RUNNING_LINGER}
							/>
						</div>
					</div>
				{:else}
					<p class="text-xs text-ink-muted" data-testid="pair-keep-macos">
						{m["code.pair.keep_macos_note"]()}
						<code class="font-mono">{MACOS_LOG}</code>.
					</p>
				{/if}
				<p class="mt-2 text-xs text-ink-muted">{m["code.pair.keep_needs_new"]()}</p>
			{/if}
		</div>

		<div class={s.SHEET_FOOTER}>
			<button type="button" onclick={onclose} class={s.SECONDARY}>{m["code.pair.close"]()}</button>
		</div>
	</div>
</Modal>
