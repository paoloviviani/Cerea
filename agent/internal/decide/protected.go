package decide

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"

	"galopin/internal/foldname"
)

// Protected is the machine's list of paths no answer may reach (ADR 0107 §1).
// It has two halves with different jobs:
//
//   - OwnDirs are galopin's own state and configuration and the opencode
//     configuration it owns: a request that touches them is refused outright,
//     whatever any limit or session word says. That floor is not a class.
//   - SecretDirs are credential stores: a request that touches them belongs to
//     the secrets class (never or ask; it never runs), alongside `.env` files.
//
// WorkspaceGlobs are the CI configuration files (CIGlobs) a write to which runs
// code in a pipeline, and a repository's git directory (GitGlobs). An editor
// write to either is a card on Ask, whatever an exception says; on an Auto
// session that runs edits, only the git directory still is (see Decide).
type Protected struct {
	// Home is the user's home directory, for the `~/` spelling a command uses.
	Home string
	// OwnDirs are absolute directories (and files) of galopin's own.
	OwnDirs []string
	// SecretDirs are absolute credential directories (and files).
	SecretDirs []string
	// ReadableDirs are directories directly under a protected one whose files a
	// plain read may reach as if unprotected: the skills folder of the user's own
	// Vibe home. Searches, changes, commands, and sending a file off the computer
	// are not excepted.
	ReadableDirs []string
	// ClaudeDirs are the user's own Claude Code folders, whose settings files
	// (settings*.json) nothing writes; claudeSettings lists those it reads.
	ClaudeDirs     []string
	claudeSettings []string
	// WorkspaceGlobs are workspace-relative globs for WRITES only. `**` matches
	// any depth.
	WorkspaceGlobs []string
	// fold compares paths case-insensitively (macOS filesystems are).
	fold bool
}

// CIGlobs are the CI configuration files a write to which runs code in a
// pipeline.
var CIGlobs = []string{
	".github/workflows/**", ".gitlab-ci.yml", ".circleci/**", ".buildkite/**",
	"azure-pipelines.yml", "Jenkinsfile",
}

// GitGlobs are a repository's own git directory: a write to its config, hooks or
// info files makes later git commands run code. Unlike a CI file, a write there
// is a card on Auto too (see Decide).
var GitGlobs = []string{".git/**"}

// NewProtected builds the list for a machine: home and galopin's state
// directory (policy.json, credentials, the audit log). extraOwn are further
// directories of galopin's own (the supervised goose's root, which follows
// --creds and not --state-dir), protected however those two are combined.
// Every directory is listed both as written and with its symlinks resolved, so
// a link into a workspace (a dotfiles repo) does not hide it.
func NewProtected(home, stateDir string, extraOwn ...string) Protected {
	pr := Protected{Home: home, fold: runtime.GOOS == "darwin", WorkspaceGlobs: append(append([]string{}, CIGlobs...), GitGlobs...)}
	add := func(dst *[]string, p ...string) {
		for _, x := range p {
			if x != "" {
				*dst = append(*dst, filepath.Clean(x))
			}
		}
	}
	add(&pr.OwnDirs, stateDir)
	add(&pr.OwnDirs, extraOwn...)
	// machine-wide secrets that no workspace holds, listed so a command that names them is a secrets ask
	add(&pr.SecretDirs, "/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/sudoers.d", "/etc/ssh", "/root/.ssh")
	if home != "" {
		j := func(e ...string) string { return filepath.Join(append([]string{home}, e...)...) }
		add(&pr.OwnDirs, j(".config", "galopin"), j(".config", "opencode"), j(".local", "share", "opencode"))
		add(&pr.SecretDirs,
			j(".ssh"), j(".gnupg"), j(".aws"), j(".azure"), j(".kube"), j(".docker"),
			j(".config", "gcloud"), j(".config", "gh"), j(".config", "git"), j(".password-store"),
			j(".netrc"), j(".npmrc"), j(".pypirc"), j(".git-credentials"),
			// the gateway's and the kit's conventional config homes
			j(".config", "pystino"), j(".pystino"), j(".config", "cerea"), j(".cerea"),
		)
		// Local MCP servers' token caches and logs. A connector's OAuth tokens live in
		// plain files in its own config home, so a session reading them could act as the
		// user in that service; list the common ones here, in this one place.
		add(&pr.SecretDirs, MCPSecretDirs(home)...)
		// The user's own goose (ADR 0110): its config holds the local-endpoint bearer and
		// the proxy secret 'galopin goose setup' writes, and a write there could set
		// GOOSE_MODE: auto. Treated like galopin's own files, and as credential stores for reads.
		goose := []string{
			j(".config", "goose"), j(".local", "share", "goose"),
			j("Library", "Application Support", "Block", "goose"),
		}
		add(&pr.OwnDirs, goose...)
		add(&pr.SecretDirs, goose...)
		if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
			add(&pr.OwnDirs, filepath.Join(xdg, "galopin"), filepath.Join(xdg, "opencode"), filepath.Join(xdg, "goose"))
			add(&pr.SecretDirs, filepath.Join(xdg, "goose"))
		}
		if xdg := os.Getenv("XDG_DATA_HOME"); xdg != "" {
			add(&pr.OwnDirs, filepath.Join(xdg, "goose"))
			add(&pr.SecretDirs, filepath.Join(xdg, "goose"))
		}
	}
	if root := os.Getenv("GOOSE_PATH_ROOT"); root != "" {
		add(&pr.OwnDirs, root)
		add(&pr.SecretDirs, root)
	}
	// The user's own Mistral Vibe: ~/.vibe (or VIBE_HOME) holds its API key (.env),
	// config.toml and its trusted-folders list, and a write there could set a tool to
	// "always" or trust a repository's own config. Protected like galopin's files, and
	// credential stores for reads. galopin's own Vibe home is under its config
	// directory (extraOwn), so it is covered as galopin's.
	vibe := []string{}
	if home != "" {
		vibe = append(vibe, filepath.Join(home, ".vibe"))
	}
	if root := os.Getenv("VIBE_HOME"); root != "" {
		// a literal ~/ is expanded, as for the skill paths Vibe is given
		if rest, ok := strings.CutPrefix(root, "~/"); ok && home != "" {
			root = filepath.Join(home, rest)
		}
		vibe = append(vibe, root)
	}
	add(&pr.OwnDirs, vibe...)
	add(&pr.SecretDirs, vibe...)
	// The user's own Claude Code: its sign-in (and the keys of running sessions)
	// are as galopin's own files, and its settings are read-only (a write there
	// could set its permission mode, or a hook). Not the whole folder: sessions'
	// tool results, memory and plans are in it.
	var claude, signIn []string
	if home != "" {
		claude = append(claude, filepath.Join(home, ".claude"))
		signIn = append(signIn, filepath.Join(home, ".claude.json"))
	}
	if root := os.Getenv("CLAUDE_CONFIG_DIR"); root != "" {
		if rest, ok := strings.CutPrefix(root, "~/"); ok && home != "" {
			root = filepath.Join(home, rest)
		}
		claude = append(claude, root)
		signIn = append(signIn, filepath.Join(root, ".claude.json"))
	}
	for _, dir := range claude {
		signIn = append(signIn, filepath.Join(dir, ".credentials.json"), filepath.Join(dir, "sessions"))
	}
	add(&pr.OwnDirs, signIn...)
	add(&pr.SecretDirs, signIn...)
	add(&pr.ClaudeDirs, claude...)
	pr.ClaudeDirs = withResolved(pr.ClaudeDirs)
	for _, dir := range pr.ClaudeDirs {
		add(&pr.claudeSettings, filepath.Join(dir, "settings.json"), filepath.Join(dir, "settings.local.json"))
	}
	pr.claudeSettings = withResolved(pr.claudeSettings)
	// The files bundled with the user's Vibe skills can be read. The root is
	// taken with its links resolved and `skills` joined to it, never resolved
	// itself: a skills folder that links to ~/.vibe must open nothing. A root that
	// is (or is inside) galopin's own state has no exception.
	var galopins []string
	add(&galopins, stateDir)
	add(&galopins, extraOwn...)
	galopins = withResolved(galopins)
	var roots []string
	add(&roots, vibe...)
	for _, v := range withResolved(roots) {
		if !slices.ContainsFunc(galopins, func(g string) bool { return under(pr.cmp(g), pr.cmp(v)) }) {
			pr.ReadableDirs = append(pr.ReadableDirs, filepath.Join(v, "skills"))
		}
	}
	pr.OwnDirs = withResolved(pr.OwnDirs)
	pr.SecretDirs = withResolved(pr.SecretDirs)
	return pr
}

// MCPSecretDirs are the config homes of common local MCP servers that keep OAuth
// token caches (and audit logs) in plain files: Softeria's ms-365-mcp-server
// (`.token-cache.json`; the macOS Application Support form, and, on Windows,
// %APPDATA%), and outlook-mcp. Reading them is a secrets ask and writing them is
// protected. Add further servers here.
func MCPSecretDirs(home string) []string {
	j := func(e ...string) string { return filepath.Join(append([]string{home}, e...)...) }
	dirs := []string{
		j(".config", "ms-365-mcp-server"), j(".ms-365-mcp-server"), j(".outlook-mcp"),
		j("Library", "Application Support", "ms-365-mcp-server"),
	}
	if ad := os.Getenv("APPDATA"); ad != "" {
		dirs = append(dirs, filepath.Join(ad, "ms-365-mcp-server"))
	}
	return dirs
}

// withResolved returns dirs plus, for each, its form with symlinks resolved
// (when it exists and differs).
func withResolved(dirs []string) []string {
	out := append([]string{}, dirs...)
	seen := map[string]bool{}
	for _, d := range dirs {
		seen[d] = true
	}
	for _, d := range dirs {
		if real, ok := resolve(d); ok && !seen[real] {
			seen[real] = true
			out = append(out, real)
		}
	}
	return out
}

// OwnHit reports whether the request reaches galopin's own state or config.
func (pr Protected) OwnHit(r Request) (string, bool) { return pr.hit(pr.OwnDirs, r) }

// settingsWrite reports a request that writes the settings of the user's own
// Claude Code: an edit of a settings*.json in its folder, or a command naming
// one that is not seen to only read.
func (p Policy) settingsWrite(r Request) bool {
	pr := p.Protected
	switch r.Key {
	case "edit":
		return slices.ContainsFunc(r.Patterns, func(pat string) bool {
			abs := pr.abs(pat, r.Workspace)
			forms := []string{abs}
			if real, ok := resolve(abs); ok {
				forms = append(forms, real)
			}
			return slices.ContainsFunc(forms, func(f string) bool {
				name := pr.cmp(filepath.Base(f))
				if slices.ContainsFunc(pr.claudeSettings, func(s string) bool { return pr.cmp(s) == pr.cmp(f) }) {
					return true
				}
				return strings.HasPrefix(name, "settings") && strings.HasSuffix(name, ".json") &&
					slices.ContainsFunc(pr.ClaudeDirs, func(d string) bool { return pr.cmp(d) == pr.cmp(filepath.Dir(f)) })
			})
		})
	case "bash":
		_, named := pr.bashHit(pr.claudeSettings, r)
		return named && !p.ReadOnlyCommand(r)
	}
	return false
}

// SecretHit reports whether the request reaches a credential store.
func (pr Protected) SecretHit(r Request) (string, bool) {
	if r.Key == "bash" {
		if why, ok := pr.bashUnknown(r); ok {
			return why, true
		}
	}
	return pr.credentialHit(r)
}

// credentialHit is SecretHit without "a command that cannot be checked": a path in
// a credential store (or a process's environ) that the request names.
func (pr Protected) credentialHit(r Request) (string, bool) {
	if d, ok := pr.hit(pr.SecretDirs, r); ok {
		return d, true
	}
	// /proc/<pid>/environ holds a process's environment: credentials in plain text
	pats := r.Patterns
	if r.Key == "bash" {
		pats = r.commandTexts()
	}
	for _, pat := range pats {
		if procEnviron.MatchString(filepath.Clean(pat)) || (r.Key == "bash" && procEnvironText.MatchString(pat)) {
			return "/proc/*/environ", true
		}
	}
	return "", false
}

var (
	procEnviron     = regexp.MustCompile(`^/proc/[^/]+(/task/[^/]+)?/environ$`)
	procEnvironText = regexp.MustCompile(`/proc/[^\s/]+(/task/[^\s/]+)?/environ`)
)

// GitHit reports whether a write request reaches inside a repository's git
// directory, wherever it is: a `.git` segment in any of its patterns, as
// written or once links are resolved. A configuration file that is a link into
// `.git` is a write to `.git`.
func (pr Protected) GitHit(r Request) bool {
	if r.Key != "edit" {
		return false
	}
	return slices.ContainsFunc(r.Patterns, func(pat string) bool {
		if strings.HasPrefix(pat, "mcp:") {
			return false
		}
		if hasGitSegment(filepath.ToSlash(pat)) || hasGitSegment(filepath.ToSlash(pr.abs(pat, r.Workspace))) {
			return true
		}
		real, ok := resolve(strings.TrimSuffix(pr.rawAbs(pat, r.Workspace), "/*"))
		return ok && hasGitSegment(filepath.ToSlash(real))
	})
}

// CIHit reports whether a write request reaches a CI configuration file or a
// repository's git directory.
func (pr Protected) CIHit(r Request) (string, bool) {
	if r.Key != "edit" || r.Workspace == "" {
		return "", false
	}
	for _, pat := range r.Patterns {
		abs := pr.abs(pat, r.Workspace)
		// folded before Rel, so that the workspace matches however the path spells it
		rel, err := filepath.Rel(pr.cmp(r.Workspace), pr.cmp(abs))
		if err != nil || strings.HasPrefix(rel, "..") {
			continue
		}
		name := filepath.ToSlash(rel)
		if hasGitSegment(name) {
			return ".git/**", true
		}
		for _, g := range pr.WorkspaceGlobs {
			if globMatch(pr.cmp(g), name) {
				return g, true
			}
		}
	}
	return "", false
}

func (pr Protected) abs(pat, workspace string) string {
	return filepath.Clean(pr.rawAbs(pat, workspace))
}

// rawAbs is abs with `..` left in, for resolve.
func (pr Protected) rawAbs(pat, workspace string) string {
	abs := pat
	if strings.HasPrefix(abs, "~/") {
		if pr.Home != "" {
			abs = joinRaw(pr.Home, abs[2:])
		}
	} else {
		abs = joinRaw(workspace, abs)
	}
	return strings.TrimSuffix(abs, "/*")
}

// hit is structural: paths are compared as paths (as written and with symlinks
// resolved) and, for bash (whose pattern is the command text), as substrings in
// the absolute, ~/ and $HOME/ spellings. It does not parse shell: an obfuscated
// command passes, which is why a command stays behind its own limit.
func (pr Protected) hit(dirs []string, r Request) (string, bool) {
	if r.Key == "bash" {
		return pr.bashHit(dirs, r)
	}
	for _, pat := range r.Patterns {
		if strings.HasPrefix(pat, "mcp:") {
			continue
		}
		abs := pr.abs(pat, r.Workspace)
		forms := []string{abs}
		real, ok := resolve(abs)
		if ok && real != abs {
			forms = append(forms, real)
		}
		if phys, ok := resolve(pr.rawAbs(pat, r.Workspace)); ok && phys != abs && phys != real {
			forms = append(forms, phys)
		}
		// Only a plain read of an existing file is excepted. A folder could be
		// searched and meet a link to the key; a path that cannot be resolved, or
		// whose spelling cannot be trusted, gets nothing either.
		reading := ok && r.Key == "read" && plainPath(pat) && regularFile(real)
		for _, d := range dirs {
			for _, f := range forms {
				if under(pr.cmp(d), pr.cmp(f)) && !(reading && pr.readable(d, f)) {
					return d, true
				}
			}
		}
	}
	return "", false
}

func regularFile(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.Mode().IsRegular()
}

// plainPath reports a pattern that means the path it cleans to. After a link,
// ".." leads elsewhere than cleaning says, and braces can expand to "..".
func plainPath(pat string) bool {
	return !strings.Contains(pat, "{") && !slices.Contains(strings.Split(filepath.ToSlash(pat), "/"), "..")
}

// readable reports a path in a readable directory of the protected directory dir.
// Only dir's own protection is lifted: another protected directory above or
// below it still holds.
func (pr Protected) readable(dir, path string) bool {
	for _, rd := range pr.ReadableDirs {
		if pr.cmp(filepath.Dir(rd)) == pr.cmp(filepath.Clean(dir)) && under(pr.cmp(rd), pr.cmp(path)) {
			return true
		}
	}
	return false
}

// strict is the list with no readable exception, for the checks that guard
// something other than an agent's file read.
func (pr Protected) strict() Protected {
	pr.ReadableDirs = nil
	return pr
}

// bashHit is hit for a command: the raw text (absolute, ~/, $HOME/ and ${HOME}/
// spellings as substrings, which catches what the parser cannot expand) and every
// word the parser resolves to a path, against each directory a `cd` reaches.
func (pr Protected) bashHit(dirs []string, r Request) (string, bool) {
	for _, pat := range r.commandTexts() {
		if strings.HasPrefix(pat, "mcp:") {
			continue
		}
		text := pr.cmp(pat)
		for _, d := range dirs {
			for _, form := range pr.shellForms(d) {
				if strings.Contains(text, pr.cmp(form)) {
					return d, true
				}
			}
		}
	}
	an := pr.analysis(r)
	for _, p := range an.paths {
		for _, d := range dirs {
			if under(pr.cmp(d), pr.cmp(p)) {
				return d, true
			}
		}
	}
	for _, g := range an.globs {
		for _, d := range dirs {
			if pr.globCouldReach(g, d) {
				return d, true
			}
		}
	}
	for _, lit := range an.unknown {
		if d, ok := pr.unknownReaches(lit, dirs); ok {
			return d, true
		}
	}
	return "", false
}

// cmp is a path as compared: folded to lower case on a case-insensitive filesystem.
func (pr Protected) cmp(p string) string {
	if pr.fold {
		return strings.ToLower(p)
	}
	return p
}

// shellForms are the ways a command can write dir: absolute, ~/…, $HOME/… and ${HOME}/….
func (pr Protected) shellForms(dir string) []string {
	forms := []string{dir}
	if h := pr.Home; h != "" && strings.HasPrefix(dir, h+"/") {
		rest := strings.TrimPrefix(dir, h)
		forms = append(forms, "~"+rest, "$HOME"+rest, "${HOME}"+rest)
	}
	return forms
}

// tildeForm is dir written the way a shell command would (~/…), when it is
// under the user's home.
func (pr Protected) tildeForm(dir string) string {
	if h := pr.Home; h != "" && strings.HasPrefix(dir, h+"/") {
		return "~" + strings.TrimPrefix(dir, h)
	}
	return dir
}

func globMatch(glob, rel string) bool {
	if strings.HasSuffix(glob, "/**") {
		base := strings.TrimSuffix(glob, "/**")
		return rel == base || strings.HasPrefix(rel, base+"/")
	}
	return rel == glob
}

// hasGitSegment reports whether a workspace-relative path is a repository's git
// directory (or inside one), at any depth: `.git` as a whole path segment,
// compared as the files package does (foldname), so `.gitignore` and `.github` do
// not match.
func hasGitSegment(rel string) bool {
	for _, seg := range strings.Split(rel, "/") {
		if foldname.IsGitDir(seg) {
			return true
		}
	}
	return false
}
