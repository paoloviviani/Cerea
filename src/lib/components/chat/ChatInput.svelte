<script lang="ts">
	import { ApiV3Error } from "#lib/utils/apiV3.ts";
	import { changeChat, refusalMessage } from "#lib/utils/chatApi.ts";
	import { m } from "#lib/paraglide/messages.js";
	import { onDestroy, onMount, tick, untrack } from "svelte";
	import { MediaQuery } from "svelte/reactivity";

	import { afterNavigate } from "$app/navigation";

	import { DropdownMenu } from "bits-ui";
	import IconPlus from "~icons/lucide/plus";
	import {
		MENU_CONTENT,
		MENU_ITEM,
		MENU_SUBTRIGGER,
		MENU_HINT,
	} from "#lib/components/overlay/styles.ts";
	import LucideImage from "~icons/lucide/image";
	import LucideCamera from "~icons/lucide/camera";
	import OpenBrowserModal from "./OpenBrowserModal.svelte";
	import { listBrowserComputers, type BrowserComputer } from "#lib/browserApi.ts";
	import LucideGlobe from "~icons/lucide/globe";
	import LucideFile from "~icons/lucide/file";
	import LucideMicrophone from "~icons/lucide/mic";
	import LucideWand from "~icons/lucide/wand-sparkles";
	import LucideUpload from "~icons/lucide/upload";
	import LucideLink from "~icons/lucide/link";
	import LucideChevronRight from "~icons/lucide/chevron-right";
	import LucideLibrary from "~icons/lucide/library";
	import UrlFetchModal from "./UrlFetchModal.svelte";
	import LucideMic from "~icons/lucide/mic";
	import PermissionShield from "./PermissionShield.svelte";
	import { fileMatchesAllowlist } from "#lib/utils/mimeMatch.ts";
	import {
		isAudioAttachmentMime,
		attachmentsTotalFit,
		maxAttachmentBytesFor,
		TEXT_MIME_ALLOWLIST,
		IMAGE_MIME_ALLOWLIST_DEFAULT,
		AUDIO_MIME_ALLOWLIST,
	} from "#lib/constants/mime.ts";

	import {
		composeDictation,
		dictationSilentEndMessage,
		dictationOffered,
		parseDictationMode,
		dictationAnchor,
		dictationErrorMessage,
		dictationLanguage,
		needsMicrophonePrompt,
		getSpeechRecognition,
		joinTranscript,
		type DictationAnchor,
		type SpeechRecognitionLike,
	} from "#lib/utils/dictation.ts";
	import { isVirtualKeyboard } from "#lib/utils/isVirtualKeyboard.ts";
	import { requireAuthUser } from "#lib/utils/auth.ts";
	import {
		SlashCommandState,
		matchSlashCommand,
		type SlashCommand,
	} from "#lib/utils/slashCommand.svelte.ts";
	import { getCaretCoordinates } from "#lib/utils/caretCoordinates.ts";
	import { page } from "$app/state";
	import { helpSpotlight } from "#lib/stores/helpSpotlight.svelte.ts";
	import { apiV3All } from "#lib/utils/apiV3Pages.ts";
	import type { z } from "zod";
	import type { getKnowledgeBaseEndpoint } from "#lib/api/v3/knowledge.ts";
	import { error as errorToast } from "#lib/stores/errors.ts";
	import SlashCommandAutocomplete from "./SlashCommandAutocomplete.svelte";
	import {
		COMPOSER_DRAFT_DEBOUNCE_MS,
		clearComposerDraft,
		readComposerDraft,
		writeComposerDraft,
	} from "#lib/utils/composerDraft.ts";

	interface Props {
		files?: File[];
		mimeTypes?: string[];
		value?: string;
		placeholder?: string;
		loading?: boolean;
		disabled?: boolean;
		// tools removed
		modelIsMultimodal?: boolean;
		// Knowledge bases attached to THIS conversation, as {id, name} pairs.
		// Bindable: the toggle updates it optimistically, and on the home page —
		// where no conversation exists to PATCH — the list rides into the
		// create-conversation body instead.
		knowledgeBases?: { id: string; name: string }[];
		/** Chat's own tools in the attach row (MCP servers, knowledge bases,
		 * the permission shield). Off for a composer that only wants the
		 * file picker, such as an agent's: those tools do nothing there. */
		chatTools?: boolean;
		// Tool-approval policy override for THIS conversation (ADR 0075).
		// Bindable per-chat state: the toggle flips it and PATCHes the
		// conversation when one exists. `true` means gated calls (web_fetch,
		// MCP tools) run without asking in this chat — the composer's way of
		// overriding the user's setting in either direction; on the home page
		// there is no conversation to override yet, so the toggle there is a
		// no-op until one exists.
		autoApproveTools?: boolean;
		children?: import("svelte").Snippet;
		/** Pinned at the end of the toolbar row, after the pill group that
		 * scrolls horizontally on mobile — never scrolls away with it (the
		 * agent composer's context ring uses this). */
		trailingActions?: import("svelte").Snippet;
		onPaste?: (e: ClipboardEvent) => void;
		focused?: boolean;
		onsubmit?: () => void;
		/** The slash commands the menu completes, or none for a composer
		 * without the menu (chat itself passes none, unchanged). */
		slashCommands?: SlashCommand[] | null;
		/** Called instead of `onsubmit` when the submitted draft is a known
		 * slash command — the caller runs it; the composer owns the routes. */
		onslashcommand?: (command: SlashCommand, args: string) => void;
		/** localStorage key this composer's unsent text persists under (see
		 * `composerDraft.ts`). Null disables persistence — e.g. the read-only
		 * error-state composer. Restored on mount when the bound value starts
		 * empty, saved debounced while typing, dropped the moment the value
		 * empties (a landed send clears it; a refused one never does). */
		draftKey?: string | null;
		/** Set when the browser's dictation writes into the draft: some of the text is spoken. */
		dictated?: boolean;
	}

	let {
		files = $bindable([]),
		mimeTypes = [],
		value = $bindable(""),
		placeholder = "",
		loading = false,
		disabled = false,

		modelIsMultimodal = false,
		knowledgeBases = $bindable([]),
		chatTools = true,
		autoApproveTools = $bindable(false),
		children,
		trailingActions,
		onPaste,
		focused = $bindable(false),
		onsubmit,
		slashCommands = null,
		onslashcommand,
		draftKey = null,
		dictated = $bindable(false),
	}: Props = $props();

	/**
	 * Where the caret is, or null while the box was never focused (then a transcript is
	 * added at the end). The chat window reads it when a recording starts, because the
	 * box is replaced by the recorder and its own selection is gone by the time the text
	 * is ready.
	 */
	export function caret(): { start: number; end: number } | null {
		if (!textareaElement || !textareaEverFocused) return null;
		return { start: textareaElement.selectionStart, end: textareaElement.selectionEnd };
	}

	/**
	 * Puts the caret at `pos` when the box has focus. Live dictation rewrites the draft while
	 * the user may be typing in it; the browser moves the caret to the end on every write.
	 */
	export function setCaret(pos: number): void {
		if (!textareaElement || typeof document === "undefined") return;
		if (document.activeElement !== textareaElement) return;
		const at = Math.max(0, Math.min(pos, textareaElement.value.length));
		textareaElement.setSelectionRange(at, at);
	}

	// The tool-approval gate (ADR 0075) resolves chat override, then the
	// user's setting, then `manual`. Inside a conversation the flip is
	// PATCHed onto it; on the home page there is nothing to PATCH yet, so
	// it only flips the local state the create request reads.
	async function setAutoApproveTools(next: boolean) {
		const previous = autoApproveTools;
		if (previous === next) return;
		autoApproveTools = next;
		if (!page.params.id) return;

		try {
			await changeChat(page.params.id, { toolApproval: next ? "always-allow" : "manual" });
		} catch (err) {
			// Home page has no PATCH to fail (returned above); this rollback
			// is for the conversation-page PATCH only.
			autoApproveTools = previous;
			errorToast.set(refusalMessage(err, m["chat.input.setting_failed"]()));
		}
	}

	const onFileChange = async (e: Event) => {
		if (!e.target) return;
		const target = e.target as HTMLInputElement;
		const selected = Array.from(target.files ?? []);
		// Cleared so the same file, or a second photo, fires change again.
		target.value = "";
		if (selected.length === 0) return;
		// The same limits the server enforces, said before anything is uploaded.
		const accepted: File[] = [];
		for (const file of selected) {
			if (!fileMatchesAllowlist(file, mimeTypes)) {
				errorToast.set(
					m["chat.dropzone.bad_type"]({ allowed: mimeTypes.join(", "), type: file.type })
				);
			} else if (file.size <= maxAttachmentBytesFor(file.type, file.name)) {
				accepted.push(file);
			} else if (isAudioAttachmentMime(file.type, file.name)) {
				errorToast.set(m["chat.audio.too_long"]({ name: file.name }));
			} else {
				errorToast.set(m["chat.dropzone.too_big"]());
			}
		}
		if (accepted.length === 0) return;
		// Together they must fit the request body, not only each on its own.
		if (!attachmentsTotalFit([...files, ...accepted].map((file) => file.size))) {
			errorToast.set(m["chat.dropzone.total_too_big"]());
			return;
		}
		files = [...files, ...accepted];
		await tick();
		void focusTextarea();
	};

	let textareaElement: HTMLTextAreaElement | undefined = $state();
	let isCompositionOn = $state(false);
	let blurTimeout: ReturnType<typeof setTimeout> | null = $state(null);
	let slashBlurTimeout: ReturnType<typeof setTimeout> | null = null;

	// The `/` menu, only for a composer that offers commands. No network, no
	// debounce, and the run decision stays with the caller: ChatInput only reports the parsed
	// command when the draft is submitted.
	const slash = new SlashCommandState();
	if (typeof window !== "undefined")
		Object.assign(window, {
			__slash: {
				state: slash,
				commands: () => slashCommands ?? [],
			},
		});
	$effect(() => {
		slash.setCommands(() => slashCommands ?? []);
	});
	const isSlashMenuOpen = $derived(slash.open);
	/** The accepted command's hint, rendered as ghost text after the token. */
	let slashGhost = $derived(slash.ghostHint(value));

	/** The `/` menu's anchor: its token always starts the draft, so the panel
	 * floats above the composer's first line — clear of the mobile send/stop
	 * overlay pinned to the composer's bottom edge. */
	let slashAnchor = $state({ left: 0, bottom: 0 });
	/** Panel width, kept in step with the `w-72` on the listbox. */
	const PANEL_WIDTH = 288;
	function updateSlashAnchor() {
		if (!textareaElement || !slash.token) return;
		const caret = getCaretCoordinates(textareaElement, 0);
		const parent =
			textareaElement.offsetParent instanceof HTMLElement ? textareaElement.offsetParent : null;
		const maxLeft = Math.max(0, (parent?.clientWidth ?? 0) - PANEL_WIDTH);
		slashAnchor = {
			left: Math.min(Math.max(0, textareaElement.offsetLeft + caret.left), maxLeft),
			bottom: parent ? parent.clientHeight - (textareaElement.offsetTop + caret.top) + 4 : 0,
		};
	}

	let fileInputEl: HTMLInputElement | undefined = $state();
	let audioInputEl: HTMLInputElement | undefined = $state();
	let cameraInputEl: HTMLInputElement | undefined = $state();
	/**
	 * A phone or tablet: offer "Take photo", which opens the camera directly.
	 * Android's picker often leaves the camera out when the input lists
	 * specific image types, and desktop browsers ignore `capture` (the item
	 * would only open the file picker again), so it is touch-only. Read after
	 * mount: SSR has no window.
	 */
	let canTakePhoto = $state(false);
	onMount(() => {
		canTakePhoto =
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(pointer: coarse)").matches;
	});
	let isUrlModalOpen = $state(false);
	let isDropdownOpen = $state(false);

	// Below Tailwind's md breakpoint the toolbar row scrolls horizontally and a
	// side-opening submenu (root ~180px plus a flyout up to ~280px) cannot fit
	// beside its parent: floating-ui's shift only corrects the placement's main
	// axis, so for `side="right"` nothing pulls horizontal overflow back and
	// `flip`'s bestFit just keeps the least-clipped side. Stacking the flyouts
	// below their trigger there instead lets shift (horizontal) and flip
	// (vertical) cover both axes; wide screens keep the side cascade as today.
	const narrowViewport = new MediaQuery("(max-width: 767px)");

	// Knowledge bases attachable to THIS conversation. The picker lists what
	// the person can reach (`GET /api/v3/knowledge-bases` is already
	// filtered to the caller's own access server-side), fetched when the
	// submenu opens so a base created moments ago is offered immediately.
	type KnowledgeStore = z.output<typeof getKnowledgeBaseEndpoint.response>;
	let knowledgeStores = $state<KnowledgeStore[] | null>(null);
	let knowledgeStoresLoading = $state(false);
	let knowledgeStoresFailed = $state(false);

	const signedIn = $derived(Boolean(page.data.user));

	// "Open browser…" (ADR 0116, C109): offered only when browser use is on and at least one of the
	// user's computers has its browser ready. Read when the composer mounts and each time the menu opens.
	let browserComputers = $state<BrowserComputer[]>([]);
	let isBrowserModalOpen = $state(false);
	const browserOffered = $derived(chatTools && signedIn && Boolean(page.data.browserUseEnabled));
	async function refreshBrowserComputers() {
		browserComputers = browserOffered ? await listBrowserComputers(page.params.id) : [];
	}
	$effect(() => {
		void refreshBrowserComputers();
	});

	async function loadKnowledgeStores() {
		if (knowledgeStoresLoading) return;
		knowledgeStoresLoading = true;
		knowledgeStoresFailed = false;
		try {
			// A project's past-chat index is never attachable: not offered.
			knowledgeStores = (await apiV3All<KnowledgeStore>("/knowledge-bases", 500)).filter(
				(store) => !store.project
			);
		} catch (err) {
			if (err instanceof ApiV3Error) {
				// The bases list failing to load must not break the menu: it is the
				// same judgement the project dialog makes ("not fatal"), and the
				// submenu says so rather than pretending there is nothing.
				knowledgeStoresFailed = true;
			} else {
				throw err;
			}
		} finally {
			knowledgeStoresLoading = false;
		}
	}

	function isBaseAttached(id: string): boolean {
		return knowledgeBases.some((base) => base.id === id);
	}

	async function toggleKnowledgeBase(store: KnowledgeStore, checked: boolean) {
		const previous = knowledgeBases;
		const next = checked
			? [...knowledgeBases, { id: store.id, name: store.name }]
			: knowledgeBases.filter((base) => base.id !== store.id);
		knowledgeBases = next;

		// No conversation yet: the create request carries the ids, so the base
		// is attached before the first turn is ever generated.
		if (!page.params.id) return;

		try {
			await changeChat(page.params.id, { knowledgeBaseIds: next.map((base) => base.id) });
		} catch (err) {
			// Roll back the optimistic toggle so the checkmark never claims an
			// attachment the server refused; the turn's retrieval would silently
			// miss the base otherwise.
			knowledgeBases = previous;
			// Past the contract's limit the server's sentence is not one for users.
			const offContract = err instanceof ApiV3Error && err.fields.includes("body.knowledgeBaseIds");
			errorToast.set(
				offContract
					? m["chat.input.knowledge_failed"]()
					: refusalMessage(err, m["chat.input.knowledge_failed"]())
			);
		}
	}

	function openPickerWithAccept(accept: string) {
		if (!fileInputEl) return;
		const allAccept = pickerAccept;
		fileInputEl.setAttribute("accept", accept);
		fileInputEl.click();
		queueMicrotask(() => fileInputEl?.setAttribute("accept", allAccept));
	}

	// Text is not filtered by extension: where the composer takes text, the
	// picker offers every file, and a file that is neither text nor something
	// the composer takes is refused after the pick (here for images and audio
	// the composer does not offer, by the server for binary).
	let pickerAccept = $derived(mimeTypes.includes("text/*") ? "" : mimeTypes.join(","));

	function openFilePickerText() {
		openPickerWithAccept(
			mimeTypes.includes("text/*")
				? ""
				: mimeTypes
						.filter((mime) => !(mime === "image/*" || mime.startsWith("image/")))
						.join(",") || TEXT_MIME_ALLOWLIST.join(",")
		);
	}

	const audioAccept = AUDIO_MIME_ALLOWLIST.join(",");
	// Offered only where this composer accepts audio: the flag says a model is
	// there, `mimeTypes` says this surface takes it (the agent composer does not).
	let audioAttachmentsOn = $derived(
		Boolean((page.data as { audioAttachments?: boolean }).audioAttachments) &&
			mimeTypes.some((mime) => mime.startsWith("audio/"))
	);

	// Offered only when an image model resolves for this user (the flag is per user).
	let imageGenerationOn = $derived(
		Boolean((page.data as { imageGeneration?: boolean }).imageGeneration)
	);

	/** Starts a request for a picture in the draft and puts the caret after it. */
	async function startImageDraft() {
		const starter = m["chat.input.create_image_starter"]();
		value = value.trim() === "" ? starter : `${value.trimEnd()}\n\n${starter}`;
		await tick();
		textareaElement?.focus();
		textareaElement?.setSelectionRange(value.length, value.length);
		adjustTextareaHeight();
	}

	function openFilePickerAudio() {
		audioInputEl?.click();
	}

	function openCamera() {
		cameraInputEl?.click();
	}

	function openFilePickerImage() {
		const imageAccept =
			mimeTypes.filter((mime) => mime === "image/*" || mime.startsWith("image/")).join(",") ||
			IMAGE_MIME_ALLOWLIST_DEFAULT.join(",");
		openPickerWithAccept(imageAccept);
	}

	const waitForAnimationFrame = () =>
		typeof requestAnimationFrame === "function"
			? new Promise<void>((resolve) => {
					requestAnimationFrame(() => resolve());
				})
			: Promise.resolve();

	/** A page that opens offers its message box, but not over a field the user is typing in. */
	async function focusOnArrival() {
		await focusTextarea(() => {
			const field = document.activeElement;
			return (
				field !== textareaElement &&
				(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) &&
				// A dialog that navigates is closing: its fields are no longer typed in.
				!field.closest("[role=dialog]")
			);
		});
	}

	async function focusTextarea(typingElsewhere: () => boolean = () => false) {
		if (!textareaElement || textareaElement.disabled || isVirtualKeyboard()) return;
		if (typeof document !== "undefined" && document.activeElement === textareaElement) return;

		await tick();

		if (typeof requestAnimationFrame === "function") {
			await waitForAnimationFrame();
			await waitForAnimationFrame();
		}

		if (!textareaElement || textareaElement.disabled || isVirtualKeyboard()) return;
		if (typingElsewhere()) return;

		try {
			textareaElement.focus({ preventScroll: true });
		} catch {
			textareaElement.focus();
		}

		// Retry only when focus failed due to #app being inert (modal closing transition)
		if (
			typeof document !== "undefined" &&
			document.activeElement !== textareaElement &&
			document.getElementById("app")?.hasAttribute("inert")
		) {
			setTimeout(() => {
				if (!textareaElement || textareaElement.disabled || isVirtualKeyboard()) return;
				if (document.activeElement === textareaElement) return;
				try {
					textareaElement.focus({ preventScroll: true });
				} catch {
					textareaElement.focus();
				}
			}, 350);
		}
	}

	function handleFetchedFiles(newFiles: File[]) {
		if (!newFiles?.length) return;
		files = [...files, ...newFiles];
		queueMicrotask(async () => {
			await tick();
			void focusTextarea();
		});
	}

	onMount(() => {
		void focusOnArrival();
		if (typeof document !== "undefined") {
			document.addEventListener("pagehide", flushDraftPersist);
			return () => document.removeEventListener("pagehide", flushDraftPersist);
		}
	});

	// A second tab signing out removes draft keys under this one: drop the
	// in-memory draft too, but only when it matches what was removed — text
	// typed in this tab after the sign-out must survive. (Storage events
	// fire only in other tabs, so this never answers this tab's own writes.)
	function handleExternalDraftRemoval(event: StorageEvent) {
		const key = draftKey;
		if (!key || event.key !== key || event.newValue !== null) return;
		if (value === event.oldValue) value = "";
	}

	$effect(() => {
		if (typeof window === "undefined") return;
		window.addEventListener("storage", handleExternalDraftRemoval);
		return () => window.removeEventListener("storage", handleExternalDraftRemoval);
	});

	// Unsent-text persistence (see `draftKey`): the value is the source of
	// truth and storage only follows it. The key effect below owns the swap:
	// restore on mount when the bound value starts empty, save-then-load on
	// every key change (switching conversations/agents swaps the draft rather
	// than carrying it over). A pending debounced write is always settled
	// first, so a fast switch loses nothing and a stale write never lands
	// under the wrong key.
	let draftTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingPersist: { key: string; text: string } | null = null;
	let lastDraftKey: string | null | undefined = undefined;

	function flushDraftPersist() {
		if (draftTimer) {
			clearTimeout(draftTimer);
			draftTimer = null;
		}
		const pending = pendingPersist;
		pendingPersist = null;
		if (pending) writeComposerDraft(pending.key, pending.text);
	}

	$effect(() => {
		const key = draftKey;
		if (key === lastDraftKey) return;
		const prev = lastDraftKey;
		lastDraftKey = key;
		flushDraftPersist();
		if (prev === undefined) {
			// Mount: an explicit initial value (e.g. a shared `?prompt=`)
			// wins over a stored draft; otherwise the draft comes back.
			if (key && !value) {
				const stored = readComposerDraft(key);
				if (stored) value = stored;
			}
			return;
		}
		// Key change: land the outgoing text under its own key (a no-op
		// rewrite when the debounced write already landed), then show the
		// incoming key's draft — or an empty box when it has none.
		if (prev && value) writeComposerDraft(prev, value);
		if (key) value = readComposerDraft(key) ?? "";
	});

	$effect(() => {
		const key = draftKey;
		const text = value;
		if (!key) return;
		if (draftTimer) {
			clearTimeout(draftTimer);
			draftTimer = null;
			pendingPersist = null;
		}
		if (!text) {
			// Empty the moment the value does — a landed send clears it, and
			// a draft the user deleted needs no restoring either. A refused
			// send never empties the value, so its draft survives.
			clearComposerDraft(key);
			return;
		}
		pendingPersist = { key, text };
		draftTimer = setTimeout(() => {
			draftTimer = null;
			pendingPersist = null;
			writeComposerDraft(key, text);
		}, COMPOSER_DRAFT_DEBOUNCE_MS);
	});

	onDestroy(() => {
		if (slashBlurTimeout) clearTimeout(slashBlurTimeout);
		slash.destroy();
		cancelDictation();
		// A reload or navigation unmounts mid-debounce: land the draft now.
		flushDraftPersist();
	});

	afterNavigate(({ shallow, type }) => {
		if (shallow && type === "goto") return;

		cancelDictation();
		void focusOnArrival();
	});

	// Dictation with the browser's speech recognition. The button exists only
	// where the browser offers it, decided after mount (the server render never
	// has a `window`). Interim and final text are written into the draft around
	// what was already typed; anything else that changes the draft (typing, a
	// send clearing it, a slash command) ends the session, so recognition never
	// overwrites a later edit.
	let dictationSupported = $state(false);
	let listening = $state(false);
	let micButton: HTMLButtonElement | undefined = $state();
	let recognition: SpeechRecognitionLike | null = null;
	let dictationAnchorState: DictationAnchor = { before: "", after: "" };
	/** The last value dictation itself wrote: a draft that differs was edited. */
	let lastDictated = "";
	let textareaEverFocused = false;
	onMount(() => {
		dictationSupported = getSpeechRecognition() !== null;
	});
	// One microphone: where the transcription model is there, the recorder is it
	// (the chat window's and the agent composer's own button), and the browser's
	// dictation is the fallback. Otherwise the administrator's choice
	// ("browser"), with the support check.
	const showDictation = $derived(
		!(page.data as { transcriptionEnabled?: boolean }).transcriptionEnabled &&
			dictationOffered(
				(page.data as { dictationBrowser?: boolean }).dictationBrowser ??
					parseDictationMode((page.data as { dictationMode?: string }).dictationMode) === "browser",
				dictationSupported
			)
	);

	/** Ends the session now: no late result is applied. Safe to call anytime. */
	function cancelDictation() {
		dictationRequest++;
		const rec = recognition;
		recognition = null;
		listening = false;
		if (!rec) return;
		rec.onresult = null;
		rec.onerror = null;
		rec.onend = null;
		try {
			rec.abort();
		} catch {
			// already stopped
		}
	}

	/** Bumped on every start and cancel: a microphone prompt answered after
	 * that is ignored. */
	let dictationRequest = 0;

	function startDictation() {
		if (!getSpeechRecognition() || !textareaElement || disabled || loading) return;
		const request = ++dictationRequest;
		const mediaDevices = needsMicrophonePrompt() ? navigator.mediaDevices : undefined;
		if (!mediaDevices?.getUserMedia) {
			beginRecognition(false);
			return;
		}
		// Safari: the prompt has to open from inside this click, so nothing
		// is awaited before this call.
		listening = true;
		mediaDevices.getUserMedia({ audio: true }).then(
			(stream) => {
				for (const track of stream.getTracks()) track.stop();
				if (request !== dictationRequest) return;
				beginRecognition(true);
			},
			() => {
				if (request !== dictationRequest) return;
				listening = false;
				errorToast.set(dictationErrorMessage("not-allowed") ?? undefined);
			}
		);
	}

	/** `micGranted`: the microphone prompt was just accepted, so a refusal from
	 * recognition itself is the system's speech service being off. */
	function beginRecognition(micGranted: boolean) {
		const Ctor = getSpeechRecognition();
		if (!Ctor || !textareaElement || disabled || loading) {
			listening = false;
			return;
		}
		const ta = textareaElement;
		// The caret where the person left it; a composer never focused yet
		// appends at the end.
		dictationAnchorState = textareaEverFocused
			? dictationAnchor(value, ta.selectionStart, ta.selectionEnd)
			: dictationAnchor(value, value.length, value.length);
		lastDictated = value;
		const rec = new Ctor();
		rec.lang = dictationLanguage();
		rec.continuous = true;
		rec.interimResults = true;
		let heardSomething = false;
		rec.onresult = (event) => {
			if (rec !== recognition) return;
			heardSomething = true;
			const next = composeDictation(dictationAnchorState, joinTranscript(event.results));
			lastDictated = next.value;
			value = next.value;
			if (next.value.trim() && joinTranscript(event.results).trim()) dictated = true;
			void tick().then(() => {
				if (rec === recognition) ta.setSelectionRange(next.caret, next.caret);
			});
		};
		rec.onerror = (event) => {
			if (rec !== recognition) return;
			heardSomething = true;
			const message = dictationErrorMessage(
				micGranted && event.error === "not-allowed" ? "service-not-allowed" : event.error
			);
			if (message) errorToast.set(message);
		};
		rec.onend = () => {
			if (rec !== recognition) return;
			// listening is still true only when the session ended by itself.
			const endedBySelf = listening;
			recognition = null;
			listening = false;
			if (endedBySelf && !heardSomething) errorToast.set(dictationSilentEndMessage());
		};
		recognition = rec;
		listening = true;
		try {
			// Synchronous inside the click: Safari needs the user gesture.
			rec.start();
		} catch {
			cancelDictation();
		}
	}

	function toggleDictation() {
		if (!recognition && listening) {
			// Waiting on the microphone prompt: a second click withdraws it.
			cancelDictation();
		} else if (recognition && listening) {
			// stop(), not abort(): a result still in flight lands before `end`.
			listening = false;
			recognition.stop();
		} else {
			cancelDictation();
			startDictation();
		}
	}

	$effect(() => {
		const current = value;
		untrack(() => {
			if (recognition && current !== lastDictated) cancelDictation();
		});
	});
	$effect(() => {
		if (disabled || loading) untrack(cancelDictation);
	});

	function adjustTextareaHeight() {
		if (!textareaElement) {
			return;
		}

		textareaElement.style.height = "auto";
		textareaElement.style.height = `${textareaElement.scrollHeight}px`;

		if (textareaElement.selectionStart === textareaElement.value.length) {
			textareaElement.scrollTop = textareaElement.scrollHeight;
		}
	}

	$effect(() => {
		if (!textareaElement) return;
		void value;
		adjustTextareaHeight();
	});

	function syncSlashFromTextarea() {
		if (!textareaElement) return;
		slash.update(textareaElement.value, textareaElement.selectionStart);
		updateSlashAnchor();
	}

	/** The autocomplete follows every caret move. */
	function syncAutocompleteFromTextarea() {
		syncSlashFromTextarea();
	}

	function handleInput(event: Event) {
		const target = event.currentTarget as HTMLTextAreaElement;
		if (disabled) return;
		slash.update(target.value, target.selectionStart);
		updateSlashAnchor();
	}

	// The textarea reports its own edits; a programmatic write (ChatWindow
	// clearing the draft on submit) reports nothing, so the panel has to notice
	// the token it was tracking is gone.
	$effect(() => {
		slash.syncValue(value);
	});

	async function selectSlashCommand(command: SlashCommand) {
		const replacement = slash.accept(value, command);
		if (!replacement) return;
		value = replacement.value;

		await tick();
		textareaElement?.focus();
		textareaElement?.setSelectionRange(replacement.caret, replacement.caret);
		adjustTextareaHeight();
	}

	function handleKeydown(event: KeyboardEvent) {
		if (isSlashMenuOpen && !isCompositionOn) {
			if (event.key === "ArrowDown" && slash.results.length > 0) {
				event.preventDefault();
				slash.move(1);
				return;
			}
			if (event.key === "ArrowUp" && slash.results.length > 0) {
				event.preventDefault();
				slash.move(-1);
				return;
			}
			// Tab accepts the first
			// result outright; Enter only accepts once the user has arrowed
			// into the list. Otherwise `/etc/hosts is wrong` would be rewritten
			// and swallowed by whatever the menu matched.
			if (event.key === "Tab" && !event.shiftKey && slash.results.length > 0) {
				event.preventDefault();
				void selectSlashCommand(slash.activeResult ?? slash.results[0]);
				return;
			}
			if (event.key === "Enter" && !event.shiftKey && slash.activeResult) {
				event.preventDefault();
				void selectSlashCommand(slash.activeResult);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				slash.dismiss();
				return;
			}
		}

		if (
			event.key === "Enter" &&
			!event.shiftKey &&
			!isCompositionOn &&
			!isVirtualKeyboard() &&
			(value.trim() !== "" || files.length > 0)
		) {
			event.preventDefault();
			cancelDictation();
			// A draft that names a known command runs it instead of sending:
			// `/compact` never reaches the transcript as text, while `/etc/hosts
			// is wrong` (an unknown name, or the `//` escape) still does. The
			// caller runs it — the composer owns the routes — and a send-button
			// submit bypasses this handler entirely, so the composer's own
			// submit re-runs the same parse for that path.
			const helpMatch = /^\/help(?:\s+([\s\S]*))?$/i.exec(value.trim());
			if (helpMatch) {
				const helpQuery = (helpMatch[1] ?? "").trim();
				value = "";
				clearDraft();
				tick();
				helpSpotlight.show({ query: helpQuery, autoAsk: helpQuery.length > 0 });
				return;
			}
			const run = slashCommands ? matchSlashCommand(value, slashCommands) : null;
			if (run && onslashcommand) {
				onslashcommand(run.command, run.args);
				return;
			}
			tick();
			onsubmit?.();
		}
	}

	function handleFocus() {
		textareaEverFocused = true;
		if (requireAuthUser()) {
			return;
		}
		if (blurTimeout) {
			clearTimeout(blurTimeout);
			blurTimeout = null;
		}
		if (slashBlurTimeout) {
			clearTimeout(slashBlurTimeout);
			slashBlurTimeout = null;
		}
		focused = true;
		// Deliberately does NOT open the panel: focusing a restored draft that
		// happens to end in an @token would fire a request and hijack Enter
		// before the user has typed anything.
	}

	function handleBlur(event: FocusEvent) {
		// Focus moving to the mic button (Tab, to stop) is not leaving.
		if (event.relatedTarget !== micButton) cancelDictation();
		// Clicking a
		// row keeps focus (its pointerdown is prevented), but opening the mode
		// pill or the model/effort picker moves focus out — and the `/` menu
		// yields to it rather than floating under it.
		if (slashBlurTimeout) clearTimeout(slashBlurTimeout);
		slashBlurTimeout = setTimeout(() => {
			slashBlurTimeout = null;
			slash.reset();
		}, 100);

		if (!isVirtualKeyboard()) {
			focused = false;
			return;
		}

		if (blurTimeout) {
			clearTimeout(blurTimeout);
		}

		blurTimeout = setTimeout(() => {
			blurTimeout = null;
			focused = false;
		});
	}

	// Show file upload when any mime is allowed (text always; images if multimodal)
	let showFileUpload = $derived(mimeTypes.length > 0);
	let showNoTools = $derived(!showFileUpload);
</script>

<!-- min-w-0: a flex item's default min-width is its content's natural
     (unwrapped) size, which this composer's toolbar row — several pills
     wide — happily supplies. Without this, that natural width wins over
     whatever the actual composer box has available and propagates up
     through every ancestor flex container in the chain, each one
     growing to fit rather than the toolbar row's own pills wrapping to
     fit — invisible normally (nothing else on the page constrains this
     composer that tightly), but the file explorer panel does, and it
     stopped the toolbar row from wrapping at all rather than the
     pill-by-pill degradation the design intends (brief item 2). -->
<div class="flex min-h-full min-w-0 flex-1 flex-col" onpaste={onPaste}>
	<!-- autocomplete=off is not autofill: it opts the composer out of the
	     browser's session form-state restore, which otherwise re-pastes an
	     already-sent prompt into the box on reload mid-generation (the value
	     typed on / travels into this page's history entry across the SPA
	     navigation, and the restore bypasses the Svelte binding). -->
	<div class="relative flex items-start">
		{#if isSlashMenuOpen}
			<SlashCommandAutocomplete
				results={slash.results}
				activeIndex={slash.activeIndex}
				caretAnchor={slashAnchor}
				onselect={(command) => void selectSlashCommand(command)}
				onactivechange={(index) => slash.setActiveIndex(index)}
			/>
		{/if}

		{#if slashGhost && !isSlashMenuOpen}
			<!-- The accepted command's placeholder hint, as ghost text after the
			     token: `/model ‹[model]›`. The typed text is re-rendered
			     transparent so the hint lands exactly after it — same padding,
			     same font, same wrapping — and retires with the first typed
			     argument (ghostHint's own rule). -->
			<div
				class="pointer-events-none absolute inset-x-0 top-0 px-4 pt-4 pb-2"
				style:right={showDictation && !disabled ? "2.25rem" : undefined}
				aria-hidden="true"
			>
				<span class="break-all whitespace-pre text-transparent select-none">{value}</span><span
					class="whitespace-pre text-ink-faint select-none"
				>
					‹{slashGhost}›</span
				>
			</div>
		{/if}

		<textarea
			rows="1"
			tabindex="0"
			inputmode="text"
			autocomplete="off"
			role="combobox"
			aria-autocomplete="list"
			aria-expanded={isSlashMenuOpen}
			aria-controls={isSlashMenuOpen ? "slash-command-listbox" : undefined}
			aria-activedescendant={isSlashMenuOpen && slash.activeIndex >= 0
				? `slash-command-option-${slash.activeIndex}`
				: undefined}
			class="scrollbar-custom max-h-[min(12lh,calc(var(--app-dvh,100dvh)*0.4))] min-w-0 flex-1 resize-none overflow-x-hidden overflow-y-auto border-0 bg-transparent px-4 pt-4 pb-2 outline-hidden focus:ring-0 focus-visible:ring-0 md:max-h-[min(16lh,calc(var(--app-dvh,100dvh)*0.45))]"
			class:text-ink-faint={disabled}
			bind:value
			bind:this={textareaElement}
			data-testid="chat-input"
			oninput={handleInput}
			onkeydown={handleKeydown}
			onkeyup={(event) => {
				// Vertical arrows are only intercepted once results exist; while the
				// search is in flight they move the caret like any other key, so the
				// tracked mention has to follow them too.
				if (
					["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)
				) {
					syncAutocompleteFromTextarea();
				}
			}}
			onclick={syncAutocompleteFromTextarea}
			onselect={syncAutocompleteFromTextarea}
			oncompositionstart={() => (isCompositionOn = true)}
			oncompositionend={() => {
				isCompositionOn = false;
				syncAutocompleteFromTextarea();
			}}
			{placeholder}
			{disabled}
			onfocus={handleFocus}
			onblur={handleBlur}
			onbeforeinput={requireAuthUser}
		></textarea>

		{#if showDictation && !disabled}
			<!-- Dictation. mousedown is prevented so a click keeps the caret in
			     the textarea (a blur would end the session it is about to
			     start); the keyboard reaches it by Tab like any button. -->
			<button
				type="button"
				bind:this={micButton}
				class={[
					"m-2 btn size-8 shrink-0 rounded-full transition-colors",
					listening
						? "bg-danger text-white hover:bg-danger motion-safe:animate-pulse"
						: "text-ink-muted hover:bg-hover hover:text-ink",
				]}
				aria-pressed={listening}
				aria-label={listening
					? m["chat.input.dictation_stop"]()
					: m["chat.input.dictation_start"]()}
				title={listening ? m["chat.input.dictation_stop"]() : m["chat.input.dictation_hint"]()}
				onmousedown={(event) => event.preventDefault()}
				onclick={toggleDictation}
				onblur={(event) => {
					if (event.relatedTarget !== textareaElement) cancelDictation();
				}}
			>
				<LucideMic class="size-4" />
			</button>
			<span class="sr-only" role="status">{listening ? m["chat.input.listening"]() : ""}</span>
		{/if}
	</div>

	{#if !showNoTools || children || trailingActions}
		<!-- relative, w-full + min-w-0: the trailing actions (below) anchor
		     to this, not the inner row's own (intentionally narrower) box,
		     and not the composer form either — see that block's own
		     comment for why the form was wrong. w-full + min-w-0 are load
		     bearing: without them this wrapper has no sizing information
		     of its own and a flex item defaults to its *content's* natural
		     width (every pill unwrapped) rather than shrinking to whatever
		     its own parent actually has available — which the inner row's
		     max-w-[calc(100%-…)] then computed *against*, both numbers
		     drifting further from the real available width the narrower
		     this whole composer got (the file explorer panel open beside
		     it can make it very narrow indeed). -->
		<div class="relative flex w-full min-w-0 items-start">
			<div
				class={[
					// Stops short of the trailing action buttons (reserved
					// below); ChatWindow/AgentComposer report their width.
					// items-start, not items-center: the pill group wraps to a
					// second row on a narrower desktop when it does not fit — a
					// machine-veto banner does the same with its own forced
					// line break (`basis-full`). Centering this row against
					// that now-taller sibling would float `+` down to the
					// wrapped block's vertical middle instead of level with
					// its first line, which is where it belongs (brief item 2:
					// "the + stays at the start of the first [row]").
					"flex max-w-[calc(100%-var(--composer-actions-width,40px))] items-start gap-1.5 px-3 pt-1 pb-3 text-ink-muted",
				]}
			>
				{#if showFileUpload}
					<div class="flex shrink-0 items-center">
						<input
							bind:this={fileInputEl}
							disabled={loading}
							class="absolute hidden size-0"
							aria-label={m["chat.input.upload_label"]()}
							type="file"
							multiple
							onchange={onFileChange}
							onclick={(e) => {
								if (requireAuthUser()) {
									e.preventDefault();
								}
							}}
							accept={pickerAccept}
						/>
						{#if audioAttachmentsOn}
							<input
								bind:this={audioInputEl}
								disabled={loading}
								class="absolute hidden size-0"
								aria-label={m["chat.input.audio_label"]()}
								type="file"
								multiple
								accept={audioAccept}
								onchange={onFileChange}
								onclick={(e) => {
									if (requireAuthUser()) {
										e.preventDefault();
									}
								}}
							/>
						{/if}
						<input
							bind:this={cameraInputEl}
							disabled={loading}
							class="absolute hidden size-0"
							aria-label={m["chat.input.photo_label"]()}
							type="file"
							accept="image/*"
							capture="environment"
							onchange={onFileChange}
							onclick={(e) => {
								if (requireAuthUser()) {
									e.preventDefault();
								}
							}}
						/>

						<DropdownMenu.Root
							bind:open={isDropdownOpen}
							onOpenChange={(open) => {
								if (open && requireAuthUser()) {
									isDropdownOpen = false;
									return;
								}
								isDropdownOpen = open;
								if (open && browserOffered) void refreshBrowserComputers();
							}}
						>
							<DropdownMenu.Trigger
								class="btn size-8 rounded-full border border-line bg-transparent text-ink-muted transition-colors focus-visible:shadow-focus enabled:hover:bg-hover enabled:hover:text-ink"
								disabled={loading}
								aria-label={m["chat.input.attach"]()}
							>
								<IconPlus class="size-4" />
							</DropdownMenu.Trigger>
							<DropdownMenu.Portal>
								<DropdownMenu.Content
									class={MENU_CONTENT + ""}
									side="top"
									sideOffset={8}
									align="start"
									trapFocus={false}
									onCloseAutoFocus={(e) => e.preventDefault()}
									interactOutsideBehavior="defer-otherwise-close"
								>
									{#if modelIsMultimodal}
										<DropdownMenu.Item class={MENU_ITEM} onSelect={() => openFilePickerImage()}>
											<LucideImage class="size-4 text-ink-muted" />
											{m["chat.input.add_images"]()}
										</DropdownMenu.Item>
										{#if canTakePhoto}
											<DropdownMenu.Item class={MENU_ITEM} onSelect={() => openCamera()}>
												<LucideCamera class="size-4 text-ink-muted" />
												{m["chat.input.take_photo"]()}
											</DropdownMenu.Item>
										{/if}
									{/if}

									{#if audioAttachmentsOn}
										<DropdownMenu.Item class={MENU_ITEM} onSelect={() => openFilePickerAudio()}>
											<LucideMicrophone class="size-4 shrink-0 text-ink-muted" />
											<div class="flex flex-col leading-tight">
												<span>{m["chat.input.add_audio"]()}</span>
												<span class={MENU_HINT}>{m["chat.input.add_audio_hint"]()}</span>
											</div>
										</DropdownMenu.Item>
									{/if}

									{#if imageGenerationOn}
										<DropdownMenu.Item class={MENU_ITEM} onSelect={() => startImageDraft()}>
											<LucideWand class="size-4 shrink-0 text-ink-muted" />
											<div class="flex flex-col leading-tight">
												<span>{m["chat.input.create_image"]()}</span>
												<span class={MENU_HINT}>{m["chat.input.create_image_hint"]()}</span>
											</div>
										</DropdownMenu.Item>
									{/if}

									{#if browserOffered && browserComputers.length > 0}
										<DropdownMenu.Item
											class={MENU_ITEM}
											data-testid="open-browser-item"
											onSelect={() => (isBrowserModalOpen = true)}
										>
											<LucideGlobe class="size-4 shrink-0 text-ink-muted" />
											<div class="flex flex-col leading-tight">
												<span>{m["chat.input.open_browser"]()}</span>
												<span class={MENU_HINT}>{m["chat.input.open_browser_hint"]()}</span>
											</div>
										</DropdownMenu.Item>
									{/if}

									<DropdownMenu.Sub>
										<DropdownMenu.SubTrigger class={MENU_SUBTRIGGER}>
											<div class="flex items-center gap-2">
												<LucideFile class="size-4 text-ink-muted" />
												{m["chat.input.add_file"]()}
											</div>
											<div class="ml-auto flex items-center">
												<LucideChevronRight class="size-4 text-ink-faint" />
											</div>
										</DropdownMenu.SubTrigger>
										<DropdownMenu.SubContent
											class={MENU_CONTENT + ""}
											side={narrowViewport.current ? "bottom" : "right"}
											align={narrowViewport.current ? "start" : "center"}
											sideOffset={10}
											collisionPadding={8}
											sticky="always"
											trapFocus={false}
											onCloseAutoFocus={(e) => e.preventDefault()}
											interactOutsideBehavior="defer-otherwise-close"
										>
											<DropdownMenu.Item class={MENU_ITEM} onSelect={() => openFilePickerText()}>
												<LucideUpload class="size-4 text-ink-muted" />
												{m["chat.input.upload_device"]()}
											</DropdownMenu.Item>

											<DropdownMenu.Item class={MENU_ITEM} onSelect={() => (isUrlModalOpen = true)}>
												<LucideLink class="size-4 text-ink-muted" />
												{m["chat.input.add_url"]()}
											</DropdownMenu.Item>
										</DropdownMenu.SubContent>
									</DropdownMenu.Sub>

									<!-- Knowledge bases submenu: attach to THIS conversation, in
							     addition to any bases its project carries. Signed-in only,
							     since retrieval runs as the reader — and hidden entirely
							     when the deployment switch says the pipeline is off. -->
									{#if chatTools && signedIn && page.data.knowledgeEnabled !== false}
										<DropdownMenu.Sub
											onOpenChange={(open) => {
												if (open) void loadKnowledgeStores();
											}}
										>
											<DropdownMenu.SubTrigger class={MENU_SUBTRIGGER}>
												<div class="flex items-center gap-2">
													<LucideLibrary class="size-4 text-ink-muted" />
													{m["chat.input.knowledge"]()}
													{#if knowledgeBases.length > 0}
														<span class="rounded-md bg-accent-subtle px-1.5 text-xs text-accent">
															{knowledgeBases.length}
														</span>
													{/if}
												</div>
												<div class="ml-auto flex items-center">
													<LucideChevronRight class="size-4 text-ink-faint" />
												</div>
											</DropdownMenu.SubTrigger>
											<DropdownMenu.SubContent
												class={MENU_CONTENT + " scrollbar-custom max-h-64 overflow-y-auto"}
												side={narrowViewport.current ? "bottom" : "right"}
												align={narrowViewport.current ? "start" : "center"}
												sideOffset={10}
												collisionPadding={8}
												sticky="always"
												trapFocus={false}
												onCloseAutoFocus={(e) => e.preventDefault()}
												interactOutsideBehavior="defer-otherwise-close"
											>
												{#if knowledgeStoresLoading}
													<DropdownMenu.Item class={MENU_ITEM} disabled>
														{m["chat.input.knowledge_loading"]()}
													</DropdownMenu.Item>
												{:else if knowledgeStoresFailed}
													<DropdownMenu.Item class={MENU_ITEM} disabled>
														{m["chat.input.knowledge_load_failed"]()}
													</DropdownMenu.Item>
												{:else if !knowledgeStores || knowledgeStores.length === 0}
													<DropdownMenu.Item class={MENU_ITEM} disabled>
														{m["chat.input.knowledge_none"]()}
													</DropdownMenu.Item>
												{:else}
													{#each knowledgeStores as store (store.id)}
														<DropdownMenu.CheckboxItem
															checked={isBaseAttached(store.id)}
															onCheckedChange={(checked) => toggleKnowledgeBase(store, checked)}
															closeOnSelect={false}
															class={MENU_ITEM}
														>
															{#snippet children({ checked })}
																<LucideLibrary class="size-4 shrink-0 text-ink-muted" />
																<span class="max-w-52 truncate py-1" title={store.description}>
																	{store.name}
																</span>
																<div class="ml-auto flex items-center">
																	<!-- Toggle visual -->
																	<span
																		class={[
																			"relative mt-px flex h-4 w-7 items-center self-center rounded-full transition-colors",
																			checked ? "bg-accent-solid" : "bg-line-strong",
																		]}
																	>
																		<span
																			class={[
																				"block size-3 translate-x-0.5 rounded-full bg-surface shadow-sm transition-transform",
																				checked ? "translate-x-[14px]" : "translate-x-0.5",
																			]}
																		></span>
																	</span>
																</div>
															{/snippet}
														</DropdownMenu.CheckboxItem>
													{/each}
												{/if}
											</DropdownMenu.SubContent>
										</DropdownMenu.Sub>
									{/if}
								</DropdownMenu.Content>
							</DropdownMenu.Portal>
						</DropdownMenu.Root>
					</div>
				{/if}

				<div
					class="scrollbar-custom flex min-w-0 flex-1 flex-wrap items-center gap-1.5 max-sm:flex-nowrap max-sm:overflow-x-auto"
				>
					{@render children?.()}

					{#if chatTools}
						<!-- Chat-local override of the tool-approval policy (ADR 0075).
						     Inside a conversation this PATCHes the override; on the home
						     page there is no conversation yet, so it only flips the local
						     state that rides into the create request. Web search has no
						     control here: it follows the user's setting. -->
						<PermissionShield
							mode={autoApproveTools ? "allow" : "ask"}
							onselect={(mode) => void setAutoApproveTools(mode === "allow")}
						/>
					{/if}
				</div>

				{#if trailingActions}
					<!-- Positioned against the outer, unconstrained wrapper
					     (above), not the composer form: pinning it to the
					     form's own bottom-right corner (the pre-item-2
					     approach) meant it only ever lined up with `+`/the
					     pill row's first line by coincidence of the form's
					     total height — a taller pill block (wrapped, or a
					     machine-veto banner underneath) changed that height
					     and left it stranded. Anchored here instead, and out
					     of the pill row's own flex flow, it always sits level
					     with the row's first line, in the max-w gap that row
					     reserves for it. -->
					<div class="flex flex-none items-center gap-1.5 sm:absolute sm:top-1 sm:right-3">
						{@render trailingActions()}
					</div>
				{/if}
			</div>
		</div>
	{/if}

	<OpenBrowserModal
		bind:open={isBrowserModalOpen}
		computers={browserComputers}
		conversationId={page.params.id}
	/>
	<UrlFetchModal
		bind:open={isUrlModalOpen}
		acceptMimeTypes={mimeTypes}
		onfiles={handleFetchedFiles}
	/>
</div>

<style>
	/* In the base layer so utility classes (font-mono, text-xs, prose) keep
	   winning over these element selectors, as they did before Tailwind v4 */
	@layer base {
		:global(pre),
		:global(textarea) {
			font-family: inherit;
			box-sizing: border-box;
			line-height: 1.5;
			font-size: 16px;
		}
	}
</style>
