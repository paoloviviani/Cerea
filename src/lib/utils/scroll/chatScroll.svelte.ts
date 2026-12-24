/**
 * Chat-specific orchestration on top of StickToBottomController.
 *
 * Owns the anchored-turn latch (which turn currently holds the reservation a
 * reply streams into) and
 * exposes the reactive numbers ChatWindow binds into its markup: the
 * reservation height, the composer clearance (the message column's bottom
 * padding), the scrollbar half-gutter, and the floating-button visibility.
 *
 * Read mode: when a reply starts streaming, the view is carried to the turn's
 * anchor position and left DETACHED there. The reply fills its reservation
 * without moving anything, and once it outgrows the viewport the page grows
 * below the fold while the reader keeps their place — the beginning of a fast
 * model's answer never runs away from them. Following is a choice: scrolling
 * down into the bottom zone or pressing the jump button engages it, and any
 * upward scroll disengages it again (the controller's rules from there on).
 *
 * The latch replaces the old intent machinery (armSend/armRetry, known-id
 * sets, TTLs, branch-switch suppression): the anchored turn is *derived* from
 * what is true — a reply is streaming and the trailing message is the
 * assistant's — rather than inferred from message-array diffs. Structure
 * changes that used to need disambiguation (a branch switch landing on an
 * empty errored sibling, a retry's path reassignment) need none: no reply is
 * streaming during them, so nothing latches.
 */

import {
	StickToBottomController,
	LONG_JUMP_LANDING_PX,
	LONG_JUMP_PX,
	type StickToBottomState,
} from "./stickToBottom";
import { DESKTOP_MEDIA_QUERY } from "#lib/utils/isDesktop.svelte.ts";
import {
	anchorMinHeight,
	bottomClearance,
	ANCHOR_TOP_OFFSET_PX,
	ASK_CLEARANCE_PX,
	MIN_CLEARANCE_PX,
} from "./geometry";

/** Hysteresis for the floating buttons: appear past SHOW, stay until within
 * HIDE — so the boundary never flickers while reading near the threshold. */
const BUTTONS_SHOW_PX = 200;
const BUTTONS_HIDE_PX = 60;
/** Landing offset for scroll-to-previous — the same breathing room as the
 * anchored turn. */
const PREVIOUS_TOP_OFFSET_PX = ANCHOR_TOP_OFFSET_PX;

export interface ChatScrollSnapshot {
	conversationKey: string | undefined;
	turnCount: number;
	/** The trailing turn's key, whatever its state — the identity the anchor
	 * follows across the post-stream server reconciliation, which re-keys
	 * every message. */
	lastTurnKey: string | null;
	/** The trailing turn's key while a reply is streaming INTO it (loading,
	 * trailing message is the assistant's, and that message is not already
	 * terminal — the pre-mount gap after a submit still trails the previous,
	 * settled reply, which must not anchor), else null. */
	streamingTurnKey: string | null;
	/** True when the stream continues a message that already streamed work —
	 * a parked wait elapsing, an answered question. The turn re-enters
	 * streaming, but it is not a new reply: carrying the view to the anchor
	 * again would yank a bottom-following reader to the turn's top mid-task
	 * (in a one-turn agentic conversation, the literal top of the page). A
	 * fresh reply (send, edit, regenerate) streams into an empty message. */
	resumedStream: boolean;
}

export class ChatScroll {
	// Reactive facade consumed by ChatWindow and the buttons.
	state: StickToBottomState = $state({
		pinned: true,
		atBottom: true,
		nearBottom: true,
		scrolledUp: false,
		gliding: false,
		distanceFromBottom: 0,
	});

	/** Hysteresis latch: buttons never render while pinned or while a glide is
	 * in flight (they would flash during the send glide, whose gap transiently
	 * exceeds the threshold — and that glide lands detached). */
	private buttonsVisible = $state(false);

	showJumpToBottom = $derived(this.buttonsVisible);
	showJumpToPrevious = $derived(this.buttonsVisible && this.state.scrolledUp);

	/** A waiting card's buttons are on screen: in a phone-wide window the jump buttons would sit
	 * on them. */
	askOnScreen = $state(false);
	/** The column is a narrow pane, whatever the window's width: waiting cards are brought into
	 * view there as in a phone-wide window. */
	narrowPane = false;
	private visibleAsks = new Set<HTMLElement>();
	/** What watches each of those button rows. */
	private askWatchers = new Map<HTMLElement, IntersectionObserver>();

	/** Half of the measured scrollbar gutter, for the composer's alignment
	 * padding (see measureContainer). Bound into a CSS variable by ChatWindow. */
	gutterHalfPx = $state(0);

	/** Scroll container clientHeight; input to the reservation. Measured on
	 * attach and on container resizes only — never per frame. */
	viewportHeightPx = $state(0);

	/** The message column's bottom padding: content never hides behind the
	 * composer overlay. ChatWindow binds it as an inline style; the SSR-rendered
	 * default equals the historical clearance. */
	bottomClearancePx = $state(MIN_CLEARANCE_PX);

	/** The turn currently holding the reservation, by position. The TEMPLATE
	 * binds min-height to this index, not to the key: the post-stream server
	 * reconciliation re-keys every message, and a key-bound reservation would
	 * blink out for the render in between — an unreserved layout the browser
	 * clamps against, yanking the settled view. Positions survive re-keying,
	 * so the swapped-in turns render with their reservation already on. */
	anchoredTurnIndex: number | null = $state(null);

	/** The anchored turn's key (the id of its first message) — the identity
	 * sync() uses to tell a branch switch (drop the anchor) from the server
	 * re-keying the same turn (carry it over). */
	anchoredTurnKey: string | null = $state(null);

	anchorMinHeightPx = $derived(anchorMinHeight(this.viewportHeightPx, this.bottomClearancePx));

	private controller: StickToBottomController | null = null;
	private container: HTMLElement | null = null;
	private contentEl: (() => HTMLElement | null | undefined) | null = null;
	private composerHeight: number | undefined;
	/** The button rows of the cards on screen that wait for an answer, with their card. */
	private asks = new Map<HTMLElement, HTMLElement>();
	/** The cards already brought into view, by id: a remounted card is not brought up again. */
	private revealedAsks = new Set<string>();
	/** A card appeared while a glide was in flight: it is looked at when the glide lands. */
	private askWaiting = false;
	/** Counts what the user did in the transcript (and focus in a card), see `revealAsk`. */
	private userActs = 0;
	private noteAct = () => this.userActs++;
	private gutterPx = -1;

	private lastConversationKey: string | undefined;
	private initialized = false;
	/** The previous sync's streaming turn, so a stream START (null → key, or a
	 * key change) is what carries the view to the anchor — a regenerate keeps
	 * the turn key and must anchor all the same. */
	private lastStreamingTurnKey: string | null = null;
	/** Set by notifyBranchSwitch, consumed by the next sync: the switch's
	 * structural change must drop a stale anchor, not carry it over. */
	private pendingBranchSwitch = false;

	// --- wiring -------------------------------------------------------------------

	/** `use:` action for the scroll container. */
	attach = (
		node: HTMLElement,
		params?: {
			content?: () => HTMLElement | null | undefined;
			ignoreTouchZonePx?: number;
		}
	) => {
		this.container = node;
		this.contentEl = params?.content ?? null;
		this.controller = new StickToBottomController(node, {
			content: () => this.contentEl?.() ?? undefined,
			ignoreTouchZonePx: params?.ignoreTouchZonePx,
			onStateChange: (s) => this.applyState(s),
			onContentResize: (containerResized) => {
				if (containerResized) this.measureContainer();
			},
		});
		this.measureContainer();
		// Land at the bottom before first paint; being pinned makes the
		// ResizeObserver absorb the async markdown/image height changes that
		// used to leave the view off-bottom on load.
		this.controller.jumpToBottom();

		// The iOS keyboard resizes only the visual viewport — no ResizeObserver
		// fires anywhere. Without this, the post-send geometry on mobile is
		// computed against the keyboard-shrunk view.
		const visualViewport = typeof window !== "undefined" ? window.visualViewport : null;
		const onViewportResize = () => this.controller?.recompute();
		visualViewport?.addEventListener("resize", onViewportResize);

		const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
		for (const type of inputs) node.addEventListener(type, this.noteAct, { passive: true });

		return {
			destroy: () => {
				for (const type of inputs) node.removeEventListener(type, this.noteAct);
				visualViewport?.removeEventListener("resize", onViewportResize);
				this.controller?.destroy();
				this.controller = null;
				this.container = null;
			},
		};
	};

	/** The growing content element can be created after the container (empty
	 * conversation gaining its first messages) — re-check the observer then. */
	notifyContentChanged() {
		this.controller?.recompute();
	}

	setComposerHeight(height: number | undefined) {
		if (height === this.composerHeight) return;
		this.composerHeight = height;
		this.bottomClearancePx = bottomClearance(height);
		this.controller?.recompute();
		// What the composer covers changed with it.
		for (const actions of this.askWatchers.keys()) this.watchAsk(actions);
	}

	/** Keep `askOnScreen` true to this row of buttons. What the composer covers does not count. */
	private watchAsk(actions: HTMLElement) {
		this.askWatchers.get(actions)?.disconnect();
		const watcher = new IntersectionObserver(
			(entries) => {
				if (entries.at(-1)?.isIntersecting) this.visibleAsks.add(actions);
				else this.visibleAsks.delete(actions);
				this.askOnScreen = this.visibleAsks.size > 0;
			},
			{ root: this.container, rootMargin: `0px 0px -${this.composerHeight ?? 0}px 0px` }
		);
		this.askWatchers.set(actions, watcher);
		watcher.observe(actions);
	}

	private unwatchAsk(actions: HTMLElement) {
		this.askWatchers.get(actions)?.disconnect();
		this.askWatchers.delete(actions);
		this.visibleAsks.delete(actions);
		this.askOnScreen = this.visibleAsks.size > 0;
	}

	// --- cards that wait for an answer ------------------------------------------------

	/**
	 * A card with buttons for the user appeared (`actions` is its row of buttons, the card the
	 * closest `[data-ask-card]`, whose value identifies it). In a phone-wide window or a narrow
	 * pane (`narrowPane`) read mode
	 * parks the view at the turn's start, so a card further down would wait behind the composer:
	 * the view moves down until the buttons clear it (see `showAsk`). Once per card, and once
	 * more if a picture in it loads before the user touched the transcript or the card.
	 * A wider window has the jump button. Cards outside the transcript (docked in the composer)
	 * are left alone. Returns the cleanup.
	 */
	revealAsk = (actions: HTMLElement) => {
		const card = actions.closest<HTMLElement>("[data-ask-card]") ?? actions;
		this.asks.set(actions, card);
		const acts = this.userActs;
		// A card drawn again was already brought up: its picture loading again moves nothing.
		const remounted = this.revealedAsks.has(card.dataset.askCard ?? "");
		card.addEventListener("focusin", this.noteAct);
		// A load does not bubble: heard on the way down.
		const loaded = () => {
			// A glide in flight is left to finish: the card is looked at when it lands.
			if (remounted || this.state.gliding) return;
			if (this.userActs === acts) this.showAsk(actions);
		};
		card.addEventListener("load", loaded, true);
		// Fires once laid out.
		const observer = new ResizeObserver(() => {
			observer.disconnect();
			this.revealNextAsk();
		});
		observer.observe(card);
		this.watchAsk(actions);
		return () => {
			observer.disconnect();
			this.unwatchAsk(actions);
			card.removeEventListener("focusin", this.noteAct);
			card.removeEventListener("load", loaded, true);
			this.asks.delete(actions);
			// The card to answer is now the next one, once the DOM has settled.
			queueMicrotask(() => this.revealNextAsk());
		};
	};

	/** The jump arrows stay off these buttons while they are on screen; the view does not move. */
	keepClearOfAsk = (actions: HTMLElement) => {
		this.watchAsk(actions);
		return () => this.unwatchAsk(actions);
	};

	/** The first open card of the transcript, in reading order. */
	private firstAsk(): [HTMLElement, HTMLElement] | undefined {
		return [...this.asks]
			.filter(([, card]) => this.container?.contains(card))
			.sort(([a], [b]) =>
				a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
			)[0];
	}

	private revealNextAsk() {
		const first = this.firstAsk();
		if (!first || !this.controller) return;
		const [actions, card] = first;
		const id = card.dataset.askCard ?? "";
		if (this.revealedAsks.has(id)) return;
		// Where the glide ends is not known yet.
		this.askWaiting = this.state.gliding;
		if (this.askWaiting) return;
		if (this.showAsk(actions)) this.revealedAsks.add(id);
	}

	/**
	 * Move down until the buttons clear the composer, but never past the card's top: what is
	 * being approved matters more than the buttons. Never up; not for a followed view, a reader
	 * who has scrolled since the last landing, a wide window, a card other than the first open
	 * one, or while focus is in another open card or a gesture is in progress.
	 *
	 * False when the card should be looked at again later (the focus may leave that other card,
	 * the gesture ends); every other refusal is final, and the jump button stays the way there.
	 */
	private showAsk(actions: HTMLElement): boolean {
		const container = this.container;
		const controller = this.controller;
		const card = this.asks.get(actions);
		if (!container || !controller || !card) return false;
		if (controller.pinned || controller.readerScrolled) return true;
		if (controller.gestureActive) {
			controller.afterGesture(() => this.revealNextAsk());
			return false;
		}
		if (!this.narrowPane && window.matchMedia(DESKTOP_MEDIA_QUERY).matches) return true;
		if (this.firstAsk()?.[1] !== card) return false;
		const focused = document.activeElement?.closest<HTMLElement>("[data-ask-card]");
		if (focused && focused !== card && [...this.asks.values()].includes(focused)) return false;
		const view = container.getBoundingClientRect();
		const floor = view.bottom - (this.composerHeight ?? 0) - ASK_CLEARANCE_PX;
		const delta = Math.min(
			actions.getBoundingClientRect().bottom - floor,
			card.getBoundingClientRect().top - view.top
		);
		if (delta > 0.5) controller.scrollTo(container.scrollTop + delta);
		return true;
	}

	// --- turn structure -------------------------------------------------------------

	/** User submitted a message (send, edit-with-content, or a preview's "ask
	 * to fix"): sending is the request to see the exchange, so the view comes
	 * down now — and the engaged pin is what lets sync() carry it on to the
	 * anchor (read mode) when the new turn mounts. An upward scroll at any
	 * point revokes this (geometric unpin), after which nothing moves them. */
	notifySend() {
		this.controller?.pin(this.pinBehaviorForSend());
	}

	/** Branch/alternative switch: the compared message must stay put. Content
	 * above the branch point is untouched, so disengaging the follow keeps it
	 * stationary; the controller's clamp rule handles shorter branches. The
	 * flag lets sync() tell the switch's structural change apart from a
	 * server reconciliation re-keying the same turns (see sync). */
	notifyBranchSwitch() {
		this.pendingBranchSwitch = true;
		this.controller?.unpin();
	}

	/**
	 * Called from a structural $effect (conversation identity, loading, and
	 * message-list shape — deliberately not message content, so it never
	 * re-runs on token flushes).
	 */
	sync(snapshot: ChatScrollSnapshot) {
		const { conversationKey, turnCount, lastTurnKey, streamingTurnKey, resumedStream } = snapshot;

		if (!this.initialized || conversationKey !== this.lastConversationKey) {
			const isFirstRun = !this.initialized;
			this.initialized = true;
			this.lastConversationKey = conversationKey;
			this.pendingBranchSwitch = false;
			this.lastStreamingTurnKey = streamingTurnKey;
			// Adopt silently: a conversation opened mid-stream (resume, or a
			// switch back to a generating one) anchors its streaming turn with
			// no motion beyond the reset's jump — and keeps following, since
			// the user arrived here by choosing the conversation, not by
			// sending.
			this.setAnchor(streamingTurnKey, streamingTurnKey ? turnCount - 1 : null);
			if (!isFirstRun) this.reset();
			return;
		}

		const wasBranchSwitch = this.pendingBranchSwitch;
		this.pendingBranchSwitch = false;
		const streamStarted =
			streamingTurnKey !== null && streamingTurnKey !== this.lastStreamingTurnKey;
		this.lastStreamingTurnKey = streamingTurnKey;

		if (streamingTurnKey) {
			if (streamingTurnKey !== this.anchoredTurnKey || this.anchoredTurnIndex !== turnCount - 1) {
				this.setAnchor(streamingTurnKey, turnCount - 1);
			}
			if (streamStarted && !resumedStream && this.state.pinned) {
				// A reply just started streaming (send, edit, regenerate) and the
				// view is still engaged from the submit: carry it to the anchor
				// (one continuous motion with the send's own glide) and leave it
				// there in read mode. A user who detached since submitting stays
				// exactly where they are. A RESUMED stream (see resumedStream)
				// never carries: the reader placed themselves during the run and
				// the park/resume cycle must not move them.
				//
				// Deferred one microtask: this runs mid-render-flush, before the
				// reservation's template binding lands — measuring the anchor
				// here would read pre-reservation geometry, and forcing layout
				// mid-flush lets a regenerate's collapse clamp against it.
				const behavior = this.pinBehaviorForSend();
				queueMicrotask(() => {
					if (this.state.pinned) this.moveToAnchor(behavior);
				});
			}
			return;
		}

		if (this.anchoredTurnKey === null) return;
		if (lastTurnKey === this.anchoredTurnKey) {
			// Still the trailing turn. Its position moves when turns above it are
			// drawn or dropped.
			this.anchoredTurnIndex = turnCount - 1;
		} else if (this.anchoredTurnIndex !== null && this.anchoredTurnIndex >= turnCount) {
			// The anchored position no longer exists (a branch switch onto a
			// shorter path): nothing to reserve.
			this.setAnchor(null, null);
		} else {
			if (wasBranchSwitch) {
				// Switched to a branch whose trailing turn is a different one:
				// the reservation does not follow the user across branches.
				// (Cycling alternatives of the anchored turn itself keeps the
				// same turn key — the reservation holds and alternatives of
				// different lengths compare inside a stable box.)
				this.setAnchor(null, null);
			} else if (lastTurnKey && this.anchoredTurnIndex === turnCount - 1) {
				// Same conversation, same trailing turn, new identity: the
				// post-stream server reconciliation re-keys every message.
				// Carry the identity over; the index — which the template
				// renders from — never wavered, so no frame lacked the
				// reservation and the settled view never jumps.
				this.anchoredTurnKey = lastTurnKey;
			} else {
				// The anchored position stopped being the trailing turn without
				// a branch-switch signal (defensive; no current flow does this).
				this.setAnchor(null, null);
			}
		}
	}

	/**
	 * Read mode landing: the anchored turn's first message sits
	 * ANCHOR_TOP_OFFSET_PX below the viewport top, and the view is DETACHED
	 * there — growth past the reservation never moves it; the user re-engages
	 * following by scrolling to the bottom or pressing the jump button. The
	 * target is the turn's own position rather than the live bottom, so a
	 * reply that has already outgrown its reservation still lands on its start.
	 */
	private moveToAnchor(behavior: "instant" | "animate") {
		const container = this.container;
		const controller = this.controller;
		if (!container || !controller) return;
		// Live: the turn's position can still shift after the mount (the
		// pending placeholder unmounting from the previous turn, the composer
		// settling), and a glide must land on where the turn IS, not where it
		// was when the glide started.
		const target = () => {
			const group =
				this.anchoredTurnIndex === null
					? null
					: (this.contentEl?.()?.children[this.anchoredTurnIndex] ?? null);
			return group
				? group.getBoundingClientRect().top -
						container.getBoundingClientRect().top +
						container.scrollTop -
						ANCHOR_TOP_OFFSET_PX
				: container.scrollHeight - container.clientHeight;
		};
		// The landing is made for them: whatever they read before the send is behind them.
		controller.setReaderScrolled(false);
		if (behavior === "animate") controller.animateTo(target);
		else controller.scrollTo(target());
	}

	private setAnchor(key: string | null, index: number | null) {
		this.anchoredTurnKey = key;
		this.anchoredTurnIndex = index;
	}

	/** Conversation switched: instant bottom, reservation cleared (any adopted
	 * anchor was already re-set by sync). */
	private reset() {
		this.revealedAsks.clear();
		this.controller?.jumpToBottom();
	}

	/**
	 * A gated history just became visible (the agent panel's first paint of a
	 * long transcript): land at the newest message, engaged — the same state
	 * `attach` leaves, so live growth keeps following while the late layout
	 * of markdown and images is absorbed. Callers must run this AFTER the
	 * messages are in the DOM (defer one microtask from the effect that saw
	 * the gate flip), so the write measures the final layout and lands before
	 * paint — the first frame the person sees is already at the bottom, never
	 * a jump from the top.
	 */
	landAtBottom() {
		this.controller?.jumpToBottom();
	}

	/**
	 * Turns were prepended above the viewport (the agent panel paging an
	 * older history page in): the anchored turn's reservation follows the
	 * same turn to its new position — a position that would one flush later
	 * point at a different turn's content.
	 */
	notifyPrepended(addedTurns: number) {
		if (this.anchoredTurnIndex !== null) this.anchoredTurnIndex += addedTurns;
	}

	/**
	 * Keep the viewport on the same content after a prepend above it: go to
	 * an absolute position the caller computed (the pre-mutation top plus
	 * the height the prepend added), through the controller so its
	 * attribution baselines adopt the move like any other programmatic one.
	 * Absolute, never relative: native scroll anchoring may already have
	 * moved the position, and this same target is correct either way.
	 */
	keepScrollAt(top: number) {
		this.controller?.scrollTo(top);
	}

	/** See StickToBottomController.suspendNativeAnchoring. */
	holdAnchoring(held: boolean) {
		this.controller?.suspendNativeAnchoring(held);
	}

	/** A finger or the scrollbar is held, or a scrolling input was just seen. */
	get gestureActive(): boolean {
		return this.controller?.gestureActive ?? false;
	}

	// --- jumps ------------------------------------------------------------------------

	/** Stop following the end, and any glide: the view stays where it is. */
	detach() {
		this.controller?.unpin();
	}

	/**
	 * Put `element` where "previous message" lands, without following the end
	 * afterwards. A long glide starts most of the way there, as the one to the
	 * bottom does. `onLanded` runs once the view is there, and not if the move
	 * is stopped on its way.
	 */
	scrollToElement(element: Element, behavior: "instant" | "animate", onLanded: () => void) {
		const container = this.container;
		const controller = this.controller;
		if (!container || !controller) return;
		controller.setReaderScrolled(true);
		// Read every frame: what is above may still be taking its height.
		let target = container.scrollTop;
		const resolve = () => {
			// A node replaced mid-glide keeps the last position it gave.
			if (element.isConnected) {
				target =
					container.scrollTop +
					element.getBoundingClientRect().top -
					container.getBoundingClientRect().top -
					PREVIOUS_TOP_OFFSET_PX;
			}
			return target;
		};
		if (behavior === "instant") {
			controller.scrollTo(resolve());
			onLanded();
			return;
		}
		const distance = resolve() - container.scrollTop;
		if (Math.abs(distance) > LONG_JUMP_PX) {
			controller.scrollTo(resolve() - Math.sign(distance) * LONG_JUMP_LANDING_PX);
		}
		controller.animateTo(resolve, onLanded);
	}

	// --- buttons ----------------------------------------------------------------------

	scrollToBottom() {
		// Pins and follows the LIVE bottom — during streaming the target keeps
		// moving and a one-shot scrollTo would land short.
		this.controller?.animateToBottom();
	}

	scrollToPreviousMessage() {
		const container = this.container;
		if (!container) return;
		const containerTop = container.getBoundingClientRect().top;
		// Turn boundaries are how people skim a conversation, so target user
		// messages; fall back to any message for edge shapes (e.g. a leading
		// assistant message).
		const previous =
			this.previousAbove(container, '[data-message-type="user"]', containerTop) ??
			this.previousAbove(container, "[data-message-id]", containerTop);
		if (previous === undefined) return;
		this.controller?.setReaderScrolled(true);
		// Read every frame: messages just drawn above are still taking their height.
		let target = container.scrollTop;
		this.controller?.animateTo(() => {
			// A node replaced mid-glide keeps the last position it gave.
			if (previous.isConnected) {
				target =
					container.scrollTop +
					previous.getBoundingClientRect().top -
					container.getBoundingClientRect().top -
					PREVIOUS_TOP_OFFSET_PX;
			}
			return target;
		});
	}

	/** The last `selector` element above the viewport top, if any. */
	private previousAbove(
		container: HTMLElement,
		selector: string,
		containerTop: number
	): Element | undefined {
		const elements = container.querySelectorAll(selector);
		for (let i = elements.length - 1; i >= 0; i--) {
			const top = elements[i].getBoundingClientRect().top - containerTop;
			if (top < -1) return elements[i];
		}
		return undefined;
	}

	// --- internals ----------------------------------------------------------------------

	private pinBehaviorForSend(): "instant" | "animate" {
		// iOS suppresses smooth programmatic scrolls during touch/momentum and
		// replays them when the gesture settles — i.e. the view visibly scrolls
		// right as the reply finishes. Snap instantly wherever touch scrolling
		// is possible ('any-pointer: coarse' catches hybrids); glide on desktop.
		if (typeof window !== "undefined" && window.matchMedia("(any-pointer: coarse)").matches) {
			return "instant";
		}
		return "animate";
	}

	/**
	 * `scrollbar-gutter: stable both-edges` narrows the scroller's content box
	 * by the (platform-dependent) gutter width, while the composer overlay is a
	 * sibling centering in the full column — publish the measured half-gutter
	 * reactively (ChatWindow binds it into a CSS variable on markup it owns)
	 * so message text and composer text stay aligned on classic-scrollbar and
	 * overlay-scrollbar platforms alike. The viewport height (the reservation's
	 * input) can likewise only change when the container's box does.
	 */
	private measureContainer() {
		const container = this.container;
		if (!container) return;
		this.viewportHeightPx = container.clientHeight;
		const gutter = container.offsetWidth - container.clientWidth;
		if (gutter === this.gutterPx) return;
		this.gutterPx = gutter;
		this.gutterHalfPx = gutter / 2;
	}

	private applyState(s: StickToBottomState) {
		Object.assign(this.state, s);
		if (this.askWaiting && !s.gliding) queueMicrotask(() => this.revealNextAsk());

		if (s.pinned || s.gliding || s.distanceFromBottom <= BUTTONS_HIDE_PX) {
			this.buttonsVisible = false;
		} else if (s.distanceFromBottom > BUTTONS_SHOW_PX) {
			this.buttonsVisible = true;
		}
	}
}

export function createChatScroll(): ChatScroll {
	return new ChatScroll();
}
