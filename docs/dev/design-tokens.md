# Design tokens and the look (design refresh, #584)

`src/styles/tokens.css` is the single file that owns the look. It is shared with Pystino's console
(a byte copy; `tokens.drift.test.ts` compares them when the sibling checkout is present), so every
change to it is **additive** and followed by a copy over there. Cerea's own `main.css` repeats the
`@theme inline` mapping, so a new token needs a line in both places.

## What the refresh added

| Token                                                              | Utility                   | Use                                                                                                                                                            |
| ------------------------------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--text-greeting` (fluid 1.75-2.5rem, one step above the headings) | `text-greeting`           | The greeting on a new chat, and any empty state that speaks first. Always `font-semibold`. Nothing else is this big.                                           |
| `--weight-semibold` (600)                                          | `font-semibold`           | Display and emphasis.                                                                                                                                          |
| `--radius-card` (24px)                                             | `rounded-card`            | The composer and any card that is the one thing a screen is about. Menus, cards in a list and panes stay `rounded-lg` (16px) or `rounded-md`.                  |
| `--colour-hover`, `--colour-selected`                              | `bg-hover`, `bg-selected` | Neutral, translucent fills for a hovered and a selected row (sidebar, menus, ghost buttons). Colour is for actions and states, not for "this row is selected". |
| `--shadow-sm`, `--shadow-md` (retuned)                             | `shadow-sm`, `shadow-md`  | Two elevations only: `sm` lifts what a screen is about (composer, a card); `md` floats what is above the screen (menu, popover, dialog).                       |
| `--icon-stroke` (1.75)                                             | none                      | Applied in `main.css` to every Lucide glyph. A component never picks a stroke width.                                                                           |

## Scales to use

- **Type:** `text-xxs` 11, `text-xs` 13, `text-sm` 15, `text-smd` 16, `text-base` 17, `text-md`, `text-lg`, `text-xl`, then `text-greeting`.
  Menus and rows are `text-sm`; chips `text-sm` in the composer, `text-xs` elsewhere.
- **Space:** Tailwind's 4px steps; `--space-1..7` are the same scale for CSS that does not use Tailwind.
  Inside a card: 16px (`p-4`) left and right, 12px between rows.
- **Greys:** use the tokens (`bg-surface`, `bg-raised`, `bg-sunken`, `border-line`, `text-ink`, `text-ink-muted`, `text-ink-faint`,
  `bg-hover`, `bg-selected`), not `gray-*` plus a `dark:` twin. A token re-themes itself.
- **Focus:** `focus-visible:shadow-focus focus-visible:outline-hidden` on every interactive element.

## Menus

`src/lib/components/overlay/styles.ts` exports `MENU_CONTENT`, `MENU_ITEM`, `MENU_SUBTRIGGER`, `MENU_HINT`:
the shadcn dropdown recipe expressed through the tokens, applied to Bits UI `DropdownMenu` parts. Bits UI
(MIT, already a dependency) gives focus, typeahead, keyboard and dismissal; these only dress it. New menus
use them; existing menus move over when a screen is touched.

## Icons

One set: Lucide (ISC) through Iconify (`~icons/lucide/*`, package `@iconify-json/lucide`, already a
dependency). Carbon (Apache-2.0) glyphs are filled and a different weight; they are replaced where a
component is touched (composer, sidebar, new-chat screen, menus done in this pass; roughly 400 imports
elsewhere remain and move over with their screens). Sizes: `size-4` in rows and menus, `size-3.5` in dense
chips, never `text-sm` as a size.

## Pystino follow-up

Copy `src/styles/tokens.css` to `Pystino/packages/ui/src/tokens.css`. Nothing in the console reads the new
tokens yet, so the copy changes no console pixels except the two retuned shadows.

## No raw greys in components

`src/lib/components/rawGreys.spec.ts` fails on any `gray-N`/`slate-N`/`zinc-N`/`neutral-N` utility in a
component that is not listed in `rawGreys.allowlist.json`, and on any listed one whose count went up.
The list only shrinks: when you migrate a file, lower its number (the test tells you) or delete the line.
The Agents panel (`components/code/`) and the chat were migrated in the refresh; settings, admin and the
dialogs are on the list.

## Segmented controls and notices

`overlay/styles.ts`: `SEGMENTS`/`SEGMENT`/`SEGMENT_ON` (the sidebar tabs, the agent panel switch, the
permission mode: a `bg-hover` track, the selected segment `bg-surface shadow-sm`; blue is never the
selection), `NOTICE` (neutral notice, the only recipe for "read this"), `NEEDS_YOU` (a left rail in `warn`
for the one thing that needs the user: approval cards, the inbox). Status dots use `bg-ok/warn/danger`.
