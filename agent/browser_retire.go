package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// galopin no longer runs a browser of its own. A computer set up by an older one still has its
// entry in mcp.json ("cerea-playwright" with its own profile, or the earlier "cerea-browser") and
// the software galopin installed for it. retireStandaloneBrowser takes both away, at start and on
// every reload of mcp.json. The profiles hold the user's sign-ins: they are never deleted here.
// The desktop app's entry (connect mode) is left as it is.

// isStandaloneBrowser reports whether a server is a browser an older galopin ran: any
// "cerea-browser", and a "cerea-playwright" that does not attach to the desktop app.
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
	return slices.Contains(args, "mcp-launch") && slices.Contains(args, "--connect-file")
}

// browserEntries reads which of mcp.json's browser entries are a standalone browser, and whether
// one is the desktop app's. ok is false for a file that is missing or does not parse: nothing is
// then concluded from it.
func browserEntries(path string) (standalone []string, connect, ok bool) {
	body, err := os.ReadFile(path)
	if err != nil {
		return nil, false, false
	}
	var file struct {
		Servers map[string]json.RawMessage `json:"mcpServers"`
	}
	if json.Unmarshal(body, &file) != nil {
		return nil, false, false
	}
	for _, name := range []string{playwrightConnectorName, legacyBrowserConnectorName} {
		raw, there := file.Servers[name]
		if !there {
			continue
		}
		var entry struct {
			Args []string `json:"args"`
		}
		_ = json.Unmarshal(raw, &entry)
		switch {
		case isStandaloneBrowser(name, entry.Args):
			standalone = append(standalone, name)
		case name == playwrightConnectorName:
			connect = true
		}
	}
	return standalone, connect, true
}

// retireStandaloneBrowser removes the standalone entries from mcp.json and then what galopin had
// installed for them. It never fails its caller: what cannot be done is said and left.
func retireStandaloneBrowser(mcpPath, stateDir string, logf func(string, ...any)) {
	standalone, connect, ok := browserEntries(mcpPath)
	if !ok || len(standalone) == 0 {
		return
	}
	// The atomic editor would replace a read-only file; one the user locked is theirs to edit.
	if st, err := os.Stat(mcpPath); err != nil || st.Mode().Perm()&0o222 == 0 {
		logf("browser: %s is read-only: remove its %q entry by hand (%s); it is not offered to Cerea", mcpPath, standalone[0], noOwnBrowser)
		return
	}
	for _, name := range standalone {
		if _, err := editMcpServers(mcpPath, name, nil); err != nil {
			logf("browser: could not remove the %q entry (%v): remove it by hand; it is not offered to Cerea", name, err)
			return
		}
	}

	p := pathsFor(stateDir)
	remove := []string{p.browsers, p.oldRuntime, p.oldKey, p.oldInfo}
	info, err := readPlaywrightInfo(p)
	if !connect && (err != nil || info.ConnectFile == "") {
		remove = append(remove, p.pwDir, p.pwInfo)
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
	logf("browser: removed \"%s\" from %s: %s%s", strings.Join(standalone, "\" and \""), mcpPath, noOwnBrowser, kept)
}
