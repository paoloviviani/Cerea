/**
 * Cerea's approval gate in front of the managed `cerea-playwright` MCP server (ADR 0144).
 *
 * Playwright MCP has no hook before a tool runs, and its `element` parameter ("used to obtain
 * permission") is model-written text that must never decide anything. So every call to the
 * managed server passes through here, in Cerea, before `tools/call` is dispatched
 * (`toolInvocation.ts`), and is judged from two sources:
 *
 * 1. **The last snapshot** the gate saw come back as a tool result: ref → role, name, `/url`, and
 *    the page's address (the `Page URL:` line). That gives the verb rule, the rule for a
 *    form sent to another site and the deny list.
 * 2. **Element facts the snapshot lacks** (form membership, method, action host, `type=submit`,
 *    `download`, contenteditable, search): the gate asks the page itself with its own
 *    `browser_evaluate` on the same channel. Those calls never come from the model, are not
 *    gated, and never reach the transcript.
 *
 * With both, the call becomes a `BrowserAction` and `classifyAction` and `decide` (ADR 0131)
 * apply unchanged, with the administrator's site rules and the chat's ceiling. A commit asks
 * through the same approval card the `browse` tool uses, with a screenshot. A refusal is an
 * ordinary tool error the model reads and recovers from: it never stops the turn.
 *
 * Nothing here trusts the page: facts come from the DOM through `browser_evaluate`, which a page
 * that patches its own prototypes could lie to. That is the same trust the `cerea-browser`
 * runtime places in its own DOM reads, and the machine's `allowedTools` ceiling (galopin) is the
 * only runtime-side limit: this gate is Cerea's judgement, not a second check.
 */

import { m } from "#lib/paraglide/messages.js";
import { FILES_NOT_THROUGH_EXTENSION } from "./extensionCeiling";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import type { ObjectId } from "mongodb";
import { callMcpTool, type McpServerConfig } from "#lib/server/mcp/httpClient.ts";
import type { ElicitationSink } from "#lib/server/mcp/elicitation.ts";
import { localServerUrl, parseLocalServerUrl } from "#lib/server/mcp/localUrl.ts";
import type { BrowserAction, SnapshotElement } from "./contract";
import {
	actionDigest,
	classifyAction,
	navigationAddress,
	describeAction,
	isCounterPair,
	nameMeansCommit,
	normalizeKey,
	quoted,
	unquoted,
	type Classification,
	type ClassifyContext,
} from "./classifier";
import { decide, ceilingOf, type Ceiling } from "./policy";
import { hostOf, type SiteRules } from "./siteRules";
import {
	SCRIPT_CHAT_ALLOWANCE,
	SCRIPT_SCOPE_KEY,
	scopeKey,
	scopeOrigin,
	taskKey,
} from "./siteScope";
import { createElicitationApprover, type ApprovalAsk, type Approver } from "./approvals";
import type { ResolvedFile } from "#lib/server/textGeneration/mcp/fileReferences.ts";
import type { FileToStage, StagedFile } from "./stageFile";
import { PLAYWRIGHT_SERVER, isPlaywrightConfig } from "./playwrightHints";

/** The name the managed entry goes by in a machine's `mcp.json` (galopin `browser enable`). */
export { PLAYWRIGHT_SERVER, isPlaywrightConfig };

/**
 * The reasons only this gate gives. They are kept out of `classifier.ts` (the runtime and galopin
 * embed a copy of it): `decide` only compares a reason with `user-tab` and `upload`, so a reason
 * it does not know is an ordinary commit.
 */
export type GateReason = "script" | "dialog" | "drag";
type GateClassification = Omit<Classification, "reason"> & {
	reason?: Classification["reason"] | GateReason;
};
const asClassification = (c: GateClassification): Classification => c as Classification;

export function isPlaywrightServer(name: string): boolean {
	return name === PLAYWRIGHT_SERVER;
}

// ----- what the gate says about each tool -------------------------------------------------

/** Tools that only look: allowed, subject to the deny list on the page they look at. */
const READ_TOOLS: ReadonlySet<string> = new Set([
	"browser_snapshot",
	"browser_find",
	"browser_console_messages",
	"browser_network_requests",
	"browser_take_screenshot",
	"browser_wait_for",
	"browser_hover",
	"browser_resize",
	"browser_emulate_media",
]);

/**
 * Tools galopin takes out of the machine's `allowedTools`. They never reach a chat; if one does,
 * the gate refuses it too (belt and braces, in words the model can act on).
 */
const OUT_OF_CEILING: Readonly<Record<string, string>> = {
	browser_run_code_unsafe:
		"runs arbitrary code on the user's computer and is never available. Use the other browser tools.",
	browser_network_request:
		"would put the page's request headers, cookies included, into this chat and is never available.",
	browser_close:
		"closes the browser and is not available. Leave it open; the task does not need it.",
};

// ----- the per-conversation memory --------------------------------------------------------

interface CachedElement {
	ref: string;
	role: string;
	name: string;
	href?: string;
	disabled?: true;
}

interface TabInfo {
	index: number;
	current: boolean;
	title: string;
	url: string;
}

/** What the gate knows of one conversation's browser on one machine. */
export interface PlaywrightState {
	/** Refs of the latest snapshot only: Playwright resolves a ref against the latest snapshot. */
	refs: Map<string, CachedElement>;
	/** The element that has focus as far as the gate knows (a ref or selector), if any. */
	focus?: string;
	pageUrl?: string;
	/** The host of the last real site the task was on (a blank page is judged against it). */
	lastSite?: string;
	tabs: TabInfo[];
	/** Indexes of tabs this task opened with `browser_tabs new`. Everything else is the user's. */
	ownedTabs: Set<number>;
	/** A dialog the page has open, from the last result's "Modal state". */
	dialog?: { kind: string; message: string };
	/** "Allow on this site for this chat" keys given in this process (the kept store holds them across pods). */
	scopes: Set<string>;
	/** Calls to one browser run in order: facts, a card and a dispatch must not interleave. */
	tail: Promise<void>;
	/** Files staged on the machine and not yet removed (each call removes its own; this is the backstop for the task's end). */
	staged: Set<StagedFile>;
}

const MAX_STATES = 64;
const states = new Map<string, PlaywrightState>();

function freshState(): PlaywrightState {
	return {
		refs: new Map(),
		tabs: [],
		ownedTabs: new Set(),
		scopes: new Set(),
		tail: Promise.resolve(),
		staged: new Set(),
	};
}

/** The memory for one conversation's browser on one machine; created on first use, the oldest forgotten. */
export function playwrightStateFor(key: string): PlaywrightState {
	const have = states.get(key);
	if (have) {
		states.delete(key);
		states.set(key, have);
		return have;
	}
	const made = freshState();
	states.set(key, made);
	while (states.size > MAX_STATES) {
		const oldest = states.keys().next().value;
		if (oldest === undefined) break;
		states.delete(oldest);
	}
	return made;
}

/** Test seam. */
export function resetPlaywrightStates(): void {
	states.clear();
}

/** Takes the browser's turn: resolves with a release function. Calls are served in the order they asked. */
export function enterPlaywright(state: PlaywrightState): Promise<() => void> {
	let release!: () => void;
	const mine = new Promise<void>((resolve) => (release = resolve));
	const before = state.tail;
	state.tail = before.then(() => mine);
	return before.then(() => release);
}

// ----- reading Playwright MCP's results ---------------------------------------------------

const REF = /^(?:f\d+)?e\d+$/;

export function isRefTarget(target: string): boolean {
	return REF.test(target.trim());
}

function sectionBody(text: string, heading: RegExp): string | undefined {
	const match = heading.exec(text);
	if (!match) return undefined;
	const rest = text.slice(match.index + match[0].length);
	const next = /^### /m.exec(rest);
	return next ? rest.slice(0, next.index) : rest;
}

/** The address from the `Page URL:` line of a result's "### Page" section. */
export function parsePageUrl(text: string): string | undefined {
	const match = /^\s*-?\s*Page URL:\s*(\S.*?)\s*$/m.exec(text);
	return match?.[1];
}

/**
 * The tabs of a result's "### Open tabs" section. `browser_tabs` itself answers in its "### Result"
 * section instead (`fromResult`), and only there.
 */
export function parseTabs(text: string, fromResult = false): TabInfo[] | undefined {
	const body =
		sectionBody(text, /^### Open tabs\s*$/m) ??
		(fromResult ? sectionBody(text, /^### Result\s*$/m) : undefined);
	if (body === undefined) return undefined;
	const tabs: TabInfo[] = [];
	for (const line of body.split("\n")) {
		const m = /^\s*-\s*(\d+):(\s*\(current\))?\s*\[(.*)\]\((.*)\)\s*$/.exec(line);
		if (m) tabs.push({ index: Number(m[1]), current: Boolean(m[2]), title: m[3], url: m[4] });
	}
	return tabs;
}

const DIALOG_END = '"]: can be handled by';

/**
 * The open dialog named in a result's "### Modal state" section. Playwright prints the page's
 * message as it is, quotes and line breaks included, so the message runs to the last
 * `"]: can be handled by`. Undefined when it cannot be read whole: the ask then carries no message
 * and "Allow again in this task" is not offered.
 */
export function parseDialog(text: string): { kind: string; message: string } | undefined {
	const heading = /^### Modal state\s*$/m.exec(text);
	if (!heading) return undefined;
	const rest = text.slice(heading.index + heading[0].length);
	const start = /^\s*- \[\s*"?(\w+)"?\s+dialog with message\s+"/m.exec(rest);
	const nextSection = rest.search(/^### /m);
	if (!start || (nextSection !== -1 && start.index > nextSection)) return undefined;
	const after = rest.slice(start.index + start[0].length);
	const end = after.lastIndexOf(DIALOG_END);
	if (end === -1) return undefined;
	// What follows must be the rest of that line, then nothing, another state or a section.
	const tail = after.slice(end + DIALOG_END.length);
	const line = tail.split("\n", 1)[0];
	const next = tail.slice(line.length).trimStart();
	if (!line.includes("browser_handle_dialog")) return undefined;
	if (next && !next.startsWith("### ") && !next.startsWith("- [")) return undefined;
	return { kind: start[1], message: after.slice(0, end) };
}

const ELEMENT_LINE =
	/^([A-Za-z][\w-]*)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)\s*(?::(?:\s(.*))?)?$/;

/** One YAML list line's content (after `- `) as element text, unquoting a YAML-quoted key. */
function unquoteYamlKey(content: string): string {
	if (content.startsWith("'")) {
		let i = 1;
		let out = "";
		while (i < content.length) {
			if (content[i] === "'") {
				if (content[i + 1] === "'") {
					out += "'";
					i += 2;
					continue;
				}
				break;
			}
			out += content[i++];
		}
		return out + content.slice(i + 1);
	}
	return content;
}

export interface ParsedSnapshot {
	elements: Map<string, CachedElement>;
	/** The ref of the element marked `[active]` (focused) that is a control, if any. */
	active?: string;
}

/** Roles a person can be typing in or pressing Enter on: the only `[active]` that counts as focus. */
const FOCUSABLE_ROLES: ReadonlySet<string> = new Set([
	"textbox",
	"searchbox",
	"combobox",
	"spinbutton",
	"slider",
	"button",
	"link",
	"checkbox",
	"radio",
	"switch",
	"menuitem",
	"menuitemcheckbox",
	"menuitemradio",
	"tab",
	"option",
	"treeitem",
	"listbox",
]);

/** The ref → role, name and link target of YAML lines in Playwright's aria-snapshot notation. */
function parseTree(yaml: string): ParsedSnapshot {
	const elements = new Map<string, CachedElement>();
	let active: string | undefined;
	const stack: { indent: number; el?: CachedElement }[] = [];
	for (const raw of yaml.split("\n")) {
		const line = /^(\s*)- (.*)$/.exec(raw);
		if (!line) continue;
		const indent = line[1].length;
		while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
		const content = unquoteYamlKey(line[2]);
		const url = /^\/url:\s*(.*)$/.exec(content);
		if (url) {
			const parent = [...stack].reverse().find((s) => s.el)?.el;
			if (parent) parent.href = url[1].trim().replace(/^["']|["']$/g, "");
			continue;
		}
		const m = ELEMENT_LINE.exec(content);
		const attrs = m?.[3] ?? "";
		const ref = /\[ref=([\w-]+)\]/.exec(attrs)?.[1];
		if (!m || !ref) {
			stack.push({ indent });
			continue;
		}
		const el: CachedElement = {
			ref,
			role: m[1],
			name: (m[2] ?? "").replace(/\\(.)/g, "$1").slice(0, 500),
			...(/\[disabled\]/.test(attrs) ? { disabled: true as const } : {}),
		};
		elements.set(ref, el);
		if (/\[active\]/.test(attrs) && FOCUSABLE_ROLES.has(m[1])) active = ref;
		stack.push({ indent, el });
	}
	return { elements, ...(active ? { active } : {}) };
}

/**
 * The map of a result's `### Snapshot` YAML. Undefined when the result carries none: with an
 * output folder, Playwright MCP answers an acting call with a link to the snapshot file instead
 * of the YAML, and only `browser_snapshot` prints it.
 */
export function parseSnapshot(text: string): ParsedSnapshot | undefined {
	const body = sectionBody(text, /^### Snapshot(?: r\d+)?\s*$/m);
	if (body === undefined) return undefined;
	const fence = /```(?:yaml)?\n([\s\S]*?)\n```/.exec(body);
	return fence ? parseTree(fence[1]) : undefined;
}

export interface ParsedDiff {
	added: Map<string, CachedElement>;
	/** Refs on `-` lines that no `+` line brings back (a ref that moves appears on both). */
	removed: Set<string>;
	/** The control a `+` line marks `[active]`, and whether a `-` line gave focus up. */
	active?: string;
	lostFocus: boolean;
}

/**
 * The `### Snapshot changes since rN` diff an acting result carries when it links the snapshot
 * file instead of printing it. Context lines (two spaces) are not changes but are read for
 * nesting, so a `/url` on a changed link finds its link.
 */
export function parseDiff(text: string): ParsedDiff | undefined {
	const body = sectionBody(text, /^### Snapshot changes since r\d+\s*$/m);
	if (body === undefined) return undefined;
	const fence = /```diff\n([\s\S]*?)\n```/.exec(body);
	if (!fence) return undefined;
	const plus: string[] = [];
	const minus: string[] = [];
	const nest: string[] = [];
	for (const raw of fence[1].split("\n")) {
		const sign = raw[0];
		const rest = raw.slice(2);
		if (sign === "-") minus.push(rest);
		else {
			nest.push(rest);
			if (sign === "+") plus.push(rest);
		}
	}
	// Added lines parsed with their context so a `+ - /url:` finds the link it belongs to, but
	// only the `+` lines' elements are kept.
	const everything = parseTree(nest.join("\n"));
	const addedOnly = parseTree(plus.join("\n"));
	const added = new Map<string, CachedElement>();
	for (const ref of addedOnly.elements.keys()) {
		const full = everything.elements.get(ref);
		if (full) added.set(ref, full);
	}
	const gone = parseTree(minus.join("\n"));
	const removed = new Set([...gone.elements.keys()].filter((ref) => !added.has(ref)));
	return {
		added,
		removed,
		...(addedOnly.active ? { active: addedOnly.active } : {}),
		lostFocus: gone.active !== undefined,
	};
}

/** The elements `browser_find` listed in its "### Result" (refs the model may then name). */
export function parseFound(text: string): Map<string, CachedElement> | undefined {
	const body = sectionBody(text, /^### Result\s*$/m);
	if (body === undefined) return undefined;
	const found = parseTree(body).elements;
	return found.size > 0 ? found : undefined;
}

// ----- the arguments Playwright MCP's tools take ------------------------------------------

const str = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

/** A tool's target: a snapshot ref or a selector. Versions have called it `target`, `ref` or `selector`. */
function targetOf(args: Record<string, unknown>, prefix = ""): string | undefined {
	const key = (name: string) =>
		prefix ? `${prefix}${name[0].toUpperCase()}${name.slice(1)}` : name;
	return str(args[key("target")]) ?? str(args[key("ref")]) ?? str(args[key("selector")]);
}

/** The arguments that name a target on a call of the gate's own. */
function targetArgs(target: string): Record<string, unknown> {
	return isRefTarget(target) ? { target, ref: target } : { target };
}

/** The address a navigation or a new tab will open, from the model's argument as it is. */
const addressArgument = (value: unknown): string | undefined =>
	str(value) === undefined ? undefined : navigationAddress(value as string);

// ----- element facts ----------------------------------------------------------------------

/**
 * Run in the page on the element a call names. A page can lie to it; see the file comment. The
 * element is first lifted to its control (a click on a span inside a button is a click on it).
 */
export const FACTS_FUNCTION = `(el) => {
  const CONTROL = 'button, a[href], input, select, textarea, summary, [role=button], [role=link], [role=menuitem], [role=tab], [onclick]';
  // Nothing here goes through the page's Element, Document or Node globals (a library or the
  // page's own classes may replace them). A getter or method is looked up on the node's own
  // prototype chain, so that a form control or an image named "baseURI", "getAttribute",
  // "parentNode" and the like cannot stand in for it.
  const prop = (node, name) => {
    for (let p = Object.getPrototypeOf(node); p; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, name);
      if (d) return d.get ? d.get.call(node) : d.value;
    }
    return undefined;
  };
  const call = (n, name, arg) => prop(n, name).call(n, arg);
  const kind = (n) => n && typeof n === 'object' ? prop(n, 'nodeType') : 0;
  const isElement = (n) => kind(n) === 1;
  if (!isElement(el)) return null;
  const tagOf = (n) => isElement(n) ? String(prop(n, 'tagName')).toLowerCase() : '';
  const attrOf = (n, name) => isElement(n) ? call(n, 'getAttribute', name) : null;
  const closest = (n, selector) => isElement(n) ? call(n, 'closest', selector) : null;
  const html = (n, name) => isElement(n) ? prop(n, name) || '' : '';
  // The parent, stepping out of a shadow root to its host.
  const up = (n) => prop(n, 'parentNode') || (kind(n) === 11 ? n.host || null : null);
  const rootOf = (n) => call(n, 'getRootNode');
  // By index: a library may replace Array.from.
  const list = (l) => { const out = []; for (let i = 0; i < l.length; i++) out.push(l[i]); return out; };
  const ownerForm = (n) => { const f = isElement(n) && tagOf(n) !== 'form' ? n.form : null; return tagOf(f) === 'form' ? f : null; };
  // A form's own controls in document order, those outside it (form=) included.
  const owned = (f, selector) => f ? list(call(rootOf(f), 'querySelectorAll', selector)).filter((n) => ownerForm(n) === f) : [];
  const isSubmitButton = (n) => (tagOf(n) === 'button' && n.type === 'submit') || (tagOf(n) === 'input' && (n.type === 'submit' || n.type === 'image'));
  const isButton = (n) => tagOf(n) === 'button' || (tagOf(n) === 'input' && ['submit', 'button', 'image', 'reset'].includes(n.type));
  const nameOf = (n) => n ? [attrOf(n, 'aria-label'), tagOf(n) === 'input' ? n.value || attrOf(n, 'alt') : html(n, 'innerText'), attrOf(n, 'title')].filter(Boolean).join(' / ').slice(0, 200) : '';

  // An SVG link may name its address as xlink:href, which no [href] selector matches.
  const drawnHref = (n) => { if (tagOf(n) !== 'a') return ''; const h = prop(n, 'href'); return h && typeof h === 'object' && typeof h.baseVal === 'string' ? h.baseVal : ''; };
  const drawnLink = () => {
    for (let n = el; isElement(n); n = prop(n, 'parentNode')) {
      if (drawnHref(n)) return n;
      if (call(n, 'matches', CONTROL)) return null;
    }
    return null;
  };
  // What a click lands on. As Playwright does: scroll the element into view, cut its boxes to the
  // window and take the middle of the first with any area. The element drawn there, else (something
  // else drawn there) the innermost link, control or label inside whose box holds that point.
  const boxes = (n) => { const f = prop(n, 'getClientRects'); return f ? list(f.call(n)) : []; };
  // The click boxes of an inline element are those of its contents, one by one (text runs, blocks,
  // a shadow root's or a slot's children), not the line boxes getClientRects gives for it.
  const shown = (n) => typeof getComputedStyle === 'function' ? getComputedStyle(n) : null;
  const flat = (n) => {
    const slotted = tagOf(n) === 'slot' ? list(call(n, 'assignedNodes')) : [];
    return slotted.length ? slotted : list(prop(prop(n, 'shadowRoot') || n, 'childNodes') || []);
  };
  const partsOf = (n) => flat(n).flatMap((c) => {
    if (kind(c) === 3) {
      if (!prop(document, 'createRange')) return [];
      const range = call(document, 'createRange');
      call(range, 'selectNodeContents', c);
      return prop(range, 'getClientRects') ? list(call(range, 'getClientRects')) : [];
    }
    const s = isElement(c) ? shown(c) : null;
    if (!s || s.display === 'none') return [];
    if (s.display === 'contents') return partsOf(c);
    if (s.display !== 'inline') return boxes(c);
    // Only an inline element with nothing at all in it has a click box of its own.
    return flat(c).length ? partsOf(c) : boxes(c);
  });
  const clickBoxes = (n) => {
    const s = shown(n);
    const parts = s && (s.display === 'inline' || s.display === 'contents') ? partsOf(n) : [];
    return parts.length ? parts : boxes(n);
  };
  const landsOn = () => {
    const view = () => {
      const w = typeof innerWidth === 'number' ? innerWidth : Infinity;
      const h = typeof innerHeight === 'number' ? innerHeight : Infinity;
      const cut1 = (v, max) => Math.min(Math.max(v, 0), max);
      return clickBoxes(el).map((b) => ({ l: cut1(b.left, w), r: cut1(b.right, w), t: cut1(b.top, h), b: cut1(b.bottom, h) })).find((b) => (b.r - b.l) * (b.b - b.t) > 0.99);
    };
    const scroll = prop(el, 'scrollIntoViewIfNeeded');
    if (scroll) scroll.call(el);
    const seen = view();
    const raw = clickBoxes(el).find((b) => b.width * b.height > 0.99);
    const box = seen || (raw && { l: raw.left, r: raw.right, t: raw.top, b: raw.bottom });
    if (!box) return el;
    const x = (box.l + box.r) / 2;
    const y = (box.t + box.b) / 2;
    const at = (root) => { const f = root && prop(root, 'elementFromPoint'); return f ? f.call(root, x, y) : null; };
    let hit = at(rootOf(el));
    for (let root = hit && prop(hit, 'shadowRoot'); root; root = prop(hit, 'shadowRoot')) {
      const deeper = at(root);
      if (!deeper || deeper === hit) break;
      hit = deeper;
    }
    for (let n = hit; n; n = up(n)) if (n === el) return hit;
    const covers = (n) => boxes(n).some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
    const under = list(call(el, 'querySelectorAll', 'a, button, input, select, textarea, label')).filter(covers);
    return under.length ? under[under.length - 1] : el;
  };
  const centre = landsOn();

  const t = drawnLink() || closest(el, CONTROL) || el;
  const attr = (n) => attrOf(t, n);
  const tag = tagOf(t);
  const type = String((tag !== 'form' && t.type) || attr('type') || '').toLowerCase();
  // The native control the element is, is inside, or labels.
  let native = null;
  for (let n = centre; n && !native && tagOf(n) !== 'form'; n = up(n)) {
    const g = tagOf(n);
    if (g === 'button' || g === 'input' || g === 'select' || g === 'textarea') native = n;
    else if (g === 'label') native = n.control || null;
  }
  const isSubmit = !!native && isSubmitButton(native) && !!ownerForm(native);
  const form = isSubmit ? ownerForm(native) : ownerForm(t) || closest(t, 'form');
  // What submits the form: the control itself, else (Enter in a field) the form's default button.
  const defaultButton = owned(form, 'button, input').find(isSubmitButton) || null;
  const submitter = isSubmit ? native : defaultButton;
  const stated = String(attrOf(submitter, 'formmethod') || attrOf(form, 'method') || '').trim().toLowerCase();
  const fm = stated || 'get';
  const fa = attrOf(submitter, 'formaction') || attrOf(form, 'action');
  const base = prop(document, 'baseURI');
  // null: an address the browser cannot resolve either.
  const resolve = (u) => { try { return new URL(u, base).href; } catch (e) { return null; } };
  const full = (u) => { const s = resolve(u); return s && s.length <= 4096 ? s : ''; };
  const host = (u) => { const s = resolve(u); return s ? new URL(s).host : ''; };
  const href = attr('href') ?? (drawnHref(t) || null);
  // A link inside, where the click lands: where it leads counts, nothing else about it.
  let inner = null;
  if (!href) for (let n = centre; n && n !== el && !inner; n = up(n)) if (tagOf(n) === 'a' && (attrOf(n, 'href') !== null || drawnHref(n))) inner = n;
  const leads = inner ? attrOf(inner, 'href') ?? drawnHref(inner) : href;
  const editable = !!((el && html(el, 'isContentEditable')) || (attr('role') === 'textbox' && tag !== 'input' && tag !== 'textarea'));

  // The form the element belongs to, however loosely: a click on it may submit that form.
  let member = null;
  for (let n = el; n && !member; n = up(n)) {
    if (tagOf(n) === 'form') { member = n; break; }
    member = ownerForm(n);
    const id = attrOf(n, 'form');
    const root = isElement(n) && id ? rootOf(n) : null;
    if (!member && root && !isElement(root)) {
      const named = call(root, 'getElementById', id);
      if (tagOf(named) === 'form') member = named;
    }
  }
  // A link a page's script library sends with the method the page names.
  let dataMethod = '';
  const sender = closest(centre, 'a, button');
  for (const name of ['data-method', 'data-turbo-method']) {
    const v = String(attrOf(sender, name) || '').trim().toLowerCase();
    if (['post', 'put', 'patch', 'delete'].includes(v)) dataMethod = v;
  }
  // Addresses too long to carry: cut, with the whole resolved address beside, to be told apart.
  const cut = (s) => s && s.length > 2048 ? s.slice(0, 2047) + '\u2026' : s;
  const long = (u, max) => { const s = u ? resolve(u) : null; return s && s.length > max ? s : ''; };

  // What never submits: a native field or type=button/reset, text being edited, and a link to
  // another page.
  const bare = (u) => String(u).split('#')[0];
  const target = href ? resolve(href) : null;
  const quiet = native ? !isSubmitButton(native)
    : attr('role') !== 'button' && (editable || (tag === 'a' && !!target && target.startsWith('http') && bare(target) !== bare(location.href)));

  // A click that by itself only places the cursor, opens a list, turns to a tab or counts down.
  // Never inside something else that is clicked, and never the submit of a form.
  const parent = up(el);
  const CLICKED = 'a[href], button, summary, [role=button], [role=link], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=switch], [role=checkbox], [role=radio], [role=treeitem], [onclick]';
  let within = false;
  let inTabs = false;
  for (let n = parent; n && !within; n = up(n)) {
    if (!isElement(n)) continue;
    within = call(n, 'matches', CLICKED) || attrOf(n, 'role') === 'tab';
    inTabs = inTabs || attrOf(n, 'role') === 'tablist';
  }
  // A click lands in the middle of the element: on whatever control is inside it.
  const custom = (n) => tagOf(n).includes('-');
  const holds = (more) => list(call(el, 'querySelectorAll', '*')).some((n) => custom(n) || prop(n, 'shadowRoot') || call(n, 'matches', CLICKED + ', select, input:not([type=hidden]), label, [role=tab], [tabindex], [contenteditable=false]' + more));
  const role = String(attrOf(el, 'role') || '').trim().toLowerCase();
  const TYPED = ['text', 'search', 'email', 'url', 'tel', 'number', 'password', 'date', 'time', 'month', 'week', 'datetime-local'];
  const wired = attrOf(el, 'onclick') !== null;
  let clickOnly = '';
  if (!within && !isSubmit && !custom(el) && t === el) {
    if (tag === 'select' || ((tag === 'textarea' || (tag === 'input' && TYPED.includes(type))) && !wired && !call(el, 'hasAttribute', 'readonly'))) clickOnly = 'field';
    else if (tag !== 'input' && !href && role === 'combobox' && !html(el, 'isContentEditable') && ((attr('aria-haspopup') || 'false') !== 'false' || attr('aria-expanded')) && !holds('')) clickOnly = 'list';
    else if (!href && role === 'tab' && inTabs && !holds(', textarea')) clickOnly = 'tab';
  }
  if (!within && !clickOnly && !custom(el) && !wired && !['button', 'a', 'input'].includes(tag) && (role === '' || role === 'textbox' || role === 'combobox') && html(el, 'isContentEditable') && attrOf(el, 'contenteditable') !== null && !holds('')) clickOnly = 'field';
  // Enter takes the suggestion the field says is highlighted.
  const lit = tag === 'input' && attr('aria-expanded') === 'true' && attr('aria-activedescendant');
  const litNode = lit ? list(call(rootOf(t), 'querySelectorAll', '[role=option]')).find((n) => attrOf(n, 'id') === lit) : null;
  // Everything that names an element: what labels it, its own words, and those of pictures in it.
  const wordsFor = (n) => {
    const ids = String(attrOf(n, 'aria-labelledby') || '').split(' ').filter(Boolean);
    const by = ids.length ? list(call(rootOf(n), 'querySelectorAll', '[id]')).filter((x) => ids.includes(attrOf(x, 'id'))) : [];
    const inner = list(call(n, 'querySelectorAll', '[aria-label], [alt], [title], title'));
    return [attrOf(n, 'aria-label'), ...by.map((x) => prop(x, 'textContent')), html(n, 'innerText'), attrOf(n, 'title'),
      ...inner.map((x) => [attrOf(x, 'aria-label'), attrOf(x, 'alt'), attrOf(x, 'title'), tagOf(x) === 'title' ? prop(x, 'textContent') : ''].filter(Boolean).join(' '))]
      .filter(Boolean).join(' / ');
  };
  // Only a suggestion that shows, can be taken, and is no link or button inside or out. A name too
  // long to read whole is not one.
  const litOut = (n) => { for (let p = up(n); p; p = up(p)) if (isElement(p) && call(p, 'matches', 'a[href], button, [role=link], [role=button], [onclick]')) return true; return false; };
  const taken = litNode && call(litNode, 'getClientRects').length > 0 && attrOf(litNode, 'aria-disabled') !== 'true'
    && !custom(litNode) && !call(litNode, 'matches', 'a, button, [download], [disabled]') && !litOut(litNode)
    && !list(call(litNode, 'querySelectorAll', '*')).some((n) => custom(n) || call(n, 'matches', CLICKED + ', a, [download]'));
  const litWords = taken ? wordsFor(litNode) : '';
  const litName = litWords.length <= 500 ? litWords : '';
  // The other half of a counter: "Remove adult", a number, "Add adult", and no other button.
  let counterPlus = '';
  if (!isSubmit && !href && (tag === 'button' || attr('role') === 'button')) {
    for (let p = up(t), i = 0; isElement(p) && i < 3; p = up(p), i++) {
      const buttons = list(call(p, 'querySelectorAll', 'button, input, select, textarea, a[href], [role=button], [role=link], [role=menuitem]'))
        .filter((n) => !(tagOf(n) === 'input' && ['number', 'text', 'tel', 'hidden'].includes(n.type)));
      if (buttons.length < 2) continue;
      if (buttons.length !== 2 || buttons[0] !== t) break;
      const all = list(call(p, 'querySelectorAll', '*'));
      const from = all.indexOf(t);
      const to = all.indexOf(buttons[1]);
      // Between the two there is the number and nothing else (a tooltip and what is read aloud aside).
      const said = all.slice(from + 1, to)
        .filter((n) => !call(t, 'contains', n) && !prop(n, 'childElementCount') && !closest(n, '[role=tooltip], [aria-live]'))
        .map((n) => String(tagOf(n) === 'input' ? n.value : prop(n, 'textContent')).trim()).filter(Boolean);
      if (said.length === 1 && /^[0-9]{1,2}$/.test(said[0])) counterPlus = String(attrOf(buttons[1], 'aria-label') || attrOf(buttons[1], 'title') || html(buttons[1], 'innerText') || '').slice(0, 200);
      break;
    }
  }

  const label = form ? (attrOf(form, 'aria-label') || attrOf(form, 'name') || attrOf(form, 'id') || '') : '';
  const textFields = owned(form, 'input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=tel], input[type=number], input[type=password]').length;
  const fields = owned(form, 'input, select, textarea')
    .filter((n) => !['submit', 'button', 'image', 'reset'].includes(n.type))
    .slice(0, 30).map((n) => String(attrOf(n, 'name') || '').slice(0, 40) + ':' + n.type).join(',');
  // Which action the form carries: the button's own name and value (Enter presses the default
  // one), and what is chosen in fields named like an action. Never typed text, tokens or ids.
  const clipped = (v, n) => { const s = String(v); return s.length > n ? s.slice(0, n) + '~' + s.length : s; };
  const namesAction = (n) => {
    let s = String(attrOf(n, 'name') || '');
    while (s.endsWith('[]')) s = s.slice(0, -2);
    return /(^|[^a-z0-9])(action2?|op|operation|do|cmd|command|task|mode|method)]?$/i.test(s);
  };
  const carries = (n) => tagOf(n) === 'select' || n.type === 'hidden' || (n.type === 'radio' && n.checked);
  const chosen = (n) => tagOf(n) === 'select' ? list(prop(n, 'options')).filter((o) => o.selected).map((o) => o.value) : [n.value];
  const button = isButton(native) ? native : native ? defaultButton : null;
  const choices = owned(form, 'input, select')
    .filter((n) => namesAction(n) && carries(n) && !call(n, 'matches', ':disabled'))
    .map((n) => [clipped(attrOf(n, 'name'), 40), ...chosen(n).map((v) => clipped(v, 100))]);
  if (attrOf(button, 'name')) choices.unshift(['button', clipped(attrOf(button, 'name'), 40), clipped(attrOf(button, 'value') || '', 100)]);
  return {
    tag, type, role: String(attr('role') || '').slice(0, 40),
    form: !!form,
    method: fm === 'get' ? 'get' : 'post',
    explicitGet: !!form && stated === 'get',
    mayFormSubmit: !!member && !quiet,
    actionHost: form ? host(fa || location.href) : '',
    actionUrl: form ? full(fa || location.href) : '',
    actionStated: !!(form && fa),
    unresolved: !!((form && fa && resolve(fa) === null) || (leads && resolve(leads) === null)),
    pageUrl: full(location.href),
    top: typeof window !== 'undefined' && window.top === window,
    submits: isSubmit,
    formSubmit: form ? (!!defaultButton || textFields === 1) : null,
    defaultName: nameOf(defaultButton),
    formFields: fields.slice(0, 1000),
    searchBox: !!(closest(t, '[role=search]') || type === 'search'),
    loneField: !!(form && fm === 'get' && textFields === 1),
    formChoices: choices.length ? clipped(JSON.stringify(choices), 1000) : '',
    editable,
    download: isElement(t) && (call(t, 'hasAttribute', 'download') || (!!inner && call(inner, 'hasAttribute', 'download'))),
    href: tag === 'a' || leads ? cut(leads) : null,
    hrefUrl: leads ? full(leads) : '',
    linkHost: leads ? host(leads) : '',
    hrefLong: long(leads, 2048),
    actionLong: form ? long(fa || location.href, 4096) : '',
    pageLong: long(location.href, 4096),
    pageHost: host(location.href),
    dataMethod,
    label: String(attr('aria-label') || '').slice(0, 200),
    text: String(tag === 'input' ? (['submit', 'button', 'reset', 'image'].includes(type) ? t.value : '') : (tag === 'textarea' || tag === 'select') ? '' : html(t, 'innerText') || '').slice(0, 200),
    clickOnly,
    picksOption: litName,
    counterPlus,
    // The words of the field's <label>, for a field the snapshot did not name.
fieldLabel: native && native === t ? [...(tag === 'textarea' || tag === 'select' || TYPED.includes(type) ? [attr('placeholder'), attr('title')] : []), ...(native.labels ? list(native.labels).map((n) => html(n, 'innerText')) : []), attr('aria-labelledby') ? wordsFor(t) : ''].filter(Boolean).join(' ').slice(0, 500) : '',
    // The submit button around or behind the element says what the click does.
    ownerName: isSubmit && native !== t ? nameOf(native) : '',
    hint: String(attr('title') || attr('aria-description') || '').slice(0, 120),
    formLabel: String(label).slice(0, 120),
  };
}`;

const factsSchema = z
	.object({
		tag: z.string().max(40).optional(),
		role: z.string().max(40).optional(),
		type: z.string().max(40).optional(),
		form: z.boolean().optional(),
		method: z.enum(["get", "post"]).optional(),
		explicitGet: z.boolean().optional(),
		mayFormSubmit: z.boolean().optional(),
		formChoices: z.string().max(1100).optional(),
		linkHost: z.string().max(255).optional(),
		hrefLong: z.string().optional(),
		actionLong: z.string().optional(),
		pageLong: z.string().optional(),
		pageHost: z.string().max(255).optional(),
		dataMethod: z.string().max(20).optional(),
		searchBox: z.boolean().optional(),
		loneField: z.boolean().optional(),
		actionStated: z.boolean().optional(),
		unresolved: z.boolean().optional(),
		defaultName: z.string().max(500).optional(),
		formFields: z.string().max(1000).optional(),
		ownerName: z.string().max(500).optional(),
		clickOnly: z.enum(["", "field", "list", "tab"]).optional(),
		picksOption: z.string().max(500).optional(),
		counterPlus: z.string().max(200).optional(),
		fieldLabel: z.string().max(500).optional(),
		actionHost: z.string().max(255).optional(),
		actionUrl: z.string().max(4096).optional(),
		pageUrl: z.string().max(4096).optional(),
		top: z.boolean().optional(),
		hrefUrl: z.string().max(4096).optional(),
		submits: z.boolean().optional(),
		formSubmit: z.boolean().nullish(),
		editable: z.boolean().optional(),
		download: z.boolean().optional(),
		href: z.string().max(2048).nullish(),
		label: z.string().max(200).optional(),
		text: z.string().max(200).optional(),
		hint: z.string().max(120).optional(),
		formLabel: z.string().max(120).optional(),
	})
	.passthrough();
type Facts = z.infer<typeof factsSchema>;

/** The JSON a `browser_evaluate` result carries: its "### Result" fenced block, or a bare object. */
export function parseEvaluateResult(text: string): unknown {
	const body = sectionBody(text, /^### Result\s*$/m) ?? text;
	const fence = /```(?:json)?\n([\s\S]*?)\n```/.exec(body);
	const raw = (fence ? fence[1] : body).trim();
	try {
		return JSON.parse(raw);
	} catch {
		const brace = /\{[\s\S]*\}/.exec(raw);
		if (!brace) return undefined;
		try {
			return JSON.parse(brace[0]);
		} catch {
			return undefined;
		}
	}
}

/**
 * The facts of whatever has the keyboard focus, for a key press: the gate's own idea of the focus
 * comes from a snapshot, and a page that redraws itself makes it out of date. Null when nothing
 * useful has it (the page itself, or a frame, whose document this cannot stand in for).
 */
export const FOCUS_FACTS_FUNCTION = `() => {
  // Read off the prototype: a form or an image named "activeElement" would stand in for it.
  const prop = (node, name) => {
    for (let p = Object.getPrototypeOf(node); p; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, name);
      if (d) return d.get ? d.get.call(node) : d.value;
    }
    return undefined;
  };
  let el = prop(document, 'activeElement');
  for (let root = el && prop(el, 'shadowRoot'); root && prop(root, 'activeElement'); root = prop(el, 'shadowRoot')) el = prop(root, 'activeElement');
  if (!el) return null;
  return (${FACTS_FUNCTION})(el);
}`;

const ROLE_OF_TAG = (facts: Facts): string => {
	if (facts.editable) return "textbox";
	switch (facts.tag) {
		case "a":
			return "link";
		case "button":
			return "button";
		case "textarea":
			return "textbox";
		case "select":
			return "combobox";
		case "input":
			if (facts.type === "search") return "searchbox";
			if (["submit", "button", "image", "reset"].includes(facts.type ?? "")) return "button";
			if (facts.type === "checkbox") return "checkbox";
			if (facts.type === "radio") return "radio";
			return "textbox";
		default:
			return "clickable";
	}
};

// ----- the gate ---------------------------------------------------------------------------

/** What a call of the gate's own gets back. */
export interface GateCallResult {
	text: string;
	isError: boolean;
	content?: unknown[];
}

export interface PlaywrightGateDeps {
	/** One call on the managed server's channel, made by the gate (not the model, never gated). */
	call: (tool: string, args: Record<string, unknown>) => Promise<GateCallResult>;
	/** The card. Absent: nobody to ask, so a commit is refused. */
	approve?: Approver;
	/**
	 * A browser the extension serves: aborts, with the extension's sentence as reason, when its user
	 * stops browser control. A card that is up closes then, and the call is answered with it.
	 */
	stopped?: AbortSignal;
	/** Call once the call these were made for has been judged: ends the watch behind `stopped`. */
	done?: () => void;
	rules: SiteRules;
	ceiling: Ceiling;
	unattended?: boolean;
	/** "Allow on this site for this chat", kept beyond this process. */
	scopes?: { has(key: string): Promise<boolean>; add(key: string): Promise<void> };
	/**
	 * "Allow again in this task": what the user allowed for this run, on this computer. In memory
	 * only; absent (no run to hold it), the choice is not offered.
	 */
	taskGrants?: { has(key: string): boolean; add(key: string): void };
	/** The folders the user shares from the machine (absolute paths); undefined when they could not be read. */
	sharedFolders: () => Promise<string[] | undefined>;
	/**
	 * Conversation files the model may name in `paths` as `{"$file": "<name>"}` (ADR 0144). Absent
	 * (no conversation, or a machine that cannot stage): a reference is refused.
	 */
	uploads?: UploadDeps;
	/** The browser is one the Cerea extension serves (ADR 0149): no file goes into a page. */
	noFiles?: boolean;
}

export interface UploadDeps {
	/** One file of this conversation by the name the model wrote: this branch's, never a withheld one, within the size limit. */
	resolve: (written: string) => Promise<ResolvedFile>;
	/** Puts the bytes on the computer, in a private folder; throws with words the model may read. */
	stage: (file: FileToStage, signal?: AbortSignal) => Promise<StagedFile>;
	/**
	 * Copies a file of a shared folder, on the computer itself, into the same kind of private
	 * folder. Playwright is only ever given staged files (it may read nothing else), so a shared
	 * path is staged too and never handed over as it is.
	 */
	stageShared: (path: string, signal?: AbortSignal) => Promise<StagedFile>;
}

export type GateVerdict =
	| {
			allow: true;
			/** The call's arguments as they are to be sent (a staged path in place of a reference). */
			args?: Record<string, unknown>;
			/** Removes what the gate staged for this call; run when the call is over. */
			cleanup?: () => Promise<void>;
	  }
	| { allow: false; message: string; aborted?: boolean };

const refuse = (reason: string): GateVerdict => ({
	allow: false,
	message: `REFUSED. ${reason} Do not retry it; choose another path or stop.`,
});

/** The sentence the model reads when the user said no or nobody answered. */
function refusedAnswer(kind: "denied" | "expired"): GateVerdict {
	const why = kind === "expired" ? "nobody answered in time" : "the user refused it";
	return {
		allow: false,
		message: `REFUSED (${why}). The action did not happen. Do not retry it or get the same result another way; choose a different path, or stop and explain.`,
	};
}

/** A path as comparison text: one separator, no trailing slash. */
function normalPath(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Whether an absolute path lies inside one of the shared folders (no `..`, ever). */
export function insideShared(path: string, folders: readonly string[]): boolean {
	const p = normalPath(path);
	if (!/^(?:\/|[A-Za-z]:\/)/.test(p)) return false;
	if (p.split("/").includes("..")) return false;
	const windows = /^[A-Za-z]:/.test(p);
	const fold = (s: string) => (windows ? s.toLowerCase() : s);
	return folders.some((folder) => {
		const f = normalPath(folder);
		return f !== "" && (fold(p) === fold(f) || fold(p).startsWith(`${fold(f)}/`));
	});
}

interface Judged {
	classification: GateClassification;
	sentence: string;
	action?: BrowserAction;
	ctx?: ClassifyContext;
	/** The reason this ask may be allowed for the whole site (the `script` kind). */
	allowanceKind?: string;
	/** The dialog being accepted with nothing typed into it (for "Allow again in this task"). */
	dialog?: { kind: string; message: string };
	/** Look at the element again after the answer; false when the page changed under the user. */
	recheck?: () => Promise<boolean>;
	/** The element to photograph for the card. */
	shotTarget?: string;
	/** The page is the thing being left: a deny-listed current page must not trap it. */
	escape?: boolean;
	/** The site the card names, when it is not the current page's. */
	site?: string;
	/** After the user said yes: put the files on the machine and rewrite the call (or refuse). */
	stage?: () => Promise<GateVerdict>;
}

function blankStart(state: PlaywrightState): string {
	return state.pageUrl && hostOf(state.pageUrl) ? state.pageUrl : "about:blank";
}

/**
 * The desktop bridge answers every command with the first of these while the user has the browser
 * to themselves (`TAKEN_OVER_MESSAGE`, desktop/src/main/control.ts); the browser extension says the
 * second after Cancel on the debugging bar (`STOPPED_DETAIL`, extension/sw/app.js). A fact read
 * that gets one did not fail on the page: nothing about the element is unknown, the browser is
 * simply not Cerea's right now.
 */
const TAKEN_OVER = /user (has taken over the browser|stopped browser control)/i;

/** The gate's own read ran into a take-over: the call is answered with the bridge's words, unasked. */
class TakenOverError extends Error {}

/**
 * What the browser answers when a call names an element that is not there, or not one element. The
 * action itself would get the same answer, so there is nothing to ask the user about: the assistant
 * is told to look at the page again. The words are Cerea's own, since the browser's quote the page.
 */
const NOT_THERE: [RegExp, string][] = [
	[
		/\bRef \S+ not found in the current page snapshot/i,
		"The page changed and this ref no longer exists. Nothing was done. Take a new browser_snapshot and use the ref it gives.",
	],
	[
		/strict mode violation/i,
		"This selector matches several elements. Nothing was done. Take a browser_snapshot and use the element's ref.",
	],
	[
		/does not match any elements/i,
		"Nothing on the page matches this selector. Nothing was done. Take a browser_snapshot and use the element's ref.",
	],
	[
		/does not handle the modal state/i,
		"The page has a dialog or a file chooser open. Nothing was done. Answer that first, then try again.",
	],
];

/** The gate's own read found no such element: the call is answered with that, unasked. */
class NotThereError extends Error {}

function throwIfNotThere(text: string): void {
	const found = NOT_THERE.find(([pattern]) => pattern.test(text));
	if (found) throw new NotThereError(found[1]);
}

/** One read of the gate's own in the page: of the element named, or with none, of what has focus. */
async function readFacts(
	deps: PlaywrightGateDeps,
	target: string | undefined
): Promise<Facts | undefined> {
	let res: GateCallResult;
	try {
		res = await deps.call("browser_evaluate", {
			...(target === undefined ? {} : targetArgs(target)),
			function: target === undefined ? FOCUS_FACTS_FUNCTION : FACTS_FUNCTION,
		});
	} catch (err) {
		if (TAKEN_OVER.test(String(err))) throw new TakenOverError(String(err));
		throwIfNotThere(String(err));
		return undefined;
	}
	if (res.isError) {
		if (TAKEN_OVER.test(res.text)) throw new TakenOverError(res.text);
		throwIfNotThere(res.text);
		return undefined;
	}
	const parsed = factsSchema.safeParse(parseEvaluateResult(res.text));
	return parsed.success ? parsed.data : undefined;
}

/**
 * The element a call names, as the classifier wants it: the snapshot's role, name and link
 * target, the page's own facts on top. An element whose facts could not be read is `metaUnknown`,
 * which the classifier treats as a commit (fail closed).
 */
async function elementFor(
	state: PlaywrightState,
	deps: PlaywrightGateDeps,
	target: string,
	said?: string
): Promise<SnapshotElement> {
	const ref = target.slice(0, 64);
	const described = said ? { described: said.slice(0, 120) } : {};
	const cached = isRefTarget(target) ? state.refs.get(target) : undefined;
	return elementFrom(await readFacts(deps, target), ref, cached, described);
}

/** What has the keyboard focus right now, or undefined when the page does not say. */
async function focusedElement(deps: PlaywrightGateDeps): Promise<SnapshotElement | undefined> {
	const facts = await readFacts(deps, undefined).catch((err) => {
		if (err instanceof NotThereError) return undefined;
		throw err;
	});
	if (!facts) return undefined;
	// Only a place to type. A button's name is what decides, and the snapshot knows it better than
	// these facts (a label elsewhere, a picture, a style); a frame or a custom element hides its own.
	// Something typable that is said to be another control (a switch, an editable button) is that.
	const typed =
		(facts.editable && facts.tag !== "button" && facts.tag !== "a") ||
		["textarea", "select"].includes(facts.tag ?? "") ||
		(facts.tag === "input" &&
			["textbox", "searchbox"].includes(ROLE_OF_TAG(facts)) &&
			["", "textbox", "searchbox", "combobox", "spinbutton"].includes(facts.role?.trim() ?? ""));
	return typed
		? { ...elementFrom(facts, "focus", undefined, {}), clickOnly: "field" as const }
		: undefined;
}

/** Tells one over-long address from another. */
const addressPrint = (address: string) => createHash("sha256").update(address).digest("hex");

function elementFrom(
	facts: Facts | undefined,
	ref: string,
	cached: CachedElement | undefined,
	described: { described?: string }
): SnapshotElement {
	if (!facts) {
		return {
			ref,
			role: cached?.role ?? "clickable",
			name: cached?.name ?? "",
			...(cached?.href ? { href: cached.href } : {}),
			...described,
			metaUnknown: true,
		};
	}
	// The snapshot's name may be older than the page, and the page's own words are what a click
	// does: every distinct name counts for the verb rule, as the runtime joins them.
	const names: string[] = [];
	for (const candidate of [
		cached?.name,
		facts.label,
		facts.text,
		facts.ownerName,
		facts.fieldLabel,
	]) {
		const clean = (candidate ?? "").replace(/\s+/g, " ").trim();
		if (clean && !names.some((n) => n.toLowerCase() === clean.toLowerCase())) names.push(clean);
	}
	const name = names.join(" / ").slice(0, 500);
	const href = facts.href ?? cached?.href ?? undefined;
	// One half of a counter: one of its names says so, and no other says it commits.
	const plus = facts.counterPlus ?? "";
	const said = [...names, facts.hint ?? ""];
	const counts =
		plus !== "" &&
		said.some((n) => isCounterPair(n, plus)) &&
		said.every((n) => isCounterPair(n, plus) || !nameMeansCommit(n));
	const clickOnly = facts.clickOnly || (counts ? ("counter" as const) : undefined);
	return {
		ref,
		role: cached?.role ?? (facts.role?.trim() || ROLE_OF_TAG(facts)),
		name,
		...(facts.type ? { inputType: facts.type.slice(0, 32) } : {}),
		...(facts.form ? { form: "form", formMethod: facts.method ?? "post" } : {}),
		...(facts.form && facts.explicitGet ? { formExplicitGet: true as const } : {}),
		...(facts.form && facts.actionUrl ? { formActionUrl: facts.actionUrl } : {}),
		...(facts.form && facts.actionStated ? { formActionStated: true as const } : {}),
		...(facts.mayFormSubmit ? { mayFormSubmit: true as const } : {}),
		...(facts.formChoices ? { formChoices: facts.formChoices } : {}),
		...(facts.linkHost ? { linkDomain: facts.linkHost } : {}),
		...(facts.dataMethod ? { dataMethod: facts.dataMethod } : {}),
		...(facts.hrefLong ? { linkPrint: addressPrint(facts.hrefLong) } : {}),
		...(facts.form && facts.actionLong ? { actionPrint: addressPrint(facts.actionLong) } : {}),
		...(facts.pageLong
			? { documentPrint: addressPrint(facts.pageLong), documentHost: facts.pageHost }
			: {}),
		...(facts.form && facts.defaultName ? { formDefaultName: facts.defaultName } : {}),
		...(facts.form && facts.formFields ? { formFields: facts.formFields } : {}),
		// An address the page states and nobody can resolve: nothing says where the element leads.
		...(facts.unresolved ? { metaUnknown: true as const } : {}),
		...(facts.pageUrl ? { documentUrl: facts.pageUrl } : {}),
		...(facts.top !== undefined ? { topFrame: facts.top } : {}),
		...(facts.hrefUrl ? { hrefUrl: facts.hrefUrl } : {}),
		...(clickOnly ? { clickOnly } : {}),
		...(facts.picksOption?.trim() ? { picksOption: facts.picksOption } : {}),
		...(facts.submits ? { submits: true } : {}),
		...(facts.formSubmit === false ? { formSubmit: false } : {}),
		...(facts.form && facts.formSubmit === true ? { formSubmit: true } : {}),
		...(facts.editable ? { editable: true as const } : {}),
		...(facts.searchBox || facts.loneField ? { search: true as const } : {}),
		...(facts.searchBox ? { searchBox: true as const } : {}),
		// Named elements keep it too, for the money check; what asks reads it only with no name.
		...(facts.hint ? { hint: facts.hint } : {}),
		...(facts.formLabel ? { formLabel: facts.formLabel } : {}),
		...(href ? { href: href.slice(0, 2048) } : {}),
		...(facts.form && facts.actionHost ? { formActionHost: facts.actionHost } : {}),
		...(facts.download ? { download: true } : {}),
		...(cached?.disabled ? { disabled: true } : {}),
		...described,
	};
}

/** The element as the last snapshot showed it, with no facts from the page. */
function cachedElement(state: PlaywrightState, target: string): SnapshotElement {
	const cached = isRefTarget(target) ? state.refs.get(target) : undefined;
	return {
		ref: target.slice(0, 64),
		role: cached?.role ?? "clickable",
		name: cached?.name ?? "",
	};
}

/** Judges one call of the managed server: allowed, or refused with the words the model reads. */
export async function judgePlaywrightCall(
	state: PlaywrightState,
	deps: PlaywrightGateDeps,
	tool: string,
	args: Record<string, unknown>
): Promise<GateVerdict> {
	try {
		const judged = await planCall(state, deps, tool, args);
		if ("allow" in judged) return judged;
		const verdict = await settle(state, deps, tool, judged);
		// The answer to the dialog is on its way: what the gate knew of it is spent.
		if (verdict.allow && tool === "browser_handle_dialog") state.dialog = undefined;
		if (!verdict.allow || !judged.stage) return verdict;
		return judged.stage();
	} catch (err) {
		// The user has the browser: say so as an un-gated call would hear it. No card, nothing sent.
		if (err instanceof TakenOverError) return { allow: false, message: err.message };
		if (err instanceof NotThereError) return { allow: false, message: err.message };
		throw err;
	}
}

/** Removes every file the gate staged for this browser that is still on the machine (the task's end). */
export async function releasePlaywrightStaged(state: PlaywrightState): Promise<void> {
	const all = [...state.staged];
	state.staged.clear();
	await Promise.all(all.map((f) => f.release()));
}

async function planCall(
	state: PlaywrightState,
	deps: PlaywrightGateDeps,
	tool: string,
	args: Record<string, unknown>
): Promise<Judged | GateVerdict> {
	const currentUrl = blankStart(state);
	const site = hostOf(currentUrl) ?? currentUrl;
	const read: Judged = { classification: { class: "read" }, sentence: `Look at ${site}` };
	const baseCtx = (extra: Partial<ClassifyContext> = {}): ClassifyContext => ({
		currentUrl,
		...(state.lastSite ? { lastSite: state.lastSite } : {}),
		...extra,
	});

	if (OUT_OF_CEILING[tool]) return refuse(`${tool} ${OUT_OF_CEILING[tool]}`);

	if (READ_TOOLS.has(tool)) return read;

	switch (tool) {
		case "browser_navigate_back":
			return { ...read, escape: true };

		case "browser_navigate": {
			const url = addressArgument(args.url);
			if (!url) return refuse("browser_navigate needs an address.");
			return navigateJudged(state, url, baseCtx);
		}

		case "browser_tabs":
			return tabsJudged(state, args, baseCtx, site);

		case "browser_click": {
			const target = targetOf(args);
			if (!target) return refuse("browser_click needs a target (a ref from the latest snapshot).");
			// Alt on a link makes the browser download it.
			const alt = Array.isArray(args.modifiers) && args.modifiers.includes("Alt");
			const asClicked = (el: SnapshotElement): SnapshotElement =>
				alt && (el.href || el.linkDomain) ? { ...el, download: true } : el;
			const element = await elementFor(state, deps, target, str(args.element));
			return elementActionJudged(
				state,
				deps,
				{ type: "click", ref: target.slice(0, 64) },
				asClicked(element),
				target,
				baseCtx,
				asClicked
			);
		}

		case "browser_type": {
			const target = targetOf(args);
			const text = typeof args.text === "string" ? args.text : "";
			if (!target) return refuse("browser_type needs a target (a ref from the latest snapshot).");
			const submit = args.submit === true;
			const action: BrowserAction = {
				type: "fill",
				ref: target.slice(0, 64),
				text,
				...(submit ? { submit: true } : {}),
			};
			// Typing without Enter never asks and needs no facts.
			if (!submit) {
				return {
					classification: { class: "input" },
					sentence: describeAction(action, baseCtx()),
					action,
				};
			}
			const element = await elementFor(state, deps, target, str(args.element));
			return elementActionJudged(state, deps, action, element, target, baseCtx);
		}

		case "browser_press_key": {
			const key = str(args.key);
			if (!key) return refuse("browser_press_key needs a key.");
			// Only Enter and Space act on what has focus: any other key needs no facts from the page.
			const kind = normalizeKey(key).kind;
			const acts = kind === "enter" || kind === "space";
			// The page itself says what has focus. When it cannot (a frame has it), the gate goes by
			// the snapshot's `[active]` marker or the last field it saw typed into; else it is unknown.
			const focused = acts ? await focusedElement(deps) : undefined;
			const target = focused ? undefined : state.focus;
			const ref = focused ? focused.ref : target?.slice(0, 64);
			const action: BrowserAction = { type: "press", key, ...(ref ? { ref } : {}) };
			if (focused) {
				return elementActionJudged(state, deps, action, focused, undefined, baseCtx);
			}
			if (!target) {
				const ctx = baseCtx();
				return {
					classification: classifyAction(action, ctx),
					sentence: describeAction(action, ctx),
					action,
					ctx,
				};
			}
			const element = acts ? await elementFor(state, deps, target) : cachedElement(state, target);
			// Only remembered to have the focus: what the page says of the field's list is not used.
			delete element.picksOption;
			return elementActionJudged(state, deps, action, element, target, baseCtx);
		}

		case "browser_fill_form":
		case "browser_select_option":
			// Input, as `select` is today. Residual: a change handler that submits (ADR 0131).
			return {
				classification: { class: "input" },
				sentence: `Fill in fields on ${site}`,
			};

		case "browser_drag": {
			const from = str(args.startElement) ?? targetOf(args, "start") ?? "an element";
			const to = str(args.endElement) ?? targetOf(args, "end") ?? "another place";
			return {
				classification: { class: "commit", reason: "drag" },
				sentence: m["chat.approval.browse.title.drag"]({
					from: quoted(from, 60),
					to: quoted(to, 60),
					site,
				}),
				shotTarget: targetOf(args, "start"),
			};
		}

		case "browser_drop": {
			const planned = await planFiles(state, deps, args);
			if ("allow" in planned) return planned;
			if (!planned.entries.length) {
				return {
					classification: { class: "commit", reason: "drag" },
					sentence: m["chat.approval.browse.title.drop"]({ site }),
					shotTarget: targetOf(args),
				};
			}
			return {
				classification: { class: "commit", reason: "upload" },
				sentence: m["chat.approval.browse.title.drop_files"]({
					files: planned.names,
					from: planned.from,
					site,
				}),
				shotTarget: targetOf(args),
				stage: planned.stage,
			};
		}

		case "browser_file_upload": {
			const planned = await planFiles(state, deps, args);
			if ("allow" in planned) return planned;
			// No paths cancels the file chooser: nothing leaves the computer.
			if (!planned.entries.length) return read;
			return {
				classification: { class: "commit", reason: "upload" },
				sentence: m["chat.approval.browse.title.upload"]({
					files: planned.names,
					from: planned.from,
					site,
				}),
				stage: planned.stage,
			};
		}

		case "browser_handle_dialog": {
			if (args.accept !== true) return read;
			return {
				classification: { class: "commit", reason: "dialog" },
				sentence: state.dialog
					? m["chat.approval.browse.title.dialog"]({
							message: quoted(state.dialog.message, 120),
							site,
						})
					: m["chat.approval.browse.title.dialog_unknown"]({ site }),
				// Typed text is sent to the page and differs each time: always asked.
				...(state.dialog && typeof args.promptText !== "string" ? { dialog: state.dialog } : {}),
			};
		}

		case "browser_evaluate": {
			const fn = str(args.function) ?? "";
			const target = targetOf(args);
			return {
				classification: { class: "commit", reason: "script" },
				sentence: m["chat.approval.browse.title.script"]({
					site,
					code: unquoted(fn.replace(/\s+/g, " "), 200),
				}),
				allowanceKind: SCRIPT_SCOPE_KEY,
				shotTarget: target,
			};
		}
	}

	// A tool the gate does not know (a capability that was never meant to be on, a newer
	// version's tool): nothing can be said about what it does, so it is not run.
	return refuse(`${tool} is not available in this browser.`);
}

function fileNames(paths: string[]): string {
	const names = paths.map((p) => normalPath(p).split("/").pop() ?? p);
	return names.length === 1
		? quoted(names[0], 80)
		: m["chat.approval.browse.title.files"]({ count: names.length });
}

/** The refusal for files outside the shared folders, or undefined when every path is inside one. */
async function outsideShared(
	deps: PlaywrightGateDeps,
	paths: string[]
): Promise<string | undefined> {
	const folders = await deps.sharedFolders().catch(() => undefined);
	if (!folders) {
		return "Cerea could not check which folders this computer shares, so no file can be sent to a page.";
	}
	if (paths.every((p) => insideShared(p, folders))) return undefined;
	return "Only files inside a folder the user shares from this computer can be sent to a page.";
}

/** One entry of a call's `paths`: a path on the computer, or a file of the conversation. */
type PathEntry = { path: string } | { ref: string };

const MAX_UPLOAD_FILES = 10;

/**
 * Reads a `paths` argument. An entry is a path (it must be inside a folder the user shares) or a
 * reference to a conversation file, `{"$file": "<name>"}` as in a connector's arguments; the same
 * object written as a string is read as the reference too, since a model held to the tool's
 * "array of strings" schema can only write it that way. Nothing is read or staged here: that is
 * `stage`, which the caller runs after the user said yes.
 */
function pathEntries(value: unknown): PathEntry[] | string {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return "paths must be a list.";
	const out: PathEntry[] = [];
	for (const item of value) {
		let obj: unknown = item;
		if (typeof item === "string" && item.trim().startsWith("{") && item.includes("$file")) {
			try {
				obj = JSON.parse(item);
			} catch {
				obj = item;
			}
		}
		if (typeof obj === "string") {
			out.push({ path: obj });
		} else if (obj && typeof obj === "object" && !Array.isArray(obj) && "$file" in obj) {
			const keys = Object.keys(obj);
			const ref = (obj as Record<string, unknown>)["$file"];
			if (keys.length !== 1 || typeof ref !== "string" || !ref.trim()) {
				return 'A file reference is {"$file": "<name of a file of this conversation>"} and nothing else.';
			}
			out.push({ ref: ref.trim() });
		} else {
			return 'Each of paths is a path on this computer or {"$file": "<name>"}.';
		}
	}
	return out;
}

interface PlannedFiles {
	entries: PathEntry[];
	/** What the card says was chosen: a name, or "N files". */
	names: string;
	/** Where it comes from, for the card: "your computer", "this conversation", or both. */
	from: string;
	stage?: () => Promise<GateVerdict>;
}

/**
 * Judges the files a call hands the page. Paths on the computer must be inside a shared folder
 * (as before); a conversation file is resolved now (so a missing, withheld or too big file is
 * refused before anything is asked) and staged on the machine only after the approval, from the
 * same bytes: the file is read again and must still have the digest the card was for.
 */
async function planFiles(
	state: PlaywrightState,
	deps: PlaywrightGateDeps,
	args: Record<string, unknown>
): Promise<PlannedFiles | GateVerdict> {
	const entries = pathEntries(args.paths);
	if (typeof entries === "string") return refuse(entries);
	if (entries.length === 0) return { entries, names: "", from: "" };
	if (entries.length > MAX_UPLOAD_FILES) {
		return refuse(`At most ${MAX_UPLOAD_FILES} files can be sent in one call.`);
	}
	// Said first: a browser has no shared folders, so nothing below could be asked of it.
	if (deps.noFiles) return refuse(FILES_NOT_THROUGH_EXTENSION);
	const paths = entries.flatMap((e) => ("path" in e ? [e.path] : []));
	if (paths.length > 0) {
		const refused = await outsideShared(deps, paths);
		if (refused) return refuse(refused);
	}
	const refs = entries.flatMap((e) => ("ref" in e ? [e.ref] : []));
	// Playwright may read only what is under its own output folder, so every file it is given is a
	// staged copy (a shared file included): without a way to stage there is nothing to give it.
	const uploads = deps.uploads;
	if (!uploads) {
		return refuse(
			"A file cannot be put into the page here: this browser's computer cannot take one (update galopin there)."
		);
	}
	const found = new Map<string, Extract<ResolvedFile, { ok: true }>>();
	for (const ref of refs) {
		if (found.has(ref)) continue;
		const file = await uploads.resolve(ref);
		if (!file.ok) return refuse(file.error);
		found.set(ref, file);
	}
	const shown = entries.map((e) => ("path" in e ? e.path : (found.get(e.ref)?.name ?? e.ref)));
	const from =
		paths.length === 0
			? m["chat.approval.browse.from.chat"]()
			: refs.length === 0
				? m["chat.approval.browse.from.computer"]()
				: m["chat.approval.browse.from.both"]();
	const stage = async (): Promise<GateVerdict> => {
		const staged: StagedFile[] = [];
		const undo = async () => {
			for (const f of staged) state.staged.delete(f);
			await Promise.all(staged.map((f) => f.release()));
		};
		try {
			const rewritten: string[] = [];
			for (const e of entries) {
				if ("path" in e) {
					const copy = await uploads.stageShared(e.path);
					staged.push(copy);
					state.staged.add(copy);
					rewritten.push(copy.path);
					continue;
				}
				// Read again: what is sent is what the card was for.
				const again = await uploads.resolve(e.ref);
				if (!again.ok) throw new Error(again.error);
				if (again.sha256 !== found.get(e.ref)?.sha256) {
					throw new Error(`${again.name} changed while you decided`);
				}
				const file = await uploads.stage({
					name: again.name,
					bytes: again.bytes,
					sha256: again.sha256,
				});
				staged.push(file);
				state.staged.add(file);
				rewritten.push(file.path);
			}
			return {
				allow: true,
				args: { ...args, paths: rewritten },
				cleanup: undo,
			};
		} catch (err) {
			await undo();
			const why = err instanceof Error ? err.message : String(err);
			return refuse(`The file could not be put on the computer (${why}). Nothing was sent.`);
		}
	};
	return { entries, names: fileNames(shown), from, stage };
}

function navigateJudged(
	state: PlaywrightState,
	url: string,
	baseCtx: (extra?: Partial<ClassifyContext>) => ClassifyContext
): Judged {
	const ctx = baseCtx();
	const action: BrowserAction = { type: "navigate", url };
	return {
		classification: classifyAction(action, ctx),
		sentence: describeAction(action, ctx),
		action,
		ctx,
		escape: true,
	};
}

function tabsJudged(
	state: PlaywrightState,
	args: Record<string, unknown>,
	baseCtx: (extra?: Partial<ClassifyContext>) => ClassifyContext,
	site: string
): Judged | GateVerdict {
	const action = str(args.action) ?? "list";
	const read: Judged = {
		classification: { class: "read" },
		sentence: `Look at the tabs`,
		escape: true,
	};
	switch (action) {
		case "list":
		case "select":
			return read;
		case "new": {
			const url = addressArgument(args.url);
			if (!url) return read;
			// A new tab starts blank: a relative address has nothing to resolve against.
			const ctx = baseCtx({ currentUrl: "about:blank" });
			const nav: BrowserAction = { type: "navigate", url };
			return {
				classification: classifyAction(nav, ctx),
				sentence: describeAction(nav, ctx),
				action: nav,
				ctx,
				escape: true,
			};
		}
		case "close": {
			const index =
				typeof args.index === "number" ? args.index : state.tabs.find((t) => t.current)?.index;
			if (index !== undefined && state.ownedTabs.has(index)) return read;
			const tab = index === undefined ? undefined : state.tabs.find((t) => t.index === index);
			const where = tab ? hostOf(tab.url) : undefined;
			return {
				classification: {
					class: "commit",
					reason: "user-tab",
					...(where ? { targetHost: where } : {}),
				},
				sentence: tab
					? m["chat.approval.browse.title.close_tab"]({
							tab: quoted(tab.title || where || tab.url, 80),
							site: where ?? tab.url.slice(0, 80),
						})
					: m["chat.approval.browse.title.close_a_tab"](),
				escape: true,
				site: where ?? site,
			};
		}
		default:
			return refuse(`browser_tabs ${action} is not available in this browser.`);
	}
}

async function elementActionJudged(
	state: PlaywrightState,
	deps: PlaywrightGateDeps,
	action: BrowserAction,
	element: SnapshotElement,
	/** The ref or selector named; undefined for a key press on whatever has focus. */
	target: string | undefined,
	baseCtx: (extra?: Partial<ClassifyContext>) => ClassifyContext,
	/** What the call's own arguments add to what the page says, applied again on the recheck. */
	asCalled: (element: SnapshotElement) => SnapshotElement = (el) => el
): Promise<Judged> {
	const ctx = baseCtx({ element });
	const classification = classifyAction(action, ctx);
	const digest = actionDigest(action, ctx);
	const allowanceKind = scopeKey(action, classification, element);
	return {
		classification,
		sentence: describeAction(action, ctx),
		action,
		ctx,
		...(allowanceKind ? { allowanceKind } : {}),
		...(target === undefined ? {} : { shotTarget: target }),
		recheck: async () => {
			const again = await (
				target === undefined
					? focusedElement(deps)
					: elementFor(state, deps, target, element.described)
			).catch((err) => {
				// The element is gone: the page changed.
				if (err instanceof NotThereError) return undefined;
				throw err;
			});
			if (!again) return false;
			const ctx2 = baseCtx({ element: asCalled(again) });
			// The element's own page and where it leads must not have changed either.
			// Enter presses the default button, so that one must not have been swapped either.
			const sameButton =
				action.type === "click" || element.formDefaultName === again.formDefaultName;
			return (
				actionDigest(action, ctx2) === digest &&
				sameButton &&
				element.formChoices === again.formChoices &&
				sameDestinations(element, again)
			);
		},
	};
}

/** An address as the recheck compares it: a plain anchor is dropped, a `#/` or `#!` route kept. */
function comparable(address: string | undefined, query: boolean): string {
	if (!address) return "";
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return address;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return address;
	const route = /^#[!/]/.test(url.hash) ? url.hash : "";
	return url.origin + url.pathname + (query ? url.search : "") + route;
}

/** The query parameters that name an item (`id`, `user_id`, `orderId`). */
function itemsOf(address: string | undefined): string {
	if (!address || !URL.canParse(address)) return "";
	return JSON.stringify(
		[...new URL(address).searchParams].filter(([name]) => /^id$|_id$|[a-z]I[dD]$/.test(name))
	);
}

/**
 * The page's own address may have its query rewritten while the card is open (a timestamp, a
 * filter in the address bar), unless that changes which item it names.
 */
const samePage = (a: string | undefined, b: string | undefined) =>
	comparable(a, false) === comparable(b, false) && itemsOf(a) === itemsOf(b);

/** Whether the element's document, its form and its link still go where they did. */
function sameDestinations(before: SnapshotElement, after: SnapshotElement): boolean {
	// Over-long addresses are not carried whole, so their digests are what tells them apart.
	if (
		before.linkPrint !== after.linkPrint ||
		before.actionPrint !== after.actionPrint ||
		before.documentPrint !== after.documentPrint ||
		before.dataMethod !== after.dataMethod
	) {
		return false;
	}
	if (!samePage(before.documentUrl, after.documentUrl)) return false;
	if (before.formActionStated !== after.formActionStated) return false;
	// A form with no action goes to the page itself, whatever the page's address now says.
	if (before.formActionStated) {
		if (comparable(before.formActionUrl, true) !== comparable(after.formActionUrl, true)) {
			return false;
		}
	} else if (!samePage(before.formActionUrl, after.formActionUrl)) return false;
	// `#section` resolves against the page's address: the link as written is what counts.
	if (before.href?.startsWith("#")) return before.href === after.href;
	return comparable(before.hrefUrl, true) === comparable(after.hrefUrl, true);
}

/** Decide, ask when the decision is to ask, and say yes or no. */
async function settle(
	state: PlaywrightState,
	deps: PlaywrightGateDeps,
	tool: string,
	j: Judged
): Promise<GateVerdict> {
	const currentUrl = blankStart(state);
	const decision = decide({
		classification: asClassification(j.classification),
		...(j.escape ? {} : { currentHost: hostOf(currentUrl) }),
		rules: deps.rules,
		ceiling: deps.ceiling,
		...(deps.unattended ? { unattended: true } : {}),
	});
	if (decision.verdict === "allow") return { allow: true };
	if (decision.verdict === "deny") return refuse(decision.reason);

	const origin = scopeOrigin(currentUrl);
	// Scripts are allowed for the chat on any site (ADR 0144, amended); other asks per site.
	const allowance =
		j.allowanceKind === SCRIPT_SCOPE_KEY
			? SCRIPT_CHAT_ALLOWANCE
			: j.allowanceKind && origin
				? `${origin}|${j.allowanceKind}`
				: undefined;
	if (allowance) {
		if (state.scopes.has(allowance)) return { allow: true };
		if (await deps.scopes?.has(allowance).catch(() => false)) {
			state.scopes.add(allowance);
			return { allow: true };
		}
	}
	const again =
		deps.taskGrants && !allowance
			? taskKey({
					pageUrl: currentUrl,
					classification: j.classification,
					...(j.action ? { action: j.action } : {}),
					...(j.ctx?.element ? { element: j.ctx.element } : {}),
					...(j.dialog ? { dialog: j.dialog } : {}),
				})
			: undefined;
	if (again && deps.taskGrants?.has(again)) return { allow: true };
	if (!deps.approve) {
		return refuse("This action needs the user's approval and there is nobody here to give it.");
	}

	let screenshot: ApprovalAsk["screenshot"];
	try {
		const shot = await deps.call("browser_take_screenshot", {
			type: "jpeg",
			...(j.shotTarget ? targetArgs(j.shotTarget) : {}),
		});
		screenshot = imageOf(shot) ?? undefined;
		if (!screenshot && j.shotTarget) {
			screenshot =
				imageOf(await deps.call("browser_take_screenshot", { type: "jpeg" })) ?? undefined;
		}
	} catch {
		screenshot = undefined;
	}

	// Stopped while the gate was looking at the page: no card for a browser that is not Cerea's.
	const stopped = (): GateVerdict | undefined =>
		deps.stopped?.aborted ? { allow: false, message: String(deps.stopped.reason) } : undefined;
	const early = stopped();
	if (early) return early;

	const answer = await deps.approve({
		sentence: j.sentence,
		site: j.site ?? j.classification.targetHost ?? hostOf(currentUrl) ?? currentUrl,
		url: currentUrl === "about:blank" ? undefined : currentUrl.split("#")[0],
		reason: j.classification.reason,
		...(j.action ? { action: j.action } : {}),
		...(allowance ? { siteScope: true } : {}),
		...(again ? { taskScope: true } : {}),
		...(screenshot ? { screenshot } : {}),
	});
	// The stop closed the card, or came with the click: either way nothing can run.
	if (answer.verdict === "aborted")
		return stopped() ?? { allow: false, message: "Aborted by user", aborted: true };
	if (answer.verdict !== "approved") return refusedAnswer(answer.verdict);
	// Stopped from here on: nothing runs, so the card must not stay "Allowed".
	const stoppedAfterAllow = async (): Promise<GateVerdict | undefined> => {
		const verdict = stopped();
		if (verdict) await answer.withdraw?.();
		return verdict;
	};
	const afterAnswer = await stoppedAfterAllow();
	if (afterAnswer) return afterAnswer;

	// The page may have moved while the user decided: what was approved must still be what runs.
	// A read that ran into the stop did not see a changed page.
	if (j.recheck) {
		const unchanged = await j.recheck().catch(async (err) => {
			if (stopped()) return false;
			// Taken over by the user: nothing runs either.
			if (err instanceof TakenOverError) await answer.withdraw?.();
			throw err;
		});
		const afterRecheck = await stoppedAfterAllow();
		if (afterRecheck) return afterRecheck;
		if (!unchanged) {
			return {
				allow: false,
				message:
					"REFUSED (the page changed while the user decided). Nothing was run. Look at the page again and choose, or stop.",
			};
		}
	}
	if (answer.scope === "site" && allowance) {
		state.scopes.add(allowance);
		await deps.scopes?.add(allowance).catch(() => undefined);
	}
	if (answer.scope === "task" && again) deps.taskGrants?.add(again);
	return { allow: true };
}

function imageOf(res: GateCallResult): { mime: string; base64: string } | undefined {
	for (const block of res.content ?? []) {
		if (typeof block !== "object" || block === null) continue;
		const part = block as { type?: unknown; data?: unknown; mimeType?: unknown };
		if (part.type === "image" && typeof part.data === "string") {
			return {
				mime: typeof part.mimeType === "string" ? part.mimeType : "image/png",
				base64: part.data,
			};
		}
	}
	return undefined;
}

// ----- remembering what a result showed ---------------------------------------------------

/** After a call of the model's ran: learn the snapshot, the address, the tabs and the focus from its result. */
export function observePlaywrightResult(
	state: PlaywrightState,
	tool: string,
	args: Record<string, unknown>,
	result: { text: string; isError: boolean }
): void {
	// A refused or failed call still says whether a dialog is open; nothing else is learned from it.
	if (result.isError) {
		state.dialog = parseDialog(result.text);
		return;
	}
	const text = result.text;
	const before = { pageUrl: state.pageUrl };

	const url = parsePageUrl(text);
	if (url) {
		state.pageUrl = url;
		const host = hostOf(url);
		if (host && /^https?:/i.test(url)) state.lastSite = host;
	}

	const snapshot = parseSnapshot(text);
	const moved = url !== undefined && url !== before.pageUrl;
	if (snapshot) {
		state.refs = snapshot.elements;
		state.focus = snapshot.active;
	}
	// A new page starts with nothing focused and no refs the gate knows of: what a snapshot said
	// about the old one says nothing about it. The page's own facts name what is clicked until the
	// model takes a snapshot.
	if (moved && !snapshot) {
		state.focus = undefined;
		state.refs = new Map();
	}
	const diff = snapshot ? undefined : parseDiff(text);
	if (diff) {
		for (const ref of diff.removed) state.refs.delete(ref);
		for (const [ref, el] of diff.added) state.refs.set(ref, el);
		if (diff.active) state.focus = diff.active;
		else if (diff.lostFocus) state.focus = undefined;
	}
	if (!snapshot && tool === "browser_find") {
		const found = parseFound(text);
		if (found) for (const [ref, el] of found) state.refs.set(ref, el);
	}

	const tabs = parseTabs(text, tool === "browser_tabs");
	if (tabs) {
		const grew = tool === "browser_tabs" && args.action === "new";
		const before = state.tabs.length;
		if (grew) {
			const added = tabs.find((t) => t.current)?.index ?? tabs[tabs.length - 1]?.index;
			if (added !== undefined) state.ownedTabs.add(added);
		} else if (tool === "browser_tabs" && args.action === "close") {
			const closed =
				typeof args.index === "number" ? args.index : state.tabs.find((t) => t.current)?.index;
			if (closed !== undefined) {
				const next = new Set<number>();
				for (const i of state.ownedTabs) {
					if (i < closed) next.add(i);
					else if (i > closed) next.add(i - 1);
				}
				state.ownedTabs = next;
			}
		} else if (tool !== "browser_tabs" && tabs.length !== before && before > 0) {
			// A tab opened or closed by the page itself: which index is whose is no longer known.
			state.ownedTabs.clear();
		}
		state.tabs = tabs;
		state.ownedTabs = new Set([...state.ownedTabs].filter((i) => tabs.some((t) => t.index === i)));
	}

	state.dialog = parseDialog(text);

	switch (tool) {
		case "browser_type": {
			const t = targetOf(args);
			if (t && !snapshot) state.focus = t;
			break;
		}
		case "browser_fill_form": {
			const fields = Array.isArray(args.fields) ? args.fields : [];
			const last = fields[fields.length - 1] as Record<string, unknown> | undefined;
			const t = last ? targetOf(last) : undefined;
			if (t && !snapshot) state.focus = t;
			break;
		}
		case "browser_select_option": {
			const t = targetOf(args);
			if (t && !snapshot) state.focus = t;
			break;
		}
		case "browser_click": {
			// A click focuses a field it lands on; anything else leaves no focus the gate can name.
			const t = targetOf(args);
			const role = t && isRefTarget(t) ? state.refs.get(t)?.role : undefined;
			if (!snapshot && !diff && !moved) {
				state.focus =
					t && role && ["textbox", "searchbox", "combobox"].includes(role) ? t : undefined;
			}
			break;
		}
		case "browser_evaluate":
			// A script can move focus anywhere.
			state.focus = undefined;
			break;
	}
}

// ----- the production wiring --------------------------------------------------------------

const FACTS_TIMEOUT_MS = 30_000;

/** The shared folders `cerea-files` lists on the same machine (`path  (note)` per line). */
async function listSharedFolders(
	serverCfg: McpServerConfig,
	signal: AbortSignal | undefined
): Promise<string[] | undefined> {
	const ref = parseLocalServerUrl(serverCfg.url);
	if (!ref) return undefined;
	const res = await callMcpTool(
		{ name: "cerea-files", url: localServerUrl(ref.userId, ref.deviceId, "cerea-files") },
		"list_directory",
		{},
		{ signal, timeoutMs: FACTS_TIMEOUT_MS }
	);
	if (res.isError) return undefined;
	const folders: string[] = [];
	for (const line of res.text.split("\n")) {
		const m = /^(.+?)\s+\((changes allowed|read-only|workspace, read-only|not found)\)\s*$/.exec(
			line
		);
		if (m && m[2] !== "not found") folders.push(m[1]);
	}
	return folders;
}

export interface PlaywrightWiring {
	serverCfg: McpServerConfig;
	client?: Client;
	signal?: AbortSignal;
	sink?: ElicitationSink;
	toolUuid: string;
	userId?: ObjectId;
	conversationId?: string;
	/** The assistant message the call belongs to: limits a `$file` to that branch's files. */
	messageId?: string;
	/** The chat's tool-approval policy; absent (a caller that never set one) asks, never allows. */
	policy?: "always-allow" | "manual";
	unattended?: boolean;
	rules: SiteRules;
	/** The run's "Allow again in this task" grants (`BrowserLeaseScope.grants`). */
	taskGrants?: Set<string>;
	/** Test seams: replace any part of the production wiring. */
	overrides?: Partial<PlaywrightGateDeps>;
}

/** The memory key: one browser per conversation and machine. */
export function playwrightKey(w: Pick<PlaywrightWiring, "serverCfg" | "conversationId">): string {
	return `${w.conversationId ?? "-"}|${w.serverCfg.url}`;
}

export async function playwrightDepsFor(w: PlaywrightWiring): Promise<PlaywrightGateDeps> {
	const ref = parseLocalServerUrl(w.serverCfg.url);
	let scopes: PlaywrightGateDeps["scopes"];
	if (ref && w.conversationId && w.userId) {
		const { mongoKeptStore } = await import("./kept");
		const userId = w.userId;
		const conversationId = w.conversationId;
		scopes = {
			has: (key) => mongoKeptStore.scopeHas(ref.deviceId, userId, conversationId, key),
			add: (key) => mongoKeptStore.scopeAdd(ref.deviceId, userId, conversationId, key),
		};
	}
	const noFiles = ref
		? (await import("#lib/server/code/machines.ts")).deviceMachineCapabilities(ref.deviceId)
				?.browserPipe === true
		: false;
	let uploads: UploadDeps | undefined;
	if (!noFiles && ref && w.conversationId && /^[0-9a-f]{24}$/.test(w.conversationId)) {
		const deviceId = ref.deviceId;
		const conversationId = w.conversationId;
		const messageId = w.messageId;
		uploads = {
			resolve: async (written) => {
				const [{ ObjectId }, { resolveConversationFile }, { browserSettings }] = await Promise.all([
					import("mongodb"),
					import("#lib/server/textGeneration/mcp/fileReferences.ts"),
					import("./settings"),
				]);
				return resolveConversationFile(
					written,
					{ conversationId: new ObjectId(conversationId), ...(messageId ? { messageId } : {}) },
					{ maxBytes: browserSettings().maxFileBytes }
				);
			},
			stage: async (file, signal) => {
				const [{ MachineLink, deviceMachineCapabilities }, { stageFile }] = await Promise.all([
					import("#lib/server/code/machines.ts"),
					import("./stageFile"),
				]);
				if (deviceMachineCapabilities(deviceId)?.browserStage !== true) {
					throw new Error("that computer's galopin is too old to take a file: update it");
				}
				return stageFile(new MachineLink(deviceId), file, signal);
			},
			stageShared: async (path) => {
				const [{ MachineLink, deviceMachineCapabilities }, { stageShared }] = await Promise.all([
					import("#lib/server/code/machines.ts"),
					import("./stageFile"),
				]);
				if (deviceMachineCapabilities(deviceId)?.browserStage !== true) {
					throw new Error("that computer's galopin is too old to take a file: update it");
				}
				return stageShared(new MachineLink(deviceId), path);
			},
		};
	}
	const approve =
		w.sink && !w.unattended
			? createElicitationApprover({
					sink: w.sink,
					toolUuid: w.toolUuid,
					...(w.userId ? { userId: w.userId } : {}),
				})
			: undefined;
	// Taken before the call touches the browser, so a stop at any point of it is seen. Last of
	// what can fail here: whoever got the deps is who ends the watch.
	const watch =
		ref && noFiles ? (await import("./extensionHost")).watchBrowserStop(ref.deviceId) : undefined;
	const stopped = watch?.signal;
	const bound = approve && ((ask: ApprovalAsk) => approve(ask, w.signal, stopped));
	const held = w.taskGrants;
	// One run can use several computers: the url names the computer, so a grant stays on its own.
	const taskGrants: PlaywrightGateDeps["taskGrants"] = held && {
		has: (key) => held.has(`${w.serverCfg.url}\n${key}`),
		add: (key) => void held.add(`${w.serverCfg.url}\n${key}`),
	};
	return {
		...(taskGrants ? { taskGrants } : {}),
		call: (tool, args) =>
			callMcpTool(w.serverCfg, tool, args, {
				client: w.client,
				signal: w.signal,
				timeoutMs: FACTS_TIMEOUT_MS,
			}),
		...(bound ? { approve: bound } : {}),
		...(watch ? { stopped: watch.signal, done: watch.done } : {}),
		rules: w.rules,
		ceiling: ceilingOf(w.policy),
		...(w.unattended ? { unattended: true } : {}),
		...(scopes ? { scopes } : {}),
		sharedFolders: () => listSharedFolders(w.serverCfg, w.signal),
		...(uploads ? { uploads } : {}),
		...(noFiles ? { noFiles } : {}),
		...w.overrides,
	};
}
