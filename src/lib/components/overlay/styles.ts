/**
 * The chat's own dialog language, in one place.
 *
 * These strings were lifted **verbatim** from `mcp/MCPServerManager.svelte`
 * and `mcp/ServerCard.svelte`, which is the design this app already had: an
 * overlay rather than a page, blue-600 as the single accent, gradient cards
 * that tint blue when active, rounded-full status pills, dashed empty states.
 * Knowledge, projects and models were built as prose pages with black
 * buttons and no accent, which is why they looked like a different product.
 *
 * Since ADR 0077 they are expressed through the vendored design tokens
 * (`src/styles/tokens.css`, a byte copy of the console's file) instead of
 * literal Tailwind colours: `bg-accent` reads `var(--colour-accent)` at
 * runtime, so the `.dark` block in that file re-themes every constant here
 * with no `dark:` variant. A palette change lands as a change to that one
 * file — the property that let the console be restyled three times at that
 * price, now shared rather than reimplemented.
 *
 * Kept as constants rather than copied into each screen for the obvious
 * reason: four screens repeating a class list is four screens that drift. The
 * MCP dialog still inlines its own and is deliberately left alone — it is the
 * reference, and rewriting it to import from here would put the definition one
 * step away from the thing that defines it. If it is ever touched, it should
 * adopt these.
 *
 * Three conventions worth knowing before adding to this file. `btn` is a
 * project class, not a Tailwind one. The gradient cards use `bg-linear-to-br`,
 * which is Tailwind 4's spelling of `bg-gradient-to-br` — the older name
 * silently does nothing here. And fills that carry white text use
 * `bg-accent-solid`, the pinned blue-600 step, never `bg-accent`: the text
 * step lifts toward blue-400 in the dark theme for legibility on dark
 * grounds, and a fill that followed it would drop white text under 3:1.
 */

/** Overlay widths: a list is wide, a form is not, a picker is narrower still. */
export const OVERLAY_WIDE = "w-[800px]";
export const OVERLAY_NARROW = "w-[600px]";
/**
 * A picker lists rows, not forms: a name, one truncated meta line and a check
 * never need more than ~340px of text, so 420px is truncation margin for the
 * longest ids rather than the empty width a form overlay carries.
 */
export const OVERLAY_PICKER = "w-[420px]";

export const PANEL = "py-4 sm:p-6";

/**
 * The manager as a workspace tab. Models, MCP servers and knowledge moved from
 * overlays to tabs of `/resources`; the overlay shell (a `Modal`, a backdrop, a
 * close button) is gone, and what used to sit inside it is carried by this
 * card instead — the page draws the scroll, the card draws the surface.
 */
export const EMBEDDED =
	"rounded-lg border border-line bg-surface max-sm:border-0 max-sm:bg-transparent";

/** Title and subtitle block at the top of every overlay. */
export const HEADER = "mb-6";
export const TITLE = "mb-1 text-md font-semibold text-ink";
export const SUBTITLE = "text-sm text-ink-muted";

/** The tinted strip under the header: a count, a state, and the actions. */
export const STRIP =
	"mb-6 flex justify-between rounded-lg p-4 max-sm:flex-col max-sm:gap-4 sm:items-center";
export const STRIP_ACTIVE = "bg-sunken";
export const STRIP_IDLE = "bg-sunken";
/**
 * The icon tile keeps a translucent accent wash rather than the subtle fill,
 * so it still reads as a tile when the strip behind it is the same subtle
 * fill. Callers add `grayscale` when the strip is idle.
 */
export const STRIP_TILE = "flex size-10 items-center justify-center rounded-xl bg-ink/5";
export const STRIP_HEADLINE = "text-sm font-semibold text-ink";
export const STRIP_DETAIL = "text-xs text-ink-muted";

/**
 * Buttons. `PRIMARY` is the only place blue is a fill rather than a tint, and
 * the fill is the pinned solid step — the chat's blue-600 button is the same
 * blue in both themes.
 */
export const PRIMARY =
	"btn flex min-h-9 items-center gap-1.5 rounded-lg bg-accent-solid py-1.5 pr-3 pl-2 text-sm font-medium text-white hover:bg-accent-solid-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";
/** A dialog's action row, stuck to the bottom of the scrolling sheet so Done / Close stays on screen. */
export const SHEET_FOOTER =
	"sticky bottom-0 z-10 -mx-4 -mb-4 mt-4 flex justify-end gap-2 border-t border-line bg-surface px-4 py-3 sm:-mx-6 sm:-mb-6 sm:px-6";
export const SECONDARY =
	"btn min-h-9 gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:bg-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";
/**
 * The one solid destructive button (delete project, delete all chats). The palette has no
 * pinned solid-danger token (the text step lifts in the dark theme, like accent), so the fill is
 * the one place a raw red lives; white text holds 4.5:1 on red-600 in both themes.
 */
export const DANGER_SOLID =
	"btn inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";
/** The smaller pair, for actions inside a card. */
export const CARD_ACTION =
	"flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink hover:bg-hover focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";
/**
 * Destructive actions borrow the danger text tone rather than a red fill, so
 * the hover can deepen the border — a second background step would need a
 * token the palette does not have.
 */
export const CARD_DESTRUCTIVE =
	"flex min-h-8 items-center gap-1.5 rounded-lg border border-danger/25 bg-danger-subtle px-2.5 py-1 text-xs font-medium text-danger hover:border-danger/50 focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";

/**
 * A destructive action inside a list row (Remove, Delete): the small neutral button with danger
 * text, so a list of rows is not a column of red fills. The solid and tinted forms stay for the
 * one action that ends something big.
 */
export const CARD_ACTION_DANGER =
	"flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs font-medium text-danger hover:bg-danger-subtle focus-visible:shadow-focus focus-visible:outline-hidden disabled:opacity-50 max-sm:min-h-11";

/** A section of cards, with its count in the heading. */
export const SECTION_TITLE = "mb-3 text-sm font-medium text-ink";
export const GRID = "grid grid-cols-1 gap-3 md:grid-cols-2";
export const STACK = "space-y-5";

/**
 * A card. `active` is the blue-tinted state — the selected server, the model
 * this chat runs on, a knowledge base attached to what is being edited. The
 * gradient washes use opacity modifiers on the tokens, so they follow the
 * theme the same way the grounds do.
 */
export function card(active: boolean): string {
	return active
		? "rounded-lg border transition-colors border-line-strong bg-sunken"
		: "rounded-lg border transition-colors border-line bg-surface";
}
export const CARD_BODY = "px-4 py-3.5";
export const CARD_TITLE = "truncate font-medium text-ink";
export const CARD_SUBTITLE = "truncate text-sm text-ink-muted";

/**
 * Status pills. The tone names are the states this app actually shows. Text
 * tones sit at the 700 step, not the chat's old 600: blue-600 on blue-100 is
 * 4.2:1 and green-600 on green-100 is 3.0:1, both under the 4.5:1 floor the
 * shared palette holds; the 700 steps clear it on the same fills.
 */
export const PILL =
	"inline-flex shrink-0 items-center gap-1 rounded-full py-0.5 pr-2 pl-1.5 text-xs font-medium whitespace-nowrap";
export const PILL_TONES = {
	good: "bg-ok-subtle text-ok",
	busy: "bg-sunken text-ink-muted",
	bad: "bg-danger-subtle text-danger",
	warn: "bg-warn-subtle text-warn",
	neutral: "bg-sunken text-ink-muted",
} as const;
export type PillTone = keyof typeof PILL_TONES;

/** Never dashed: an empty list is a quiet sunken block that says what to do next. */
export const EMPTY =
	"flex flex-col items-center justify-center rounded-lg bg-sunken p-8 text-center";
export const EMPTY_ICON = "mb-3 size-12 text-ink-faint";
export const EMPTY_TITLE = "mb-1 text-sm font-medium text-ink";
export const EMPTY_DETAIL = "mb-4 text-xs text-ink-muted";

/** The closing note every MCP view ends on. */
export const TIPS = "rounded-lg bg-sunken p-4";
export const TIPS_TITLE = "mb-2 text-sm font-medium text-ink";
export const TIPS_LIST = "space-y-1 text-xs text-ink-muted";

/**
 * Form controls, in the same idiom as the add-server form. Focus is the field's own border in the
 * accent colour, never a ring around it: a field as wide as its scrolling column gets the ring cut
 * off at both sides.
 */
export const LABEL = "mb-1.5 block text-sm font-medium text-ink";
export const INPUT =
	"min-h-9 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-faint focus:border-accent focus:outline-hidden disabled:opacity-60 max-sm:min-h-11";
export const HINT = "mt-1 text-xs text-ink-faint";
export const SEARCH =
	"min-h-9 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm placeholder:text-ink-faint focus:border-accent focus:outline-hidden max-sm:min-h-11";
export const ERROR =
	"rounded-lg border border-danger/25 bg-danger-subtle px-3 py-2 text-sm text-danger";
export const NOTICE = "rounded-lg bg-hover px-3 py-2 text-xs text-ink-muted";
/** The one notice that does need the user (a warning, a setting that is off): the `warn` tones, no rail. */
export const NOTICE_WARN =
	"rounded-lg border border-warn/20 bg-warn-subtle px-3 py-2 text-xs text-warn";

/**
 * Menus and popovers (Bits UI `DropdownMenu`, `Select`, `Popover`), one look: a card on `md`
 * elevation, a hairline border, items that highlight with the neutral hover fill. The same
 * classes shadcn-svelte ships for its dropdown, expressed through the tokens, so a menu looks
 * the same wherever it opens. Bits UI supplies the behaviour (focus, typeahead, keyboard,
 * dismissal); these only dress it. `app-menu` marks a menu for the desktop's smaller text
 * (`main.css`).
 */
export const MENU_CONTENT =
	"app-menu z-50 rounded-lg border border-line bg-raised p-1 text-ink shadow-md";
export const MENU_ITEM =
	"flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm text-ink select-none focus-visible:outline-hidden data-highlighted:bg-hover data-disabled:cursor-default data-disabled:text-ink-faint sm:min-h-8";
export const MENU_SUBTRIGGER = `${MENU_ITEM} data-[state=open]:bg-hover`;
/** A one-line description under a menu item's label. */
export const MENU_HINT = "text-xs text-ink-muted";

/** A segmented control (the sidebar tabs, the agent panels, the permission mode). */
export const SEGMENTS = "inline-flex rounded-lg bg-hover p-1";
export const SEGMENT =
	"flex items-center gap-1.5 rounded-md px-2.5 text-sm font-medium text-ink-muted transition-colors hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden";
export const SEGMENT_ON = "bg-surface text-ink shadow-sm dark:bg-raised";

/**
 * Page chrome for Settings, Resources, Tools and Admin: one header, one tab strip, one section
 * rhythm, so the four read as the same product. The page title is `text-lg` semibold (never the
 * old 29px `text-xl`); the tabs are an underline strip on desktop (the section switcher takes over
 * on a phone); a section is a calm card with a sentence-case title and one muted line.
 */
export const PAGE_FRAME =
	"mx-auto flex h-full min-h-0 w-full max-w-5xl flex-col gap-5 px-4 py-5 sm:px-6";
export const PAGE_TITLE = "text-lg font-semibold text-ink";
export const PAGE_SUBTITLE = "text-sm text-ink-muted";
export const PAGE_BODY = "scrollbar-custom min-h-0 flex-1 overflow-y-auto";
/** Section card: 16px padding, 12px between its rows. */
export const SECTION_CARD = "rounded-lg border border-line bg-surface p-4";
export const SECTION_HEADING = "text-sm font-medium text-ink";
export const SECTION_LEDE = "mt-0.5 text-xs text-ink-muted";
/** A row inside a section card: label and hint on the left, the control on the right; stacks on a phone. */
export const ROW =
	"flex min-h-11 items-center justify-between gap-3 py-3 max-sm:flex-col max-sm:items-stretch max-sm:gap-2 sm:min-h-9";

/**
 * Tabs (Bits UI `Tabs`, or a row of links that behave as tabs): an underline strip, accent only on
 * the selected tab. 40px tall, 44px on a phone.
 */
export const TABS_LIST = "flex flex-wrap gap-1 border-b border-line";
export const TAB =
	"-mb-px flex min-h-10 items-center gap-1.5 border-b-2 px-3 text-sm font-medium transition-colors focus-visible:shadow-focus focus-visible:outline-hidden max-sm:min-h-11";
export const TAB_ON = "border-accent text-accent";
export const TAB_OFF = "border-transparent text-ink-muted hover:text-ink";

/** A select (Bits UI `Select`): the trigger reads as an input, the popup is a menu. */
export const SELECT_TRIGGER =
	"flex min-h-9 w-full items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-1.5 text-left text-sm text-ink focus-visible:border-accent focus-visible:outline-hidden disabled:opacity-60 data-placeholder:text-ink-faint max-sm:min-h-11";
export const SELECT_CONTENT = `${MENU_CONTENT} max-h-72 min-w-(--bits-select-anchor-width) overflow-y-auto`;
export const SELECT_ITEM = `${MENU_ITEM} justify-between data-selected:font-medium`;

/**
 * A native `<select>` in the same dress as an input. Native on purpose: a phone opens its own
 * picker, tests and assistive tech drive it as a `select`, and nothing is re-implemented. The
 * Bits UI `Select` recipe above is for a popup that needs content a native one cannot hold.
 */
export const SELECT_NATIVE =
	"min-h-9 max-w-full appearance-none rounded-lg border border-line bg-surface bg-[url(data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20width=%2716%27%20height=%2716%27%20viewBox=%270%200%2024%2024%27%20fill=%27none%27%20stroke=%27%23808080%27%20stroke-width=%271.75%27%20stroke-linecap=%27round%27%20stroke-linejoin=%27round%27%3E%3Cpath%20d=%27m6%209%206%206%206-6%27/%3E%3C/svg%3E)] bg-position-[right_0.75rem_center] bg-no-repeat py-1.5 pr-9 pl-3 text-sm text-ink focus-visible:border-accent focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-60 max-sm:min-h-11 max-sm:w-full";

/** A switch (Bits UI `Switch`): 36x20 track, neutral off, accent on, white thumb. */
export const SWITCH_ROOT =
	"inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-line-strong transition-colors focus-visible:shadow-focus focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-accent-solid";
export const SWITCH_THUMB =
	"pointer-events-none block size-4 translate-x-0.5 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-4";

/** Dialogs (Bits UI `Dialog` / `AlertDialog`): a scrim, a 12px card on `md` elevation, a sheet on a phone. */
export const DIALOG_SCRIM = "bg-black/40";
/** The dialog surface itself, shared by `Modal` and the Bits UI content below. */
export const DIALOG_SURFACE = "border border-line bg-surface text-ink shadow-md outline-hidden";
export const DIALOG_OVERLAY = `fixed inset-0 z-50 ${DIALOG_SCRIM}`;
export const DIALOG_CONTENT = `fixed z-50 flex max-h-[90dvh] flex-col gap-4 overflow-y-auto ${DIALOG_SURFACE} p-4 max-sm:inset-x-0 max-sm:bottom-0 max-sm:rounded-t-lg sm:top-1/2 sm:left-1/2 sm:w-full sm:max-w-md sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-lg sm:p-6`;
export const DIALOG_TITLE = "text-md font-semibold text-ink";
export const DIALOG_DESCRIPTION = "text-sm text-ink-muted";
export const DIALOG_FOOTER = "flex justify-end gap-2 max-sm:flex-col-reverse";

/** A tooltip (Bits UI `Tooltip`): small, `raised`, never a coloured box. */
export const TOOLTIP_CONTENT =
	"z-50 max-w-64 rounded-md border border-line bg-raised px-2 py-1 text-xs text-ink shadow-md";
