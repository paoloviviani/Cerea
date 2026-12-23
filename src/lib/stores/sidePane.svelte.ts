import { browser } from "$app/env";
import type { PdfAttachmentPreview } from "#lib/utils/pdfAttachment.ts";

// Loose absolute bounds for a resized width; the real visual bounds are
// proportional (each pane keeps at least 20% of the chat/panel split, see
// SidePane), so neither side can be dragged into oblivion.
export const SIDE_PANE_MIN_WIDTH = 300;
export const SIDE_PANE_MAX_WIDTH = 2400;
/** Default split when the user hasn't resized: the pane takes about a third of the window, the chat the rest */
export const SIDE_PANE_DEFAULT_FRACTION = "33vw";

/** Which view owns the pane. One slot, so the views are mutually exclusive. */
export type SidePaneView =
	| "artifact"
	| "trackio"
	| "library"
	| "preview"
	| "diff"
	| "files"
	| "terminal"
	| "tasks"
	| "backgroundTask"
	| "subAgent"
	| "agentSession";

/** A coding-agent session followed in the chat's side pane. */
export interface AgentSessionPaneRef {
	deviceId: string;
	workspaceId: string;
	sessionId: string;
	title: string;
}

/**
 * A one-shot rendered view of a single fence or file: no registry entry, no
 * versions, no persistence. The content lives in the message that produced
 * the Preview button, so the store only holds what is showing right now —
 * like the library view, this one is outside the pane-item nav axis.
 */
export interface FencePreview {
	/**
	 * Rendered through buildArtifactSrcdoc, same builders as artifact
	 * previews — except "pdf", which is not an ArtifactKind: a document the
	 * browser renders natively, carried as a data: URL and framed directly.
	 * "docx" is not an ArtifactKind either: its content is already-sanitized
	 * docx-preview HTML (docxPreview.ts), which PreviewPane wraps with
	 * buildDocxSrcdoc — the postMessage hook plus the fit-to-width script.
	 */
	kind: "html" | "svg" | "mermaid" | "pdf" | "docx" | "slides";
	/**
	 * The message file this preview shows, when it is one: the pane then offers a
	 * Download of that file (not of the converted preview) under its real name.
	 */
	download?: { url: string; name: string };
	/** Shown in the pane header: the annotated filename, or a generic label. */
	title: string;
	/**
	 * The fence's raw source, rendered verbatim — or, for "pdf", the whole
	 * document as a data: URL (bytes travel with the payload, so no blob
	 * lifetime to manage across panel open/close).
	 */
	content: string;
	/**
	 * For "slides" (a PowerPoint deck drawn in the browser, `pptxPreview.ts`):
	 * one image URL per slide, shown as `<img>` — never as markup. `content`
	 * is empty then.
	 */
	slides?: { number: number; src: string }[];
	/** For "slides": the "approximate rendering" note, and what it is about. */
	note?: string | null;
	details?: string[];
	/** For "pdf": the attachment shown, when it may be edited or has a newer version. */
	attachment?: PdfAttachmentPreview;
}

/**
 * UI state for the side pane. Its content is always derived from the
 * conversation messages — artifacts via `collectArtifacts`, Trackio dashboards
 * via `collectTrackioDashboards` — so this store only tracks what is showing
 * and how wide it is.
 *
 * The geometry (width, resize, open/close) is shared by every view; the fields
 * below it are still artifact-specific and would be worth splitting per view
 * once a second view needs state of its own.
 */
class SidePaneStore {
	open = $state(false);
	/**
	 * How wide the chat is beside the desktop pane, for what floats over it; null without
	 * such a pane, or with the pane expanded over the chat.
	 */
	chatWidth = $state<number | null>(null);
	view = $state<SidePaneView>("artifact");
	/** The framed Trackio dashboard, when `view` is "trackio". */
	trackio = $state<{ url: string; label: string } | null>(null);
	/**
	 * The transient fence/file preview, when `view` is "preview". Deliberately
	 * not derived from the messages (unlike artifacts and dashboards): the
	 * content is already in the message, and re-deriving it would promote a
	 * one-shot view into pane state that must survive branch switches.
	 */
	preview = $state<FencePreview | null>(null);
	identifier = $state<string | null>(null);
	/** The background task whose thread shows, when `view` is "backgroundTask" (ADR 0143). */
	backgroundTaskId = $state<string | null>(null);
	/** The sub-agent whose transcript shows, when `view` is "subAgent": its call's uuid. */
	subAgentUuid = $state<string | null>(null);
	/** The session followed here, when `view` is "agentSession". */
	agentSession = $state<AgentSessionPaneRef | null>(null);
	/** 1-based version to display; null follows the latest version (including streaming growth) */
	version = $state<number | null>(null);
	tab = $state<"preview" | "code">("preview");
	/** Set when the user explicitly picked a tab, so we stop auto-switching */
	userPinnedTab = $state(false);
	/**
	 * Resized pixel width from a drag, or null to use the default split (the
	 * pane about a third of the window).
	 * Deliberately not persisted: a fresh load or a new conversation always
	 * starts at the default instead of restoring an earlier drag.
	 */
	widthPx = $state<number | null>(null);
	/**
	 * Which views are expanded over the chat (desktop only), per view and for
	 * the life of the page: Files (the editor's Compare) and the review pane
	 * (ADR 0135 part 4), so a laptop screen has room for a side-by-side diff.
	 * Not persisted, like the width.
	 */
	expanded = $state<Record<string, boolean>>({});
	isExpanded(view: SidePaneView): boolean {
		return this.expanded[view] === true;
	}
	setExpanded(view: SidePaneView, on: boolean) {
		this.expanded[view] = on;
	}
	toggleExpanded(view: SidePaneView) {
		this.expanded[view] = !this.expanded[view];
	}
	/** Word wrap in the code view (persisted) */
	codeWrap = $state(browser && localStorage.getItem("artifactPanelCodeWrap") === "true");
	/** Code tab shows the diff vs the previous version (edit versions only) */
	diffView = $state(true);
	/**
	 * Bumped on every explicit open so the panel re-anchors its scroll even
	 * when the target view didn't change (e.g. clicking the same card again
	 * after the view streamed pinned to the bottom).
	 */
	revealNonce = $state(0);

	toggleCodeWrap() {
		this.codeWrap = !this.codeWrap;
		if (browser) {
			localStorage.setItem("artifactPanelCodeWrap", String(this.codeWrap));
		}
	}

	toggleDiffView() {
		this.diffView = !this.diffView;
	}

	/**
	 * Set by the /code file editor while it holds unsaved edits: switching the
	 * pane away from Files, or closing it, asks it first, and stays put when it
	 * answers false (the user chose to keep editing).
	 */
	filesLeaveGuard: (() => boolean) | null = null;

	/**
	 * Set by the artifact panel while an editor of a file on the user's computer holds unsaved
	 * changes (a file an agent showed: nothing is saved behind the user's back). Showing another
	 * artifact, another view, or closing the pane asks first (`confirm`) and stays put when it
	 * answers false; the pane's own auto-open does not ask, it just does not switch away.
	 * The PDF editor sets it for as long as it edits (`editing`: the pane does not switch away
	 * by itself even with nothing changed) and says when the document it shows is not the one
	 * the pane was asked for (`newer`: asking for the same again is then a switch too).
	 */
	artifactEditGuard: {
		dirty: () => boolean;
		confirm: () => boolean;
		editing?: boolean;
		newer?: () => boolean;
	} | null = null;

	/** Before another version of the open artifact is shown: asks about unsaved changes. */
	mayLeaveVersion(): boolean {
		return this.mayLeaveArtifact();
	}

	/** Whether the pane may leave the artifact open now (see `artifactEditGuard`). */
	private mayLeaveArtifact(): boolean {
		// The plain preview too: an attached PDF is edited there.
		const editable = this.view === "artifact" || this.view === "preview";
		if (!this.open || !editable || !this.artifactEditGuard) return true;
		return !this.artifactEditGuard.dirty() || this.artifactEditGuard.confirm();
	}

	/** Whether the pane may leave the Files view now (see `filesLeaveGuard`). */
	private mayLeaveFiles(next?: SidePaneView): boolean {
		if (!this.open || this.view !== "files" || next === "files") return true;
		return this.filesLeaveGuard?.() ?? true;
	}

	/** Versions we already auto-opened for, so closing the panel mid-stream sticks */
	private autoOpenedKeys = new Set<string>();

	/**
	 * Where Back goes from a view that was opened out of another: an artifact
	 * picked from the deliverables list returns to the list. Null for a view
	 * opened from the chat. Only the phone's full-screen pane uses it.
	 */
	returnTo = $state<"library" | "agentSession" | null>(null);

	/**
	 * The view's own step back, set while it shows something it was taken into
	 * (a file opened from the list, an older version, one file of a diff) and
	 * cleared when it is back at its top. Registered with `setViewBack`.
	 */
	viewBack = $state<(() => void) | null>(null);

	setViewBack(back: (() => void) | null) {
		this.viewBack = back;
	}

	/** Clears the registration only if it is still this one (a view that is
	 * being replaced must not wipe its successor's). */
	clearViewBack(back: () => void) {
		if (this.viewBack === back) this.viewBack = null;
	}

	/** How many steps Back can take before the pane closes. */
	get depth(): number {
		return (this.viewBack ? 1 : 0) + (this.returnTo ? 1 : 0);
	}

	/**
	 * One step back, or close at the top: the phone's header arrow and the
	 * phone's own Back share this. Closing can be refused by the unsaved-edits
	 * guard, like any close.
	 */
	back() {
		if (this.viewBack) {
			this.viewBack();
			return;
		}
		if (this.returnTo === "agentSession" && this.agentSession) {
			this.returnTo = null;
			this.view = "agentSession";
			return;
		}
		if (this.returnTo) {
			this.openLibrary();
			return;
		}
		this.close();
	}

	/** Called by every open method before it switches view. */
	private noteOpening(next: SidePaneView) {
		if (!this.open) this.returnTo = null;
		else if (next === "library") this.returnTo = null;
		else if (this.view === "library") this.returnTo = "library";
		// A preview opened from a followed session's transcript goes back to the session.
		else if (this.view === "agentSession" && next === "preview") this.returnTo = "agentSession";
		else if (next === "files" || next === "diff" || next === "terminal" || next === "tasks")
			this.returnTo = null;
	}

	openArtifact(identifier: string, version: number | null = null) {
		const same =
			this.view === "artifact" && this.identifier === identifier && this.version === version;
		if ((!same || this.artifactEditGuard?.newer?.()) && !this.mayLeaveArtifact()) return;
		if (this.identifier !== identifier) {
			this.tab = "preview";
			this.userPinnedTab = false;
		}
		this.noteOpening("artifact");
		this.view = "artifact";
		this.identifier = identifier;
		this.version = version;
		this.open = true;
		this.revealNonce += 1;
	}

	/**
	 * Open once per streaming version; respects the user closing the panel
	 * mid-stream. `allowed` is false on a phone, where the pane is a fullscreen
	 * overlay: the version is spent without opening anything, so the card
	 * updates and the user opens it with a tap. A pane that is already open
	 * keeps following the latest version by itself (`version` null).
	 */
	maybeAutoOpen(identifier: string, version: number, allowed = true) {
		const key = `${identifier}:${version}`;
		if (this.autoOpenedKeys.has(key)) return;
		this.autoOpenedKeys.add(key);
		if (!allowed) return;
		if (this.holdsPane()) return;
		this.openArtifact(identifier, null);
	}

	/**
	 * An editor with unsaved changes, a PDF being edited, or a session being followed (the user
	 * may be typing to it) is never switched away from by the pane itself.
	 */
	private holdsPane(): boolean {
		if (this.open && this.view === "agentSession") return true;
		const guard = this.artifactEditGuard;
		return this.open && !!guard && (guard.editing === true || guard.dirty());
	}

	/**
	 * A background task's thread, opened from the Background work list: Back returns to the list,
	 * like an artifact opened from it.
	 */
	openBackgroundTask(taskId: string) {
		if (!this.mayLeaveArtifact()) return;
		this.noteOpening("backgroundTask");
		this.view = "backgroundTask";
		this.backgroundTaskId = taskId;
		this.open = true;
		this.revealNonce += 1;
	}

	/** A sub-agent's transcript, opened from its card or from the list; Back returns to the list. */
	openSubAgent(uuid: string) {
		if (!this.mayLeaveArtifact()) return;
		this.noteOpening("subAgent");
		this.view = "subAgent";
		this.subAgentUuid = uuid;
		this.open = true;
		this.revealNonce += 1;
	}

	/** Is this session the one followed in the open pane? */
	showsAgentSession(deviceId: string, sessionId: string): boolean {
		const shown = this.agentSession;
		return (
			this.open &&
			this.view === "agentSession" &&
			shown?.deviceId === deviceId &&
			shown.sessionId === sessionId
		);
	}

	/** Follow a coding-agent session beside the chat; Back returns to where it was opened from. */
	openAgentSession(ref: AgentSessionPaneRef) {
		if (!this.mayLeaveArtifact()) return;
		this.noteOpening("agentSession");
		this.view = "agentSession";
		this.agentSession = { ...ref };
		this.open = true;
		this.revealNonce += 1;
	}

	openTrackio(url: string, label: string) {
		if (!this.mayLeaveArtifact()) return;
		this.noteOpening("trackio");
		this.view = "trackio";
		this.trackio = { url, label };
		this.open = true;
		this.revealNonce += 1;
	}

	/**
	 * Open a one-shot rendered view of a fence or file. Every explicit open
	 * re-anchors (same revealNonce contract as artifacts) so pressing Preview
	 * on the same block twice still brings the pane back.
	 */
	openPreview(preview: FencePreview) {
		if (!this.mayLeaveArtifact()) return;
		this.noteOpening("preview");
		this.view = "preview";
		this.preview = preview;
		this.open = true;
		this.revealNonce += 1;
	}

	/**
	 * The conversation's persisted deliverables plus the chat export. Unlike
	 * the artifact/trackio views this one is not part of the pane-item axis
	 * (it lists stored files, not message-derived views), so it carries no
	 * selection of its own.
	 */
	openLibrary() {
		if (!this.mayLeaveArtifact()) return;
		this.noteOpening("library");
		this.view = "library";
		this.open = true;
		this.revealNonce += 1;
	}

	/**
	 * The coding agent's working-tree changes. Like the library view this is
	 * not part of the pane-item axis: the diff is fetched fresh by the view
	 * itself (`getAgentDiff`), so there is no selection to hold.
	 */
	openDiff() {
		if (!this.mayLeaveFiles("diff") || !this.mayLeaveArtifact()) return;
		this.noteOpening("diff");
		this.view = "diff";
		this.open = true;
		this.revealNonce += 1;
	}

	/** The /code explorer: the workspace's files, read-only (ADR 0090). */
	openFiles() {
		if (!this.mayLeaveArtifact()) return;
		this.noteOpening("files");
		this.view = "files";
		this.open = true;
		this.revealNonce += 1;
	}

	/** What the Files button does: open, or close what it already opened. */
	toggleFiles() {
		if (this.open && this.view === "files") {
			this.close();
			return;
		}
		this.openFiles();
	}

	/** The /code terminal: a full shell on the workspace, behind its own
	 * double veto (ADR 0090). Like Files, this is per-workspace state the
	 * panel itself (CodeTerminals.svelte) owns, not this store. */
	openTerminal() {
		if (!this.mayLeaveFiles("terminal") || !this.mayLeaveArtifact()) return;
		this.noteOpening("terminal");
		this.view = "terminal";
		this.open = true;
		this.revealNonce += 1;
	}

	/** What the Terminal button does: open, or close what it already opened. */
	toggleTerminal() {
		if (this.open && this.view === "terminal") {
			this.close();
			return;
		}
		this.openTerminal();
	}

	/** The /code Tasks view: the session's current todo list. Like Changes it
	 * holds no selection; the list is derived from the timeline by the caller. */
	openTasks() {
		if (!this.mayLeaveFiles("tasks") || !this.mayLeaveArtifact()) return;
		this.noteOpening("tasks");
		this.view = "tasks";
		this.open = true;
		this.revealNonce += 1;
	}

	/** What the Tasks button does: open, or close what it already opened. */
	toggleTasks() {
		if (this.open && this.view === "tasks") {
			this.close();
			return;
		}
		this.openTasks();
	}

	/**
	 * Open the Tasks view for a list that has just become active, once per
	 * list. It only ever fills an empty slot: a pane already showing
	 * something is never replaced, and the list is spent either way, so
	 * closing that other view later does not bring Tasks up unasked. A
	 * pane the person closed stays closed for the same reason.
	 */
	maybeAutoOpenTasks(key: string, allowed: boolean) {
		if (this.autoOpenedKeys.has(key)) return;
		this.autoOpenedKeys.add(key);
		if (allowed && !this.open) this.openTasks();
	}

	/** What the Changes button does: open, or close what it already opened. */
	toggleDiff() {
		if (this.open && this.view === "diff") {
			this.close();
			return;
		}
		this.openDiff();
	}

	/**
	 * What the button in the chat header does. A control that only ever opens
	 * is a control you cannot undo: the way back out was the pane's own close,
	 * which is a different target from the one just pressed.
	 *
	 * Only the library view toggles shut — pressing it while an artifact or a
	 * dashboard is showing switches to the library, because the press means
	 * "show me the files", not "close whatever that was".
	 */
	toggleLibrary() {
		if (this.open && this.view === "library") {
			this.close();
			return;
		}
		this.openLibrary();
	}

	/**
	 * Open a dashboard the first time it appears, once per URL — a dashboard is
	 * live for the whole run, so re-opening it on every log poll would fight the
	 * user closing the pane to read the chat.
	 */
	maybeAutoOpenTrackio(url: string, label: string) {
		const key = `trackio:${url}`;
		if (this.autoOpenedKeys.has(key)) return;
		this.autoOpenedKeys.add(key);
		if (this.holdsPane()) return;
		this.openTrackio(url, label);
	}

	selectTab(tab: "preview" | "code") {
		this.tab = tab;
		this.userPinnedTab = true;
	}

	setWidth(px: number) {
		this.widthPx = Math.min(SIDE_PANE_MAX_WIDTH, Math.max(SIDE_PANE_MIN_WIDTH, px));
	}

	/** Back to the default split (the pane about a third of the window) */
	resetWidth() {
		this.widthPx = null;
	}

	close() {
		if (!this.mayLeaveFiles() || !this.mayLeaveArtifact()) return;
		this.open = false;
		this.returnTo = null;
	}

	/** Full reset, used when switching conversations. */
	reset() {
		this.open = false;
		this.returnTo = null;
		this.viewBack = null;
		this.view = "artifact";
		this.trackio = null;
		this.preview = null;
		this.identifier = null;
		this.backgroundTaskId = null;
		this.subAgentUuid = null;
		this.agentSession = null;
		this.version = null;
		this.tab = "preview";
		this.userPinnedTab = false;
		this.diffView = true;
		this.widthPx = null;
		this.expanded = {};
		this.autoOpenedKeys.clear();
		this.artifactEditGuard = null;
		this.filesLeaveGuard = null;
	}
}

export const sidePane = new SidePaneStore();
