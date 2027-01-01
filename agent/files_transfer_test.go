package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/files"
	"galopin/internal/policy"
	"galopin/internal/transfer"
)

// fakeTransferCerea is the transfer endpoint as Cerea serves it: tus creation, HEAD and PATCH on /files, and a
// Range GET on /blob, with the ticket checked in X-Transfer-Ticket. Faults can be injected.
type fakeTransferCerea struct {
	t       *testing.T
	srv     *httptest.Server
	mu      sync.Mutex
	ticket  string
	machine string

	// upload state
	length  int
	data    []byte
	sha     string // the digest announced at creation
	done    bool
	created int
	patches int
	// dropAfter, when > 0, makes the first PATCH keep only that many bytes then kill the connection.
	dropAfter int
	// corrupt makes the server compute a different digest (answering 460 at completion).
	corrupt bool

	// download state
	blob       []byte
	gets       int
	ranges     []string
	cutFirstAt int // the first GET sends only this many bytes, then the connection is cut
}

func newFakeTransferCerea(t *testing.T) *fakeTransferCerea {
	f := &fakeTransferCerea{t: t, ticket: "ctk_test", machine: "m-1"}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeTransferCerea) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Header.Get(transfer.TicketHeader) != f.ticket {
		http.Error(w, "Invalid ticket", 401)
		return
	}
	if r.Header.Get(transfer.MachineHeader) != f.machine {
		http.Error(w, "The ticket belongs to another machine", 403)
		return
	}
	if strings.Contains(r.URL.RawQuery, f.ticket) || strings.Contains(r.URL.Path, f.ticket) {
		f.t.Errorf("the ticket is in the URL: %s", r.URL)
	}
	switch {
	case r.URL.Path == transfer.UploadPath && r.Method == http.MethodPost:
		n, _ := strconv.Atoi(r.Header.Get("Upload-Length"))
		f.length, f.created, f.data = n, f.created+1, nil
		for _, kv := range strings.Split(r.Header.Get("Upload-Metadata"), ",") {
			if k, v, ok := strings.Cut(strings.TrimSpace(kv), " "); ok && k == "sha256" {
				b, _ := base64.StdEncoding.DecodeString(v)
				f.sha = string(b)
			}
		}
		w.Header().Set("Location", transfer.UploadPath+"/up1") // relative, like Cerea's
		w.WriteHeader(201)
	case r.URL.Path == transfer.UploadPath+"/up1" && r.Method == http.MethodHead:
		w.Header().Set("Upload-Offset", strconv.Itoa(len(f.data)))
		w.WriteHeader(200)
	case r.URL.Path == transfer.UploadPath+"/up1" && r.Method == http.MethodPatch:
		f.patches++
		off, _ := strconv.Atoi(r.Header.Get("Upload-Offset"))
		if off != len(f.data) {
			http.Error(w, "bad offset", 409)
			return
		}
		body, _ := io.ReadAll(r.Body)
		if f.dropAfter > 0 {
			keep := f.dropAfter
			f.dropAfter = 0
			f.data = append(f.data, body[:keep]...)
			hj, _ := w.(http.Hijacker)
			c, _, _ := hj.Hijack()
			c.Close()
			return
		}
		f.data = append(f.data, body...)
		if len(f.data) == f.length {
			sum := sha256.Sum256(f.data)
			got := hex.EncodeToString(sum[:])
			if f.corrupt || (f.sha != "" && f.sha != got) {
				http.Error(w, "Checksum mismatch", 460)
				return
			}
			f.done = true
		}
		w.Header().Set("Upload-Offset", strconv.Itoa(len(f.data)))
		w.WriteHeader(204)
	case r.URL.Path == transfer.DownloadPath && r.Method == http.MethodGet:
		f.gets++
		rng := r.Header.Get("Range")
		f.ranges = append(f.ranges, rng)
		start := 0
		if rng != "" {
			fmt.Sscanf(rng, "bytes=%d-", &start)
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(f.blob)-1, len(f.blob)))
		}
		out := f.blob[start:]
		w.Header().Set("Content-Length", strconv.Itoa(len(out)))
		if rng != "" {
			w.WriteHeader(206)
		}
		if f.cutFirstAt > 0 && f.gets == 1 {
			w.Write(out[:f.cutFirstAt])
			w.(http.Flusher).Flush()
			hj, _ := w.(http.Hijacker)
			c, _, _ := hj.Hijack()
			c.Close()
			return
		}
		w.Write(out)
	default:
		http.NotFound(w, r)
	}
}

func transferMachine(t *testing.T, pol policy.Policy, f *fakeTransferCerea) (*machine, string, string, string) {
	t.Helper()
	mc, wsID, dir, audit := writeMachine(t, pol)
	mc.AttachTransfer(f.srv.URL, f.machine, &http.Client{Timeout: 10 * time.Second})
	mc.xfer.Backoff = time.Millisecond
	return mc, wsID, dir, audit
}

func sumHex(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

func pushArgs(wsID, path, ticket string, max int64) json.RawMessage {
	b, _ := json.Marshal(map[string]any{"workspaceId": wsID, "path": path, "ticket": ticket, "maxBytes": max})
	return b
}

func pullArgs(wsID, path, ticket, sum string, size int, ifRev any) json.RawMessage {
	b, _ := json.Marshal(map[string]any{"workspaceId": wsID, "path": path, "ticket": ticket, "sha256": sum, "size": size, "ifRevision": ifRev})
	return b
}

func TestFilesPushUploadsAndAnswersWhatItRead(t *testing.T) {
	f := newFakeTransferCerea(t)
	pol := policy.Default()
	mc, wsID, dir, auditPath := transferMachine(t, pol, f)
	body := bytes.Repeat([]byte("0123456789"), 1_000_000) // 10 MB: three PATCHes
	if err := os.WriteFile(filepath.Join(dir, "big.bin"), body, 0o644); err != nil {
		t.Fatal(err)
	}
	res, operr := mc.Handle(context.Background(), "files.push", pushArgs(wsID, "big.bin", f.ticket, 50<<20))
	if operr != nil {
		t.Fatalf("files.push: %+v", operr)
	}
	m := res.(map[string]any)
	if m["sha256"] != sumHex(body) || m["size"] != len(body) || m["revision"] == "" {
		t.Errorf("answer = %+v", m)
	}
	if !f.done || !bytes.Equal(f.data, body) || f.patches != 3 {
		t.Errorf("done=%v patches=%d equal=%v", f.done, f.patches, bytes.Equal(f.data, body))
	}
	if f.sha != sumHex(body) {
		t.Errorf("announced digest = %q", f.sha)
	}
	log, _ := os.ReadFile(auditPath)
	if !strings.Contains(string(log), `"action":"files.push"`) || !strings.Contains(string(log), `"outcome":"ok"`) || strings.Contains(string(log), f.ticket) {
		t.Errorf("audit = %s", log)
	}
}

func TestFilesPushResumesAfterAConnectionDrop(t *testing.T) {
	f := newFakeTransferCerea(t)
	f.dropAfter = 1_000_000
	mc, wsID, dir, _ := transferMachine(t, policy.Default(), f)
	body := bytes.Repeat([]byte("ab"), 1_500_000)
	_ = os.WriteFile(filepath.Join(dir, "r.bin"), body, 0o644)
	if _, operr := mc.Handle(context.Background(), "files.push", pushArgs(wsID, "r.bin", f.ticket, 0)); operr != nil {
		t.Fatalf("files.push: %+v", operr)
	}
	if !f.done || !bytes.Equal(f.data, body) {
		t.Fatalf("not complete after a resume (have %d of %d)", len(f.data), len(body))
	}
	if f.created != 1 {
		t.Errorf("the upload was created %d times; a resume continues the same one", f.created)
	}
}

func TestFilesPushRefusals(t *testing.T) {
	f := newFakeTransferCerea(t)
	mc, wsID, dir, auditPath := transferMachine(t, hidingIDRSA(), f)
	ctx := context.Background()
	// --file-deny still holds; a secret file the user picked is theirs to copy (ADR 0180), but
	// never one that only goes along with a page.
	for name, c := range map[string]struct{ picked, bundled bool }{
		".env": {true, false}, ".env.local": {true, false}, ".envrc": {true, false}, "server.pem": {true, false}, "id_rsa": {false, false}, ".env.example": {true, true},
	} {
		_ = os.WriteFile(filepath.Join(dir, name), []byte("SECRET=1"), 0o600)
		for bundled, allowed := range map[bool]bool{false: c.picked, true: c.bundled} {
			args := pushArgs(wsID, name, f.ticket, 0)
			if bundled {
				args = json.RawMessage(strings.Replace(string(args), "{", `{"bundled":true,`, 1))
			}
			f.data, f.done = nil, false
			_, operr := mc.Handle(ctx, "files.push", args)
			if (operr == nil) != allowed || (operr != nil && operr.Code != "forbidden") {
				t.Errorf("push %s (bundled %v) = %+v, want allowed=%v", name, bundled, operr, allowed)
			}
		}
	}
	_ = os.MkdirAll(filepath.Join(dir, ".git"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, ".git", "config"), []byte("x"), 0o644)
	for path, code := range map[string]string{"../escape": "invalid", ".git/config": "invalid", "nope.txt": "not_found", "/etc/passwd": "invalid", ".": "invalid"} {
		if _, operr := mc.Handle(ctx, "files.push", pushArgs(wsID, path, f.ticket, 0)); operr == nil || operr.Code != code {
			t.Errorf("push %q = %+v, want %s", path, operr, code)
		}
	}
	// A link out of the workspace is not followed.
	outside := filepath.Join(t.TempDir(), "outside.txt")
	_ = os.WriteFile(outside, []byte("outside"), 0o644)
	if err := os.Symlink(outside, filepath.Join(dir, "link.txt")); err == nil {
		if _, operr := mc.Handle(ctx, "files.push", pushArgs(wsID, "link.txt", f.ticket, 0)); operr == nil {
			t.Errorf("a link out of the workspace was pushed")
		}
	}
	_ = os.WriteFile(filepath.Join(dir, "ok.txt"), []byte("0123456789"), 0o644)
	if _, operr := mc.Handle(ctx, "files.push", pushArgs(wsID, "ok.txt", f.ticket, 5)); operr == nil || operr.Code != "too_large" {
		t.Errorf("over the ticket's cap = %+v, want too_large", operr)
	}
	if _, operr := mc.Handle(ctx, "files.push", pushArgs(wsID, "ok.txt", "ctk_wrong", 0)); operr == nil || operr.Code != "forbidden" {
		t.Errorf("a refused ticket = %+v, want forbidden", operr)
	}
	if _, operr := mc.Handle(ctx, "files.push", json.RawMessage(`{"workspaceId":"`+wsID+`","path":"ok.txt"}`)); operr == nil || operr.Code != "invalid" {
		t.Errorf("no ticket = %+v, want invalid", operr)
	}
	if f.created != 1 && f.created != 0 {
		t.Logf("uploads created: %d", f.created)
	}
	log, _ := os.ReadFile(auditPath)
	if strings.Contains(string(log), "ctk_") {
		t.Errorf("the audit log holds a ticket: %s", log)
	}

	// An old policy.json that turned the file browser off changes nothing.
	mc2, ws2, dir2, _ := transferMachine(t, oldOffPolicy(t), f)
	_ = os.WriteFile(filepath.Join(dir2, "a.txt"), []byte("abc"), 0o644)
	f.data, f.done = nil, false
	if _, operr := mc2.Handle(ctx, "files.push", pushArgs(ws2, "a.txt", f.ticket, 0)); operr != nil {
		t.Errorf("push = %+v, want it allowed", operr)
	}
}

func TestFilesPushHashMismatchFromCerea(t *testing.T) {
	f := newFakeTransferCerea(t)
	f.corrupt = true
	mc, wsID, dir, _ := transferMachine(t, policy.Default(), f)
	_ = os.WriteFile(filepath.Join(dir, "a.txt"), []byte("abc"), 0o644)
	if _, operr := mc.Handle(context.Background(), "files.push", pushArgs(wsID, "a.txt", f.ticket, 0)); operr == nil || operr.Code != "backend" || !strings.Contains(operr.Message, "sha256") {
		t.Errorf("hash mismatch = %+v, want backend", operr)
	}
}

func TestFilesPullWritesChecksAndConfines(t *testing.T) {
	f := newFakeTransferCerea(t)
	mc, wsID, dir, auditPath := transferMachine(t, policy.Default(), f)
	ctx := context.Background()
	f.blob = bytes.Repeat([]byte("xyz"), 700_000) // 2.1 MB, over files.write's 1 MiB
	sum := sumHex(f.blob)

	res, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, "out.bin", f.ticket, sum, len(f.blob), nil))
	if operr != nil {
		t.Fatalf("files.pull: %+v", operr)
	}
	got, _ := os.ReadFile(filepath.Join(dir, "out.bin"))
	if !bytes.Equal(got, f.blob) {
		t.Fatalf("the file is not the blob")
	}
	m := res.(map[string]any)
	entry := m["entry"].(files.Entry)
	if m["sha256"] != sum || entry.Path != "out.bin" || entry.Revision == "" {
		t.Errorf("answer = %+v", m)
	}

	// Create-only on an existing file, and a stale revision: conflict carrying the revision on disk,
	// before a byte is downloaded.
	gets := f.gets
	_, operr = mc.Handle(ctx, "files.pull", pullArgs(wsID, "out.bin", f.ticket, sum, len(f.blob), nil))
	if operr == nil || operr.Code != "conflict" {
		t.Fatalf("pull over an existing file = %+v, want conflict", operr)
	}
	if d, _ := json.Marshal(operr.Details); string(d) != `{"revision":"`+entry.Revision+`"}` {
		t.Errorf("conflict details = %s", d)
	}
	_, operr = mc.Handle(ctx, "files.pull", pullArgs(wsID, "out.bin", f.ticket, sum, len(f.blob), "1:2:3:4"))
	if operr == nil || operr.Code != "conflict" || f.gets != gets {
		t.Errorf("stale revision = %+v (downloads: %d -> %d), want conflict before downloading", operr, gets, f.gets)
	}
	// The right revision replaces it, keeping the mode.
	_ = os.Chmod(filepath.Join(dir, "out.bin"), 0o750)
	f.blob = []byte("second")
	if _, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, "out.bin", f.ticket, sumHex(f.blob), len(f.blob), entry.Revision)); operr != nil {
		t.Fatalf("replace at the right revision: %+v", operr)
	}
	if st, _ := os.Stat(filepath.Join(dir, "out.bin")); st.Mode().Perm() != 0o750 {
		t.Errorf("mode = %v, want 0750 kept", st.Mode().Perm())
	}
	// A file that is not there, with a revision: conflict, no revision.
	if _, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, "gone.txt", f.ticket, sum, 1, "1:2:3:4")); operr == nil || operr.Code != "conflict" {
		t.Errorf("revision for a missing file = %+v", operr)
	}

	log, _ := os.ReadFile(auditPath)
	if !strings.Contains(string(log), `"action":"files.pull"`) || strings.Contains(string(log), "ctk_") {
		t.Errorf("audit = %s", log)
	}
}

func TestFilesPullHashMismatchWritesNothing(t *testing.T) {
	f := newFakeTransferCerea(t)
	mc, wsID, dir, _ := transferMachine(t, policy.Default(), f)
	f.blob = []byte("what Cerea sends")
	_, operr := mc.Handle(context.Background(), "files.pull", pullArgs(wsID, "m.txt", f.ticket, sumHex([]byte("something else")), len(f.blob), nil))
	if operr == nil || operr.Code != "backend" {
		t.Fatalf("mismatch = %+v, want backend", operr)
	}
	if _, err := os.Stat(filepath.Join(dir, "m.txt")); err == nil {
		t.Errorf("a file with a wrong digest was written")
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.Contains(e.Name(), "galopin") {
			t.Errorf("a temp file was left: %s", e.Name())
		}
	}
}

func TestFilesPullResumesWithRange(t *testing.T) {
	f := newFakeTransferCerea(t)
	f.cutFirstAt = 5000
	mc, wsID, dir, _ := transferMachine(t, policy.Default(), f)
	f.blob = bytes.Repeat([]byte("q"), 20_000)
	if _, operr := mc.Handle(context.Background(), "files.pull", pullArgs(wsID, "r.bin", f.ticket, sumHex(f.blob), len(f.blob), nil)); operr != nil {
		t.Fatalf("files.pull: %+v", operr)
	}
	got, _ := os.ReadFile(filepath.Join(dir, "r.bin"))
	if !bytes.Equal(got, f.blob) {
		t.Fatalf("file differs after a resume")
	}
	if len(f.ranges) != 2 || f.ranges[0] != "" || f.ranges[1] != "bytes=5000-" {
		t.Errorf("ranges = %v, want the second request to resume at 5000", f.ranges)
	}
}

func TestFilesPullRefusals(t *testing.T) {
	f := newFakeTransferCerea(t)
	mc, wsID, dir, _ := transferMachine(t, hidingIDRSA(), f)
	ctx := context.Background()
	f.blob = []byte("data")
	sum := sumHex(f.blob)
	for path, code := range map[string]string{
		"id_rsa":                "forbidden",
		".git/hooks/pre-commit": "forbidden", "../escape.txt": "invalid", "/abs.txt": "invalid", "nodir/x.txt": "not_found",
	} {
		_, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, path, f.ticket, sum, 4, nil))
		if operr == nil || operr.Code != code {
			t.Errorf("pull %q = %+v, want %s", path, operr, code)
		}
	}
	// A secret file is written like any other when the user saves it (ADR 0180).
	if _, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, ".envrc", f.ticket, sum, 4, nil)); operr != nil {
		t.Errorf("pull .envrc = %+v, want it written", operr)
	}
	// A symlink is never written through.
	target := filepath.Join(t.TempDir(), "target.txt")
	_ = os.WriteFile(target, []byte("keep"), 0o644)
	if err := os.Symlink(target, filepath.Join(dir, "sym.txt")); err == nil {
		rev := "1:2:3:4"
		if _, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, "sym.txt", f.ticket, sum, 4, rev)); operr == nil {
			t.Errorf("wrote through a symlink")
		}
		if got, _ := os.ReadFile(target); string(got) != "keep" {
			t.Errorf("the symlink's target was overwritten: %q", got)
		}
	}
	if _, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, "big.bin", f.ticket, sum, files.MaxTransferBytes+1, nil)); operr == nil || operr.Code != "too_large" {
		t.Errorf("over 50 MiB = %+v, want too_large", operr)
	}
	// ifRevision is required, bad hex and a refused ticket are refused.
	noRev, _ := json.Marshal(map[string]any{"workspaceId": wsID, "path": "a.txt", "ticket": f.ticket, "sha256": sum, "size": 4})
	if _, operr := mc.Handle(ctx, "files.pull", noRev); operr == nil || operr.Code != "invalid" {
		t.Errorf("no ifRevision = %+v, want invalid", operr)
	}
	if _, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, "a.txt", f.ticket, "zz", 4, nil)); operr == nil || operr.Code != "invalid" {
		t.Errorf("bad sha256 = %+v, want invalid", operr)
	}
	if _, operr := mc.Handle(ctx, "files.pull", pullArgs(wsID, "a.txt", "ctk_wrong", sum, 4, nil)); operr == nil || operr.Code != "forbidden" {
		t.Errorf("refused ticket = %+v, want forbidden", operr)
	}
	// An old policy.json that denied saving changes nothing: the pull lands.
	mc2, ws2, dir2, _ := transferMachine(t, oldOffPolicy(t), f)
	if _, operr := mc2.Handle(ctx, "files.pull", pullArgs(ws2, "a.txt", f.ticket, sum, 4, nil)); operr != nil {
		t.Errorf("pull = %+v, want it allowed", operr)
	}
	if got, _ := os.ReadFile(filepath.Join(dir2, "a.txt")); string(got) != "data" {
		t.Errorf("a.txt = %q", got)
	}
}

func TestFilesTransferWithoutOrigin(t *testing.T) {
	mc, wsID, _, _ := writeMachine(t, policy.Default())
	if _, operr := mc.Handle(context.Background(), "files.push", pushArgs(wsID, "main.go", "ctk_x", 0)); operr == nil || operr.Code != "unavailable" {
		t.Errorf("no origin = %+v, want unavailable", operr)
	}
}

// Every files.pull that reaches a workspace is exactly one audit line, as files.write's are: a
// refusal before any byte moves (an unclean path, a .git path, a secret, a malformed digest, size or
// revision) as much as a write that landed.
func TestFilesPullEveryAttemptIsOneAuditLine(t *testing.T) {
	f := newFakeTransferCerea(t)
	mc, wsID, dir, auditPath := transferMachine(t, hidingIDRSA(), f)
	ctx := context.Background()
	f.blob = []byte("data")
	sum := sumHex(f.blob)
	lines := func() []string {
		raw, _ := os.ReadFile(auditPath)
		var out []string
		for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			if strings.Contains(l, `"action":"files.pull"`) {
				out = append(out, l)
			}
		}
		return out
	}
	noRev, _ := json.Marshal(map[string]any{"workspaceId": wsID, "path": "a.txt", "ticket": f.ticket, "sha256": sum, "size": 4})
	for name, args := range map[string]json.RawMessage{
		"unclean path":      pullArgs(wsID, "../escape.txt", f.ticket, sum, 4, nil),
		"absolute path":     pullArgs(wsID, "/abs.txt", f.ticket, sum, 4, nil),
		"the root":          pullArgs(wsID, ".", f.ticket, sum, 4, nil),
		"a .git path":       pullArgs(wsID, ".git/config", f.ticket, sum, 4, nil),
		"a secret":          pullArgs(wsID, ".env", f.ticket, sum, 4, nil),
		"a missing folder":  pullArgs(wsID, "nodir/x.txt", f.ticket, sum, 4, nil),
		"a malformed sha":   pullArgs(wsID, "a.txt", f.ticket, "zz", 4, nil),
		"too large":         pullArgs(wsID, "a.txt", f.ticket, sum, files.MaxTransferBytes+1, nil),
		"no ifRevision":     noRev,
		"a stale revision":  pullArgs(wsID, ".gitignore", f.ticket, sum, 4, "1:2:3:4"),
		"a refused ticket":  pullArgs(wsID, "b.txt", "ctk_wrong", sum, 4, nil),
		"a good write":      pullArgs(wsID, "c.txt", f.ticket, sum, 4, nil),
		"a good write, too": pullArgs(wsID, "d.txt", f.ticket, sum, 4, nil),
	} {
		before := len(lines())
		mc.Handle(ctx, "files.pull", args)
		if got := len(lines()) - before; got != 1 {
			t.Errorf("%s: %d audit lines, want 1", name, got)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, ".git", "config")); err == nil {
		t.Errorf("a .git path was written")
	}
	for _, l := range lines() {
		if strings.Contains(l, "ctk_") {
			t.Errorf("the ticket is in the audit: %s", l)
		}
	}
}

func TestTransferAuditPathCapped(t *testing.T) {
	long := strings.Repeat("é", 1000)
	got := auditPathForm(long)
	if n := len([]rune(got)); n != maxAuditRawPath+1 {
		t.Fatalf("capped to %d runes, want %d", n, maxAuditRawPath+1)
	}
	if auditPathForm("../x") != "../x" {
		t.Fatal("a short path is logged as sent")
	}
}
