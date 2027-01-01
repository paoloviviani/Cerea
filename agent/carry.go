package main

// Every agent keeps its sessions in the user's own store, so that a session is
// one whether it was started in a terminal or here. A store galopin kept apart
// before is copied over once. The source is never deleted, only renamed once
// every session is known to be in the user's; until then it stays in use.

import (
	toml "github.com/pelletier/go-toml/v2"

	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	backendopencode "galopin/internal/backend/opencode"
)

const (
	carriedSuffix = ".carried"
	// carryWait bounds a copy that hangs; it is tried again at the next start.
	carryWait = 15 * time.Minute
)

// carrySessions moves what galopin kept apart for engine, best effort.
func carrySessions(ctx context.Context, engine string, cmd []string, credsPath, stateDir string) {
	ctx, cancel := context.WithTimeout(ctx, carryWait)
	defer cancel()
	var err error
	switch engine {
	case engineOpencode:
		err = carryOpencodeSessions(ctx, cmd[0], stateDir)
	case engineGoose:
		err = carryGooseSessions(ctx, cmd, gooseRootFor(credsPath))
	case engineVibe:
		err = carryVibeSessions(vibeHomeFor(credsPath))
	}
	if err != nil {
		logf("warning: %s's sessions kept apart by galopin could not be copied to your own, so they stay apart: %v", agentName(engine), err)
	}
}

func carryOpencodeSessions(ctx context.Context, bin, stateDir string) error {
	db := filepath.Join(stateDir, agentOpencodeDB)
	if _, err := os.Stat(db); err != nil {
		return nil
	}
	n, err := backendopencode.CarrySessions(ctx, bin, db, logf)
	if err != nil {
		return err
	}
	// The database and what SQLite keeps beside it.
	for _, side := range []string{"-wal", "-shm", ""} {
		if err := os.Rename(db+side, db+carriedSuffix+side); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	logf("copied %d opencode sessions to your own; the old database is kept as %s", n, db+carriedSuffix)
	return nil
}

// gooseCarried records, under galopin's goose root, the id each session already
// copied got: goose's import gives a new one every time.
const gooseCarried = "carried.json"

type gooseSessionRow struct {
	ID       string `json:"id"`
	Messages int    `json:"message_count"`
}

func carryGooseSessions(ctx context.Context, cmd []string, root string) error {
	mark := filepath.Join(root, "data", ownGooseSessionsMark)
	if _, err := os.Stat(mark); err != nil {
		return nil
	}
	store := filepath.Join(root, "data", "sessions")
	// run is one `goose session` command, on galopin's store (pathRoot) or the
	// user's ("").
	run := func(pathRoot string, args ...string) ([]byte, error) {
		c := exec.CommandContext(ctx, cmd[0], append([]string{"session"}, args...)...)
		c.Env = os.Environ()
		if pathRoot != "" {
			c.Env = append(c.Env, "GOOSE_PATH_ROOT="+pathRoot)
		}
		var errOut strings.Builder
		c.Stderr = &errOut
		out, err := c.Output()
		if err != nil {
			return nil, fmt.Errorf("goose session %s: %w: %.300s", args[0], err, errOut.String())
		}
		return out, nil
	}
	list := func(pathRoot string) ([]gooseSessionRow, error) {
		out, err := run(pathRoot, "list", "--format", "json")
		if err != nil {
			return nil, err
		}
		var rows []gooseSessionRow
		if i := strings.IndexByte(string(out), '['); i >= 0 {
			err = json.Unmarshal(out[i:], &rows)
		}
		return rows, err
	}
	if _, err := os.Stat(filepath.Join(store, "sessions.db")); err == nil {
		old, err := list(root)
		if err != nil {
			return err
		}
		done := map[string]string{}
		record := filepath.Join(root, "data", gooseCarried)
		if b, err := os.ReadFile(record); err == nil {
			if err := json.Unmarshal(b, &done); err != nil {
				return fmt.Errorf("reading %s: %w", record, err)
			}
		}
		tmp, err := os.MkdirTemp("", "galopin-carry-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(tmp)
		for _, s := range old {
			if done[s.ID] != "" {
				continue
			}
			body, err := run(root, "export", "--session-id", s.ID, "--format", "json")
			if err != nil {
				return err
			}
			file := filepath.Join(tmp, "session.json")
			if err := os.WriteFile(file, body, 0o600); err != nil {
				return err
			}
			out, err := run("", "import", file)
			if err != nil {
				return err
			}
			m := gooseImported.FindStringSubmatch(string(out))
			if m == nil {
				return fmt.Errorf("goose did not say which session it imported: %.200s", out)
			}
			mine, err := list("")
			if err != nil {
				return err
			}
			copied := false
			for _, o := range mine {
				copied = copied || o.ID == m[1] && o.Messages >= s.Messages
			}
			if !copied {
				return fmt.Errorf("session %s did not arrive whole", s.ID)
			}
			done[s.ID] = m[1]
			b, err := json.Marshal(done)
			if err != nil {
				return err
			}
			if err := writeFileAtomic(record, b, 0o600); err != nil {
				return err
			}
		}
		// A session on Plan stays on it under its new id.
		if err := renamePlanned(filepath.Join(root, planSessionsFile), done); err != nil {
			return err
		}
		logf("copied %d goose sessions to your own", len(old))
	}
	if err := os.Rename(store, store+carriedSuffix); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return os.Remove(mark)
}

// renamePlanned gives the sessions listed as on Plan the ids of ids.
func renamePlanned(path string, ids map[string]string) error {
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var planned []string
	if err := json.Unmarshal(body, &planned); err != nil {
		return fmt.Errorf("reading %s: %w", path, err)
	}
	for i, id := range planned {
		if next := ids[id]; next != "" {
			planned[i] = next
		}
	}
	out, err := json.Marshal(planned)
	if err != nil {
		return err
	}
	return writeFileAtomic(path, out, 0o600)
}

var gooseImported = regexp.MustCompile(`(?m)^(\S+) - `)

// vibeOwnSessions is the store Vibe's config under this home used before.
func vibeOwnSessions(home string) string { return filepath.Join(home, "logs", "session") }

// userVibeSessions is where the user's own Vibe keeps its sessions: what their
// config says, or its default.
func userVibeSessions() string {
	home := userVibeHome()
	if home == "" {
		return ""
	}
	body, _ := os.ReadFile(filepath.Join(home, "config.toml"))
	var c struct {
		Logging struct {
			SaveDir string `toml:"save_dir"`
		} `toml:"session_logging"`
	}
	if toml.Unmarshal(body, &c) == nil {
		dir := c.Logging.SaveDir
		if user, err := os.UserHomeDir(); err == nil && strings.HasPrefix(dir, "~/") {
			dir = filepath.Join(user, dir[2:])
		}
		if filepath.IsAbs(dir) {
			return dir
		}
	}
	return filepath.Join(home, "logs", "session")
}

// vibeSessionStore is the store galopin's Vibe config names: the user's, unless
// galopin's own still holds sessions ("" then, Vibe's default).
func vibeSessionStore(home string) string {
	entries, err := os.ReadDir(vibeOwnSessions(home))
	if err == nil && len(entries) > 0 || err != nil && !errors.Is(err, fs.ErrNotExist) {
		return ""
	}
	return userVibeSessions()
}

// carryVibeSessions copies galopin's Vibe sessions, one folder each, into the
// user's store.
func carryVibeSessions(home string) error {
	from, to := vibeOwnSessions(home), userVibeSessions()
	entries, err := os.ReadDir(from)
	if errors.Is(err, fs.ErrNotExist) || err == nil && len(entries) == 0 || to == "" {
		return nil
	}
	if err != nil {
		return err
	}
	if sameDir(from, to) {
		return nil
	}
	if err := os.MkdirAll(to, 0o700); err != nil {
		return err
	}
	for _, e := range entries {
		if err := copyTree(filepath.Join(from, e.Name()), filepath.Join(to, e.Name())); err != nil {
			return fmt.Errorf("%s: %w", e.Name(), err)
		}
	}
	// A folder from an earlier carry keeps its name.
	kept := from + carriedSuffix
	if _, err := os.Lstat(kept); err == nil {
		kept += "-" + time.Now().Format("20060102-150405")
	}
	if err := os.Rename(from, kept); err != nil {
		return err
	}
	logf("copied %d Vibe sessions to %s; the old folder is kept as %s", len(entries), to, kept)
	return nil
}

// copyTree copies the files and folders under from, each written whole or not at
// all. A file already there and not older is left: it was copied before, or has
// been used since.
func copyTree(from, to string) error {
	return filepath.WalkDir(from, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(from, path)
		if err != nil {
			return err
		}
		dst := filepath.Join(to, rel)
		if d.IsDir() {
			return os.MkdirAll(dst, 0o700)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		if have, err := os.Stat(dst); err == nil && !have.ModTime().Before(info.ModTime()) {
			return nil
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if err := writeFileAtomic(dst, body, info.Mode().Perm()); err != nil {
			return err
		}
		return os.Chtimes(dst, info.ModTime(), info.ModTime())
	})
}
