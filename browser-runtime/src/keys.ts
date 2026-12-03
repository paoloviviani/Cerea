/** Key names as the page sees them, so a rule cannot be dodged by another spelling of Enter. */

const MODIFIERS = new Set([
	"control",
	"ctrl",
	"shift",
	"alt",
	"meta",
	"command",
	"cmd",
	"controlormeta",
	"altgraph",
]);

export interface ParsedKey {
	/** Canonical name: NumpadEnter and Return are Enter; " " and Spacebar are Space. */
	base: string;
	/** Modifier names that came with it (normalised to Playwright's spelling is not needed). */
	modifiers: string[];
}

export function parseKey(key: string): ParsedKey {
	if (key === " ") return { base: "Space", modifiers: [] };
	// "Control++" is Control and "+"; split on a plus that has something after it.
	const parts =
		key.endsWith("+") && key.length > 1
			? [...key.slice(0, -2).split("+").filter(Boolean), "+"]
			: key.split("+");
	const base = parts.pop() ?? "";
	const modifiers = parts.filter((p) => MODIFIERS.has(p.toLowerCase()));
	const lower = base.toLowerCase();
	let name = base;
	if (lower === "numpadenter" || lower === "return" || lower === "enter") name = "Enter";
	else if (lower === "space" || lower === "spacebar" || base === " ") name = "Space";
	return { base: name, modifiers };
}

/** The spelling Playwright accepts for a key as sent. */
export function playwrightKey(key: string): string {
	return key === " " ? "Space" : key.replace(/\+ $/, "+Space").replace(/^ $/, "Space");
}

/** Select all, undo and redo: the modifier that does them is Control, or Command on a Mac. */
const EDIT_KEYS = new Set(["a", "z", "y"]);
const EDIT_MODIFIER = /^(control|ctrl|meta|cmd|command|mod)$/i;

/**
 * The key as Playwright should press it. A model that writes `Control+a` means "select all",
 * which on a Mac is `Meta+a` (there `Control+a` moves to the start of the line), so the edit
 * shortcuts are sent as `ControlOrMeta+` and Playwright picks the one the computer uses.
 */
export function platformKey(key: string): string {
	const parts = playwrightKey(key).split("+");
	if (parts.length < 2) return playwrightKey(key);
	const base = parts[parts.length - 1];
	const mods = parts.slice(0, -1);
	if (!EDIT_KEYS.has(base.toLowerCase())) return playwrightKey(key);
	if (!mods.some((m) => EDIT_MODIFIER.test(m))) return playwrightKey(key);
	return [...mods.filter((m) => !EDIT_MODIFIER.test(m)), "ControlOrMeta", base].join("+");
}
