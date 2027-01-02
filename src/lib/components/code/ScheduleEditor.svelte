<!--
	Create or edit a schedule. The target is an ordered picker — machine, then a
	workspace on it (or a new one, made when the schedule is saved), then a new
	session each run or one existing session — followed by model and the permission
	word, the prompt and the timetable. As in the session composer, the permission
	step also picks opencode's agent (Plan runs `plan`, the others `build`); a mode
	menu appears only for other modes, such as the user's own opencode agents.

	The workspace and session lists come from the same /code listings the tree
	uses (`listWorkspaces`, `listWorkspaceAgents`); an offline machine can be
	chosen, and then there is nothing to list: the run is recorded
	"missed: machine offline" for as long as it is away. "New workspace…" goes
	through the same forwarder route and dialog rules as the tree's "Add a
	workspace" (the machine's `workspaceRoots` apply, and its refusal is shown
	here, inline); it is created on Save, before the schedule, and kept if the
	schedule then fails to save so a retry does not make a second one.
-->
<script lang="ts">
	import { findOfferedModel } from "#lib/utils/activeModel.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onMount, untrack } from "svelte";
	import { page } from "$app/state";
	import { base } from "#lib/utils/base.ts";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import { getScheduleGrant, type ScheduleGrantStatus } from "#lib/scheduleGrantApi.ts";
	import ScheduleCreatedBy from "./ScheduleCreatedBy.svelte";
	import FolderPathInput from "./FolderPathInput.svelte";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import LucideClock from "~icons/lucide/clock";
	import {
		createSchedule,
		createWorkspace,
		listProviderModels,
		listProviderModes,
		listProviders,
		listWorkspaceAgents,
		listWorkspaces,
		previewRecurrence,
		updateSchedule,
		type Recurrence,
		type ScheduleView,
		getAutoApproval,
	} from "#lib/codeApi.ts";
	import { hasCustomAgents, inUnusualMode, isStepMode, usualMode } from "#lib/utils/engineModes.ts";
	import { codeDeviceList } from "#lib/stores/codeDeviceList.svelte.ts";
	import { backendOf, planOffered } from "#lib/utils/computerAgents.ts";
	import { engineLabel } from "#lib/utils/engineLabel.ts";
	import type {
		CodeAgentSession,
		CodeProviderMode,
		CodeProviderModel,
		CodeWorkspace,
	} from "#lib/types/CodeAgent.ts";
	import { allTimezones, browserTimezone, formatWhen } from "#lib/utils/scheduleFormat.ts";
	import { weekdayNames } from "./scheduleLabels";
	import * as s from "#lib/components/overlay/styles.ts";

	interface Props {
		/** The schedule being edited; absent for a new one. */
		editing?: ScheduleView;
		/** Where "Schedule this…" came from. */
		prefill?: {
			deviceId?: string;
			workspaceId?: string;
			sessionId?: string;
			/** A conversation's "Schedule…": the chat to continue, or to copy the model and project from. */
			conversationId?: string;
		};
		/** The area it was opened from decides the kind: chat schedules in chat, agent ones in /code. */
		kind?: "agent" | "chat";
		onsaved: (schedule: ScheduleView) => void;
		oncancel: () => void;
		/** Something was typed or chosen and is not saved. */
		dirty?: boolean;
	}

	let {
		editing,
		prefill,
		kind: fixedKind,
		onsaved,
		oncancel,
		dirty = $bindable(false),
	}: Props = $props();

	const NEW = "__new__";
	type Target = {
		deviceId?: string;
		workspaceId?: string;
		sessionMode?: "new" | "existing";
		sessionId?: string;
		backend?: string;
		modeId?: string;
		modelId?: string;
		permissionMode?: "deny" | "ask" | "allow";
		step?: "allow" | "session";
		labels?: { machine?: string; workspace?: string; session?: string };
	};
	const stored = (untrack(() => editing?.target) ?? {}) as Target;
	const initial = untrack(() => prefill) ?? {};

	// What it runs: a coding agent on a paired machine (people the /code panel is on for), or
	// a chat (everyone). An existing schedule keeps its kind.
	const agentsAllowed = page.data.codeSchedulesEnabled !== false;
	let kind = $state<"agent" | "chat">(
		untrack(() => editing?.kind ?? fixedKind) ??
			(initial.conversationId || !agentsAllowed ? "chat" : "agent")
	);
	type ChatTarget = {
		permissionMode?: "ask" | "allow";
		mode?: "continue" | "new" | "dedicated";
		conversationId?: string;
		model?: string;
		projectId?: string;
		billingGroupId?: string;
	};
	const chatStored = (untrack(() => (editing?.kind === "chat" ? editing.target : {})) ??
		{}) as ChatTarget;
	// The chat picker's "a new chat each time" choice, like the agent picker's "a new session each run".
	const NEW_CHAT = "__new__";
	const DEDICATED_CHAT = "__dedicated__";
	let chatMode = $state<"continue" | "new" | "dedicated">(chatStored.mode ?? "continue");
	let chatConversationId = $state(chatStored.conversationId ?? initial.conversationId ?? "");
	let chatModel = $state(chatStored.model ?? "");
	// The person's own approval setting: a schedule is never looser than it, and starts at it.
	let approvalPolicy = $state<"always-allow" | "manual">("manual");
	const settingsStore = useSettingsStore();
	let chatPermission = $state<"ask" | "allow">(
		(chatStored as { permissionMode?: "ask" | "allow" }).permissionMode ?? "ask"
	);
	// Background access comes from signing in (`schedules/grants.ts`); this says when it is missing.
	let grant = $state<ScheduleGrantStatus | null>(null);
	const chatConversations = $derived(
		(page.data.conversations ?? []) as { id: string | { toString(): string }; title: string }[]
	);
	const chatModels = $derived(
		(page.data.models ?? []) as {
			id: string;
			displayName?: string;
			name?: string;
			unlisted?: boolean;
		}[]
	);
	const templateChat = $derived(
		chatConversations.find((c) => String(c.id) === initial.conversationId)
	);

	let name = $state(untrack(() => editing?.name) ?? "");
	let prompt = $state(untrack(() => editing?.prompt) ?? "");
	let deviceId = $state(stored.deviceId ?? initial.deviceId ?? "");
	let workspaceChoice = $state(stored.workspaceId ?? initial.workspaceId ?? "");
	let sessionChoice = $state(
		stored.sessionMode === "existing" ? (stored.sessionId ?? NEW) : (initial.sessionId ?? NEW)
	);
	// Only a mode the permission step does not drive; "" otherwise.
	const storedOwnMode = stored.modeId && !isStepMode(stored.modeId) ? stored.modeId : "";
	let modeId = $state(storedOwnMode);
	let modelId = $state(stored.modelId ?? "");
	// The agent of each new session; "" while none is chosen, when the computer's default is
	// shown, and stored on saving.
	let backend = $state(stored.backend ?? "");
	// The agent the mode and the model above were chosen for.
	let choiceAgent = stored.backend ?? "";
	/** The agent of the stored schedule's fixed session, once the sessions are read. */
	let storedSessionAgent = $state("");
	let sessionsRead = $state(false);
	let agentLoading = $state(false);
	// The choices. "session" is the chosen session's own step. Stored as a word and `step`: "allow"
	// alone is Auto (ADR 0109).
	type Step = "deny" | "ask" | "auto" | "allow" | "session";
	const storedStep: Step =
		stored.step ??
		(stored.permissionMode === "allow" ? "auto" : (stored.permissionMode ?? "ask"));
	// A stored Plan mode is the Plan step, whatever step was stored beside it.
	let stepState = $state<Step>(stored.modeId === "plan" ? "deny" : storedStep);
	// What the user chose here, as opposed to what was filled in for them.
	let stepClicked = $state(false);
	let modePicked = false;
	// A new schedule starts from the user's "New coding sessions" defaults (Settings → Agents); an
	// existing one keeps its own values, and so does any value the user has already changed.
	let sessionDefaults = $state<{ step: string; modelId: string | null } | null>(null);
	function applyModelDefault() {
		const wanted = sessionDefaults?.modelId;
		if (editing || modelId || !wanted) return;
		modelId = findOfferedModel(models, wanted)?.id ?? "";
	}
	let enabled = $state(untrack(() => editing?.enabled) ?? true);
	let stopAfter = $state(
		untrack(() => (editing?.maxOccurrences != null ? String(editing.maxOccurrences) : ""))
	);

	const initialRecurrence: Recurrence = untrack(() => editing?.recurrence) ?? {
		type: "daily",
		at: "09:00",
	};
	let preset = $state<"hours" | "daily" | "weekdays" | "weekly" | "cron">(initialRecurrence.type);
	let hoursEvery = $state(initialRecurrence.type === "hours" ? initialRecurrence.every : 4);
	let at = $state("at" in initialRecurrence ? initialRecurrence.at : "09:00");
	let weekday = $state(initialRecurrence.type === "weekly" ? initialRecurrence.day : 1);
	let cronExpr = $state(initialRecurrence.type === "cron" ? initialRecurrence.expr : "0 9 * * 1-5");
	let timezone = $state(untrack(() => editing?.timezone) ?? browserTimezone());

	// What the machine says.
	let workspaces = $state<CodeWorkspace[]>([]);
	let sessions = $state<CodeAgentSession[]>([]);
	let modes = $state<CodeProviderMode[]>([]);
	let models = $state<CodeProviderModel[]>([]);
	/** The agents that run on the chosen computer, its default first. */
	let agents = $state<string[]>([]);
	let loadingMachine = $state(false);
	let machineNote = $state<string | null>(null);

	// A workspace to create on save.
	let newPath = $state("");
	let newTitle = $state("");

	let preview = $state<{ ok: true; next: Date[] } | { ok: false; error: string } | null>(null);
	let previewTimer: ReturnType<typeof setTimeout> | undefined;
	let busy = $state(false);
	let failure = $state<string | null>(null);

	const pairedDevices = $derived(codeDeviceList.devices.filter((d) => d.status === "paired"));
	const device = $derived(pairedDevices.find((d) => d.id === deviceId));
	const online = $derived(device?.online === true);
	const makingWorkspace = $derived(workspaceChoice === NEW);
	const knownWorkspace = $derived(workspaces.find((w) => w.id === workspaceChoice));
	const timezones = allTimezones();
	// Where a run goes now.
	const sessionNow = $derived(makingWorkspace ? NEW : sessionChoice);
	/** The agent a new session each run is on. */
	const newAgent = $derived(backend || agents[0] || "");
	/** The agent this schedule would run, whose modes and models are offered; "" until known. */
	const provider = $derived(
		sessionNow === NEW
			? newAgent
			: (sessions.find((x) => x.id === sessionNow)?.provider ??
					(sessionsRead ? (agents[0] ?? "") : ""))
	);
	const engine = $derived(provider || backendOf(device)?.id);
	const existingChosen = $derived(sessionNow !== NEW);
	const defaultStep = $derived<Step>(
		sessionDefaults && ["deny", "ask", "auto", "allow"].includes(sessionDefaults.step)
			? (sessionDefaults.step as Step)
			: "ask"
	);
	/** The step shown and saved. A new schedule follows where it runs until a step is clicked; a new
	 * session each run has no step of its own, so that choice falls back to the user's default. */
	const shownStep = $derived.by<Step>(() => {
		const step =
			!editing && !stepClicked ? (existingChosen ? "session" : defaultStep) : stepState;
		return step === "session" && !existingChosen ? defaultStep : step;
	});
	/** The permission steps: Plan is left out for an agent that cannot be held to it, unless it
	 * is what the schedule holds now. */
	const planChoices = $derived(
		(
			[
				["session", m["code.schedule_editor.step_session"]()],
				["deny", m["code.permission_mode.plan"]()],
				["ask", m["code.permission_mode.ask"]()],
				["auto", m["code.permission_mode.auto"]()],
				["allow", m["code.permission_mode.allow"]()],
			] as const
		).filter(
			([step]) =>
				(step !== "session" || existingChosen) &&
				(step !== "deny" || shownStep === "deny" || planOffered(device, engine))
		)
	);
	/** The mode menu is for the user's own opencode agents. On other engines it shows only for a
	 * mode that is not the usual one. */
	const ownModes = $derived(modes.filter((x) => !isStepMode(x.id)));
	const showMode = $derived(
		hasCustomAgents(engine)
			? ownModes.length > 0 || modeId !== ""
			: inUnusualMode(engine ?? "", modeId, modes)
	);

	// Against where the stored schedule sends it.
	const storedSession = stored.sessionMode === "existing" ? stored.sessionId : NEW;
	const storedDevice = $derived(pairedDevices.find((d) => d.id === stored.deviceId));
	const moved = $derived(
		deviceId !== stored.deviceId ||
			sessionNow !== storedSession ||
			(sessionNow === NEW &&
				backend !== "" &&
				backend !== (stored.backend ?? backendOf(storedDevice)?.id))
	);

	// Moving an old schedule must not loosen it. With no stored mode, only a fixed session left
	// where it was has a mode of its own, and an agent of the user's own stays on its computer:
	// anywhere else a schedule from or to opencode is on Plan, so show that. A stored computer that
	// is gone counts as opencode. The computer list may load after mount, so an unmoved schedule
	// waits for the engine.
	const storedEngine = $derived(
		backendOf(storedDevice, stored.sessionMode === "existing" ? storedSessionAgent : stored.backend)
			?.id
	);
	// A row from before agents were stored, with no mode: where there are several, it runs on Plan.
	const unpinned = $derived(
		storedSession === NEW &&
			!stored.backend &&
			!stored.modeId &&
			(storedDevice?.backends?.length ?? 0) > 1
	);
	$effect(() => {
		if (!editing || kind !== "agent" || stepClicked || isStepMode(stored.modeId ?? "")) return;
		// The session's own step comes with the session's own mode: there is no default to show.
		if (stored.step === "session") return;
		const keepsStored = stored.modeId
			? deviceId === stored.deviceId
			: !moved && stored.sessionMode === "existing";
		const opencode = moved
			? hasCustomAgents(engine) || hasCustomAgents(storedEngine)
			: engine !== undefined && hasCustomAgents(engine);
		stepState = (opencode && !keepsStored) || (unpinned && !moved) ? "deny" : storedStep;
	});
	const recurrence = $derived<Recurrence>(
		preset === "hours"
			? { type: "hours", every: Math.trunc(Number(hoursEvery)) }
			: preset === "weekly"
				? { type: "weekly", day: Number(weekday), at }
				: preset === "cron"
					? { type: "cron", expr: cronExpr.trim() }
					: { type: preset, at }
	);

	/** Load what the chosen machine has. An offline one has nothing to load. */
	async function loadMachine(id: string) {
		workspaces = [];
		agents = [];
		modes = [];
		models = [];
		machineNote = null;
		if (!id) return;
		const row = codeDeviceList.devices.find((d) => d.id === id);
		if (row?.online !== true) {
			machineNote = m["code.schedule_editor.offline"]({
				name: row?.name ?? m["code.schedule_editor.machine_fallback"](),
			});
			return;
		}
		loadingMachine = true;
		try {
			const [ws, providers] = await Promise.all([listWorkspaces(id), listProviders(id)]);
			if (deviceId !== id) return;
			workspaces = ws.workspaces;
			agents = providers.providers.filter((p) => p.available).map((p) => p.id);
		} catch (err) {
			machineNote = err instanceof Error ? err.message : m["code.schedule_editor.could_not_read"]();
		} finally {
			loadingMachine = false;
		}
	}

	// The mode filled in for an engine, dropped when another agent's modes are read.
	let filledMode = "";

	/** The modes and models of the agent this schedule would run. */
	async function loadAgent(id: string, agent: string) {
		agentLoading = true;
		const [modeList, modelList] = await Promise.all([
			listProviderModes(id, agent).catch(() => ({ modes: [] })),
			listProviderModels(id, agent).catch(() => ({ models: [] })),
		]);
		if (deviceId !== id || provider !== agent) return;
		agentLoading = false;
		modes = modeList.modes;
		models = modelList.models;
		applyModelDefault();
		if (filledMode && modeId === filledMode) modeId = "";
		filledMode = "";
		// Another engine's modes are its permission settings: its usual one, so the step below
		// decides what a run may do.
		if (!modeId && !hasCustomAgents(agent)) {
			const usual = usualMode(agent);
			filledMode = modeId = modes.find((x) => x.id === usual)?.id ?? "";
		}
	}

	async function loadSessions(id: string, workspaceId: string) {
		sessions = [];
		sessionsRead = false;
		if (!id || !workspaceId || workspaceId === NEW || !online) return;
		try {
			const { agents } = await listWorkspaceAgents(id, workspaceId);
			if (deviceId === id && workspaceChoice === workspaceId) {
				sessions = agents.filter((a) => !a.parentId);
				sessionsRead = true;
				if (id === stored.deviceId) {
					storedSessionAgent =
						sessions.find((x) => x.id === stored.sessionId)?.provider ?? storedSessionAgent;
				}
			}
		} catch {
			sessions = [];
		}
	}

	onMount(() => {
		const unsubscribe = settingsStore?.subscribe((value) => {
			approvalPolicy = value.toolApprovalPolicy ?? "manual";
			// A new schedule starts at the person's own policy.
			if (!editing && value.toolApprovalPolicy === "always-allow") chatPermission = "allow";
			if (approvalPolicy !== "always-allow") chatPermission = "ask";
		});
		void getScheduleGrant()
			.then((status) => (grant = status))
			.catch(() => (grant = null));
		return () => unsubscribe?.();
	});

	// Also read when editing: what "the session's own" falls back to.
	onMount(() => {
		void getAutoApproval()
			.then((a) => {
				if (!a.sessionStart) return;
				sessionDefaults = a.sessionStart;
				applyModelDefault();
			})
			.catch(() => {});
	});

	onMount(() => {
		if (!deviceId && pairedDevices.length === 1) deviceId = pairedDevices[0].id;
	});

	$effect(() => {
		const id = deviceId;
		// Re-read when the machine comes online.
		void online;
		untrack(() => void loadMachine(id));
	});

	// A mode and a model are one agent's own: another agent starts without them, and a list is
	// never another agent's.
	$effect(() => {
		const id = deviceId;
		const agent = provider;
		const running = agents;
		untrack(() => {
			modes = [];
			models = [];
			agentLoading = false;
			if (!agent || running.length === 0) return;
			if (choiceAgent && choiceAgent !== agent) {
				modeId = "";
				modelId = "";
				modePicked = false;
				filledMode = "";
			}
			choiceAgent = agent;
			if (running.includes(agent)) void loadAgent(id, agent);
		});
	});

	$effect(() => {
		const id = deviceId;
		const ws = workspaceChoice;
		void online;
		untrack(() => void loadSessions(id, ws));
	});

	// The preview follows the timetable, a beat after the last keystroke.
	$effect(() => {
		const rec = recurrence;
		const tz = timezone;
		clearTimeout(previewTimer);
		previewTimer = setTimeout(() => {
			previewRecurrence(rec, tz)
				.then((answer) => {
					if (rec === recurrence && tz === timezone) preview = answer;
				})
				.catch(() => (preview = null));
		}, 250);
		return () => clearTimeout(previewTimer);
	});

	function onDeviceChange() {
		workspaceChoice = "";
		sessionChoice = NEW;
		// Back on the stored computer, its stored agent goes with the stored step.
		modeId = deviceId === stored.deviceId ? storedOwnMode : "";
		modePicked = false;
		modelId = "";
		backend = deviceId === stored.deviceId ? (stored.backend ?? "") : "";
		choiceAgent = backend;
		newPath = "";
	}

	function onWorkspaceChange() {
		sessionChoice = NEW;
	}

	const sessionTitle = (id: string) => sessions.find((x) => x.id === id)?.title;

	async function save() {
		if (busy) return;
		failure = null;
		if (!name.trim()) return (failure = m["code.schedule_editor.err_name"]());
		if (kind === "chat") {
			if (enabled && grant?.required && !grant.granted)
				return (failure = m["code.schedule_editor.err_grant"]());
			if (chatMode === "continue" && !chatConversationId)
				return (failure = m["code.schedule_editor.err_chat"]());
			if (chatMode !== "continue" && !chatModel && !initial.conversationId)
				return (failure = m["code.schedule_editor.err_model"]());
		} else if (!deviceId) return (failure = m["code.schedule_editor.err_machine"]());
		if (kind === "agent") {
			if (!workspaceChoice) return (failure = m["code.schedule_editor.err_workspace"]());
			if (makingWorkspace && !newPath.trim())
				return (failure = m["code.schedule_editor.err_new_dir"]());
		}
		if (!prompt.trim()) return (failure = m["code.schedule_editor.err_prompt"]());
		// Empty = no stopping criterion; `null` clears one on an edit.
		const capRaw = stopAfter == null ? "" : String(stopAfter).trim();
		if (capRaw !== "" && (!/^\d+$/.test(capRaw) || Number(capRaw) < 1 || Number(capRaw) > 100000)) {
			return (failure = m["code.schedule_editor.err_stop_after"]());
		}
		busy = true;
		try {
			if (kind === "chat") {
				const target =
					chatMode === "continue"
						? {
								mode: "continue",
								conversationId: chatConversationId,
								permissionMode: chatPermission,
							}
						: {
								mode: chatMode,
								permissionMode: chatPermission,
								...(initial.conversationId ? { conversationId: initial.conversationId } : {}),
								...(chatModel ? { model: chatModel } : {}),
								...(chatStored.projectId && !initial.conversationId
									? { projectId: chatStored.projectId }
									: {}),
							};
				const input = {
					name: name.trim(),
					prompt: prompt.trim(),
					recurrence,
					timezone,
					enabled,
					maxOccurrences: capRaw === "" ? null : Number(capRaw),
					target,
				};
				const saved = editing
					? await updateSchedule(editing.id, { ...input, kind: "chat" })
					: await createSchedule({ ...input, kind: "chat" });
				onsaved(saved.schedule);
				return;
			}
			let workspaceId = workspaceChoice;
			let workspaceName = knownWorkspace?.name ?? stored.labels?.workspace;
			if (makingWorkspace) {
				const { workspace } = await createWorkspace(deviceId, {
					path: newPath.trim(),
					...(newTitle.trim() ? { title: newTitle.trim() } : {}),
				});
				workspaces = [...workspaces, workspace];
				workspaceId = workspace.id;
				workspaceName = workspace.name;
				// Kept, so a failed save below does not make a second one on retry.
				workspaceChoice = workspace.id;
			}
			const existing = sessionChoice !== NEW && !makingWorkspace;
			// A schedule saved without a mode keeps none until the user chooses something that says
			// what it may do: naming one would switch a fixed session's own mode, so saving could
			// loosen it.
			const untouched =
				editing !== undefined && !stored.modeId && !moved && !stepClicked && !modePicked;
			// Another engine's usual mode, filled in above, must not override Plan.
			const usualOnPlan =
				shownStep === "deny" &&
				engine !== undefined &&
				!hasCustomAgents(engine) &&
				modeId === usualMode(engine);
			const own = usualOnPlan ? "" : modeId;
			// On the session's own step it keeps its mode, unless an agent of the user's own is chosen.
			const mode =
				shownStep === "session"
					? own && !isStepMode(own) && hasCustomAgents(engine)
						? own
						: ""
					: untouched
						? ""
						: own || (shownStep === "deny" ? "plan" : "build");
			const target = {
				deviceId,
				workspaceId,
				sessionMode: existing ? "existing" : "new",
				...(existing ? { sessionId: sessionChoice } : {}),
				// Stored always, so a later change of default does not move it. Unread (the computer
				// is away), the server keeps the stored one or takes the default.
				...(!existing && newAgent ? { backend: newAgent } : {}),
				...(mode ? { modeId: mode } : {}),
				...(modelId ? { modelId } : {}),
				permissionMode:
					shownStep === "auto" || shownStep === "allow"
						? "allow"
						: shownStep === "session"
							? "ask"
							: shownStep,
				...(shownStep === "allow" || shownStep === "session" ? { step: shownStep } : {}),
				labels: {
					...(workspaceName ? { workspace: workspaceName } : {}),
					...(existing ? { session: sessionTitle(sessionChoice) ?? stored.labels?.session } : {}),
				},
			};
			const input = {
				name: name.trim(),
				prompt: prompt.trim(),
				recurrence,
				timezone,
				enabled,
				maxOccurrences: capRaw === "" ? null : Number(capRaw),
				target,
			};
			const saved = editing
				? await updateSchedule(editing.id, { ...input, kind: "agent" })
				: await createSchedule(input);
			onsaved(saved.schedule);
		} catch (err) {
			failure = err instanceof Error ? err.message : m["code.schedule_editor.could_not_save"]();
		} finally {
			busy = false;
		}
	}
</script>

<div class={s.EMBEDDED} data-testid="schedule-editor">
	<form
		class={s.PANEL}
		oninput={() => (dirty = true)}
		onsubmit={(e) => {
			e.preventDefault();
			void save();
		}}
	>
		<div class={s.HEADER}>
			<p class={s.SUBTITLE} data-testid="schedule-subtitle">
				{kind === "chat"
					? m["code.schedule_editor.subtitle_chat"]()
					: m["code.schedule_editor.subtitle"]()}
			</p>
			<ScheduleCreatedBy createdBy={editing?.createdBy} class="mt-2" />
		</div>

		{#if failure}
			<div class="{s.ERROR} mb-4" role="alert">
				<p class="flex items-center gap-1.5 font-medium">
					<LucideTriangleAlert class="size-4 shrink-0" />
					{m["code.schedule_editor.save_failed"]()}
				</p>
				<p class="mt-1 break-words">{failure}</p>
			</div>
		{/if}

		<label class={s.LABEL} for="sched-name">{m["code.schedule_editor.name"]()}</label>
		<input
			id="sched-name"
			class={s.INPUT}
			style="font-size: 16px;"
			maxlength={80}
			placeholder={m["code.schedule_editor.name_placeholder"]()}
			bind:value={name}
			disabled={busy}
		/>

		{#if !editing && !fixedKind && agentsAllowed}
			<div class="mt-6" role="radiogroup" aria-label={m["code.schedule_editor.kind"]()}>
				<span class={s.LABEL}>{m["code.schedule_editor.kind"]()}</span>
				<div class="mt-1 flex flex-wrap gap-4 text-sm text-ink">
					<label class="flex items-center gap-2">
						<input
							type="radio"
							name="sched-kind"
							value="chat"
							bind:group={kind}
							disabled={busy}
							data-testid="kind-chat"
						/>
						{m["code.schedule_editor.kind_chat"]()}
					</label>
					<label class="flex items-center gap-2">
						<input
							type="radio"
							name="sched-kind"
							value="agent"
							bind:group={kind}
							disabled={busy}
							data-testid="kind-agent"
						/>
						{m["code.schedule_editor.kind_agent"]()}
					</label>
				</div>
			</div>
		{/if}

		{#if kind === "chat"}
			<h3 class="{s.SECTION_TITLE} mt-6">{m["code.schedule_editor.where"]()}</h3>
			<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
				<div class="min-w-0">
					<label class={s.LABEL} for="sched-chat">{m["code.schedule_editor.chat"]()}</label>
					<select
						id="sched-chat"
						class={s.INPUT}
						style="font-size: 16px;"
						value={chatMode === "new"
							? NEW_CHAT
							: chatMode === "dedicated"
								? DEDICATED_CHAT
								: chatConversationId}
						onchange={(e) => {
							const value = e.currentTarget.value;
							chatMode =
								value === NEW_CHAT ? "new" : value === DEDICATED_CHAT ? "dedicated" : "continue";
							if (value !== NEW_CHAT && value !== DEDICATED_CHAT) chatConversationId = value;
						}}
						disabled={busy}
					>
						<option value="" disabled>{m["code.schedule_editor.choose_chat"]()}</option>
						<option value={NEW_CHAT}>{m["code.schedule_editor.mode_new"]()}</option>
						<option value={DEDICATED_CHAT}>{m["code.schedule_editor.mode_dedicated"]()}</option>
						{#each chatConversations as c (String(c.id))}
							<option value={String(c.id)}>{c.title}</option>
						{/each}
						{#if chatMode === "continue" && chatConversationId && !chatConversations.some((c) => String(c.id) === chatConversationId)}
							<option value={chatConversationId}>
								{editing?.targetLabel.replace(/^[^›]*›\s*/, "") ?? chatConversationId}
							</option>
						{/if}
					</select>
				</div>
				{#if chatMode !== "continue"}
					<div class="min-w-0">
						{#if templateChat}
							<span class={s.LABEL}>{m["code.schedule_editor.model"]()}</span>
							<p class="py-2 text-sm text-ink-muted">
								{m["code.schedule_editor.same_as_chat"]({ title: templateChat.title })}
							</p>
						{:else}
							<label class={s.LABEL} for="sched-model">{m["code.schedule_editor.model"]()}</label>
							<select
								id="sched-model"
								class={s.INPUT}
								style="font-size: 16px;"
								bind:value={chatModel}
								disabled={busy}
							>
								<option value="" disabled>{m["code.schedule_editor.choose_model"]()}</option>
								{#each chatModels.filter((x) => !x.unlisted) as model (model.id)}
									<option value={model.id}>{model.displayName ?? model.name ?? model.id}</option>
								{/each}
							</select>
						{/if}
					</div>
				{/if}
			</div>
			<p class={s.HINT}>
				{chatMode === "new"
					? m["code.schedule_editor.mode_new_hint"]()
					: chatMode === "dedicated"
						? m["code.schedule_editor.mode_dedicated_hint"]()
						: m["code.schedule_editor.mode_continue_hint"]()}
			</p>

			<div class="mt-4">
				<span class={s.LABEL} id="sched-perm-label">{m["code.schedule_editor.permission"]()}</span>
				<div class="flex flex-wrap gap-2" role="radiogroup" aria-labelledby="sched-perm-label">
					{#each [["ask", m["code.permission_mode.ask"]()], ["allow", m["code.permission_mode.allow"]()]] as const as [value, label] (value)}
						<button
							type="button"
							role="radio"
							aria-checked={chatPermission === value}
							class={chatPermission === value ? s.PRIMARY : s.SECONDARY}
							onclick={() => (chatPermission = value)}
							disabled={busy || (value === "allow" && approvalPolicy !== "always-allow")}
							data-testid={`perm-${value}`}
						>
							{label}
						</button>
					{/each}
				</div>
				{#if chatPermission === "allow"}
					<p class={s.HINT}>{m["code.schedule_editor.permission_allow_hint"]()}</p>
				{:else}
					<p class={s.HINT}>{m["code.schedule_editor.permission_ask_hint"]()}</p>
				{/if}
				{#if approvalPolicy !== "always-allow"}
					<p class={s.HINT}>{m["code.schedule_editor.permission_allow_blocked"]()}</p>
				{/if}
			</div>
			<p class={s.HINT} data-testid="chat-unattended-hint">
				{m["code.schedule_editor.chat_unattended"]()}
			</p>

			{#if grant?.required && !grant.granted}
				<div class="{s.NOTICE} mt-4" data-testid="grant-card">
					<p class="font-medium">{m["code.schedule_editor.grant_title"]()}</p>
					<p class="mt-1 text-xs">{m["code.schedule_editor.grant_text"]()}</p>
					<a
						href="{base}/login?next={encodeURIComponent(`${page.url.pathname}${page.url.search}`)}"
						class="{s.PRIMARY} mt-3 inline-flex"
						data-testid="grant-sign-in"
					>
						{m["code.schedule_editor.grant_sign_in"]()}
					</a>
				</div>
			{/if}
		{:else}
			<h3 class="{s.SECTION_TITLE} mt-6">{m["code.schedule_editor.where"]()}</h3>
			<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
				<div class="min-w-0">
					<label class={s.LABEL} for="sched-device">{m["code.schedule_editor.machine"]()}</label>
					<select
						id="sched-device"
						class={s.INPUT}
						style="font-size: 16px;"
						bind:value={deviceId}
						onchange={onDeviceChange}
						disabled={busy}
					>
						<option value="" disabled>{m["code.schedule_editor.choose_machine"]()}</option>
						{#each pairedDevices as d (d.id)}
							<option value={d.id}
								>{m["code.schedule_editor.machine_option"]({
									name: d.name,
									state: d.online
										? m["code.schedule_editor.online"]()
										: m["code.schedule_editor.offline_state"](),
								})}</option
							>
						{/each}
					</select>
				</div>
				<div class="min-w-0">
					<label class={s.LABEL} for="sched-workspace"
						>{m["code.schedule_editor.workspace"]()}</label
					>
					<select
						id="sched-workspace"
						class={s.INPUT}
						style="font-size: 16px;"
						bind:value={workspaceChoice}
						onchange={onWorkspaceChange}
						disabled={busy || !deviceId}
					>
						<option value="" disabled>
							{loadingMachine
								? m["code.schedule_editor.loading"]()
								: m["code.schedule_editor.choose_workspace"]()}
						</option>
						{#each workspaces as w (w.id)}
							<option value={w.id}>{w.name}</option>
						{/each}
						{#if workspaceChoice && workspaceChoice !== NEW && !knownWorkspace}
							<option value={workspaceChoice}>{stored.labels?.workspace ?? workspaceChoice}</option>
						{/if}
						{#if online}
							<option value={NEW}>{m["code.schedule_editor.new_workspace"]()}</option>
						{/if}
					</select>
				</div>
			</div>
			{#if machineNote}
				<p class="{s.NOTICE} mt-3" data-testid="machine-offline-note">{machineNote}</p>
			{/if}

			{#if makingWorkspace}
				<div
					class="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 sm:items-end"
					data-testid="new-workspace"
				>
					<div class="min-w-0">
						<label class={s.LABEL} for="sched-newpath">{m["code.schedule_editor.new_dir"]()}</label>
						<FolderPathInput
							id="sched-newpath"
							{deviceId}
							available={online}
							bind:value={newPath}
							style="font-size: 16px;"
							placeholder={m["code.schedule_editor.new_dir_placeholder"]()}
							disabled={busy}
						/>
					</div>
					<div class="min-w-0">
						<label class={s.LABEL} for="sched-newtitle"
							>{m["code.schedule_editor.new_title"]()}</label
						>
						<input
							id="sched-newtitle"
							class={s.INPUT}
							style="font-size: 16px;"
							maxlength={120}
							bind:value={newTitle}
							disabled={busy}
						/>
					</div>
					<p class="{s.HINT} sm:col-span-2">
						{m["code.schedule_editor.new_hint"]()}
					</p>
				</div>
			{/if}

			<div class="mt-4 min-w-0">
				<label class={s.LABEL} for="sched-session">{m["code.schedule_editor.session"]()}</label>
				<select
					id="sched-session"
					class={s.INPUT}
					style="font-size: 16px;"
					bind:value={sessionChoice}
					disabled={busy || makingWorkspace || !workspaceChoice}
				>
					<option value={NEW}>{m["code.schedule_editor.session_new"]()}</option>
					{#each sessions as session (session.id)}
						<option value={session.id}>{session.title}</option>
					{/each}
					{#if sessionChoice !== NEW && !sessions.some((x) => x.id === sessionChoice)}
						<option value={sessionChoice}>{stored.labels?.session ?? sessionChoice}</option>
					{/if}
				</select>
				<p class={s.HINT}>
					{sessionChoice === NEW
						? m["code.schedule_editor.session_new_hint"]()
						: m["code.schedule_editor.session_existing_hint"]()}
				</p>
			</div>

			<h3 class="{s.SECTION_TITLE} mt-6">{m["code.schedule_editor.how"]()}</h3>
			<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
				{#if sessionNow === NEW && (agents.length > 1 || (agents.length > 0 && !agents.includes(newAgent)))}
					<div class="min-w-0">
						<label class={s.LABEL} for="sched-agent">{m["code.schedule_editor.agent"]()}</label>
						<select
							id="sched-agent"
							class={s.INPUT}
							style="font-size: 16px;"
							value={newAgent}
							onchange={(e) => (backend = e.currentTarget.value)}
							disabled={busy}
						>
							{#each agents as id (id)}
								<option value={id}>{engineLabel(id)}</option>
							{/each}
							{#if !agents.includes(newAgent)}
								<option value={newAgent}>
									{m["code.profiles.not_running"]({ name: engineLabel(newAgent) ?? newAgent })}
								</option>
							{/if}
						</select>
					</div>
				{/if}
				{#if showMode}<div class="min-w-0">
						<label class={s.LABEL} for="sched-mode">{m["code.schedule_editor.mode"]()}</label>
						<select
							id="sched-mode"
							class={s.INPUT}
							style="font-size: 16px;"
							bind:value={modeId}
							onchange={(e) => (modePicked = e.currentTarget.value !== "")}
							disabled={busy || !deviceId}
						>
							<option value="">{m["code.schedule_editor.mode_default"]()}</option>
							{#each ownModes as mode (mode.id)}
								<option value={mode.id}>{mode.label}</option>
							{/each}
							{#if modeId && !ownModes.some((x) => x.id === modeId)}
								<option value={modeId}>{modes.find((x) => x.id === modeId)?.label ?? modeId}</option
								>
							{/if}
						</select>
					</div>{/if}
				<div class={["min-w-0", !showMode && "sm:col-span-2"]}>
					<label class={s.LABEL} for="sched-model">{m["code.schedule_editor.model"]()}</label>
					<select
						id="sched-model"
						class={s.INPUT}
						style="font-size: 16px;"
						bind:value={modelId}
						disabled={busy || !deviceId}
					>
						<option value="">{m["code.schedule_editor.model_default"]()}</option>
						{#each models as model (model.id)}
							<option value={model.id}>{model.label}</option>
						{/each}
						{#if modelId && !models.some((x) => x.id === modelId)}
							<option value={modelId}>{modelId}</option>
						{/if}
					</select>
				</div>
			</div>

			<div class="mt-4">
				<span class={s.LABEL} id="sched-perm-label">{m["code.schedule_editor.permission"]()}</span>
				<div class="flex flex-wrap gap-2" role="radiogroup" aria-labelledby="sched-perm-label">
					{#each planChoices as [value, label] (value)}
						<button
							type="button"
							role="radio"
							aria-checked={shownStep === value}
							class={shownStep === value ? s.PRIMARY : s.SECONDARY}
							onclick={() => {
								stepState = value;
								stepClicked = true;
							}}
							disabled={busy}
						>
							{label}
						</button>
					{/each}
				</div>
				{#if shownStep === "ask"}
					<p class="{s.NOTICE} mt-2" data-testid="ask-warning">
						{m["code.schedule_editor.ask_warning"]()}
					</p>
				{:else if shownStep === "auto"}
					<p class={s.HINT}>{m["code.schedule_editor.allow_hint"]()}</p>
				{:else if shownStep === "allow"}
					<p class="{s.NOTICE} mt-2" data-testid="allow-warning">
						{m["code.schedule_editor.step_allow_hint"]()}
					</p>
				{:else if shownStep === "session"}
					<p class={s.HINT}>{m["code.schedule_editor.step_session_hint"]()}</p>
				{:else}
					<p class={s.HINT}>{m["code.schedule_editor.plan_hint"]()}</p>
				{/if}
				{#if existingChosen && shownStep !== "session"}
					<p class={s.HINT} data-testid="step-comes-back">
						{m["code.schedule_editor.step_comes_back"]()}
					</p>
				{/if}
			</div>
		{/if}

		<label class="{s.LABEL} mt-6" for="sched-prompt">{m["code.schedule_editor.prompt"]()}</label>
		<textarea
			id="sched-prompt"
			class="{s.INPUT} min-h-28"
			style="font-size: 16px;"
			maxlength={8000}
			placeholder={m["code.schedule_editor.prompt_placeholder"]()}
			bind:value={prompt}
			disabled={busy}
		></textarea>

		<h3 class="{s.SECTION_TITLE} mt-6">{m["code.schedule_editor.when"]()}</h3>
		<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
			<div class="min-w-0">
				<label class={s.LABEL} for="sched-preset">{m["code.schedule_editor.repeats"]()}</label>
				<select
					id="sched-preset"
					class={s.INPUT}
					style="font-size: 16px;"
					bind:value={preset}
					disabled={busy}
				>
					<option value="hours">{m["code.schedule_editor.preset_hours"]()}</option>
					<option value="daily">{m["code.schedule_editor.preset_daily"]()}</option>
					<option value="weekdays">{m["code.schedule_editor.preset_weekdays"]()}</option>
					<option value="weekly">{m["code.schedule_editor.preset_weekly"]()}</option>
					<option value="cron">{m["code.schedule_editor.preset_cron"]()}</option>
				</select>
			</div>
			<div class="min-w-0">
				{#if preset === "hours"}
					<label class={s.LABEL} for="sched-hours">{m["code.schedule_editor.every_hours"]()}</label>
					<input
						id="sched-hours"
						class={s.INPUT}
						style="font-size: 16px;"
						type="number"
						min="1"
						max="720"
						step="1"
						bind:value={hoursEvery}
						disabled={busy}
					/>
				{:else if preset === "cron"}
					<label class={s.LABEL} for="sched-cron">{m["code.schedule_editor.cron"]()}</label>
					<input
						id="sched-cron"
						class="{s.INPUT} font-mono"
						style="font-size: 16px;"
						placeholder="0 9 * * 1-5"
						spellcheck="false"
						autocomplete="off"
						bind:value={cronExpr}
						disabled={busy}
					/>
				{:else}
					<label class={s.LABEL} for="sched-at">{m["code.schedule_editor.at"]()}</label>
					<input
						id="sched-at"
						class={s.INPUT}
						style="font-size: 16px;"
						type="time"
						bind:value={at}
						disabled={busy}
					/>
				{/if}
			</div>
			{#if preset === "weekly"}
				<div class="min-w-0">
					<label class={s.LABEL} for="sched-day">{m["code.schedule_editor.on"]()}</label>
					<select
						id="sched-day"
						class={s.INPUT}
						style="font-size: 16px;"
						bind:value={weekday}
						disabled={busy}
					>
						{#each weekdayNames() as day, index (day)}
							<option value={index}>{day}</option>
						{/each}
					</select>
				</div>
			{/if}
			<div class="min-w-0">
				<label class={s.LABEL} for="sched-tz">{m["code.schedule_editor.timezone"]()}</label>
				<input
					id="sched-tz"
					class={s.INPUT}
					style="font-size: 16px;"
					list="sched-tz-list"
					autocomplete="off"
					bind:value={timezone}
					disabled={busy}
				/>
				<datalist id="sched-tz-list">
					{#each timezones as zone (zone)}
						<option value={zone}></option>
					{/each}
				</datalist>
			</div>
			<div class="min-w-0">
				<label class={s.LABEL} for="sched-stopafter">{m["code.schedule_editor.stop_after"]()}</label
				>
				<input
					id="sched-stopafter"
					class={s.INPUT}
					style="font-size: 16px;"
					type="number"
					min="1"
					max="100000"
					step="1"
					placeholder={m["code.schedule_editor.for_ever"]()}
					autocomplete="off"
					bind:value={stopAfter}
					disabled={busy}
				/>
			</div>
		</div>
		{#if preset === "cron"}
			<p class={s.HINT}>{m["code.schedule_editor.cron_hint"]()}</p>
		{/if}
		<p class={s.HINT} data-testid="stopafter-hint">
			{m["code.schedule_editor.stop_after_hint"]()}
		</p>

		<div class="mt-3 rounded-lg bg-sunken p-3" data-testid="schedule-preview" aria-live="polite">
			{#if preview?.ok}
				<p class="mb-1 flex items-center gap-1.5 text-xs font-medium text-ink">
					<LucideClock class="size-3.5" />
					{m["code.schedule_editor.next_runs"]({ timezone })}
				</p>
				<ul class="space-y-0.5 text-xs text-ink-muted">
					{#each preview.next as when (when.getTime())}
						<li>{formatWhen(when, timezone)}</li>
					{/each}
				</ul>
			{:else if preview}
				<p class="flex items-start gap-1.5 text-xs text-danger" data-testid="preview-error">
					<LucideTriangleAlert class="mt-px size-3.5 shrink-0" />
					<span class="min-w-0 break-words">{preview.error}</span>
				</p>
			{:else}
				<p class="text-xs text-ink-faint">{m["code.schedule_editor.working_out"]()}</p>
			{/if}
		</div>

		<label class="mt-4 flex items-center gap-2 text-sm text-ink">
			<input type="checkbox" bind:checked={enabled} disabled={busy} />
			{m["code.schedule_editor.enabled"]()}
		</label>

		<div class="mt-6 flex flex-wrap justify-end gap-2">
			<button type="button" class={s.SECONDARY} onclick={oncancel} disabled={busy}>
				{m["code.common.cancel"]()}
			</button>
			<button type="submit" class={s.PRIMARY} disabled={busy || agentLoading}>
				{busy
					? m["code.schedule_editor.saving"]()
					: editing
						? m["code.schedule_editor.save_changes"]()
						: m["code.schedule_editor.create"]()}
			</button>
		</div>
	</form>
</div>
