package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/policy"
)

// sayDone is a model that answers every turn with one word.
func sayDone(t *testing.T) (port int) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		const head = `data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m1","choices":[{"index":0,`
		_, _ = io.WriteString(w, head+`"delta":{"role":"assistant","content":"done"}}]}`+"\n\n"+
			head+`"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
	}))
	t.Cleanup(srv.Close)
	return srv.Listener.Addr().(*net.TCPAddr).Port
}

// turn sends one prompt and waits for the session to have its answer.
func turn(t *testing.T, b *backendacp.Backend, dir, id, text string) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if err := b.Prompt(ctx, dir, id, backend.Prompt{Text: text}); err != nil {
		return err
	}
	for ctx.Err() == nil {
		time.Sleep(200 * time.Millisecond)
		s, err := b.GetSession(ctx, dir, id)
		if err != nil {
			t.Fatal(err)
		}
		if s.Status == backend.StatusIdle {
			return nil
		}
	}
	t.Fatalf("the turn %q did not end", text)
	return nil
}

func startIT(t *testing.T, cfg backendacp.Config) *backendacp.Backend {
	t.Helper()
	b := backendacp.New(cfg)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if err := b.Start(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Stop() })
	return b
}

// With the real vibe-acp, and a second one as the terminal: a session galopin
// stops using can be opened there, one open there is refused here, and what was
// said there is read here afterwards.
func TestVibeSessionPassesBetweenTwoProgramsIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_VIBE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_VIBE_BIN to run")
	}
	userHome, home, ws := t.TempDir(), t.TempDir(), t.TempDir()
	t.Setenv("HOME", userHome)
	t.Setenv("VIBE_HOME", "")
	creds := &credentials{ShimPort: sayDone(t), ShimSecret: "s"}
	// The terminal's Vibe has the user's own home, galopin's another: what they
	// share is the session store.
	theirs := filepath.Join(userHome, ".vibe")
	for _, h := range []string{home, theirs} {
		if err := writeVibeEngineConfigWith(h, creds, []gatewayModel{{ID: "m1", ContextWindow: 100000}}, vibeOwnList{}, false); err != nil {
			t.Fatal(err)
		}
	}
	config := func(home string, idle time.Duration) backendacp.Config {
		cfg := vibeManifest.userConfig([]string{bin}, policy.Default(), nil, t.Logf)
		cfg.Env = vibeManifest.environ(home, os.Environ())
		cfg.IdleClose = idle
		return cfg
	}
	ctx := context.Background()
	here := startIT(t, config(home, 15*time.Second))
	s, err := here.CreateSession(ctx, ws, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := turn(t, here, ws, s.ID, "from cerea"); err != nil {
		t.Fatal(err)
	}
	terminal := startIT(t, config(theirs, 0))
	var locked *backend.OpenElsewhereError
	if _, err := terminal.Transcript(ctx, ws, s.ID); !errors.As(err, &locked) {
		t.Fatalf("while held here, the terminal got %v", err)
	}
	time.Sleep(20 * time.Second) // unused: let go
	if err := turn(t, terminal, ws, s.ID, "from the terminal"); err != nil {
		t.Fatalf("after the idle close: %v", err)
	}
	if err := turn(t, here, ws, s.ID, "while it is there"); !errors.As(err, &locked) || locked.Force {
		t.Fatalf("while open in the terminal: %v", err)
	}
	_ = terminal.Stop()
	tr, err := here.Transcript(ctx, ws, s.ID)
	if err != nil {
		t.Fatal(err)
	}
	said := ""
	for _, e := range tr.Messages {
		for _, p := range e.Parts {
			said += p.Text + "\n"
		}
	}
	if !strings.Contains(said, "from the terminal") {
		t.Errorf("the terminal's turn is not read here:\n%s", said)
	}
	if err := turn(t, here, ws, s.ID, "back again"); err != nil {
		t.Fatal(err)
	}
}

// With the real goose, which takes no lock: our own turn does not count, one
// `goose run` makes in the session does.
func TestGooseSessionUsedInATerminalIsToldIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_GOOSE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_GOOSE_BIN to run")
	}
	userHome, root, ws := t.TempDir(), t.TempDir(), t.TempDir()
	for name, value := range map[string]string{"HOME": userHome, "XDG_CONFIG_HOME": "", "XDG_DATA_HOME": "", "GOOSE_PATH_ROOT": ""} {
		t.Setenv(name, value)
	}
	creds := &credentials{ShimPort: sayDone(t), ShimSecret: "s"}
	if err := writeGooseEngineConfig(root, creds, []gatewayModel{{ID: "m1", ContextWindow: 100000}}); err != nil {
		t.Fatal(err)
	}
	cfg := gooseManifest.userConfig([]string{bin, "acp"}, policy.Default(), nil, t.Logf)
	cfg.Env = gooseManifest.environ(root, os.Environ())
	here := startIT(t, cfg)
	ctx := context.Background()
	s, err := here.CreateSession(ctx, ws, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := turn(t, here, ws, s.ID, "from cerea"); err != nil {
		t.Fatal(err)
	}
	if here.OpenElsewhere(ctx, ws, s.ID) {
		t.Error("our own turn is taken for a terminal's")
	}
	time.Sleep(timeSlackIT)
	if here.OpenElsewhere(ctx, ws, s.ID) {
		t.Error("something goose wrote later of our turn is taken for a terminal's")
	}
	c := exec.Command(bin, "run", "--resume", "--session-id", s.ID, "-t", "from the terminal")
	c.Dir, c.Env = ws, cfg.Env
	if out, err := c.CombinedOutput(); err != nil {
		t.Fatalf("goose run: %v\n%s", err, out)
	}
	if !here.OpenElsewhere(ctx, ws, s.ID) {
		t.Error("a turn just made in a terminal is not told")
	}
}

// timeSlackIT is past backendacp's allowance for what follows a turn of ours.
const timeSlackIT = 25 * time.Second

// With the real opencode: a turn another server runs on the shared database is
// told, our own and an ended one are not.
func TestOpencodeTurnOnAnotherServerIsToldIT(t *testing.T) {
	var cfg backendopencode.Config
	r := newPermRig(t, permRigOpts{file: map[string]any{"bash": "ask"}, saveConfig: &cfg})
	s := r.session("shared", "build")
	if r.oc.OpenElsewhere(r.ctx, r.work, s.ID) {
		t.Error("a session nothing has run is told")
	}
	cfg.Port, cfg.Permissions, cfg.StateDir = itChildPort(t), nil, t.TempDir()
	cfg.OverlayPath, cfg.TmpDir = filepath.Join(cfg.StateDir, "overlay.json"), filepath.Join(cfg.StateDir, "tmp")
	other := backendopencode.New(cfg)
	if err := other.Start(r.ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = other.Stop() })
	// A turn that waits on an approval there stays running.
	r.script(map[string]any{"toolCalls": []map[string]any{{"id": "call_other", "name": "bash",
		"arguments": mustJSON2(map[string]any{"command": "touch one", "description": "x"})}}})
	if err := other.Prompt(r.ctx, r.work, s.ID, backend.Prompt{Text: "use bash"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(30 * time.Second)
	for !r.oc.OpenElsewhere(r.ctx, r.work, s.ID) {
		if time.Now().After(deadline) {
			t.Fatal("the other server's turn is not told")
		}
		time.Sleep(300 * time.Millisecond)
	}
	if other.OpenElsewhere(r.ctx, r.work, s.ID) {
		t.Error("the server running it is told its own turn")
	}
	if err := other.Cancel(r.ctx, r.work, s.ID); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	if r.oc.OpenElsewhere(r.ctx, r.work, s.ID) {
		t.Error("an ended turn is told")
	}
}
