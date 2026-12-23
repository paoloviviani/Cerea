package files

// The small git panel's ops (PROTOCOL.md §9.3 git.*, ADR 0135 part 4):
// status, the two sides of one file's diff, stage, unstage, commit, and the
// branch list / create / switch. They run the machine's own `git` in the
// workspace folder, never a shell, and never touch a remote: no push, pull,
// fetch or clone, and no credential is read. A path goes through the same
// confinement and deny list as files.read; .git itself is never named.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// MaxCommitMessage is the longest commit message accepted, in bytes.
	MaxCommitMessage = 16 << 10
	// MaxGitPaths is the most paths one stage or unstage call may name.
	MaxGitPaths = 2000
	// MaxBranches is the most branch names git.branch lists.
	MaxBranches = 500

	gitWriteTimeout = 30 * time.Second

	// MaxHookOutputLines and MaxHookOutputBytes cap what a commit reports of its
	// hooks' output: the last lines, so the end of a failing run is there.
	MaxHookOutputLines = 200
	MaxHookOutputBytes = 32 << 10
)

// CommitTimeout is how long a commit, hooks included, may run before it is
// stopped. 120 s: long enough for a usual pre-commit (a linter, a few tests),
// short enough that a hung hook does not hold the link's op for good. A var so
// tests can shorten it.
var CommitTimeout = 120 * time.Second

// HookError is a commit that did not happen because git or one of its hooks
// failed or was stopped. Output is what they printed (the end of it, capped).
type HookError struct {
	Message string
	Output  string
	Timeout bool
}

func (e *HookError) Error() string { return "invalid: " + e.Message }

// GitStatusResult is git.status's answer: files.status's shape for a work
// tree, with the denied files left out.
type GitStatusResult struct {
	Branch    string        `json:"branch"`
	Head      string        `json:"head,omitempty"`
	Detached  bool          `json:"detached"`
	Entries   []StatusEntry `json:"entries"`
	Truncated bool          `json:"truncated"`
}

// GitDiffResult is git.diff's answer: the two sides of one file as text, for a
// side-by-side view. Base is empty for a new file, Current for a deleted one.
type GitDiffResult struct {
	Path     string `json:"path"`
	Base     string `json:"base"`
	Current  string `json:"current"`
	Staged   bool   `json:"staged"`
	Binary   bool   `json:"binary"`
	NewFile  bool   `json:"newFile"`
	Deleted  bool   `json:"deleted"`
	BaseName string `json:"baseName"` // "index" | "HEAD"
}

// GitBranch is one local branch.
type GitBranch struct {
	Name    string `json:"name"`
	Current bool   `json:"current"`
}

// GitBranchResult is git.branch's answer.
type GitBranchResult struct {
	Current  string      `json:"current"`
	Detached bool        `json:"detached"`
	Branches []GitBranch `json:"branches"`
}

// GitCommitResult is git.commit's answer.
type GitCommitResult struct {
	Commit  string `json:"commit"`
	Summary string `json:"summary"`
	// Output is what the hooks printed, when they printed anything.
	Output string `json:"output,omitempty"`
}

// tailOutput keeps the last MaxHookOutputLines lines and MaxHookOutputBytes bytes.
func tailOutput(s string) string {
	s = strings.TrimRight(strings.ToValidUTF8(s, "?"), "\n")
	lines := strings.Split(s, "\n")
	cut := false
	if len(lines) > MaxHookOutputLines {
		lines, cut = lines[len(lines)-MaxHookOutputLines:], true
	}
	s = strings.Join(lines, "\n")
	if len(s) > MaxHookOutputBytes {
		s, cut = s[len(s)-MaxHookOutputBytes:], true
		s = strings.ToValidUTF8(s, "")
	}
	if cut {
		s = "…\n" + s
	}
	return s
}

// gitRun runs git in root without prompts or a pager. The machine's own git
// config applies (author, signing); pathspecs are literal.
func gitRun(ctx context.Context, root string, write bool, stdin string, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", root, "-c", "core.quotepath=off"}, args...)...)
	env := append(os.Environ(), "LC_ALL=C", "GIT_TERMINAL_PROMPT=0", "GIT_LITERAL_PATHSPECS=1", "GIT_PAGER=cat", "GIT_EDITOR=true")
	if !write {
		env = append(env, "GIT_OPTIONAL_LOCKS=0")
	}
	cmd.Env = env
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	return out.String(), errb.String(), err
}

// gitFail turns a failed git run into the package's errors with a plain
// message. Git's own first line is kept for the unknown case.
func gitFail(stderr string, err error) error {
	if errors.Is(err, exec.ErrNotFound) {
		return fmt.Errorf("%w: git is not installed on this computer", ErrNotFound)
	}
	low := strings.ToLower(stderr)
	switch {
	case strings.Contains(low, "please tell me who you are") || strings.Contains(low, "empty ident") || strings.Contains(low, "unable to auto-detect email"):
		return fmt.Errorf("%w: git on this computer has no name and email: run git config --global user.name and user.email", ErrInvalid)
	case strings.Contains(low, "outside of your sparse-checkout"):
		return fmt.Errorf("%w: files outside this sparse checkout were not staged", ErrInvalid)
	case strings.Contains(low, "would be overwritten") || strings.Contains(low, "local changes"):
		return fmt.Errorf("%w: your changes would be overwritten: commit or discard them first", ErrInvalid)
	case strings.Contains(low, "index.lock"):
		return fmt.Errorf("%w: another git command is running here, try again in a moment", ErrInvalid)
	case strings.Contains(low, "already exists"):
		return fmt.Errorf("%w: that branch already exists", ErrInvalid)
	}
	line := strings.TrimSpace(strings.SplitN(strings.TrimSpace(stderr), "\n", 2)[0])
	line = strings.TrimPrefix(strings.TrimPrefix(line, "fatal: "), "error: ")
	if line == "" {
		line = "git failed"
	}
	return fmt.Errorf("%w: %s", ErrInvalid, line)
}

// gitTop checks that root is the top folder of a git work tree.
func gitTop(ctx context.Context, root string) error {
	out, errs, err := gitRun(ctx, root, false, "", "rev-parse", "--is-inside-work-tree", "--show-prefix")
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return gitFail(errs, err)
		}
		return fmt.Errorf("%w: this folder is not a git repository", ErrInvalid)
	}
	lines := strings.Split(out, "\n")
	if strings.TrimSpace(lines[0]) != "true" {
		return fmt.Errorf("%w: this folder is not a git repository", ErrInvalid)
	}
	if len(lines) > 1 && strings.TrimSpace(lines[1]) != "" {
		return fmt.Errorf("%w: this folder is inside a git repository but is not its top folder: open the folder that holds .git", ErrInvalid)
	}
	return nil
}

// gitPath cleans one path argument and applies the confinement rules.
func (s *Service) gitPath(rel string) (string, error) {
	rel, err := CleanRel(rel)
	if err != nil {
		return "", err
	}
	if rel == "." || isGitDir(rel) {
		return "", fmt.Errorf("%w: not a file path", ErrInvalid)
	}
	if s.deniedPath(rel, map[string]bool{}) {
		return "", fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	return rel, nil
}

// GitStatus is `git status` for the panel: fresh (never the files.status
// cache), the denied files and .git left out.
func (s *Service) GitStatus(ctx context.Context, root string) (GitStatusResult, error) {
	ctx, cancel := context.WithTimeout(ctx, gitTimeout*2)
	defer cancel()
	if err := gitTop(ctx, root); err != nil {
		return GitStatusResult{}, err
	}
	out, errs, err := gitRun(ctx, root, false, "", "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all")
	if err != nil {
		return GitStatusResult{}, gitFail(errs, err)
	}
	st := parsePorcelainV2([]byte(out))
	res := GitStatusResult{Branch: st.Branch, Head: st.Head, Truncated: st.Truncated, Entries: []StatusEntry{}}
	if st.Branch == "(detached)" {
		res.Detached = true
	}
	memo := map[string]bool{}
	for _, e := range st.Entries {
		if isGitDir(e.Path) || s.deniedPath(e.Path, memo) || (e.OrigPath != "" && s.deniedPath(e.OrigPath, memo)) {
			continue
		}
		res.Entries = append(res.Entries, e)
	}
	return res, nil
}

var errFolderDiff = fmt.Errorf("%w: that is a folder: compare one file at a time", ErrInvalid)

// gitBlob reads one object as text; ok is false when it does not exist.
func gitBlob(ctx context.Context, root, spec string) (body string, ok bool, err error) {
	kind, _, e := gitRun(ctx, root, false, "", "cat-file", "-t", spec)
	if e != nil {
		return "", false, nil
	}
	if strings.TrimSpace(kind) == "tree" {
		return "", true, errFolderDiff
	}
	size, _, e := gitRun(ctx, root, false, "", "cat-file", "-s", spec)
	if e != nil {
		return "", false, nil
	}
	var n int64
	_, _ = fmt.Sscanf(strings.TrimSpace(size), "%d", &n)
	if n > MaxReadLength {
		return "", true, fmt.Errorf("%w: a file is compared up to %d bytes", ErrTooLarge, MaxReadLength)
	}
	out, errs, e := gitRun(ctx, root, false, "", "cat-file", "blob", spec)
	if e != nil {
		return "", true, gitFail(errs, e)
	}
	return out, true, nil
}

// indexEntry names rel in the index. The stage is written out, or git would
// read a name that starts like "1:" as naming one.
func indexEntry(rel string) string { return ":0:" + rel }

// GitDiff returns the two sides of one file. Unstaged: the index against the
// working file. Staged: HEAD against the index.
func (s *Service) GitDiff(ctx context.Context, root, rel string, staged bool) (GitDiffResult, error) {
	rel, err := s.gitPath(rel)
	if err != nil {
		return GitDiffResult{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, gitTimeout*2)
	defer cancel()
	if err := gitTop(ctx, root); err != nil {
		return GitDiffResult{}, err
	}
	res := GitDiffResult{Path: rel, Staged: staged, BaseName: "index"}
	var baseOK, curOK bool
	if staged {
		res.BaseName = "HEAD"
		if res.Base, baseOK, err = gitBlob(ctx, root, "HEAD:"+rel); err != nil {
			return GitDiffResult{}, err
		}
		if res.Current, curOK, err = gitBlob(ctx, root, indexEntry(rel)); err != nil {
			return GitDiffResult{}, err
		}
		// A folder HEAD does not have is no object in either place.
		if !baseOK && !curOK {
			out, _, _ := gitRun(ctx, root, false, "", "ls-files", "-z", "--cached", "--", rel)
			if strings.HasPrefix(out, rel+"/") {
				return GitDiffResult{}, errFolderDiff
			}
		}
	} else {
		if res.Base, baseOK, err = gitBlob(ctx, root, indexEntry(rel)); err != nil {
			return GitDiffResult{}, err
		}
		if info, serr := os.Lstat(filepath.Join(root, filepath.FromSlash(rel))); serr == nil && info.IsDir() && !baseOK {
			return GitDiffResult{}, errFolderDiff
		}
		r, rerr := s.Read(root, rel, 0, 0, "")
		switch {
		case rerr == nil:
			switch {
			case r.Kind != "text":
				res.Binary = true
			case !r.EOF:
				return GitDiffResult{}, fmt.Errorf("%w: a file is compared up to %d bytes", ErrTooLarge, MaxReadLength)
			default:
				res.Current, curOK = r.Content, true
			}
		case errors.Is(rerr, ErrNotFound):
			// deleted in the working tree
		default:
			return GitDiffResult{}, rerr
		}
		if !baseOK && !curOK && !res.Binary {
			return GitDiffResult{}, fmt.Errorf("%w: no such file", ErrNotFound)
		}
	}
	if !utf8.ValidString(res.Base) || !utf8.ValidString(res.Current) || strings.ContainsRune(res.Base, 0) || strings.ContainsRune(res.Current, 0) {
		res.Binary = true
	}
	if res.Binary {
		res.Base, res.Current = "", ""
	}
	res.NewFile = !baseOK && !res.Binary
	res.Deleted = !curOK && !res.Binary
	return res, nil
}

func (s *Service) gitPaths(paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, fmt.Errorf("%w: name at least one file", ErrInvalid)
	}
	if len(paths) > MaxGitPaths {
		return nil, fmt.Errorf("%w: at most %d files at once", ErrInvalid, MaxGitPaths)
	}
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		rel, err := s.gitPath(p)
		if err != nil {
			return nil, err
		}
		out = append(out, rel)
	}
	return out, nil
}

// checkListed refuses a stage or unstage that would act on a hidden file:
// changed is what git would act on under rels. git is then given rels as they
// are, so sparse checkouts, submodules and renames behave as in a terminal.
func (s *Service) checkListed(rels, changed []string) error {
	memo := map[string]bool{}
	for _, p := range changed {
		if !s.deniedPath(p, memo) {
			continue
		}
		for _, rel := range rels {
			if p == rel || strings.HasPrefix(p, rel+"/") {
				return fmt.Errorf("%w: %s holds a file hidden by this machine's policy: choose its other files one by one", ErrForbidden, rel)
			}
		}
		return fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	return nil
}

// wouldStage lists what `git add -A` would change under rels: what differs
// between the index and the work tree, untracked files included.
func wouldStage(ctx context.Context, root string, rels []string) ([]string, error) {
	out, errs, err := gitRun(ctx, root, false, "", append([]string{"status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", "--"}, rels...)...)
	if err != nil {
		return nil, gitFail(errs, err)
	}
	var paths []string
	for _, e := range strings.Split(out, "\x00") {
		// "XY path": Y is the work tree side, blank when only the index differs.
		if len(e) > 3 && e[1] != ' ' {
			paths = append(paths, strings.TrimSuffix(e[3:], "/"))
		}
	}
	return paths, nil
}

// wouldUnstage lists what is staged under rels.
func wouldUnstage(ctx context.Context, root string, rels []string) ([]string, error) {
	out, errs, err := gitRun(ctx, root, false, "", append([]string{"diff", "--cached", "--name-only", "--no-renames", "--ignore-submodules=dirty", "-z", "--"}, rels...)...)
	if err != nil {
		return nil, gitFail(errs, err)
	}
	return strings.FieldsFunc(out, func(r rune) bool { return r == 0 }), nil
}

// GitStage puts the files' working state into the index (a deletion too).
func (s *Service) GitStage(ctx context.Context, root string, paths []string) error {
	rels, err := s.gitPaths(paths)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, gitWriteTimeout)
	defer cancel()
	if err := gitTop(ctx, root); err != nil {
		return err
	}
	changed, err := wouldStage(ctx, root, rels)
	if err != nil {
		return err
	}
	if err := s.checkListed(rels, changed); err != nil {
		return err
	}
	_, errs, err := gitRun(ctx, root, true, "", append([]string{"add", "-A", "--"}, rels...)...)
	if err != nil {
		return gitFail(errs, err)
	}
	return nil
}

// GitUnstage takes the files out of the index, leaving the working file.
func (s *Service) GitUnstage(ctx context.Context, root string, paths []string) error {
	rels, err := s.gitPaths(paths)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, gitWriteTimeout)
	defer cancel()
	if err := gitTop(ctx, root); err != nil {
		return err
	}
	changed, err := wouldUnstage(ctx, root, rels)
	if err != nil {
		return err
	}
	if err := s.checkListed(rels, changed); err != nil {
		return err
	}
	args := []string{"reset", "-q", "HEAD"}
	if _, _, herr := gitRun(ctx, root, false, "", "rev-parse", "--verify", "-q", "HEAD"); herr != nil {
		// No commit yet: there is no HEAD to reset to.
		args = []string{"rm", "--cached", "-r", "-q"}
	}
	_, errs, err := gitRun(ctx, root, true, "", append(append(args, "--"), rels...)...)
	if err != nil {
		return gitFail(errs, err)
	}
	return nil
}

// GitCommit commits what is staged, exactly as a terminal commit would: the
// repository's hooks run (pre-commit, commit-msg and the rest) with the
// machine's environment and the workspace as the working directory, and the
// author is the machine's own git config. A hook is never given input (stdin is
// closed) and the whole commit is stopped after CommitTimeout. A failing hook
// aborts the commit and its output comes back in a *HookError.
func (s *Service) GitCommit(ctx context.Context, root, message string) (GitCommitResult, error) {
	message = strings.TrimSpace(strings.ReplaceAll(message, "\r\n", "\n"))
	if message == "" {
		return GitCommitResult{}, fmt.Errorf("%w: write a commit message", ErrInvalid)
	}
	if len(message) > MaxCommitMessage || !utf8.ValidString(message) || strings.ContainsRune(message, 0) {
		return GitCommitResult{}, fmt.Errorf("%w: the commit message is too long or not text", ErrInvalid)
	}
	ctx, cancel := context.WithTimeout(ctx, CommitTimeout)
	defer cancel()
	if err := gitTop(ctx, root); err != nil {
		return GitCommitResult{}, err
	}
	// Nothing staged is a plain message, not git's long refusal.
	if _, _, derr := gitRun(ctx, root, false, "", "diff", "--cached", "--quiet"); derr == nil {
		if _, _, herr := gitRun(ctx, root, false, "", "rev-parse", "--verify", "-q", "HEAD"); herr == nil {
			return GitCommitResult{}, fmt.Errorf("%w: nothing is staged: stage a file first", ErrInvalid)
		}
	}
	// The message goes in a file, so that nothing is left on stdin for a hook to read.
	f, err := os.CreateTemp("", "galopin-commit-*")
	if err != nil {
		return GitCommitResult{}, err
	}
	defer os.Remove(f.Name())
	_, werr := f.WriteString(message + "\n")
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		return GitCommitResult{}, werr
	}
	cmd := exec.CommandContext(ctx, "git", "-C", root, "commit", "-q", "-F", f.Name())
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_EDITOR=true")
	cmd.Stdin = nil // the null device
	ownProcessGroup(cmd)
	cmd.WaitDelay = 2 * time.Second // a child that kept the pipe open must not hold us
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	runErr := cmd.Run()
	if runErr != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return GitCommitResult{}, &HookError{
				Message: fmt.Sprintf("the commit took longer than %d seconds (a hook may be stuck) and was stopped", int(CommitTimeout/time.Second)),
				Output:  tailOutput(out.String()),
				Timeout: true,
			}
		}
		low := strings.ToLower(out.String())
		if strings.Contains(low, "nothing to commit") || strings.Contains(low, "nothing added") {
			return GitCommitResult{}, fmt.Errorf("%w: nothing is staged: stage a file first", ErrInvalid)
		}
		if strings.Contains(low, "please tell me who you are") || strings.Contains(low, "empty ident") || strings.Contains(low, "unable to auto-detect email") || strings.Contains(low, "index.lock") {
			return GitCommitResult{}, gitFail(out.String(), runErr)
		}
		return GitCommitResult{}, &HookError{Message: "the commit did not happen: git or a hook failed (its output is below)", Output: tailOutput(out.String())}
	}
	sha, _, _ := gitRun(ctx, root, false, "", "rev-parse", "HEAD")
	return GitCommitResult{Commit: strings.TrimSpace(sha), Summary: strings.SplitN(message, "\n", 2)[0], Output: tailOutput(out.String())}, nil
}

func gitBranches(ctx context.Context, root string) (GitBranchResult, error) {
	res := GitBranchResult{Branches: []GitBranch{}}
	cur, _, err := gitRun(ctx, root, false, "", "symbolic-ref", "--short", "-q", "HEAD")
	if err == nil {
		res.Current = strings.TrimSpace(cur)
	} else {
		res.Detached = true
	}
	out, errs, err := gitRun(ctx, root, false, "", "for-each-ref", "--format=%(refname:short)", "--sort=refname", "refs/heads")
	if err != nil {
		return res, gitFail(errs, err)
	}
	for _, name := range strings.Split(strings.TrimSpace(out), "\n") {
		if name == "" {
			continue
		}
		if len(res.Branches) >= MaxBranches {
			break
		}
		res.Branches = append(res.Branches, GitBranch{Name: name, Current: name == res.Current})
	}
	return res, nil
}

// GitBranch lists the local branches (action "list"), creates one from HEAD
// and switches to it ("create"), or switches to an existing one ("switch").
// git itself refuses a switch that would overwrite uncommitted work.
func (s *Service) GitBranch(ctx context.Context, root, action, name string) (GitBranchResult, error) {
	ctx, cancel := context.WithTimeout(ctx, gitWriteTimeout)
	defer cancel()
	if err := gitTop(ctx, root); err != nil {
		return GitBranchResult{}, err
	}
	switch action {
	case "", "list":
		return gitBranches(ctx, root)
	case "create", "switch":
		if name == "" || strings.HasPrefix(name, "-") || strings.ContainsAny(name, "\x00\n\r") || len(name) > 255 {
			return GitBranchResult{}, fmt.Errorf("%w: that is not a branch name", ErrInvalid)
		}
		if _, _, err := gitRun(ctx, root, false, "", "check-ref-format", "--branch", name); err != nil {
			return GitBranchResult{}, fmt.Errorf("%w: that is not a valid branch name", ErrInvalid)
		}
		args := []string{"switch", "-q", name}
		if action == "create" {
			args = []string{"switch", "-q", "-c", name}
		} else if _, _, err := gitRun(ctx, root, false, "", "show-ref", "--verify", "-q", "refs/heads/"+name); err != nil {
			return GitBranchResult{}, fmt.Errorf("%w: no such branch", ErrNotFound)
		}
		if _, errs, err := gitRun(ctx, root, true, "", args...); err != nil {
			return GitBranchResult{}, gitFail(errs, err)
		}
		return gitBranches(ctx, root)
	}
	return GitBranchResult{}, fmt.Errorf("%w: unknown branch action", ErrInvalid)
}
