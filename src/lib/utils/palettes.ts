/**
 * The colour palettes a person can choose in Settings → Appearance.
 *
 * Three independent choices, stored on the person's settings and applied as
 * `data-accent` / `data-sidebar` / `data-background` on `<html>` (the CSS is `src/styles/palettes.css`).
 * The background tone is not a choice: every page uses the warm tone (it is the unattributed `<html>`).
 * The defaults are the look the app has always had, and they are the
 * *absence* of an attribute — so a person who never opens the picker, and a
 * page rendered before their settings are known, is exactly the unthemed app.
 */

export const ACCENTS = ["blue", "violet", "teal", "green", "rose", "orange"] as const;

/** The sidebar's surface: a distinct surface (the default), or flat on the page ground. */
export const SIDEBARS = ["flat", "contrast"] as const;
/** The decoration behind the main area, drawn from the accent. */
export const BACKGROUNDS = ["none", "glow", "bold", "starlight"] as const;
/** The system settings that switch every background pattern off (appearance.css). */
export const PATTERN_OFF_QUERY = "(prefers-reduced-transparency: reduce), (prefers-contrast: more)";

export type Accent = (typeof ACCENTS)[number];
export type Sidebar = (typeof SIDEBARS)[number];
export type Background = (typeof BACKGROUNDS)[number];

export const DEFAULT_ACCENT: Accent = "blue";
export const DEFAULT_SIDEBAR: Sidebar = "contrast";
export const DEFAULT_BACKGROUND: Background = "none";

/**
 * Swatch colours for the picker: the accent's solid fill, dark enough to carry a white checkmark.
 * Fixed, not read from the live theme — a swatch must show what it *would* paint, not what is
 * currently selected. (Keep in step with `--colour-accent-solid` in palettes.css; the test checks.)
 */
export const ACCENT_SWATCHES: Record<Accent, string> = {
	blue: "#2563eb",
	violet: "#7f22fe",
	teal: "#00786f",
	green: "#008236",
	rose: "#ec003f",
	orange: "#ca3500",
};

/** An unknown or missing value is "not chosen", never an error: settings written by a newer build must not break an older one. */
export function parseAccent(value: unknown): Accent | undefined {
	return ACCENTS.find((a) => a === value);
}

export function parseSidebar(value: unknown): Sidebar | undefined {
	return SIDEBARS.find((v) => v === value);
}

export function parseBackground(value: unknown): Background | undefined {
	// "mesh" was Glow's name on test builds before 0.48.0; read it as Glow.
	if (value === "mesh") return "glow";
	// "dots" is gone: a saved "dots" reads as no pattern (it is not in BACKGROUNDS).
	return BACKGROUNDS.find((v) => v === value);
}

type PaletteChoice = {
	accent?: unknown;
	sidebar?: unknown;
	background?: unknown;
};

/** The attributes for `<html>`: nothing at all for the defaults. */
export function paletteAttributes(settings: PaletteChoice): string {
	const accent = parseAccent(settings.accent);
	const sidebar = parseSidebar(settings.sidebar);
	const background = parseBackground(settings.background);
	return [
		accent && accent !== DEFAULT_ACCENT ? `data-accent="${accent}"` : "",
		sidebar && sidebar !== DEFAULT_SIDEBAR ? `data-sidebar="${sidebar}"` : "",
		background && background !== DEFAULT_BACKGROUND ? `data-background="${background}"` : "",
	]
		.filter(Boolean)
		.join(" ");
}

/** The same choice applied live, from the picker. */
export function applyPalette(root: HTMLElement, choice: PaletteChoice) {
	const set = (name: string, value: string | undefined, fallback: string) => {
		if (value && value !== fallback) root.setAttribute(name, value);
		else root.removeAttribute(name);
	};
	set("data-accent", parseAccent(choice.accent), DEFAULT_ACCENT);
	set("data-sidebar", parseSidebar(choice.sidebar), DEFAULT_SIDEBAR);
	set("data-background", parseBackground(choice.background), DEFAULT_BACKGROUND);
}
