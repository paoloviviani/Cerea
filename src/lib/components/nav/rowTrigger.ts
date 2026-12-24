/**
 * The ⋯ button of a row in the sidebar's date list, the same on a chat's and on a session's row so
 * that the two line up: always there below `md` and where there is no hover; with hover it shows
 * on hover, keyboard focus and while its menu is open.
 */
export const LIST_ROW_TRIGGER =
	"flex size-6 shrink-0 items-center justify-center rounded-md text-ink-faint hover:bg-selected hover:text-ink focus-visible:shadow-focus focus-visible:outline-hidden data-[state=open]:bg-selected data-[state=open]:text-ink md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100";

/** Added where a badge or mark sits at the row's edge until the menu is wanted. */
export const LIST_ROW_TRIGGER_BESIDE_BADGE =
	"md:-ml-2 md:w-0.5 md:group-hover:ml-0 md:group-hover:w-6 md:focus-visible:ml-0 md:focus-visible:w-6 md:data-[state=open]:ml-0 md:data-[state=open]:w-6 md:[@media(hover:none)]:ml-0 md:[@media(hover:none)]:w-6 md:[@media(hover:none)]:opacity-100";
