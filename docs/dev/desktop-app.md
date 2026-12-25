# Desktop app (Electron)

Code: `desktop/`. Status: shipped as preview builds with every release (unsigned, see Platforms). The owner's request: an Electron desktop app with
the embedded browser driven by the chat, the features of the Cerea connector Mac app it replaces, and galopin
commands from the GUI (`galopin launch` and the rest). Assumptions the owner confirmed: the Cerea
window is the deployment's own web app with its normal sign-in; the app can replace the Cerea
connector; macOS and Linux first.

## Scope of v1

One window, three parts:

1. **The Cerea window.** A `WebContentsView` that loads the server the user chose and nothing else.
   The web app is unchanged: sign-in is the normal one, the browse approvals and Needs-you bar work
   as in any browser. Nothing special is needed in the web app, so none was changed.
2. **The browser panel.** Tabs in a second kind of `WebContentsView`, with its own session
   (`persist:cerea-browser`), that Cerea's browser use drives. The user watches it, can take over
   and hand back, and can browse in it themselves (sign in to a site once; the logins stay in that
   session, as they do in galopin's own profile today).
3. **The This computer panel** (ADR 0138). Pair (the pairing options), status, start and stop, a
   capability list (connectors, coding agents, browser, shared folders), `launch <tool>` in a terminal
   when coding agents are on, `setup <tool>` and `--remove` (each asks for an explicit confirmation in
   the main process where it changes something), Edit connectors, output log.

It does everything the Mac connector does today: connectors-only pairing (the default), the
coding-agent option under the same switch, local connectors (`mcp.json` opens in the system
editor, changes are picked up by galopin), browser ready, galopin kept running while the app is
open, start and stop, and **Start at login** (Settings, off by default; a macOS login item, a Linux
XDG autostart entry). Not in v1: the embedded terminal (see "Not in v1"). The menu-bar icon is below.

**The Mac connector (`galopin-tray`) is retired** (owner, 2026-11-29; ADR 0124). The desktop app is
the only desktop runtime: pairing, browser, connectors, keep-running and start-at-login are all in
it. Pairing and the browser connector entry are galopin's own state, so a Mac that had the
connector keeps its pairing; the app registers its browser again at start if the entry is not its own.

### First run: choose the server

Before anything loads the user types the site where they use Cerea, just that (`chat.example.org`).
The main process (never the renderer) finds the Cerea and asks it who it is:

- the input is normalised: https only, `http` for localhost, 127.0.0.1 and ::1 only, no user name
  or password, query and fragment dropped;
- **the chat path is discovered**, not typed: when the user gave a path, only that is tried;
  otherwise, in order, the site root, the first path segment of the root web app manifest's
  `start_url` (same origin only), then `/chat`. The first candidate that passes the next check wins,
  and the error names where it looked. Nothing in the web app had to change: `/galopin/enroll.json`
  and the manifest already exist under the chat's base path;
- `GET <address>/galopin/enroll.json` must answer 200 with `issuer` (https, or loopback http) and
  `clientId`, the public facts galopin's own `enroll --cerea` reads, so it is the same test; no
  redirect is followed, and the body is read with a 64 KB cap;
- `GET <address>/manifest.webmanifest` gives the name and an icon. The icon is fetched in the main
  process (200 only, a raster type, at most 200 KB) and handed to the UI as a `data:` URL, so the UI
  never loads anything from the server. A card shows **what was found** (name, icon and the full
  address, path included) before the user confirms with "Use this server".

The address, origin, identity provider's origin and icon are stored with the profile (below) in
`config.json` (userData, 0600) and re-validated on every start. The origin is the
only origin the Cerea window may load (navigation guard below), and pairing uses it: `galopin enroll
--cerea <address>`, so the issuer, gateway and client id are discovered from the server the way the
Pair dialog's line does it, never typed.

### Server profiles: a work server and a home server

A **profile** is a server (address and discovered chat path, identity provider, icon) with a
display name, its own web sessions and its own galopin pairing. The switcher is a box in the
window's header, a **Profiles** menu (Ctrl or Cmd with Shift and 1 to 9), and the **Profiles** tab,
where profiles are added (the same address check as the first run, showing what was found),
renamed and removed. The window title names the active profile.

- **Nothing crosses.** The Cerea window uses `persist:cerea-<id>` and the browser panel
  `persist:panel-<id>`; the ids are 12 random hex characters made by the app, validated wherever
  they are read (config file, IPC, partition and directory names), never taken from user text.
  The smoke test sets cookies in one profile and shows they are in neither session of the other.
- **galopin is enrolled on each server separately; credentials never move between profiles.**
  The first profile (a single-server config becomes profile 1 when the file is read) uses galopin's default configuration directory, so a computer
  already paired with the CLI keeps that pairing and the shims `galopin setup` made keep working.
  Every later profile has `<userData>/profiles/<id>/galopin/` and every command for it gets
  `--creds <that>/credentials.json`. `galopin setup
TOOL` (not `--desktop`) takes no `--creds`: its shims follow the default pairing, so they belong
  to the first profile.
- **Switching** (one code path, `switchTo`, whose order is tested): stop the active profile's
  galopin and wait for its exit; cut the runtime off (the bridge router closes the old connection
  and refuses new ones) and dispose the old panel (its tabs close); load the other profile (a new
  Cerea view and a new panel on that profile's own sessions, a new bridge behind the router); save;
  start that profile's galopin. Only the active profile's galopin runs, and the bridge only ever
  targets the active profile's panel: a command with an old session id gets "No session" from the
  new bridge (unit test and smoke step).
- **goose and Vibe are installed by the app** (`galopin engine install`), beside its galopin in
  `<userData>/bin`: before the enrolment in Pair and Add coding agents (a failure enrols nothing
  and leaves the running galopin), and in `Galopin.start` before `galopin run` (in the
  background; a failure still starts an older copy). An install can take minutes and sits in the
  queue of profile operations, so Stop, a profile switch, removing the active profile and quit
  end it before they queue (`operations.ts`, `Galopin.interrupt`), with no dialog. Meanwhile the
  card says what is being installed and offers Stop, one pairing or install runs at a time (a
  second is refused, not queued), and the card does not wait for `files:list`, which is queued
  behind it. galopin gives up a goose download after 60 s without data.
- **No galopin service.** On a desktop galopin runs only inside the app (see "Tray-only mode"
  below), so switching profiles never installs or removes a service. **Start at login** is the app's, not a
  profile's: it opens the app on the profile that was active.
- **Remove** (Profiles tab) asks first, in the main process: the profile's sessions (both) are
  cleared, a profile with its own directory has it deleted, and the default one's credentials are
  set aside (`credentials.json.unpaired-<time>`). The server is not told: this computer's sign-in
  there stays valid until the computer is removed from that server's Agents panel. Removing the
  active profile switches to another first; removing the last leaves the first-run screen.
- **Profile operations run one at a time** (a mutex): a second switch, add or remove waits, and
  each stops whichever galopin is current when it actually runs. A config
  with a single server (the format before profiles) is saved as profile 1 the first time it is
  read, and its two session directories are moved to the profile's own, so the user stays signed in
  and no partition is orphaned.
- Up to 9 profiles; the same address cannot be added twice.

### Pairing at first sign-in (ADR 0138)

A profile that was just added pairs its computer once, when the user is first seen signed in inside
the app: no second sign-in in the system browser and no Approve step in the web app. The CLI's
`galopin enroll` keeps the second sign-in (the device code). Only a `--connectors-only` enrolment has no
Approve step (such a machine pairs itself at its first hello, below, so there is no connectors Confirm
left for the app to skip); a coding-agent enrolment keeps its Confirm under Computers.

1. The profile carries `pairDue` (set by `profile:add`, never for a profile that existed before,
   cleared the moment the pairing is tried, whatever the outcome: "once"). On a page load of the
   server's origin the app asks `GET /api/v2/user` over the profile's own session; signed in and no
   pairing in the profile's galopin directory starts `autoPair.ts`. A profile that already has a
   pairing (the CLI's) is left as it is and only has `pairDue` cleared.
2. `galopin enroll --cerea <address> --connectors-only --loopback` runs with `GALOPIN_NO_BROWSER=1`:
   galopin opens nothing and prints `authorize-url: <address>`. The app opens it, only if it is on the
   profile's own identity provider and returns to `http://127.0.0.1:<port>/callback`, in a window on the
   profile's session, where the provider already knows the user. The window shows itself only if a page
   needs the user (a consent, an expired sign-in) after 4 s; closing it cancels the pairing. The code
   flow is the same PKCE one with a one-use loopback listener, so the tokens reach this galopin only.
3. After enrolling, the app reads the machine id galopin wrote (`machine-id`) and POSTs it to
   `/api/v2/local-connectors/own-machine` over the same session. The server (`code/appPairing.ts`) records
   one expectation for (this session's user, this machine id), valid ten minutes. It no longer decides
   anything: a connectors-only machine arrives `paired` at its first hello whether or not the app asked
   (the hello only uses the record up so it does not linger), and a coding-agent computer keeps its
   explicit Confirm under Computers. The call needs the sign-in to be younger than 7 days only where it
   pairs a row that connected first and is still `pending` (from before this change; recorded `approve`);
   otherwise it answers 200 whatever the sign-in's age, but records the expectation (or upgrades a row
   that paired itself to `app`) only on a fresh sign-in; a removed
   (revoked) computer stays removed. Then the app starts galopin, sets up the browser entry and applies
   the one-time start-at-login default, as the Pair button does.

**Threat model.** Nothing in the flow can be started by a third party. The sign-in address comes from the
app's own galopin child, and is opened only on the profile's identity provider with a loopback return; the
pairing ask needs the user's own web session cookie and names the machine id read from this computer's own
galopin directory. A computer somebody else enrols into the user's account (a device-code phish) with
`--connectors-only` now arrives `paired` too, with no Confirm, so what it can do is bounded by the server,
not by a click: it is held to `mcp.*`, browser staging and its own upgrade (`MachineLink.call`), it can make no
machine call (`schedule.*`, `connector.*`, `coord.*`), it is never a target of an agent session, a terminal, a
schedule or a relayed request (`deviceMode.ts`), and a hello that later says agent mode puts the row back to
`pending` for a Confirm. A phished coding-agent computer still waits for the user's Confirm in the web app.
The last gap is the two connectors that are on by default for a computer of the user's own, its shared
folders (`cerea-files`) and the Playwright browser: on a phished connectors computer they would put tools in
front of the model with no click. So the row records how it was paired (`pairedVia`: `hello` for a hello-time
pairing, `app` when this app's expectation was consumed, `approve` for a click, `cloud` for a cloud
environment; no field means paired by a human before this existed) and a `hello` row starts with those two
off, until the user turns them on with the usual switch (`deploymentModes.ts`, `isDefaultOn`). A computer
paired from the command line therefore starts with its shared folders and browser connectors off in the chat,
because nobody has looked at it yet. The app's own computer keeps them on: the expectation it mints is
consumed at the hello (`app`), and if its galopin connected before the app's ask, the ask upgrades the
`hello` row to `app`. Both need a sign-in younger than 7 days; with an older one the computer stays `hello`.

**A server that does not let computers connect** (local connectors off: the endpoint answers 404) is told to the user once, in plain words, and the pairing made is set aside
so nothing retries in a loop. A sign-in older than 7 days says so and leaves the panel's Pair for a second
go. Neither adds a setting. Not covered: an account whose group lacks local connectors is refused only at the
link (4404), as it is for the CLI, so the app starts galopin and its status shows the server's reason.

### The window: the chat, and a side area that is a tool

The Cerea view takes the window; the **side area** at the right (Browser, galopin and Profiles,
three views of one panel) is closed at every start and on the first-run screen, and never overlaps
the chat. One function decides where everything goes (`layout.ts`, tested): with the panel closed the
Cerea view is the whole window under the 40 px header; open, it is exactly `window width - panel
width`, re-laid out on every resize; with no server chosen there is no panel and the first-run screen
has the whole window (it scrolls rather than clips, down to 900 x 560).

- **Opens when needed:** the browser runtime starting on a task (its first command, or its control
  stream connecting, after 30 s of quiet) opens it on the Browser tab; the user opens it with the
  header's Browser button (a globe), Window, Show Browser (a packaged app has no View menu, so it is in
  the Window menu) or Ctrl or Cmd+Shift+B. **Closing only hides it**: the panel's pages stay and the
  task goes on, and the same task does not reopen it. While a task runs the Browser button says
  "Browser working" with a pulse.
- **Resizable:** a divider (8 px hit area, accent line on hover or focus, `col-resize`) between the
  chat and the panel. Drag it (pointer capture, so the moves keep coming over the native views),
  arrow keys when focused (Shift for bigger steps), double-click for the default 440 px. 360 px at
  least, 70% of the window at most. The HTML panel follows the pointer at once and the main process
  moves the Cerea view and the browser's pages to the same width in the same turn. The width is
  remembered per profile (written once when it settles, and at quit); whether the panel is open is
  remembered per profile for the session only.
- **One tab at a time:** the browser's pages are native views, which sit above any HTML, so they are
  hidden **and given zero bounds** whenever the panel is closed or shows galopin or Profiles, and
  their toolbar is HTML that is hidden with the pane. A global `[hidden] { display: none !important }`
  rule keeps a `display` rule from overriding the attribute, and the smoke test asserts the rendered
  state, not the attribute.
- **Tabs:** at most 20, each with a close cross; the toolbar has back, forward, reload and a Home
  button (the active page goes to the profile's home page, an address the guard allows). A hidden
  browser page must not keep or take the keyboard: hiding the panel while a page has focus gives
  focus to the chat, a hidden page calling `window.focus()` gives it straight back, and
  `Page.bringToFront` is refused while the panel is not showing. The header's Browser button shows
  "Browser working" while a task runs, whether or not the panel is open.
- **Header, title bar and "Back to chat".** The local UI's header (40 px, `HEADER`) sits above the
  Cerea view. On macOS it is the window's title bar (`titleBarOptions`: `hiddenInset`, traffic
  lights centred in it; the header is a drag region, its controls are not; full screen gives the
  traffic lights' room back). Windows and Linux keep the system title bar. The Pystino console is
  on the server's origin outside the base path (`/console`), so it opens in the Cerea view itself,
  where no page leads back. `awayFromChat` (`shared/home.ts`) tells when the view is on the server's
  origin outside the profile's base path; the header then shows "Back to chat" (`app:cerea-home`),
  which loads the profile's address again. "Return to Cerea" in the Window menu (Ctrl/Cmd+Shift+H)
  does the same, and only focuses the chat when it is already there. Not for a Cerea at the
  server's root, and not during a sign-in on another origin.

### The menu-bar icon

The app has a tray icon: the Cerea Connector's own mark (`desktop/build/trayTemplate.png` and
`trayTemplate@2x.png`, a 40 × 18 pt template image at 1x and 2x, the glyph about 36 × 13.5 pt, shipped in
`app.asar` through `electron-builder.yml`'s `files`), loaded as a template image on a Mac so macOS
tints it for a light or dark menu bar; Windows and Linux get the same mark at 16 px. It is created
once, after the app is ready (`makeTray` in `main.ts`), and it stays while the window is closed:
that is how the user sees that Cerea and galopin still run. A Mac and Windows always have a tray.
**On Linux the icon is made only when a StatusNotifier host is on the session bus**
(`org.kde.StatusNotifierWatcher`, asked with `dbus-send`, 2 s; `trayHost.ts`): without one
`new Tray()` does not throw but nothing shows. Its tooltip is "Cerea" and the active profile's name.
Its menu: a disabled status line ("Connected to <server>" when galopin runs and is paired, "galopin
is not running", or "No server yet" with no profile), "Open Cerea" (shows the window, or opens it
again, through the same `openWindow` as the Dock and a second launch), a separator, and "Quit
Cerea". The words are in `trayMenu.ts`, and the menu is rebuilt only when its text changes. On a
Mac a click shows the menu; on Windows and Linux a click opens the window.

### Tray-only mode, and no background service on a desktop

The decision and its alternatives are ADR 0124 (in ai-stack); this is how
the app does it.

- **Closing the window never quits while the tray icon exists** (`quitWhenAllWindowsClosed` in
  `layout.ts`, tested). The app quits only from the icon's "Quit Cerea", the app menu's Quit (Cmd+Q on
  a Mac, Ctrl+Q elsewhere), or the OS. Closing the window also destroys the Cerea view and the browser
  panel's web contents, so a closed window leaves no page running: only galopin, the bridge and the
  GPU and utility processes remain, with the idle CPU measured by the smoke test. `pushState` with no
  window is a no-op, and no timer polls for the UI. A second launch opens the existing window.
- **Without a tray** (a Linux desktop with no tray host, or an icon that could not be made), closing
  the last window quits, and the galopin tab says so in one line (`trayNote`). On a Mac the app then
  stays in the Dock.
- **One notice**: the first time the window closes into the tray, the app shows "Cerea is still
  running in the menu bar / system tray; quit it from the icon" once per computer. The flag
  (`trayNoticeShown`) is in the app's settings file (`config.json`, `profiles.ts`), tested in
  `desktopOnly.ts`.
- **No background galopin service.** The "Keep galopin running in the background" option does not
  exist. See "Startup dialogs" for an old service.
- **Another galopin on this computer.** A galopin the user started in a terminal, or as a service, is a
  second copy: it can be the one answering Cerea, and the app's galopin cannot start with the same
  pairing while it runs (galopin's instance lock refuses it, with the PID: `lockHolderPid` in
  `galopinScan.ts` reads that line). The app looks for such copies at start and when the galopin tab
  opens (`ps -axo pid=,ppid=,uid=,command=`, no shell; the app's own child and what it started are
  left out; only this user's processes; Windows is not scanned). The galopin tab then shows a warning
  banner, and the tray's status line says "Another galopin is running (PID n, started from a terminal
  or a service)". **Stop it** asks first, naming the PID and its command line, re-checks the process
  right before sending SIGTERM (a PID can be reused), and then starts the app's galopin; if a
  background service restarted it, the message says so instead of "Stopped" (`stopOutcome`).
  Ctrl-C in its terminal does the same by hand. Tested in `galopinScan.test.ts`; the smoke starts a
  stand-in `galopin run` and checks the galopin info and the tray.
- **Start at login opens the tray, not a window.** The login item (macOS) and the autostart entry
  (Linux) carry `--hidden`; the app then starts with the tray icon only (`startsHidden` in
  `desktopOnly.ts`, and only when a tray exists to come back by). Once a computer is paired, start at
  login is turned on, one time (`loginDefaultDue`, the `loginDefaulted` flag in the settings file); a
  computer that was already paired is settled at start and keeps its setting, and a later "off" is
  kept. The switch is in Settings.

### Startup dialogs

Two one-time questions, each with "Remove it" (the default, and the first button) and "Keep it"
(Esc). The answer is stored (`servicePrompt`, `connectorPrompt` in `config.json`) and the question
is not asked again. Neither is asked in a test run (`askDialog` answers from
`CEREA_DESKTOP_TEST_DIALOG` there).

- **A galopin background service is installed** (a LaunchAgent `org.cerea.galopin` on a Mac, the
  systemd user unit `galopin.service` on Linux, as `galopin.serviceInstalled()` checks). A checkbox,
  checked by default, says "Start Cerea at login instead". Remove runs `galopin service uninstall`.
  The question is asked again after "Stop it" on another galopin that a service restarted.
- **The retired connector app is left on a Mac** (its LaunchAgent
  `~/Library/LaunchAgents/org.cerea.connector.plist` or `Cerea connector.app` in `/Applications` or
  `~/Applications`). Remove stops the LaunchAgent (`launchctl bootout`), deletes the plist, moves the
  app to the Trash and removes the galopin service it installed.

A galopin the user runs by hand in a terminal is never touched by these.

### The This computer tab

A status card at the top with one sentence and one action (Pair this computer, Sign in again, Stop,
Start), naming the server and the profile. Under it, **one capability row per thing the computer can
give**, each with a check or a cross and its one action, from facts the main process reads
(`galopin:info`):

- **Connectors**: the count from `mcp.json` (the browser entry is not one), **Edit connectors**.
- **Coding agents**: the pairing's mode from `credentials.json` (`creds.Mode`, `"connectors"` or none
  for an agent computer; `pairing.ts`'s `pairingMode`) and its engine. A connectors-only pairing shows
  a cross and **Add coding agents** (the pairing options, then `galopin:add-agents`: stop galopin,
  `enroll --yes` for the same profile with agents on, start). Whether the account may use agents is
  the per-user `codeAgentsEnabled` of `/api/v2/feature-flags`, read with the profile's web session
  (`account.ts`); when false the row reads "Not available on your account" with no button. An agent
  computer reads "Waiting for confirmation under Computers in the chat" while `/api/v2/code/devices` lists a pending
  row with this computer's host name (the list has no machine id; the match is by name).
- **Browser**: the embedded one, set up with pairing (`ensureAppBrowser`: after `galopin:pair`, and
  once per start for a paired profile). A check only when `mcp.json`'s `cerea-playwright` entry has
  `--connect-file` equal to this profile's endpoint file (`browserOwner`). An entry with another
  profile's or install's connect file is shown as not this app's, and replaced only after a dialog (a
  "no" is remembered until the user presses **Use this app's browser**). No entry, and a browser an older
  galopin ran by itself (its description says `managed by 'galopin browser'`, or its arguments point
  into `<state>/browser`, the rule of `agent/browser_retire.go`), count as none: the app registers its
  own with no question (galopin runs no browser of its own and removes such an entry it wrote at
  start). Any other entry without a connect file is the user's own server, and is replaced only after
  the same kind of dialog. `setup` also runs
  again when the entry is the app's but the installed Playwright MCP or `playwright.json` is gone.
  The app needs the galopin it ships (there is no `--engine` flag).
- **Folders**: `galopin files list --json` / `add` / `remove` / `set`, each with the profile's
  `--creds`, through the validated `files:*` channels. The folder picker is opened by the main
  process (the renderer never names a folder to add). A galopin without `files` makes the section read
  that it needs a newer version of the app.

One row per coding tool appears only when coding agents are on (Launch, and a switch "Use it through
this computer's pairing by default" = `setup TOOL --default` or `--remove`; a tool not found on PATH is
greyed with no buttons; galopin's own shims are not counted as the tool). A collapsed
Advanced holds the version and the log, de-duplicated so a repeated line shows once with a count,
copyable. The shims go to `<userData>/shims`
(`GALOPIN_INSTALL_DIR`), a place that does not move, because the app's own galopin may live in a
mount that does; the row says to put that folder first on PATH. "Sign-in expired" is read from
galopin's own `invalid_grant` link error; **Sign in again** runs `galopin auth login` with the
profile's `--creds`. galopin cannot tell expired from revoked in that message, so there is one state.

### galopin runs from a stable copy

The bundled galopin is copied to `<userData>/bin/galopin` (a 0700 directory and file, checked against
the bundled binary's hash and made again when they differ: a new app version, or a copy that was
changed) and **every** galopin command the app runs goes through that copy, on every platform. Beside
the copy, the app writes a marker file (`.cerea-desktop-app`) that galopin reads to know it comes with
the app, so one it installed as a service (which the app did not start) is recognized too. Why:
`galopin setup` and `galopin service install` (an old background service, see "Startup dialogs") record the path of the galopin that wrote them
(`os.Executable()`), and an AppImage runs from `/tmp/.mount_<random>`, which is gone when the app
quits and can be recreated by another local user, so a shim or a login service would run whatever
they plant there, as the victim. `GALOPIN_INSTALL_DIR` is `<userData>/bin`, so shims and units name the
stable copy. At every start, shims and the service unit that name a mount or resources path (written
by an earlier version) are re-pointed (a changed unit is followed by `systemctl --user daemon-reload`;
a changed macOS plist takes effect when it is next loaded). The path is quoted the way each format
needs (shell single quotes with an apostrophe escaped, systemd `ExecStart` quotes with `%` and `$` doubled,
XML for the plist), the systemd user directory follows `XDG_CONFIG_HOME`, and leftover `.galopin-*`
temporary copies are removed at start. **There is no Upgrade action in the app**: `galopin upgrade` would
replace this copy and the next start would put the app's own back, so the galopin tab says "galopin updates
with the app (version X)".

### A profile uses only a pairing for its own server

A credential counts for a profile only when its recorded Cerea address (origin) and identity provider
match the profile's. Profile 1 used to adopt galopin's default directory whatever was in it. Now,
when that directory holds another server's pairing (made by the CLI or for another profile), the
profile gives the default directory up and gets its own: that pairing is neither used nor
overwritten nor set aside, galopin is **never started** on it, and the card says "Paired with another
server ... Pair for this profile", which pairs into the profile's own directory.

The check runs **before every galopin action** (start, pair, sign in, browser setup, launch,
setup), not only at start, because the default directory can change while the app runs; the
action refuses with a message when there is no pairing for this profile, and the profile's endpoint
file moves with its directory (the old one is removed). A credential with no recorded Cerea address (an
older enrolment) counts only on the **exact issuer** (a trailing slash aside) **and** the profile's OAuth
client id, both from `enroll.json` and stored with the profile (an issuer's origin alone is shared by Entra
tenants, Google and Keycloak realms); a profile stored before they were kept is probed once at start, and
until then such a pairing is not its own. A default directory nobody owns goes to the profile its pairing
is for. `galopin setup` (the default-shim switches) is refused unless the profile owns that directory, and
editing connectors goes through the same recheck as every other galopin action. **The base path (`/chat`) is not compared**, only the origin and
the identity provider: two deployments on one origin under different paths would look the same.
Accepted for now. The shims `galopin setup` writes follow galopin's default pairing, so only the
profile that owns that directory shows the "Use galopin by default" switches; the others say whose
pairing coding tools use. The log is kept per profile, so one profile's sign-in problem is not read
from another's lines.

## How the chat drives the embedded browser (the core decision)

(Written for ADR 0116's `cerea-browser` runtime, now retired by ADR 0144; the analysis stands for the
Playwright launcher below.) The question is how the browser's driver reaches the app's browser.

### Options

**(a) Chromium's own debugging endpoint.** `--remote-debugging-port` or `--remote-debugging-pipe`,
and `connectOverCDP`. Rejected, with evidence: CDP has no authentication, and the endpoint is the
whole app. Measured on the prototype app started with `--remote-debugging-port=9333`:
`GET /json/list` answered, with no credentials, a list holding **both the Cerea window
(`http://127.0.0.1:…/`) and the local UI (`file:///…/renderer/`)**. Anything that reaches the port
(another OS user, any local process, a web page by DNS rebinding or a WebSocket from a page) drives
the signed-in Cerea window. A filtering proxy in front does not help while the raw port is open
beside it, and a pipe still exposes every target to its holder with no way to filter inside
Chromium. This option cannot meet the requirement.

**(b) Operations in the main process over `webContents.debugger`.** Safe by construction (the
debugger is attached to the panel's pages only) but the runtime's operations (2200 lines of
Playwright API: aria snapshot, locators, routes, downloads, popups) would have to be rewritten
over raw CDP and kept in step with the contract. Rejected as the primary path.

**(c) Chosen: a CDP bridge in the main process, a Unix socket, and the unchanged runtime.** The app
answers the small browser-level part of CDP that Playwright needs (one browser, one context,
these pages) itself and forwards page-level commands to the panel's pages through
`webContents.debugger`. The runtime gets a new mode, `--connect-file PATH`, that calls
`chromium.connectOverCDP` instead of `launchPersistentContext`. Everything else in the runtime
(the six operations, the classifier, signed grants, tabs, downloads) is untouched.

```
Cerea (server) -- galopin run -- mcp.json "cerea-browser" -- node cerea-browser.mjs --connect-file <galopin dir>/cdp-endpoint
                                                                |  ws+unix://<run>/cdp.sock:/cdp/<profile's secret>
                                                                v
  Electron main:  bridgeServer (0600 socket, secret path, no Origin) -> CdpBridge (fake browser) -> Control (take over gate)
                                                                -> BrowserPanel.targets() = the panel's pages ONLY
                                                                -> webContents.debugger  (no other webContents is ever attached)
```

`<run>` is the app's `run` directory when the socket path is shorter than 96 bytes and holds
only `A-Z a-z 0-9 . _ / -`; otherwise a private `cerea-desktop-<uid>-<hash of the run directory>`
directory under the temporary directory (or `/tmp`), so two app instances with their own data never
share a socket (`socketPathFor`). The rule exists because the runtime's WebSocket client
percent-encodes a `ws+unix://` path and does not decode it: a space (macOS's "Application Support")
would be dialled as `Application%20Support` and never found.

Why this meets the requirement:

- **No TCP port at all.** The socket is mode 0600 in a 0700 directory (`<userData>/run`, or the
  temp directory described above when the path is too long for `sun_path` or not URL-safe). Another OS user cannot open
  it, a web page cannot reach it (no TCP, and a request carrying an `Origin` header is refused).
- **A secret per profile and per start.** The path carries 256 random bits, made at each app start
  for each profile. A profile's endpoint (socket and secret) is written to `cdp-endpoint`, 0600, in
  **that profile's own galopin directory** (galopin's default directory for profile 1), and
  `galopin browser setup --connect-file` registers that file for that profile's connector, so the
  entry in its `mcp.json` is static and survives restarts. **Only the active profile's secret is
  served**, on CDP and on `/ctl`: another profile's gets `403 This browser belongs to another
profile.`, so a galopin of an inactive profile (a `galopin run` or a shim outside the app) cannot
  drive the panel that is open. Another process of the same user could read a profile's file, which
  is the same boundary as galopin's key file and profile today; it cannot connect without it.
- **The Cerea window is unreachable, structurally.** `CdpBridge` is constructed with the
  `BrowserPanel` and nothing else. It has no reference to the Cerea view or the local UI. A
  `sessionId` the bridge did not mint is refused; `Target.closeTarget` and `activateTarget` take
  only ids the panel lists; `Target.createBrowserContext` and `disposeBrowserContext` are refused;
  any browser-wide command (`Storage.*`, `SystemInfo.*`, `Network.getAllCookies`) is unknown.
  The smoke test asserts the runtime's tab list never contains the Cerea page.
- **Page-level commands are deny-by-default** (`cdpPolicy.ts`). Electron's debugger is a full
  DevTools agent, so without a policy a page session's `Target.getTargets` lists the Cerea view and
  the local UI, `Target.attachToTarget` with `flatten` opens a session on the UI, `Runtime.evaluate`
  reads its globals (and `window.cerea.call(...)` would pass the UI sender check), and
  `Page.navigate` takes the panel to a `file:` URL. So only the Page, Runtime, DOM, Input, Emulation,
  Network, Fetch, Accessibility, Log, Performance and Inspector domains pass; `Target.*` is
  limited to `setAutoAttach` and `detachFromTarget`; `Storage`, `SystemInfo`, `IO`, `Tracing`,
  `Debugger` and `Browser` are refused, and `DOM.setFileInputFiles` is refused except for the runtime's own
  staged upload copies (draft ADR 0127, below). A child session is registered
  only for an iframe or worker that a panel page's own auto-attach reported (anything else is
  dropped and detached), and the Target events a page sends are not forwarded. Navigations (`Page.navigate`, `Target.createTarget`) are checked with the panel's URL
  guard in the bridge, and `did-start-navigation` in the main process puts the panel back on a blank page if one
  gets through anyway. Each of these has a test, and the smoke test repeats them over the real
  socket (a raw CDP client with the right secret).

### How the bridge speaks CDP (found by prototype)

- Playwright's `connectOverCDP` accepts a `ws+unix://SOCKET:/PATH` endpoint (its `ws` transport
  speaks to a Unix socket), so no port is needed on the runtime side either.
- It needs only these browser-level calls: `Browser.getVersion`, `Target.setAutoAttach` (flatten),
  `Target.getTargetInfo`, `Browser.setDownloadBehavior`, `Target.createTarget`,
  `Target.closeTarget`, `Target.activateTarget`, `Browser.getWindowForTarget`. Page-level
  commands (Page, Runtime, Network, Fetch, Emulation, Input, DOM, Accessibility, child sessions
  for iframes) pass straight through `webContents.debugger.sendCommand(method, params, sessionId)`.
- **Two traps**, both written into `browserPanel.ts`/`cdpBridge.ts`:
  1. Playwright keys a page's session by the **main frame id** and expects it to equal the target
     id (`_sessionForFrame`). The bridge's target id is therefore `Page.getFrameTree`'s frame id,
     not a made-up one (otherwise: "Frame has been detached").
  2. A new page must start as a committed blank document (a view with no document has no frame
     and CDP commands hang), and its first navigation must happen only after the client sends
     `Runtime.runIfWaitingForDebugger` (Playwright waits for a "first non-initial navigation").
     `Target.createTarget` is answered with `waitingForDebugger: true` and the navigation is
     started on that call, as Chrome does.
- Verified end to end by `desktop/scripts/smoke.mjs`, which starts the real app under Xvfb and
  runs the **real runtime** (`browser-runtime/src/main.ts --connect-file`) over MCP: `open` +
  `resume` + `snapshot` (aria snapshot with refs) + `act` (fill) against browser-runtime's own
  fixture pages, then take over and hand back, then a wrong secret (refused).

### Watch, take over, hand back

**Take over cuts the runtime off.** When the user takes over, the bridge detaches every session
(Playwright sees the pages close), releases the debugger (its request interception ends, so no
request waits for a runtime that is not there), forwards no event of what the user does, and does
not attach a tab the user opens. On hand-back every tab is attached again as a fresh page. The
runtime then finds the pages as the user's own tabs, so using one asks first ("Let Cerea use
your tab"): an approval is bound to the page address and element as they were.

**The one exception: the task's own tabs, on an explicit hand-back** (ADR 0128, draft). The tabs
the task owned when the user took over (it opened them, or a popup of one of them) are the task's
again after the user presses **Hand back to Cerea**, with no new approval, even if the user moved
one to another site (the next result then says `moved: ...` and reports the new address). Limits:
only the tabs the task owned, only that task (`end_task`, the idle close and a new client forget
them), only the button (`Control.handBack()`; a profile switch, a lost stream or anything else is
not an explicit hand-back and gives nothing back), within 15 s and once per tab. Tabs the user
opened (before or during the take-over) and tabs lent with an approval stay the user's and ask
again. How: the runtime records each task page by the panel's tab id, learned by a "who are you"
the bridge answers on the control stream (`whoamiNonce`, `Gate.identify`; the page never sees
the id); `browser-runtime/src/ownedTabs.ts` holds the rules, `session.ts` (`readopt`) applies them.

**The `control` tool** (ADR 0116 phase 2; the contract is Cerea's `contract.ts`, copied to the
runtime by `sync-contract.mjs`) is how Cerea and the runtime know: `control {wait?}` ->
`{state: "agent" | "user"}`.

- The desktop app pushes who is driving to the runtime over `GET /ctl/<secret>` on the same
  private socket (one event now, one per change; a lost stream means "not driving", so the runtime
  never holds for an app that is gone). A change to `agent` made by the Hand back button carries
  `handBack: true`; the stream also carries `{tag: {nonce, id}}` answers (see above).
- While the user drives, the runtime **holds** every other tool call (up to 25 s, inside Cerea's
  call timeout) instead of failing it; one held longer fails with "The user is driving the browser"
  and a pointer to `control`.
- Cerea's loop calls `control` before each step. On `user` it shows **"You are driving"** on the
  Browsing card (status waiting, `driving`), long-polls `control {wait: true}` until `agent`, does
  not count the time against the task's budget (as an approval's wait), and carries on at
  hand-back. A stopped turn ends it as `aborted`. A runtime with no such tool, or a browser that
  cannot be taken over (headless), is read as always `agent`.
- The "paused" semantics of ADR 0116 are the same shape as a verification: the task waits for the
  user, the wait is not task time, the page is checked afresh afterwards, and a lost lease ends it.

### Playwright drives the embedded browser (ADR 0144)

With `galopin browser enable --connect-file …` on a desktop-app computer (the app runs it), the chat's Playwright
MCP drives this app's own panel (its logins, the live view and take-over), never a second Chrome.
No debugging port exists or may be opened (ADR 0117 option (a) stays rejected): the entry is
`galopin browser mcp-launch --connect-file <profile>/cdp-endpoint --state-dir <galopin dir>`. At
channel open the launcher reads the per-start endpoint (0600, new at each app start) and execs the
pinned `@playwright/mcp` with `PLAYWRIGHT_MCP_CDP_ENDPOINT=ws+unix://<socket>:/cdp/<secret>` in its
environment (not its arguments, which `ps` shows to other users), `--no-webmcp`, no `--caps`,
`--output-dir <state>/browser/playwright-out`. The socket is 0600 and the secret per profile; `mcp.json`, galopin's output and the
app's log never hold it. The connect file is `--connect-file`, or what the app's own
setup recorded; without one `setup` and `enable` refuse, since galopin runs no browser of its own. Every bridge rule applies unchanged: the deny-by-default `cdpPolicy`, the Cerea
window unreachable, the navigation guard, one runtime connection at a time (a newcomer is refused
while a task is active; `setup` and `enable` replace a retired `cerea-browser` entry).

What changed in the bridge, and only this:

- `downloadDirOk` also accepts, as whole paths, galopin's Playwright output folder
  (`<galopin dir>/browser/playwright-out`) and its `traces` folder (`playwrightOutDirs`), still
  subject to `downloadDirSafe`. Playwright MCP 0.0.87 attaches with `noDefaults`, so it sends no
  `Browser.setDownloadBehavior` today; the allowance is for when it does. `uploadFileOk` is unchanged:
  `browser_file_upload` of any other path is refused (uploads are a later item).
- A command on a session the bridge detached at take-over answers "The user has taken over the
  browser ...", not "No session". Playwright sees its pages close at take-over; its next call that
  needs a page (`browser_navigate` opens one with `Target.createTarget`) fails with that message,
  and after hand-back the same call works. There is no `control` tool to wait on: the call fails
  instead of being held 25 s.
- The This computer tab's Browser row treats `cerea-playwright` as the browser (`mcpSummary`): "app" when its `--connect-file` is this profile's, and the app keeps
  the engine when it re-registers its browser.

`desktop/scripts/smoke-playwright.mjs` (CI, under Xvfb) runs the real galopin and a stdio MCP client
against the real app: navigate, snapshot, click, the page is a tab of the panel, take-over, hand-back,
a wrong secret refused.

While the runtime works (a command in the last 4 s), a transparent shield view covers the panel so
a stray click cannot disturb it, and the UI says "Cerea is browsing. Watch, or take over." The
user's own browsing in the panel is never blocked when no task runs. Live view in the chat
(screencast) is not needed by the desktop app: the user sees the real panel.

### A page that stops working

A panel tab whose renderer dies (`render-process-gone`) or hangs (`unresponsive`) must not leave a
blank tab or take the app down. `BrowserPanel` marks the tab (`Tab.fault`, `crashed` or
`unresponsive`, in `BrowserState.tabs[].fault`) and hides its native view; the local UI then shows
"This page stopped working." with a Reload button in the empty area under the page
(`#page-stopped` in `#browser-rect`, the tab strip italicises the tab). The tab keeps its address
(`Tab.url`) and the Reload button (and the toolbar's reload) restores it: a dead renderer is
reloaded in place; a hung one is ended first (`forcefullyCrashRenderer`) and reloaded once its end
is reported (or after 2 s). The log line for the death is unchanged (`processGone.ts`).

- **The runtime is told.** On a crash the bridge sends the runtime's session an
  `Inspector.targetCrashed` (Playwright's page emits `crash` and fails its pending calls) and then
  ends the session (`TargetHost.onTargetCrashed`, optional). A merely unresponsive page is not
  reported: it may come back, and the runtime has its own probe for a stuck page. After Reload the
  tab is announced again as a new page (`created`), under its new main-frame id if it has one.
- **The task's next command gets a clear error, once**: in connect mode `session.ts` drops a crashed
  task page without closing it (the tab is the user's to reload, with its address kept) and
  `server.ts` answers the next page command with "The page crashed (address); reload it or open it
  again. Navigate to the address to open it again." The command after that works on a fresh page.
  Outside connect mode (a browser the runtime launched itself) a crashed page is closed as any
  dropped page.
- **Tests**: `bridge.test.ts` (crash event, session ended, no hang, re-announced after Reload),
  `browser-runtime/test/crash.test.ts` (the error, once), and a smoke step: `crashpage <text>` in
  `testHooks.ts` ends the renderer of the tab whose address has that text with
  `webContents.forcefullyCrashRenderer()`. It exists only behind the smoke's stdin
  (`CEREA_DESKTOP_TEST`), never as a runtime or app feature.

### Sites that block anonymous browsers (hint, not evasion)

Google Flights failed in the panel until the user signed in to Google there: Google blocks
anonymous automated browsers. The app does **no fingerprint evasion of any kind** (no
`navigator.webdriver` faking, no client-hint or navigator changes, no user-agent change beyond dropping the `Electron/x.y.z`
token (below), no stealth scripts, no fake
`window.chrome`); `browser-runtime/test/blocked.test.ts` scans the runtime's sources for those.
What it does is tell the truth, in two layers:

- **Layer 1, words.** The `browse` tool's description says to suggest accepting the site's cookies or
  signing in to the site in the desktop browser panel, or taking over, when a site refuses; the panel shows the same message
  once per profile (`Profile.panelNoteSeen`, `AppState.panel.note`, the `panel:note-dismiss`
  channel, `#panel-note`), until "Got it" is pressed.
- **Layer 2, a structured field.** The runtime's snapshot and diff carry an optional
  `blocked: {kind, hint}` (additive, optional; `contract.ts`): `unusual-traffic` (Google's
  `/sorry/`), `captcha` (reCAPTCHA or hCaptcha), `interstitial` (Cloudflare "Just a moment..."),
  `http-403`, `http-429`. Detection is read-only (`browser-runtime/src/blocked.ts`) and never pauses
  a task, unlike `challenge`. The sub-agent's prompt tells it to stop and report it; the loop
  returns the hint in `BrowseResult.hint`, which the chat model passes on. No ADR: an additive
  optional field (the contract's rule is that an older reader strips it), with no change to a
  security boundary or an approval.

### The panel's user agent and "Clear data for this site"

- **User agent.** `BrowserPanel`'s constructor sets the panel partition's user agent to Electron's
  own default with the `Electron/x.y.z` token removed (`src/main/panelUserAgent.ts`, derived from
  `session.getUserAgent()` at run time, tested). Some sites turn away that token. It is on the
  session, so tabs, popups, `navigator.userAgent` and the `User-Agent` header agree; the Cerea
  window's session keeps the default. `cerea-desktop/<version>` and `Chrome/<version>` stay, so the
  string still names the app, and nothing else (Chrome version, platform, client hints, navigator)
  is touched: this is not evasion and must not become it. The smoke test checks the page, its popup
  and the request header. (`Browser.getVersion` in `cdpBridge.ts` is the runtime's own string and is
  never sent to pages.)
- **Clear data for this site.** The panel toolbar's bin button opens an inline confirmation naming
  the site; Clear sends `browser:clear-site {host}` and `BrowserPanel.clearActiveSiteData` acts on
  the active tab's site in this profile's panel session only: `clearData` for the origin (cookies,
  localStorage, IndexedDB, service workers, HTTP cache, file systems, WebSQL), cache storage,
  `sessionStorage` of every tab on that origin, and the cookies whose domain is the host or a parent
  of it (`siteData.ts`: no public-suffix list needed, a browser never stores a cookie on one;
  IP addresses and `localhost` match exactly). The `host` the confirmation named must still be the
  active tab's host, else nothing happens. Then the tab reloads. It is the user's action: an IPC
  channel from the app's own UI, not a bridge or runtime tool, and available while a task holds the
  tab.

## Retired: the chat drives the panel directly, the window browser (ADR 0122)

Between ADR 0122 and ADR 0144 the chat in the app's window could drive the panel with no galopin and no
paired computer: the app ran Cerea's own runtime (`cerea-browser.mjs`, staged into
`resources/browser-runtime/`) as a child process, and the chat page relayed MCP between it and the server
over a WebSocket (`windowBrowser.ts`, a narrow preload exposing `window.cereaDesktop.browser`, the
server's `windowChannel.ts` and a one-shot ticket). That belonged to the `browse` tool, which is
retired (ADR 0144, decision 8), so it is gone: the app has no runtime of its own, the Cerea view has **no
preload**, and the chat's browser is always Playwright MCP launched by galopin (`mcp-launch`) against
the bridge. Consequences to know: the app's panel is used only on a paired computer; a chat sent from
the app's window uses the computer's "Browser · on <computer>" connector like any other chat. The
bridge itself is unchanged, and still has the second endpoint secret the window runtime used
(`windowEndpointFile`, dormant: a follow-up removes it). `git log` before the "Retire browse" merge
has the old code and its tests.

## galopin as a bundled sidecar

- **Per-platform binary** at `resources/galopin/galopin` inside the app (electron-builder
  `extraResources`), built from `agent/` at the **same commit** as the app (`npm run galopin:build`;
  CI builds one per target). The app version pins the galopin version; there is no separate
  install. `GALOPIN_BIN` overrides it for development.
- **Versions.** Both carry the Cerea version, the root `package.json`'s (`scripts/cerea-version.mjs`):
  `galopin:build` (`scripts/build-galopin.mjs`) sets `-X main.agentVersion` with the flags of
  `agent/packaging/build-dist.sh`, so Cerea does not list the computer as outdated, and
  `npm run package` (`scripts/package.mjs`) runs electron-builder with `extraMetadata.version`, so
  `app.getVersion()` and the file names (`Cerea-<version>-arm64-mac.zip`) say which release a build is.
  `desktop/package.json` keeps `0.0.0`; nothing has to be bumped by hand.
- **galopin knows it is the app's.** The app sets `CEREA_DESKTOP_APP=1` on every galopin it runs
  (`galopinEnv`), and galopin then reports `hello.agent.upgrade.reason` `"desktop_app"` (PROTOCOL.md):
  Cerea shows "galopin updates with the Cerea desktop app" with a link to the releases and no install
  command, which would put a second galopin beside the app's. A `galopin service` the app installed runs
  without the env var (launchd or systemd starts that one); the app instead writes a marker file next
  to the stable copy (`<userData>/bin/.cerea-desktop-app`, written every start), and galopin reads the
  marker beside the executable, so the service-installed galopin reports `desktop_app` and refuses the
  installer too ("this galopin comes with the Cerea desktop app; install a new app build instead").
- **Same state as the CLI.** It uses galopin's normal config directory (`~/.config/galopin`,
  `~/Library/Application Support/galopin`), so a user with the CLI keeps one pairing. Tests set
  `HOME` and `XDG_CONFIG_HOME` to a temp directory.
- **Supervision.** The app starts `galopin run` when the computer is paired and stops it on quit;
  it restarts it after a stop (backoff), and gives up after three starts that each fail within five
  seconds (a second galopin holding the pairing's lock, say) and shows the output. It never starts
  one when a service is installed (the startup dialog offers to remove it). galopin's
  instance lock stops a second copy in any case.
- **Browser**: pairing runs `galopin browser setup --connect-file <endpoint file>`
  then `galopin browser enable --connect-file <endpoint file>`
  (agent/browser_playwright.go): `setup --connect-file` installs the pinned `@playwright/mcp` but **no
  Chrome or Chromium**, and `enable` registers `cerea-playwright` as the `mcp-launch` launcher with
  `--connect-file` and no profile, display or sandbox flags. galopin's own status says "in the Cerea
  desktop app's browser panel".
- **Bundled Node.** The app ships a pinned Node.js (24.22.2; `node-pins.json` holds the SHA-256 of
  each platform's tarball, checked by `scripts/fetch-node.mjs` before anything is unpacked, in CI
  and locally) with npm, so browser use needs nothing installed. The browser setup copies it once into
  `<userData>/node/<version>` (an AppImage mounts at a new path each start, and the connector
  entry names Node by an absolute path that must last), checks the copy against the hash recorded
  at build time and puts it first on galopin's PATH for that command. **Size:** 140 MB unpacked,
  58 MB (Linux x64) and 53 MB (macOS arm64) compressed in the tarball, so roughly 45 to 60 MB more
  for the app download, and 140 MB more on disk once copied. `npm ci` still needs the network, as
  `galopin browser setup` always has. A development run uses the Node on PATH.
- **Enrollment UX**: the panel's Pair runs `galopin enroll --cerea <chosen server>` with the Pair
  dialog's options (connectors-only unless "Also let Cerea use coding agents here"); galopin's own
  sign-in opens the system browser or prints the code, shown in the output log. The app never
  passes `--yes`: galopin's confirmations (an issuer on another domain) stay.
- **Updates**: the app's update is galopin's update (above: no Upgrade action in the app, and
  Cerea offers no install command for the app's galopin). Auto-update comes later.

## Platforms and packaging

- **macOS and Linux first.** galopin has no Windows build. Windows later through WSL (galopin runs
  in the distro, the app talks to it with `wsl.exe`) or a Windows galopin; the bridge would use a
  named pipe instead of a Unix socket (`ws` supports IPC paths). This is a gap, not a plan.
- **electron-builder**, `desktop/electron-builder.yml`: Linux AppImage and deb; macOS zip for arm64
  and x64. Electron is pinned to an exact version (45.3.0, 15 days old when chosen, per the
  two-week rule). Fuses: `runAsNode` off, node options and inspect arguments off, asar integrity
  on, `onlyLoadAppFromAsar`.
- **Signing**: macOS **unsigned and not notarised for now** (no Apple
  developer account yet, owner 2026-11-25), and **no macOS auto-update** (an unsigned app cannot
  take one). The app's **About** (Server tab) says both, and that a new version is a new download. The same first-open steps apply (docs/agent-machines.md), or
  `desktop/scripts/install-macos.sh`, attached to every release as
  `Cerea-Desktop-PREVIEW-install-macos.sh` (`scripts/release/desktop-assets.sh` copies it from the
  tagged commit, unversioned, so `releases/latest/download/…` always works): it downloads the
  build for the Mac's chip, checks it against the release's SHA256SUMS, replaces
  `/Applications/Cerea.app` and clears `com.apple.quarantine`. Documented for users in
  docs/browser-use.md ("In the desktop app"). Linux needs none.
- **Auto-update**: later (electron-updater against GitHub releases once the app is signed; an
  unsigned macOS app cannot auto-update).
- **CI**: `.github/workflows/desktop.yml`: lint, unit tests, build, the Xvfb smoke (with a 20 s
  idle measurement), then Linux and macOS packages as run artifacts. See "Testing". Nothing is published and no
  release is touched. The smoke tests run the app unpackaged, so every packaging job then runs
  `scripts/check-packaged.mjs` on electron-builder's output (`release/linux-unpacked/resources`,
  `release/mac-arm64/Cerea.app/Contents/Resources`, `release/mac/…` for x64): the
  packaged Node and galopin are there and run, and galopin and the app report the Cerea
  version; the deb, AppImage and zip are listed too. (Until ADR 0144 it also guarded the shipped browser
  runtime and its `node_modules/playwright-core`; the app ships neither now.)

## Security

- `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true` on
  every web contents; no `<webview>` (attaching one is refused).
- **The local UI has a preload** exposing `window.cerea.call(channel, arg)` for the channels in
  `shared/ipc.ts` and `window.cerea.on` for three events. **The Cerea view has no preload** (the
  window browser's, ADR 0122, is retired). The browser panel's pages have no preload and no Node: they
  are web pages.
- **Every IPC argument is validated again in the main process** (`validate()`: closed object
  shapes, enums, no leading dash in anything that becomes a galopin argument, absolute paths, no
  NUL, size limits) and the sender is checked to be the UI's main frame. Replies are plain strings:
  no stack or object crosses. The renderer cannot name a galopin command; it picks from typed
  actions, which `galopinArgs.ts` turns into argument lists (no shell; the one shell hand-off, a
  terminal for `launch`, quotes every piece, tested with hostile paths).
- **Navigation guard** (`navGuard.ts`, tested): the Cerea window loads only the chosen origin
  (scheme, host and port compared as a URL origin; look-alikes fail). A link, `window.open` or
  scripted navigation to another origin opens in the system browser (http, https, mailto only).
  The one exception is sign-in: a server-side **redirect** that starts on the server's origin may
  take the window to the identity provider (https, or loopback http) and between its redirects and
  back, for 10 minutes; a click on that page cannot leave for a third site. The source of each
  chain is tracked by the view (`NavChain`) — the URL the view was loaded at, then every allowed
  hop, never the view's own URL, which is empty while the first load's redirects are still running
  (a first load that starts on the server 302s straight to the identity provider is followed through,
  not cancelled). The browser panel loads http(s) and `about:blank` only (also enforced by the
  runtime's own routes).
- **Separate sessions**: per profile, the Cerea window uses `persist:cerea-<id>` and the browser
  panel `persist:panel-<id>`. Cookies and storage are not shared.
- **The local UI is `app://ui/`, not `file://`**: a custom standard scheme served by
  `protocol.handle` from the UI directory only (dot segments cannot leave it, only three file
  types), so `grantFileProtocolExtraPrivileges` is off. Its sender check requires that origin.
- **CSP for local UI**: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'
data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, as a
  `<meta>` tag in the page (a test keeps it equal to the header the protocol also sends:
  `webRequest` does not see local pages). No inline script or style, no network, and the server's
  icon arrives as a `data:` URL made in the main process.
- **Permissions**: the default session denies everything; the Cerea window grants clipboard write
  and notifications only to the chosen origin itself (the request's origin is checked, so not the
  identity provider and not a frame); the panel denies every request and check. Nothing outside the
  two named partitions asks the OS for anything.
- **Sign-in excursion**: the Cerea window may follow a server-side redirect only to the
  **identity provider the server names** (`issuer` in `enroll.json`, stored with the server), and
  back. While that sign-in is live (10 minutes from the first hop, never extended by later hops),
  the provider may hand over to providers upstream of it (GitLab signing in through Microsoft): a
  new origin only by a **server-side redirect** from the page the window is on, https only, at
  most `MAX_UPSTREAM` (3) origins beyond the provider. A click or script on those pages moves only
  between origins the sign-in already reached (an upstream provider posting its answer back);
  anything new opens in the system browser, window-open always does. None of these pages gets
  the browser bridge or a permission (both are for the server's origin only). Only the main
  frame's redirects count (`NavChain.redirect`): a frame cannot use up a hop, move the chain or
  start a sign-in. The real bound is "where the providers will redirect": an open redirect on a
  provider can show up to three sites of its choosing in the window for the rest of the 10
  minutes (no bridge, no permission, but no address bar either). A step the app does not follow
  writes a `[sign-in]` line in the app's log. `navGuard.ts`.
- **Fuses**: `runAsNode`, node options and inspect arguments off; cookie encryption on; the file
  protocol's extra privileges off; asar integrity and `onlyLoadAppFromAsar` on; the ad-hoc Darwin
  signature reset for the unsigned arm64 build. No DevTools or View menu in a packaged app.
- **The bridge directory** is a real directory owned by the user with no group or world access
  (a symlink, another user's directory or an open one is refused), and a bridge that cannot start
  switches the panel off, not the app. Quit waits for galopin and the socket to close.
- **galopin**: a packaged app runs only the galopin it ships (`GALOPIN_BIN` is for development).
  Switching profile waits for galopin to exit first, and removing a profile does not tell
  its server (that sign-in for this computer stays valid until the computer is removed from the
  server's Agents panel).
- **The panel**: at most 20 tabs, five popups in ten seconds, a popup opens in the background; a
  download is saved silently only while the runtime has just asked for one, and is otherwise
  Electron's usual save dialog.
- **Downloads from the panel into a chat** are exercised end to end by the smoke (an approved
  click on a download link, `invoice.pdf` arrives byte for byte; unapproved, the click is refused
  by the runtime) and by `bridge.test.ts` (the download events). The app saves the file as
  `<runtime's private directory>/<guid>` (the directory passed `downloadDirOk` and
  `downloadDirSafe` when the runtime set it, so a page-chosen name never reaches a path), never
  opens it, and the runtime hands it to Cerea through `download`, where it becomes a conversation
  file. A download is listed by id, size and sha256 and read by Cerea in chunks of at most 3 MiB
  (`file_read`, ADR 0133); the size limit is the deployment's (`CHAT_BROWSER_MAX_FILE_MB`, 100 MB by
  default), and a larger file is reported as not saved, with its size and the limit. The runtime
  watches the folder while the browser saves, and cancels a download that passes the limit
  (`Browser.cancelDownload`, which the bridge now carries out); the app itself also cancels any
  download past 1 GiB (`MAX_DOWNLOAD_BYTES` in `cdpBridge.ts`), whatever the runtime asks.
- **Uploads from a chat into the panel** (draft ADR 0127). The `upload` action carries the file;
  the runtime stages it in `<private folder>/upload-<n>/<name>` and sets it with
  `DOM.setFileInputFiles` (or answers the page's own chooser, `Page.setInterceptFileChooserDialog`).
  The bridge allows `DOM.setFileInputFiles` only for such a path (`uploadFileOk` in `cdpPolicy.ts`:
  `cerea-browser-*` folder checked like a download folder, `upload-<n>` a real directory of the
  user, the file a regular file of the user, no links); every other path, `..` and a file drop stay
  refused. The runtime watches for the page's own chooser only while an `act` runs, so interception
  is off between actions and while the user drives (the app releases the debugger): the user's
  click opens the native chooser. The file goes to the runtime in chunks: the window browser's
  request cap is 256 KiB for every call but `file_write`, which carries one chunk of at most 3 MiB
  as base64 (`MAX_CHUNK_REQUEST_CHARS`, also in the preload), and file chunks have their own rate
  limit (120 in ten seconds) apart from other calls (40). The runtime connects to the panel with
  `isLocal: true`: without it Playwright takes the browser for one on another machine and sends an
  upload as bytes, rebuilt by script inside the page and refused above 50 MB, which the upload
  smoke of a 30 MB file showed; with it the file is named by path and `DOM.setFileInputFiles` does
  the rest. The staged copy is
  removed at the end of the task, not after the action (a form submit is usually a later action).
  The smoke uploads into the fake server's form through the field and through the page's chooser, and
  moves a 30 MB file each way through the window channel (the page, the preload, the main process, the
  runtime and the real panel), byte for byte, with a download over the limit and a file one byte
  over it refused.
- **The runtime's page is the shown tab.** `Target.createTarget` activates the tab it makes (a
  background tab has no room in the panel, so its page has no viewport and a click on it fails
  with "element is outside of the viewport"). A tab the user or a page opens is not activated.
- **The debugging surface is closed**: no remote-debugging switch is set; the runtime bridge is
  the only door and is described above.
- galopin runs with the user's own privileges, as today; the app adds no new ones.

## Energy

Rules, and where they are applied:

- `backgroundThrottling: true` on every web contents, never disabled. Nothing is `--disable-gpu`
  or high-performance; no `powerPreference` (the integrated GPU is used on a Mac).
- **No polling.** The UI is pushed state on change (galopin start and stop, pairing, tabs, take
  over) and asks once when the window is looked at (`visibilitychange`, `focus`). There is no
  `setInterval` in the main process. The only timers are one-shot: the 4 s "Cerea is browsing"
  decay is computed from a timestamp, and the idle-freeze timer below.
- **Hidden or minimised window**: the UI pauses animation (`body.hidden` and
  `prefers-reduced-motion`); there is no screencast to stop (the panel is a real view). The
  shield view is created only when first needed.
- **Idle panel**: when the window is not visible (or the panel closed) and the runtime has been
  silent for two minutes, the tabs are muted and **frozen** (`Page.setWebLifecycleState frozen`)
  after a grace of 30 s (3 s on battery or under thermal pressure, immediately on sleep or screen
  lock), and thawed as soon as the panel is shown or the runtime sends anything.
- **`powerMonitor`**: `suspend`, `lock-screen`, `on-battery`, `thermal-state-change` (macOS) shorten
  that grace; `resume`, `unlock-screen`, `on-ac` restore it. Nothing else changes: galopin's link
  must stay up for Cerea to reach the computer, so it is not paused.
- **Lazy**: the browser panel has no tab until a task or the user needs one; the shield is created
  on first use; one window, no hidden helper windows; the Cerea view loads only once a server is
  chosen.
- **galopin sidecar**: started only when paired (the user enabled it), never twice. Its own idle
  wake-ups are for the separate audit; the app adds no loop around it.

### Measured (Xvfb, software rendering, Electron 45.3.0, app idle with a Cerea page loaded, no task)

Cumulative CPU of all app processes (`app.getAppMetrics`) over 60 s, as a share of one core:

| State                                        | CPU    |
| -------------------------------------------- | ------ |
| visible, idle                                | 0.12 % |
| hidden (`win.hide()`), idle, after 3 s grace | 0.05 % |

`scripts/smoke.mjs` fails when the hidden figure is 1 % or more (`IDLE_BUDGET_PERCENT`); CI uses a
20 s window, which is also the default. CPU time is counted in 10 ms ticks, so the smoke refuses
`SMOKE_IDLE_SECONDS` below 10 (or `10 / IDLE_BUDGET_PERCENT`): over 2 s one tick is 0.5 %.
Caveats: Xvfb has no window manager, so "minimised" is `win.hide()`, which takes the
same visibility path; there is no real GPU, display link or battery here, so numbers on a Mac
will differ and should be re-measured; the 30 s freeze grace is longer than the measurement's
settle time, so the figure shows the window-hidden cost without the freeze.

## How builds are published

Every Cerea release carries the desktop builds as **preview** assets: `release.sh` runs
`scripts/release/desktop-assets.sh vX.Y.Z` after creating the GitHub release. It takes the
`desktop` workflow's artifacts (kept 90 days) for the tag's commit, or the last earlier build when
nothing it reads changed since (and runs the workflow on the tag when there is none), renames them
`Cerea-Desktop-PREVIEW-<version>-…` (the Cerea version the build is stamped with, so a build
from before the release commit's version bump is never reused) with a SHA256SUMS file, and adds a "Cerea Desktop: preview"
section to the notes (template: `scripts/release/desktop-notes.md.tmpl`). The builds are
unsigned and not notarised, and have no auto-update: users download each new build by hand. A
failure there never fails the Cerea release; rerun the script.

## Not in v1

- **Embedded terminal** (xterm.js with `node-pty`): `launch <tool>` opens the system terminal
  (Terminal.app through AppleScript; on Linux the first of x-terminal-emulator, gnome-terminal,
  konsole, xfce4-terminal, kitty, alacritty, xterm). `node-pty` is a native module per platform
  and Electron ABI; it is a packaging project of its own.
- Auto-update, Windows.
- The installer-less macOS first-open flow.

## Decisions taken (owner)

- 2026-11-25: Node is bundled (with its size, above). A `control` tool in the browse contract and
  "You are driving" on the Browsing card. No Apple account yet: unsigned, not notarised, no macOS
  auto-update, said in About. The user types just the site; the app finds the chat path and shows
  what it found.
- 2026-11-26: the app's window drives its own embedded browser directly (ADR 0122); the galopin
  path stays unchanged for agents and other computers.
- 2026-12-17: the old browse engine is retired (ADR 0144): the app's window no longer runs a browser runtime
  of its own, the Cerea view has no preload, and `cerea-browser` entries are replaced by Playwright at start.
- 2026-11-29: the app is the only desktop runtime; the connector app and the background service
  are retired (ADR 0124).

## Testing

- **Unit tests** (`desktop/test`, `npm test` in `desktop/`): the pure modules (layout, nav guard,
  CDP policy, bridge, window browser with a fake runtime, profiles, galopin scan, desktop-only
  decisions, tray menu) run without Electron.
- **Linux smoke** (`desktop/scripts/smoke.mjs`, in CI under Xvfb): starts the real app and the real
  runtime and checks the panel, take-over, the bridge's refusals, profiles, the tray and dialog
  paths, and idle CPU. It uses a data path with a space, a server under `/chat` and the real
  renderer sandbox. Xvfb has no tray host, so it checks the no-tray path (closing the window quits)
  and skips the tray-only checks; on a machine with a host it checks the "Open Cerea" and "Quit
  Cerea" menu. Locally it needs Electron's libraries (the Playwright image has them).
- **Playwright smoke** (`desktop/scripts/smoke-playwright.mjs`, in CI under Xvfb): the Playwright
  engine through galopin's launcher against the real app (see "Playwright drives the embedded browser").
- **macOS smoke**: in progress (PR #416, `ci/desktop-smoke-macos`, not merged): the same smoke on
  a GitHub macOS runner, with fake `org.cerea.galopin` and `org.cerea.connector` LaunchAgents so
  both startup dialogs are exercised. Until it lands, no macOS app is run by CI and the Mac
  package is only file-checked (`check-packaged.mjs`).
- **Not covered anywhere:** a real Mac, a real identity provider (the HttpOnly cookie rules are
  tested against Electron's own session, not an IdP login), and Windows.

## Still open

- Re-measure idle CPU on a real Mac (and on battery); the figures here are Xvfb.
- Not verified on a real Mac: the tray template image's tint and size, the connector removal
  dialog's `launchctl` and Trash path, the hidden start from the login item, and the macOS title
  bar. The macOS smoke (above) will cover some of this on a runner, not on real hardware.
- Auto-update and signing (needs an Apple developer account); Windows; the embedded terminal.

## The app's own pages: look

The header is the profile box (as the title), a segmented group of Browser, galopin and Profiles, and
an icon button for Open in browser. Icons are the Lucide set the web app uses, inlined as an SVG
sprite in `desktop/src/renderer/index.html` (the page loads nothing from outside; CSP `img-src` is
`'self' data:`). Colours, one type scale (24/18/15/13/12 px) and one spacing scale (4 to 32 px) are CSS
variables at the top of `style.css`, with a dark set. The This computer tab draws one status card per state
(dot, sentence, one action) and says "Checking this computer" until `galopin:info` answers.

## Screens for design review

`cd desktop && npm run build && xvfb-run -a node scripts/screens.mjs <outdir>` starts the real app
several times against stand-in servers and saves every screen of the app's own UI as
`<screen>-<theme>-<WxH>.png` (light and dark, 1440x900 and the 900x560 minimum, scale 2 by default;
`SCREENS_SCALE=1` for small files). It uses `capturePage`, so the chat and the browser pages (native
views) are blank; the macOS startup dialogs, the menu-bar icon and the real title bar are not
captured. It is a dev tool: the only addition to the test hooks is `theme light|dark|system`, which
exists only in an unpackaged `CEREA_DESKTOP_TEST=1` run. A galopin already running on the computer
shows up in the galopin tab and prevents the "running" state.
The set includes `panel-note` (the one-time note about blocking sites, dismissed after its shot so the
other browser screens are the usual panel) and `page-stopped` (a tab whose renderer was ended on
purpose, with Reload). Not captured because the app's own UI never shows them: a chat file arriving
(downloads go to the chat, a native view) and the `moved: ...` hand-back result (it goes to the task,
not to the panel).

## Microphone (voice input)

The Cerea view's session grants the microphone (`media`) only to the profile's server origin, in the
main frame, and only for audio (`desktop/src/main/permissions.ts`); video, the identity provider,
other frames and the browser panel's session stay denied, and the permission check handler follows
the same rule. On macOS the app asks the system (`askForMediaAccess`) first if access is not yet
granted, and `mac.extendInfo` carries `NSMicrophoneUsageDescription`. The build is unsigned, so no
entitlement is needed; with the hardened runtime, `com.apple.security.device.audio-input` would be.
