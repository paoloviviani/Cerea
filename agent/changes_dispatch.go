package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"galopin/internal/backend"
	"galopin/internal/checkout"
	"galopin/internal/filediff"
	"galopin/internal/link"
	"galopin/internal/turnchanges"
)

// turns is the machine's turn record, made on first use.
func (mc *machine) turns() *turnchanges.Tracker {
	mc.turnsOnce.Do(func() { mc.turnRec = turnchanges.New() })
	return mc.turnRec
}

// beginTurn snapshots the workspace as a turn starts (the prompt op, before the
// engine sees the prompt; or the first busy event of a turn galopin did not
// start). Bounded and best effort: a failure only means no baseline.
func (mc *machine) beginTurn(ctx context.Context, sessionID, dir string) {
	mc.turns().Begin(ctx, sessionID, dir)
}

// observeTurn is fed every materialized event (observeEvent); it never blocks.
func (mc *machine) observeTurn(sessionID string, ev backend.Event) {
	switch ev.Kind {
	case backend.EventMessage:
		if ev.Message != nil {
			mc.turns().Note(sessionID, ev.Message.ID)
		}
	case backend.EventStatus:
		switch ev.Status {
		case backend.StatusBusy, backend.StatusRetry:
			if dir, ok := mc.mat.WorkspaceDir(sessionID); ok {
				go mc.beginTurn(context.Background(), sessionID, dir)
			}
		case backend.StatusIdle:
			go mc.turns().End(context.Background(), sessionID)
		}
	}
}

// opSessionChanges implements `session.changes` (capability `sessionChanges`):
// what the agent changed in one turn (the turn holding `messageId`) or, with no
// messageId, since galopin first saw the session.
//
// The source is git: the workspace is snapshotted as a tree when a turn starts
// and ends, so shell writes count and the answer does not depend on the engine.
// A workspace outside git answers from the engine's own file-edit record
// (`source: "events"`, always session-wide); a turn galopin has no snapshot for
// (it restarted since) answers the checkout's uncommitted changes
// (`source: "uncommitted"`). Content the user hid (FileDeny) and of galopin's own files is
// never answered; secret files are the user's to read (ADR 0180). The engine's record
// ("events") leaves out what its tracker never captured (diffProtect).
func (mc *machine) opSessionChanges(ctx context.Context, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		SessionID string `json:"sessionId"`
		MessageID string `json:"messageId"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	dir, _, operr := mc.resolveSession(a.SessionID)
	if operr != nil {
		return nil, operr
	}
	hide := mc.hideIn(ctx, dir)
	res, err := mc.turns().Changes(ctx, a.SessionID, dir, a.MessageID, hide)
	switch {
	case err == nil:
		return map[string]any{
			"source": "git", "scope": res.Scope, "since": res.Since, "running": res.Running,
			"files": orEmpty(res.Files), "truncated": res.Truncated,
		}, nil
	case errors.Is(err, turnchanges.ErrNotARepo):
		differ, ok := mc.backFor(a.SessionID).(backend.Differ)
		if !ok {
			return nil, opErrf("unsupported", "backend %s has no diff capability", mc.backFor(a.SessionID).ID())
		}
		files, derr := differ.Diff(ctx, dir, a.SessionID)
		if derr != nil {
			return nil, backendErr(derr)
		}
		return map[string]any{
			"source": "events", "scope": "session", "running": false,
			"files": changesFromDiffs(files, hide),
		}, nil
	case errors.Is(err, turnchanges.ErrUnknownTurn):
		files, derr := checkout.Diff(ctx, dir)
		if derr != nil {
			return nil, backendErr(derr)
		}
		return map[string]any{
			"source": "uncommitted", "scope": "workspace", "running": false,
			"files": changesFromDiffs(files, hide),
		}, nil
	}
	return nil, backendErr(err)
}

// hideIn says which paths of a session's changes are listed without their
// content. git names a checkout's files from its top folder, so a session in a
// subfolder has its paths judged from there too.
func (mc *machine) hideIn(ctx context.Context, dir string) turnchanges.Hide {
	bases := []string{dir}
	if top := checkout.Top(ctx, dir); top != "" && top != dir {
		bases = append(bases, top)
	}
	own := make([]func(string) bool, len(bases))
	for i, base := range bases {
		own[i] = mc.ownIn(base)
	}
	return func(rel string) bool {
		if mc.files.Redacted(rel) {
			return true
		}
		for i := range bases {
			if own[i](rel) {
				return true
			}
		}
		return false
	}
}

// redactDiffs blanks, in place, what session.changes would not show.
func redactDiffs(files []backend.FileDiff, hide turnchanges.Hide) []backend.FileDiff {
	for i, c := range changesFromDiffs(files, hide) {
		files[i].Before, files[i].After = c.Before, c.After
	}
	return files
}

// changesFromDiffs gives an engine's or the checkout's FileDiffs the result's
// shape, flagging what cannot be shown or reverted.
func changesFromDiffs(files []backend.FileDiff, hide turnchanges.Hide) []turnchanges.Change {
	out := make([]turnchanges.Change, 0, len(files))
	for _, f := range files {
		c := turnchanges.Change{Path: f.Path, Status: turnchanges.Status(f.Status), Before: f.Before, After: f.After, Additions: f.Additions, Deletions: f.Deletions}
		if c.Status == "" {
			c.Status = turnchanges.Modified
		}
		isMarker := func(s string) bool { return s == filediff.MarkerBinary }
		switch {
		case filepath.IsAbs(f.Path) || strings.HasPrefix(f.Path, ".."):
			c.Redacted = true // outside the workspace: listed, never shown
			c.Before, c.After = "", ""
		case hide != nil && hide(f.Path):
			c.Redacted = true
			c.Before, c.After = turnchanges.MarkerProtected, turnchanges.MarkerProtected
		case isMarker(f.Before) || isMarker(f.After):
			c.Binary = true
		case f.Before == filediff.MarkerOversize || f.After == filediff.MarkerOversize ||
			strings.HasSuffix(f.Before, "\n… (truncated)") || strings.HasSuffix(f.After, "\n… (truncated)"):
			c.Large = true
		case f.Before == filediff.MarkerProtected || f.After == filediff.MarkerProtected:
			c.Redacted = true
		}
		out = append(out, c)
	}
	return out
}
