/**
 * The look of every CodeMirror view in the /code panel (the file editor, the
 * compare view, the git diff). Colours are Cerea's tokens (`--color-*`, which
 * switch with the theme), so a dark page gives a dark editor and the search
 * panel matches the rest of the app. Sizes are for a phone first: inputs are
 * 16px (iOS zooms in on anything smaller) and buttons are at least 36px tall.
 */
import type { Extension } from "@codemirror/state";
import type * as CmView from "@codemirror/view";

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
		".cm-selectionMatch": {
			backgroundColor: "color-mix(in srgb, var(--color-accent) 22%, transparent)",
		},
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
		".cm-panels-top": { borderBottom: "1px solid var(--color-line)" },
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
		".cm-searchMatch": { backgroundColor: "rgba(245, 158, 11, 0.3)" },
		".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgba(245, 158, 11, 0.55)" },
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
