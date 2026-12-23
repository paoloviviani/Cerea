package workspaces

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"galopin/internal/policy"
)

// Directory is one entry in workspace.suggest's answer (PROTOCOL.md §6):
// directory autocomplete for the "Add workspace" dialog.
type Directory struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	IsGitRepo bool   `json:"isGitRepo"`
	// LeadsToRoot marks a folder outside every workspaceRoot that is on the
	// way to one: a step to browse through, not a folder to add.
	LeadsToRoot bool `json:"leadsToRoot,omitempty"`
}

// maxSuggestions caps how many subdirectories Suggest returns, so a huge
// directory never turns one keystroke into a huge frame.
const maxSuggestions = 20

// Suggest lists at most maxSuggestions subdirectories of prefix's parent
// directory whose name starts with prefix's own basename (a trailing "/"
// means "everything in that directory"). roots confines the result exactly
// as workspace.create does, except that folders on the way to a root are
// listed too (LeadsToRoot), so that a root can be reached by browsing. No
// other folder outside the roots is ever named: that is a security boundary.
// An empty prefix means the roots themselves. An empty roots list means
// "anything under $HOME" rather than "unrestricted": this populates a
// dropdown as someone types, and a machine with no configured roots still
// should not use it to browse the whole filesystem. Symlinks are followed to
// decide directory-ness and to resolve the confinement check, but never into
// /proc or /sys.
//
// Names match exactly, and also ignoring case where the directory's file
// system ignores case (exact matches first).
func Suggest(prefix string, roots []string) ([]Directory, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}

	configured := len(roots) > 0
	effectiveRoots := roots
	if !configured {
		effectiveRoots = []string{home}
	}
	allowed := resolveRoots(effectiveRoots)
	if prefix == "" && configured {
		return allowed.list(), nil
	}

	trailingSlash := prefix == "" || prefix == "~" || strings.HasSuffix(prefix, "/")
	expanded := expandHome(prefix, home)
	if expanded == "" {
		expanded = home
	}
	abs, err := filepath.Abs(expanded)
	if err != nil {
		return nil, err
	}

	var parent, base string
	switch {
	case trailingSlash:
		parent, base = abs, ""
	case strings.HasSuffix(expanded, "/."):
		parent, base = abs, "." // cleaning the path dropped the dot that asks for hidden folders
	default:
		parent, base = filepath.Dir(abs), filepath.Base(abs)
	}
	// Spell the part of the parent that leads to (or is) a root the way the
	// root does, so that what is listed below it is what workspace.create
	// accepts even when the case was typed differently.
	parent = allowed.respell(parent)
	if underProcOrSys(parent) {
		return []Directory{}, nil
	}

	entries, err := readDir(parent)
	if err != nil {
		// Mid-typed or unreadable: no suggestions, not an error. A folder above
		// a root that cannot be listed still has its next steps to offer.
		if !configured || find(allowed.ancestors, parent) == "" {
			return []Directory{}, nil
		}
		entries = allowed.steps(parent)
	}
	resolvedParent, err := policy.ResolvePath(parent)
	if err != nil {
		return []Directory{}, nil
	}

	var exact, folded []os.DirEntry
	fold := false
	if base != "" {
		fold = ignoresCase(parent, entries)
	}
	for _, e := range entries {
		switch {
		case strings.HasPrefix(e.Name(), base):
			exact = append(exact, e)
		case fold && hasPrefixFold(e.Name(), base):
			folded = append(folded, e)
		}
	}

	showHidden := strings.HasPrefix(base, ".")
	out := []Directory{}
	for _, e := range append(exact, folded...) {
		name := e.Name()
		hidden := strings.HasPrefix(name, ".")
		full := filepath.Join(parent, name)
		// A root and the way to it are shown even when hidden: the roots are
		// already known to whoever asks, and there is no other way in.
		var rootSpelling, waySpelling string
		if configured {
			// full is the path as browsed (through symlinks as the root was
			// written); the second is where the entry itself really is. An
			// entry that only points at an ancestor matches neither.
			for _, p := range []string{full, filepath.Join(resolvedParent, name)} {
				if rootSpelling == "" {
					rootSpelling = find(allowed.roots, p)
				}
				if waySpelling == "" {
					waySpelling = find(allowed.ancestors, p)
				}
			}
		}
		if hidden && !showHidden && rootSpelling == "" && waySpelling == "" {
			continue
		}
		if !isDirEntry(e, full) {
			continue
		}
		resolved, err := policy.ResolvePath(full)
		if err != nil || underProcOrSys(resolved) {
			continue
		}
		d := Directory{Path: full, Name: name}
		switch {
		case withinAny(allowed.resolved, resolved):
		case rootSpelling != "":
			d.Path = inCaseOf(rootSpelling, full)
		case waySpelling != "":
			d.Path = inCaseOf(waySpelling, full)
			d.LeadsToRoot = true
		default:
			continue
		}
		d.IsGitRepo = isGitRepo(d.Path)
		out = append(out, d)
		if len(out) == maxSuggestions {
			break
		}
	}
	return out, nil
}

// rootSet is the roots that exist, in every spelling a folder can be reached
// by (as configured, and with symlinks resolved), and the folders above them.
type rootSet struct {
	configured []string // as configured, one per resolved entry
	resolved   []string
	roots      []string // both spellings of the roots
	ancestors  []string // every folder above either spelling
}

func resolveRoots(roots []string) rootSet {
	var set rootSet
	for _, root := range roots {
		written, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		resolved, err := policy.ResolvePath(written)
		if err != nil {
			continue // an unreadable or since-deleted root just contributes no permission
		}
		set.configured = append(set.configured, written)
		set.resolved = append(set.resolved, resolved)
		for _, spelling := range []string{written, resolved} {
			set.roots = append(set.roots, spelling)
			for dir := spelling; filepath.Dir(dir) != dir; {
				dir = filepath.Dir(dir)
				set.ancestors = append(set.ancestors, dir)
			}
		}
	}
	return set
}

// list is the roots themselves, as configured.
func (set rootSet) list() []Directory {
	out := []Directory{}
	seen := map[string]bool{}
	for i, path := range set.configured {
		resolved := set.resolved[i]
		info, err := os.Stat(resolved)
		if seen[resolved] || err != nil || !info.IsDir() || underProcOrSys(resolved) {
			continue
		}
		seen[resolved] = true
		out = append(out, Directory{Path: path, Name: filepath.Base(path), IsGitRepo: isGitRepo(path)})
		if len(out) == maxSuggestions {
			break
		}
	}
	return out
}

// steps is the entries of dir that lead to a root or are one, read off the
// roots' own paths, for a dir that cannot be listed.
func (set rootSet) steps(dir string) []os.DirEntry {
	var names []string
	for _, root := range set.roots {
		rel, err := filepath.Rel(dir, root)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			continue
		}
		name, _, _ := strings.Cut(rel, string(filepath.Separator))
		names = append(names, name)
	}
	slices.Sort(names)
	var out []os.DirEntry
	for _, name := range slices.Compact(names) {
		if info, err := lstatPath(filepath.Join(dir, name)); err == nil {
			out = append(out, fs.FileInfoToDirEntry(info))
		}
	}
	return out
}

// respell replaces the longest leading part of path that names a root or a
// folder above one, in another case, with the root's own spelling.
func (set rootSet) respell(path string) string {
	parts := strings.Split(path, string(filepath.Separator))
	for n := len(parts); n > 1; n-- {
		head := strings.Join(parts[:n], string(filepath.Separator))
		spelling := find(set.roots, head)
		if spelling == "" {
			spelling = find(set.ancestors, head)
		}
		if spelling != "" {
			return filepath.Join(append([]string{spelling}, parts[n:]...)...)
		}
	}
	return path
}

// find returns the candidate that names the same folder as path: the same
// string, or one that differs only in case and that the file system says is
// the same folder. "" when there is none.
func find(candidates []string, path string) string {
	for _, c := range candidates {
		if c == path {
			return c
		}
	}
	for _, c := range candidates {
		if !strings.EqualFold(c, path) {
			continue
		}
		// Not following a final symlink: one that only points at a candidate
		// is not another spelling of it.
		a, errA := lstatPath(c)
		b, errB := lstatPath(path)
		if errA == nil && errB == nil && os.SameFile(a, b) {
			return c
		}
	}
	return ""
}

// Replaceable in tests, to stand in for a file system that ignores case and
// for a folder that cannot be listed.
var (
	lstatPath = os.Lstat
	readDir   = os.ReadDir
)

// inCaseOf is path, or spelling when the two differ only in case.
func inCaseOf(spelling, path string) string {
	if strings.EqualFold(spelling, path) {
		return spelling
	}
	return path
}

// ignoresCase reports whether dir's file system finds a file by its name in
// another case. It costs two stats: one entry, looked up as it is and with
// its case swapped. A directory with no entry to try counts as case-exact.
func ignoresCase(dir string, entries []os.DirEntry) bool {
	listed := make(map[string]bool, len(entries))
	for _, e := range entries {
		listed[e.Name()] = true
	}
	for _, e := range entries {
		swapped := swapCase(e.Name())
		if swapped == e.Name() || listed[swapped] {
			continue
		}
		a, errA := lstatPath(filepath.Join(dir, e.Name()))
		b, errB := lstatPath(filepath.Join(dir, swapped))
		return errA == nil && errB == nil && os.SameFile(a, b)
	}
	return false
}

func swapCase(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsUpper(r) {
			return unicode.ToLower(r)
		}
		return unicode.ToUpper(r)
	}, s)
}

func hasPrefixFold(name, prefix string) bool {
	runes := []rune(name)
	n := len([]rune(prefix))
	return len(runes) >= n && strings.EqualFold(string(runes[:n]), prefix)
}

// expandHome resolves a leading "~" or "~/" against home; string
// concatenation (not filepath.Join) so a trailing slash in prefix survives
// for the trailingSlash check above.
func expandHome(prefix, home string) string {
	if prefix == "~" {
		return home
	}
	if strings.HasPrefix(prefix, "~/") {
		return home + "/" + prefix[2:]
	}
	return prefix
}

func underProcOrSys(path string) bool {
	return path == "/proc" || strings.HasPrefix(path, "/proc/") ||
		path == "/sys" || strings.HasPrefix(path, "/sys/")
}

func withinAny(roots []string, path string) bool {
	for _, root := range roots {
		// The root "/" already ends in the separator.
		below := strings.TrimSuffix(root, string(filepath.Separator)) + string(filepath.Separator)
		if path == root || strings.HasPrefix(path, below) {
			return true
		}
	}
	return false
}

// isDirEntry follows a symlink entry one level to decide directory-ness;
// os.DirEntry.IsDir reports the symlink itself as not-a-dir otherwise.
func isDirEntry(e os.DirEntry, full string) bool {
	if e.Type()&os.ModeSymlink != 0 {
		info, err := os.Stat(full)
		return err == nil && info.IsDir()
	}
	return e.IsDir()
}
