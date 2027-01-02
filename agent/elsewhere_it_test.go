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
	"slices"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/policy"
	"galopin/internal/sessions"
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
	userHome, home, ws := vibeTempDir(t), vibeTempDir(t), t.TempDir()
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
	bin := itGoose(t)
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

// shown is what Cerea is given of a session it opens: galopin's refresh, then
// its sync. The texts are the user's messages, in order.
func shown(t *testing.T, mat *sessions.Materializer, id string) []string {
	t.Helper()
	mat.Refresh(context.Background(), id)
	res, err := mat.Sync(context.Background(), id, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	var said []string
	for _, e := range res.Snapshot.Messages {
		for _, p := range e.Parts {
			if e.Message.Role == "user" && p.Type == backend.PartText && !p.Synthetic {
				said = append(said, strings.TrimSpace(strings.Trim(p.Text, `"`)))
			}
		}
	}
	return said
}

// cereaTurn is a turn sent as galopin's dispatch sends one.
func cereaTurn(t *testing.T, mat *sessions.Materializer, b *backendacp.Backend, dir, id, text string) {
	t.Helper()
	mat.Refresh(context.Background(), id)
	if err := turn(t, b, dir, id, text); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second) // the events reach the materializer
}

// passesBetween has Cerea's turns and a terminal's follow each other in one
// session galopin holds, and reads them all back once each, in order.
func passesBetween(t *testing.T, here *backendacp.Backend, ws string, terminal func(id, text string), pause time.Duration) (*sessions.Materializer, string) {
	t.Helper()
	ctx := context.Background()
	mat := sessions.New(here, policy.Default())
	if err := mat.Start(ctx); err != nil {
		t.Fatal(err)
	}
	s, err := here.CreateSession(ctx, ws, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	mat.TrackNew(ws, s)
	want := []string{"cerea one"}
	cereaTurn(t, mat, here, ws, s.ID, "cerea one")
	check := func() {
		t.Helper()
		if got := shown(t, mat, s.ID); !slices.Equal(got, want) {
			t.Fatalf("shown %q, want %q", got, want)
		}
	}
	check()
	for _, text := range []string{"terminal two", "terminal three"} {
		time.Sleep(pause)
		terminal(s.ID, text)
		want = append(want, text)
		check() // opened again
		time.Sleep(pause)
		terminal(s.ID, text+" more")
		want = append(want, text+" more", "cerea after "+text)
		cereaTurn(t, mat, here, ws, s.ID, "cerea after "+text) // prompted without opening
		check()
	}
	return mat, s.ID
}

// With the real goose, which takes no lock: what `goose run` adds to a session
// galopin holds is read when it is opened or prompted again, and opening it does
// not pass for a turn of ours.
func TestGooseTurnsOfATerminalAreReadAgainIT(t *testing.T) {
	bin := itGoose(t)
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
	terminal := func(id, text string) {
		terminalRun(t, ws, slices.Clone(cfg.Env), bin, "run", "--resume", "--session-id", id, "-t", text)
	}
	mat, id := passesBetween(t, here, ws, terminal, 2*time.Second)
	time.Sleep(2 * time.Second)
	terminal(id, "terminal last")
	shown(t, mat, id) // opened here
	if !here.OpenElsewhere(context.Background(), ws, id) {
		t.Error("opening it hid the terminal's turn")
	}
}

// With the real Vibe: galopin lets go of the session, the terminal's program
// adds to it, and it is read again.
func TestVibeTurnsOfATerminalAreReadAgainIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_VIBE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_VIBE_BIN to run")
	}
	userHome, ws := vibeTempDir(t), t.TempDir()
	t.Setenv("HOME", userHome)
	t.Setenv("VIBE_HOME", "")
	port, _ := toolsModel(t)
	if err := writeVibeEngineConfigWith(filepath.Join(userHome, ".vibe"), &credentials{ShimPort: port, ShimSecret: "s"}, []gatewayModel{{ID: "m1", ContextWindow: 100000}}, vibeOwnList{}, false); err != nil {
		t.Fatal(err)
	}
	cfg := vibeManifest.userConfig([]string{bin}, policy.Default(), nil, t.Logf)
	cfg.Env = append(os.Environ(), "PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring")
	cfg.IdleClose = 3 * time.Second
	here := startIT(t, cfg)
	passesBetween(t, here, ws, func(id, text string) {
		terminalRun(t, ws, slices.Clone(cfg.Env), filepath.Join(filepath.Dir(bin), "vibe"), "--trust", "--resume", id, "-p", text)
	}, 6*time.Second)
}

// With the real opencode: what `opencode run` adds, with a server of its own,
// to a session galopin holds is read when it is opened again.
func TestOpencodeTurnsOfATerminalAreReadAgainIT(t *testing.T) {
	var cfg backendopencode.Config
	r := newPermRig(t, permRigOpts{userSetup: true, saveConfig: &cfg})
	s := r.session("shared", "build")
	want := []string{"cerea one"}
	send := func(text string) {
		t.Helper()
		r.mat.Refresh(r.ctx, s.ID)
		mark := r.hub.mark()
		if err := r.promptSession(s, text); err != nil {
			t.Fatal(err)
		}
		r.idle(s, mark)
	}
	check := func() {
		t.Helper()
		if got := shown(t, r.mat, s.ID); !slices.Equal(got, want) {
			t.Fatalf("shown %q, want %q", got, want)
		}
	}
	send("cerea one")
	check()
	terminal := func(text string) {
		terminalRun(t, r.work, slices.Clone(cfg.Env), "opencode", "run", "--standalone", "--session", s.ID, "--model", "pystino/mock-model", text)
		want = append(want, text)
	}
	terminal("terminal two")
	check()
	terminal("terminal three")
	want = append(want, "cerea four")
	send("cerea four")
	check()
}

// With the real opencode: a terminal's turn that starts and ends while a longer
// turn of Cerea runs is shown in its place, though that turn's last answer is
// the newest, whether or not the session was open in Cerea before.
func TestOpencodeTurnOfATerminalDuringALongerOneIsReadIT(t *testing.T) {
	for name, opened := range map[string]bool{"opened before": true, "not opened yet": false} {
		t.Run(name, func(t *testing.T) {
			var cfg backendopencode.Config
			r := newPermRig(t, permRigOpts{userSetup: true, saveConfig: &cfg})
			s := r.session("shared", "build")
			if opened {
				shown(t, r.mat, s.ID)
			}
			r.script(map[string]any{"toolCalls": []map[string]any{{"id": "call_long", "name": "bash",
				"arguments": mustJSON2(map[string]any{"command": "touch started; while [ ! -e go ]; do sleep 0.2; done", "description": "x"})}}})
			mark := r.hub.mark()
			if err := r.promptSession(s, "cerea long"); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(30 * time.Second)
			for {
				if _, err := os.Stat(filepath.Join(r.work, "started")); err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("the command did not start")
				}
				time.Sleep(200 * time.Millisecond)
			}
			r.script(nil)
			terminalRun(t, r.work, slices.Clone(cfg.Env), "opencode", "run", "--standalone", "--session", s.ID, "--model", "pystino/mock-model", "terminal short")
			if err := os.WriteFile(filepath.Join(r.work, "go"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			r.idle(s, mark)
			if got, want := shown(t, r.mat, s.ID), []string{"cerea long", "terminal short"}; !slices.Equal(got, want) {
				t.Fatalf("shown %q, want %q", got, want)
			}
		})
	}
}
