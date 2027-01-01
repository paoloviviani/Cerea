package main

import (
	"os"
	"path/filepath"
	"strings"

	"galopin/internal/files"
	"galopin/internal/policy"
)

// refusedRef reports whether a command's @file reference may not go into a
// prompt: by its name, or by where it leads. It matters where the engine reads
// the file named: an ACP engine given the command's arguments. opencode 2.6.0
// lists no command template and does not expand @file, so it has no effect
// there. The reference is resolved as opencode does it (absolute, ~/, else from
// the project's folder) and links are
// followed. A variable so a test against the real opencode can set the gate
// aside and see opencode's own rule.
var refusedRef = func(mc *machine, dir, ref string) bool {
	named := func(p string) bool {
		return files.MatchDeny(policy.PromptSecretDeny, p) || mc.modelFiles.Redacted(p)
	}
	if named(ref) {
		return true
	}
	for _, abs := range refPaths(dir, ref) {
		if _, err := os.Lstat(abs); err != nil {
			continue // nothing there: opencode reads nothing
		}
		if real, err := filepath.EvalSymlinks(abs); err == nil && named(filepath.ToSlash(real)) {
			return true
		}
		if _, secret := mc.protected.SecretFile(dir, abs); secret || mc.protectedFile(dir, abs) {
			return true
		}
	}
	return false
}

// refPaths are the files a reference can name: opencode takes a relative one
// from the project's worktree, which is the folder itself or the git checkout
// around it.
func refPaths(dir, ref string) []string {
	if rest, ok := strings.CutPrefix(ref, "~/"); ok {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil
		}
		return []string{filepath.Join(home, filepath.FromSlash(rest))}
	}
	if filepath.IsAbs(ref) {
		return []string{filepath.Clean(ref)}
	}
	out := []string{filepath.Join(dir, filepath.FromSlash(ref))}
	for top := dir; filepath.Dir(top) != top; top = filepath.Dir(top) {
		if _, err := os.Lstat(filepath.Join(top, ".git")); err == nil {
			if top != dir {
				out = append(out, filepath.Join(top, filepath.FromSlash(ref)))
			}
			break
		}
	}
	return out
}
