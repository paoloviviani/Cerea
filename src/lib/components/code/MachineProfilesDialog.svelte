<!--
	A machine's delegate profiles: a name and a model each, one of them the
	default (PROTOCOL.md §6 "Delegate profiles"). When the agent on that
	machine delegates work (a spawned session, a committee member) and names no
	profile, the default's model is used; with no default, the agent's own. A
	chat that starts a session there uses the default too (`sessionModel`).

	A row always names its agent where the computer has several (capability `agents`). Each
	agent's model list is read on its own; without the set itself nothing can be changed, so a
	failed read can never save an empty one over it.

	The machine owns the set. The dialog reads it with `getDelegateProfiles`,
	edits a local copy and replaces the whole set on Save; the machine validates
	(name pattern, at most 32, each model one it offers, the default) and what
	the dialog shows afterwards is the set the machine answered with, never the
	typed one. A model is not a permission: this dialog changes which brain a
	delegate runs on and nothing about what it may do.

	It stays disabled, with the sentence that says why, for a machine that is
	offline or whose galopin predates the ops (update galopin on that machine).
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { onMount, tick } from "svelte";
	import Modal from "#lib/components/Modal.svelte";
	import LucideUsers from "~icons/lucide/users";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucidePlus from "~icons/lucide/plus";
	import LucideTrash2 from "~icons/lucide/trash-2";
	import {
		getDelegateProfiles,
		listProviderModels,
		setDelegateProfiles,
		type CodeDeviceView,
	} from "#lib/codeApi.ts";
	import type { CodeProviderModel } from "#lib/types/CodeAgent.ts";
	import {
		DELEGATE_PROFILE_NAME,
		MAX_DELEGATE_PROFILES,
	} from "#lib/types/machineProtocolConstants.ts";
	import type { DelegateProfiles } from "#lib/types/machineProtocol.ts";
	import { backendForEngine, engineOf } from "#lib/utils/computerAgents.ts";
	import { engineLabel } from "#lib/utils/engineLabel.ts";
	import { delegateProfilesSupport } from "#lib/utils/delegateProfiles.ts";
	import { findProfileModel } from "#lib/utils/activeModel.ts";
	/** The sentence for each reason a machine cannot be edited. */
	const PROFILES_DETAIL = {
		offline: m["code.profiles.offline"],
		"too-old": m["code.profiles.too_old"],
		"tools-off": m["code.profiles.tools_off"],
	} as const;
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		device: CodeDeviceView;
		/** Opens on one profile's name, or on a new row. */
		edit?: { name?: string };
		onclose: () => void;
	}

	let { device, edit, onclose }: Props = $props();

	interface Row {
		/** A stable key for the keyed list: the name changes as it is typed. */
		key: number;
		name: string;
		model: string;
		/** `opencode`, `vibe`, `goose`; "" on a galopin without several agents. */
		engine: string;
	}

	// svelte-ignore state_referenced_locally
	const support = delegateProfilesSupport(device);
	let nextKey = 0;
	let rows = $state<Row[]>([]);
	let defaultKey = $state<number | null>(null);
	// A galopin with several agents keeps one per profile, and each offers its own models.
	// svelte-ignore state_referenced_locally
	const backends = device.backends ?? [];
	// svelte-ignore state_referenced_locally
	const agents = device.machine?.capabilities?.agents ? backends : [];
	const defaultEngine = agents[0] ? (engineOf(agents[0]) ?? "") : "";
	const runningEngines = agents.map((a) => engineOf(a) ?? "");
	// With one agent there is nothing to choose, unless a profile names another one.
	const choosesAgent = $derived(
		agents.length > 1 || rows.some((r) => r.engine && !runningEngines.includes(r.engine))
	);
	/** By backend id. */
	let offered = $state<Record<string, CodeProviderModel[]>>({});
	/** The agents whose models could not be read. */
	let unread = $state<string[]>([]);
	/** The set itself was read: only then can it be changed. */
	let read = $state(false);
	let loading = $state(support.ok);
	let busy = $state(false);
	let failure = $state<string | null>(null);
	let saved = $state(false);

	function load(set: DelegateProfiles) {
		rows = set.profiles.map((p) => ({
			key: nextKey++,
			name: p.name,
			model: p.model,
			engine: p.engine ?? defaultEngine,
		}));
		defaultKey = rows.find((r) => r.name === set.default)?.key ?? null;
	}

	onMount(async () => {
		if (!support.ok) return;
		const ids = agents.length ? agents.map((a) => a.id) : [backends[0]?.id ?? "opencode"];
		const listed = ids.map((id) =>
			listProviderModels(device.id, id).then(
				(answer) => ({ ...offered, [id]: answer.models }),
				() => null
			)
		);
		try {
			const set = await getDelegateProfiles(device.id);
			const answers = await Promise.all(listed);
			offered = Object.assign({}, ...answers);
			unread = ids.filter((_, i) => !answers[i]);
			load(set);
			read = true;
			loading = false;
			await tick();
			if (edit) openOn(edit.name);
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.profiles.could_not_read"]();
		} finally {
			loading = false;
		}
	});

	const editable = $derived(support.ok && read && !loading && !busy);

	const names: HTMLInputElement[] = $state([]);
	function openOn(name: string | undefined) {
		if (name === undefined) add();
		void tick().then(() => {
			const i = name === undefined ? rows.length - 1 : rows.findIndex((r) => r.name === name);
			names[i]?.focus();
		});
	}

	/** The models of the agent that runs a row; none when that agent is not running. */
	function modelsOf(engine: string): CodeProviderModel[] {
		const backend = agents.length
			? backendForEngine(device, engine)
			: (backends[0] ?? { id: "opencode" });
		return backend ? (offered[backend.id] ?? []) : [];
	}

	/** A model a saved profile names that the machine no longer lists stays
	 * selectable, so opening and saving never silently rewrites it. */
	function optionsFor(row: Row): CodeProviderModel[] {
		const models = modelsOf(row.engine);
		if (!row.model || models.some((x) => x.id === row.model)) return models;
		// The same model under the other form of its id (`m` and `pystino/m`).
		const same = findProfileModel(models, row.model);
		if (same) return models.map((x) => (x === same ? { ...x, id: row.model } : x));
		// Not offered only when that agent's list says so.
		const listed = models.length > 0;
		return [
			{
				id: row.model,
				label: listed ? m["code.profiles.not_offered"]({ model: row.model }) : row.model,
			},
			...models,
		];
	}

	/** Lower case, whitespace as "-", and no leading "-" or "_" (a name starts with a-z or 0-9). */
	function normaliseProfileName(value: string): string {
		return value
			.toLowerCase()
			.replace(/\s+/g, "-")
			.replace(/^[-_]+/, "");
	}

	function problem(): string | null {
		const seen = new Set<string>();
		for (const row of rows) {
			if (!DELEGATE_PROFILE_NAME.test(row.name)) {
				return row.name
					? m["code.profiles.err_invalid_name"]({ name: row.name })
					: m["code.profiles.err_no_name"]();
			}
			if (seen.has(row.name)) return m["code.profiles.err_twice"]({ name: row.name });
			seen.add(row.name);
			if (!row.model) return m["code.profiles.err_model"]({ name: row.name });
		}
		return null;
	}
	const invalid = $derived(problem());

	/** The agent a new row starts on: the default, or one whose models could be read. */
	const newEngine = $derived(
		[defaultEngine, ...runningEngines].find((engine) => modelsOf(engine).length > 0)
	);

	function add() {
		if (rows.length >= MAX_DELEGATE_PROFILES || newEngine === undefined) return;
		const model = modelsOf(newEngine)[0].id;
		rows = [...rows, { key: nextKey++, name: "", model, engine: newEngine }];
		saved = false;
	}

	/** Another agent: keep the model if it offers it, else its first. */
	function agentChosen(row: Row) {
		const models = modelsOf(row.engine);
		const kept = findProfileModel(models, row.model);
		row.model = kept?.id ?? models[0]?.id ?? row.model;
		saved = false;
	}

	/** Agents to offer for a row: the running ones, and the one it names when that is not. */
	function agentOptions(row: Row): Array<{ value: string; label: string }> {
		const running = agents.map((a) => ({
			value: engineOf(a) ?? "",
			label: engineLabel(a.id) ?? a.id,
		}));
		const missing = row.engine && !running.some((a) => a.value === row.engine);
		return [
			...running,
			...(missing
				? [{ value: row.engine, label: m["code.profiles.not_running"]({ name: row.engine }) }]
				: []),
		];
	}

	function remove(key: number) {
		rows = rows.filter((r) => r.key !== key);
		if (defaultKey === key) defaultKey = null;
		saved = false;
	}

	async function save() {
		if (!editable || invalid) return;
		busy = true;
		failure = null;
		saved = false;
		try {
			const stored = await setDelegateProfiles(device.id, {
				default: rows.find((r) => r.key === defaultKey)?.name ?? null,
				profiles: rows.map((r) => ({
					name: r.name,
					model: r.model,
					...(r.engine ? { engine: r.engine } : {}),
				})),
			});
			load(stored);
			saved = true;
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.profiles.could_not_save"]();
		} finally {
			busy = false;
		}
	}
</script>

<Modal
	width={choosesAgent ? "max-w-2xl" : "max-w-xl"}
	closeButton
	labelledBy="machine-profiles-title"
	{onclose}
>
	<div class="p-6">
		<div class="mb-4 flex items-center gap-3">
			<div class={s.STRIP_TILE}>
				<LucideUsers class="size-5 text-accent" />
			</div>
			<div class="min-w-0">
				<h2 id="machine-profiles-title" class={s.TITLE}>{m["code.profiles.title"]()}</h2>
				<p class="{s.SUBTITLE} truncate">{device.name}</p>
			</div>
		</div>

		<p class="mb-4 text-sm text-ink-muted">
			{choosesAgent ? m["code.profiles.intro_agents"]() : m["code.profiles.intro"]()}
		</p>

		{#if !support.ok}
			<div class="{s.NOTICE} mb-4" data-testid="profiles-unavailable">
				{PROFILES_DETAIL[support.reason]()}
			</div>
		{/if}

		{#if failure}
			<div class="{s.ERROR} mb-4">
				<p class="flex items-center gap-1.5 font-medium">
					<LucideTriangleAlert class="size-4" />
					{!read
						? m["code.profiles.not_read_heading"]()
						: saved
							? m["code.profiles.saved_heading"]()
							: m["code.profiles.not_saved_heading"]()}
				</p>
				<p class="mt-1">{failure}</p>
			</div>
		{/if}

		{#each unread as id (id)}
			<div class="{s.NOTICE} mb-4" data-testid="profiles-models-unread">
				{m["code.profiles.models_unread"]({ name: engineLabel(id) ?? id })}
			</div>
		{/each}

		<form
			onsubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			{#if loading}
				<p class="text-sm text-ink-muted">{m["code.profiles.reading"]()}</p>
			{:else if read && rows.length === 0}
				<p class="rounded-lg border border-dashed border-line px-3 py-4 text-sm text-ink-muted">
					{m["code.profiles.empty"]()}
				</p>
			{:else if rows.length > 0}
				<!-- With an agent to choose, a phone puts it and the model on the line under the name. -->
				{@const columns = choosesAgent
					? "grid-cols-[3.5rem_1fr_2rem] sm:grid-cols-[3.5rem_1fr_1fr_1.4fr_2rem]"
					: "grid-cols-[3.5rem_1fr_1.4fr_2rem]"}
				<div class="mb-1 grid items-center gap-2 text-xs text-ink-faint {columns}">
					<span class="text-center">{m["code.profiles.col_default"]()}</span>
					<span>{m["code.profiles.col_name"]()}</span>
					{#if choosesAgent}
						<span class="max-sm:hidden">{m["code.profiles.col_agent"]()}</span>
					{/if}
					<span class={choosesAgent ? "max-sm:hidden" : ""}>{m["code.profiles.col_model"]()}</span>
					<span></span>
				</div>
				<!-- Stacked rows of three need more room between profiles than inside one. -->
				<ul
					class={choosesAgent ? "space-y-5 sm:space-y-2" : "space-y-2"}
					data-testid="profile-rows"
				>
					{#each rows as row, i (row.key)}
						<li class="grid items-center gap-2 {columns}">
							<input
								type="radio"
								name="profile-default"
								class="mx-auto size-4 accent-blue-600"
								aria-label={m["code.profiles.make_default"]({ name: row.name || String(i + 1) })}
								checked={defaultKey === row.key}
								disabled={!editable}
								onchange={() => {
									defaultKey = row.key;
									saved = false;
								}}
							/>
							<input
								class={s.INPUT}
								placeholder={m["code.profiles.name_placeholder"]()}
								maxlength={32}
								bind:this={names[i]}
								aria-label={m["code.profiles.name_label"]({ index: i + 1 })}
								autocapitalize="none"
								autocomplete="off"
								autocorrect="off"
								spellcheck={false}
								bind:value={row.name}
								oninput={() => {
									// A phone keyboard capitalises, autocorrects and adds a space after a
									// suggestion: fold what it typed into the allowed form rather than
									// refuse a name that looks right.
									row.name = normaliseProfileName(row.name);
									saved = false;
								}}
								disabled={!editable}
							/>
							{#if choosesAgent}
								<select
									class="{s.INPUT} max-sm:col-start-2 max-sm:row-start-2"
									style="font-size: 16px;"
									aria-label={m["code.profiles.agent_label"]({ index: i + 1 })}
									bind:value={row.engine}
									onchange={() => agentChosen(row)}
									disabled={!editable}
								>
									{#each agentOptions(row) as agent (agent.value)}
										<option value={agent.value}>{agent.label}</option>
									{/each}
								</select>
							{/if}
							<select
								class="{s.INPUT} {choosesAgent ? 'max-sm:col-start-2 max-sm:row-start-3' : ''}"
								style="font-size: 16px;"
								aria-label={m["code.profiles.model_label"]({ index: i + 1 })}
								bind:value={row.model}
								onchange={() => (saved = false)}
								disabled={!editable}
							>
								{#each optionsFor(row) as model (model.id)}
									<option value={model.id}>{model.label || model.id}</option>
								{/each}
							</select>
							<button
								type="button"
								class="flex size-8 items-center justify-center rounded-lg text-ink-faint hover:bg-sunken hover:text-danger disabled:opacity-50 {choosesAgent
									? 'max-sm:col-start-3 max-sm:row-start-1'
									: ''}"
								title={m["code.profiles.remove_title"]()}
								aria-label={m["code.profiles.remove_label"]({ name: row.name || String(i + 1) })}
								disabled={!editable}
								onclick={() => remove(row.key)}
							>
								<LucideTrash2 class="size-4" />
							</button>
						</li>
					{/each}
				</ul>
				<div class="mt-1 flex">
					<button
						type="button"
						class="text-xs text-ink-faint hover:text-ink disabled:opacity-50"
						disabled={!editable || defaultKey === null}
						onclick={() => {
							defaultKey = null;
							saved = false;
						}}
					>
						{m["code.profiles.no_default"]()}
					</button>
				</div>
			{/if}

			{#if invalid && rows.length > 0}
				<p class="{s.HINT} text-danger" data-testid="profiles-invalid">{invalid}</p>
			{/if}
			{#if saved}
				<p class={s.HINT} role="status">{m["code.profiles.saved"]()}</p>
			{/if}

			<div class="mt-4 flex items-center justify-between gap-2">
				<button
					type="button"
					class={s.SECONDARY}
					disabled={!editable || rows.length >= MAX_DELEGATE_PROFILES || newEngine === undefined}
					onclick={add}
				>
					<LucidePlus class="size-4" />
					{m["code.profiles.add"]()}
				</button>
				<div class="flex gap-2">
					<button type="button" onclick={onclose} class={s.SECONDARY} disabled={busy}>
						{m["code.profiles.close"]()}
					</button>
					<button type="submit" class={s.PRIMARY} disabled={!editable || !!invalid}>
						{busy ? m["code.profiles.saving"]() : m["code.profiles.save"]()}
					</button>
				</div>
			</div>
		</form>
	</div>
</Modal>
