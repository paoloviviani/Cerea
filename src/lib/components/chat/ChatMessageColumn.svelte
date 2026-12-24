<!--
	The message column: the chat's scroll machinery and turn rendering,
	shared by every surface that reads like a conversation.

	Extracted from ChatWindow so the coding-agent screen (`/code`) can mount
	the very same column — same sticky-bottom controller, same anchored-turn
	reservation, same `ChatMessage` rendering — instead of a bespoke
	re-implementation that drifts (and re-derives liveness wrong). Everything
	conversation-specific stays with the caller as snippets: the composer
	overlay's content, the empty-conversation introduction, absolutely
	positioned chrome, and anything rendered after the turns.

	The column owns: turn grouping, `createChatScroll` and its structural
	sync, the composer-clearance measurement, the jump buttons, and the
	pending placeholder.
-->
<script lang="ts">
	import { m } from "#lib/paraglide/messages.js";
	import type { Message } from "#lib/types/Message.ts";
	import { flushSync, untrack } from "svelte";
	import type { ComponentProps, Snippet } from "svelte";

	import ChatMessage from "./ChatMessage.svelte";
	import ChatRail from "./ChatRail.svelte";
	import ScrollToBottomBtn from "../ScrollToBottomBtn.svelte";
	import ScrollToPreviousBtn from "../ScrollToPreviousBtn.svelte";
	import { createChatScroll } from "#lib/utils/scroll/chatScroll.svelte.ts";
	import {
		batchStart,
		drawnWindow,
		openAskBefore,
		windowAt,
		type DrawnWindow,
	} from "#lib/utils/scroll/drawnTurns.ts";
	import { anchorShift, holdView, pickAnchor } from "#lib/utils/scroll/holdView.ts";
	import { provideRevealAsk } from "#lib/utils/scroll/revealAsk.ts";
	import { isAssistantGenerationTerminal, lastFailedTurnId } from "#lib/utils/generationState.ts";
	import { NAV_EDGE_SWIPE_ZONE_PX } from "#lib/constants/gestures.ts";
	import type { ElicitationAction, ElicitationRequestPayload } from "#lib/types/McpElicitation.ts";
	import type { CodeSubagentAnchor } from "#lib/types/CodeAgent.ts";
	import type { PresentedFile } from "#lib/utils/presentedFile.ts";

	interface Props {
		messages: Message[];
		messagesAlternatives?: Message["id"][][];
		loading?: boolean;
		/** A send is in flight and nothing on screen will receive its stream yet. */
		pending?: boolean;
		readOnly?: boolean;
		/** The caller's pending-placeholder decision (`shouldShowPendingPlaceholder`). */
		showPlaceholder?: boolean;
		/** The initial history is still folding (the agent panel: a fresh
		 * subscription replays the machine's whole transcript before tailing).
		 * While true the turns stay unmounted — the caller's `loading` snippet
		 * renders instead — and the fold runs without a render per burst; when it
		 * flips false the whole transcript mounts in one flush and the view lands
		 * at the bottom before paint. */
		historyPending?: boolean;
		/** What the person sees while `historyPending` (the agent panel's
		 * "Loading conversation…" skeleton). */
		historyLoading?: Snippet;
		/** Mount only the newest turns, and older ones as the reader goes up
		 * (the chat: a long one is slow to open otherwise). */
		drawNewestOnly?: boolean;
		/** Identity the scroll controller re-initializes on — a conversation id,
		 * or any stable key for a non-conversation surface. */
		conversationKey?: string;
		onretry?: (payload: {
			id: Message["id"];
			content?: string;
			/** Keep the failed turn's partial output and ask the model to go on. */
			continueFromPartial?: boolean;
		}) => void;
		onshowAlternateMsg?: (payload: { id: Message["id"] }) => void;
		/** The "provider refused this thinking level" card's pick, threaded to ChatMessage (see it). */
		onchangeeffort?: ComponentProps<typeof ChatMessage>["onchangeeffort"];
		/** Another model for a turn whose provider ran out of credit, threaded to ChatMessage (see it). */
		providerRecovery?: ComponentProps<typeof ChatMessage>["providerRecovery"];
		/** Pluggable approval-card answer path, threaded to ChatMessage (see it). */
		onanswerElicitation?: (
			request: ElicitationRequestPayload,
			action: ElicitationAction,
			scope?: "always"
		) => Promise<{ ok: boolean; error?: string }>;
		/**
		 * The coding-agent panel's subagent claim and its card, threaded to
		 * ChatMessage (see them there): the claim supersedes a Task tool call's
		 * generic row with the panel's own subagent card. Absent on chat
		 * routes, where no transcript carries subagents.
		 */
		subagentFor?: (callId: string) => CodeSubagentAnchor | undefined;
		subagentCard?: Snippet<[CodeSubagentAnchor]>;
		/** The coding-agent panel's card for a file its agent showed the user (see ChatMessage). */
		presentedCard?: Snippet<[PresentedFile]>;
		/** Where the person's attachments are served from, threaded to ChatMessage (see it). */
		fileBaseUrl?: string | ((sha: string) => string);
		/** Rendered right after a message in the transcript (the chat's cards for the user's own document edits). */
		afterMessage?: Snippet<[Message]>;
		/** Extra per-message actions in the assistant footer, threaded to ChatMessage (see it). */
		messageActions?: Snippet<[Message]>;
		/** The visibility rule for those actions, threaded to ChatMessage (see it). */
		messageActionsWhen?: (message: Message) => boolean;
		/** Elicitation/question channel id, threaded to ChatMessage (see it). */
		conversationId?: string;
		/** Absolutely positioned chrome inside the column (header buttons, toasts). */
		overlay?: Snippet;
		/** Rendered at the top of the container, above whatever the messages branch shows. */
		head?: Snippet;
		/** A fixed row above the scrolling transcript; absent, nothing is rendered. */
		top?: Snippet;
		/** Fired when the person scrolls within about one screen of the top
		 * (the agent panel's cue to page an older history page in). Chat
		 * routes never pass it. */
		onScrollNearTop?: () => void;
		/** The empty-conversation state, when there is nothing to render yet. */
		introduction?: Snippet;
		/** Rendered after the turns, inside the message column (e.g. a read-only notice). */
		tail?: Snippet;
		/** The composer overlay's content; the column owns the overlay wrapper. */
		composer: Snippet;
		/** While the conversation is empty, centre the introduction in the space
		 * above the composer, which stays at the bottom throughout. */
		centerIntroWhenEmpty?: boolean;
		/** The column is a narrow pane in a wide window (see `ChatScroll.narrowPane`). */
		narrowPane?: boolean;
		/** The rail of the user's messages at the right edge (the chat; see ChatRail). */
		rail?: boolean;
	}

	let {
		messages,
		messagesAlternatives = [],
		loading = false,
		pending = false,
		readOnly = false,
		showPlaceholder = false,
		historyPending = false,
		historyLoading,
		drawNewestOnly = false,
		conversationKey = undefined,
		onretry,
		onchangeeffort,
		providerRecovery,
		onshowAlternateMsg,
		onanswerElicitation,
		subagentFor,
		subagentCard,
		presentedCard,
		fileBaseUrl,
		afterMessage,
		messageActions,
		messageActionsWhen,
		conversationId,
		overlay,
		head,
		top,
		onScrollNearTop,
		introduction,
		tail,
		composer,
		centerIntroWhenEmpty = false,
		narrowPane = false,
		rail = false,
	}: Props = $props();

	const introCentered = $derived(
		centerIntroWhenEmpty && !historyPending && messages.length === 0 && !pending
	);

	const chatScroll = createChatScroll();
	$effect.pre(() => {
		chatScroll.narrowPane = narrowPane;
	});
	provideRevealAsk({ reveal: chatScroll.revealAsk, keepClear: chatScroll.keepClearOfAsk });
	/** The jump buttons would sit on a waiting card's own in a narrow column. */
	const hideJumps = $derived(
		!chatScroll.askOnScreen ? "" : narrowPane ? "hidden!" : "max-md:hidden"
	);
	let scrollContainerEl: HTMLElement | undefined = $state();
	let messagesEl: HTMLElement | undefined = $state();
	let pendingEl: HTMLElement | undefined = $state();
	let composerHeight = $state<number | undefined>(undefined);
	// Owned here: the edit affordance is per-message UI and no caller reads it.
	let editMsdgId: Message["id"] | null = $state(null);
	// Ends the hold on the view that follows a prepend (see holdView.ts).
	let endHold = () => {};
	/** Where the column last put the view: a scroll event elsewhere is news. */
	let ownTop: number | undefined;
	/** A write of ours did not take (iOS drops them under a finger). */
	let writeDropped = false;

	function writeScroll(top: number) {
		chatScroll.keepScrollAt(top);
		const container = scrollContainerEl;
		if (!container) return;
		ownTop = container.scrollTop;
		const max = container.scrollHeight - container.clientHeight;
		if (Math.abs(ownTop - Math.max(0, Math.min(top, max))) > 1) writeDropped = true;
	}

	/** For callers that must land the view with their own send (the send is
	 * the request to see the exchange). */
	export function notifySend() {
		releaseJump();
		// A hold on the last prepend has no say in where a send takes the view.
		endHold();
		chatScroll.notifySend();
	}

	export function notifyBranchSwitch() {
		releaseJump();
		endHold();
		branchSwitched = true;
		chatScroll.notifyBranchSwitch();
	}

	/** Prepend messages above the viewport and hold the visible message
	 * where it was (the agent panel paging an older history page in):
	 * `apply` mutates the caller's message array in place, and the scroll
	 * position moves by exactly what the prepend pushed the message down —
	 * measured and written in one synchronous flush, so no frame ever shows the
	 * unmoved position. The anchored turn's reservation follows its turn to the
	 * new index. Reads the turn count, never turns' contents, so token flushes
	 * never disturb it.
	 *
	 * The fresh nodes' markdown settles over the frames after the flush (its
	 * height was only a shell when the synchronous compensation measured it),
	 * so the view stays held until the heights stop moving, following the
	 * reader as they scroll (holdView.ts). A newer prepend supersedes the hold;
	 * a send, a jump, a branch or chat switch and following the end stop it. */
	export function prependWithAnchor(apply: () => void) {
		endHold();
		const turnsBefore = shownTurns.length;
		// The anchored turn's new position is set in the same flush as the turns
		// appear, so what is measured below is the final layout.
		const mount = () =>
			flushSync(() => {
				apply();
				chatScroll.notifyPrepended(shownTurns.length - turnsBefore);
			});
		const container = scrollContainerEl;
		if (!container) {
			mount();
			return;
		}
		const anchor = messagesEl ? pickAnchor(container, messagesEl) : null;
		const top = container.scrollTop;
		const height = container.scrollHeight;
		mount();
		// Through the controller, so its attribution baselines adopt the
		// move — and absolute: native scroll anchoring may already have
		// shifted the position, and this same target is correct either way.
		const shift = anchor && anchorShift(container, anchor);
		writeScroll(top + (shift ?? container.scrollHeight - height));
		holdCurrentView();
	}

	/** Keep what is at the top of the view where it is while heights settle. */
	function holdCurrentView() {
		const container = scrollContainerEl;
		if (!container || !messagesEl || typeof ResizeObserver === "undefined") return;
		// Never two holds: each would correct every change.
		endHold();
		// Native anchoring would compensate the same growth a second time.
		chatScroll.holdAnchoring(true);
		endHold = holdView(container, messagesEl, {
			write: writeScroll,
			over: () => chatScroll.state.pinned || chatScroll.state.gliding,
			onEnd: () => chatScroll.holdAnchoring(false),
		});
	}

	/** Swap the whole transcript for another copy of it (the agent panel
	 * replacing a cached transcript with the machine's fresh replay) without a
	 * visible jump. `apply` assigns the caller's new array. A reader at the
	 * bottom stays at the bottom. A reader scrolled up keeps the first visible
	 * message where it was, found again by the machine's own id
	 * (`machineMessageId`: the two copies were folded separately, so their
	 * client ids differ); if that message is gone from the new copy there is
	 * nothing to hold and the position stays as it was. */
	export function replaceWithAnchor(apply: () => void) {
		endHold();
		const container = scrollContainerEl;
		if (!container) {
			apply();
			return;
		}
		if (chatScroll.state.pinned || chatScroll.state.atBottom) {
			flushSync(() => apply());
			chatScroll.landAtBottom();
			return;
		}
		const containerTop = container.getBoundingClientRect().top;
		let anchorMachineId: string | undefined;
		let anchorBefore = 0;
		for (const el of container.querySelectorAll<HTMLElement>("[data-message-id]")) {
			const rect = el.getBoundingClientRect();
			if (rect.bottom <= containerTop) continue;
			const id = el.dataset.messageId;
			anchorMachineId = messages.find((m) => m.id === id)?.machineMessageId;
			anchorBefore = rect.top - containerTop;
			break;
		}
		const top = container.scrollTop;
		flushSync(() => apply());
		if (!anchorMachineId) return;
		const target = messages.find((m) => m.machineMessageId === anchorMachineId);
		if (!target) return;
		const settle = () => {
			const now = messageViewportTop(container, target.id);
			if (now === null) return;
			if (Math.abs(now - anchorBefore) > 1) {
				chatScroll.keepScrollAt(container.scrollTop + (now - anchorBefore));
			}
		};
		chatScroll.keepScrollAt(top);
		settle();
		// One more pass once markdown and images have taken their height.
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(settle);
	}

	/** One message's viewport-relative top, or null when it renders no node
	 * (the turn regrouping recreates nodes across the boundary, so the
	 * caller re-queries rather than holding an element). */
	function messageViewportTop(container: HTMLElement, id: Message["id"]): number | null {
		const el = container.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
		if (!(el instanceof HTMLElement)) return null;
		return el.getBoundingClientRect().top - container.getBoundingClientRect().top;
	}

	/** The reader is within about one screen of the transcript's top — the
	 * agent panel's cue to page the previous history page in. Fires on every
	 * scroll event up there; the caller guards (one fetch at a time, only
	 * while older pages exist). */
	// True once the reader has scrolled off the very top. On a phone the scroller's
	// top edge sits right under the floating top bar, so scrolled content would be
	// cut off hard there; appearance.css then fades its first 1.25rem. At the very
	// top nothing is faded, so the first line stays fully visible.
	let scrolledOffTop = $state(false);

	function handleScroll() {
		const container = scrollContainerEl;
		if (!container) return;
		releaseJumpIfGone();
		scrolledOffTop = container.scrollTop > 0;
		if (ownTop === undefined || Math.abs(container.scrollTop - ownTop) >= 1) revealed = false;
		scheduleReveal();
		if (!onScrollNearTop) return;
		if (container.scrollTop <= container.clientHeight) onScrollNearTop();
	}

	// Turn grouping: a user message starts a turn, following assistant messages
	// join it (plus a headless leading turn for edge shapes). Each turn renders
	// as one group so the anchored turn's reservation is a single CSS
	// min-height. Reads only
	// ids/from, so token flushes never regroup.
	// Each group also carries a `slot`, its DOM identity: its position counted
	// from where the transcript started when it first rendered. Plain positions
	// would hand every existing group a new identity when a history page is
	// prepended above them, remounting every message below the reader. The
	// slot base advances by the number of groups that appeared above the group
	// that used to be first, so the existing groups keep their slots and the new
	// ones take the negative slots above. A re-key (new ids, same shape) finds
	// no previous first group and keeps positions, as the comment above the
	// groups requires.
	let slotBase = 0;
	let previousFirstKey: string | null = null;
	let turns = $derived.by(() => {
		const groups: { key: string; slot: number; messages: Message[] }[] = [];
		for (const message of messages) {
			const last = groups.at(-1);
			if (message.from === "user" || !last) {
				groups.push({ key: message.id, slot: 0, messages: [message] });
			} else {
				last.messages.push(message);
			}
		}
		if (previousFirstKey !== null) {
			const shifted = groups.findIndex((g) => g.key === previousFirstKey);
			if (shifted > 0) slotBase += shifted;
		}
		previousFirstKey = groups[0]?.key ?? null;
		groups.forEach((g, i) => (g.slot = i - slotBase));
		return groups;
	});

	// The window of drawn turns (see drawnTurns.ts). Worked out here, not in an
	// effect, so the first render after a chat switch (and the server's) is
	// already right. A reveal moves `drawn.start` and bumps `reveals`.
	let drawn: DrawnWindow | undefined;
	let branchSwitched = false;
	let reveals = $state(0);
	let firstDrawn = $derived.by(() => {
		if (!drawNewestOnly) return 0;
		void reveals;
		const all = turns;
		const key = conversationKey;
		// Untracked: what a message holds is read when the list changes shape,
		// never once per streamed token.
		drawn = untrack(() => drawnWindow(drawn, key, all, branchSwitched));
		branchSwitched = false;
		return drawn.start;
	});
	let shownTurns = $derived(firstDrawn > 0 ? turns.slice(firstDrawn) : turns);

	/** Draw from turn `start` on, holding what the reader sees. */
	function revealFrom(start: number) {
		const apply = () => {
			drawn = windowAt(conversationKey, turns, start);
			reveals += 1;
		};
		// A view that follows the end stays there; holding a message instead
		// would stop it following.
		if (chatScroll.state.pinned) {
			const before = shownTurns.length;
			flushSync(() => {
				apply();
				chatScroll.notifyPrepended(shownTurns.length - before);
			});
			chatScroll.landAtBottom();
			ownTop = scrollContainerEl?.scrollTop;
		} else {
			prependWithAnchor(apply);
		}
	}

	// Looked at on the next frame: the scroll controller hears a scroll event
	// after this component does, and until then still takes a reader on their
	// way up for one following the end.
	let revealFrame: number | undefined;
	function scheduleReveal() {
		if (firstDrawn === 0 || revealFrame !== undefined) return;
		revealFrame = requestAnimationFrame(() => {
			revealFrame = undefined;
			revealIfNearTop();
		});
	}
	/** A batch was drawn and the reader has not scrolled since. */
	let revealed = false;
	let revealRetry: ReturnType<typeof setTimeout> | undefined;
	$effect(() => () => {
		if (revealFrame !== undefined) cancelAnimationFrame(revealFrame);
		clearTimeout(revealRetry);
		releaseJump();
		endHold();
	});
	// A hold belongs to the chat it started in.
	$effect(() => {
		void conversationKey;
		untrack(() => {
			releaseJump();
			endHold();
		});
	});

	/** Also covers a window too short to scroll. A glide is left to land first:
	 * moving the content would send it to the wrong place. */
	function revealIfNearTop() {
		const container = scrollContainerEl;
		if (!container || !messagesEl || firstDrawn === 0 || chatScroll.state.gliding) return;
		// A jump draws its own way up.
		if (drawingForJump) return;
		// A followed view is, or is about to be, at the end: right after a chat
		// switch the scroll position still belongs to what was there before.
		const top = chatScroll.state.pinned
			? container.scrollHeight - container.clientHeight
			: container.scrollTop;
		if (top > container.clientHeight) return;
		// iOS can drop a position write under a finger, which would leave the
		// view at the top and draw batch after batch: during a gesture the next
		// one waits for the reader to scroll, or else for the gesture to end.
		// Once a write was dropped, only the end of the gesture counts.
		if ((revealed || writeDropped) && chatScroll.gestureActive) {
			clearTimeout(revealRetry);
			revealRetry = setTimeout(scheduleReveal, 150);
			return;
		}
		writeDropped = false;
		revealed = true;
		revealFrom(batchStart(turns, firstDrawn));
	}

	// After a change of the drawn turns or of the space, not of their text.
	$effect(() => {
		void shownTurns;
		void chatScroll.viewportHeightPx;
		void chatScroll.state.gliding;
		if (firstDrawn > 0) untrack(scheduleReveal);
	});

	// A card that waits can turn up above the window when the list changes. It is
	// drawn like any older turn, holding the view.
	$effect(() => {
		void shownTurns;
		if (untrack(() => openAskBefore(turns, firstDrawn) === firstDrawn)) return;
		const frame = requestAnimationFrame(() => {
			// Looked up again: the list may have changed since.
			const ask = openAskBefore(turns, firstDrawn);
			if (ask >= firstDrawn) return;
			// A jump on its way would not know that the view is being held.
			cancelJump();
			revealFrom(ask);
		});
		return () => cancelAnimationFrame(frame);
	});

	// An edit form replaces its message: it opens where that was, and is not to
	// be compensated for.
	$effect(() => {
		if (editMsdgId) untrack(() => endHold());
	});

	// The browser's find only sees what is mounted: draw the rest as it opens.
	$effect(() => {
		if (firstDrawn === 0) return;
		const onFind = (event: KeyboardEvent) => {
			if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
				// A jump on its way stops here, where the reader pressed.
				cancelJump();
				revealFrom(0);
			}
		};
		window.addEventListener("keydown", onFind);
		return () => window.removeEventListener("keydown", onFind);
	});

	/** A jump is drawing older turns, one batch per frame. */
	let drawingForJump = false;
	/** A jump has not got to its message yet. */
	let jumpUnderWay = false;
	let busyJumpId = $state<Message["id"] | null>(null);
	/** The message jumped to, whose tick stays the current one until the reader
	 * moves on. By position: the server's copy of a turn has other ids. */
	let jumpedAt = $state<number | null>(null);
	let jumpedId = $derived(jumpedAt === null ? null : (messages[jumpedAt]?.id ?? null));
	/** Ends the jump under way, leaving the view where it is. */
	let cancelJump = () => {};
	const SCROLL_KEYS = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "];
	/** Below this a jump does not look like waiting. */
	const BUSY_AFTER_MS = 150;

	/** The reader moved on: no jump goes on, and none holds its tick. */
	function releaseJump() {
		cancelJump();
		jumpedAt = null;
	}

	/** Some scrolls come with no input (find in page, focus moving): the tick is
	 * let go once its message is out of view. */
	function releaseJumpIfGone() {
		const container = scrollContainerEl;
		if (jumpUnderWay || jumpedId === null || !container) return;
		const target = container.querySelector(`[data-message-id="${CSS.escape(jumpedId)}"]`);
		if (!target) return;
		const view = container.getBoundingClientRect();
		const box = target.getBoundingClientRect();
		if (box.bottom <= view.top || box.top >= view.bottom) jumpedAt = null;
	}

	// The reader takes over: a scrolling gesture, not a click in the text.
	$effect(() => {
		const container = scrollContainerEl;
		if (!rail || !container) return;
		const onGesture = (event: Event) => {
			if (event instanceof KeyboardEvent && !SCROLL_KEYS.includes(event.key)) return;
			if (event.type === "pointerdown" && event.target !== container) return;
			releaseJump();
		};
		const gestures = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
		for (const type of gestures) container.addEventListener(type, onGesture, { passive: true });
		return () => {
			for (const type of gestures) container.removeEventListener(type, onGesture);
		};
	});

	// Following the end again is moving on too.
	$effect(() => {
		if (chatScroll.state.pinned) untrack(() => (jumpedAt = null));
	});

	/** Bring the user message `id` to where "previous message" would put it,
	 * drawing the turns down to it first. */
	function jumpToMessage(id: Message["id"]) {
		cancelJump();
		const container = scrollContainerEl;
		const key = conversationKey;
		const turnOf = () => turns.findIndex((turn) => turn.messages.some((m) => m.id === id));
		if (!container || turnOf() < 0) return;
		jumpedAt = messages.findIndex((m) => m.id === id);
		jumpUnderWay = true;

		let frame = 0;
		const busyTimer = setTimeout(() => (busyJumpId = id), BUSY_AFTER_MS);
		const finish = () => {
			cancelAnimationFrame(frame);
			clearTimeout(busyTimer);
			busyJumpId = null;
			drawingForJump = false;
			jumpUnderWay = false;
			cancelJump = () => {};
		};
		/** It did not get there: nothing to show as reached. */
		const giveUp = () => {
			finish();
			jumpedAt = null;
		};
		cancelJump = () => {
			giveUp();
			chatScroll.detach();
		};

		const land = (behavior: "instant" | "animate") => {
			const target = container.querySelector(
				`[data-message-id="${CSS.escape(id)}"][data-message-type="user"]`
			);
			if (!target) return giveUp();
			endHold();
			let landed = false;
			chatScroll.scrollToElement(target, behavior, () => (landed = true));
			// Markdown above may still be taking its height: hold once there.
			const settle = () => {
				if (chatScroll.state.gliding) {
					frame = requestAnimationFrame(settle);
					return;
				}
				// Stopped on the way (something else moved the view): leave it be.
				if (!landed) return giveUp();
				finish();
				ownTop = container.scrollTop;
				holdCurrentView();
			};
			settle();
		};

		// The first drawn turn has nothing above it to scroll into, and would land high.
		const canLand = (turn: number) => turn > firstDrawn || firstDrawn === 0;
		if (canLand(turnOf())) return land("animate");
		drawingForJump = true;
		// A followed view would be taken back to the end by the next reveal.
		chatScroll.detach();
		const step = () => {
			const turn = turnOf();
			// Another chat or branch: the message is not here any more.
			if (turn < 0 || conversationKey !== key) return giveUp();
			if (canLand(turn)) return land("instant");
			revealFrom(batchStart(turns, firstDrawn));
			frame = requestAnimationFrame(step);
		};
		frame = requestAnimationFrame(step);
	}

	function scrollToPrevious() {
		releaseJump();
		const container = scrollContainerEl;
		if (container && firstDrawn > 0) {
			const top = container.getBoundingClientRect().top;
			const above = [...container.querySelectorAll('[data-message-type="user"]')].some(
				(el) => el.getBoundingClientRect().top - top < -1
			);
			if (!above) {
				revealFrom(batchStart(turns, firstDrawn));
			}
		}
		// The glide takes over from the hold on the old position.
		endHold();
		chatScroll.scrollToPreviousMessage();
	}

	// The transcript's most recent failed turn: its banner is the one that
	// starts expanded, and a newer failure folds the older ones — a session
	// that kept failing does not stack a paragraph per turn.
	let latestFailedId = $derived(lastFailedTurnId(messages));

	// Structural sync: conversation identity, the trailing turn, and which turn
	// (if any) a reply is currently streaming into — the whole condition for a
	// turn to anchor. Reads ids/from/loading only (terminal-ness untracked), so
	// token flushes never re-run it. The terminal check keeps the pre-mount gap
	// after a submit — when the trailing message is still the previous, settled
	// reply — from anchoring that turn.
	$effect(() => {
		const lastMessage = messages.at(-1);
		const lastTurnKey = shownTurns.at(-1)?.key ?? null;
		const streaming =
			loading &&
			lastMessage?.from === "assistant" &&
			untrack(() => !isAssistantGenerationTerminal(lastMessage));
		chatScroll.sync({
			conversationKey,
			turnCount: shownTurns.length,
			lastTurnKey,
			streamingTurnKey: streaming ? lastTurnKey : null,
			// Untracked like the terminal check: read once at the streaming flip,
			// never per token. A park resuming (wait elapsed, question answered)
			// re-enters streaming on a message that already carries work — a
			// continuation, not a new reply, so the carry-to-anchor must not
			// re-run. A fresh reply's message is still empty at the flip.
			resumedStream: Boolean(
				streaming &&
				lastMessage &&
				untrack(() => lastMessage.content.length > 0 || (lastMessage.updates?.length ?? 0) > 0)
			),
		});
	});

	// The growing content element mounts after the container when a
	// conversation gains its first messages (or the pending placeholder
	// renders before any message exists) — re-point the size observer.
	$effect(() => {
		void messagesEl;
		void pendingEl;
		chatScroll.notifyContentChanged();
	});

	// Landing after a gated history: run when the gate FLIPS closed, not on
	// mount (chat never gates; the agent panel opens with the gate up). The
	// microtask defers the write past this flush's DOM update — the turns
	// mount in the same flush the flag flips — while paint still waits on
	// the microtask checkpoint, so the first frame the person sees is the
	// transcript already at its newest message. A person cannot have
	// scrolled during the load: the skeleton leaves nothing to scroll.
	let wasHistoryPending = false;
	$effect(() => {
		const pending = historyPending;
		const landed = wasHistoryPending;
		wasHistoryPending = pending;
		if (landed && !pending) queueMicrotask(() => chatScroll.landAtBottom());
	});

	$effect(() => {
		chatScroll.setComposerHeight(composerHeight);
	});
</script>

<!-- pointer-events-none: the chat column sits at z-[-1]; this wrapper's
     hit-area would otherwise swallow every click meant for it. Children
     re-enable pointer events themselves. -->
<div
	class={[
		"app-fs-lift pointer-events-auto relative z-[-1] min-h-0 min-w-0 flex-1",
		top && "flex flex-col",
	]}
	style="--scrollbar-gutter: {chatScroll.gutterHalfPx}px"
>
	{@render overlay?.()}
	{@render top?.()}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<!-- tabindex: the document never scrolls in this app, so without it
	     keyboard-only users cannot scroll the conversation at all. Keyboard
	     focus draws a soft inset ring instead of the browser's default
	     outline around the whole pane; mouse focus draws nothing. -->
	<div
		class="chat-scroller scrollbar-custom h-full [scrollbar-gutter:stable_both-edges] overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500/60 dark:focus-visible:outline-blue-400/60"
		tabindex="0"
		data-top-fade={scrolledOffTop ? "" : undefined}
		style:--composer-h={composerHeight ? `${composerHeight}px` : undefined}
		aria-label={m["chat.column.label"]()}
		bind:this={scrollContainerEl}
		onscroll={handleScroll}
		use:chatScroll.attach={{
			content: () => messagesEl ?? pendingEl,
			ignoreTouchZonePx: NAV_EDGE_SWIPE_ZONE_PX,
		}}
	>
		<!-- @container: descendants (e.g. the per-message router-metadata row) adapt
		     to the actual column width, which shrinks when the artifact panel is open -->
		<div
			class="app-fs-lift @container mx-auto flex h-full max-w-[48rem] flex-col gap-8 px-3 pt-6 sm:gap-10 sm:px-5 xl:pt-10"
		>
			{@render head?.()}
			{#if historyPending}
				<!-- The history is still folding: nothing of the transcript is
				     rendered yet (the caller's skeleton stands in), so the
				     whole thing mounts once, when the gate opens below. -->
				{@render historyLoading?.()}
			{:else if messages.length > 0}
				<!-- padding-bottom is the composer clearance (content never hides
				     behind the composer overlay); the SSR-rendered value equals the
				     historical clearance. The anchored turn's min-height is the
				     reservation its reply streams into — space the turn owns from
				     the start, so filling it moves nothing. -->
				<div
					bind:this={messagesEl}
					class="flex h-max flex-col gap-10"
					style:padding-bottom="{chatScroll.bottomClearancePx}px"
				>
					<!-- Turn groups are identified by slot (position, shifted when a page
					     is prepended), not by message id: the post-stream reconciliation
					     re-keys every message, and re-created group elements would give
					     Safari an in-between layout to clamp the view against (it clamps
					     synchronously mid-DOM-swap). Messages inside stay keyed by id;
					     the group's reservation binds to the anchored INDEX for the same
					     reason. -->
					{#each shownTurns as turn, turnIdx (turn.slot)}
						<div
							class="flex flex-col gap-10"
							style:min-height={turnIdx === chatScroll.anchoredTurnIndex
								? `${chatScroll.anchorMinHeightPx}px`
								: null}
						>
							{#each turn.messages as message, msgIdx (message.id)}
								<ChatMessage
									{loading}
									{message}
									alternatives={messagesAlternatives.find((a) => a.includes(message.id)) ?? []}
									{readOnly}
									isLast={turnIdx === shownTurns.length - 1 && msgIdx === turn.messages.length - 1}
									isLatestFailedTurn={message.id === latestFailedId}
									bind:editMsdgId
									{onanswerElicitation}
									{subagentFor}
									{subagentCard}
									{presentedCard}
									{fileBaseUrl}
									{messageActions}
									{messageActionsWhen}
									{conversationId}
									onretry={onretry
										? (payload) => {
												// Edit-with-content mounts a fresh turn like a send; a
												// plain regenerate needs nothing — the reservation
												// absorbs the old reply's collapse either way.
												if (payload.content !== undefined) notifySend();
												onretry?.(payload);
											}
										: undefined}
									{onchangeeffort}
									{providerRecovery}
									onshowAlternateMsg={(payload) => {
										notifyBranchSwitch();
										onshowAlternateMsg?.(payload);
									}}
								/>
								{@render afterMessage?.(message)}
							{/each}
							{#if turnIdx === shownTurns.length - 1 && showPlaceholder}
								<ChatMessage
									loading={true}
									message={{
										id: "pending-placeholder",
										content: "",
										from: "assistant",
										children: [],
									}}
									{readOnly}
								/>
							{/if}
						</div>
					{/each}
					{@render tail?.()}
				</div>
			{:else if pending}
				<!-- Outside messagesEl, so it gets its own wrapper for the scroll
				     controller's size observer (an h-full column never resizes). -->
				<div bind:this={pendingEl} class="flex h-max flex-col">
					<ChatMessage
						loading={true}
						message={{
							id: "0-0-0-0-0",
							content: "",
							from: "assistant",
							children: [],
						}}
						{readOnly}
					/>
				</div>
			{:else if introCentered}
				<!-- The introduction is centred in the space above the composer
				     overlay (clearance = its measured height), which sits at the
				     bottom as it does in a chat with messages. min-h-0 + the
				     scroller's overflow keep it reachable on a short screen. -->
				<div
					class="flex min-h-0 flex-1 flex-col justify-center pb-[var(--composer-h,0px)] md:pb-[max(var(--composer-h,0px),calc(var(--composer-h,0px)+18dvh-7rem))]"
					data-testid="intro-slot"
				>
					{@render introduction?.()}
				</div>
			{:else}
				{@render introduction?.()}
			{/if}
		</div>

		<ScrollToPreviousBtn
			class="fixed right-4 bottom-48 lg:right-10 {hideJumps}"
			visible={chatScroll.showJumpToPrevious}
			onclick={scrollToPrevious}
		/>

		<ScrollToBottomBtn
			class="fixed right-4 bottom-36 lg:right-10 {hideJumps}"
			visible={chatScroll.showJumpToBottom}
			onclick={() => {
				releaseJump();
				endHold();
				chatScroll.scrollToBottom();
			}}
		/>
	</div>

	{#if rail && !narrowPane && !historyPending}
		<ChatRail
			{messages}
			scroller={scrollContainerEl}
			{composerHeight}
			revision={shownTurns}
			busyId={busyJumpId}
			currentId={jumpedId}
			following={chatScroll.state.pinned}
			onjump={jumpToMessage}
		/>
	{/if}

	<!-- The bottom margin is 8px on a phone, where the shell's safe-area padding
	     adds the home indicator's room. A narrow desktop window (the desktop
	     app with its tool panel open leaves ~540px, so this is the phone
	     layout) has no such padding and a mouse: there the margin matches the
	     wide layout's 16px, so the composer's border and 24px corners are not
	     jammed against the window edge. -->
	<!-- --scrollbar-gutter (measured by chatScroll) keeps the composer text
	     aligned with the message column, whose content box is narrowed by
	     the scroller's scrollbar-gutter on classic-scrollbar platforms. -->
	<div
		bind:clientHeight={composerHeight}
		class={[
			"composer-fade pointer-events-none absolute inset-x-0 bottom-0 z-0 mx-auto flex w-full max-w-[48rem] flex-col items-center justify-center bg-linear-to-t from-page via-page to-page/0 px-[calc(0.875rem+var(--scrollbar-gutter,0px))] pt-2 *:pointer-events-auto max-sm:pt-0 max-sm:pb-2 sm:px-[calc(1.25rem+var(--scrollbar-gutter,0px))] md:pb-4 max-sm:pointer-fine:pb-4",
			// The first screen of a chat: the composer is the anchor, lifted off the floor so the
			// greeting, the starters and the box read as one group (from `md` up; on a phone the
			// composer stays at the bottom, where the keyboard and the thumb are). The page fade
			// behind it is for scrolling text and has nothing to cover here.
			introCentered && "md:bottom-[18dvh] md:bg-none",
		]}
	>
		{@render composer()}
	</div>
</div>
