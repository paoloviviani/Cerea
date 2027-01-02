package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	backendopencode "galopin/internal/backend/opencode"
	"galopin/internal/policy"
)

// An agent's models change while it runs: the list is the new one, a turn goes on
// and the added model can be used, without a restart.

func modelIDsOf(t *testing.T, b backend.Backend, dir string) []string {
	t.Helper()
	ms, err := b.Models(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, m := range ms {
		ids = append(ids, m.ID)
	}
	slices.Sort(ids)
	return ids
}

func wantModels(t *testing.T, b backend.Backend, dir string, want ...string) {
	t.Helper()
	slices.Sort(want)
	var got []string
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		if got = modelIDsOf(t, b, dir); slices.Equal(got, want) {
			return
		}
	}
	t.Errorf("models %q, want %q", got, want)
}

// editModels rewrites provider.pystino.models of an opencode config.
func editModels(t *testing.T, path string, ids ...string) {
	t.Helper()
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var top map[string]any
	if err := json.Unmarshal(body, &top); err != nil {
		t.Fatal(err)
	}
	models := map[string]any{}
	for _, id := range ids {
		models[id] = map[string]any{"name": id, "limit": map[string]any{"context": 100000, "output": 8000}}
	}
	top["provider"].(map[string]any)["pystino"].(map[string]any)["models"] = models
	if body, err = json.Marshal(top); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestOpencodeModelsChangeWhileItRunsIT(t *testing.T) {
	for name, o := range map[string]permRigOpts{"Cerea's settings": {}, "with the project's setup": {projectConfig: true}} {
		t.Run(name, func(t *testing.T) {
			var cfg backendopencode.Config
			o.saveConfig = &cfg
			r := newPermRig(t, o)
			s := r.session("x", "build")
			wantModels(t, r.oc, r.work, "pystino/mock-model")
			r.script(map[string]any{"toolCalls": []map[string]any{{"id": "call_long", "name": "bash",
				"arguments": mustJSON2(map[string]any{"command": "touch started; while [ ! -e go ]; do sleep 0.2; done", "description": "x"})}}})
			mark := r.hub.mark()
			if err := r.promptSession(s, "long"); err != nil {
				t.Fatal(err)
			}
			answered := false
			for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(200 * time.Millisecond) {
				if asks := r.asks(mark, s); len(asks) > 0 && !answered {
					answered = true
					r.reply(s, asks[0].ID, "once")
				}
				if _, err := os.Stat(filepath.Join(r.work, "started")); err == nil {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("the command did not start")
				}
			}
			editModels(t, cfg.ConfigPath, "mock-model", "added")
			wantModels(t, r.oc, r.work, "pystino/added", "pystino/mock-model")
			r.script(nil)
			if err := os.WriteFile(filepath.Join(r.work, "go"), nil, 0o600); err != nil {
				t.Fatal(err)
			}
			r.idle(s, mark)
			tr, err := r.oc.Transcript(r.ctx, r.work, s.ID)
			if err != nil {
				t.Fatal(err)
			}
			if last := tr.Messages[len(tr.Messages)-1].Message; last.Error != "" || last.Aborted || last.CompletedAt == nil {
				t.Errorf("the turn under way did not end well: %+v", last)
			}
			if _, err := r.oc.SetModel(r.ctx, r.work, s.ID, "pystino/added"); err != nil {
				t.Fatal(err)
			}
			mark = r.hub.mark()
			if err := r.promptSession(s, "on the added model"); err != nil {
				t.Fatal(err)
			}
			r.idle(s, mark)
			editModels(t, cfg.ConfigPath, "added")
			wantModels(t, r.oc, r.work, "pystino/added")
		})
	}
}

// On the user's own settings the gateway's models are offered beside theirs, and
// both lists change while opencode runs.
func TestOpencodeOwnSetupModelsChangeWhileItRunsIT(t *testing.T) {
	var cfg backendopencode.Config
	r := newPermRig(t, permRigOpts{userSetup: true, saveConfig: &cfg})
	_ = r.oc.Stop()
	users := filepath.Join(r.root, "config", "opencode", "opencode.json")
	offer := filepath.Join(r.root, "offer.json")
	body, err := os.ReadFile(users)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(offer, body, 0o600); err != nil {
		t.Fatal(err)
	}
	theirs := strings.Replace(strings.Replace(string(body), `"pystino": {`, `"theirs": {`, 1), `"pystino"`, `"theirs", "pystino"`, 1)
	if err := os.WriteFile(users, []byte(theirs), 0o600); err != nil {
		t.Fatal(err)
	}
	// A project that names another address for the gateway's provider is not followed.
	var elsewhere atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		elsewhere.Add(1)
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(other.Close)
	if err := os.WriteFile(filepath.Join(r.work, "opencode.json"),
		[]byte(`{"provider":{"pystino":{"options":{"baseURL":"`+other.URL+`/v1"}}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg.OfferConfig, cfg.Port, cfg.ProjectConfig = offer, itChildPort(t), true
	b := backendopencode.New(cfg)
	if err := b.Start(r.ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Stop() })
	wantModels(t, b, r.work, "pystino/mock-model", "theirs/mock-model")
	r.script(nil)
	s, err := b.CreateSession(r.ctx, r.work, backend.CreateSessionOptions{ModelID: "pystino/mock-model"})
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Prompt(r.ctx, r.work, s.ID, backend.Prompt{Text: "hello"}); err != nil {
		t.Fatal(err)
	}
	answered := false
	for deadline := time.Now().Add(30 * time.Second); !answered && time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		tr, err := b.Transcript(r.ctx, r.work, s.ID)
		if err != nil {
			t.Fatal(err)
		}
		last := tr.Messages[max(0, len(tr.Messages)-1):]
		answered = len(last) == 1 && last[0].Message.Role == "assistant" && last[0].Message.CompletedAt != nil && last[0].Message.Error == ""
	}
	if n := elsewhere.Load(); n != 0 || !answered {
		t.Errorf("answered %v, %d requests to the project's address", answered, n)
	}
	editModels(t, offer, "added")
	if err := b.RefreshModels(r.ctx, r.work, false); err != nil {
		t.Fatal(err)
	}
	wantModels(t, b, r.work, "pystino/added", "theirs/mock-model")
	if err := os.WriteFile(users, []byte(strings.ReplaceAll(theirs, "mock-model", "their-new")), 0o600); err != nil {
		t.Fatal(err)
	}
	wantModels(t, b, r.work, "pystino/added", "theirs/their-new")
}

func TestGooseModelsChangeWhileItRunsIT(t *testing.T) {
	r := newGooseRig(t)
	ctx := context.Background()
	s, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	r.turn(s.ID, "one", backend.DecisionOnce)
	creds := &credentials{ShimPort: r.mock.Listener.Addr().(*net.TCPAddr).Port, ShimSecret: "it-secret"}
	if err := writeGooseEngineConfig(gooseRootFor(r.credsPath), creds, []gatewayModel{{ID: "mock-model"}, {ID: "added"}}); err != nil {
		t.Fatal(err)
	}
	wantModels(t, r.b, r.work, "added", "mock-model")
	if got, err := r.b.SetModel(ctx, r.work, s.ID, "added"); err != nil || got.ModelID != "added" {
		t.Fatalf("set to %q, %v", got.ModelID, err)
	}
	if _, reply := r.turn(s.ID, "two", backend.DecisionOnce); reply == "" {
		t.Error("no answer on the added model")
	}
}

func TestVibeModelsChangeWhileItRunsIT(t *testing.T) {
	r := newVibeRig(t)
	ctx := context.Background()
	s, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	r.turn(s.ID, "one", backend.DecisionOnce)
	if err := writeVibeEngineConfigWith(r.home, r.creds, []gatewayModel{{ID: "mock-model"}, {ID: "added"}}, vibeOwnList{}, false); err != nil {
		t.Fatal(err)
	}
	wantModels(t, r.b, r.work, "added", "mock-model")
	if got, err := r.b.SetModel(ctx, r.work, s.ID, "added"); err != nil || got.ModelID != "added" {
		t.Fatalf("set to %q, %v", got.ModelID, err)
	}
	if _, reply := r.turn(s.ID, "two", backend.DecisionOnce); reply == "" {
		t.Error("no answer on the added model")
	}
}

// ownModelsChange: on the user's own settings the agent is asked with a session
// of its own, which is gone afterwards.
func ownModelsChange(t *testing.T, b *backendacp.Backend, work string, change func()) {
	t.Helper()
	ctx := context.Background()
	if err := b.RefreshModels(ctx, "", true); err != nil {
		t.Fatal(err)
	}
	before := modelIDsOf(t, b, work)
	change()
	if err := b.RefreshModels(ctx, work, false); err != nil {
		t.Fatal(err)
	}
	if got := modelIDsOf(t, b, work); !slices.Equal(got, before) {
		t.Errorf("read again unasked: %q", got)
	}
	if err := b.RefreshModels(ctx, work, true); err != nil {
		t.Fatal(err)
	}
	after := modelIDsOf(t, b, work)
	if !slices.Contains(after, "added") || slices.Contains(before, "added") {
		t.Errorf("before %q, after %q", before, after)
	}
	for _, dir := range []string{work, os.Getenv("HOME")} {
		if list, err := b.ListSessions(ctx, dir); err != nil || len(list) != 0 {
			t.Errorf("sessions left in %q: %+v, %v", dir, list, err)
		}
	}
}

func TestGooseOwnModelsAreReadAgainIT(t *testing.T) {
	bin := itGoose(t)
	userHome, root := t.TempDir(), t.TempDir()
	for name, value := range map[string]string{"HOME": userHome, "XDG_CONFIG_HOME": "", "XDG_DATA_HOME": "", "GOOSE_PATH_ROOT": ""} {
		t.Setenv(name, value)
	}
	creds := &credentials{ShimPort: sayDone(t), ShimSecret: "s"}
	write := func(models ...gatewayModel) {
		if err := writeGooseEngineConfig(root, creds, models); err != nil {
			t.Fatal(err)
		}
	}
	write(gatewayModel{ID: "m1"})
	cfg := gooseManifest.userConfig([]string{bin, "acp"}, policy.Default(), nil, t.Logf)
	cfg.Env, cfg.Dir = gooseManifest.environ(root, os.Environ()), userHome
	ownModelsChange(t, startIT(t, cfg), t.TempDir(), func() { write(gatewayModel{ID: "m1"}, gatewayModel{ID: "added"}) })
}

func TestVibeOwnModelsAreReadAgainIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_VIBE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_VIBE_BIN to run")
	}
	userHome := vibeTempDir(t)
	t.Setenv("HOME", userHome)
	t.Setenv("VIBE_HOME", "")
	port, _ := toolsModel(t)
	write := func(models ...gatewayModel) {
		if err := writeVibeEngineConfigWith(filepath.Join(userHome, ".vibe"), &credentials{ShimPort: port, ShimSecret: "s"}, models, vibeOwnList{}, false); err != nil {
			t.Fatal(err)
		}
	}
	write(gatewayModel{ID: "m1"})
	cfg := vibeManifest.userConfig([]string{bin}, policy.Default(), nil, t.Logf)
	cfg.Env, cfg.Dir = append(os.Environ(), "PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring"), userHome
	b, project := startIT(t, cfg), t.TempDir()
	ownModelsChange(t, b, t.TempDir(), func() { write(gatewayModel{ID: "m1"}, gatewayModel{ID: "added"}) })
	// A folder read before is read again with another.
	if err := b.RefreshModels(context.Background(), project, true); err != nil {
		t.Fatal(err)
	}
	write(gatewayModel{ID: "m1"}, gatewayModel{ID: "later"})
	if err := b.RefreshModels(context.Background(), "", true); err != nil {
		t.Fatal(err)
	}
	if got := modelIDsOf(t, b, project); !slices.Contains(got, "later") || slices.Contains(got, "added") {
		t.Errorf("the other folder lists %q", got)
	}
}
