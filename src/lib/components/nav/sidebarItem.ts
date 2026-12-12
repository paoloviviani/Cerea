/**
 * The stand-alone rows at the top of a sidebar tree (Schedules): one address, the same shape in the
 * chat tree (`NavMenu`) and the agents tree (`CodeNavTree`), so the two can never drift. A button
 * uses the same classes; block layout comes from the caller (`w-full` for a full-width row).
 */
export const SIDEBAR_ITEM =
	"flex h-8 items-center gap-1.5 rounded-lg px-2 text-sm text-ink-muted hover:bg-hover";
export const SIDEBAR_ITEM_ACTIVE =
	"flex h-8 items-center gap-1.5 rounded-lg px-2 text-sm bg-sunken font-semibold text-ink";
