package files

// Workspace search: files.find (quick open) and files.grep (search in files),
// PROTOCOL.md §9.3, ADR 0135. Pure Go, no ripgrep.
//
// Which files are candidates: in a git work tree, `git ls-files -co
// --exclude-standard` (tracked plus untracked-but-not-ignored, so every
// .gitignore, nested ones, .git/info/exclude and the user's global excludes
// apply, exactly as git itself sees them: engine "git"). Outside a git work
// tree, or when git is missing, a bounded walk that reads the .gitignore
// files it meets (engine "walk"). Either way the deny list (the machine
// policy's fileDeny, files and folders), .git, symlinks, anything that is not
// a regular file, binary files and files over MaxGrepFileBytes are never
// searched and never returned. Every read goes through os.Root.

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"galopin/internal/foldname"
)

// Search limits (PROTOCOL.md §9.3).
const (
	DefaultFindLimit = 50
	MaxFindLimit     = 200
	DefaultGrepLimit = 200
	MaxGrepLimit     = 1000
	MaxWalkFiles     = 50000
	MaxGrepFileBytes = 1 << 20
	MaxMatchText     = 512
	MaxPatternLen    = 1000
	SearchDeadline   = 5 * time.Second
	walkDeadline     = 3 * time.Second
	listCacheTTL     = 3 * time.Second
)

// FindResult is files.find's answer.
type FindResult struct {
	Paths     []string `json:"paths"`
	Truncated bool     `json:"truncated"`
}

// GrepMatch is one matching line.
type GrepMatch struct {
	Path   string `json:"path"`
	Line   int    `json:"line"`   // 1-based
	Column int    `json:"column"` // 1-based, in characters, of the first match on the line
	Text   string `json:"text"`   // the line, at most MaxMatchText characters
}

// GrepResult is files.grep's answer.
type GrepResult struct {
	Matches   []GrepMatch `json:"matches"`
	Truncated bool        `json:"truncated"`
	Engine    string      `json:"engine"` // git | walk
}

type fileList struct {
	at        time.Time
	paths     []string
	truncated bool
	engine    string
}

type listCache struct {
	mu sync.Mutex
	m  map[string]fileList
}

// candidates lists the searchable file paths of a workspace, sorted. The list
// is cached per root for listCacheTTL: quick open asks on every keystroke.
func (s *Service) candidates(ctx context.Context, root string) (fileList, error) {
	s.lists.mu.Lock()
	if c, ok := s.lists.m[root]; ok && time.Since(c.at) < listCacheTTL {
		s.lists.mu.Unlock()
		return c, nil
	}
	s.lists.mu.Unlock()

	r, err := openRoot(root)
	if err != nil {
		return fileList{}, err
	}
	defer r.Close()

	var l fileList
	if paths, ok := gitFiles(ctx, root); ok {
		l = fileList{paths: paths, engine: "git"}
		if len(l.paths) > MaxWalkFiles {
			l.paths, l.truncated = l.paths[:MaxWalkFiles], true
		}
	} else {
		l = s.walkFiles(ctx, r)
	}
	l.paths = s.filterPaths(l.paths)
	sort.Strings(l.paths)
	l.at = time.Now()

	s.lists.mu.Lock()
	if s.lists.m == nil {
		s.lists.m = map[string]fileList{}
	}
	if len(s.lists.m) > 16 {
		s.lists.m = map[string]fileList{}
	}
	s.lists.m[root] = l
	s.lists.mu.Unlock()
	return l, nil
}

// filterPaths drops .git, and any path whose own name or a folder on the way
// is on the deny list.
func (s *Service) filterPaths(in []string) []string {
	out := in[:0]
	denied := map[string]bool{}
	for _, p := range in {
		if isGitDir(p) || s.deniedPath(p, denied) {
			continue
		}
		out = append(out, p)
	}
	return out
}

// deniedPath is true when p, or any folder above it, matches the deny list.
// memo caches the folders already judged.
func (s *Service) deniedPath(p string, memo map[string]bool) bool {
	for i := 0; i < len(p); i++ {
		if p[i] != '/' {
			continue
		}
		dir := p[:i]
		d, ok := memo[dir]
		if !ok {
			d = s.Redacted(dir)
			memo[dir] = d
		}
		if d {
			return true
		}
	}
	return s.Redacted(p)
}

func gitFiles(ctx context.Context, root string) ([]string, bool) {
	ctx, cancel := context.WithTimeout(ctx, gitTimeout)
	defer cancel()
	if !isGitRepo(ctx, root) {
		return nil, false
	}
	// --deduplicate: a path both tracked and modified is listed once.
	out, err := gitCmd(ctx, root, "ls-files", "-z", "-co", "--exclude-standard", "--deduplicate").Output()
	if err != nil {
		return nil, false
	}
	var paths []string
	for _, p := range strings.Split(string(out), "\x00") {
		if p != "" {
			paths = append(paths, p)
		}
	}
	return paths, true
}

// walkFiles is the fallback outside a git work tree: a walk through os.Root
// (symlinks are not followed) that stops at MaxWalkFiles or walkDeadline and
// honours the .gitignore files it meets.
func (s *Service) walkFiles(ctx context.Context, r *os.Root) fileList {
	ctx, cancel := context.WithTimeout(ctx, walkDeadline)
	defer cancel()
	l := fileList{engine: "walk"}
	var walk func(dir string, rules []ignoreRules) bool
	walk = func(dir string, rules []ignoreRules) bool {
		if ctx.Err() != nil {
			l.truncated = true
			return false
		}
		if data, err := readSmall(r, path.Join(dir, ".gitignore"), 1<<20); err == nil {
			rules = append(rules[:len(rules):len(rules)], parseIgnore(dir, data))
		}
		f, err := r.Open(dir)
		if err != nil {
			return true
		}
		ents, _ := f.ReadDir(-1)
		f.Close()
		sort.Slice(ents, func(i, j int) bool { return ents[i].Name() < ents[j].Name() })
		for _, e := range ents {
			rel := path.Join(dir, e.Name())
			if dir == "." {
				rel = e.Name()
			}
			if foldname.IsGitDir(e.Name()) || e.Type()&fs.ModeSymlink != 0 || s.Redacted(rel) {
				continue
			}
			if ignoredBy(rules, rel, e.IsDir()) {
				continue
			}
			switch {
			case e.IsDir():
				if !walk(rel, rules) {
					return false
				}
			case e.Type().IsRegular():
				if len(l.paths) >= MaxWalkFiles {
					l.truncated = true
					return false
				}
				l.paths = append(l.paths, rel)
			}
		}
		return true
	}
	walk(".", nil)
	return l
}

func readSmall(r *os.Root, rel string, max int64) ([]byte, error) {
	f, err := r.Open(rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > max {
		return nil, errors.New("not readable")
	}
	return io.ReadAll(io.LimitReader(f, max))
}

// ---- find ----------------------------------------------------------------

// Find is files.find: fuzzy path matching over the searchable files. The
// query's characters must appear in order in the path; matches in the file
// name, at word starts and contiguous runs rank first, then shorter paths.
func (s *Service) Find(ctx context.Context, root, query string, limit int) (FindResult, error) {
	query = strings.TrimSpace(query)
	if query == "" || len(query) > MaxPatternLen {
		return FindResult{}, fmt.Errorf("%w: query is required (at most %d characters)", ErrInvalid, MaxPatternLen)
	}
	if limit <= 0 {
		limit = DefaultFindLimit
	}
	if limit > MaxFindLimit {
		limit = MaxFindLimit
	}
	ctx, cancel := context.WithTimeout(ctx, SearchDeadline)
	defer cancel()
	list, err := s.candidates(ctx, root)
	if err != nil {
		return FindResult{}, err
	}
	q := []rune(strings.ToLower(query))
	type hit struct {
		path  string
		score int
	}
	var hits []hit
	truncated := list.truncated
	for i, p := range list.paths {
		if i%1024 == 0 && ctx.Err() != nil {
			truncated = true
			break
		}
		if sc, ok := fuzzyScore(p, q); ok {
			hits = append(hits, hit{p, sc})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		return hits[i].path < hits[j].path
	})
	r, err := openRoot(root)
	if err != nil {
		return FindResult{}, err
	}
	defer r.Close()
	res := FindResult{Paths: []string{}}
	for _, h := range hits {
		// The list may be seconds old (and git lists deleted tracked files):
		// only a regular file that is still there is returned.
		f, _, err := s.openPlain(r, h.path)
		if err != nil {
			continue
		}
		f.Close()
		if len(res.Paths) == limit {
			truncated = true
			break
		}
		res.Paths = append(res.Paths, h.path)
	}
	res.Truncated = truncated
	return res, nil
}

// fuzzyScore: ok when q is a subsequence of p (case-insensitive).
func fuzzyScore(p string, q []rune) (int, bool) {
	lp := []rune(strings.ToLower(p))
	base := strings.LastIndexByte(p, '/') + 1
	baseRunes := len([]rune(p[:base]))
	score, qi, prev := 0, 0, -2
	for i, c := range lp {
		if qi == len(q) {
			break
		}
		if c != q[qi] {
			continue
		}
		score += 1
		if i == prev+1 {
			score += 6 // contiguous
		}
		if i == 0 || strings.ContainsRune("/_-. ", lp[i-1]) {
			score += 5 // word start
		}
		if i >= baseRunes {
			score += 3 // in the file name
		}
		prev = i
		qi++
	}
	if qi < len(q) {
		return 0, false
	}
	// A query that is a plain substring of the file name beats scattered hits.
	if strings.Contains(strings.ToLower(p[base:]), string(q)) {
		score += 40
		if strings.HasPrefix(strings.ToLower(p[base:]), string(q)) {
			score += 20
		}
	}
	return score*4 - len(lp)/8, true
}

// ---- grep ----------------------------------------------------------------

// GrepOptions are files.grep's parameters.
type GrepOptions struct {
	Pattern       string
	Regex         bool
	CaseSensitive bool
	Glob          string
	Limit         int
}

// Grep is files.grep: the lines that contain the pattern, in path order.
// One entry per matching line (the column is the first match on it).
func (s *Service) Grep(ctx context.Context, root string, o GrepOptions) (GrepResult, error) {
	if o.Pattern == "" || len(o.Pattern) > MaxPatternLen {
		return GrepResult{}, fmt.Errorf("%w: pattern is required (at most %d characters)", ErrInvalid, MaxPatternLen)
	}
	expr := o.Pattern
	if !o.Regex {
		expr = regexp.QuoteMeta(expr)
	}
	if !o.CaseSensitive {
		expr = "(?i)" + expr
	}
	re, err := regexp.Compile(expr) // RE2: linear time, no catastrophic backtracking
	if err != nil {
		return GrepResult{}, fmt.Errorf("%w: not a valid pattern: %v", ErrInvalid, err)
	}
	var glob *regexp.Regexp
	if o.Glob != "" {
		if glob, err = compileGlob(o.Glob); err != nil {
			return GrepResult{}, fmt.Errorf("%w: not a valid glob: %v", ErrInvalid, err)
		}
	}
	limit := o.Limit
	if limit <= 0 {
		limit = DefaultGrepLimit
	}
	if limit > MaxGrepLimit {
		limit = MaxGrepLimit
	}
	ctx, cancel := context.WithTimeout(ctx, SearchDeadline)
	defer cancel()
	list, err := s.candidates(ctx, root)
	if err != nil {
		return GrepResult{}, err
	}
	r, err := openRoot(root)
	if err != nil {
		return GrepResult{}, err
	}
	defer r.Close()

	res := GrepResult{Matches: []GrepMatch{}, Engine: list.engine, Truncated: list.truncated}
	// The list is sorted, so one folder's files follow each other.
	files := s.plainOpener(r)
	defer files.close()
	for _, p := range list.paths {
		if ctx.Err() != nil {
			res.Truncated = true
			break
		}
		if glob != nil && !globMatchesPath(glob, o.Glob, p) {
			continue
		}
		s.scanFile(ctx, files, p, re, limit-len(res.Matches)+1, &res.Matches)
		if len(res.Matches) > limit {
			res.Matches = res.Matches[:limit]
			res.Truncated = true
			break
		}
	}
	return res, nil
}

// scanFile appends the matching lines of one file (at most max). Binary
// files, files over MaxGrepFileBytes and anything that is not a regular file
// are skipped.
func (s *Service) scanFile(ctx context.Context, files *plainOpener, rel string, re *regexp.Regexp, max int, out *[]GrepMatch) bool {
	f, info, err := files.open(rel) // no link is followed, not even a folder's
	if err != nil {
		return false
	}
	defer f.Close()
	if info.Size() > MaxGrepFileBytes || info.Size() == 0 {
		return false
	}
	br := bufio.NewReaderSize(f, 64<<10)
	head, _ := br.Peek(sniffBytes)
	if looksBinary(head) {
		return false
	}
	added := 0
	for n := 1; ; n++ {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			line = bytes.TrimRight(line, "\r\n")
			if loc := re.FindIndex(line); loc != nil {
				if !utf8.Valid(line) {
					return false // invalid UTF-8 past the sniff: binary after all
				}
				text := string(line)
				col := utf8.RuneCount(line[:loc[0]]) + 1
				if utf8.RuneCountInString(text) > MaxMatchText {
					text = string([]rune(text)[:MaxMatchText])
				}
				*out = append(*out, GrepMatch{Path: rel, Line: n, Column: col, Text: text})
				added++
				if added >= max {
					return true
				}
			}
		}
		if err != nil {
			return false
		}
		if n%2000 == 0 && ctx.Err() != nil {
			return false
		}
	}
}

// ---- globs and .gitignore -------------------------------------------------

// compileGlob turns a glob into a regexp over "/"-separated paths: "*" and
// "?" stop at "/", "**" crosses it, "[...]" is a class, "{a,b}" an
// alternation.
func compileGlob(g string) (*regexp.Regexp, error) {
	var b strings.Builder
	b.WriteString("^")
	inAlt := false
	for i := 0; i < len(g); i++ {
		c := g[i]
		switch c {
		case '*':
			if i+1 < len(g) && g[i+1] == '*' {
				i++
				if i+1 < len(g) && g[i+1] == '/' {
					i++
					b.WriteString("(?:.*/)?")
				} else {
					b.WriteString(".*")
				}
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '[':
			j := strings.IndexByte(g[i:], ']')
			if j < 0 {
				return nil, errors.New("unclosed [")
			}
			class := g[i+1 : i+j]
			if strings.HasPrefix(class, "!") {
				class = "^" + class[1:]
			}
			b.WriteString("[" + class + "]")
			i += j
		case '{':
			inAlt = true
			b.WriteString("(?:")
		case '}':
			if inAlt {
				inAlt = false
				b.WriteString(")")
			} else {
				b.WriteString(`\}`)
			}
		case ',':
			if inAlt {
				b.WriteString("|")
			} else {
				b.WriteString(",")
			}
		case '\\':
			if i+1 < len(g) {
				i++
				b.WriteString(regexp.QuoteMeta(string(g[i])))
			}
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	b.WriteString("$")
	return regexp.Compile(b.String())
}

// globMatchesPath: a glob without "/" matches the base name (like
// `rg -g '*.go'`); one with "/" matches the whole path.
func globMatchesPath(re *regexp.Regexp, glob, rel string) bool {
	if !strings.Contains(glob, "/") {
		return re.MatchString(path.Base(rel))
	}
	return re.MatchString(rel)
}

type ignoreRule struct {
	re      *regexp.Regexp
	negate  bool
	dirOnly bool
}

// ignoreRules are one .gitignore's rules, relative to its directory.
type ignoreRules struct {
	dir   string
	rules []ignoreRule
}

func parseIgnore(dir string, data []byte) ignoreRules {
	out := ignoreRules{dir: dir}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimRight(line, "\r")
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimRight(line, " ")
		var r ignoreRule
		if strings.HasPrefix(line, "!") {
			r.negate, line = true, line[1:]
		}
		if strings.HasSuffix(line, "/") {
			r.dirOnly, line = true, strings.TrimRight(line, "/")
		}
		if line == "" {
			continue
		}
		anchored := strings.Contains(line, "/")
		line = strings.TrimPrefix(line, "/")
		if !anchored {
			line = "**/" + line
		}
		// A match on a directory also covers everything below it.
		re, err := compileGlob(line)
		if err != nil {
			continue
		}
		r.re = re
		out.rules = append(out.rules, r)
	}
	return out
}

// ignoredBy applies the .gitignore files from the root down: the last rule
// that matches decides.
func ignoredBy(sets []ignoreRules, rel string, isDir bool) bool {
	ignored := false
	for _, set := range sets {
		sub := rel
		if set.dir != "." {
			if !strings.HasPrefix(rel, set.dir+"/") {
				continue
			}
			sub = rel[len(set.dir)+1:]
		}
		for _, r := range set.rules {
			if r.dirOnly && !isDir {
				continue
			}
			if r.re.MatchString(sub) {
				ignored = !r.negate
			}
		}
	}
	return ignored
}
