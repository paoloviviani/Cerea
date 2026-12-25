# Energy: idle cost of the web UI and galopin

The web UI runs all day in browser tabs and soon in the desktop app; galopin
runs all day on laptops. An idle surface should cost close to nothing: no
timer firing for data nobody is looking at, no animation on a hidden tab, no
request when nothing can have changed.

## Rules

- **No bare `setInterval` for polling in a component.** Use
  `visibleInterval(fn, ms)` (`src/lib/utils/visibleInterval.ts`): it stops while
  `document.hidden` and runs `fn` once, then restarts, when the tab is shown.
  Prefer an existing stream (SSE) over a poll; keep a poll only as the safety
  net behind it.
- **Shared polls are ref-counted** (`useCodeDevicePoll`): one interval however
  many components use it, and it skips hidden tabs. The coding-agent lists slow to
  about a minute while the tab's one event stream is healthy, except for a
  computer with an agent at work ([code-panel.md](code-panel.md)).
- **The event stream has a standing cost.** Every visible window of a user with
  coding agents switched on, if it came over HTTP/2 or later, holds one `GET /api/v3/events`, on any page, also when nothing is
  happening. In the browser that is one open connection, a heartbeat comment
  after 15 s of quiet, and a reconnect every 10 minutes that reads the lists
  again. On the server each takes one of the user's 24 stream places, and each
  process with such a stream reads that user's replies, approvals, tasks and
  schedule runs every 10 s (2 s while the event bus is down), and their
  conversations, connectors and computers every 60 s, however many windows they
  have open there ([public-api-feed.md](public-api-feed.md)). Hidden tabs hold
  none.
- **Animations are for something happening.** Loops (`infinite`) only while a
  thing is loading or running; `prefers-reduced-motion` is handled globally in
  `src/styles/tokens.css` and again beside any `animation:` in a component.
- **galopin**: nothing ticks faster than needed. The link's ping (20 s) and its
  wake detector (5 s) are the protocol's and stay; everything else is
  event-driven or at least 5 s. A terminal held back by flow control waits on a
  channel (`wakeCh`), not a 20 ms timer. While an agent's background command
  runs, one timer (45 s) marks the machine as in use, so a cloud environment is
  not stopped under it; another fires once, when the oldest such command is 6 h
  old. Neither exists when no command runs.

## Measuring

Both specs are inert unless `ENERGY=1`, and write one JSON line per run to
`$ENERGY_OUT` (default `/var/tmp/energy-tmp/results.jsonl`).

```bash
export TMPDIR=/var/tmp/energy-tmp && mkdir -p $TMPDIR
NODE_OPTIONS=--max-old-space-size=10000 npm run build        # once, heavy
ENERGY=1 ENERGY_LABEL=mine E2E_SKIP_BUILD=1 \
  npx playwright test tests/energy-idle.spec.ts --project=chromium      # 8 runs x 120 s
ENERGY=1 ENERGY_LABEL=mine E2E_SKIP_BUILD=1 \
  npx playwright test tests/energy-galopin.spec.ts --project=chromium   # 5 min
```

`ENERGY_SECONDS`, `ENERGY_SURFACES=new-chat,agents` and `GALOPIN_SECONDS` narrow a run.

- **Web** (`energy-idle.spec.ts`): new chat, a chat with 60 turns, the Agents
  panel (computer online, a running agent), settings; each visible and hidden.
  Per minute: main-thread task and script time (CDP `Performance.getMetrics`),
  layouts, style recalcs, network requests, and timer / animation-frame
  callbacks fired (counted by wrapping `setTimeout`, `setInterval`,
  `requestAnimationFrame`). "Hidden" overrides `document.hidden` and fires
  `visibilitychange`, so it measures what the app does when told it is hidden;
  a real hidden tab is also throttled by the browser.
- **galopin** (`energy-galopin.spec.ts`): the real binary, paired, with its
  opencode child, nothing happening. CPU time and context switches (wakeups)
  per minute from `/proc`, per process.

Read the biggest numbers first; compare against a run on `main`.

## Left on purpose

- Link ping (20 s) and wake detector tick (5 s): the protocol's liveness.
- The agent stream's server-side 1 s heartbeat check: it only sends after
  `HEARTBEAT_AFTER_MS` of silence, and runs on the server.
- The Starlight background (Settings → Appearance, off unless the user picks
  it): an opt-in exception to "Animations are for something happening". Its
  canvas loop and drifting blobs run while nothing is going on. The canvas loop
  (`DynamicBackground.svelte`) stops while the tab is hidden, under reduced
  motion, and while the pattern is off (reduced transparency or more contrast);
  the blobs are CSS, held still under reduced motion.
- Terminal drag-scroll timers and the stick-to-bottom animation frame: only
  while the user is dragging or the transcript is scrolling.
