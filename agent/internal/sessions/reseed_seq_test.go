package sessions

import (
	"context"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/policy"
)

// A cursor taken before a reseed changed something no event says must be
// answered with a snapshot, not with the events since.

func reseedFixture(t *testing.T, msg backend.Message, parts ...backend.Part) (*Materializer, *fakeBackend, int64) {
	t.Helper()
	back := newFakeBackend()
	mat := New(back, policy.Default())
	mat.Track("/work", backend.Session{ID: "s1"})
	back.transcripts["s1"] = transcriptOf(msg, parts...)
	mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: "/work", SessionID: "s1", Event: backend.Event{Kind: backend.EventMessage, Message: &msg}})
	for _, p := range parts {
		part := p
		mat.ApplyBackendEvent(context.Background(), backend.BackendEvent{WorkspaceDir: "/work", SessionID: "s1", Event: backend.Event{Kind: backend.EventPart, Part: &part}})
	}
	res, err := mat.Sync(context.Background(), "s1", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	return mat, back, res.Seq
}

func transcriptOf(msg backend.Message, parts ...backend.Part) backend.Transcript {
	return backend.Transcript{Status: backend.StatusIdle, Messages: []backend.TranscriptEntry{{Message: msg, Parts: parts}}}
}

func drain(mat *Materializer) {
	for len(mat.Events()) > 0 {
		<-mat.Events()
	}
}

func syncFrom(t *testing.T, mat *Materializer, seq int64) SyncResult {
	t.Helper()
	res, err := mat.Sync(context.Background(), "s1", mat.Epoch(), seq)
	if err != nil {
		t.Fatal(err)
	}
	return res
}

var (
	seqMsg  = backend.Message{ID: "a1", Role: "assistant"}
	seqText = backend.Part{ID: "t1", MessageID: "a1", Role: "assistant", Type: backend.PartText, Text: "half"}
	seqTool = backend.Part{ID: "c1", MessageID: "a1", Role: "assistant", Type: backend.PartTool, CallID: "call1", Tool: "bash", ToolStatus: backend.ToolCompleted}
)

func TestResyncThatChangesWithoutAnEventAnswersAnOlderCursorWithASnapshot(t *testing.T) {
	whole := seqText
	whole.Text = "half and the rest"
	failed := seqMsg
	failed.Error = "provider refused"
	for name, tr := range map[string]backend.Transcript{
		"text changed":         transcriptOf(seqMsg, whole),
		"text gone":            transcriptOf(seqMsg),
		"message info changed": transcriptOf(failed, seqText),
		"message gone":         {Status: backend.StatusIdle},
	} {
		t.Run(name, func(t *testing.T) {
			mat, back, cursor := reseedFixture(t, seqMsg, seqText)
			back.transcripts["s1"] = tr
			mat.resync(context.Background(), "/work", "s1")
			res := syncFrom(t, mat, cursor)
			if res.Snapshot == nil || res.Seq != cursor+1 {
				t.Fatalf("seq %d (cursor %d), events %v, snapshot %v", res.Seq, cursor, res.Events, res.Snapshot != nil)
			}
		})
	}
}

// The tool events a resync announces must not make the run look contiguous.
func TestResyncThatChangedTextLeavesAHoleBeforeItsToolEvents(t *testing.T) {
	mat, back, cursor := reseedFixture(t, seqMsg, seqText, seqTool)
	whole := seqText
	whole.Text = "half and the rest"
	back.transcripts["s1"] = transcriptOf(seqMsg, whole, seqTool)
	drain(mat)
	mat.resync(context.Background(), "/work", "s1")
	if env := <-mat.Events(); env.Seq != cursor+2 {
		t.Fatalf("announced seq = %d, cursor %d", env.Seq, cursor)
	}
	if res := syncFrom(t, mat, cursor); res.Snapshot == nil {
		t.Fatalf("events %+v", res.Events)
	}
}

func TestResyncThatChangesNothingKeepsTheSequence(t *testing.T) {
	mat, _, cursor := reseedFixture(t, seqMsg, seqText)
	mat.resync(context.Background(), "/work", "s1")
	if res := syncFrom(t, mat, cursor); res.Snapshot != nil || res.Seq != cursor || len(res.Events) != 0 {
		t.Fatalf("seq %d (cursor %d), snapshot %v", res.Seq, cursor, res.Snapshot != nil)
	}

	mat, _, cursor = reseedFixture(t, seqMsg, seqText, seqTool)
	mat.resync(context.Background(), "/work", "s1")
	if res := syncFrom(t, mat, cursor); res.Snapshot != nil || res.Seq != cursor+1 || len(res.Events) != 1 {
		t.Fatalf("seq %d (cursor %d), snapshot %v", res.Seq, cursor, res.Snapshot != nil)
	}
}

func TestReseedAnswersAnUpToDateCursorWithASnapshot(t *testing.T) {
	mat, back, cursor := reseedFixture(t, seqMsg, seqText)
	back.transcripts["s1"] = backend.Transcript{Status: backend.StatusIdle}
	mat.Reseed("s1")
	if res := syncFrom(t, mat, cursor); res.Snapshot == nil || res.Seq != cursor+1 {
		t.Fatalf("seq %d (cursor %d), snapshot %v", res.Seq, cursor, res.Snapshot != nil)
	}
}

func TestReseedOfASessionWithNothingHeldKeepsTheSequence(t *testing.T) {
	mat := New(newFakeBackend(), policy.Default())
	mat.Track("/work", backend.Session{ID: "s1"})
	mat.Reseed("s1")
	if res := syncFrom(t, mat, 0); res.Seq != 0 {
		t.Fatalf("seq = %d", res.Seq)
	}
}
