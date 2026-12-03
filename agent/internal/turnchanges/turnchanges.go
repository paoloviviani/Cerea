// Package turnchanges answers "what did the agent change in this turn?" with
// git itself, whichever engine ran the turn (ADR 0108's engine-independent
// features; the /code change review).
//
// When a turn starts, the workspace is snapshotted as a git tree object, built
// in a private copy of the index so the user's own index, stash and branches
// are never touched (`git add -A` into a temporary index, then `git
// write-tree`; the objects are unreachable and git's own gc collects them).
// When the turn ends it is snapshotted again, and the turn's changes are the
// difference of the two trees. A shell command's writes count; so do files
// the engine's edit tools never reported. Ignored files are, as in git, not
// part of either tree.
//
// The record is in memory: a galopin restart forgets the turns, and the
// caller then falls back to the checkout's uncommitted changes. Nothing here
// is written to the workspace except git objects; the temporary indexes live
// in the OS temp directory (mode 0600) and are removed with the session.
package turnchanges

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Limits.
const (
	MaxFiles     = 200
	MaxFileBytes = 256 << 10
	MaxTurns     = 64 // per session; the oldest is forgotten
	snapTimeout  = 20 * time.Second
)

// Markers shown in place of content.
const (
	MarkerBinary    = "(binary file)"
	MarkerLarge     = "(file too large to show)"
	MarkerProtected = "(content not shown)"
)

// ErrNotARepo means the workspace is not inside a git work tree.
var ErrNotARepo = errors.New("not a git work tree")

// ErrUnknownTurn means no turn this process recorded contains the message.
var ErrUnknownTurn = errors.New("no recorded turn for that message")

// Status of one changed file.
type Status string

const (
	Added    Status = "added"
	Modified Status = "modified"
	Deleted  Status = "deleted"
)

// Change is one file's difference between two snapshots. Before and After
// carry the whole text, except when the file is Binary, Large or Redacted:
// then they hold a marker and the file can be listed but neither diffed nor
// reverted.
type Change struct {
	Path      string `json:"path"`
	Status    Status `json:"status"`
	Before    string `json:"before"`
	After     string `json:"after"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Binary    bool   `json:"binary,omitempty"`
	Large     bool   `json:"large,omitempty"`
	Redacted  bool   `json:"redacted,omitempty"`
}

// Result is one changes answer.
type Result struct {
	// Scope: "turn" (the turn the message belongs to) or "session" (every
	// turn galopin has seen of the session).
	Scope string `json:"scope"`
	// Since is when the compared snapshot was taken (unix ms).
	Since int64 `json:"since"`
	// Running is true while the last turn in scope has not ended: the files
	// are the changes so far.
	Running   bool     `json:"running"`
	Files     []Change `json:"files"`
	Truncated bool     `json:"truncated,omitempty"`
}

// Hide reports whether a path's content must not be read into a result:
// the deny list, galopin's own state, the credential stores. rel is
// workspace-relative with forward slashes.
type Hide func(rel string) bool

type turn struct {
	start   time.Time
	base    string // tree before the turn; "" when the snapshot failed
	end     string // tree after; "" while running
	done    bool
	snapped chan struct{} // closed when base is settled
	ended   chan struct{} // closed when end is settled (after done)
	msgs    map[string]bool
}

type sessionRec struct {
	dir   string
	index string
	turns []*turn
	mu    sync.Mutex // serializes git work on this session's index
}

// Tracker is the per-process record. The zero value is not usable; use New.
type Tracker struct {
	mu   sync.Mutex
	sess map[string]*sessionRec
}

// New returns an empty Tracker.
func New() *Tracker { return &Tracker{sess: map[string]*sessionRec{}} }

func (t *Tracker) rec(sessionID, dir string) *sessionRec {
	t.mu.Lock()
	defer t.mu.Unlock()
	r := t.sess[sessionID]
	if r == nil {
		r = &sessionRec{dir: dir}
		t.sess[sessionID] = r
	}
	if dir != "" {
		r.dir = dir
	}
	return r
}

// Begin opens a turn for the session, snapshotting the workspace first. A turn
// already open (a steered or queued prompt, the busy event after the prompt op)
// makes it a no-op. A workspace that is not a git work tree records nothing.
// It blocks for the snapshot, bounded.
func (t *Tracker) Begin(ctx context.Context, sessionID, dir string) {
	if t == nil || sessionID == "" || dir == "" {
		return
	}
	r := t.rec(sessionID, dir)
	t.mu.Lock()
	if n := len(r.turns); n > 0 && !r.turns[n-1].done {
		t.mu.Unlock()
		return
	}
	tn := &turn{start: time.Now(), snapped: make(chan struct{}), ended: make(chan struct{}), msgs: map[string]bool{}}
	r.turns = append(r.turns, tn)
	if len(r.turns) > MaxTurns {
		r.turns = r.turns[len(r.turns)-MaxTurns:]
	}
	t.mu.Unlock()
	tree, err := r.snapshot(ctx, sessionID)
	t.mu.Lock()
	if err != nil {
		// Not a repo (or git failed): this turn has no baseline.
		tn.base = ""
	} else {
		tn.base = tree
	}
	t.mu.Unlock()
	close(tn.snapped)
}

// Note records that a message belongs to the session's open turn.
func (t *Tracker) Note(sessionID, messageID string) {
	if t == nil || messageID == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	r := t.sess[sessionID]
	if r == nil || len(r.turns) == 0 {
		return
	}
	if tn := r.turns[len(r.turns)-1]; !tn.done {
		tn.msgs[messageID] = true
	}
}

// End closes the session's open turn, snapshotting the workspace after it.
func (t *Tracker) End(ctx context.Context, sessionID string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	r := t.sess[sessionID]
	var tn *turn
	if r != nil && len(r.turns) > 0 && !r.turns[len(r.turns)-1].done {
		tn = r.turns[len(r.turns)-1]
	}
	if tn != nil {
		tn.done = true // a prompt right after this may open the next turn at once
	}
	t.mu.Unlock()
	if tn == nil {
		return
	}
	<-tn.snapped
	var tree string
	if tn.base != "" {
		tree, _ = r.snapshot(ctx, sessionID)
	}
	t.mu.Lock()
	tn.end = tree
	t.mu.Unlock()
	close(tn.ended)
}

// Forget drops the session's record and its temporary index.
func (t *Tracker) Forget(sessionID string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	r := t.sess[sessionID]
	delete(t.sess, sessionID)
	t.mu.Unlock()
	if r != nil && r.index != "" {
		_ = os.Remove(r.index)
	}
}

// Close removes every temporary index (galopin shutting down).
func (t *Tracker) Close() {
	if t == nil {
		return
	}
	t.mu.Lock()
	all := t.sess
	t.sess = map[string]*sessionRec{}
	t.mu.Unlock()
	for _, r := range all {
		if r.index != "" {
			_ = os.Remove(r.index)
		}
	}
}

// Changes is the session's changes: the turn that holds messageID, or, with
// an empty messageID, everything since the first turn galopin recorded.
// ErrNotARepo and ErrUnknownTurn are the two callers' fallbacks.
func (t *Tracker) Changes(ctx context.Context, sessionID, dir, messageID string, hide Hide) (Result, error) {
	if t == nil {
		return Result{}, ErrUnknownTurn
	}
	if !isRepo(ctx, dir) {
		return Result{}, ErrNotARepo
	}
	t.mu.Lock()
	r := t.sess[sessionID]
	var first, last *turn
	if r != nil {
		if messageID == "" {
			for _, tn := range r.turns {
				if tn.base != "" || !tn.isSettled() {
					first = tn
					break
				}
			}
			if n := len(r.turns); n > 0 {
				last = r.turns[n-1]
			}
		} else {
			for _, tn := range r.turns {
				if tn.msgs[messageID] {
					first, last = tn, tn
					break
				}
			}
		}
	}
	t.mu.Unlock()
	if first == nil || last == nil {
		return Result{}, ErrUnknownTurn
	}
	<-first.snapped
	t.mu.Lock()
	base := first.base
	since := first.start
	t.mu.Unlock()
	if base == "" {
		return Result{}, ErrUnknownTurn
	}
	// The end of the range: the last turn's closing snapshot, or now.
	t.mu.Lock()
	done := last.done
	t.mu.Unlock()
	running := !done
	var end string
	if done {
		<-last.ended
		t.mu.Lock()
		end = last.end
		t.mu.Unlock()
		if end == "" {
			return Result{}, ErrUnknownTurn
		}
	}
	if running {
		tree, err := r.snapshot(ctx, sessionID)
		if err != nil {
			return Result{}, err
		}
		end = tree
	}
	scope := "turn"
	if messageID == "" {
		scope = "session"
	}
	files, truncated, err := diffTrees(ctx, dir, base, end, hide)
	if err != nil {
		return Result{}, err
	}
	return Result{Scope: scope, Since: since.UnixMilli(), Running: running, Files: files, Truncated: truncated}, nil
}

func (tn *turn) isSettled() bool {
	select {
	case <-tn.snapped:
		return true
	default:
		return false
	}
}

// snapshot writes the workspace as a tree using this session's private index.
func (r *sessionRec) snapshot(ctx context.Context, sessionID string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, snapTimeout)
	defer cancel()
	if !isRepo(ctx, r.dir) {
		return "", ErrNotARepo
	}
	if r.index == "" {
		sum := sha256.Sum256([]byte(sessionID))
		f, err := os.CreateTemp("", "galopin-turn-index-"+hex.EncodeToString(sum[:4])+"-")
		if err != nil {
			return "", err
		}
		r.index = f.Name()
		_ = f.Close()
		// Seed from the real index so the first add only hashes what differs.
		if real, err := gitOut(ctx, r.dir, nil, "rev-parse", "--path-format=absolute", "--git-path", "index"); err == nil {
			if b, err := os.ReadFile(strings.TrimSpace(real)); err == nil {
				_ = os.WriteFile(r.index, b, 0o600)
			}
		}
	}
	env := []string{"GIT_INDEX_FILE=" + r.index}
	if _, err := gitOut(ctx, r.dir, env, "add", "-A", "--", "."); err != nil {
		return "", err
	}
	out, err := gitOut(ctx, r.dir, env, "write-tree")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

func isRepo(ctx context.Context, dir string) bool {
	out, err := gitOut(ctx, dir, nil, "rev-parse", "--is-inside-work-tree")
	return err == nil && strings.TrimSpace(out) == "true"
}

func gitOut(ctx context.Context, dir string, env []string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir, "-c", "core.fsmonitor=false", "-c", "core.quotepath=off"}, args...)...)
	cmd.Env = append(os.Environ(), append([]string{"GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0"}, env...)...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return out.String(), errors.New(strings.TrimSpace(err.Error() + ": " + errb.String()))
	}
	return out.String(), nil
}

// diffTrees lists the files that differ between two trees, with their text.
func diffTrees(ctx context.Context, dir, a, b string, hide Hide) ([]Change, bool, error) {
	if a == b {
		return []Change{}, false, nil
	}
	raw, err := gitOut(ctx, dir, nil, "diff-tree", "-r", "-z", "--no-renames", "--raw", "--no-abbrev", a, b)
	if err != nil {
		return nil, false, err
	}
	fields := strings.Split(raw, "\x00")
	type entry struct {
		status, oldMode, newMode, oldHash, newHash, path string
	}
	var entries []entry
	for i := 0; i+1 < len(fields); i += 2 {
		meta := strings.Fields(strings.TrimPrefix(fields[i], ":"))
		if len(meta) < 5 {
			break
		}
		entries = append(entries, entry{status: meta[4], oldMode: meta[0], newMode: meta[1], oldHash: meta[2], newHash: meta[3], path: fields[i+1]})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].path < entries[j].path })
	// The tree paths are relative to the repository root; the workspace may be
	// a subdirectory of it, and the explorer's paths are workspace-relative.
	prefix := ""
	if p, err := gitOut(ctx, dir, nil, "rev-parse", "--show-prefix"); err == nil {
		prefix = strings.TrimSpace(p)
	}
	truncated := false
	out := []Change{}
	for _, e := range entries {
		if e.oldMode == "160000" || e.newMode == "160000" {
			continue // a submodule pointer has no text
		}
		rel := e.path
		if prefix != "" {
			if !strings.HasPrefix(rel, prefix) {
				continue
			}
			rel = strings.TrimPrefix(rel, prefix)
		}
		if len(out) >= MaxFiles {
			truncated = true
			break
		}
		c := Change{Path: rel, Status: Modified}
		switch e.status[0] {
		case 'A':
			c.Status = Added
		case 'D':
			c.Status = Deleted
		}
		if hide != nil && hide(rel) {
			c.Redacted = true
			c.Before, c.After = marker(c.Status, MarkerProtected)
			out = append(out, c)
			continue
		}
		var before, after string
		var binB, binA, bigB, bigA bool
		if c.Status != Added {
			before, binB, bigB = blob(ctx, dir, e.oldHash)
		}
		if c.Status != Deleted {
			after, binA, bigA = blob(ctx, dir, e.newHash)
		}
		switch {
		case binB || binA:
			c.Binary = true
			c.Before, c.After = marker(c.Status, MarkerBinary)
		case bigB || bigA:
			c.Large = true
			c.Before, c.After = marker(c.Status, MarkerLarge)
		default:
			c.Before, c.After = before, after
			c.Additions, c.Deletions = lineDelta(before, after)
		}
		out = append(out, c)
	}
	return out, truncated, nil
}

func marker(s Status, m string) (string, string) {
	switch s {
	case Added:
		return "", m
	case Deleted:
		return m, ""
	}
	return m, m
}

// blob reads one object: its text, or a flag when it is binary or too large.
func blob(ctx context.Context, dir, hash string) (text string, binary, large bool) {
	sz, err := gitOut(ctx, dir, nil, "cat-file", "-s", hash)
	if err != nil {
		return "", false, false
	}
	if n, _ := strconv.Atoi(strings.TrimSpace(sz)); n > MaxFileBytes {
		return "", false, true
	}
	s, err := gitOut(ctx, dir, nil, "cat-file", "blob", hash)
	if err != nil {
		return "", false, false
	}
	if strings.IndexByte(s, 0) >= 0 {
		return "", true, false
	}
	return s, false, false
}

// lineDelta counts added and removed lines with a multiset estimate, the same
// cheap badge figure the checkout diff uses; the client aligns the real diff.
func lineDelta(before, after string) (int, int) {
	split := func(s string) []string {
		if s == "" {
			return nil
		}
		return strings.Split(strings.TrimSuffix(s, "\n"), "\n")
	}
	seen := map[string]int{}
	for _, l := range split(before) {
		seen[l]++
	}
	add := 0
	for _, l := range split(after) {
		if seen[l] > 0 {
			seen[l]--
		} else {
			add++
		}
	}
	del := 0
	for _, n := range seen {
		del += n
	}
	return add, del
}
