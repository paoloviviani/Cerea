<!--
	The "Agents and profiles" block of a computer on the Computers page: the agents galopin found
	there, which one is the default, and the computer's profiles. Folded to one line by default,
	remembered in this browser. galopin owns both lists; this reads them and shows what it
	answered. Only for an online computer with the capability `agents`.
-->
<script lang="ts">
	import { DropdownMenu } from "bits-ui";
	import { untrack } from "svelte";
	import { m } from "#lib/paraglide/messages.js";
	import {
		getDelegateProfiles,
		getInstalledAgents,
		listProviderModels,
		setAgentSetup,
		setAgentTools,
		setDefaultAgent,
		setDelegateProfiles,
		type CodeDeviceView,
		type InstalledAgent,
	} from "#lib/codeApi.ts";
	import type { CodeProviderModel } from "#lib/types/CodeAgent.ts";
	import type { DelegateProfile, DelegateProfiles } from "#lib/types/machineProtocol.ts";
	import { refreshCodeDevices } from "#lib/stores/codeDeviceList.svelte.ts";
	import { findProfileModel } from "#lib/utils/activeModel.ts";
	import { backendForEngine } from "#lib/utils/computerAgents.ts";
	import { engineKey, engineLabel } from "#lib/utils/engineLabel.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import CodeConfirmDialog from "./CodeConfirmDialog.svelte";
	import EngineIcon from "./EngineIcon.svelte";
	import RowMenu, { MENU_ITEM, MENU_ITEM_DANGER } from "./RowMenu.svelte";
	import type { DeviceRequest } from "./DeviceDialogs.svelte";
	import LucideCheck from "~icons/lucide/check";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import LucideChevronUp from "~icons/lucide/chevron-up";
	import LucidePlus from "~icons/lucide/plus";
	import LucideUsers from "~icons/lucide/users";

	interface Props {
		device: CodeDeviceView;
		/** Raised after a dialog that may have changed the profiles closes. */
		revision?: number;
		onrequest: (request: DeviceRequest) => void;
	}
	let { device, revision = 0, onrequest }: Props = $props();

	// A computer paired without agent tools has no profiles.
	const profilesShown = $derived(device.machine?.capabilities?.delegateProfiles === true);

	// svelte-ignore state_referenced_locally
	const storageKey = `codeAgentsOpen:${device.id}`;
	let open = $state(globalThis.localStorage?.getItem(storageKey) === "1");
	function toggle() {
		open = !open;
		globalThis.localStorage?.setItem(storageKey, open ? "1" : "0");
	}

	let found = $state<InstalledAgent[] | null>(null);
	let profiles = $state<DelegateProfiles>({ default: null, profiles: [] });
	/** The models of each running agent, for their names. */
	let listed = $state<Record<string, CodeProviderModel[]>>({});
	/** A change is on its way: the computer takes one at a time. */
	let changing = $state(false);
	let failure = $state<string | null>(null);
	let menu = $state<string | null>(null);
	let removing = $state<DelegateProfile | null>(null);
	/** The agent whose settings the user is about to change, and to which. */
	let switching = $state<{ agent: InstalledAgent; setup: "cerea" | "own" } | null>(null);

	// Before the lists arrive, `hello` already says which agents run.
	const agents = $derived<InstalledAgent[]>(
		found ??
			device.backends.map((b, i) => ({
				engine: b.engine ?? b.id,
				name: engineLabel(b.id) ?? b.id,
				engineId: b.id,
				default: i === 0,
				state: "ready",
				skill: false,
			}))
	);

	/** A new hello (an agent found, another default) or a changed profile: read again. */
	const stamp = $derived(`${device.backends.map((b) => b.id).join()}|${profilesShown}|${revision}`);
	$effect(() => {
		void stamp;
		const id = device.id;
		untrack(() => void load(id));
	});

	/** An agent can take a while to start: read again until it has, or has failed. */
	const starting = $derived(found?.some((a) => a.state === "starting") ?? false);
	$effect(() => {
		if (!starting) return;
		const id = device.id;
		const timer = setInterval(async () => {
			const now = await getInstalledAgents(id).catch(() => null);
			if (!now) return;
			found = now;
			if (now.some((a) => a.state === "starting")) return;
			void load(id);
			void refreshCodeDevices();
		}, 4000);
		return () => clearInterval(timer);
	});

	let reading = 0;
	async function load(id: string) {
		const token = ++reading;
		try {
			const [agentList, set] = await Promise.all([
				getInstalledAgents(id),
				profilesShown ? getDelegateProfiles(id) : profiles,
			]);
			if (token !== reading) return;
			found = agentList;
			profiles = set;
			failure = null;
			if (set.profiles.length === 0) return;
			const models = await Promise.all(
				agentList.flatMap((a) =>
					a.engineId
						? [
								listProviderModels(id, a.engineId).then(
									(answer) => [a.engine, answer.models] as const,
									() => [a.engine, []] as const
								),
							]
						: []
				)
			);
			if (token === reading) listed = Object.fromEntries(models);
		} catch (err) {
			if (token === reading) failure = err instanceof Error ? err.message : String(err);
		}
	}

	/** "Mistral Vibe · Mistral 5 Nano": the agent that runs a profile, and its model. */
	function describe(profile: DelegateProfile): string {
		const agent = profile.engine
			? agents.find((a) => a.engine === profile.engine)
			: agents.find((a) => a.default);
		const name =
			agent?.name ??
			engineLabel(backendForEngine(device, profile.engine)?.id) ??
			profile.engine ??
			"";
		const model = findProfileModel(listed[agent?.engine ?? ""] ?? [], profile.model);
		return `${name} · ${model?.label ?? profile.model}`;
	}

	async function act(change: () => Promise<void>) {
		if (changing) return;
		changing = true;
		failure = null;
		try {
			await change();
		} catch (err) {
			failure = err instanceof Error ? err.message : String(err);
		} finally {
			changing = false;
		}
	}

	const makeDefaultAgent = (engine: string) =>
		act(async () => {
			found = await setDefaultAgent(device.id, engine);
			// galopin connects again to say so.
			setTimeout(() => void refreshCodeDevices(), 1500);
		});

	/** The agent restarts: its state is read until it is ready again. */
	async function changeSetup(engine: string, setup: "cerea" | "own") {
		if (changing) return;
		changing = true;
		try {
			found = await setAgentSetup(device.id, engine, setup);
			delete refreshed[engine]; // another list now
			setTimeout(() => void refreshCodeDevices(), 1500);
		} finally {
			changing = false;
		}
	}

	const changeTools = (engine: string, install: boolean) =>
		act(async () => {
			found = await setAgentTools(device.id, engine, install);
		});

	const canRefresh = $derived(device.machine?.capabilities?.modelRefresh === true);
	/** What "Refresh models" found for an agent; null while it is read. */
	let refreshed = $state<Record<string, number | null>>({});
	async function refreshModels(engine: string, engineId: string) {
		const id = device.id;
		refreshed[engine] = null;
		failure = null;
		try {
			const { models } = await listProviderModels(id, engineId, undefined, true);
			listed[engine] = models;
			refreshed[engine] = models.length;
		} catch (err) {
			delete refreshed[engine];
			failure = err instanceof Error ? err.message : String(err);
		}
	}

	/** goose, Vibe and Claude Code cannot be held to Plan on the user's own settings. */
	const ownMessage = (agent: InstalledAgent) =>
		agent.engine === "opencode"
			? m["code.agents.own_message"]({ name: agent.name })
			: m["code.agents.own_message_no_plan"]({ name: agent.name });

	const hasMenu = (agent: InstalledAgent) =>
		(agent.state === "ready" && (!agent.default || (canRefresh && !!agent.engineId))) ||
		agent.canChangeSetup === true ||
		agent.tools === "installed";

	/** The set is replaced whole, so it is read just before: a change made elsewhere stays. */
	async function changeProfiles(edit: (current: DelegateProfiles) => DelegateProfiles) {
		const current = await getDelegateProfiles(device.id);
		reading++;
		profiles = await setDelegateProfiles(device.id, edit(current));
	}

	const makeDefaultProfile = (name: string) =>
		act(() => changeProfiles((current) => ({ ...current, default: name })));

	async function remove(name: string) {
		changing = true;
		try {
			await changeProfiles((current) => ({
				default: current.default === name ? null : current.default,
				profiles: current.profiles.filter((p) => p.name !== name),
			}));
		} finally {
			changing = false;
		}
	}

	const ICON =
		"flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-hover hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden data-[state=open]:bg-sunken max-sm:size-11";
	const HEADING = "px-4 pt-2.5 text-xs font-medium text-ink-muted";
	const count = $derived(profiles.profiles.length);
</script>

<div class="mt-1.5 rounded-lg border border-line bg-surface" data-testid="computer-agents-block">
	<button
		type="button"
		class="flex min-h-10 w-full items-center gap-2 rounded-lg px-4 py-2 text-left text-sm focus-visible:shadow-focus focus-visible:outline-hidden"
		aria-expanded={open}
		onclick={toggle}
	>
		{#if open}
			<span class="flex-1 font-medium text-ink">{m["code.agents.title"]()}</span>
		{:else}
			<span class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3.5 gap-y-1 text-ink-muted">
				<span class="sr-only">{m["code.agents.title"]()}</span>
				{#each agents as agent (agent.engine)}
					<span class="flex items-center gap-1.5">
						<EngineIcon engine={engineKey(agent.engine)} class="size-4 shrink-0" />
						{agent.name}
						{#if agent.state === "failed"}
							<span class="{s.PILL} {s.PILL_TONES.warn}">{m["code.agents.failed"]()}</span>
						{/if}
					</span>
				{/each}
				{#if profilesShown && found}
					<span class="flex items-center gap-1.5">
						<LucideUsers class="size-4 shrink-0" aria-hidden="true" />
						{m["code.agents.profile_count"]({ count })}
					</span>
				{/if}
			</span>
		{/if}
		{#if open}
			<LucideChevronUp class="size-4 shrink-0 text-ink-faint" aria-hidden="true" />
		{:else}
			<LucideChevronDown class="size-4 shrink-0 text-ink-faint" aria-hidden="true" />
		{/if}
	</button>

	{#if failure}
		<p class="px-4 pb-2 text-xs text-danger" role="alert">{failure}</p>
	{/if}

	{#if open}
		<div class="border-t border-line pb-1">
			<h3 class={HEADING}>{m["code.agents.agents"]()}</h3>
			<ul>
				{#each agents as agent (agent.engine)}
					<li class="flex min-w-0 items-start gap-2 py-2 pr-2 pl-4" data-testid="computer-agent">
						<EngineIcon
							engine={engineKey(agent.engine)}
							class="mt-0.5 size-4 shrink-0 text-ink-muted"
						/>
						<div class="min-w-0 flex-1 sm:flex sm:items-center sm:gap-2">
							<div class="min-w-0 flex-1">
								<p class="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
									{agent.name}
									{#if agent.default}
										<span class="{s.PILL} {s.PILL_TONES.neutral}">{m["code.agents.default"]()}</span
										>
									{/if}
									{#if agent.state !== "ready"}
										<span class="{s.PILL} {s.PILL_TONES.warn}">
											{agent.state === "failed"
												? m["code.agents.failed"]()
												: m["code.agents.starting"]()}
										</span>
									{/if}
								</p>
								<p class="mt-0.5 text-xs text-ink-faint">
									{[
										agent.version,
										agent.state !== "ready"
											? undefined
											: agent.setup === "own"
												? m["code.agents.rules_own"]()
												: m["code.agents.rules"](),
									]
										.filter(Boolean)
										.join(" · ")}
								</p>
								<p class="text-xs text-ink-faint" role="status">
									{#if refreshed[agent.engine] === null}
										{m["code.agents.refreshing_models"]()}
									{:else if refreshed[agent.engine] !== undefined}
										{m["code.agents.models_refreshed"]({ count: refreshed[agent.engine] ?? 0 })}
									{/if}
								</p>
								{#if agent.detail}
									<p class="mt-0.5 text-xs text-warn">{agent.detail}</p>
								{/if}
								{#if agent.tools === "conflict"}
									<p class="mt-0.5 text-xs text-warn">{m["code.agents.tools_conflict"]()}</p>
								{/if}
							</div>
							{#if agent.tools === "installed"}
								<p
									class="mt-1 flex shrink-0 items-center gap-1 text-xs text-ink-faint sm:mt-0"
									title={m["code.agents.tools_hint"]()}
								>
									<LucideCheck class="size-3.5" aria-hidden="true" />
									{m["code.agents.tools_added"]()}
								</p>
							{:else if agent.tools === "missing"}
								<button
									type="button"
									class="mt-1 flex min-h-7 shrink-0 items-center rounded-md border border-line px-2 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50 max-sm:min-h-11 sm:mt-0"
									title={m["code.agents.tools_hint"]()}
									disabled={changing}
									onclick={() => void changeTools(agent.engine, true)}
								>
									{m["code.agents.add_tools"]()}
								</button>
							{/if}
						</div>
						{#if hasMenu(agent)}
							<RowMenu
								open={menu === `agent:${agent.engine}`}
								onOpenChange={(o) => (menu = o ? `agent:${agent.engine}` : null)}
								label={m["code.agents.agent_actions"]({ name: agent.name })}
								triggerClass={ICON}
								iconClass="size-4"
								disabled={changing}
							>
								{#if !agent.default && agent.state === "ready"}
									<DropdownMenu.Item
										class={MENU_ITEM}
										onSelect={() => void makeDefaultAgent(agent.engine)}
									>
										{m["code.agents.make_default"]()}
									</DropdownMenu.Item>
								{/if}
								{#if canRefresh && agent.state === "ready" && agent.engineId}
									{@const { engine, engineId } = agent}
									<DropdownMenu.Item
										class={MENU_ITEM}
										disabled={refreshed[engine] === null}
										onSelect={() => void refreshModels(engine, engineId)}
									>
										{m["code.agents.refresh_models"]()}
									</DropdownMenu.Item>
								{/if}
								{#if agent.canChangeSetup}
									{@const setup = agent.setup === "own" ? "cerea" : "own"}
									<DropdownMenu.Item
										class={MENU_ITEM}
										onSelect={() => (switching = { agent, setup })}
									>
										{setup === "own" ? m["code.agents.use_own"]() : m["code.agents.use_cerea"]()}
									</DropdownMenu.Item>
								{/if}
								{#if agent.tools === "installed"}
									<DropdownMenu.Item
										class={MENU_ITEM}
										onSelect={() => void changeTools(agent.engine, false)}
									>
										{m["code.agents.remove_tools"]()}
									</DropdownMenu.Item>
								{/if}
							</RowMenu>
						{:else}
							<span class="w-7 shrink-0 max-sm:w-11"></span>
						{/if}
					</li>
				{/each}
			</ul>
			{#if agents.some((a) => a.tools === "missing" || a.tools === "installed")}
				<p class="px-4 py-1 text-xs text-ink-faint">{m["code.agents.tools_hint"]()}</p>
			{/if}
		</div>
		{#if profilesShown}
			<div class="border-t border-line pb-1">
				<div class="flex items-center justify-between pr-2">
					<h3 class={HEADING}>{m["code.agents.profiles"]()}</h3>
					<button
						type="button"
						class="mt-1.5 flex min-h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50 max-sm:min-h-11"
						disabled={changing}
						onclick={() => onrequest({ kind: "profiles", device, edit: {} })}
					>
						<LucidePlus class="size-3.5" />
						{m["code.agents.new_profile"]()}
					</button>
				</div>
				{#if found && count === 0}
					<p class="px-4 py-2 text-xs text-ink-faint">{m["code.agents.no_profiles"]()}</p>
				{/if}
				<ul>
					{#each profiles.profiles as profile (profile.name)}
						<li
							class="flex min-w-0 items-start gap-2 py-2 pr-2 pl-4"
							data-testid="computer-profile"
						>
							<LucideUsers class="mt-0.5 size-4 shrink-0 text-ink-muted" aria-hidden="true" />
							<div class="min-w-0 flex-1">
								<p class="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
									{profile.name}
									{#if profiles.default === profile.name}
										<span class="{s.PILL} {s.PILL_TONES.neutral}">{m["code.agents.default"]()}</span
										>
									{/if}
								</p>
								<p class="mt-0.5 text-xs break-words text-ink-faint">{describe(profile)}</p>
							</div>
							<RowMenu
								open={menu === `profile:${profile.name}`}
								onOpenChange={(o) => (menu = o ? `profile:${profile.name}` : null)}
								label={m["code.agents.profile_actions"]({ name: profile.name })}
								triggerClass={ICON}
								iconClass="size-4"
								disabled={changing}
							>
								<DropdownMenu.Item
									class={MENU_ITEM}
									onSelect={() =>
										onrequest({ kind: "profiles", device, edit: { name: profile.name } })}
								>
									{m["code.agents.edit"]()}
								</DropdownMenu.Item>
								{#if profiles.default !== profile.name}
									<DropdownMenu.Item
										class={MENU_ITEM}
										onSelect={() => void makeDefaultProfile(profile.name)}
									>
										{m["code.agents.make_default"]()}
									</DropdownMenu.Item>
								{/if}
								<DropdownMenu.Item class={MENU_ITEM_DANGER} onSelect={() => (removing = profile)}>
									{m["code.agents.remove"]()}
								</DropdownMenu.Item>
							</RowMenu>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	{/if}
</div>

{#if removing}
	{@const name = removing.name}
	<CodeConfirmDialog
		title={m["code.agents.remove_title"]()}
		target={name}
		message={m["code.agents.remove_message"]()}
		confirmLabel={m["code.agents.remove"]()}
		onconfirm={() => remove(name)}
		onclose={() => (removing = null)}
	/>
{/if}

{#if switching}
	{@const { agent, setup } = switching}
	<CodeConfirmDialog
		title={setup === "own" ? m["code.agents.own_title"]() : m["code.agents.cerea_title"]()}
		target={agent.name}
		message={setup === "own"
			? ownMessage(agent)
			: m["code.agents.cerea_message"]({ name: agent.name })}
		confirmLabel={setup === "own" ? m["code.agents.use_own"]() : m["code.agents.use_cerea"]()}
		icon={LucideUsers}
		danger={false}
		onconfirm={() => changeSetup(agent.engine, setup)}
		onclose={() => (switching = null)}
	/>
{/if}
