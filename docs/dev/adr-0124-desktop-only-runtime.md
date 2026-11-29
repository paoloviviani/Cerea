# ADR 0124 (draft): the desktop app is the only desktop runtime

- Status: **proposed**, to be moved to `ai-stack/docs/adr/0124-desktop-only-runtime.md` by the
  owner, like `adr-0122-desktop-direct-browser.md`. Owner decision 2026-11-29; shipped in 0.67.9
  (C193). Amends ADR 0117 (the desktop app) and retires the connector-app approach referenced from
  ADR 0104.
- Builds on ADR 0117 (the Electron app, its CDP bridge, profiles and galopin panel), ADR 0104 (the
  connector list, for which the connector app was one delivery path) and ADR 0122 (the app's own
  browser runtime).

## Context

Before 0.67.9 a desktop could run galopin in three ways: the Cerea connector app (`galopin-tray`)
with its menu-bar icon and LaunchAgent, a background galopin service installed by "Keep galopin
running in the background", and the Electron app. Several ways to run it meant competing pairings,
update paths and icons, and a second galopin that could hold the instance lock while the app tried
to start its own. On a Mac the connector was the older app, and the app already carried the same
features plus the browser panel and server profiles.

0.67.9 consolidated on the app. The app already had a tray, a galopin panel, the stable galopin copy
and the instance-lock handling; what was missing was the decision that nothing else is a desktop
runtime.

## Decision

### 1. The app is the only desktop runtime

- The app owns galopin on a desktop. Tray/menu-bar icon on every platform. Closing the window never
  quits while the tray exists: it destroys the Cerea view and the browser panel's web contents and
  leaves galopin, the bridge and the GPU/utility processes. Quit comes from the icon's "Quit Cerea",
  the app menu (Cmd+Q / Ctrl+Q) or the OS.
- The tray mark is `desktop/build/trayTemplate@2x.png` (copied from the retired connector's icon),
  loaded as a template image on a Mac so the menu bar tints it at its proportional size; Windows and
  Linux get the same mark at 16 px. It is created once after the app is ready (`makeTray`). A second
  launch opens the existing window rather than starting another copy.
- On Linux the icon is created only when a StatusNotifier host is on the session bus
  (`org.kde.StatusNotifierWatcher`, checked with `dbus-send`, 2 s). Without one `new Tray()` does not
  throw but nothing shows, so the app runs with no icon: closing the window quits, and the galopin
  tab says so in one line. macOS and Windows always have a tray.

### 2. No background service, no connector app

- **No galopin service.** The "Keep galopin running in the background" option is gone. At startup,
  if a service is installed (LaunchAgent `org.cerea.galopin` on a Mac, systemd user unit
  `galopin.service` on Linux), the app asks once: **Remove it** (the default) or **Keep it**, with a
  checked "Start Cerea at login instead". Remove runs `galopin service uninstall`; Keep is
  remembered. A galopin the user runs by hand in a terminal is not touched.
- **Another galopin is surfaced.** A galopin started in a terminal or as a service is a second copy
  and can be the one answering Cerea. The app looks for it at start and when the galopin tab opens
  (`ps -axo pid=,ppid=,uid=,command=`, this user only, the app's own child excluded; Windows is not
  scanned). The galopin tab shows a warning with the PID and command line, and the tray status says
  so. **Stop it** confirms, re-checks the PID right before sending SIGTERM (a PID can be reused), and
  reports when a background service restarted it instead of "Stopped".
- **Start at login opens the tray, not a window.** The macOS login item and the Linux XDG autostart
  entry carry `--hidden`; the app starts with the icon only (`startsHidden`, and only when a tray
  exists to come back by). It is turned on once when a computer is paired in this version; a later
  "off" is kept. A pairing from before this version is settled at startup and keeps its setting.
- **The Cerea connector app is retired.** Its code, packaging and release workflow are removed. On a
  Mac, if its LaunchAgent (`~/Library/LaunchAgents/org.cerea.connector.plist`) or
  `Cerea connector.app` in `/Applications` or `~/Applications` is left, the app asks once: **Remove
  it** stops the LaunchAgent, deletes the plist, moves the app to the Trash and removes the galopin
  service it installed; **Keep it** is remembered. Pairing and the browser connector entry are
  galopin's own state, so they survive; a browser set up through the connector needs
  `galopin browser setup --connect-file ...` once.

### 3. The smoke test tells the truth about the tray

The desktop smoke runs under Xvfb, where there is no StatusNotifier host, so there is no tray. It
checks the no-tray path (the galopin tab's note, closing the window quits) and skips the tray-only
checks. It does not claim an icon that a Linux desktop without a host would not show; on a machine
with a host it checks the "Open Cerea" and "Quit Cerea" menu.

## Consequences

- One copy of galopin per desktop, one pairing per profile, one icon and one update path. The app's
  stable-copy and instance-lock rules now cover every desktop start.
- Users of the old connector or service get a one-time Remove/Keep dialog instead of a silent change.
  A Mac connector user keeps the pairing but may need one browser setup command.
- Closing the window is no longer quitting on most desktops: work must be saved and the app quit from
  the icon or the app menu. On a Linux desktop without a tray, closing still quits.
- A second galopin is shown and can be stopped, not silently killed; a service that restarts it is
  named.
- No background service and no connector app means the app must be running (in the tray) for galopin
  to be reachable. That is the trade the tray-only mode makes.

## Alternatives

- **Keep both the connector app and the Electron app.** Rejected: two runtimes, two icons, two
  pairing and update paths, and instance-lock conflicts.
- **Let the app manage a background service.** Rejected: it recreates two galopins and the service
  lifecycle the tray already makes unnecessary.
- **Remove the old service and connector silently.** Rejected: it changes the user's computer
  without consent; the owner chose one Remove/Keep dialog each.
- **Always create a tray icon on Linux.** Rejected: without a host it is invisible, so closing the
  window would leave an app with no way back.
- **Always quit when the window closes.** Rejected: it loses the overnight reachability that
  tray-only mode exists for.

## What is still unverified

The smoke runs on Linux under Xvfb; the Mac package is only file-checked. Not verified on a real
Mac: the template image's tint and menu-bar size, the connector removal dialog's LaunchAgent
bootout/Trash path, and the hidden login start from the login item. These are the conditions to
reproduce before calling the Mac side done.

## References

- `docs/dev/desktop-app.md` — "The menu-bar icon", "Tray-only mode, and no background service on a
  desktop", "The Mac connector (`galopin-tray`) is retired".
- `desktop/src/main/desktopOnly.ts`, `trayHost.ts`, `trayMenu.ts`, `main.ts`, `layout.ts`,
  `login.ts`, `galopinScan.ts`.
- `desktop/build/trayTemplate@2x.png`; `desktop/scripts/smoke.mjs`.
- `kit/CHANGELOG.md` v0.67.9; commits 04580970 (the app is the only runtime) and 55977440 (tray host,
  dialogs, second-instance window).
- ADR 0117, ADR 0104, ADR 0122.
