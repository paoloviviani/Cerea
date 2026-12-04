/**
 * The look of every CodeMirror view in the /code panel (the file editor, the
 * compare view, the git diff). Colours are Cerea's tokens (`--color-*`, which
 * switch with the theme), so a dark page gives a dark editor and the search
 * panel matches the rest of the app. Sizes are for a phone first: inputs are
 * 16px (iOS zooms in on anything smaller) and buttons are at least 36px tall.
 */
import { Compartment, type Extension } from "@codemirror/state";
import type * as CmView from "@codemirror/view";
import type * as CmLanguage from "@codemirror/language";
import type * as OneDark from "@codemirror/theme-one-dark";

/** Whether the page is in its dark theme right now (`switchTheme` keeps the class). */
export function pageIsDark(): boolean {
	return document.documentElement.classList.contains("dark");
}

/**
 * Syntax colours that follow the page theme, live: CodeMirror's default style
 * on a light page, One Dark's highlight style (colours only; the chrome stays
 * Cerea's) on a dark one. A plugin watches the page's `dark` class (set by the
 * theme switch, which itself follows the system setting) and swaps the style
 * and the editor's dark flag without rebuilding the view.
 */
/** Search matches and the selected one: clear on both themes (an outline, not
 * only a tint, so the selected match stands out from the others). */
function matchTheme(cmView: typeof CmView, dark: boolean): Extension {
	return cmView.EditorView.theme(
		dark
			? {
					".cm-searchMatch": {
						backgroundColor: "rgba(250, 204, 21, 0.4)",
						outline: "1px solid rgba(250, 204, 21, 0.8)",
						color: "#fff",
					},
					".cm-searchMatch.cm-searchMatch-selected": {
						backgroundColor: "rgba(251, 146, 60, 0.6)",
						outline: "2px solid rgb(253, 186, 116)",
						color: "#fff",
					},
					".cm-selectionMatch": { backgroundColor: "rgba(147, 197, 253, 0.3)" },
				}
			: {
					".cm-searchMatch": {
						backgroundColor: "rgba(250, 204, 21, 0.45)",
						outline: "1px solid rgba(202, 138, 4, 0.7)",
					},
					".cm-searchMatch.cm-searchMatch-selected": {
						backgroundColor: "rgba(249, 115, 22, 0.45)",
						outline: "2px solid rgb(234, 88, 12)",
					},
					".cm-selectionMatch": { backgroundColor: "rgba(59, 130, 246, 0.22)" },
				},
		{ dark }
	);
}

export function themedHighlighting(
	cmView: typeof CmView,
	cmLanguage: typeof CmLanguage,
	oneDark: typeof OneDark
): Extension {
	const compartment = new Compartment();
	const styleFor = (dark: boolean): Extension => [
		matchTheme(cmView, dark),
		cmLanguage.syntaxHighlighting(
			dark ? oneDark.oneDarkHighlightStyle : cmLanguage.defaultHighlightStyle,
			{
				fallback: true,
			}
		),
	];
	const watcher = cmView.ViewPlugin.fromClass(
		class {
			observer: MutationObserver;
			constructor(view: CmView.EditorView) {
				this.observer = new MutationObserver(() => {
					view.dispatch({ effects: compartment.reconfigure(styleFor(pageIsDark())) });
				});
				this.observer.observe(document.documentElement, {
					attributes: true,
					attributeFilter: ["class", "data-theme"],
				});
			}
			destroy() {
				this.observer.disconnect();
			}
		}
	);
	return [compartment.of(styleFor(pageIsDark())), watcher];
}

const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

export function editorTheme(cmView: typeof CmView): Extension {
	return cmView.EditorView.theme({
		"&": { fontSize: "12px", backgroundColor: "transparent", color: "var(--color-ink)" },
		"&.cm-focused": { outline: "none" },
		".cm-scroller": { fontFamily: MONO },
		".cm-content": { fontFamily: MONO, caretColor: "var(--color-ink)" },
		".cm-gutters": {
			backgroundColor: "transparent",
			border: "none",
			color: "var(--color-ink-faint)",
		},
		".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--color-ink) 5%, transparent)" },
		".cm-activeLineGutter": {
			backgroundColor: "color-mix(in srgb, var(--color-ink) 7%, transparent)",
		},
		".cm-hit-line": { backgroundColor: "rgba(245, 158, 11, 0.25)" },
		"&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
			backgroundColor: "color-mix(in srgb, var(--color-accent) 28%, transparent)",
		},
		".cm-foldPlaceholder": {
			backgroundColor: "var(--color-sunken)",
			border: "1px solid var(--color-line)",
			color: "var(--color-ink-muted)",
		},
		// The search / go to line panel (@codemirror/search).
		".cm-panels": {
			backgroundColor: "var(--color-sunken)",
			color: "var(--color-ink)",
			borderColor: "var(--color-line)",
			fontFamily: "inherit",
		},
		".cm-panels-top": {
			borderBottom: "1px solid var(--color-line)",
			// Below a sticky toolbar when the viewer has one (CodeFileViewer sets it).
			top: "var(--file-bar-h, 0px)",
		},
		".cm-panel.cm-search": {
			display: "flex",
			flexWrap: "wrap",
			alignItems: "center",
			gap: "6px",
			padding: "6px 36px 6px 8px",
			position: "relative",
			fontSize: "13px",
		},
		".cm-panel.cm-search br": { display: "none" },
		".cm-panel.cm-search .cm-textfield": {
			flex: "1 1 8rem",
			minWidth: "0",
			minHeight: "36px",
			margin: "0",
			padding: "0 8px",
			fontSize: "16px",
			color: "var(--color-ink)",
			backgroundColor: "var(--color-surface)",
			border: "1px solid var(--color-line-strong)",
			borderRadius: "6px",
		},
		".cm-panel.cm-search .cm-button": {
			minHeight: "36px",
			margin: "0",
			padding: "0 10px",
			fontSize: "13px",
			color: "var(--color-ink)",
			backgroundImage: "none",
			backgroundColor: "var(--color-surface)",
			border: "1px solid var(--color-line-strong)",
			borderRadius: "6px",
			cursor: "pointer",
		},
		".cm-panel.cm-search .cm-button:hover": { backgroundColor: "var(--color-raised)" },
		".cm-panel.cm-search label": {
			display: "inline-flex",
			alignItems: "center",
			gap: "4px",
			minHeight: "28px",
			fontSize: "12px",
			color: "var(--color-ink-muted)",
			// The options sit on their own row under the find and replace rows.
			order: "3",
		},
		".cm-panel.cm-search [name=close]": {
			position: "absolute",
			top: "4px",
			right: "4px",
			width: "32px",
			height: "32px",
			fontSize: "18px",
			color: "var(--color-ink-muted)",
			backgroundColor: "transparent",
			border: "none",
			cursor: "pointer",
		},
		// The go to line prompt (a dialog panel at the bottom).
		".cm-dialog": { padding: "6px 40px 6px 8px", fontSize: "13px" },
		".cm-dialog form": { display: "flex", alignItems: "center", gap: "6px" },
		".cm-dialog label": {
			display: "flex",
			flex: "1",
			alignItems: "center",
			gap: "6px",
			fontSize: "13px",
		},
		".cm-dialog .cm-textfield": {
			flex: "1",
			minWidth: "0",
			minHeight: "36px",
			padding: "0 8px",
			fontSize: "16px",
			color: "var(--color-ink)",
			backgroundColor: "var(--color-surface)",
			border: "1px solid var(--color-line-strong)",
			borderRadius: "6px",
		},
		".cm-dialog .cm-button": {
			minHeight: "36px",
			padding: "0 12px",
			fontSize: "13px",
			color: "var(--color-ink)",
			backgroundImage: "none",
			backgroundColor: "var(--color-surface)",
			border: "1px solid var(--color-line-strong)",
			borderRadius: "6px",
			cursor: "pointer",
		},
		".cm-dialog-close": {
			top: "4px",
			right: "4px",
			width: "32px",
			height: "32px",
			fontSize: "18px",
			color: "var(--color-ink-muted)",
			cursor: "pointer",
		},
		".cm-tooltip": {
			backgroundColor: "var(--color-surface)",
			color: "var(--color-ink)",
			border: "1px solid var(--color-line-strong)",
			borderRadius: "6px",
		},
		".cm-tooltip-autocomplete > ul": { fontFamily: MONO, fontSize: "12px" },
		".cm-tooltip-autocomplete ul li[aria-selected]": {
			backgroundColor: "var(--color-accent-subtle)",
			color: "var(--color-ink)",
		},
	});
}
