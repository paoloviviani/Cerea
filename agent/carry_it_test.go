package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// With the real goose: a store galopin kept apart is imported into the user's,
// once, and kept.
func TestGooseSessionsAreCarriedOverIT(t *testing.T) {
	bin := os.Getenv("GALOPIN_GOOSE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_GOOSE_BIN to run")
	}
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		const head = `data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m1","choices":[{"index":0,`
		_, _ = io.WriteString(w, head+`"delta":{"role":"assistant","content":"done"}}]}`+"\n\n"+
			head+`"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
	}))
	defer model.Close()
	home, root := t.TempDir(), t.TempDir()
	for name, value := range map[string]string{
		"HOME": home, "XDG_CONFIG_HOME": "", "XDG_DATA_HOME": "", "XDG_STATE_HOME": "", "GOOSE_PATH_ROOT": "",
		"GOOSE_PROVIDER": "openai", "OPENAI_HOST": model.URL, "OPENAI_API_KEY": "x", "GOOSE_MODEL": "m1",
		"GOOSE_DISABLE_KEYRING": "1", "NO_PROXY": "127.0.0.1",
	} {
		t.Setenv(name, value)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	goose := func(pathRoot string, args ...string) string {
		c := exec.CommandContext(ctx, bin, args...)
		c.Dir = home
		c.Env = os.Environ()
		if pathRoot != "" {
			c.Env = append(c.Env, "GOOSE_PATH_ROOT="+pathRoot)
		}
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("goose %v: %v\n%s", args, err, out)
		}
		return string(out)
	}
	goose(root, "run", "-t", "kept apart")
	var before []gooseSessionRow
	if err := json.Unmarshal([]byte(goose(root, "session", "list", "--format", "json")), &before); err != nil || len(before) != 1 {
		t.Fatalf("galopin's sessions: %v %v", before, err)
	}
	// On Plan under galopin's store; goose's import gives the copy another id.
	writeFile(t, filepath.Join(root, planSessionsFile), `["`+before[0].ID+`"]`)
	goose("", "run", "-t", "the user's own, which takes that id")
	writeFile(t, filepath.Join(root, "data", ownGooseSessionsMark), "")
	for range 2 { // and nothing to do the second time
		if err := carryGooseSessions(ctx, []string{bin}, root); err != nil {
			t.Fatal(err)
		}
	}
	if err := linkGooseSessions(root); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "data", "sessions"+carriedSuffix, "sessions.db")); err != nil {
		t.Errorf("the source was not kept: %v", err)
	}
	if list := goose("", "session", "list", "--format", "json"); strings.Count(list, `"working_dir"`) != 2 {
		t.Errorf("the user's sessions: %s", list)
	}
	var done map[string]string
	b, _ := os.ReadFile(filepath.Join(root, "data", gooseCarried))
	_ = json.Unmarshal(b, &done)
	plan, _ := os.ReadFile(filepath.Join(root, planSessionsFile))
	if next := done[before[0].ID]; next == "" || next == before[0].ID || string(plan) != `["`+next+`"]` {
		t.Errorf("on Plan: %s, copied %v", plan, done)
	}
}
