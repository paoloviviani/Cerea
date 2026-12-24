package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// galopin no longer runs a browser of its own. A computer set up by an older one still has its
// entry in mcp.json ("cerea-playwright" with its own profile, or the earlier "cerea-browser") and
// the software galopin installed for it. retireStandaloneBrowser takes both away, at start and on
// every reload of mcp.json. Only an entry galopin wrote is removed: a server the user wrote under
// one of the two names stays, and is only not offered. The profiles hold the user's sign-ins: they
// are never deleted here. The desktop app's entry (connect mode) is left as it is, and so is what it
// runs (browser/playwright-mcp and playwright.json): the app may be setting it up at this moment.

// managedByBrowser is in the description of every entry any released galopin wrote, under both names.
const managedByBrowser = "managed by 'galopin browser'"

// isStandaloneBrowser reports whether a server under a browser's name does not drive the desktop
// app's panel: any "cerea-browser", and a "cerea-playwright" that is not in connect mode. None is
// offered to Cerea.
func isStandaloneBrowser(name string, args []string) bool {
	switch name {
	case legacyBrowserConnectorName:
		return true
	case playwrightConnectorName:
		return !isConnectMode(args)
	}
	return false
}

// isConnectMode reports whether a browser entry's arguments are the desktop app's launcher.
func isConnectMode(args []string) bool {
	return slices.Contains(args, "mcp-launch") && slices.ContainsFunc(args, func(a string) bool {
		return a == "--connect-file" || strings.HasPrefix(a, "--connect-file=")
	})
}

// writtenByGalopin reports whether galopin wrote an entry: it says so, or it runs what is in
// galopin's own browser folder.
func writtenByGalopin(description string, args []string, stateDir string) bool {
	if strings.Contains(description, managedByBrowser) {
		return true
	}
	dir := pathsFor(stateDir).dir
	return slices.ContainsFunc(args, func(a string) bool { return within(a, dir) })
}

// within reports whether path is dir or inside it.
func within(path, dir string) bool {
	if path == "" {
		return false
	}
	path = filepath.Clean(path)
	return path == dir || strings.HasPrefix(path, dir+string(filepath.Separator))
}

// judgeEntry says what the mcp.json server `raw` under `name` is: a standalone browser (or a
// server in its place), and one galopin wrote.
func judgeEntry(name string, raw []byte, stateDir string) (standalone, ours bool) {
	var entry struct {
		Args        []string `json:"args"`
		Description string   `json:"description"`
	}
	_ = json.Unmarshal(raw, &entry)
	standalone = isStandaloneBrowser(name, entry.Args)
	return standalone, standalone && writtenByGalopin(entry.Description, entry.Args, stateDir)
}

// browserEntries reads which of mcp.json's browser entries are a standalone browser galopin wrote
// (ours), and which are a server someone else put under such a name (foreign). ok is false for a
// file that is missing or does not parse: nothing is then concluded from it.
func browserEntries(path, stateDir string) (ours, foreign []string, ok bool) {
	body, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, false
	}
	var file struct {
		Servers map[string]json.RawMessage `json:"mcpServers"`
	}
	if json.Unmarshal(body, &file) != nil {
		return nil, nil, false
	}
	for _, name := range []string{playwrightConnectorName, legacyBrowserConnectorName} {
		raw, there := file.Servers[name]
		if !there {
			continue
		}
		switch standalone, galopins := judgeEntry(name, raw, stateDir); {
		case galopins:
			ours = append(ours, name)
		case standalone:
			foreign = append(foreign, name)
		}
	}
	return ours, foreign, true
}

// saidForeign keeps the line about a server of the user's to once per run.
var saidForeign sync.Map

// retireBeforeEdit, when a test sets it, runs between retire's look at mcp.json and its edit.
var retireBeforeEdit func()

// retireStandaloneBrowser removes the standalone entries galopin wrote from mcp.json and then what
// it had installed for them. It never fails its caller: what cannot be done is said and left.
func retireStandaloneBrowser(mcpPath, stateDir string, logf func(string, ...any)) {
	ours, foreign, ok := browserEntries(mcpPath, stateDir)
	if !ok {
		return
	}
	for _, name := range foreign {
		if _, said := saidForeign.LoadOrStore(mcpPath+"\x00"+name, true); !said {
			logf("browser: the %q entry in %s was not written by galopin, so it is left as it is, but it is not offered to Cerea: that name is kept for the Cerea browser. Give your server another name to use it", name, mcpPath)
		}
	}
	if len(ours) == 0 {
		return
	}
	// The atomic editor would replace a read-only file; one the user locked is theirs to edit.
	if st, err := os.Stat(mcpPath); err != nil || st.Mode().Perm()&0o222 == 0 {
		logf("browser: %s is read-only: remove its %q entry by hand (%s); it is not offered to Cerea", mcpPath, ours[0], noOwnBrowser)
		return
	}
	var removed []string
	for _, name := range ours {
		if retireBeforeEdit != nil {
			retireBeforeEdit()
		}
		// Decided again on the bytes being edited: the app's setup runs at the same time as this.
		changed, err := editMcpServersIf(mcpPath, name, nil, func(current []byte) bool {
			_, galopins := judgeEntry(name, current, stateDir)
			return current != nil && galopins
		})
		if err != nil {
			logf("browser: could not remove the %q entry (%v): remove it by hand; it is not offered to Cerea", name, err)
			return
		}
		if changed {
			removed = append(removed, name)
		}
	}
	if len(removed) == 0 {
		return
	}

	p := pathsFor(stateDir)
	remove := []string{p.oldRuntime, p.oldKey, p.oldInfo}
	// A cloud environment's agents download their own browsers into this folder.
	if os.Getenv("GALOPIN_HOSTED") == "" && !within(os.Getenv("PLAYWRIGHT_BROWSERS_PATH"), p.browsers) {
		remove = append(remove, p.browsers)
	}
	for _, path := range remove {
		if err := os.RemoveAll(path); err != nil {
			logf("browser: could not delete %s: %v", path, err)
		}
	}

	kept := ""
	for _, profile := range []string{p.pwProfile, p.oldProfile} {
		if _, err := os.Stat(profile); err == nil {
			if kept != "" {
				kept += " and "
			}
			kept += filepath.Clean(profile)
		}
	}
	if kept != "" {
		kept = "; your sign-ins stay in " + kept + " until you run 'galopin browser disable --remove-profile'"
	}
	logf("browser: removed \"%s\" from %s: %s%s", strings.Join(removed, "\" and \""), mcpPath, noOwnBrowser, kept)
}
