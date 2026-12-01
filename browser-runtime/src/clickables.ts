/**
 * Clickable things the aria snapshot does not list.
 *
 * Playwright's snapshot drops an inline element that has no role (`<a>` without an `href`,
 * `<span ng-click>`): its text is folded into the parent cell or paragraph and its pointer cursor is
 * lost. Single-page apps are full of them (a project name that is a link only by its click
 * handler). The runtime reads them itself, from the DOM, with fixed code: the page never runs
 * anything of the agent's, and the agent only ever gets a ref (`c1`, `c2`, ...) it can click
 * through the normal classified action.
 *
 * What counts: an element with no role of its own (not a native control, not an ARIA widget, not
 * inside one) that shows a pointer cursor or carries a click-handler attribute (`onclick`,
 * `ng-click`, `@click`, ...), is visible, has a short text, and holds nothing else to click. Of
 * nested candidates only the outermost is kept.
 */

import type { AriaChild, AriaNode } from "./tree.ts";

export interface ClickableInfo {
	text: string;
	tag: string;
	box: { x: number; y: number; width: number; height: number };
}

export const MAX_CLICKABLES = 120;
export const CLICKABLE_REF = /^c[1-9][0-9]*$/;

/**
 * Runs in the page. With no argument: the list. With an index: the element at that position, so
 * both calls see the same order. Must stay self-contained (it is serialised into the page).
 */
export function collectClickables(pick?: number): ClickableInfo[] | Element | null {
	const NATIVE =
		"a[href],button,input,select,textarea,summary,option,label,audio[controls],video[controls]";
	const ROLES =
		"[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton],[role=treeitem],[role=listbox]";
	const HANDLERS = [
		"onclick",
		"ng-click",
		"data-ng-click",
		"x-ng-click",
		"@click",
		"v-on:click",
		"(click)",
	];
	const hasHandler = (el: Element) => HANDLERS.some((a) => el.hasAttribute(a));
	const visible = (el: Element) => {
		const style = getComputedStyle(el);
		if (style.visibility === "hidden" || style.display === "none") return false;
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0;
	};
	const textOf = (el: Element) =>
		(
			(el as HTMLElement).innerText ||
			el.getAttribute("aria-label") ||
			el.getAttribute("title") ||
			""
		)
			.replace(/\s+/g, " ")
			.trim();
	const candidates: Element[] = [];
	for (const el of Array.from(document.body?.querySelectorAll("*") ?? [])) {
		if (el.matches(NATIVE) || el.matches(ROLES) || el.closest(`${NATIVE},${ROLES}`)) continue;
		if (!(getComputedStyle(el).cursor === "pointer" || hasHandler(el))) continue;
		if (!visible(el)) continue;
		if (el.querySelector(`${NATIVE},${ROLES}`)) continue;
		const text = textOf(el);
		if (!text || text.length > 300) continue;
		candidates.push(el);
	}
	const set = new Set(candidates);
	const kept = candidates.filter((el) => {
		for (let p = el.parentElement; p; p = p.parentElement) if (set.has(p)) return false;
		return true;
	});
	const picked = kept.slice(0, 120);
	if (pick !== undefined) return picked[pick] ?? null;
	return picked.map((el) => {
		const r = el.getBoundingClientRect();
		return {
			text: textOf(el).slice(0, 120),
			tag: el.tagName.toLowerCase(),
			box: {
				x: Math.round(r.x),
				y: Math.round(r.y),
				width: Math.round(r.width),
				height: Math.round(r.height),
			},
		};
	});
}

const contains = (b: NonNullable<AriaNode["box"]>, x: number, y: number) =>
	x >= b.x - 1 && x <= b.x + b.width + 1 && y >= b.y - 1 && y <= b.y + b.height + 1;

/** The deepest node whose box holds the point, and the chain above it. */
function deepest(nodes: AriaChild[], x: number, y: number): AriaNode | undefined {
	let best: AriaNode | undefined;
	for (const n of nodes) {
		if (typeof n === "string" || !n.box || !contains(n.box, x, y)) continue;
		best = (n.children ? deepest(n.children, x, y) : undefined) ?? n;
		break;
	}
	return best;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Puts the clickables into the tree as nodes of role `clickable` with a `c<N>` ref, in the cell or
 * block that holds them (its own text is split around them). Returns what was added, in order.
 * An element the snapshot already lists (an interactive node's box) is not added twice.
 */
export function placeClickables(
	roots: AriaNode[],
	items: ClickableInfo[],
	isInteractive: (n: AriaNode) => boolean
): Array<{ ref: string; text: string }> {
	const placed: Array<{ ref: string; text: string }> = [];
	items.forEach((item, i) => {
		const cx = item.box.x + item.box.width / 2;
		const cy = item.box.y + item.box.height / 2;
		const holder = deepest(roots, cx, cy);
		if (!holder || isInteractive(holder)) return;
		const ref = `c${i + 1}`;
		const node: AriaNode = {
			role: "clickable",
			name: item.text,
			ref,
			cursor: "pointer",
			box: item.box,
		};
		placed.push({ ref, text: item.text });
		const split = (source: string): AriaChild[] | undefined => {
			const at = norm(source).indexOf(item.text);
			if (at < 0) return undefined;
			const flat = norm(source);
			const before = flat.slice(0, at).trim();
			const after = flat.slice(at + item.text.length).trim();
			return [...(before ? [before] : []), node, ...(after ? [after] : [])];
		};
		if (holder.children === undefined) {
			const parts = split(holder.text ?? holder.name ?? "");
			holder.children = parts ?? [node];
			delete holder.text;
			return;
		}
		const index = holder.children.findIndex((c) => typeof c === "string" && split(c) !== undefined);
		if (index >= 0) {
			holder.children.splice(index, 1, ...split(holder.children[index] as string)!);
		} else holder.children.push(node);
	});
	return placed;
}

const area = (b: NonNullable<AriaNode["box"]>) => b.width * b.height;

/**
 * The listed node for a box: `ref` for one that is the element itself (same box within 2 px),
 * else `inside` for the smallest listed node around it.
 */
export function refsFor(
	roots: AriaChild[],
	box: { x: number; y: number; width: number; height: number }
): { ref?: string; inside?: string } {
	let exact: AriaNode | undefined;
	let around: AriaNode | undefined;
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	const walk = (nodes: AriaChild[]) => {
		for (const n of nodes) {
			if (typeof n === "string") continue;
			if (n.ref && n.box) {
				const same =
					Math.abs(n.box.x - box.x) <= 2 &&
					Math.abs(n.box.y - box.y) <= 2 &&
					Math.abs(n.box.width - box.width) <= 2 &&
					Math.abs(n.box.height - box.height) <= 2;
				if (same && (!exact || area(n.box) <= area(exact.box!))) exact = n;
				else if (contains(n.box, cx, cy) && (!around || area(n.box) < area(around.box!)))
					around = n;
			}
			if (n.children) walk(n.children);
		}
	};
	walk(roots);
	return {
		...(exact ? { ref: exact.ref } : {}),
		...(!exact && around ? { inside: around.ref } : {}),
	};
}
