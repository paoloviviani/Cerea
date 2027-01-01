package main

import (
	"bytes"
	"galopin/internal/decide"
	"galopin/internal/filesconn"
	"os"
	"path/filepath"
	"slices"
)

// ownPaths is every folder and file of galopin's own that cerea-files must keep
// out of its shared folders: this pairing's state, the default and the desktop
// app's ones (other pairings), what an older galopin left beside opencode's
// config, and galopin's temporary files.
func ownPaths(stateDir, credsPath, mcpPath string) []string {
	out := []string{stateDir, mcpPath, appPairingDir()}
	if credsPath != "" {
		out = append(out, credsPath, gooseRootFor(credsPath), vibeHomeFor(credsPath), agentOpencodeConfigFor(credsPath))
		// A desktop app's other profile: <app data>/profiles/<id>/galopin.
		dir := filepath.Dir(credsPath)
		if profiles := filepath.Dir(filepath.Dir(dir)); filepath.Base(dir) == "galopin" && filepath.Base(profiles) == "profiles" {
			out = append(out, profiles)
		}
	}
	if d, err := defaultStateDir(); err == nil {
		out = append(out, d)
	}
	if d, err := legacyStateDir(); err == nil {
		for name := range legacyFileNames {
			out = append(out, filepath.Join(d, name))
		}
	}
	// The desktop app's profiles, each with a galopin folder.
	if d, err := os.UserConfigDir(); err == nil {
		out = append(out, filepath.Join(d, "Cerea", "profiles"), filepath.Join(d, "cerea-desktop", "profiles"))
	}
	if d, err := os.UserCacheDir(); err == nil {
		out = append(out, filepath.Join(d, "galopin"))
	}
	if d := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(d) {
		out = append(out, filepath.Join(d, "galopin"))
	}
	return out
}

// issuedSecretFiles are the files outside galopin's folders that hold a secret it
// issued: the opencode.json enroll wrote (with --output it can be anywhere) and the
// provider 'galopin goose setup' adds to the user's own goose.
func issuedSecretFiles(creds *credentials) []string {
	var out []string
	if creds != nil && creds.OpencodeConfig != "" {
		out = append(out, creds.OpencodeConfig)
	}
	if dir, err := gooseUserConfigDir(); err == nil {
		out = append(out, gooseProviderPath(dir))
	}
	return out
}

// ownNow is ownPaths plus the user's goose config.yaml while it holds the secret of
// galopin's local endpoint ('goose setup --connectors').
func (mc *machine) ownNow() []string {
	if mc.policyPath == "" {
		return mc.ownPaths
	}
	local, ok := readLocalAgentsConfig(filepath.Dir(mc.policyPath))
	dir, err := gooseUserConfigDir()
	if !ok || err != nil {
		return mc.ownPaths
	}
	config := filepath.Join(dir, "config.yaml")
	if body, err := os.ReadFile(config); err != nil || !bytes.Contains(body, []byte(local.Secret)) {
		return mc.ownPaths
	}
	return append(slices.Clone(mc.ownPaths), config)
}

// ownFile reports whether abs is one of galopin's own files (its state, credentials and
// sign-ins, and the files holding a secret it issued), also through a link. The user's
// own file operations refuse these and nothing else of the kind (ADR 0180).
func (mc *machine) ownFile(abs string) bool {
	return filesconn.Matcher(mc.ownNow(), filepath.Dir(abs))(abs)
}

// ownIn is ownFile for the workspace-relative paths of one file operation.
func (mc *machine) ownIn(workspace string) func(rel string) bool {
	own := filesconn.Matcher(mc.ownNow(), workspace)
	return func(rel string) bool { return own(filepath.Join(workspace, filepath.FromSlash(rel))) }
}

// protectedFile is the wider test for what goes to a model or goes unasked: ownFile,
// and every configuration an agent may not touch (decide.Protected).
func (mc *machine) protectedFile(workspace, abs string) bool {
	return mc.ownFile(abs) || mc.protectedConfig(workspace, abs)
}

func (mc *machine) protectedConfig(workspace, abs string) bool {
	_, hit := mc.protected.OwnHit(decide.Request{Key: "read", Patterns: []string{abs}, Workspace: workspace})
	return hit
}

// protectedIn is protectedFile for the workspace-relative paths of one operation.
func (mc *machine) protectedIn(workspace string) func(rel string) bool {
	own := mc.ownIn(workspace)
	return func(rel string) bool {
		return own(rel) || mc.protectedConfig(workspace, filepath.Join(workspace, filepath.FromSlash(rel)))
	}
}
