<!--
	A follow-up, with the agent's own settings attached — in the chat's
	own composer.

	The textarea is ChatInput with the session's own mime types: the picker,
	paste and — as in the chat composer (`ChatWindow` + `FileDropzone`) —
	dropping files over the window all feed the same allowlist, the same
	`files` chips and the same upload path. No conversation to PATCH (so no
	web-search or knowledge or tool-approval pills either — the pill row
	hides with an empty allowlist), no hub mentions. What renders instead
	are the pills
	the agent owns, in the chat composer's own pill idiom and inside the
	prompt box like chat's: the mode (the backend's permission vocabulary —
	plan, build, … — listed live from the machine, never a hardcoded set
	that would drift from what it enforces) and the model. Both apply live
	to the open agent, not to one send: the licence is the agent's until it
	is switched again (`session.setMode`/`setModel`). Beside them sits the
	permission selector, Plan · Ask · Allow (Plan is the wire's `deny`): the session's blanket until
	changed, claimed only from the agent's snapshot (the machine's word, never
	an optimistic guess) and disabled on a subagent, which follows its main
	session.

	While a turn is live the stop control joins the send button in its spot
	(chat's own swap has `ChatWindow` render `StopGeneratingBtn` there) — and
	it stays while a permission card is up, because stopping a prompt nobody
	wants to answer is the point of it. The send button stays too: a prompt
	sent mid-turn STEERS it (opencode folds it into the next step), and its
	chevron offers "Stop and send" for the stop-then-prompt path. Steering
	is for prompts only — a `/` command is still refused while a turn runs.

	There is no provider field: the agent already has one, and
	`session.prompt` takes none.

	The reply is NOT inserted optimistically: the transcript stream echoes
	the person's message back, and the stream is the source of truth.
	Sending twice against a slow machine would print twice.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import { tick, untrack } from "svelte";
	import { MediaQuery } from "svelte/reactivity";
	import { DropdownMenu } from "bits-ui";
	import SendSplitButton from "../chat/SendSplitButton.svelte";
	import ComposerFileChips from "#lib/components/chat/ComposerFileChips.svelte";
	import ChatInput from "#lib/components/chat/ChatInput.svelte";
	import FileDropzone from "#lib/components/chat/FileDropzone.svelte";
	import VoiceRecorder from "#lib/components/chat/VoiceRecorder.svelte";
	import IconMic from "~icons/lucide/mic";
	import { page } from "$app/state";
	import LucideLoaderCircle from "~icons/lucide/loader-circle";
	import {
		insertTranscript,
		recordingAnchor,
		transcribeRecording,
	} from "#lib/utils/transcribeRecording.ts";
	import type { DictationAnchor } from "#lib/utils/dictation.ts";
	import { DictationWriter } from "#lib/utils/liveDictation.ts";
	import { pastedAttachments } from "#lib/utils/composerFiles.ts";
	import { FileDrag } from "#lib/utils/fileDrag.svelte.ts";
	import { useSettingsStore } from "#lib/stores/settings.ts";
	import StopGeneratingBtn from "#lib/components/StopGeneratingBtn.svelte";
	import LucideChevronDown from "~icons/lucide/chevron-down";
	import LucideCheck from "~icons/lucide/check";
	import { composerPillClass } from "#lib/components/composerPill.ts";
	import LucideTriangleAlert from "~icons/lucide/triangle-alert";
	import { isVirtualKeyboard } from "#lib/utils/isVirtualKeyboard.ts";
	import {
		setAgentMode,
		setPermissionMode,
		setAgentModel,
		setAgentEffort,
		compactAgent,
		unrevertAgent,
		listAgentCommands,
		runAgentCommand,
		CodeApiError,
	} from "#lib/codeApi.ts";
	import { stepOf, stepToWire, type PermissionStep } from "#lib/types/machineProtocolConstants.ts";
	import type { CodeDeviceView } from "#lib/codeApi.ts";
	import { codeReauth } from "#lib/stores/codeReauth.svelte.ts";
	import { appendQuote, composerQuotes } from "#lib/stores/composerQuote.svelte.ts";
	import * as s from "#lib/components/overlay/styles.ts";
	import type { CodeProviderMode, CodeProviderModel } from "#lib/types/CodeAgent.ts";
	import { resolveActiveModel } from "#lib/utils/activeModel.ts";
	import { hasCustomAgents, inUnusualMode } from "#lib/utils/engineModes.ts";
	import ModelEffortPicker from "#lib/components/chat/ModelEffortPicker.svelte";
	import ModelPickerDialog from "#lib/components/ModelPickerDialog.svelte";
	import { error as errorToast } from "#lib/stores/errors.ts";
	import {
		readRecent,
		withRecent,
		CODE_RECENT_MODELS_KEY,
		type PickerModel,
	} from "#lib/utils/modelEffortPicker.ts";
	import type {
		AgentCompactionUpdate,
		AgentUsageUpdate,
		CodeAgentSession,
	} from "#lib/types/CodeAgent.ts";
	import {
		matchSlashCommand,
		panelCommands as panelCommandTable,
		type SlashCommand,
	} from "#lib/utils/slashCommand.svelte.ts";
	import type { CodeCommand } from "#lib/types/CodeAgent.ts";
	import ContextMeter from "./ContextMeter.svelte";
	import CommandConfirmSheet from "./CommandConfirmSheet.svelte";
	import PermissionsDialog from "./PermissionsDialog.svelte";
	import type { AutoSetup } from "#lib/utils/autoApproval.ts";
	import IconShield from "~icons/lucide/shield";
	import CopyToClipBoardBtn from "#lib/components/CopyToClipBoardBtn.svelte";
	import {
		clearSentComposerDraft,
		codeDraftKey,
		holdDraftPasted,
		readComposerDraft,
		readDraftPasted,
		writeDraftPasted,
	} from "#lib/utils/composerDraft.ts";
	import { pastesWords, restoresText } from "#lib/utils/pastedText.ts";

	interface Props {
		deviceId: string;
		/** The address's agent id — known even when its snapshot read failed. */
		agentId: string;
		/** The open agent's snapshot: the pills' current values are its. Null
		 * when the snapshot read failed, and the pills then carry no claim. */
		agent: CodeAgentSession | null;
		/** How many exceptions ("Always allow" cards) the session has, for
		 * the details button's badge; the dialog reads the rules itself. */
		permissionExceptions?: number;
		/** Whether a reviewer stands behind Auto here, and the administrator's rows
		 * (ADR 0107); null while unknown, which reads as no reviewer: the step says Allow. */
		autoApproval?: {
			available: boolean;
			perClass: AutoSetup["perClass"];
			degraded?: boolean;
			noDecisionModel?: boolean;
		} | null;
		/** The device row this session is on, for the dialog's coordination
		 * switches (a galopin too old to grant, agent tools off). */
		device?: CodeDeviceView;
		/** Whether a turn is live on the transcript — the send button's spot
		 * carries the stop control while it is, permission prompts included. */
		running?: boolean;
		/** Set when the device's enrollment probe (on agent open, on device
		 * switch — see `CodePanel`) found the daemon's stored credentials
		 * dead: the send is doomed, so it is refused here rather than left
		 * to fail after the person typed something. */
		enrollmentExpired?: boolean;
		/** Set when the device's own row (`codeDeviceList`) currently reports
		 * it unreachable: the send is refused here, before it can fail on a
		 * 502 the daemon was never asked to answer. */
		offline?: boolean;
		/** Called synchronously with the submit, before the POST — the view
		 * engages the column's follow and raises its pending placeholder. It
		 * rejects when the send did not land (the view has already said why),
		 * and the draft is kept. */
		/** `pasted`: whether the text holds pasted or quoted words; absent when not known.
		 * `delivery`: `"queue"` holds the message until the current turn ends when supported. */
		onsend: (
			text: string,
			files: File[],
			pasted?: boolean,
			delivery?: "steer" | "queue"
		) => Promise<void>;
		/** What the picker, paste and chips accept; empty hides the picker. */
		mimeTypes?: string[];
		/** The session's model takes images: the picker offers "Add image(s)"
		 * and paste keeps screenshots. False — or absent, the default — hides
		 * the image affordances; the wire already carries whatever the picker
		 * uploads, so this is display gating only, and it fails closed. */
		modelIsMultimodal?: boolean;
		/** Stops the live turn. The transcript records the ending; this only
		 * carries the request to the daemon. Resolves `false` when the daemon
		 * did not take it, which "Stop and send" reads as "do not send". */
		onstop?: () => void | boolean | Promise<void | boolean>;
		/** Whether this agent's backend takes a per-session thinking effort
		 * (`hello` capability `efforts`); the effort pill needs it too. */
		effortsSupported?: boolean;
		/** Signals the parent to re-read the agent snapshot. The pill labels
		 * are the snapshot's, so a switch is only claimed once the daemon has
		 * confirmed it in a fresh read — the same discipline as the tree's
		 * "never an optimistic splice". */
		onchanged: () => void;
		/** After the permission selector changed the machine's setting: the
		 * parent re-reads the snapshot and the rules (the note and the
		 * exceptions come from them). Falls back to `onchanged`. */
		onpermissionchanged?: () => void;
		/** Opens the re-enroll dialog — the same pointer the sidebar's pill
		 * offers, reached here because the composer is where the dead send
		 * would otherwise be discovered. */
		onreenroll?: () => void;
		/** The latest usage/compaction side-channel frames (M3), tracked by
		 * the view's own fold — null until the first one arrives. */
		usage?: AgentUsageUpdate["usage"] | null;
		lastCompaction?: AgentCompactionUpdate | null;
		/** The two option lists, live from the daemon for the agent's
		 * provider — fetched by the view (whose effects re-run when the
		 * device row lands; the composer's own effects proved unreliable
		 * under hydration, which the e2e caught). Null = still loading; a
		 * failure arrives as the failure string beside it. */
		modes?: CodeProviderMode[] | null;
		modesFailure?: string | null;
		models?: CodeProviderModel[] | null;
		modelsFailure?: string | null;
		/** Models the machine listed but its enrollment policy keeps off the
		 * panel. */
		modelsHidden?: number;
		/** Whether the backend advertised the `usage` capability in `hello` —
		 * the meter renders nothing at all when it did not. */
		usageSupported?: boolean;
		/** Whether the backend can compact on request (`hello` capability
		 * `compact`) — the `/compact` command needs it; ContextMeter's own
		 * "Compact now" hides without it too. */
		compactSupported?: boolean;
		/** Whether the backend can roll a session back (`hello` capability
		 * `revert`) — `/undo` and `/redo` need it. */
		revertSupported?: boolean;
		/** Whether a rollback can be undone (`unrevert`): without it `/redo` is not offered. */
		unrevertSupported?: boolean;
		/** Whether the backend folds a prompt sent mid-turn into the running
		 * turn (`hello` capability `steer`): Send stays beside Stop and the
		 * "Stop and send" chevron shows only then. Without it the stop
		 * control stands alone, as it did before steering. */
		steerSupported?: boolean;
		/** Whether the backend supports queueing multiple follow-ups behind a running turn (`queue`). */
		queueSupported?: boolean;
		/** Whether the backend specifically supports steering (`steer`), distinct from queue-only engines. */
		steerCapable?: boolean;
		/** Opens the rollback confirmation for `/undo` — the view owns it,
		 * because only the transcript knows the last user message's machine
		 * id and carries the same confirm dialog the retry action uses. */
		onundo?: () => void;
		/** Opens the new-agent dialog on this agent's workspace — the view
		 * owns the workspace object the dialog needs. */
		onnew?: () => void;
		/** A narrow column (the chat's side panel): the permission steps are one menu button. */
		compact?: boolean;
	}

	let {
		deviceId,
		agentId,
		agent,
		permissionExceptions = 0,
		autoApproval = null,
		device,
		running = false,
		enrollmentExpired = false,
		offline = false,
		onsend,
		mimeTypes = [],
		modelIsMultimodal = false,
		onstop,
		onchanged,
		onpermissionchanged,
		onreenroll,
		usage = null,
		lastCompaction = null,
		usageSupported = false,
		modes = null,
		modesFailure = null,
		models = null,
		modelsFailure = null,
		modelsHidden = 0,
		compactSupported = false,
		revertSupported = false,
		unrevertSupported = true,
		steerSupported = false,
		queueSupported = false,
		steerCapable = false,
		onundo,
		onnew,

		effortsSupported = false,
		compact = false,
	}: Props = $props();

	let draft = $state("");

	// Dictation by the transcription model: the same recorder chat has, so a
	// deployment whose administrator chose it keeps its microphone here too.
	// (The browser's own dictation is ChatInput's, for every composer.)
	let isRecording = $state(false);
	let isTranscribing = $state(false);
	const recorderEnabled = $derived(
		!!(page.data as { transcriptionEnabled?: boolean }).transcriptionEnabled
	);

	/** The composer, for its caret: the recorder takes its place while recording. */
	let composerInput: ReturnType<typeof ChatInput> | undefined = $state();
	let recordingAnchorState: DictationAnchor = { before: "", after: "" };

	// Live mode (the transcription model has one): the composer stays and the text grows in it.
	// The same recorder and writer as chat; this composer has no "dictated" mark to set.
	let recordingLive = $state(false);
	let liveWriter: DictationWriter | null = null;
	const transcriptionLive = $derived(
		!!(page.data as { transcriptionLive?: boolean }).transcriptionLive
	);

	function startRecording() {
		recordingAnchorState = recordingAnchor(draft, composerInput?.caret() ?? null);
		recordingLive = transcriptionLive;
		liveWriter = recordingLive ? new DictationWriter(recordingAnchorState) : null;
		isRecording = true;
	}

	function endRecording() {
		isRecording = false;
		recordingLive = false;
		liveWriter = null;
	}

	async function liveText(text: string) {
		const result = liveWriter?.apply(draft, text);
		if (!result) return;
		draft = result.value;
		await tick();
		composerInput?.setCaret(result.caret);
	}

	// Cancel in live mode takes the dictated words back out (unless the user has edited them).
	function recordingCancel() {
		const back = liveWriter?.revert(draft);
		if (back !== null && back !== undefined) draft = back;
		endRecording();
	}

	// The transcript goes into the composer at the caret the recording started from,
	// and is never sent: the person reads it, fixes it and sends it themselves.
	async function recordingConfirm(audio: Blob) {
		endRecording();
		isTranscribing = true;
		try {
			const text = await transcribeRecording(audio);
			if (text) draft = insertTranscript(draft, recordingAnchorState, text).value;
		} catch (err) {
			console.error("Could not turn your voice into text:", err);
			errorToast.set(m["chat.window.voice_failed"]());
		} finally {
			isTranscribing = false;
		}
	}
	let files = $state<File[]>([]);
	let focused = $state(false);
	let busy = $state(false);
	/** Once the user queues a message during a running turn on an engine that
	 * supports both steering and queuing, keep queuing consecutive follow-ups
	 * for the rest of that turn so multiple messages can be stacked with Enter. */
	let preferQueue = $state(false);
	$effect(() => {
		if (!running) preferQueue = false;
	});

	/** Files dragged over the window — the same `FileDrag` the chat
	 * composer uses: while a drag is on, the input gives its row to
	 * `FileDropzone`, whose drop fills the same `files` the picker and the
	 * paste do. */
	const drag = new FileDrag();
	/** Drag only offers the dropzone when this session accepts files at
	 * all: `AgentView` fills `mimeTypes` from the machine's `filesSupported`
	 * and an empty allowlist hides the picker and refuses the paste too. */
	let fileUploadEnabled = $derived(mimeTypes.length > 0);

	const settings = useSettingsStore();

	/** A paste that carries files — a screenshot, most often — becomes chips,
	 * and long text becomes the clipboard chip, exactly as the chat composer
	 * treats a paste. The mimeTypes prop already says what this session
	 * accepts; pasted files outside it are dropped by the helper. */
	function handlePaste(e: ClipboardEvent) {
		const added = pastedAttachments(e.clipboardData, {
			mimeTypes,
			directPaste: $settings.directPaste,
		});
		if (added.preventDefault) e.preventDefault();
		if (added.files.length) files = [...files, ...added.files];
		// Text that goes into the box itself; a long paste turned into a chip is a file.
		if (!added.preventDefault && pastesWords(e)) markPasted();
	}

	// Unsent-text persistence: one draft per device+agent, kept on this
	// device only. The view remounts per address, so returning to an agent
	// restores whatever was typed there; a landed send clears it, a refused
	// one keeps it (only the success paths empty the draft below).
	let draftKey = $derived(codeDraftKey(deviceId, agentId));

	// Whether the draft holds pasted or quoted text, sent with the prompt (ADR 0156): `undefined`
	// for a draft restored from storage that does not say. Only an emptied box clears it.
	let pasted = $state<boolean | undefined>(false);
	let pastedBefore = false;
	let hadText = false;

	function markPasted() {
		pasted = true;
		pastedBefore = true;
		holdDraftPasted(draftKey, true);
		writeDraftPasted(draftKey);
	}

	$effect.pre(() => {
		const key = draftKey;
		const stored = readDraftPasted(key);
		pasted = stored ? true : readComposerDraft(key) !== null ? undefined : false;
		holdDraftPasted(key, stored);
	});

	$effect(() => {
		const has = draft !== "";
		if (!has && hadText) {
			pasted = false;
			untrack(() => holdDraftPasted(draftKey, false));
		}
		hadText = has;
	});

	function handleComposerInput(e: Event) {
		if (pastedBefore && e.target instanceof HTMLTextAreaElement && restoresText(e)) markPasted();
	}

	// "Ask about this" (the change review, the file viewer) leaves a quoted block
	// for this composer: it lands in the draft, never sent by itself.
	$effect(() => {
		const key = draftKey;
		if (!composerQuotes.has(key)) return;
		untrack(() => {
			const quote = composerQuotes.take(key);
			if (quote) {
				draft = appendQuote(draft, quote);
				markPasted();
			}
		});
	});

	async function submit() {
		if (enrollmentExpired || offline) return;
		const message = draft.trim();
		if (!message || busy || isTranscribing || isRecording) return;
		// A draft that names a command — panel or the machine's own — runs it
		// instead of posting a message. The ChatInput Enter path parses the
		// same rule and calls onslashcommand directly (below), so this
		// re-parse is only reached by the send button's own form submit —
		// either way one parse runs.
		const run = matchSlashCommand(message, allCommands);
		if (run) {
			if (running) {
				// A prompt steers a running turn; a command must not join it
				// half-explained, so it waits for the turn or for a stop.
				errorToast.set(m["code.composer.mid_turn"]());
				return;
			}
			busy = true;
			const sentKey = draftKey;
			try {
				const ran = await runCommand(run);
				// A command deferred to the confirmation sheet keeps its draft.
				if (ran) {
					clearSentComposerDraft(sentKey, message);
					if (sentKey === draftKey) {
						draft = "";
						files = [];
					}
				}
			} finally {
				busy = false;
			}
			return;
		}
		const delivery =
			running && queueSupported && steerCapable && preferQueue ? ("queue" as const) : undefined;
		await deliverDraft(message, delivery);
	}

	async function deliverDraft(
		message: string,
		delivery?: "steer" | "queue",
		nextPreferQueue?: boolean
	) {
		busy = true;
		const sentKey = draftKey;
		try {
			await onsend(message, files, pasted, delivery);
			if (nextPreferQueue !== undefined) preferQueue = nextPreferQueue;
			// The send landed, so its text is not a draft any more, wherever the
			// composer is by now: it may have been unmounted or moved to another
			// agent while the send was in flight, leaving the text in storage
			// under the key it was typed for.
			clearSentComposerDraft(sentKey, message);
			// Cleared only on a landed send: a refused follow-up keeps its text
			// and its files, like every composer here. And only the text that was
			// sent, and only here: what was typed while the send was in flight is
			// the next message, and a composer now on another agent shows that
			// agent's draft, not this one.
			if (sentKey === draftKey && draft.trim() === message) {
				draft = "";
				files = [];
			}
		} catch {
			// The view shows the failure; the draft stays for another try.
		} finally {
			busy = false;
		}
	}

	async function sendWithDelivery(delivery: "steer" | "queue", nextPreferQueue: boolean) {
		if (enrollmentExpired || offline || busy || isTranscribing || isRecording) return;
		const message = draft.trim();
		if (!message) return;
		if (matchSlashCommand(message, allCommands)) {
			errorToast.set(m["code.composer.mid_turn"]());
			return;
		}
		await deliverDraft(message, delivery, nextPreferQueue);
	}

	/** "Stop and send": end the live turn, then send the draft as the next
	 * turn's prompt. A stop the daemon refused sends nothing and keeps the
	 * draft — the stop's own failure is already on the view's banner. */
	async function stopAndSend() {
		if (enrollmentExpired || offline || busy) return;
		const message = draft.trim();
		if (!message) return;
		if (matchSlashCommand(message, allCommands)) {
			errorToast.set(m["code.composer.mid_turn"]());
			return;
		}
		busy = true;
		const sentKey = draftKey;
		try {
			const wasPasted = pasted;
			if ((await onstop?.()) === false) return;
			await onsend(message, files, wasPasted);
			clearSentComposerDraft(sentKey, message);
			if (sentKey === draftKey && draft.trim() === message) {
				draft = "";
				files = [];
			}
		} catch {
			// As in submit: the view shows why, the draft stays.
		} finally {
			busy = false;
		}
	}

	/** The one panel command run, shared by the Enter path (ChatInput's
	 * `onslashcommand`) and the send button's own form submit. */
	async function onSlashCommand(command: SlashCommand, args: string) {
		if (enrollmentExpired || offline || busy) return;
		if (running) {
			errorToast.set(m["code.composer.mid_turn"]());
			return;
		}
		busy = true;
		const sentKey = draftKey;
		const message = draft.trim();
		try {
			const ran = await runCommand({ command, args });
			// A command deferred to the confirmation sheet keeps its draft —
			// the sheet's own run (or a Cancel) decides what happens next. A
			// composer moved to another agent mid-run shows that agent's draft,
			// which must survive; the old key's stored text goes.
			if (ran) {
				clearSentComposerDraft(sentKey, message);
				if (sentKey === draftKey) {
					draft = "";
					files = [];
				}
			}
		} finally {
			busy = false;
		}
	}

	/** Run one `/` command: a panel command over its existing route, a
	 * backend command through the confirmation gate and `session.command`.
	 * Returns whether the run actually went out — a command held by the
	 * confirmation sheet did not, and the caller keeps its draft. A failure
	 * lands in a toast; the refusal keeps the text to retry. */
	async function runBackendCommand(command: SlashCommand, args: string): Promise<boolean> {
		const full = backendCommands.find((candidate) => candidate.name === command.name);
		if (!full) {
			errorToast.set(m["code.composer.command_gone"]());
			return true;
		}
		// A project-origin or shell-expanding command asks once per (device,
		// name, templateHash) before its first run — the sheet is a speed
		// bump, the machine's commandShell policy the real veto.
		if (
			(full.origin === "project" || full.shell === true) &&
			confirmedHash(full) !== (full.templateHash ?? "")
		) {
			confirming = { command: full, args, pasted };
			return false;
		}
		await executeBackendCommand(full, args, pasted);
		return true;
	}

	async function executeBackendCommand(full: CodeCommand, args: string, wasPasted?: boolean) {
		try {
			await runAgentCommand(deviceId, agentId, {
				name: full.name,
				arguments: args,
				...(wasPasted === undefined ? {} : { pasted: wasPasted }),
				...(full.templateHash ? { templateHash: full.templateHash } : {}),
			});
			// The template a refused run described may have changed since the
			// menu was filled; re-read so the next open is current.
			void refreshBackendCommands();
		} catch (err) {
			if (err instanceof CodeApiError && err.status === 409) {
				errorToast.set(m["code.composer.command_changed"]());
			} else if (err instanceof Error) {
				errorToast.set(err.message);
			} else {
				errorToast.set(m["code.composer.command_refused"]());
			}
		}
	}

	async function confirmBackendCommand() {
		const pending = confirming;
		if (!pending) return;
		rememberConfirmation(pending.command);
		await executeBackendCommand(pending.command, pending.args, pending.pasted);
		confirming = null;
	}

	async function refreshBackendCommands() {
		const token = ++commandsToken;
		try {
			const result = await listAgentCommands(deviceId, agentId);
			if (token === commandsToken) backendCommands = result.commands;
		} catch {
			if (token === commandsToken) backendCommands = [];
		}
	}

	async function runCommand({
		command,
		args,
	}: {
		command: SlashCommand;
		args: string;
	}): Promise<boolean> {
		if (command.group !== "panel") return runBackendCommand(command, args);
		switch (command.name) {
			case "compact": {
				try {
					await compactAgent(deviceId, agentId);
					onchanged();
				} catch (err) {
					if (err instanceof CodeApiError && err.code === "not_supported_by_computer") {
						errorToast.set(m["code.composer.cannot_compact"]());
					} else {
						errorToast.set(
							err instanceof Error ? err.message : m["code.composer.compact_refused"]()
						);
					}
				}
				return true;
			}
			case "undo":
				// The confirmation — and the machine id it needs — live in the
				// view, the same dialog the transcript's retry action uses.
				onundo?.();
				return true;
			case "redo": {
				try {
					await unrevertAgent(deviceId, agentId);
					onchanged();
				} catch (err) {
					errorToast.set(err instanceof Error ? err.message : m["code.composer.undo_refused"]());
				}
				return true;
			}
			case "model": {
				// No argument: open the picker. An argument: the unique fuzzy
				// match applies outright; anything else opens the picker for a
				// proper search rather than guessing between near-misses.
				const query = args.toLowerCase();
				if (!query) {
					modelPickerOpen = true;
					return true;
				}
				const matches = (models ?? []).filter(
					(model) =>
						model.id.toLowerCase().includes(query) || model.label.toLowerCase().includes(query)
				);
				if (matches.length === 1) {
					rememberCodeModel(matches[0].id);
					await applyModel(matches[0].id);
				} else {
					modelPickerOpen = true;
				}
				return true;
			}
			case "mode": {
				const query = args.toLowerCase();
				if (!query) {
					modeMenuOpen = true;
					return true;
				}
				const matches = (modes ?? []).filter(
					(mode) =>
						mode.id.toLowerCase().includes(query) || mode.label.toLowerCase().includes(query)
				);
				if (matches.length === 1) {
					await applyMode(matches[0].id);
				} else {
					modeMenuOpen = true;
				}
				return true;
			}
			case "effort": {
				const query = args.toLowerCase();
				const levels = effortLevels ?? [];
				if (!query) {
					modelPickerOpen = true;
					return true;
				}
				const matches = levels.filter((level) => level.toLowerCase().includes(query));
				if (matches.length === 1) {
					await applyEffort(matches[0]);
				} else {
					modelPickerOpen = true;
				}
				return true;
			}
			case "new":
				onnew?.();
				return true;
			default:
				return true;
		}
	}

	// The panel commands the `/` menu lists, gated on what this agent's
	// backend reports — the table itself lives in slashCommand.svelte.ts,
	// where it is tested.
	let panelCommands = $derived.by(() => {
		return panelCommandTable({
			compact: compactSupported,
			revert: revertSupported,
			unrevert: unrevertSupported,
			efforts: effortsSupported,
			mode: !modesHidden,
		});
	});

	// The menu's backend half: the machine's own command list, fetched once
	// per open agent (and again after each backend run — the template a
	// failed run described may have changed). A machine without the
	// capability (an old galopin: the op 404s) leaves the list empty and
	// the menu panel-only, exactly what batch B already handles.
	let backendCommands = $state<CodeCommand[]>([]);
	let commandsToken = 0;
	$effect(() => {
		const token = ++commandsToken;
		backendCommands = [];
		untrack(async () => {
			try {
				const result = await listAgentCommands(deviceId, agentId);
				if (token === commandsToken) backendCommands = result.commands;
			} catch {
				// Silent fallback by design: the menu is the help, and a
				// machine that cannot answer it still runs every panel
				// command. The refusal that matters comes at run time.
				if (token === commandsToken) backendCommands = [];
			}
		});
	});

	/** The machine's commands mapped into the menu's shape: the group from
	 * the origin (project commands are repo code — the badge says so), the
	 * hint from the template's own placeholders, and a panel-name collision
	 * marked shadowed rather than dropped, so the menu explains the rule it
	 * enforces instead of silently hiding half of it. */
	let allCommands = $derived.by(() => {
		// Read the agent prop directly: the device-row flip that turns the
		// capability gates on arrives with the snapshot, and this derived
		// must re-evaluate on THAT flip, not only on its own inputs'
		// intermediates (the e2e caught the menu staying stale otherwise).
		void agent?.provider;
		const panel = panelCommandTable({
			compact: compactSupported,
			revert: revertSupported,
			unrevert: unrevertSupported,
			efforts: effortsSupported,
			mode: !modesHidden,
		});
		const panelNames = new Set(panel.concat(panelCommands).map((c) => c.name.toLowerCase()));
		const backend = backendCommands.map((command) => {
			const slash: SlashCommand = {
				name: command.name,
				description: command.description ?? "",
				hint: command.hints.length ? command.hints.join(" ") : undefined,
				group:
					command.source === "mcp"
						? "mcp"
						: command.source === "skill"
							? "skill"
							: command.origin === "project"
								? "project"
								: "machine",
				shell: command.shell === true,
			};
			if (panelNames.has(command.name.toLowerCase())) slash.shadowed = true;
			return slash;
		});
		return [...panel, ...backend];
	});

	/** The command the confirmation sheet is open for: a project-origin or
	 * shell-expanding command whose (name, templateHash) this device has
	 * not confirmed yet. Everything else runs straight away. */
	let confirming = $state<{ command: CodeCommand; args: string; pasted?: boolean } | null>(null);
	const CONFIRMED_KEY = "code:command-confirmations:";

	function confirmedHash(command: CodeCommand): string | undefined {
		try {
			const stored = JSON.parse(globalThis.localStorage?.getItem(CONFIRMED_KEY + deviceId) ?? "{}");
			return stored[command.name];
		} catch {
			return undefined;
		}
	}

	function rememberConfirmation(command: CodeCommand) {
		try {
			const key = CONFIRMED_KEY + deviceId;
			const stored = JSON.parse(globalThis.localStorage?.getItem(key) ?? "{}");
			stored[command.name] = command.templateHash ?? "";
			globalThis.localStorage?.setItem(key, JSON.stringify(stored));
		} catch {
			// Storage unavailable (private mode): the confirmation simply
			// re-asks next run — a speed bump, not a correctness problem.
		}
	}

	// One switch in flight at a time; a refusal lands here and the pill
	// shows it, since the snapshot it labels from never changed.
	let applying = $state<string | null>(null);
	let applyFailure = $state<string | null>(null);

	async function applyMode(modeId: string) {
		if (applying || modeId === (agent?.modeId ?? null)) return;
		applying = "mode";
		applyFailure = null;
		try {
			const result = await setAgentMode(deviceId, agentId, modeId);
			if (result.notice) applyFailure = result.notice;
			onchanged();
		} catch (err) {
			applyFailure = err instanceof Error ? err.message : m["code.composer.mode_refused"]();
		} finally {
			applying = null;
		}
	}

	async function applyModel(modelId: string) {
		if (applying || modelId === (agent?.modelId ?? null)) return;
		applying = "model";
		applyFailure = null;
		try {
			await setAgentModel(deviceId, agentId, modelId);
			onchanged();
		} catch (err) {
			applyFailure = err instanceof Error ? err.message : m["code.composer.model_refused"]();
		} finally {
			applying = null;
		}
	}

	/** Set the session's blanket. Not optimistic: the selector shows the
	 * snapshot's word, so a click is only claimed once the parent has re-read
	 * the machine and it agrees. A refusal (a subagent, an unknown session)
	 * lands in the same failure line as the other pills'. */
	async function applyPermissionMode(step: PermissionStep) {
		if (applying || step === permissionMode) return;
		const mode = stepToWire(step, undefined).mode;
		applying = "permission";
		applyFailure = null;
		try {
			await setPermissionMode(deviceId, agentId, mode, { auto: step === "auto" });
			// The selector drives the two built-in agents: Plan runs the plan
			// agent, Ask and Allow the build agent. A custom agent the person
			// picked from the agent list is never switched away.
			const driven = selectorAgent(mode);
			if (driven && agent?.modeId !== driven && isSelectorAgent(agent?.modeId ?? null)) {
				try {
					await setAgentMode(deviceId, agentId, driven);
				} catch {
					// The word is set; the agent switch is a courtesy.
				}
			}
			(onpermissionchanged ?? onchanged)();
		} catch (err) {
			applyFailure = err instanceof Error ? err.message : m["code.composer.permission_refused"]();
		} finally {
			applying = null;
		}
	}

	/** The selector draws only with the machine's word to show (an older
	 * galopin has no `permissionMode`), and never on a stale sign-in: the
	 * server refuses the call anyway. */
	const PERMISSION_SEGMENTS: Array<{
		mode: PermissionStep;
		label: () => string;
		title: () => string;
	}> = [
		{
			mode: "deny",
			label: m["code.permission_mode.plan"],
			title: m["code.composer.plan_title"],
		},
		{
			mode: "ask",
			label: m["code.permission_mode.ask"],
			title: m["code.composer.ask_title"],
		},
		{
			mode: "auto",
			label: m["code.permission_mode.auto"],
			title: m["code.composer.auto_title"],
		},
		{
			mode: "allow",
			label: m["code.permission_mode.allow"],
			title: m["code.composer.allow_title"],
		},
	];
	const permissionStepLabel = $derived(
		PERMISSION_SEGMENTS.find((x) => x.mode === permissionMode)?.label() ?? ""
	);
	/** The third step's setup: this machine's opt-out and the deployment's reviewer. */
	let autoSetup = $derived<AutoSetup | null>(
		autoApproval
			? {
					reviewerAvailable: autoApproval.available,
					perClass: autoApproval.perClass,
					neverReview: device?.neverReview === true,
					degraded: autoApproval.degraded === true,
					noDecisionModel: autoApproval.noDecisionModel === true,
				}
			: null
	);
	let isSubagent = $derived(Boolean(agent?.parentId));
	/** The step the machine reports: `allow` with its per-class map is Auto, without one Allow. */
	let permissionMode = $derived(stepOf(agent?.permissionMode, agent?.autoClasses));
	/** The Auto line under the composer: no decision model wins over reviewer unavailable;
	 * nothing when the reviewer is healthy or the step is not Auto. */
	let autoLine = $derived(
		permissionMode !== "auto" || !autoSetup
			? null
			: autoSetup.noDecisionModel
				? { testid: "permission-no-model-line", text: m["code.auto.no_model"]() }
				: autoSetup.degraded
					? { testid: "permission-degraded-line", text: m["code.auto.degraded"]() }
					: null
	);
	let showPermissionSelector = $derived(permissionMode !== null && !codeReauth.required);

	/** build and plan are driven by the selector (Plan runs plan, Ask and Allow
	 * run build) wherever the machine shows one; custom agents stay listed. */
	const SELECTOR_AGENTS = ["build", "plan"];
	function isSelectorAgent(id: string | null): boolean {
		return id === null || SELECTOR_AGENTS.includes(id);
	}
	function selectorAgent(mode: "deny" | "ask" | "allow"): string | null {
		const want = mode === "deny" ? "plan" : "build";
		return (modes ?? []).some((x) => x.id === want) ? want : null;
	}
	let listedModes = $derived(
		showPermissionSelector && !isSubagent
			? (modes ?? []).filter((x) => !SELECTOR_AGENTS.includes(x.id))
			: (modes ?? [])
	);
	/** Another engine's session, driven by the selector: its modes are not offered while it sits
	 * in the usual one. */
	let modesHidden = $derived(
		showPermissionSelector &&
			!isSubagent &&
			!hasCustomAgents(agent?.provider) &&
			!inUnusualMode(agent?.provider ?? "", agent?.modeId, modes ?? [])
	);
	/** The mode pill stays only when there is a custom agent to pick, or a mode to leave. */
	let showModePill = $derived(
		!modesHidden &&
			(!(showPermissionSelector && !isSubagent) || listedModes.length > 0 || modes === null)
	);

	let modeLabel = $derived.by(() => {
		if (!agent?.modeId) return m["code.composer.mode"]();
		return modes?.find((mode) => mode.id === (agent?.modeId ?? null))?.label ?? agent.modeId;
	});
	/** The model the agent runs: its explicit one, else the backend's
	 * default, so the pill names a real model rather than saying "Model".
	 * The same resolution the picker's checkmark uses (below), so the two
	 * never disagree on which row is active. */
	let currentModel = $derived(resolveActiveModel(agent?.modelId, models));
	let modelLabel = $derived.by(() => {
		if (agent?.modelId) return currentModel?.label ?? agent.modelId;
		return currentModel?.label ?? m["code.composer.model"]();
	});

	/** The effort submenu inside the model/effort pill: only for a backend
	 * that takes one and a model with levels — the same guard the old
	 * standalone Effort pill used, now feeding `ModelEffortPicker`'s
	 * `efforts` prop instead of a pill of its own. */
	let effortLevels = $derived(
		effortsSupported && currentModel?.efforts?.length ? currentModel.efforts : null
	);

	// The shared model/effort pill (`ModelEffortPicker.svelte`, the chat
	// composer's own): the daemon's model list adapted to the picker's
	// `PickerModel` shape (no logo — the /code catalog carries none), and a
	// /code-only recency memory so the short list favours what this device's
	// person actually picks, separate from chat's (`readRecent`/`withRecent`
	// are the pure parts the pill's own utils module keeps, not chat-only).
	let pickerModels = $derived<PickerModel[]>(
		(models ?? []).map((model) => ({
			id: model.id,
			name: model.label,
			description: model.description,
		}))
	);
	let codeRecentIds = $state<string[]>([]);
	$effect(() => {
		codeRecentIds = readRecent(globalThis.localStorage, CODE_RECENT_MODELS_KEY);
	});
	function rememberCodeModel(id: string) {
		codeRecentIds = withRecent(codeRecentIds, id);
		globalThis.localStorage?.setItem(CODE_RECENT_MODELS_KEY, JSON.stringify(codeRecentIds));
	}
	/** "More models": the full searchable dialog (`ModelPickerDialog`, shared
	 * with chat's own "More models"), for a catalog longer than the pill's
	 * six-row short list. */
	let modelDialogOpen = $state(false);
	/** The picker's popover, bindable from the component — `/model` (and
	 * `/effort`) with no argument opens it instead of guessing a choice. */
	let modelPickerOpen = $state(false);
	/** The mode pill's menu, same reason: `/mode` with no argument opens it. */
	let modeMenuOpen = $state(false);
	/** The session's Permissions dialog, opened from the details button
	 * beside the selector; the dialog reads the rules itself. */
	let permissionDetailsOpen = $state(false);

	// Below `sm` the pill row is one nowrap, scrolling line, and the layout
	// (the ring's width, which of two rows carries the model picker) follows.
	const narrowViewport = new MediaQuery("(max-width: 639px)");
	/** The pinned mic/stop/send group's measured width (phones only): the pill
	 * row stops short of it, plus its 8px inset and an 8px breather. */
	let pinnedClusterWidth = $state(40);

	async function applyEffort(effort: string | null) {
		if (applying || effort === (agent?.effort ?? null)) return;
		applying = "effort";
		applyFailure = null;
		try {
			await setAgentEffort(deviceId, agentId, effort);
			onchanged();
		} catch (err) {
			applyFailure = err instanceof Error ? err.message : m["code.composer.effort_refused"]();
		} finally {
			applying = null;
		}
	}

	// The pickers wear the chat composer's own pill classes (`composerPill.ts`,
	// shared with `TogglePill`): the same height, padding, border and
	// resting gray, with the same phone treatment. Blue is reserved for the
	// active choice (the selector's selected segment), as in chat.
	const pillClass = composerPillClass({ picker: true });
	// The selector's segments: a pressed toggle's own blue when selected.
	// Under `sm` all four words stay (an icon-only row left Plan, Auto and Allow
	// unreadable on a phone); the padding steps down so the row still scrolls
	// rather than wraps.
	const segmentClass = (selected: boolean) =>
		[
			"flex h-full flex-none items-center gap-1 rounded-md px-2.5 text-sm font-medium transition-colors focus-visible:shadow-focus focus-visible:outline-hidden disabled:cursor-default max-sm:px-1.5",
			selected ? "bg-surface text-ink shadow-sm dark:bg-raised" : "text-ink-muted hover:text-ink",
		].join(" ");
	const chevronClass = "size-3 opacity-70";
	/** The models-failure reason, shown on demand under its button. Capped so a
	 *  long backend error cannot fill the composer; the full text stays in `title`. */
	const MODELS_REASON_MAX = 300;
	let modelsReasonOpen = $state(false);
	const modelsFailureText = $derived(
		modelsFailure && modelsFailure.length > MODELS_REASON_MAX
			? `${modelsFailure.slice(0, MODELS_REASON_MAX - 1)}…`
			: modelsFailure
	);
	const menuItemClass =
		"flex h-9 items-center gap-1.5 rounded-md px-2 text-sm text-ink-muted select-none focus-visible:outline-hidden data-highlighted:bg-gray-100 sm:h-8 dark:data-highlighted:bg-white/10";
	const menuNoteClass =
		"flex h-9 items-center rounded-md px-2 text-sm text-ink-faint select-none sm:h-8";
</script>

<!-- Window-level drag wiring, exactly as `ChatWindow`'s: the enter/leave
     pair tracks whether a file drag is over the window (the dropzone swap
     inside the form reads it), and the window-level drop keeps the browser
     from navigating away on a stray drop anywhere else. -->
<svelte:window
	ondragenter={drag.enter}
	ondragleave={drag.leave}
	ondragover={(e) => {
		e.preventDefault();
	}}
	ondrop={(e) => {
		e.preventDefault();
		drag.active = false;
	}}
/>

<form
	tabindex="-1"
	oninput={handleComposerInput}
	onsubmit={(e) => {
		e.preventDefault();
		void submit();
	}}
	class={{
		"relative flex w-full max-w-4xl flex-1 flex-col rounded-card border border-line bg-surface shadow-sm transition-shadow focus-within:border-line-strong focus-within:shadow-md dark:bg-raised": true,
		"max-sm:mb-4": focused && isVirtualKeyboard(),
	}}
	style:--composer-actions-width={narrowViewport.current ? `${pinnedClusterWidth + 16}px` : "120px"}
>
	<!-- The pill row's own width cap (ChatInput.svelte) reserves this much
	     for whatever trailingActions renders. 44px covered the ring alone
	     (mobile: send is pinned outside this row entirely, unaffected by
	     the cap). Desktop's trailingActions now also carries the send
	     control (item 2), which the old 44px left too little room for — the
	     pill row could grow wide enough to sit under it, which is exactly
	     what stranded the explorer's Send button under an open file panel
	     until this was widened. -->
	<!-- Pending attachments on their own line above the input, thumbnails at
	     the top left: inside the input's row even a small image was width the
	     text never got back. -->
	<div class="px-1">
		<ComposerFileChips bind:files compact />
	</div>
	<div class="flex w-full items-center">
		{#if isRecording && !recordingLive}
			<!-- File mode: the strip takes the composer's place (rendered below). -->
		{:else if drag.active && fileUploadEnabled}
			<!-- Files are being dragged over the window: the input gives its
			     row to the dropzone, exactly as the chat composer does. The
			     mobile send control goes with it — there is nothing to send
			     while a drop is pending. -->
			<FileDropzone
				bind:files
				bind:onDrag={drag.active}
				{mimeTypes}
				label={m["code.composer.drop_label"]()}
			/>
		{:else}
			<div class="flex w-full flex-1 rounded-card border-none bg-transparent">
				<ChatInput
					bind:this={composerInput}
					placeholder={isTranscribing
						? m["chat.voice.transcribing"]()
						: m["code.composer.placeholder"]()}
					bind:value={draft}
					{draftKey}
					{mimeTypes}
					{modelIsMultimodal}
					onPaste={handlePaste}
					chatTools={false}
					bind:files
					onsubmit={submit}
					bind:focused
					slashCommands={allCommands}
					onslashcommand={onSlashCommand}
				>
					{#snippet children()}
						<!-- Only the state that belongs *in* the prompt box renders here:
				     the mode pill, the permission selector and the status banners.
				     Below `sm` the toolbar row goes nowrap-and-scroll, with the
				     `+` before it and the ring after it pinned outside it, so
				     none of those scroll away. The model/effort control moved
				     to its own row below the form, like the regular chat's
				     model/effort line; the mode (build/plan) pill stays here —
				     a session toggle beside the toggles, not a trailing
				     readout. -->
						{#if showModePill}
							<DropdownMenu.Root bind:open={modeMenuOpen}>
								<DropdownMenu.Trigger
									class={pillClass}
									disabled={applying === "mode"}
									title={m["code.composer.mode_title"]()}
								>
									<span class="max-sm:max-w-20 max-sm:truncate">{modeLabel}</span>
									<LucideChevronDown class={chevronClass} />
								</DropdownMenu.Trigger>
								<DropdownMenu.Portal>
									<DropdownMenu.Content
										class={s.MENU_CONTENT}
										side="top"
										align="start"
										sideOffset={8}
										trapFocus={false}
										onCloseAutoFocus={(e) => e.preventDefault()}
										interactOutsideBehavior="defer-otherwise-close"
									>
										{#if modes === null && !modesFailure}
											<DropdownMenu.Item class={menuNoteClass} disabled
												>{m["code.composer.loading_modes"]()}</DropdownMenu.Item
											>
										{:else if modesFailure}
											<DropdownMenu.Item class={menuNoteClass} disabled>
												{m["code.composer.modes_failed"]({ reason: modesFailure })}
											</DropdownMenu.Item>
										{:else if !listedModes.length}
											<DropdownMenu.Item class={menuNoteClass} disabled>
												{m["code.composer.no_modes"]()}
											</DropdownMenu.Item>
										{:else}
											{#each listedModes as mode (mode.id)}
												<DropdownMenu.Item
													class={menuItemClass}
													onSelect={() => void applyMode(mode.id)}
												>
													<LucideCheck
														class="size-3.5 shrink-0 {mode.id === (agent?.modeId ?? null)
															? 'opacity-100'
															: 'opacity-0'}"
													/>
													<span class="whitespace-nowrap" title={mode.description}>
														{mode.label}
													</span>
												</DropdownMenu.Item>
											{/each}
										{/if}
									</DropdownMenu.Content>
								</DropdownMenu.Portal>
							</DropdownMenu.Root>
						{/if}
						<!-- The permission selector: the session's blanket, Plan · Ask ·
					     Allow. The value is the agent snapshot's word, so a click
					     waits for the machine's answer rather than guessing. On a
					     subagent it is disabled. What it means, and what the machine
					     still holds back, is in the shield's sheet. -->
						{#if showPermissionSelector}
							{#if compact}
								<DropdownMenu.Root>
									<DropdownMenu.Trigger
										class={pillClass}
										disabled={isSubagent || applying !== null}
										aria-label="{m['code.composer.permission_label']()}: {permissionStepLabel}"
										title={isSubagent
											? m["code.composer.permission_subagent"]()
											: m["code.composer.permission_title"]()}
										data-testid="permission-mode"
										data-mode={permissionMode}
									>
										<span>{permissionStepLabel}</span>
										<LucideChevronDown class={chevronClass} />
									</DropdownMenu.Trigger>
									<DropdownMenu.Portal>
										<DropdownMenu.Content
											class={s.MENU_CONTENT}
											side="top"
											align="start"
											sideOffset={8}
											trapFocus={false}
											onCloseAutoFocus={(e) => e.preventDefault()}
											interactOutsideBehavior="defer-otherwise-close"
										>
											<DropdownMenu.RadioGroup
												value={permissionMode ?? ""}
												onValueChange={(value) =>
													void applyPermissionMode(
														value as (typeof PERMISSION_SEGMENTS)[number]["mode"]
													)}
											>
												{#each PERMISSION_SEGMENTS as segment (segment.mode)}
													<DropdownMenu.RadioItem
														value={segment.mode}
														class={menuItemClass}
														title={segment.title()}
														data-testid="permission-mode-{segment.mode}"
													>
														{#snippet children({ checked })}
															<LucideCheck
																class="size-3.5 shrink-0 {checked ? 'opacity-100' : 'opacity-0'}"
															/>
															<span class="whitespace-nowrap">{segment.label()}</span>
														{/snippet}
													</DropdownMenu.RadioItem>
												{/each}
											</DropdownMenu.RadioGroup>
										</DropdownMenu.Content>
									</DropdownMenu.Portal>
								</DropdownMenu.Root>
							{:else}
								<div
									role="radiogroup"
									aria-label={m["code.composer.permission_label"]()}
									aria-busy={applying === "permission"}
									data-testid="permission-mode"
									data-mode={permissionMode}
									title={isSubagent
										? m["code.composer.permission_subagent"]()
										: m["code.composer.permission_title"]()}
									class="flex h-7 flex-none items-center rounded-lg bg-hover p-0.5 max-sm:h-8"
								>
									{#each PERMISSION_SEGMENTS as segment (segment.mode)}
										<button
											type="button"
											role="radio"
											aria-checked={permissionMode === segment.mode}
											disabled={isSubagent || applying !== null}
											title={segment.title()}
											data-testid="permission-mode-{segment.mode}"
											onclick={() => void applyPermissionMode(segment.mode)}
											class={[
												segmentClass(permissionMode === segment.mode),
												(isSubagent || applying !== null) && permissionMode !== segment.mode
													? "opacity-60"
													: "",
											]}
										>
											<span>{segment.label()}</span>
										</button>
									{/each}
								</div>
							{/if}
							{#if showPermissionSelector && !isSubagent}
								<!-- The session's permission details, one click beside the
						     selector: the dialog reads this session's rules itself.
						     The count is the exceptions' pill; on a phone the
						     button is an icon circle like the segments and the
						     count a dot badge, so the row stays one line. -->
								<button
									type="button"
									class={composerPillClass({ compact: true })}
									aria-label={m["code.composer.details_label"]({
										step: permissionStepLabel,
									})}
									title={m["code.composer.details_title"]()}
									data-testid="permission-details"
									onclick={() => (permissionDetailsOpen = true)}
								>
									<span class="relative flex items-center">
										<IconShield class="size-3.5" />
										{#if permissionExceptions > 0}
											<span
												class="absolute -top-1.5 -right-1.5 flex h-3 min-w-3 items-center justify-center rounded-full bg-sunken px-0.5 text-xs font-semibold text-ink-muted sm:hidden"
												>{permissionExceptions}</span
											>
										{/if}
									</span>
									{#if permissionExceptions > 0}
										<span class="max-sm:hidden {s.PILL} {s.PILL_TONES.neutral}"
											>{permissionExceptions}</span
										>
									{/if}
								</button>
							{/if}
						{/if}

						{#if applyFailure}
							<span class="flex min-w-0 items-center gap-1 text-xs text-warn">
								<LucideTriangleAlert class="size-3 shrink-0" />
								<span class="min-w-0 truncate" title={applyFailure}>{applyFailure}</span>
							</span>
						{/if}

						{#if offline}
							<span class="flex min-w-0 items-center gap-1 text-xs text-ink-faint">
								<LucideTriangleAlert class="size-3 shrink-0" />
								<span class="min-w-0 truncate">{m["code.composer.offline"]()}</span>
							</span>
						{:else if enrollmentExpired}
							<span class="flex min-w-0 items-center gap-1 text-xs text-danger">
								<LucideTriangleAlert class="size-3 shrink-0" />
								<span class="min-w-0 truncate">
									{m["code.composer.enrollment_expired"]()}
								</span>
								<button
									type="button"
									class="shrink-0 font-medium underline underline-offset-2"
									onclick={() => onreenroll?.()}
								>
									{m["code.composer.reenroll"]()}
								</button>
							</span>
						{/if}
					{/snippet}
					{#snippet trailingActions()}
						<!-- Desktop's send/stop control (`sendControl`, below) sits
					     after the pill group, in this same row, rather than
					     floating absolutely over the composer — see that
					     snippet's comment for why. The usage ring moved to the
					     mode/model/effort row below the form, trailing it right
					     the way chat's trailing actions clear its model line. -->
						{#if recorderEnabled && !isRecording && !narrowViewport.current}
							{@render micButton()}
						{/if}
						{#if !narrowViewport.current}
							{@render sendControl()}
						{/if}
					{/snippet}
				</ChatInput>
				<!-- Mobile keeps the send/stop control pinned over the composer's
			     bottom-right corner, exactly as `fix/mobile-composer` left it.
			     Desktop instead renders it inside `trailingActions`, above,
			     right after the ring: pinning it here worked only by
			     coincidence, when the pill row and any banner beneath it
			     (the machine-veto banner, `basis-full`-wrapped) happened to
			     add up to the exact height this button's `bottom-2` expected.
			     Anything that changed that height — a longer pill list
			     wrapping to a second row, the banner appearing — left this
			     corner-pinned button stranded below the row it was meant to
			     share (brief item 2). `narrowViewport` picks exactly one of
			     the two: never both, so there is only ever one "Send
			     message"/stop control in the accessibility tree. -->
				{#if narrowViewport.current}
					<!-- One pinned group, mic then stop then send: each button sits in the
					     flow beside the last, so no state (running, transcribing, steer
					     chevron) can make two of them overlap. Its measured width is what
					     the pill row reserves. -->
					<div
						bind:offsetWidth={pinnedClusterWidth}
						data-testid="composer-cluster"
						class="absolute right-2 bottom-2 flex items-end gap-1.5"
					>
						{#if recorderEnabled && !isRecording}
							{@render micButton()}
						{/if}
						{@render sendControl()}
					</div>
				{/if}
			</div>
		{/if}
	</div>
	{#if isRecording}
		<!-- One recorder for both modes, so a live recording that has to fall back to a file
		     carries on in the same strip. Live: below the composer, which stays. -->
		<VoiceRecorder
			live={recordingLive}
			ontext={liveText}
			onlivestop={(result) => {
				endRecording();
				if (!result.complete) errorToast.set(m["chat.voice.live_incomplete"]());
			}}
			onlivefail={() => {
				endRecording();
				errorToast.set(m["chat.voice.live_stopped"]());
			}}
			onlivefallback={() => {
				recordingLive = false;
				liveWriter = null;
			}}
			oncancel={recordingCancel}
			onconfirm={recordingConfirm}
			onerror={(message) => {
				endRecording();
				errorToast.set(message);
			}}
			onnotice={(message) => errorToast.set(message)}
		/>
	{/if}
	{#if autoLine}
		<!-- Why Auto is not what it seems, where the user looks: nobody opens the shield's
		     sheet (which carries the same line). One muted line that truncates. -->
		<p
			class="min-w-0 truncate px-3 pb-1.5 text-xs text-ink-muted"
			title={autoLine.text}
			data-testid={autoLine.testid}
		>
			{autoLine.text}
		</p>
	{/if}
</form>

<!-- The mode/model/effort row, BELOW the composer like the regular chat's
     model/effort row (`ChatWindow`'s `mt-1.5` line under its form): the
     model/effort control renders exactly as chat's does — the shared
     component's own default trigger, quiet gray underline-text, no pill
     border. The usage ring trails the row right — chat's own layout keeps
     trailing actions out of the pill row's flow, and the ring is the agent
     row's trailing action, not another pill. The mode (build/plan) pill
     lives back inside the composer's pill row with the permission selector:
     it is a session toggle like they are, not a trailing readout.
     Outside ChatInput's scrollable toolbar row, so on mobile nothing
     masks any of it. -->
<div
	class="relative mt-1.5 flex h-5 items-center gap-1.5 self-stretch px-0.5 text-xs whitespace-nowrap text-ink-faint max-md:mb-2"
>
	<!-- The model/effort pill: the chat composer's own `ModelEffortPicker`,
	     rendered exactly as chat renders it below its composer — the
	     component's own default trigger (underline-text, no pill border,
	     `· effort ⌄`), with "Model:" and the model's name as its content.
	     The daemon's loading and failure states keep the quiet-text look
	     too. Only the machine-policy footer differs from chat's. -->
	{#if modelsFailure}
		<!-- The reason was only a tooltip, and the desktop app shows none. The
		     text is a button that opens the reason beside it; the title stays. -->
		<button
			type="button"
			class="cursor-pointer text-xs whitespace-nowrap text-ink-faint opacity-60 hover:opacity-100"
			title={modelsFailure}
			aria-expanded={modelsReasonOpen}
			onclick={() => (modelsReasonOpen = !modelsReasonOpen)}
		>
			{m["code.composer.models_failed"]()}
		</button>
		{#if modelsReasonOpen}
			<div
				role="note"
				class="absolute top-full left-0 z-50 mt-1 flex max-w-[min(24rem,calc(100vw-2rem))] flex-col items-start gap-1.5 rounded-lg border border-line bg-raised p-2.5 text-xs whitespace-normal text-ink shadow-md"
			>
				<p class="w-full min-w-0 break-words select-text">{modelsFailureText}</p>
				<CopyToClipBoardBtn
					value={modelsFailureText ?? ""}
					showTooltip={false}
					classNames="cursor-pointer rounded-md px-1.5 py-0.5 text-ink-faint hover:bg-hover"
				>
					{m["code.composer.models_failed_copy"]()}
				</CopyToClipBoardBtn>
			</div>
		{/if}
	{:else if models !== null && !models.length}
		<span class="text-xs whitespace-nowrap text-ink-faint opacity-60">
			{m["code.composer.no_models"]()}
		</span>
	{:else}
		<!-- One pill for loading and loaded alike, so an open menu stays open when the lists
		     arrive: placeholder rows first, then the models and effort levels together. -->
		<ModelEffortPicker
			loading={models === null}
			bind:open={modelPickerOpen}
			models={pickerModels}
			currentId={currentModel?.id ?? agent?.modelId ?? ""}
			recentIds={codeRecentIds}
			efforts={effortLevels}
			effort={agent?.effort ?? undefined}
			onpickModel={(id) => {
				rememberCodeModel(id);
				void applyModel(id);
			}}
			onpickEffort={(level) => void applyEffort(level ?? null)}
			onmore={() => (modelDialogOpen = true)}
			disabled={applying === "model" || applying === "effort"}
		>
			{#if models === null}
				<span class="opacity-60">{m["code.composer.loading_models"]()}</span>
			{:else}
				<span class="shrink-0">{m["code.composer.model_prefix"]()}</span>
				<span class="truncate" title={modelLabel}>{modelLabel}</span>
			{/if}
			{#snippet footer()}
				{#if modelsHidden > 0}
					<div class={menuNoteClass}>
						{m["code.composer.models_hidden"]({ count: modelsHidden })}
					</div>
				{/if}
			{/snippet}
		</ModelEffortPicker>
	{/if}

	<!-- The usage ring, trailing the row: pinned right with `ml-auto`, out
	     of the pill flow, exactly the way chat's trailing actions sit clear
	     of its model/effort line. On mobile it shows only the ring — the
	     value and quotas stay in its own popup. -->
	<span class="ml-auto flex flex-none items-center">
		<ContextMeter
			{deviceId}
			{agentId}
			{usage}
			{lastCompaction}
			supported={usageSupported}
			{running}
			{onchanged}
		/>
	</span>
</div>

{#if modelDialogOpen}
	<ModelPickerDialog
		models={pickerModels}
		currentId={currentModel?.id ?? agent?.modelId ?? ""}
		title={m["code.composer.switch_model"]()}
		subtitle={m["code.composer.switch_model_subtitle"]()}
		onchoose={(id) => {
			modelDialogOpen = false;
			rememberCodeModel(id);
			void applyModel(id);
		}}
		onclose={() => (modelDialogOpen = false)}
	/>
{/if}

{#if confirming}
	<!-- The first-run confirmation for a project or shell command: the
	     snippets and file refs the machine's listing carried, the accept
	     remembered per device in localStorage. -->
	<CommandConfirmSheet
		command={confirming.command}
		onconfirm={() => confirmBackendCommand()}
		onclose={() => (confirming = null)}
	/>
{/if}

{#if permissionDetailsOpen}
	<!-- The session's permission details (the button beside the selector):
	     read-only, opened over the transcript so the approval cards stay in
	     view. A Remove re-reads here and asks the parent to do the same, so
	     the count badge moves with the machine's word. -->
	<PermissionsDialog
		{deviceId}
		{agentId}
		mode={permissionMode}
		setup={autoSetup ?? undefined}
		{device}
		subagent={isSubagent}
		onchanged={() => (onpermissionchanged ?? onchanged)()}
		onclose={() => (permissionDetailsOpen = false)}
	/>
{/if}

{#snippet micButton()}
	<button
		type="button"
		class="btn size-8 self-end rounded-full text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:shadow-focus"
		disabled={isTranscribing}
		onclick={startRecording}
		aria-label={isTranscribing ? m["chat.voice.transcribing"]() : m["chat.window.record"]()}
	>
		{#if isTranscribing}
			<LucideLoaderCircle class="size-4 animate-spin" />
		{:else}
			<IconMic class="size-4" />
		{/if}
	</button>
	<span class="sr-only" role="status">{isTranscribing ? m["chat.voice.transcribing"]() : ""}</span>
{/snippet}

{#snippet sendControl()}
	<!-- One cluster, pinned or inline: while a turn runs it is stop, then
	     send (a steer) with its "Stop and send" chevron; otherwise send alone.
	     Pinned (mobile) the cluster is what floats over the corner, so the
	     buttons stay together at the width of a thumb. -->
	<span class="flex flex-none items-end gap-1.5 self-end">
		{#if running}
			<!-- The stop control, exactly where chat's sits: ChatWindow swaps the
			     send button for StopGeneratingBtn in this same spot while a turn
			     is live. It stays while a permission card is up — stopping a
			     prompt nobody wants to answer is the point of it — and the
			     turn's end comes from the transcript's stream, not from this
			     click. -->
			<StopGeneratingBtn
				onClick={onstop}
				showBorder={true}
				showText
				classNames="h-8 min-w-8 self-end rounded-full border border-line bg-surface transition-colors hover:bg-hover md:px-2.5"
			/>
		{/if}
		{#if !running || steerSupported}
			<SendSplitButton
				disabled={!draft.trim() || busy || enrollmentExpired || offline}
				muted={!draft}
				label={m["code.composer.send"]()}
				title={running
					? preferQueue
						? m["code.composer.queue_running"]()
						: m["code.composer.send_running"]()
					: undefined}
				moreLabel={m["code.composer.more_send"]()}
				queueLabel={m["code.composer.add_to_queue"]()}
				onqueue={running && queueSupported && steerCapable && !preferQueue
					? () => void sendWithDelivery("queue", true)
					: undefined}
				steerLabel={m["code.composer.steer_turn"]()}
				onsteer={running && queueSupported && steerCapable && preferQueue
					? () => void sendWithDelivery("steer", false)
					: undefined}
				stopAndSendLabel={m["code.composer.stop_and_send"]()}
				onstopandsend={running ? () => void stopAndSend() : undefined}
			/>
		{/if}
	</span>
{/snippet}
