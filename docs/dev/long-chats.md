# Long chats: drawing only the newest turns

A chat mounts only its newest turns, because mounting every message makes a long
one slow to open. All messages are still in memory; this is about rendering.
`ChatMessageColumn` does it when `drawNewestOnly` is set (the chat does; the
agent panel does not and mounts everything). The rules are in
`src/lib/utils/scroll/drawnTurns.ts`.

- The window opens on the newest turns that hold at least 40 messages
  (`DRAW_BATCH_MESSAGES`), and reaches further back to any turn that still has
  an unanswered question or approval, or a code run this page has to carry out:
  those cards only work while mounted.
- Within about a screen of the top, another batch is drawn with
  `prependWithAnchor`, so the message being read stays where it is, also while
  the new messages take their height and the reader goes on scrolling
  (`holdView.ts`; native scroll anchoring is off meanwhile). A window too
  short to scroll fills itself. "Previous message" and Ctrl+F / Cmd+F draw more
  too (the browser's find only sees what is mounted; its menu entry, printing
  and select-all see only what is drawn).
- New turns never un-draw old ones. The window starts over for another chat.
  A shorter path (a branch switch, a regenerate) keeps its first drawn turn,
  so nothing mounts above the reader unheld; only when the path ends before that
  turn does the window open afresh.

Anything positional in the column (turn indexes given to `chatScroll`, "last
turn") counts the drawn turns, not all of them.

The message rail (`ChatRail.svelte`, the column's `rail` prop) has a tick for
every message the user wrote, drawn or not, taken from the messages. A jump to
an undrawn one draws a batch per frame down to it (`jumpToMessage`), lands
without a glide and holds the view. The tick jumped to stays the current one
until the reader scrolls, sends or follows the end again. Otherwise the current
tick is looked for among the drawn messages when the reader scrolls and when the
drawn turns change; while the view follows the end it is the last one and
nothing is measured, so a streaming reply costs the rail no search.

**When you add a card to a message:** do not rely on it being mounted for
something that must happen whether or not the user scrolls to it. Derive that
from the messages (as the artifact and file registries do), or add its open
state to `holdsOpenAsk`.
