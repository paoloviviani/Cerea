/**
 * The browser: one persistent Chromium context, the tabs in it, and the six protocol operations.
 *
 * Calls are serialised by the caller (`server.ts`), so nothing here is re-entrant. Phase 2 (live
 * view, takeover) hooks in through `withPage`: a CDP session is opened from the active page, and
 * a takeover pauses the protocol operations by holding the same queue.
 */

import { SCREENSHOT_LIMIT } from "./budget.ts";
import { chmod, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { applyCereaProfile, isBlankUrl, isStartUrl, START_URL, startPageHtml } from "./profile.ts";
import { dirname, join } from "node:path";
import {
	chromium,
	type Browser,
	type BrowserContext,
	type Download,
	type ElementHandle,
	type Locator,
	type Page,
	type Request,
} from "playwright-core";
import { watchControl, type Watch } from "./controlWatch.ts";
import {
	CLIPBOARD_REFUSAL,
	actionDigest,
	classifyAction,
	isInertScriptHref,
	normalizeKey,
	siteOf,
	urlWithoutFragment,
	type ClassifyContext,
} from "./classifier.ts";
import { createHash, randomBytes } from "node:crypto";
import { hostMatches, hostOf, parseSiteList } from "./siteRules.ts";
import { UsedGrants, checkGrant, readKey, type GrantCheck } from "./grants.ts";
import {
	MAX_INLINE_UPLOAD_BYTES,
	type ActResult,
	type ActionResult,
	type ApprovalGrant,
	type BrowserAction,
	type Diff,
	type Blocked,
	type Challenge,
	type DownloadResult,
	type EndTaskResult,
	type ResumeResult,
	type Tab,
	type ExtractResult,
	type QueryResult,
	type Snapshot,
	type SnapshotElement,
	type UploadAttachment,
} from "./contract.ts";
import { blockedLine, classifyBlocked, pageFacts, type PageFacts } from "./blocked.ts";
import { OwnedTabs } from "./ownedTabs.ts";
import { ToolError } from "./errors.ts";
import {
	pageExtract,
	pageQuery,
	shapeExtract,
	type ExtractOptions,
	type RawExtract,
	type RawQuery,
} from "./extract.ts";
import { platformKey } from "./keys.ts";
import {
	CLICKABLE_REF,
	collectClickables,
	placeClickables,
	refsFor,
	type ClickableInfo,
} from "./clickables.ts";
import { decodeJpeg, markScreenshot, markable, type MarkBox } from "./marks.ts";
import { clean, safeFileName } from "./sanitize.ts";
import {
	FileTransfer,
	clampFileLimit,
	hashFile,
	largestFile,
	removeLargerThan,
	megabytes,
	newFileId,
} from "./transfer.ts";
import {
	collapse,
	fit,
	isInteractive,
	layout,
	render,
	toElement,
	type AriaChild,
	type AriaNode,
	type DomMeta,
} from "./tree.ts";

export interface SessionOptions {
	/** The persistent Chromium profile: cookies and logins live here. */
	profileDir: string;
	headless: boolean;
	noSandbox?: boolean;
	executablePath?: string;
	/** Size budget of one snapshot, in characters (about 3.5 per token). */
	maxSnapshotChars?: number;
	viewport?: { width: number; height: number };
	/** Task pages are closed after this long without a call (default 10 minutes). */
	idleMs?: number;
	/** Where Cerea's approval key for this device is kept (0600). Else `$CEREA_BROWSER_KEY`. */
	keyFile?: string;
	/** Where spent approvals are remembered across restarts (default: beside the profile). */
	stateDir?: string;
	/** How long one action may run before the batch gives up on it (default 30 s). */
	actionBudgetMs?: number;
	/** The most a settle waits for a page to rest (default 8 s). */
	settleCapMs?: number;
	/** Use an installed browser instead of the bundled Chromium: "chrome". */
	channel?: string;
	/** A small random pause between actions and between batches; off when absent. */
	pace?: { minMs: number; maxMs: number };
	/** How long a page kept at the end of a task can be resumed with its token (default 24 h). */
	keptTtlMs?: number;
	/** How long a tab lent to a conversation can be resumed after the last task used it (default 1 h). */
	lentTtlMs?: number;
	/** The longest a tab stays lent, counted from the approval (default 8 h). */
	lentMaxMs?: number;
	/** How long a page may stay silent after a failed action before it is dropped (default 8 s). */
	probeMs?: number;
	/**
	 * How long a commit is held for the desktop app's key file to appear before it is refused.
	 * The app writes the file as it starts, and an approved action can reach the runtime first.
	 * The default is `KEY_FILE_WAIT_MS`; set to 0 to never wait (tests).
	 */
	keyFileWaitMs?: number;
	/** The computer's name on the start page (default: its host name). */
	computerName?: string;
	/** Make the profile recognisable (theme colour, name, start page). Default true. */
	branding?: boolean;
	/**
	 * Drive a browser that something else owns (the Cerea desktop app) over CDP instead of
	 * launching Chromium: a `ws://` or `ws+unix://` endpoint. The profile, branding, sandbox and
	 * display options then do nothing; the owner decides which pages this runtime can see.
	 */
	connect?: string;
	/**
	 * Like `connect`, but the endpoint is read from this file each time the browser is reached (the
	 * desktop app writes a fresh one, with a secret, at every start).
	 */
	connectFile?: string;
	/** How long a call is held while the user drives (default 25 s, `CONTROL_WAIT_MS`). */
	controlWaitMs?: number;
	/**
	 * Test seam: the panel's id for a page (see `BrowserSession.panelId`). In connect mode it is asked
	 * of the desktop app; here a test stands in for it.
	 */
	panelId?: (page: Page) => Promise<string | undefined>;
	/** How long after an explicit hand-back the task may take back its own tabs (default 15 s). */
	readoptMs?: number;
}

export const DEFAULT_MAX_SNAPSHOT_CHARS = 9_000;
const ACTION_TIMEOUT_MS = 5_000;
const SETTLE_QUIET_MS = 250;
const MAX_MARKS = 80;
const SETTLE_CAP_MS = 8_000;
const NAVIGATION_TIMEOUT_MS = 20_000;
/** How long a failed action's page may stay silent before it counts as stuck and is dropped. */
const PROBE_MS = 8_000;
const META_TIMEOUT_MS = 1_500;
const MAX_DOWNLOADS = 20;
/** Files the page started on its own are kept back; only a few, so they never crowd out approved ones. */
const MAX_UNATTRIBUTED = 5;
/** A download that sends nothing for this long is abandoned. */
const DOWNLOAD_STALL_MS = 20_000;
/** How often the folder is looked at while a download runs. */
const DOWNLOAD_POLL_MS = 50;
const ACTION_BUDGET_MS = 30_000;
const DEFAULT_IDLE_MS = 10 * 60_000;
const KEPT_TTL_MS = 24 * 60 * 60_000;
/** A tab the user lent stays resumable this long after the last task used it. */
const LENT_TTL_MS = 60 * 60_000;
/** A tab is lent for at most this long from the approval that lent it, however often it is used. */
const LENT_MAX_MS = 8 * 60 * 60_000;
/**
 * How long the runtime waits for the desktop app's key file to appear when an approved action
 * reaches it first. The app writes the file as it starts; the key is read fresh at every check
 * (never re-read from the environment: it is fixed for the process).
 */
const KEY_FILE_WAIT_MS = 2_000;
const KEY_FILE_POLL_MS = 250;

interface Entry {
	line: string;
	element: SnapshotElement;
}
interface Baseline {
	page: Page;
	seq: number;
	url: string;
	entries: Map<string, Entry>;
	textLines: string[];
}
interface Captured {
	name: string;
	mime: string;
	path?: string;
	size: number;
	/** The id Cerea pulls it by, and its SHA-256, once it is saved. */
	id?: string;
	sha256?: string;
	skipped?: string;
	/** The action of the `act` batch that produced it, and the grant id that covered it. */
	actionIndex?: number;
	grantId?: string;
}
interface Built {
	snapshot: Snapshot;
	entries: Map<string, Entry>;
	textLines: string[];
}

const MIME_BY_EXTENSION: Record<string, string> = {
	csv: "text/csv",
	pdf: "application/pdf",
	zip: "application/zip",
	json: "application/json",
	txt: "text/plain",
	xml: "application/xml",
	html: "text/html",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gz: "application/gzip",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/**
 * What a fill came to, from the text the field shows after it (`shown`) and the text it showed
 * before (`before`, when known). Rules, in order:
 * - "committed": the shown text equals the intended text after normalization (trimmed, whitespace
 *   collapsed, case ignored); or the two are equal once reduced to letters and digits, so a mask
 *   that only adds separators ("30-11-2026" for "30/11/2026", "+39 333 1234567" for
 *   "393331234567") still counts; or the shown text contains the intended text as whole words (a
 *   longer value, such as an autocomplete's "Torino (TRN)" for "Torino"). Containment needs the
 *   intended text to hold at least 3 letters or digits, and each match to stand at word boundaries
 *   in the shown text: "2" in "12" and "Roma" in "Romania" are not committed.
 * - "dropped": the field is empty, or it still shows the text it had before the fill.
 * - "changed": anything else, including a shorter value (characters lost to a maxlength or a
 *   mask) and a reformatted date. The field reformatted or replaced what was typed.
 */
export type FillOutcome = "committed" | "changed" | "dropped";

export function fillOutcome(intended: string, shown: string, before?: string): FillOutcome {
	const plain = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
	const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
	const a = plain(intended);
	const b = plain(shown);
	if (a === b) return "committed";
	if (b === "") return "dropped";
	if (before !== undefined && b === plain(before)) return "dropped";
	const ba = bare(intended);
	if (ba !== "" && ba === bare(shown)) return "committed";
	if (a !== "" && alnumCount(a) >= 3 && containsAsWords(a, b)) return "committed";
	return "changed";
}

/** How many letters and digits a text holds. */
function alnumCount(s: string): number {
	return (s.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

/** Whether `needle` occurs in `hay` with no letter or digit right before or right after it. */
function containsAsWords(needle: string, hay: string): boolean {
	const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
	let at = hay.indexOf(needle);
	while (at !== -1) {
		const end = at + needle.length;
		if (!isWordChar(hay[at - 1]) && !isWordChar(hay[end])) return true;
		at = hay.indexOf(needle, at + 1);
	}
	return false;
}

/** What the field holds now, read in the page: a password is flagged so its value is never echoed. */
type FieldRead = { value: string; password: boolean };

async function readField(locator: Locator): Promise<FieldRead | null> {
	return locator
		.evaluate(
			(el) => {
				if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
					const control = el as HTMLInputElement;
					return {
						value: control.value,
						password: el.tagName === "INPUT" && control.type === "password",
					};
				}
				return { value: (el as HTMLElement).innerText ?? el.textContent ?? "", password: false };
			},
			undefined,
			{ timeout: 2_000 }
		)
		.catch(() => null);
}

/**
 * The warning about a fill, read back from the field, or "" for a committed fill. The warning
 * starts with "⚠ " and is put first in the outcome, so the step label the chat shows (cut to 80
 * characters) carries it. A password value is never put in the text.
 */
async function fieldCheck(
	locator: Locator,
	intended: string,
	before: FieldRead | null | undefined
): Promise<string> {
	const now = await readField(locator);
	if (now === null) return "⚠ the field is no longer on the page: check the page before you go on";
	const outcome = fillOutcome(intended, now.value, before?.value);
	if (outcome === "committed") return "";
	if (outcome === "dropped") {
		const shownEmpty = now.value.trim() === "";
		const status = shownEmpty
			? "the field is empty after typing"
			: "the field still shows its old value after typing";
		return `⚠ the field did not accept the text (${status}). Try clicking it and typing again, or pick from a list it offers.`;
	}
	if (now.password) {
		return "⚠ the field now shows a different value (password fields are not shown): check that it is what you meant.";
	}
	return `⚠ the field now shows "${clean(now.value, 80)}" (it reformatted or replaced what was typed): check that it is what you meant.`;
}

/** The outcome with a warning (if any) first: "<warning>; <rest>". */
function leadWith(warning: string, rest: string): string {
	return warning === "" ? rest : `${warning}; ${rest}`;
}

/** The combobox (an input or textarea) that the listbox holding this option belongs to, if any. */
async function optionCombobox(locator: Locator): Promise<ElementHandle<Element> | null> {
	const handle = await locator
		.evaluateHandle(
			(el) => {
				const option = el.closest("[role=option]");
				const list = option?.closest("[role=listbox]");
				if (!list) return null;
				const ids = list.id ? [list.id] : [];
				const owner = Array.from(document.querySelectorAll("[aria-controls], [aria-owns]")).find(
					(c) =>
						`${c.getAttribute("aria-controls") ?? ""} ${c.getAttribute("aria-owns") ?? ""}`
							.split(/\s+/)
							.some((t) => t !== "" && ids.includes(t))
				);
				const combo = owner ?? list.closest("[role=combobox]");
				return combo && (combo.tagName === "INPUT" || combo.tagName === "TEXTAREA") ? combo : null;
			},
			undefined,
			{ timeout: 2_000 }
		)
		.catch(() => null);
	const element = handle?.asElement() ?? null;
	if (!element && handle) await handle.dispose();
	return element;
}

/**
 * Runs inside the page: the facts about an element that only the DOM has. It runs in the page's
 * own world, so a hostile page can spoof its own answers; that only lets a page mislead the
 * runtime about itself (docs/browser-runtime.md, "What the runtime cannot know").
 */
/** An autocomplete field: a combobox, or a text field that offers a list while it is typed in. */
async function isAutocomplete(locator: Locator): Promise<boolean> {
	return locator
		.evaluate(
			(el) => {
				if (el.getAttribute("role") === "combobox") return true;
				if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") return false;
				const auto = el.getAttribute("aria-autocomplete");
				return (auto !== null && auto !== "none") || el.getAttribute("aria-haspopup") === "listbox";
			},
			undefined,
			{ timeout: 2_000 }
		)
		.catch(() => false);
}

function pageMeta(el: Element): DomMeta {
	const tag = el.tagName.toLowerCase();
	const control = el as HTMLInputElement & HTMLButtonElement;
	const form = (control.form ?? el.closest("form")) as HTMLFormElement | null;
	const type = tag === "input" ? (control.type || "text").toLowerCase() : undefined;
	let formId: string | undefined;
	if (form) {
		const index = Array.prototype.indexOf.call(document.forms, form);
		formId = form.id || form.getAttribute("name") || `form${index + 1}`;
	}
	const submitter =
		(tag === "button" && (control.type === "submit" || !control.getAttribute("type"))) ||
		(tag === "input" && (type === "submit" || type === "image"));
	// A field is submitted by its form's default button, which may carry its own method and action.
	const defaultButton =
		form && !submitter
			? (Array.from(form.elements) as HTMLInputElement[]).find((c) => {
					const t = c.tagName.toLowerCase();
					return (
						(t === "button" && c.type === "submit") ||
						(t === "input" && (c.type === "submit" || c.type === "image"))
					);
				})
			: undefined;
	const rawMethod = (
		el.getAttribute("formmethod") ||
		defaultButton?.getAttribute("formmethod") ||
		form?.getAttribute("method") ||
		"get"
	).toLowerCase();
	const anchor = el.closest("a");
	// Whether Enter in a field would submit its form: it has a submit control, or this is the
	// form's one text field (implicit submission). Computed from the form's own controls.
	let formSubmit: boolean | undefined;
	let singleSearchField = false;
	if (form) {
		const controls = Array.from(form.elements) as HTMLInputElement[];
		const texty = (c: HTMLInputElement) =>
			c.tagName.toLowerCase() === "input" &&
			[
				"text",
				"search",
				"url",
				"tel",
				"email",
				"password",
				"date",
				"month",
				"week",
				"time",
				"datetime-local",
				"number",
			].includes((c.type || "text").toLowerCase());
		const hasSubmit = controls.some((c) => {
			const t = c.tagName.toLowerCase();
			return (
				(t === "button" && c.type === "submit") ||
				(t === "input" && (c.type === "submit" || c.type === "image"))
			);
		});
		formSubmit = hasSubmit || controls.filter(texty).length === 1;
		// A GET form with one plain text field and no other field to fill in is a search box.
		singleSearchField =
			controls.filter(texty).length === 1 &&
			controls.filter((c) => c.tagName.toLowerCase() === "textarea").length === 0 &&
			["text", "search"].includes((controls.find(texty)?.type || "text").toLowerCase());
	}
	const search =
		(!form || rawMethod === "get") &&
		(el.getAttribute("role") === "searchbox" ||
			type === "search" ||
			!!el.closest('[role="search"], search') ||
			(!!form && rawMethod === "get" && singleSearchField));
	const editable =
		(el as HTMLElement).isContentEditable === true ||
		(el.getAttribute("role") === "textbox" && tag !== "input" && tag !== "textarea") ||
		(tag === "textarea" && !form);
	// What tells an unnamed control apart: its title, description, icon text or symbol, and the form it is in.
	const text = (node: Element | null | undefined): string =>
		(node?.textContent ?? "").replace(/\s+/g, " ").trim();
	const hint =
		el.getAttribute("title") ||
		el.getAttribute("aria-description") ||
		text(el.querySelector("svg > title")) ||
		text(el).slice(0, 40) ||
		"";
	const formLabel = form
		? form.getAttribute("aria-label") ||
			form.getAttribute("title") ||
			text(
				(() => {
					const ids = (form.getAttribute("aria-labelledby") ?? "").split(/\s+/)[0];
					return ids ? document.getElementById(ids) : null;
				})()
			) ||
			text(form.querySelector("legend")) ||
			text(form.querySelector("h1, h2, h3, h4")) ||
			""
		: "";
	// A human-verification widget (reCAPTCHA, hCaptcha, Turnstile, an interstitial) is the user's to solve.
	const widget =
		!!el.closest(
			".g-recaptcha, #recaptcha, .h-captcha, .cf-turnstile, #cf-challenge-running, #challenge-form, #challenge-stage, [data-sitekey]"
		) ||
		(tag === "iframe" &&
			/google\.com\/recaptcha|recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com/i.test(
				el.getAttribute("src") ?? ""
			)) ||
		/(^|\.)(hcaptcha\.com|challenges\.cloudflare\.com|recaptcha\.net|arkoselabs\.com)$/.test(
			location.hostname
		) ||
		(/(^|\.)google\.com$/.test(location.hostname) && location.pathname.startsWith("/recaptcha"));
	return {
		...(widget ? { challenge: true } : {}),
		...(type ? { inputType: type } : {}),
		...(formId ? { form: formId } : {}),
		...(form && (rawMethod === "get" || rawMethod === "post")
			? { formMethod: rawMethod as "get" | "post" }
			: {}),
		...(submitter && form ? { submits: true } : {}),
		...(formSubmit !== undefined ? { formSubmit } : {}),
		...(editable ? { editable: true } : {}),
		...(search ? { search: true } : {}),
		...(hint ? { hint: hint.slice(0, 120) } : {}),
		...(formLabel ? { formLabel: formLabel.slice(0, 120) } : {}),
		...(form
			? (() => {
					try {
						const action = new URL(
							el.getAttribute("formaction") ||
								defaultButton?.getAttribute("formaction") ||
								form.getAttribute("action") ||
								location.href,
							location.href
						);
						return action.protocol === "http:" || action.protocol === "https:"
							? { formActionHost: action.hostname.toLowerCase() }
							: {};
					} catch {
						return {};
					}
				})()
			: {}),
		...(anchor?.hasAttribute("download") || el.hasAttribute("download") ? { download: true } : {}),
		...(control.disabled || el.getAttribute("aria-disabled") === "true" ? { disabled: true } : {}),
		...(anchor ? { href: anchor.getAttribute("href") ?? undefined } : {}),
		...(type !== "password" && "value" in control && typeof control.value === "string"
			? { value: control.value.slice(0, 500), valueLength: control.value.length }
			: {}),
	};
}

/**
 * PROPOSED (contract): `resume` answers this instead of a ResumeResult when the kept page has been
 * moved since it was kept. Cerea then goes through `use_tab` (with approval) or starts afresh.
 */
export interface ResumeRefused {
	refused: "page_changed";
	title: string;
	url: string;
}

/** A user's tab shown without what a query string or fragment can carry (tokens, searches). */
export function stripUserUrl(url: string): string {
	try {
		const u = new URL(url);
		u.search = "";
		u.hash = "";
		u.username = "";
		u.password = "";
		return u.href;
	} catch {
		return "";
	}
}

/** The origin (scheme, host, port) of an http(s) address; empty for anything else (blank, data, file). */
function originOfUrl(url: string): string {
	try {
		const u = new URL(url);
		return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
	} catch {
		return "";
	}
}

/** A hung page never answers: the title is then empty rather than a hang. */
async function safeTitle(page: Page): Promise<string> {
	return Promise.race([page.title().catch(() => ""), sleep(2_000).then(() => "")]);
}

/** Closing a page whose renderer is stuck can wait forever: give it a moment, then let go. */
async function closeQuickly(page: Page): Promise<void> {
	await Promise.race([page.close({ runBeforeUnload: false }).catch(() => {}), sleep(3_000)]);
}

/**
 * Runs inside the page: the kind of human-verification step on it, if any. Known widgets are found
 * by their frames and markers; interstitials by their title or their short, telling text.
 */
function focusInChallenge(): boolean {
	const el = document.activeElement;
	if (!el || el === document.body) {
		return /(^|\.)(hcaptcha\.com|challenges\.cloudflare\.com|recaptcha\.net|arkoselabs\.com)$/.test(
			location.hostname
		);
	}
	return (
		!!el.closest(
			".g-recaptcha, #recaptcha, .h-captcha, .cf-turnstile, #cf-challenge-running, #challenge-form, #challenge-stage, [data-sitekey]"
		) ||
		(el.tagName === "IFRAME" &&
			/google\.com\/recaptcha|recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com/i.test(
				el.getAttribute("src") ?? ""
			))
	);
}

function pageChallenge(): string | undefined {
	const frames = Array.from(document.querySelectorAll("iframe"))
		.filter((f) => !f.closest(".grecaptcha-badge"))
		.map((f) => (f.getAttribute("src") ?? "").toLowerCase());
	const any = (re: RegExp) => frames.some((src) => re.test(src));
	if (
		any(/google\.com\/recaptcha|recaptcha\.net/) ||
		document.querySelector(".g-recaptcha, #recaptcha")
	)
		return "recaptcha";
	if (any(/hcaptcha\.com/) || document.querySelector(".h-captcha")) return "hcaptcha";
	if (any(/challenges\.cloudflare\.com/) || document.querySelector(".cf-turnstile"))
		return "turnstile";
	if (any(/arkoselabs\.com|funcaptcha/)) return "arkose";
	if (
		document.querySelector("#cf-challenge-running, #challenge-form, #challenge-stage") ||
		/^just a moment/i.test(document.title) ||
		/attention required.*cloudflare/i.test(document.title)
	)
		return "cloudflare";
	const text = (document.body?.innerText ?? "").slice(0, 2000);
	if (
		text.length < 1500 &&
		/(verify|confirm) (that )?you(?:'re| are) (a )?(human|not a robot)|are you a robot|unusual traffic from your computer|let us know you.re not a robot|press (&|and) hold to confirm|i.m not a robot/i.test(
			text
		)
	)
		return "human-check";
	return undefined;
}

/**
 * Whether a CDP endpoint is on this machine: a unix socket (`ws+unix://...`, how the desktop app's
 * bridge is reached) always is, an address is when it is the loopback one.
 */
export function isLoopbackEndpoint(endpoint: string): boolean {
	if (/^ws\+unix:/i.test(endpoint)) return true;
	try {
		const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, "");
		return host === "127.0.0.1" || host === "localhost" || host === "::1";
	} catch {
		return false;
	}
}

/** What the user reads when a file is over this deployment's limit. */
const tooLarge = (bytes: number, limit: number) =>
	`${megabytes(bytes)} is over this deployment's ${megabytes(limit)} limit`;

/** Download folders of runtimes that died without cleaning up (`cerea-browser-<pid>-...`). */
async function removeStaleDirs(): Promise<void> {
	try {
		for (const name of await readdir(tmpdir())) {
			const m = /^cerea-browser-(\d+)-/.exec(name);
			if (!m) continue;
			const pid = Number(m[1]);
			let alive = true;
			try {
				process.kill(pid, 0);
			} catch (err) {
				alive = (err as NodeJS.ErrnoException).code === "EPERM";
			}
			if (!alive) await rm(join(tmpdir(), name), { recursive: true, force: true });
		}
	} catch {
		// Best effort.
	}
}

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

function firstLine(err: unknown, max = 300): string {
	const text = err instanceof Error ? err.message : String(err);
	return clean(text.split("\n").find((l) => l.trim()) ?? text, max);
}

function findNode(nodes: AriaChild[], ref: string): AriaNode | undefined {
	for (const node of nodes) {
		if (typeof node === "string") continue;
		if (node.ref === ref) return node;
		const inner = node.children ? findNode(node.children, ref) : undefined;
		if (inner) return inner;
	}
	return undefined;
}

/**
 * What the persistent context is launched with. A window the user can see has no emulated
 * viewport (`viewport: null`): pages use the real window size, and a tab of the user's that is
 * lent to a task is never resized or emulated. Only a headless browser needs a size of its own.
 */
export function launchOptions(options: SessionOptions) {
	const { headless } = options;
	return {
		headless,
		acceptDownloads: true,
		viewport: headless ? (options.viewport ?? { width: 1280, height: 800 }) : null,
		...(options.executablePath ? { executablePath: options.executablePath } : {}),
		...(options.channel ? { channel: options.channel } : {}),
		chromiumSandbox: !options.noSandbox,
		args: [
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-networking",
			"--disable-component-update",
		],
	};
}

export class BrowserSession {
	private readonly options: SessionOptions;
	private context?: BrowserContext;
	/** Set only in connect mode: the connection to the browser that something else owns. */
	private cdpBrowser?: Browser;
	private active?: Page;
	private inflight = new WeakMap<Page, { open: number; last: number }>();
	/** The clickables the last snapshot listed (`c1`, ...): what each ref was, to refuse a stale one. */
	private clickables?: { page: Page; items: Array<{ ref: string; text: string }> };
	/** The pages this runtime opened for the task. Tabs it did not open are never used or touched. */
	private readonly taskPages = new Set<Page>();
	private idleTimer?: NodeJS.Timeout;
	private chooserOpened = false;
	/** An upload action is running: the chooser it opens is its own, not a page's surprise. */
	private uploading = false;
	/** Pages that carry the chooser listener (only while an act runs: see `watchChoosers`). */
	private readonly chooserPages = new Set<Page>();
	/**
	 * Files that cross the link in chunks (ADR 0133): held downloads and staged uploads, and the
	 * limit Cerea last told this runtime (clamped; the default until it tells).
	 */
	private fileLimit = clampFileLimit(undefined);
	private readonly transfer = new FileTransfer(
		() => this.privateDir(),
		() => this.fileLimit,
		() => this.downloads.reduce((n, d) => n + (d.path ? d.size : 0), 0)
	);
	/** Bumped when a task ends: a download still being saved for the old task is thrown away. */
	private taskEpoch = 0;
	private starting?: Promise<void>;
	/** The browser was started (not found running) since the last task ended: `tabs` says so. */
	private launchedForTask = false;
	/** Cerea's name for this computer, as it last said it (start page and hint name the same one). */
	private computerName?: string;
	private readonly navSeq = new WeakMap<Page, number>();
	/**
	 * The host of the last real (http/https) site this task's pages were on, mirroring Cerea's
	 * classifier context: a page with no host (`about:blank`) is judged against it, and while it is
	 * unset the task has not left its blank start page yet (its first navigation).
	 */
	private taskLastSite: string | undefined;
	private baseline?: Baseline;
	private downloadDir?: string;
	private downloads: Captured[] = [];
	private pendingDownloads = new Set<Promise<void>>();
	private downloadSeq = 0;
	private readonly contentTypes = new Map<string, { type: string; length?: number }>();
	private notes: string[] = [];
	private openedDuringAct?: Page;
	private current?: {
		index: number;
		grantId?: string;
		/** Only a download action (or a navigation) can own a file, and only the first one. */
		eligible: boolean;
		/** The address the clicked link points at: a file must come from there. */
		href?: string;
		claimed: boolean;
	};
	private queue: Promise<unknown> = Promise.resolve();
	/** Task pages that are the user's own tabs, adopted with a grant: released, never closed. */
	private readonly adopted = new Set<Page>();
	private readonly tabIds = new WeakMap<Page, string>();
	private tabSeq = 0;
	private lastActEnd = 0;
	private tabDeny: string[] = [];
	/** Pages kept open at the end of a task, by the token that resumes them. */
	private readonly kept = new Map<
		string,
		{
			page: Page;
			expires: number;
			url: string;
			title: string;
			lent?: { origin: string; since: number };
		}
	>();
	/** Pages this runtime made lazily for a task: one still blank at the end was never used. */
	private readonly fresh = new WeakSet<Page>();
	/** The origin an adopted tab was lent on (fixed at approval) and when it was approved. */
	private readonly lentInfo = new WeakMap<Page, { origin: string; since: number }>();
	/** Pages this runtime made itself (the launch page, its own new pages). */
	private readonly ours = new WeakSet<Page>();
	private foreignTabs: string[] = [];
	private popups: Page[] = [];
	/** Popup adoptions and closes of dropped pages still in flight: `endTask` waits for them. */
	private readonly pendingPages = new Set<Promise<unknown>>();
	/** A download that starts within this long of an action's end still belongs to it. */
	private currentUntil = 0;
	private acting = false;
	private readonly used: UsedGrants;

	constructor(options: SessionOptions) {
		this.options = options;
		this.owned = new OwnedTabs(Date.now, options.readoptMs ?? 15_000);
		this.used = new UsedGrants(
			join(options.stateDir ?? dirname(options.profileDir), "used-grants.json")
		);
	}

	/**
	 * One queue for the whole session, however many connections or HTTP requests reach it: calls
	 * never overlap, so an approval cannot be spent twice by two calls racing.
	 */
	serial<T>(work: () => Promise<T>): Promise<T> {
		const run = this.queue.then(work, work);
		this.queue = run.catch(() => {});
		return run;
	}

	// ---- lifecycle -------------------------------------------------------------------------

	/**
	 * Starts Chromium on first use, and again if the user closed the window. A task always works
	 * in a page of its own, opened blank in the persistent context: a page left on another site
	 * (by an earlier task or by the user) is never reused.
	 */
	private async ensureContext(): Promise<BrowserContext> {
		if (!this.context) {
			this.starting ??= this.launch().finally(() => {
				this.starting = undefined;
			});
			await this.starting;
		}
		return this.context!;
	}

	private async ensure(): Promise<Page> {
		this.touch();
		const context = await this.ensureContext();
		if (!this.active || this.active.isClosed()) {
			const open = [...this.taskPages].filter((p) => !p.isClosed());
			this.active = open.at(-1);
			if (!this.active) {
				this.active = await context.newPage();
				this.fresh.add(this.active);
				this.ours.add(this.active);
				this.taskPages.add(this.active);
				this.rememberOwned(this.active);
				this.baseline = undefined;
				this.taskLastSite = undefined;
			}
		}
		return this.active;
	}

	/** The task's page if it has one: a call that only looks never makes a page. */
	private livePage(): Page | undefined {
		if (this.active && !this.active.isClosed()) return this.active;
		const open = [...this.taskPages].filter((p) => !p.isClosed());
		this.active = open.at(-1);
		return this.active;
	}

	private touch(): void {
		clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => void this.endTask(), this.options.idleMs ?? DEFAULT_IDLE_MS);
		this.idleTimer.unref();
	}

	/**
	 * Closes the task's pages (the profile and its logins stay). The next call opens a fresh blank
	 * page. With `keep`, the active page is not closed but released and given a token: the next
	 * task can `resume` it with that token, and without it the page is just a user tab. A tab the
	 * user lent to the task is let go, never closed.
	 */
	/**
	 * A new client took over this process (a reattached channel): the old task's state is let go
	 * the way end_task({keep: true}) does, and what only that task could use is cleared. Pages
	 * stay open.
	 */
	async newClient(): Promise<void> {
		await this.endTask({ keep: true });
		this.acting = false;
		await this.removeTransfers();
		this.pendingDownloads.clear();
	}

	/**
	 * Nothing of a task's files outlives it: captured downloads not yet handed out, downloads handed
	 * out and not yet read, and staged uploads. A download still being saved is thrown away when it
	 * lands (`taskEpoch`).
	 */
	private async removeTransfers(): Promise<void> {
		this.taskEpoch += 1;
		const paths = this.downloads.flatMap((d) => (d.path ? [d.path] : []));
		this.downloads = [];
		await Promise.all(paths.map((path) => rm(path, { force: true }).catch(() => {})));
		await this.transfer.removeAll();
	}

	async endTask(
		options: { keep?: boolean } = {}
	): Promise<{ closed: number; kept?: NonNullable<EndTaskResult["kept"]> }> {
		clearTimeout(this.idleTimer);
		this.launchedForTask = false;
		// A file sent to a page, or one downloaded and not yet read, leaves the machine's disk with the task.
		await this.removeTransfers();
		this.crashNotice = undefined;
		// What the task owned is forgotten with it: a later task can take back nothing of this one's.
		this.owned.clear();
		this.movedNotice = undefined;
		// A popup still being adopted is a task page that is not registered yet, and a dropped page may
		// still be closing: wait for both so the task's pages are all known and none outlives it.
		while (this.pendingPages.size > 0) await Promise.allSettled([...this.pendingPages]);
		const pages = [...this.taskPages];
		const keep = options.keep ? this.active : undefined;
		let kept: EndTaskResult["kept"];
		// A page the task made and never used (still blank) is not worth keeping: it is closed below.
		const unused = (p: Page) => this.fresh.has(p) && isBlankUrl(p.url());
		// A tab the user lent stays theirs and stays lent to this conversation, but only on the origin
		// it was lent on (fixed when they approved it, never read back from where it is now), and
		// for at most the lend cap. Otherwise it is released with no token.
		const info = keep ? this.lentInfo.get(keep) : undefined;
		const capEnd = info ? info.since + (this.options.lentMaxMs ?? LENT_MAX_MS) : 0;
		const lendable =
			!!keep &&
			!!info &&
			info.origin !== "" &&
			originOfUrl(keep.url()) === info.origin &&
			Date.now() < capEnd;
		const adoptedKeep = !!keep && this.adopted.has(keep);
		if (
			keep &&
			!keep.isClosed() &&
			this.taskPages.has(keep) &&
			!unused(keep) &&
			(!adoptedKeep || lendable)
		) {
			this.purgeKept();
			const token = randomBytes(18).toString("base64url");
			const title = clean(await safeTitle(keep), 300);
			const url = keep.url();
			const lent = adoptedKeep && info ? info : undefined;
			this.kept.set(token, {
				page: keep,
				url,
				title,
				expires: lent
					? Math.min(Date.now() + (this.options.lentTtlMs ?? LENT_TTL_MS), capEnd)
					: Date.now() + (this.options.keptTtlMs ?? KEPT_TTL_MS),
				...(lent ? { lent } : {}),
			});
			kept = {
				token,
				id: this.tabId(keep),
				title,
				url: clean(lent ? stripUserUrl(url) : url, 2000),
				...(lent ? { lent: true, origin: lent.origin } : {}),
			};
		}
		this.taskPages.clear();
		this.active = undefined;
		this.baseline = undefined;
		this.notes = [];
		// A tab the user lent, and the page being kept, are let go (never closed); a lent one
		// that was not kept is simply released.
		const own = pages.filter((p) => !this.adopted.has(p) && p !== (kept ? keep : undefined));
		this.adopted.clear();
		await Promise.all(own.map((p) => closeQuickly(p)));
		return { closed: own.length, ...(kept ? { kept } : {}) };
	}

	/** Forgets kept pages whose token has expired or whose page is gone (they stay open if open). */
	private purgeKept(): void {
		const now = Date.now();
		for (const [token, entry] of this.kept) {
			if (entry.expires <= now || entry.page.isClosed()) this.kept.delete(token);
		}
	}

	/**
	 * Makes a page kept by an earlier task the active page again, with no grant: the token is the
	 * proof that it was the task's own. Without it the page counts as a user tab (`use_tab`).
	 */
	async resume(token: string): Promise<ResumeResult | ResumeRefused> {
		await this.ensureContext();
		this.purgeKept();
		const entry = this.kept.get(token);
		if (!entry) {
			throw new ToolError(
				"That token does not name a kept page (it expired, was used, or the page was closed)."
			);
		}
		// The token is spent either way: a refused page is just one of the user's tabs from now on.
		this.kept.delete(token);
		const page = entry.page;
		const url = page.url();
		// A lent tab on a site the deny list now covers is refused before anything about it is said.
		if (entry.lent && this.denied(url)) {
			return { refused: "page_changed", title: "", url: "" };
		}
		const title = clean(await safeTitle(page), 300);
		// A lent tab may move around its origin (a multi-step form); a page the task left may not move.
		// An empty origin (blank, data, file) never matches.
		const moved0 = entry.lent
			? entry.lent.origin === "" || originOfUrl(url) !== entry.lent.origin
			: urlWithoutFragment(url) !== urlWithoutFragment(entry.url);
		if (moved0) {
			// Someone moved it since: it is no longer the page the task left, so it is not the task's
			// to take back without asking (use_tab) or starting afresh.
			return { refused: "page_changed", title, url: clean(stripUserUrl(url), 2000) };
		}
		this.taskPages.add(page);
		if (entry.lent) {
			this.adopted.add(page);
			this.lentInfo.set(page, entry.lent);
		} else this.rememberOwned(page);
		this.active = page;
		this.baseline = undefined;
		this.touch();
		try {
			this.taskLastSite = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
		} catch {
			this.taskLastSite = undefined;
		}
		const moved = title !== entry.title;
		return {
			id: this.tabId(page),
			title,
			url: clean(entry.lent ? stripUserUrl(url) : url, 2000),
			// A lent tab's title changes as the user fills a form: only its site matters.
			changed: entry.lent ? false : moved,
			...(entry.lent ? { lent: true } : {}),
			...(moved && !entry.lent ? { was: { title: entry.title, url: clean(entry.url, 2000) } } : {}),
		};
	}

	/**
	 * Opens a page of its own, at an http(s) address or blank, with no task. The page is the
	 * user's (never a task page), and the token it is returned with resumes it, as `end_task`'s does.
	 * A site in `deny`, before or after redirects, closes the page and is refused.
	 */
	async open(
		request: { url?: string; deny?: string[] } = {}
	): Promise<NonNullable<EndTaskResult["kept"]>> {
		const context = await this.ensureContext();
		this.touch();
		if (request.deny) this.tabDeny = parseSiteList(request.deny.join("\n"));
		const raw = request.url?.trim() ?? "";
		let target: string | undefined;
		if (raw) {
			let parsed: URL;
			try {
				parsed = new URL(raw);
			} catch {
				throw new ToolError("That is not an address that can be opened.");
			}
			if (
				parsed.protocol !== "http:" &&
				parsed.protocol !== "https:" &&
				parsed.href !== "about:blank"
			) {
				throw new ToolError("Only http and https addresses can be opened (about:blank too).");
			}
			if (parsed.protocol !== "about:") {
				if (this.denied(parsed.href)) throw new ToolError("That site is not allowed.");
				target = parsed.href;
			}
		}
		// A blank tab nobody is using is reused rather than opening another one beside it: only one
		// this runtime made, or one with no opener (a tab the user opened), never a popup.
		let spare: Page | undefined;
		for (const p of context.pages()) {
			if (
				p.isClosed() ||
				!isBlankUrl(p.url()) ||
				this.taskPages.has(p) ||
				[...this.kept.values()].some((e) => e.page === p)
			)
				continue;
			if (this.ours.has(p) || (await p.opener().catch(() => p)) === null) {
				spare = p;
				break;
			}
		}
		const page = spare ?? (await context.newPage());
		this.ours.add(page);
		// A reused tab is the user's: a refusal sends it back to blank instead of closing it.
		const discard = (p: Page) =>
			spare
				? p.goto("about:blank").then(
						() => undefined,
						() => undefined
					)
				: closeQuickly(p);
		if (target) {
			try {
				await page.goto(target, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
				await this.settle(page);
			} catch (err) {
				if (!/Download is starting/i.test(String(err))) {
					await discard(page);
					throw new ToolError(`Could not load ${clean(target, 120)}: ${firstLine(err, 160)}`);
				}
			}
			if (this.denied(page.url())) {
				await discard(page);
				throw new ToolError("That site is not allowed.");
			}
		}
		this.purgeKept();
		const token = randomBytes(18).toString("base64url");
		const title = clean(await safeTitle(page), 300);
		const url = page.url();
		this.kept.set(token, {
			page,
			url,
			title,
			expires: Date.now() + (this.options.keptTtlMs ?? KEPT_TTL_MS),
		});
		// Opening the browser for the user is no task: a later task is not told it just started.
		this.launchedForTask = false;
		return { token, id: this.tabId(page), title, url: clean(stripUserUrl(url), 2000) };
	}

	private tabId(page: Page): string {
		let id = this.tabIds.get(page);
		if (!id) {
			id = `t${(this.tabSeq += 1)}`;
			this.tabIds.set(page, id);
		}
		return id;
	}

	/** The open pages of the persistent context, task pages and the user's own. */
	async tabs(
		options: { deny?: string[]; computer?: string } = {}
	): Promise<{ tabs: Tab[]; started?: boolean }> {
		await this.ensureContext();
		this.touch();
		// The sites Cerea keeps the agent out of (its deny list): remembered, so use_tab refuses them too.
		if (options.computer) this.setComputerName(options.computer);
		if (options.deny) this.tabDeny = parseSiteList(options.deny.join("\n"));
		const pages = this.context!.pages().filter((p) => !p.isClosed());
		const tabs: Tab[] = [];
		for (const page of pages.slice(0, 50)) {
			const mine = this.taskPages.has(page);
			// The start page is no one's page: the agent ignores it like a blank one.
			if (!mine && isStartUrl(page.url())) continue;
			if (!mine && this.denied(page.url())) {
				tabs.push({ id: this.tabId(page), title: "a page on a denied site", url: "", mine: false });
				continue;
			}
			tabs.push({
				id: this.tabId(page),
				title: clean(await safeTitle(page), 300),
				// The task's own pages show in full; a user's tab never shows its query or fragment.
				url: clean(mine && !this.adopted.has(page) ? page.url() : stripUserUrl(page.url()), 2000),
				mine,
			});
		}
		return { tabs, ...(this.launchedForTask ? { started: true } : {}) };
	}

	private setComputerName(name: string): void {
		const clean = name.slice(0, 80);
		if (clean === (this.computerName ?? this.options.computerName)) return;
		this.computerName = clean;
		// A start page already showing the old name is shown again.
		for (const page of this.context?.pages() ?? []) {
			if (!page.isClosed() && isStartUrl(page.url())) void page.reload().catch(() => {});
		}
	}

	private denied(url: string): boolean {
		const host = hostOf(url);
		return !!host && this.tabDeny.some((entry) => hostMatches(host, entry));
	}

	// ---- who is driving ----------------------------------------------------------------------

	private driving = false;
	private readonly drivingWaiters = new Set<() => void>();
	private controlWatch?: Watch;
	private controlHeard?: Promise<void>;

	get controlWaitMs(): number {
		return this.options.controlWaitMs ?? 25_000;
	}

	/** True while the user has taken the browser over (the desktop app's Take over). */
	get userDriving(): boolean {
		return this.driving;
	}

	setDriving(on: boolean): void {
		if (on === this.driving) return;
		this.driving = on;
		if (!on) for (const w of [...this.drivingWaiters]) w();
	}

	/**
	 * Starts listening to the desktop app (connect mode only; anything else is never taken over)
	 * and returns once the first state is known, or after 1.5 s.
	 */
	async watchDriver(): Promise<void> {
		if (!this.options.connect && !this.options.connectFile) return;
		if (!this.controlWatch) {
			let endpoint: string | undefined;
			try {
				endpoint = await this.connectEndpoint();
			} catch {
				return;
			}
			if (!endpoint) return;
			let first!: () => void;
			this.controlHeard = new Promise<void>((r) => (first = r));
			this.controlWatch = watchControl(
				endpoint,
				(mode, handBack) => {
					this.driverChanged(mode, handBack === true);
					first();
				},
				1000,
				(nonce, id) => this.heardTag(nonce, id)
			);
			if (!this.controlWatch) return;
		}
		await Promise.race([this.controlHeard, sleep(1_500)]);
	}

	/**
	 * Holds a call while the user drives, for at most `ms` (inside the caller's own timeout). True
	 * when the browser is the agent's again; false when the user still has it.
	 */
	async waitForAgent(ms: number): Promise<boolean> {
		if (!this.driving) return true;
		await new Promise<void>((resolve) => {
			const finish = () => {
				clearTimeout(timer);
				this.drivingWaiters.delete(finish);
				resolve();
			};
			const timer = setTimeout(finish, ms);
			this.drivingWaiters.add(finish);
		});
		return !this.driving;
	}

	private async connectEndpoint(): Promise<string | undefined> {
		const { connect, connectFile } = this.options;
		if (connect) return connect;
		if (!connectFile) return undefined;
		try {
			return (await readFile(connectFile, "utf8")).trim();
		} catch {
			throw new ToolError(
				"The Cerea desktop app is not running, so its browser panel is not reachable. Open the app, then try again."
			);
		}
	}

	private async launch(): Promise<void> {
		const { headless, profileDir } = this.options;
		const connect = await this.connectEndpoint();
		if (
			!connect &&
			!headless &&
			process.platform === "linux" &&
			!process.env.DISPLAY &&
			!process.env.WAYLAND_DISPLAY
		) {
			throw new ToolError(
				"The browser is set to show a window, but this computer has no display. Start the runtime with --headless."
			);
		}
		if (!connect) {
			await removeStaleDirs();
			await chmod(profileDir, 0o700).catch(() => {});
			// Before Chrome starts, never while it runs (see profile.ts).
			if (this.options.branding !== false) await applyCereaProfile(profileDir);
		}
		await this.privateDir();
		let context: BrowserContext;
		try {
			if (connect) {
				// Downloads are saved in the private folder, where they are watched and then held (no copy).
				const browser = await chromium.connectOverCDP(connect, {
					timeout: 10_000,
					artifactsDir: this.downloadDir,
					// A browser on this very machine (the desktop app's panel, over its loopback bridge) shares
					// this runtime's files: a file for an upload is named to it by path (`DOM.setFileInputFiles`,
					// which the app only accepts for the runtime's own staged copies), never sent as bytes and
					// rebuilt by script inside the page, which Playwright does for a browser it believes is
					// elsewhere, and only up to 50 MB.
					isLocal: isLoopbackEndpoint(connect),
				});
				const first = browser.contexts()[0];
				if (!first) {
					await browser.close().catch(() => {});
					throw new Error("the desktop app's browser offered no context");
				}
				this.cdpBrowser = browser;
				context = first;
				browser.on("disconnected", () => {
					if (this.cdpBrowser === browser) this.cdpBrowser = undefined;
					if (this.context === context) {
						this.context = undefined;
						this.active = undefined;
						this.baseline = undefined;
						this.taskPages.clear();
					}
				});
			} else {
				context = await chromium.launchPersistentContext(profileDir, {
					...launchOptions(this.options),
					downloadsPath: this.downloadDir,
				});
			}
		} catch (err) {
			if (connect) {
				throw new ToolError(
					"The browser panel of the Cerea desktop app is not reachable. Open the app and its Browser panel, then try again."
				);
			}
			const message = firstLine(err, 600);
			if (
				/ProcessSingleton|profile.*in use|SingletonLock|user data directory is already in use/i.test(
					message
				)
			) {
				throw new ToolError(
					`The browser profile ${profileDir} is already open in another browser. Close it, or stop the other runtime that uses it.`
				);
			}
			if (/Executable doesn't exist|playwright install/i.test(message)) {
				throw new ToolError(
					"The browser is not installed for this runtime. Run `galopin browser setup` on the computer."
				);
			}
			if (/sandbox/i.test(message) && !this.options.noSandbox) {
				throw new ToolError(
					"Chromium's sandbox does not work on this computer. Run `galopin browser setup` again to check, or start the runtime with --no-sandbox."
				);
			}
			throw new ToolError(`The browser could not start: ${message}`);
		}
		this.launchedForTask = true;
		context.setDefaultTimeout(ACTION_TIMEOUT_MS);
		context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
		// A page cannot take the browser to a local file or an internal page; only http(s) and blank.
		await context.route(
			(url) => !/^(https?|about|blob|data|ws|wss):$/.test(url.protocol),
			(route) => route.abort("blockedbyclient")
		);
		// The start page: answered here, with no network (registered last, so it runs first), and only
		// as a page's own top-level navigation: a page's fetch or iframe gets what a real `.invalid`
		// name gives, so a site cannot tell this is the Cerea browser by asking for it.
		await context.route(
			(url) => url.href === START_URL,
			(route) => {
				const request = route.request();
				let topLevel = false;
				try {
					topLevel = request.isNavigationRequest() && request.frame().parentFrame() === null;
				} catch {
					// a request with no frame (a worker's) is not a navigation
				}
				if (!topLevel) return void route.abort("namenotresolved").catch(() => {});
				void route
					.fulfill({
						status: 200,
						contentType: "text/html; charset=utf-8",
						body: startPageHtml(this.computerName ?? this.options.computerName ?? hostname()),
					})
					.catch(() => {});
			}
		);
		context.on("page", (page) => {
			this.hook(page);
			this.track(this.adopt(page));
		});
		for (const page of context.pages()) {
			this.hook(page);
			this.ours.add(page);
			// The first tab of a fresh window shows the Cerea start page instead of a blank one.
			if (
				this.options.branding !== false &&
				/^(about:blank|chrome:\/\/newtab\/?)$/.test(page.url())
			) {
				void page.goto(START_URL, { waitUntil: "commit", timeout: 5000 }).catch(() => {});
			}
		}
		// Requests in flight per page, so a settle can wait for a slow single-page app to finish.
		const track = (request: Request, delta: 1 | -1) => {
			try {
				if (["websocket", "eventsource", "media"].includes(request.resourceType())) return;
				const page = request.frame().page();
				if (!page) return;
				const now = this.inflight.get(page) ?? { open: 0, last: Date.now() };
				this.inflight.set(page, { open: Math.max(0, now.open + delta), last: Date.now() });
			} catch {
				// A request of a worker has no page: nothing to wait for.
			}
		};
		context.on("request", (request) => track(request, 1));
		context.on("requestfinished", (request) => track(request, -1));
		context.on("requestfailed", (request) => track(request, -1));
		context.on("response", (response) => {
			const headers = response.headers();
			const type = headers["content-type"];
			if (!type) return;
			if (this.contentTypes.size > 200) this.contentTypes.clear();
			const length = Number(headers["content-length"]);
			this.contentTypes.set(response.url(), {
				type: type.split(";")[0].trim().toLowerCase(),
				...(Number.isFinite(length) ? { length } : {}),
			});
		});
		context.on("close", () => {
			if (this.context === context) {
				this.context = undefined;
				this.active = undefined;
				this.baseline = undefined;
				this.taskPages.clear();
			}
		});
		this.context = context;
	}

	private hook(page: Page): void {
		this.navSeq.set(page, 0);
		page.on("framenavigated", (frame) => {
			if (frame !== page.mainFrame()) return;
			this.navSeq.set(page, (this.navSeq.get(page) ?? 0) + 1);
			if (this.taskPages.has(page)) {
				const id = this.panelIds.get(page);
				if (id) this.owned.moved(id, frame.url());
				try {
					const u = new URL(frame.url());
					if (u.protocol === "http:" || u.protocol === "https:") {
						this.taskLastSite = u.hostname.toLowerCase().replace(/\.$/, "");
					}
				} catch {
					// not a URL: nothing to remember
				}
			}
		});
		page.on("dialog", (dialog) => {
			if (this.notes.length < 5) {
				this.notes.push(`a ${dialog.type()} dialog was dismissed: ${clean(dialog.message(), 120)}`);
			}
			void dialog.dismiss().catch(() => {});
		});
		// The status of the page's own response, for `blocked` (a 403 or 429 on the main document).
		page.on("response", (response) => {
			try {
				if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
					this.mainResponse.set(page, { url: response.url(), status: response.status() });
				}
			} catch {
				// a response of a page that is going away
			}
		});
		page.on("download", (download) => {
			const work = this.capture(download).catch((e) => {
				if (process.env.CEREA_DEBUG) console.error("capture failed", e);
			});
			this.pendingDownloads.add(work);
			void work.finally(() => this.pendingDownloads.delete(work));
		});
		// A task page whose renderer died (the desktop panel says so with `Inspector.targetCrashed`, as
		// Chromium does) is dropped and reported once, to the task's next command, instead of being
		// swapped for a blank page without a word. A tab the user lent is released, not closed.
		page.on("crash", () => {
			if (!this.taskPages.has(page)) return;
			this.crashNotice = urlWithoutFragment(stripUserUrl(page.url()));
			if (this.cdpBrowser) {
				// The desktop panel's tab is the user's to reload (its Reload button keeps the address):
				// the task lets go of it and never closes it.
				this.forgetOwned(page);
				this.taskPages.delete(page);
				this.adopted.delete(page);
				if (this.active === page) this.active = undefined;
				this.baseline = undefined;
			} else this.taintPage(page);
		});
		page.on("close", () => {
			this.taskPages.delete(page);
			if (this.active === page) this.active = undefined;
		});
	}

	private crashNotice?: string;
	/** The tabs the task owns, by the panel's id: what an explicit hand-back gives back (ADR 0128). */
	private readonly owned: OwnedTabs;
	private readonly panelIds = new WeakMap<Page, string>();
	private readoptSeq = -1;
	private movedNotice?: { from: string; to: string };
	private readonly mainResponse = new WeakMap<Page, { url: string; status: number }>();

	/**
	 * The error for the task's next command after its page crashed: said once, then the task can
	 * open the page again (the next call makes a fresh page, as after any closed page).
	 */
	takeCrashNotice(): string | undefined {
		const url = this.crashNotice;
		this.crashNotice = undefined;
		if (url === undefined) return undefined;
		const where = /^https?:/.test(url) ? ` (${clean(url, 200)})` : "";
		return `The page crashed${where}; reload it or open it again. Navigate to the address to open it again.`;
	}

	/**
	 * A new page belongs to the task only if a task page opened it. A tab the user opened, or one
	 * that something else made, is never adopted, used or closed. A task page's popup is kept with
	 * the task so it closes with it, and offered to the running action as the next page.
	 */
	private async adopt(page: Page): Promise<void> {
		if (await this.readopt(page)) return;
		let opener: Page | null = null;
		try {
			opener = await page.opener();
		} catch {
			return;
		}
		if (!opener || !this.taskPages.has(opener)) return;
		this.taskPages.add(page);
		if (this.acting) this.watchChooser(page);
		this.rememberOwned(page);
		if (this.acting && opener === this.active) this.popups.push(page);
	}

	// ---- taking tabs back after the user's hand-back (ADR 0128) ------------------------------

	private readonly tagWaiters = new Map<string, (id: string) => void>();

	/** The desktop app answered a page's "who are you": its panel id (see `panelId`). */
	private heardTag(nonce: string, id: string): void {
		this.tagWaiters.get(nonce)?.(id);
	}

	/**
	 * The desktop panel's own id for a page (its target id), or undefined. The page asks "who are
	 * you" by evaluating a harmless string that carries a nonce; the app sees it on the page's own
	 * session and answers on the control stream, so a page can neither see nor choose its id. Only in
	 * connect mode: nothing else is ever taken over.
	 */
	private async panelId(page: Page): Promise<string | undefined> {
		if (this.options.panelId) return this.options.panelId(page);
		if (!this.cdpBrowser || !this.controlWatch) return undefined;
		const nonce = randomBytes(9).toString("base64url");
		const answer = new Promise<string | undefined>((resolve) => {
			const timer = setTimeout(() => resolve(undefined), 2_000);
			timer.unref();
			this.tagWaiters.set(nonce, (id) => {
				clearTimeout(timer);
				resolve(id);
			});
		});
		try {
			await page.evaluate(`"cerea-whoami:${nonce}"`);
			return await answer;
		} catch {
			return undefined;
		} finally {
			this.tagWaiters.delete(nonce);
		}
	}

	/** A page the task opened (not a user's tab, not a lent one) is recorded as the task's own. */
	private rememberOwned(page: Page): void {
		if (!this.options.panelId && !this.cdpBrowser) return;
		this.track(
			this.panelId(page).then((id) => {
				if (!id || !this.taskPages.has(page) || this.adopted.has(page)) return;
				this.panelIds.set(page, id);
				this.owned.own(id, page.url());
			})
		);
	}

	private forgetOwned(page: Page): void {
		const id = this.panelIds.get(page);
		if (id) this.owned.disown(id);
	}

	/**
	 * The desktop app says who drives (`mode`), and for a change to the agent whether it was the
	 * user's own Hand back. Called from the control stream.
	 */
	driverChanged(mode: "agent" | "user", handBack = false): void {
		if (mode === "user") this.owned.tookOver();
		else if (this.driving) this.owned.handedBack(handBack);
		this.setDriving(mode === "user");
	}

	/**
	 * After an explicit hand-back every tab comes back as a new page. One that the task owned when the
	 * user took over is the task's again, with no approval: it is the same tab, only the user's own
	 * tabs (and those they opened meanwhile, or lent ones) stay theirs and still ask. If the user
	 * moved it, the next result says where it is now. Returns whether the page was taken back.
	 */
	private async readopt(page: Page): Promise<boolean> {
		if (!this.options.panelId && !this.cdpBrowser) return false;
		// The control event and the page can arrive in either order: wait briefly for the hand-back.
		if (this.driving && !(await this.waitForAgent(1_500))) return false;
		if (!this.owned.open()) return false;
		const id = await this.panelId(page);
		const claim = id ? this.owned.claim(id) : undefined;
		if (!id || !claim || page.isClosed()) return false;
		this.taskPages.add(page);
		this.ours.add(page);
		this.panelIds.set(page, id);
		this.owned.own(id, page.url());
		// The page the task was last on is the active one again.
		if (!this.active || this.active.isClosed() || claim.seq > this.readoptSeq) {
			this.active = page;
			this.readoptSeq = claim.seq;
		}
		this.baseline = undefined;
		this.touch();
		const now = page.url();
		if (urlWithoutFragment(now) !== urlWithoutFragment(claim.url)) {
			this.movedNotice = { from: claim.url, to: now };
		}
		return true;
	}

	/** Said once, to the first result after the user moved the task's page: where it was, where it is. */
	private takeMovedNotice(): string | undefined {
		const m = this.movedNotice;
		this.movedNotice = undefined;
		if (!m) return undefined;
		return `the page was moved while the user had the browser: it was ${clean(m.from, 300)}, it is now ${clean(m.to, 300)}`;
	}

	/** The runtime's private folder (0700, `cerea-browser-<pid>-*`), made when first needed. */
	private async privateDir(): Promise<string> {
		this.downloadDir ??= await mkdtemp(join(tmpdir(), `cerea-browser-${process.pid}-`));
		return this.downloadDir;
	}

	/** The most bytes of one file, as Cerea said it (the operator's setting), clamped to the hard ceiling. */
	setFileLimit(told: unknown): void {
		this.fileLimit = clampFileLimit(told);
	}

	/** One chunk of a held download (`file_read`). */
	fileRead(id: string, offset: number, length: number) {
		return this.transfer.read(id, offset, length);
	}

	/** One chunk of a staged upload (`file_write`). */
	fileWrite(request: Parameters<FileTransfer["write"]>[0], told?: unknown) {
		if (told !== undefined) this.setFileLimit(told);
		return this.transfer.write(request);
	}

	/** Captures in flight, by kind (attributed to an action or not): they count against the caps below. */
	private capturing = { attributed: 0, unattributed: 0 };

	private async capture(download: Download): Promise<void> {
		let held: "attributed" | "unattributed" | undefined;
		try {
			await this.captureOne(download, (attributed) => {
				// Checked and reserved in one step: a file is only listed once it is whole, so a count of the
				// listed ones alone lets a burst of downloads that are all still running past the cap.
				const kind = attributed ? "attributed" : "unattributed";
				const listed = this.downloads.filter((d) => (d.actionIndex !== undefined) === attributed);
				if (
					listed.length + this.capturing[kind] >=
					(attributed ? MAX_DOWNLOADS : MAX_UNATTRIBUTED)
				) {
					return false;
				}
				this.capturing[kind] += 1;
				held = kind;
				return true;
			});
		} finally {
			if (held) this.capturing[held] -= 1;
		}
	}

	private async captureOne(
		download: Download,
		reserve: (attributed: boolean) => boolean
	): Promise<void> {
		const name = safeFileName(download.suggestedFilename());
		const limit = this.fileLimit;
		const epoch = this.taskEpoch;
		const dir = await this.privateDir();
		const extension = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
		// Playwright reports no response for a download, so its announced size and type are asked
		// of the server with a HEAD (same cookies, short timeout); a server that will not say is
		// held to the byte counter below.
		const seen = this.contentTypes.get(download.url()) ?? (await this.announced(download.url()));
		const mime = seen?.type ?? MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
		const origin = this.claim(download);
		const attributed = origin.actionIndex !== undefined;
		const note = (entry: Omit<Captured, "name" | "mime">) =>
			this.downloads.push({ name, mime, ...origin, ...entry });
		if (!reserve(attributed)) {
			// Past the cap a page's own files are dropped silently: they were never going to be handed on.
			if (attributed) note({ size: 0, skipped: "too many files captured at once" });
			void download.cancel().catch(() => {});
			return;
		}
		// The announced size is checked before a byte is fetched; the real size while it streams.
		if (seen?.length !== undefined && seen.length > limit) {
			note({ size: seen.length, skipped: tooLarge(seen.length, limit) });
			void download.cancel().catch(() => {});
			return;
		}
		// Disk held for transfers is bounded too: a page cannot fill it with many files under the limit.
		if (seen?.length !== undefined && !this.transfer.hasRoom(seen.length)) {
			note({ size: seen.length, skipped: "too many files held at once" });
			void download.cancel().catch(() => {});
			return;
		}
		// The browser saves the file in the private folder under a name of its own and only reports it
		// when it is whole, so a page that never stops would never be heard of: the folder is watched
		// while the transfer runs, and a file that passes the limit (or the disk this runtime may hold,
		// or stops growing) is cancelled there and then, and deleted.
		const watched = { over: 0, room: false, stalled: false };
		let lastSize = 0;
		let lastGrowth = Date.now();
		const watch = setInterval(() => {
			if (epoch !== this.taskEpoch) return void download.cancel().catch(() => {});
			void largestFile(dir).then((size) => {
				if (size > limit) watched.over = size;
				else if (!this.transfer.hasRoom(size)) watched.room = true;
				else if (size > lastSize) {
					lastSize = size;
					lastGrowth = Date.now();
				} else if (Date.now() - lastGrowth > DOWNLOAD_STALL_MS) watched.stalled = true;
				if (watched.over || watched.room || watched.stalled) void download.cancel().catch(() => {});
			});
		}, DOWNLOAD_POLL_MS);
		let path: string | null = null;
		let failure = "";
		try {
			path = await download.path();
		} catch (err) {
			path = null;
			failure = firstLine(err, 100);
		} finally {
			clearInterval(watch);
		}
		const gone = async (skipped: string, size = 0) => {
			note({ size, skipped });
			if (path) await rm(path, { force: true });
			void download.delete().catch(() => {});
			// What the browser wrote before the cancel landed is deleted too (it removes its own partial
			// file as well, a moment later): anything in the folder over the limit is that.
			await removeLargerThan(dir, limit);
		};
		if (watched.over) return gone(tooLarge(watched.over, limit), watched.over);
		if (watched.room) return gone("too many files held at once");
		if (watched.stalled) return gone("the download failed: the server stopped sending");
		if (!path) return gone(`the download failed: ${clean(failure || "no data", 100)}`);
		const saved = await hashFile(path).catch(() => undefined);
		if (!saved) return gone("the download failed: the file could not be read");
		if (saved.size > limit) return gone(tooLarge(saved.size, limit), saved.size);
		if (!this.transfer.hasRoom(saved.size)) return gone("too many files held at once", saved.size);
		// The task ended while this was being saved: nothing of it outlives the task.
		if (epoch !== this.taskEpoch) {
			await rm(path, { force: true });
			return;
		}
		await chmod(path, 0o600).catch(() => {});
		note({ size: saved.size, path, id: newFileId(), sha256: saved.sha256 });
	}

	private async announced(url: string): Promise<{ type: string; length?: number } | undefined> {
		if (!/^https?:/i.test(url) || !this.context) return undefined;
		try {
			const head = await this.context.request.head(url, {
				timeout: 3_000,
				failOnStatusCode: false,
			});
			const headers = head.headers();
			const length = Number(headers["content-length"]);
			const type = headers["content-type"]?.split(";")[0].trim().toLowerCase();
			await head.dispose();
			if (!type && !Number.isFinite(length)) return undefined;
			return {
				type: type ?? "application/octet-stream",
				...(Number.isFinite(length) ? { length } : {}),
			};
		} catch {
			return undefined;
		}
	}

	/**
	 * The action a file belongs to, if any: only a download action (or a navigation) owns files, only
	 * the first, and a click's file must come from the link's own address. Everything else, a script
	 * or a timer or a second file, is unattributed.
	 */
	private claim(download: Download): { actionIndex?: number; grantId?: string } {
		const cur = this.current;
		if (!cur || !cur.eligible || cur.claimed) return {};
		if (!(this.acting || Date.now() < this.currentUntil)) return {};
		if (cur.href) {
			try {
				const want = new URL(cur.href).href;
				if (new URL(download.url()).href !== want) return {};
			} catch {
				return {};
			}
		}
		cur.claimed = true;
		return { actionIndex: cur.index, ...(cur.grantId ? { grantId: cur.grantId } : {}) };
	}

	async close(): Promise<void> {
		clearTimeout(this.idleTimer);
		this.controlWatch?.close();
		this.controlWatch = undefined;
		this.setDriving(false);
		this.taskPages.clear();
		const context = this.context;
		const cdp = this.cdpBrowser;
		this.context = undefined;
		this.cdpBrowser = undefined;
		this.active = undefined;
		// A browser that something else owns is only disconnected from, never closed.
		if (cdp) await Promise.race([cdp.close().catch(() => {}), sleep(5_000)]);
		else if (context) await Promise.race([context.close().catch(() => {}), sleep(5_000)]);
		if (this.downloadDir)
			await rm(this.downloadDir, { recursive: true, force: true }).catch(() => {});
		this.downloadDir = undefined;
	}

	/** Extension point for phase 2: run something against the active page (a CDP session, say). */
	async withPage<T>(fn: (page: Page, context: BrowserContext) => Promise<T>): Promise<T> {
		const page = await this.ensure();
		return fn(page, this.context!);
	}

	// ---- snapshot --------------------------------------------------------------------------

	private async model(page: Page): Promise<AriaNode[]> {
		try {
			const json = await page.ariaSnapshotJSON({ mode: "ai", boxes: true, timeout: 10_000 });
			return json as unknown as AriaNode[];
		} catch (err) {
			throw new ToolError(`The page could not be read: ${firstLine(err)}`);
		}
	}

	/**
	 * The aria tree plus the inline click targets it leaves out (see `clickables.ts`), and the
	 * registry that lets a `c<N>` ref be checked at act time.
	 */
	private async modelWithClickables(page: Page): Promise<AriaNode[]> {
		const roots = await this.model(page);
		const found = await page.evaluate(collectClickables, undefined).then(
			(x) => x as ClickableInfo[],
			() => [] as ClickableInfo[]
		);
		this.clickables = { page, items: placeClickables(roots, found, isInteractive) };
		return roots;
	}

	/** The DOM facts for each ref; a ref whose facts could not be read is in `failed`. */
	private async fetchMeta(
		page: Page,
		refs: string[]
	): Promise<{ meta: Map<string, DomMeta>; failed: Set<string> }> {
		const meta = new Map<string, DomMeta>();
		const failed = new Set<string>();
		let next = 0;
		const worker = async () => {
			while (next < refs.length) {
				const ref = refs[next++];
				// A clickable (`c<N>`) is a plain element with no control facts: nothing to read.
				if (CLICKABLE_REF.test(ref)) {
					meta.set(ref, {});
					continue;
				}
				try {
					meta.set(
						ref,
						await page.getByRef(ref).evaluate(pageMeta, undefined, { timeout: META_TIMEOUT_MS })
					);
				} catch {
					// Gone, detached or a busy page: its facts are unknown, and unknown fails closed.
					failed.add(ref);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(12, refs.length) }, worker));
		return { meta, failed };
	}

	private async build(page: Page): Promise<Built> {
		const url = page.url();
		const title = clean(await safeTitle(page), 300);
		const roots = await this.model(page);
		// Inline click targets with no role are not in the snapshot: read them from the DOM.
		const found = await page.evaluate(collectClickables, undefined).then(
			(x) => x as ClickableInfo[],
			() => [] as ClickableInfo[]
		);
		this.clickables = { page, items: placeClickables(roots, found, isInteractive) };
		const { children, collapsed } = collapse(roots);
		const max = this.options.maxSnapshotChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;

		// Lay out without metadata to learn which controls survive the size cut, fetch their facts,
		// then lay out again with them.
		const first = fit(layout(children, { currentUrl: url, meta: new Map() }), max);
		const refs = first.lines.flatMap((l) => l.controls.map((c) => c.ref!));
		const { meta, failed } = await this.fetchMeta(page, refs);
		const ctx = { currentUrl: url, meta, unknown: failed };
		const fitted = fit(layout(children, ctx), max);

		const entries = new Map<string, Entry>();
		const textLines: string[] = [];
		for (const line of fitted.lines) {
			if (line.controls.length > 0) {
				for (const node of line.controls) {
					entries.set(node.ref!, { line: line.text, element: toElement(node, ctx) });
				}
			} else if (line.text.startsWith("text ")) {
				textLines.push(line.text);
			}
		}
		const tabs = [...this.taskPages].filter((p) => !p.isClosed()).length || 1;
		const header = [
			`url: ${this.adopted.has(page) ? stripUserUrl(url) : url}`,
			`title: ${JSON.stringify(title)}`,
			...(tabs > 1 ? [`tabs: ${tabs}`] : []),
		];
		const challenge = await this.detectChallenge(page);
		if (challenge) {
			header.push(
				`challenge: ${challenge.kind} (a human-verification step: the user solves it; never click it)`
			);
		}
		const moved = this.takeMovedNotice();
		if (moved) header.push(`moved: ${moved}`);
		const blocked = await this.detectBlocked(page);
		if (blocked) header.push(blockedLine(blocked));
		const snapshot: Snapshot = {
			url,
			title,
			...(challenge ? { challenge } : {}),
			...(blocked ? { blocked } : {}),
			text: render(fitted, header),
			elements: [...entries.values()].map((e) => e.element),
			...(collapsed > 0 ? { collapsed } : {}),
		};
		return { snapshot, entries, textLines };
	}

	/** reCAPTCHA, hCaptcha, Turnstile, Arkose and the "verify you are human" interstitials. */
	private async detectChallenge(page: Page): Promise<Challenge | undefined> {
		try {
			const kind = await Promise.race([
				page.evaluate(pageChallenge),
				sleep(1_500).then(() => undefined),
			]);
			return kind ? { kind } : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Whether the page refuses or degrades an anonymous automated browser (Google's unusual traffic
	 * page, a captcha frame, a Cloudflare check, an HTTP 403 or 429). Read-only: it looks, and says so.
	 */
	private async detectBlocked(page: Page): Promise<Blocked | undefined> {
		const seen = this.mainResponse.get(page);
		const status =
			seen && urlWithoutFragment(seen.url) === urlWithoutFragment(page.url())
				? seen.status
				: undefined;
		let facts: Omit<PageFacts, "status">;
		try {
			facts = (await Promise.race([
				page.evaluate(pageFacts),
				sleep(1_500).then(() => undefined),
			])) ?? {
				url: page.url(),
				title: "",
				frameSrcs: [],
				captchaMarker: false,
				cloudflareMarker: false,
			};
		} catch {
			facts = {
				url: page.url(),
				title: "",
				frameSrcs: [],
				captchaMarker: false,
				cloudflareMarker: false,
			};
		}
		return classifyBlocked({ ...facts, ...(status !== undefined ? { status } : {}) });
	}

	/** What a task with no page yet sees: nothing is opened just to look at it. */
	private noPage(): Snapshot {
		return {
			url: "about:blank",
			title: "",
			text: '<page-content untrusted="true">\nurl: about:blank\n(no page is open yet: navigate to an address, or use a tab of the user\'s)\n</page-content>',
			elements: [],
		};
	}

	async snapshot(): Promise<Snapshot> {
		this.touch();
		const page = this.livePage();
		if (!page || isStartUrl(page.url())) return this.noPage();
		const built = await this.build(page);
		this.baseline = {
			page,
			seq: this.navSeq.get(page) ?? 0,
			url: page.url(),
			entries: built.entries,
			textLines: built.textLines,
		};
		return built.snapshot;
	}

	async diff(): Promise<Diff> {
		this.touch();
		const page = this.livePage();
		if (!page) {
			const snapshot = this.noPage();
			return {
				url: snapshot.url,
				title: snapshot.title,
				navigated: true,
				added: [],
				changed: [],
				removed: [],
				text: snapshot.text,
				snapshot,
			};
		}
		const before = this.baseline;
		if (
			!before ||
			before.page !== page ||
			before.seq !== (this.navSeq.get(page) ?? 0) ||
			before.url !== page.url()
		) {
			const snapshot = await this.snapshot();
			return {
				url: snapshot.url,
				title: snapshot.title,
				...(snapshot.challenge ? { challenge: snapshot.challenge } : {}),
				...(snapshot.blocked ? { blocked: snapshot.blocked } : {}),
				navigated: true,
				added: [],
				changed: [],
				removed: [],
				text: snapshot.text,
				snapshot,
			};
		}
		const now = await this.build(page);
		const added: SnapshotElement[] = [];
		const changed: SnapshotElement[] = [];
		const removed: string[] = [];
		const lines: string[] = [];
		for (const [ref, entry] of now.entries) {
			const old = before.entries.get(ref);
			if (!old) {
				added.push(entry.element);
				lines.push(`+ ${entry.line}`);
			} else if (old.line !== entry.line) {
				changed.push(entry.element);
				lines.push(`~ ${entry.line}`);
			}
		}
		for (const ref of before.entries.keys()) {
			if (!now.entries.has(ref)) {
				removed.push(ref);
				lines.push(`- [${ref}]`);
			}
		}
		const counts = new Map<string, number>();
		for (const t of before.textLines) counts.set(t, (counts.get(t) ?? 0) + 1);
		const addedText: string[] = [];
		for (const t of now.textLines) {
			const n = counts.get(t) ?? 0;
			if (n > 0) counts.set(t, n - 1);
			else addedText.push(t);
		}
		const removedText = [...counts].flatMap(([t, n]) => Array.from({ length: n }, () => t));
		for (const t of addedText.slice(0, 20)) lines.push(`+ ${t}`);
		for (const t of removedText.slice(0, 20)) lines.push(`- ${t}`);
		const more =
			addedText.length +
			removedText.length -
			Math.min(addedText.length, 20) -
			Math.min(removedText.length, 20);
		if (more > 0) lines.push(`… and ${more} more text changes`);
		this.baseline = { ...before, entries: now.entries, textLines: now.textLines };
		const { url, title } = now.snapshot;
		const challenge = now.snapshot.challenge;
		const blocked = now.snapshot.blocked;
		return {
			url,
			title,
			...(challenge ? { challenge } : {}),
			...(blocked ? { blocked } : {}),
			navigated: false,
			added,
			changed,
			removed,
			text: [
				`<page-content untrusted="true">`,
				`url: ${this.adopted.has(page) ? stripUserUrl(url) : url} (same page)`,
				`title: ${JSON.stringify(title)}`,
				...(blocked ? [blockedLine(blocked)] : []),
				...(lines.length > 0 ? lines : ["(no change)"]),
				`</page-content>`,
			].join("\n"),
		};
	}

	// ---- uploads ---------------------------------------------------------------------------

	/**
	 * The page's own file chooser is intercepted only while an `act` runs. Playwright turns the
	 * browser's interception on with the first `filechooser` listener and off with the last one, so
	 * between actions (and while the user drives, when the app releases the debugger anyway) the
	 * user's click on a file field opens the normal native chooser.
	 */
	private readonly onFileChooser = (): void => {
		// Nothing is chosen for a page that asked on its own: the action is reported as failed.
		if (!this.uploading) this.chooserOpened = true;
	};

	private watchChooser(page: Page): void {
		if (this.chooserPages.has(page)) return;
		this.chooserPages.add(page);
		page.on("filechooser", this.onFileChooser);
	}

	private watchChoosers(): void {
		for (const page of this.taskPages) if (!page.isClosed()) this.watchChooser(page);
	}

	private unwatchChoosers(): void {
		for (const page of this.chooserPages) page.off("filechooser", this.onFileChooser);
		this.chooserPages.clear();
	}

	/**
	 * What Cerea sent must be what the approval named: a refusal sentence, or undefined when it is.
	 * A staged file (`fileId`) is hashed again from the disk here; the older inline bytes are hashed
	 * from the message. Either way it happens before the approval is looked at, so a refused upload
	 * spends nothing.
	 */
	private async uploadProblem(
		action: Extract<BrowserAction, { type: "upload" }>
	): Promise<string | undefined> {
		const attach = action.attach;
		if (attach?.fileId) {
			if (attach.size > this.fileLimit) {
				return `Not sent: ${tooLarge(attach.size, this.fileLimit)}.`;
			}
			const used = await this.transfer.use(attach.fileId, {
				name: attach.name,
				size: attach.size,
				sha256: attach.sha256,
			});
			return "problem" in used ? used.problem : undefined;
		}
		if (!attach?.base64) return "No file came with the upload action; nothing was chosen.";
		if (attach.size > MAX_INLINE_UPLOAD_BYTES) {
			return `The file is larger than ${MAX_INLINE_UPLOAD_BYTES} bytes, the most one inline upload can carry.`;
		}
		const bytes = Buffer.from(attach.base64, "base64");
		if (bytes.byteLength !== attach.size)
			return "The file does not match its size; nothing was chosen.";
		if (createHash("sha256").update(bytes).digest("hex") !== attach.sha256) {
			return "The file does not match the one that was approved; nothing was chosen.";
		}
		return undefined;
	}

	/**
	 * The path of the file an approved upload puts into the page: the staged file, hashed once more
	 * right before it is used, or (an older Cerea) a copy of the inline bytes in a folder of its
	 * own, under the file's own name (that name is what the page's form sends). The page reads the
	 * file when it submits, which can be in a later action, so it stays until the task ends (or,
	 * failing that, a few minutes).
	 */
	private async uploadPath(attach: UploadAttachment): Promise<string> {
		if (attach.fileId) {
			const used = await this.transfer.use(attach.fileId, {
				name: attach.name,
				size: attach.size,
				sha256: attach.sha256,
			});
			if ("problem" in used) throw new ToolError(used.problem);
			return used.path;
		}
		return this.transfer.stageBytes(attach.name, Buffer.from(attach.base64!, "base64"));
	}

	// ---- act -------------------------------------------------------------------------------

	/** The element a ref names right now, as Cerea would have it in its snapshot. */
	private async lookup(
		page: Page,
		ref: string
	): Promise<{ element: SnapshotElement; challenge: boolean }> {
		if (CLICKABLE_REF.test(ref)) {
			const entry = await this.clickableEntry(page, ref);
			return { element: { ref, role: "clickable", name: entry.text }, challenge: false };
		}
		const node = findNode(await this.model(page), ref);
		if (!node) {
			throw new ToolError(
				`No element with ref ${ref} on this page. Refs reset when the page navigates: take a new snapshot.`
			);
		}
		const { meta, failed } = await this.fetchMeta(page, [ref]);
		return {
			element: toElement(node, { currentUrl: page.url(), meta, unknown: failed }),
			challenge: meta.get(ref)?.challenge === true,
		};
	}

	/**
	 * The clickable behind a `c<N>` ref, checked against what the snapshot showed: a page that has
	 * changed since (the element moved or went away) is a stale ref, never a click on something else.
	 */
	private async clickableEntry(page: Page, ref: string): Promise<{ text: string; index: number }> {
		const stale = () =>
			new ToolError(
				`The clickable ${ref} is not on this page any more. Refs reset when the page changes: take a new snapshot.`
			);
		const known = this.clickables?.page === page ? this.clickables.items : [];
		const entry = known.find((x) => x.ref === ref);
		if (!entry) throw stale();
		const index = Number(ref.slice(1)) - 1;
		const now = await page
			.evaluate(collectClickables, undefined)
			.catch(() => [] as ClickableInfo[]);
		if (!Array.isArray(now) || now[index]?.text !== entry.text) throw stale();
		return { text: entry.text, index };
	}

	async act(actions: BrowserAction[], approvals: ApprovalGrant[] | undefined): Promise<ActResult> {
		await this.ensureContext();
		this.touch();
		const results: ActionResult[] = [];
		const downloadsBefore = this.downloads.length;
		this.notes = [];
		this.foreignTabs = [];
		this.popups = [];
		this.chooserOpened = false;
		this.acting = true;
		this.openedDuringAct = undefined;
		this.watchChoosers();
		try {
			// A person does not fire a second batch the instant the first ends.
			if (this.lastActEnd > 0) await this.pause(Date.now() - this.lastActEnd);
			for (let index = 0; index < actions.length; index += 1) {
				const action = actions[index];
				if (index > 0) await this.pause(0);
				// No page is made for use_tab: a page is made lazily, by the first action that needs one.
				const budget = await this.withBudget(this.runOne(action, index, approvals));
				let result = budget.result;
				if (budget.timedOut) {
					// The action is still running in a page we no longer trust: drop the page, so
					// nothing it was doing can finish later or leak into the next call.
					const stuck = this.livePage();
					if (stuck) this.taintPage(stuck);
					result = { ...result, error: `${result.error}; the page was closed` };
				}
				if (result.ok && this.chooserOpened) {
					this.chooserOpened = false;
					result = {
						ok: false,
						error:
							"The page asked for a file to upload; nothing was chosen. To send a file of the conversation, use the upload action on that control.",
					};
				}
				results.push(result);
				if (!result.ok) break;
			}
		} finally {
			this.acting = false;
			this.unwatchChoosers();
			await Promise.race([Promise.allSettled([...this.pendingDownloads]), sleep(15_000)]);
			this.currentUntil = Date.now() + 1000;
			this.lastActEnd = Date.now();
		}
		// A page that no longer answers (a script stuck in a loop) is dropped: the next call opens a fresh one.
		const live = this.active;
		// A stale ref is the model's mistake, not a sign of a stuck page, and a heavy page can be
		// slow to answer for a while: a page is dropped only when it stays silent for PROBE_MS, and
		// never for a failure that says the page answered ("No element with ref").
		const stuckSuspect = results.some(
			(x) => !x.ok && !x.refused && !/^No element with ref /.test(x.error ?? "")
		);
		if (live && !live.isClosed() && stuckSuspect) {
			const answered = await Promise.race([
				live
					.evaluate(() => 1)
					.then(
						() => true,
						() => true
					),
				sleep(this.options.probeMs ?? PROBE_MS).then(() => false),
			]);
			if (!answered) {
				this.taintPage(live);
				const last = results.at(-1)!;
				last.error = clean(
					`${last.error ?? "failed"}; the page stopped responding and was closed`,
					1000
				);
			}
		}
		await this.settlePopups();
		if (this.openedDuringAct) {
			const done = results.findLast((x) => x.ok);
			if (done) done.outcome = clean(`${done.outcome ?? "done"}; opened a new tab, now on it`, 300);
		}
		const page = this.livePage();
		const last = results.at(-1);
		const movedNote = this.takeMovedNotice();
		if (movedNote) this.notes.push(movedNote);
		for (const host of this.foreignTabs) {
			this.notes.push(
				`a new tab opened on ${host}; it was not switched to (that would leave the site) and stays with the task`
			);
		}
		if (last && this.notes.length > 0) {
			const said = this.notes.join("; ");
			if (last.ok) last.outcome = clean(`${last.outcome ?? "done"}; ${said}`, 300);
			else last.error = clean(`${last.error ?? "failed"}; ${said}`, 1000);
		}
		// Each file says which action of this batch made it and the grant it ran under: Cerea keeps
		// only files an approved download action produced.
		const downloads = this.downloads.slice(downloadsBefore).flatMap((d) =>
			d.actionIndex === undefined
				? []
				: [
						{
							name: d.name,
							mime: d.mime,
							actionIndex: d.actionIndex,
							...(d.grantId ? { grantId: d.grantId } : {}),
						},
					]
		);
		return {
			results,
			url: page ? page.url() : "about:blank",
			title: page ? clean(await safeTitle(page), 300) : "",
			...(downloads.length > 0 ? { downloads } : {}),
		};
	}

	/** A small random pause (when pacing is on), less what has already passed. */
	private async pause(elapsedMs: number): Promise<void> {
		const pace = this.options.pace;
		if (!pace || pace.maxMs <= 0) return;
		const wanted = pace.minMs + Math.random() * Math.max(0, pace.maxMs - pace.minMs);
		if (wanted > elapsedMs) await sleep(wanted - elapsedMs);
	}

	/** An action never hangs the batch: past the budget it fails and `act` returns. */
	private withBudget(
		work: Promise<ActionResult>
	): Promise<{ result: ActionResult; timedOut: boolean }> {
		let timer: NodeJS.Timeout;
		const timeout = new Promise<{ result: ActionResult; timedOut: boolean }>((ok) => {
			timer = setTimeout(
				() =>
					ok({
						result: {
							ok: false,
							error: "The action did not finish in time (30 s). The page may be stuck.",
						},
						timedOut: true,
					}),
				this.options.actionBudgetMs ?? ACTION_BUDGET_MS
			);
		});
		return Promise.race([work.then((result) => ({ result, timedOut: false })), timeout]).finally(
			() => clearTimeout(timer)
		);
	}

	private taintPage(page: Page): void {
		this.forgetOwned(page);
		this.taskPages.delete(page);
		if (this.active === page) this.active = undefined;
		this.baseline = undefined;
		if (this.adopted.delete(page)) return;
		this.track(closeQuickly(page));
	}

	private track(work: Promise<unknown>): void {
		const entry = work.catch(() => {}).finally(() => this.pendingPages.delete(entry));
		this.pendingPages.add(entry);
	}

	private async runOne(
		action: BrowserAction,
		index: number,
		approvals: ApprovalGrant[] | undefined
	): Promise<ActionResult> {
		try {
			if (action.type === "use_tab") return await this.useTab(action.tab, index, approvals);
			if (action.type === "press" && normalizeKey(action.key).kind === "clipboard") {
				// Never sent, whatever the grant: the clipboard is the user's own.
				return { ok: false, error: CLIPBOARD_REFUSAL };
			}
			const page = await this.ensure();
			if (action.type === "press" && !action.ref) {
				// Keys go to whatever has focus: if that is a human-verification widget, it is the user's.
				const inside = await Promise.race([
					page.evaluate(focusInChallenge).catch(() => false),
					sleep(1_500).then(() => false),
				]);
				if (inside) {
					return {
						ok: false,
						refused: "challenge",
						code: "refused",
						reason: "challenge",
						error:
							"Focus is in a human-verification step (a CAPTCHA or bot check). The user has to solve it; keys are not sent there.",
					};
				}
			}
			// What the action touches, read from the page now, not from an earlier snapshot.
			let element: SnapshotElement | undefined;
			const ref = "ref" in action ? action.ref : undefined;
			if (ref) {
				const found = await this.lookup(page, ref);
				element = found.element;
				if (found.challenge) {
					// A human-verification widget is the user's to solve: no grant can cover it.
					return {
						ok: false,
						refused: "challenge",
						code: "refused",
						reason: "challenge",
						error:
							"That is a human-verification step (a CAPTCHA or bot check). The user has to solve it; it is never clicked or filled by the agent.",
					};
				}
			}
			const ctx: ClassifyContext = {
				element,
				currentUrl: page.url(),
				lastSite: this.taskLastSite,
				// Mirrors Cerea's "first navigation from the blank start page": the runtime knows only
				// that the task has not been on any site yet, which is the same moment.
				firstNavigation: this.taskLastSite === undefined,
			};

			if (action.type === "navigate") {
				const target = (() => {
					try {
						return new URL(action.url, page.url());
					} catch {
						return undefined;
					}
				})();
				const ok =
					target &&
					(target.protocol === "http:" ||
						target.protocol === "https:" ||
						target.href === "about:blank");
				if (!ok) {
					return {
						ok: false,
						refused: "scheme_refused",
						code: "refused",
						reason: "scheme",
						error:
							"Only http and https addresses can be opened (about:blank too), whatever the approval.",
					};
				}
			}

			// A link whose target is not a web address is refused whatever the grant.
			if (action.type === "click" && element?.href && !isInertScriptHref(element.href)) {
				const target = (() => {
					try {
						return new URL(element.href, page.url());
					} catch {
						return undefined;
					}
				})();
				if (
					target &&
					target.protocol !== "http:" &&
					target.protocol !== "https:" &&
					target.href !== "about:blank"
				) {
					return {
						ok: false,
						refused: "scheme_refused",
						code: "refused",
						reason: "scheme",
						error: "That link does not lead to a web address, and is never opened.",
					};
				}
			}
			if (action.type === "upload") {
				// The bytes are checked against the digest before the approval is looked at, let alone spent.
				const problem = await this.uploadProblem(action);
				if (problem) return { ok: false, error: problem };
			}
			const classified = classifyAction(action, ctx);
			// An element whose facts could not be read is judged as a commit: unknown fails closed.
			const klass = element?.metaUnknown ? "commit" : classified.class;
			const grant = approvals?.find((g) => g.index === index);
			if (klass === "commit") {
				const refusal = await this.checkApproval(actionDigest(action, ctx), grant);
				if (refusal) return refusal;
				// Spent before it runs: an approval that ran once (or half ran) is never run again.
				this.spend(grant!);
			}
			let href: string | undefined;
			if (action.type === "click" && element?.href) {
				try {
					href = new URL(element.href, page.url()).href;
				} catch {
					// No address to match: the file cannot be attributed.
				}
			}
			this.current = {
				index,
				grantId: grant?.id,
				eligible:
					action.type === "navigate" ||
					(klass === "commit" &&
						classified.class === "commit" &&
						classified.reason === "download" &&
						!(element?.href && !href)),
				href,
				claimed: false,
			};
			const before = page.url();
			let outcome = await this.perform(page, action);
			if (action.type !== "navigate" && page.url() !== before && !page.isClosed()) {
				outcome = clean(`${outcome}; the page navigated to ${clean(page.url(), 150)}`, 300);
			}
			// A tab the user lent stays lent when Cerea itself takes it to another site with an approval
			// (the leaving had its own question): the lent origin follows it. A tab the user moves by
			// themselves is never followed: `endTask` and `resume` then see an origin that differs.
			// Only the approved host counts: a redirect to anywhere else is not carried over.
			if (
				klass === "commit" &&
				classified.reason === "new-domain" &&
				classified.targetHost &&
				!page.isClosed() &&
				this.adopted.has(page)
			) {
				const info = this.lentInfo.get(page);
				const now = originOfUrl(page.url());
				let landed = "";
				try {
					landed = new URL(page.url()).hostname.toLowerCase();
				} catch {
					// Not an address: nothing to follow.
				}
				if (info && now !== "" && now !== info.origin && landed === classified.targetHost) {
					this.lentInfo.set(page, { origin: now, since: info.since });
				}
			}
			return { ok: true, outcome };
		} catch (err) {
			return { ok: false, error: err instanceof ToolError ? err.message : firstLine(err) };
		}
	}

	/**
	 * Adopts a tab the user opened as the task's active page. It is always a commit (reason
	 * `user-tab`): it needs a signed grant bound to the tab's id, address and title as `tabs()` showed
	 * them. The tab is lent, not taken: ending the task releases it and never closes it.
	 */
	private async useTab(
		tabId: string,
		index: number,
		approvals: ApprovalGrant[] | undefined
	): Promise<ActionResult> {
		const context = await this.ensureContext();
		const page = context.pages().find((p) => !p.isClosed() && this.tabIds.get(p) === tabId);
		if (!page) {
			return { ok: false, error: `No open tab ${clean(tabId, 30)}. List them with tabs().` };
		}
		if (this.taskPages.has(page)) {
			return { ok: false, error: "That tab is already part of this task." };
		}
		if (this.denied(page.url())) {
			return { ok: false, error: "That tab is on a site the user's rules keep the agent out of." };
		}
		// The digest binds the tab as `tabs()` showed it: its address without query or fragment.
		const title = clean(await safeTitle(page), 300);
		const url = stripUserUrl(page.url());
		const grant = approvals?.find((g) => g.index === index);
		const refusal = await this.checkApproval(
			actionDigest(
				{ type: "use_tab", tab: tabId },
				{ currentUrl: "", tab: { id: tabId, url, title } }
			),
			grant
		);
		if (refusal) return refusal;
		this.spend(grant!);
		this.purgeKept();
		for (const [token, entry] of this.kept) if (entry.page === page) this.kept.delete(token);
		this.taskPages.add(page);
		this.adopted.add(page);
		// The origin is pinned now, at approval: an empty one (blank, data, file) is never lent.
		this.lentInfo.set(page, { origin: originOfUrl(url), since: Date.now() });
		this.active = page;
		this.baseline = undefined;
		try {
			this.taskLastSite = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
		} catch {
			this.taskLastSite = undefined;
		}
		return { ok: true, outcome: `now using the tab "${clean(title, 80)}"` };
	}

	/**
	 * The runtime's half of ADR 0116 §4: a commit runs only with a grant that Cerea signed, that has
	 * not expired and that was issued for exactly this action as the page is now.
	 */
	private async checkApproval(
		digest: string,
		grant: ApprovalGrant | undefined
	): Promise<ActionResult | undefined> {
		if (!grant) {
			return {
				ok: false,
				refused: "approval_required",
				code: "refused_user",
				reason: "approval_required",
				error:
					"This action needs the user's approval first (it submits, spends, sends, deletes or leaves the site).",
			};
		}
		let key = readKey({ keyFile: this.options.keyFile });
		let verdict: GrantCheck = checkGrant(grant, digest, key);
		if (verdict === "no_key" && (this.options.connect || this.options.connectFile)) {
			// The desktop app writes the key file as it starts, and an approved action can reach
			// this runtime before the file exists: wait a bounded time for it, then check once more.
			const waitMs = this.options.keyFileWaitMs ?? KEY_FILE_WAIT_MS;
			const deadline = Date.now() + waitMs;
			while (Date.now() < deadline) {
				await sleep(KEY_FILE_POLL_MS);
				key = readKey({ keyFile: this.options.keyFile });
				if (key) break;
			}
			verdict = checkGrant(grant, digest, key);
		}
		if (verdict === "no_key") {
			// The desktop app runs this runtime over CDP (--connect-file) with its own key-file; the
			// app, not galopin, is what has to be told nothing is set up. The computer path is galopin's.
			return {
				ok: false,
				refused: "approval_required",
				code: "refused_user",
				reason: "no_key",
				error:
					this.options.connect || this.options.connectFile
						? "The app could not set up approvals for its browser; see the app's log."
						: "This computer's browser has no approval key yet; Cerea hands it over the first time the browser is used; if this keeps happening, restart galopin.",
			};
		}
		if (verdict === "exp_too_far") {
			return {
				ok: false,
				refused: "approval_mismatch",
				code: "refused_user",
				reason: "clock_skew",
				error:
					"The approval's expiry is too far ahead for this computer's clock: the clocks of Cerea and this computer disagree.",
			};
		}
		if (verdict === "expired") {
			return {
				ok: false,
				refused: "approval_expired",
				code: "refused_stale",
				reason: "approval_expired",
				error: "The approval has expired. Ask again.",
			};
		}
		if (verdict !== "ok") {
			const badSignature = verdict === "bad_signature";
			const why = badSignature
				? "The approval's signature is not valid."
				: "The approval does not match this action as the page is now (the page or the control changed).";
			return {
				ok: false,
				refused: "approval_mismatch",
				// A bad signature can never be cured by asking again; a digest mismatch may be a
				// page that moved under the approval, which one fresh ask can recover.
				code: badSignature ? "refused_user" : "refused_stale",
				reason: badSignature ? "bad_signature" : "approval_mismatch",
				error: why,
			};
		}
		// A user's approval is for one action. A site rule (`site:` ids) is a standing grant.
		if (!grant.id.startsWith("site:") && this.used.has(grant.id)) {
			return {
				ok: false,
				refused: "approval_mismatch",
				code: "refused_user",
				reason: "approval_spent",
				error: "This approval was already used for an earlier action.",
			};
		}
		return undefined;
	}

	private spend(grant: ApprovalGrant): void {
		if (grant.id.startsWith("site:")) return;
		this.used.add(grant.id, grant.exp);
	}

	/**
	 * A page a task page opened becomes the active page when it is on the same site as its opener.
	 * One on another site is reported and left alone: moving the task there is a decision for the
	 * user, not for a page.
	 */
	private async settlePopups(): Promise<void> {
		const popups = this.popups;
		this.popups = [];
		const opener = this.active;
		for (const popup of popups) {
			if (popup.isClosed()) continue;
			await popup.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
			let same = false;
			try {
				same =
					!!opener &&
					siteOf(new URL(popup.url()).hostname) === siteOf(new URL(opener.url()).hostname);
			} catch {
				same = popup.url() === "about:blank";
			}
			if (same && !this.openedDuringAct) {
				this.active = popup;
				this.openedDuringAct = popup;
			} else if (!same) {
				let host = popup.url();
				try {
					host = new URL(popup.url()).hostname;
				} catch {
					// Keep the raw address.
				}
				this.foreignTabs.push(clean(host, 100));
			}
		}
	}

	/**
	 * Waits for the page to settle after a navigation or a click: loaded, no request in flight and
	 * no change to the DOM for a quiet moment, with a cap so a page that never rests (a poll, a
	 * ticker) does not hold the call. A single-page app that fetches its content after a route
	 * change is therefore read, and acted on, only once it has shown it. No fixed sleep: a quick page
	 * costs one quiet window.
	 */
	private async settle(page: Page): Promise<void> {
		await page.waitForLoadState("load", { timeout: 4_000 }).catch(() => {});
		const cap = Date.now() + (this.options.settleCapMs ?? SETTLE_CAP_MS);
		while (Date.now() < cap && !page.isClosed()) {
			const before = this.inflight.get(page);
			const mutated = await page
				.evaluate(
					(quiet) =>
						new Promise<boolean>((done) => {
							let changed = false;
							const observer = new MutationObserver(() => {
								changed = true;
							});
							observer.observe(document, {
								subtree: true,
								childList: true,
								attributes: true,
								characterData: true,
							});
							setTimeout(() => {
								observer.disconnect();
								done(changed);
							}, quiet);
						}),
					SETTLE_QUIET_MS
				)
				.catch(() => true);
			const after = this.inflight.get(page);
			const busy = (after?.open ?? 0) > 0 || (after?.last ?? 0) !== (before?.last ?? 0);
			if (!mutated && !busy) return;
			if (busy && (after?.open ?? 0) > 0) await sleep(50);
		}
	}

	private target(page: Page, ref: string): Locator {
		if (CLICKABLE_REF.test(ref))
			throw new ToolError(
				`${ref} is a clickable item: only click works on it. Use a field's own ref to type.`
			);
		return page.getByRef(ref);
	}

	/**
	 * Types into an autocomplete field the way a person does: a click, the old text cleared, then
	 * each key with its own event, so the field opens its suggestions. `fill` sets the value only,
	 * and the field then shows nothing chosen. Nothing is chosen here: the agent clicks the
	 * suggestion it wants (by its ref), and the field counts only once it shows that value. Enter
	 * is never pressed in such a field, even for a submit.
	 */
	private async typeAutocomplete(
		page: Page,
		locator: Locator,
		action: { text: string; submit?: boolean }
	): Promise<string> {
		// Typed key by key, a line break would press Enter and a tab would press Tab.
		if (/[\n\r\t]/.test(action.text))
			throw new ToolError(
				"That field is typed into key by key (it offers a list), so the text cannot hold line breaks or tabs. Type one line, then choose from its list."
			);
		await locator.click({ timeout: ACTION_TIMEOUT_MS });
		// A click can move focus elsewhere (a field that hands focus on): keys then go to that
		// other element, so nothing is typed here.
		const focused = await locator
			.evaluate((el) => el === document.activeElement || el.contains(document.activeElement))
			.catch(() => false);
		if (!focused)
			return "⚠ focus moved to another element after the click, so nothing was typed. Click the field and fill it again.";
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.press("Backspace");
		await page.keyboard.type(action.text, { delay: 30 });
		await sleep(100);
		const check = await fieldCheck(locator, action.text, undefined);
		const options = page.locator("[role=listbox] [role=option]");
		const listed = await options
			.first()
			.waitFor({ state: "visible", timeout: 2_000 })
			.then(
				() => true,
				() => false
			);
		await this.settle(page);
		const count = listed ? await options.count() : 0;
		const typed = `typed ${action.text.length} characters into an autocomplete field`;
		const submit = action.submit
			? " Enter was not pressed: choose a suggestion first, then submit."
			: "";
		if (count === 0)
			return leadWith(
				check,
				`${typed}; no suggestions appeared. The field counts only once it shows a chosen value.${submit}`
			);
		return leadWith(
			check,
			`${typed}; ${count} suggestions are listed. Click the one you want: the field counts only once it shows that value.${submit}`
		);
	}

	private async perform(page: Page, action: BrowserAction): Promise<string> {
		switch (action.type) {
			case "use_tab":
				// Handled before anything else in runOne: it needs its own grant check.
				throw new ToolError("use_tab is not an action on a page.");
			case "upload": {
				const attach = action.attach!;
				const path = await this.uploadPath(attach);
				const target = this.target(page, action.ref);
				this.uploading = true;
				try {
					const isFileInput = await target.evaluate(
						(el) => el instanceof HTMLInputElement && el.type === "file"
					);
					if (isFileInput) {
						await target.setInputFiles(path, { timeout: ACTION_TIMEOUT_MS });
					} else {
						// A control that opens the page's own chooser: the chooser is answered, never shown.
						const chooser = page.waitForEvent("filechooser", { timeout: 5_000 });
						chooser.catch(() => {});
						await target.click({ timeout: ACTION_TIMEOUT_MS });
						let opened;
						try {
							opened = await chooser;
						} catch {
							throw new ToolError(
								"That control did not open a file chooser. Use the file field itself (its ref), or the button that opens it."
							);
						}
						await opened.setFiles(path, { timeout: ACTION_TIMEOUT_MS });
					}
				} finally {
					this.uploading = false;
				}
				await sleep(150);
				await this.settle(page);
				return `chose ${clean(attach.name, 80)} (${attach.size} bytes) in the file field`;
			}
			case "click": {
				if (CLICKABLE_REF.test(action.ref)) {
					const { index } = await this.clickableEntry(page, action.ref);
					const handle = await page.evaluateHandle(collectClickables, index);
					const el = handle.asElement();
					if (!el) throw new ToolError(`The clickable ${action.ref} is not on this page any more.`);
					await el.click({ timeout: ACTION_TIMEOUT_MS });
					await sleep(150);
					await this.settle(page);
					return "clicked";
				}
				const target = this.target(page, action.ref);
				// An option's combobox is found before the click, while the listbox is still open.
				const combo = await optionCombobox(target);
				await target.click({ timeout: ACTION_TIMEOUT_MS });
				await sleep(150);
				await this.settle(page);
				if (!combo) return "clicked";
				// A password's value is never put in the outcome: only that an option was chosen.
				const shown = await combo
					.evaluate((el) => {
						const control = el as HTMLInputElement;
						return { value: control.value, password: control.type === "password" };
					})
					.catch(() => null);
				await combo.dispose();
				if (shown === null) return "clicked";
				if (shown.password)
					return "clicked; an option was chosen (password field: its value is not shown)";
				return `clicked; the field now shows "${clean(shown.value, 80)}"`;
			}
			case "fill": {
				const locator = this.target(page, action.ref);
				if (await isAutocomplete(locator)) return this.typeAutocomplete(page, locator, action);
				const state = await locator
					.evaluate(
						(el) => ({
							off: (el as HTMLInputElement).disabled === true,
							readonly: (el as HTMLInputElement).readOnly === true,
						}),
						undefined,
						{ timeout: 2_000 }
					)
					.catch(() => null);
				if (state?.off) throw new ToolError("That field is disabled: it cannot be typed into.");
				if (state?.readonly)
					throw new ToolError(
						"That field is read-only: it cannot be typed into. If it is a picker, click it and choose an option from the list it opens."
					);
				const before = await readField(locator);
				await locator.fill(action.text, { timeout: ACTION_TIMEOUT_MS });
				// A field can run script on input; the page may have moved on.
				await sleep(100);
				let check = await fieldCheck(locator, action.text, before);
				// Typing what the field already shows changes nothing: a picker that shows its month
				// is not switched by typing the month's name, and the page stays as it was.
				if (check === "" && before && !before.password && before.value === action.text)
					check =
						"⚠ the field already showed exactly this text, so typing it changed nothing. To change what the page shows, choose another value from the field's list";
				if (action.submit) {
					await locator.press("Enter", { timeout: ACTION_TIMEOUT_MS });
					await this.settle(page);
					return leadWith(check, `typed ${action.text.length} characters and pressed Enter`);
				}
				await this.settle(page);
				return leadWith(check, `typed ${action.text.length} characters`);
			}
			case "select": {
				const chosen = await this.target(page, action.ref).selectOption(action.value, {
					timeout: ACTION_TIMEOUT_MS,
				});
				if (chosen.length === 0)
					throw new ToolError(`No option "${clean(action.value, 60)}" in that list.`);
				return `chose ${clean(action.value, 60)}`;
			}
			case "press": {
				if (action.ref)
					await this.target(page, action.ref).press(platformKey(action.key), {
						timeout: ACTION_TIMEOUT_MS,
					});
				else await page.keyboard.press(platformKey(action.key));
				await sleep(100);
				await this.settle(page);
				return `pressed ${clean(action.key, 32)}`;
			}
			case "scroll": {
				const direction = action.direction === "up" ? -1 : 1;
				const screens = action.amount ?? 1;
				const position = await page.evaluate(
					({ direction: d, screens: n }) => {
						const before = window.scrollY;
						window.scrollBy({ top: d * n * window.innerHeight * 0.8, behavior: "instant" });
						const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
						return {
							moved: window.scrollY !== before,
							percent: Math.round((window.scrollY / max) * 100),
						};
					},
					{ direction, screens }
				);
				await sleep(150);
				return position.moved
					? `scrolled ${action.direction} (now ${position.percent}% down the page)`
					: `already at the ${action.direction === "up" ? "top" : "bottom"} of the page`;
			}
			case "wait_for": {
				const budget = action.ms ?? 10_000;
				if (action.text) {
					try {
						await page
							.getByText(action.text)
							.first()
							.waitFor({ state: "visible", timeout: budget });
					} catch {
						throw new ToolError(
							`The text "${clean(action.text, 60)}" did not appear within ${budget} ms.`
						);
					}
					return "text appeared";
				}
				if (action.ms) {
					await sleep(action.ms);
					return `waited ${action.ms} ms`;
				}
				await this.settle(page);
				return "waited for the page to settle";
			}
			case "navigate": {
				const target = new URL(action.url, page.url()).href;
				try {
					const response = await page.goto(target, {
						waitUntil: "domcontentloaded",
						timeout: NAVIGATION_TIMEOUT_MS,
					});
					await this.settle(page);
					const status = response?.status();
					return status && status >= 400
						? `navigated (the site answered HTTP ${status})`
						: "navigated";
				} catch (err) {
					if (/Download is starting/i.test(String(err))) return "navigation started a download";
					throw new ToolError(`Could not load ${clean(target, 120)}: ${firstLine(err, 160)}`);
				}
			}
		}
	}

	// ---- extract, screenshot, download -----------------------------------------------------

	/** For the calls that read a page: no page yet is an answer, not a reason to open one. */
	private requirePage(): Page {
		this.touch();
		const page = this.livePage();
		if (!page) throw new ToolError("No page is open yet: navigate to an address first.");
		return page;
	}

	async extract(request: { ref?: string; mode?: ExtractOptions["mode"] }): Promise<ExtractResult> {
		const page = this.requirePage();
		const mode = request.mode ?? "auto";
		const options: ExtractOptions = { mode, maxRows: 500, maxItems: 200, maxText: 20_000 };
		const args = { ...options, whole: !request.ref };
		let raw: RawExtract;
		try {
			if (request.ref) {
				raw = await page.getByRef(request.ref).evaluate(pageExtract, args, { timeout: 3_000 });
			} else {
				raw = await page.locator("body").evaluate(pageExtract, args, { timeout: 5_000 });
			}
		} catch (err) {
			if (/Timeout/.test(String(err))) {
				throw new ToolError(
					request.ref
						? `No element with ref ${request.ref} on this page. Refs reset when the page navigates: take a new snapshot.`
						: "The page could not be read."
				);
			}
			throw new ToolError(`The page could not be read: ${firstLine(err)}`);
		}
		return shapeExtract(raw, options, request.ref !== undefined || mode === "text");
	}

	/** A read-only lookup by CSS selector (see `QueryResult`). */
	async query(request: { selector: string; limit?: number }): Promise<QueryResult> {
		const page = this.requirePage();
		const limit = Math.min(Math.max(request.limit ?? 20, 1), 50);
		let raw: RawQuery;
		try {
			raw = await page.evaluate(pageQuery, { selector: request.selector, limit });
		} catch (err) {
			throw new ToolError(`The page could not be queried: ${firstLine(err)}`);
		}
		if (raw.error)
			throw new ToolError(`That is not a valid CSS selector: ${clean(raw.error, 160)}`);
		const roots = await this.modelWithClickables(page);
		const matches = raw.matches.map((m) => {
			const { box, ...rest } = m;
			const refs = refsFor(roots, box);
			// The same words the snapshot uses when it cuts a value (tree.ts).
			const cut =
				rest.value !== undefined &&
				rest.valueLength !== undefined &&
				rest.valueLength > rest.value.length;
			return {
				...rest,
				...refs,
				...(cut
					? {
							valueNote: `${rest.valueLength} characters in all; ${
								refs.ref ? "extract with this ref" : "extract with the ref of the element around it"
							} reads the whole value`,
						}
					: {}),
			};
		});
		return {
			matches,
			total: raw.total,
			...(raw.total > matches.length
				? { note: `${raw.total - matches.length} more elements matched; narrow the selector.` }
				: {}),
		};
	}

	/** The viewport as an image, scaled down to `maxWidth` pixels when it is wider. */
	private async captureViewport(
		page: Page,
		type: "png" | "jpeg",
		quality: number | undefined,
		maxWidth: number | undefined
	): Promise<Buffer> {
		const size = await page
			.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
			.catch(() => undefined);
		if (maxWidth && size && size.w > maxWidth) {
			try {
				const cdp = await page.context().newCDPSession(page);
				try {
					const shot = await cdp.send("Page.captureScreenshot", {
						format: type,
						...(type === "jpeg" ? { quality: quality ?? 70 } : {}),
						clip: { x: 0, y: 0, width: size.w, height: size.h, scale: maxWidth / size.w },
					});
					return Buffer.from(shot.data, "base64");
				} finally {
					await cdp.detach().catch(() => {});
				}
			} catch {
				// Fall back to a full-size capture below.
			}
		}
		return page.screenshot({ type, timeout: 8_000, ...(quality ? { quality } : {}) });
	}

	/**
	 * The boxes of the controls the snapshot lists, from the runtime's own reading (the aria
	 * snapshot's boxes), in viewport pixels. Nothing is added to the page.
	 */
	private async markBoxes(page: Page): Promise<MarkBox[]> {
		const roots = await this.modelWithClickables(page);
		const out: MarkBox[] = [];
		const walk = (nodes: AriaChild[]) => {
			for (const n of nodes) {
				if (typeof n === "string") continue;
				if (isInteractive(n) && n.ref && n.box && out.length < MAX_MARKS)
					out.push({ ref: n.ref, box: n.box });
				if (n.children) walk(n.children);
			}
		};
		walk(roots);
		return out;
	}

	/**
	 * Set-of-marks without touching the page: boxes, a plain screenshot, the boxes again, then the
	 * labels are drawn on the picture here (`marks.ts`). A control whose box moved between the two
	 * readings (a page animating or rearranging itself) gets no label, so a label is never on
	 * something other than the control it names. Boxes off the viewport or with no area get none.
	 */
	private async markedViewport(
		page: Page,
		quality: number | undefined,
		maxWidth: number | undefined
	): Promise<Buffer> {
		const first = await this.markBoxes(page);
		const plain = await page.screenshot({
			type: "jpeg",
			quality: 90,
			scale: "css",
			timeout: 8_000,
		});
		const second = new Map((await this.markBoxes(page)).map((m) => [m.ref, m.box]));
		const same = (a: MarkBox["box"], b: MarkBox["box"] | undefined) =>
			b !== undefined &&
			Math.abs(a.x - b.x) <= 2 &&
			Math.abs(a.y - b.y) <= 2 &&
			Math.abs(a.width - b.width) <= 2 &&
			Math.abs(a.height - b.height) <= 2;
		const stable = first.filter((m) => same(m.box, second.get(m.ref)));
		const size = decodeJpeg(plain);
		const marks = stable.filter((m) => markable(m.box, size));
		return markScreenshot(plain, marks, { maxWidth, quality });
	}

	async screenshot(request: {
		ref?: string;
		format?: "png" | "jpeg";
		marks?: boolean;
		maxWidth?: number;
	}): Promise<{ mime: string; base64: string }> {
		const page = this.requirePage();
		// Marked and scaled pictures are for a model: JPEG keeps them small.
		const wanted = request.format === "jpeg" || request.marks ? "jpeg" : "png";
		try {
			const shoot = (type: "png" | "jpeg", quality?: number) =>
				request.ref
					? page.getByRef(request.ref).screenshot({
							type,
							timeout: 5_000,
							...(quality ? { quality } : {}),
						})
					: request.marks
						? this.markedViewport(page, quality, request.maxWidth)
						: this.captureViewport(page, type, quality, request.maxWidth);
			// One result must fit the link: a heavy page makes a PNG of several MB. Re-encode as
			// JPEG at falling quality (the mime says what came back) until the base64 fits.
			let type: "png" | "jpeg" = wanted;
			let buffer = await shoot(type, type === "jpeg" ? 70 : undefined);
			for (const quality of [60, 45, 30, 20, 10]) {
				if (buffer.length * (4 / 3) <= SCREENSHOT_LIMIT) break;
				type = "jpeg";
				buffer = await shoot("jpeg", quality);
			}
			if (buffer.length * (4 / 3) > SCREENSHOT_LIMIT) {
				throw new ToolError(
					"The screenshot is too large to return even at the lowest quality: take one of an element (ref) instead."
				);
			}
			return { mime: `image/${type}`, base64: buffer.toString("base64") };
		} catch (err) {
			if (err instanceof ToolError) throw err;
			if (request.ref && /Timeout/.test(String(err))) {
				throw new ToolError(
					`No element with ref ${request.ref} on this page. Refs reset when the page navigates: take a new snapshot.`
				);
			}
			throw new ToolError(`The screenshot failed: ${firstLine(err)}`);
		}
	}

	/**
	 * Files captured since the last call. Only files that an `act` action produced come back
	 * (they carry the action's index and the grant id that covered it); a file the page started on
	 * its own stays here unless `all` is set. Cerea decides what to do with the rest.
	 */
	async download(request: { all?: boolean } = {}): Promise<DownloadResult> {
		await Promise.race([Promise.allSettled([...this.pendingDownloads]), sleep(15_000)]);
		const give = this.downloads.filter((d) => request.all || d.actionIndex !== undefined);
		const files: DownloadResult["files"] = [];
		const taken = new Set<(typeof give)[number]>();
		for (const file of give) {
			const origin = {
				...(file.actionIndex !== undefined ? { actionIndex: file.actionIndex } : {}),
				...(file.grantId ? { grantId: file.grantId } : {}),
			};
			if (files.length >= MAX_DOWNLOADS) break;
			if (file.skipped || !file.path || !file.id || !file.sha256) {
				taken.add(file);
				files.push({
					name: file.name,
					mime: file.mime,
					size: file.size,
					skipped: file.skipped ?? "not captured",
					...origin,
				});
				continue;
			}
			// Only what the file is: the bytes stay here, and Cerea pulls them in chunks with `file_read`.
			taken.add(file);
			this.transfer.hold(file.id, file.path, file.size);
			files.push({
				name: file.name,
				mime: file.mime,
				size: file.size,
				id: file.id,
				sha256: file.sha256,
				...origin,
			});
		}
		this.downloads = this.downloads.filter((d) => !taken.has(d));
		return { files };
	}
}
