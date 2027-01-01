package opencode

// Moving the sessions of a database galopin kept apart into the user's own,
// through opencode's export and import. The source is only read.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	"galopin/internal/backend"
)

// CarrySessions copies every session of the database at from into the user's
// own, and fails unless each is there with all its messages.
func CarrySessions(ctx context.Context, bin, from string, logf func(string, ...any)) (int, error) {
	bin, err := ResolveBin(bin)
	if err != nil {
		return 0, err
	}
	tmp, err := os.MkdirTemp("", "galopin-carry-")
	if err != nil {
		return 0, err
	}
	defer os.RemoveAll(tmp)
	src := New(Config{Bin: bin, DB: from, StateDir: tmp, Logf: logf})
	if err := src.Start(ctx); err != nil {
		_ = src.Stop()
		return 0, err
	}
	all, complete, err := src.ListSessionsComplete(ctx, "")
	_ = src.Stop()
	if err != nil || !complete {
		return 0, fmt.Errorf("listing the sessions of %s: complete=%v %v", from, complete, err)
	}
	cli := carryCLI{bin: bin, from: from, tmp: tmp}
	for _, s := range parentsFirst(all) {
		if err := cli.carry(ctx, s); err != nil {
			return 0, fmt.Errorf("session %s: %w", s.ID, err)
		}
	}
	return len(all), nil
}

// parentsFirst orders sessions so that one comes after the session that started it.
func parentsFirst(all []backend.Session) []backend.Session {
	depth := func(s backend.Session) int {
		n := 0
		for parent := s.ParentID; parent != "" && n < len(all); n++ {
			i := slices.IndexFunc(all, func(o backend.Session) bool { return o.ID == parent })
			if i < 0 {
				break
			}
			parent = all[i].ParentID
		}
		return n
	}
	out := slices.Clone(all)
	slices.SortStableFunc(out, func(a, b backend.Session) int { return depth(a) - depth(b) })
	return out
}

type carryCLI struct{ bin, from, tmp string }

// run is one `opencode session` command, on the database db ("" the user's).
func (c carryCLI) run(ctx context.Context, db string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, c.bin, append(append([]string{"session"}, args...), "--standalone")...)
	cmd.Env = os.Environ()
	if db != "" {
		cmd.Env = append(cmd.Env, "OPENCODE_DB="+db)
	}
	cmd.Dir = c.tmp
	var errOut strings.Builder
	cmd.Stderr = &errOut
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("opencode session %s: %w: %.300s", args[0], err, errOut.String())
	}
	return out, nil
}

type exported struct {
	Info struct {
		Location struct {
			Directory string `json:"directory"`
		} `json:"location"`
	} `json:"info"`
	Messages []json.RawMessage `json:"messages"`
	body     []byte
}

// export is the session as db has it; ok is false if it is not there.
func (c carryCLI) export(ctx context.Context, db, id string) (doc exported, ok bool) {
	out, err := c.run(ctx, db, "export", id)
	if err != nil {
		return doc, false
	}
	if json.Unmarshal(out, &doc) != nil {
		return doc, false
	}
	doc.body = out
	return doc, true
}

func (c carryCLI) carry(ctx context.Context, s backend.Session) error {
	want, ok := c.export(ctx, c.from, s.ID)
	if !ok {
		return fmt.Errorf("could not be exported")
	}
	have, there := c.export(ctx, "", s.ID)
	if there && len(have.Messages) >= len(want.Messages) {
		return nil // carried before, or continued since
	}
	if there { // a copy an earlier, interrupted run left short
		if _, err := c.run(ctx, "", "delete", s.ID); err != nil {
			return err
		}
	}
	file := filepath.Join(c.tmp, "session.json")
	if err := os.WriteFile(file, want.body, 0o600); err != nil {
		return err
	}
	args := []string{"import", file}
	if dir := want.Info.Location.Directory; dir != "" {
		// Without it the session moves to the folder the command runs in.
		args = append(args, "--directory", dir)
	}
	if _, err := c.run(ctx, "", args...); err != nil {
		return err
	}
	if have, _ = c.export(ctx, "", s.ID); len(have.Messages) < len(want.Messages) {
		return fmt.Errorf("the copy has %d of %d messages", len(have.Messages), len(want.Messages))
	}
	return nil
}
