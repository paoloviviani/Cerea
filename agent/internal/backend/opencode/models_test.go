package opencode

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// The unit half of the capability mapping: what Models() reads out of GET
// /api/model. 2.x lists every model flat, with its own `capabilities.input`
// modalities; a model whose entry claims nothing about images stays false (the
// wire's fail-closed answer).
func TestModelsMapsTheImageClaimOffTheModelEntry(t *testing.T) {
	const listed = `{"data":[
	  {"id":"vision-model","modelID":"vision-model","providerID":"pystino","name":"Vision Model","enabled":true,
	   "capabilities":{"tools":true,"input":["text","image"],"output":["text"]},"limit":{"context":1048576,"output":16384},"variants":[]},
	  {"id":"text-model","modelID":"text-model","providerID":"pystino","name":"Text Model","enabled":true,
	   "capabilities":{"tools":true,"input":["text"],"output":["text"]},"variants":[]},
	  {"id":"silent-model","modelID":"silent-model","providerID":"pystino","name":"Silent Model","enabled":true,
	   "capabilities":{"tools":true,"input":[],"output":["text"]},"variants":[]},
	  {"id":"off-model","modelID":"off-model","providerID":"pystino","name":"Off","enabled":false,
	   "capabilities":{"tools":true,"input":["text","image"],"output":["text"]},"variants":[]}
	]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/model":
			_, _ = w.Write([]byte(listed))
		case "/api/model/default":
			_, _ = w.Write([]byte(`{"data":{"id":"vision-model","providerID":"pystino"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	models, err := fakeServerBackend(t, srv).Models(context.Background(), "")
	if err != nil {
		t.Fatalf("Models: %v", err)
	}
	byID := map[string]bool{}
	def := ""
	for _, m := range models {
		byID[m.ID] = m.Images
		if m.IsDefault {
			def = m.ID
		}
	}
	for id, want := range map[string]bool{
		"pystino/vision-model": true,
		"pystino/text-model":   false,
		"pystino/silent-model": false,
	} {
		if got, listed := byID[id]; !listed || got != want {
			t.Errorf("%s images = %v (listed %v), want %v", id, got, listed, want)
		}
	}
	if _, listed := byID["pystino/off-model"]; listed {
		t.Error("a disabled model must not be offered")
	}
	if def != "pystino/vision-model" {
		t.Errorf("default = %q, want pystino/vision-model (GET /api/model/default)", def)
	}
}

// opencode 2.4.1 answers /api/model with its built-in catalogue (the configured
// models not in it yet, and its default still a built-in one) for a while after
// it is healthy, and under load that stage outlasts any fixed wait. The machine's
// own config file says which models must be there, so a list lacking one is not
// the answer: Models keeps reading until they are listed, instead of settling on
// a catalogue the panel then filters down to nothing.
func TestModelsWaitsForTheModelsTheConfigFileDeclares(t *testing.T) {
	const builtin = `{"data":[{"id":"big-pickle","modelID":"big-pickle","providerID":"opencode","name":"Big Pickle","enabled":true}]}`
	const settled = `{"data":[{"id":"big-pickle","modelID":"big-pickle","providerID":"opencode","name":"Big Pickle","enabled":true},
	  {"id":"mock-model","modelID":"mock-model","providerID":"pystino","name":"Mock Model","enabled":true}]}`
	var reads atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/model":
			if reads.Add(1) < 4 {
				_, _ = w.Write([]byte(builtin))
				return
			}
			_, _ = w.Write([]byte(settled))
		case "/api/model/default":
			_, _ = w.Write([]byte(`{"data":{"id":"big-pickle","modelID":"big-pickle","providerID":"opencode"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	cfgPath := filepath.Join(t.TempDir(), "opencode.json")
	if err := os.WriteFile(cfgPath, []byte(`{"provider":{"pystino":{"models":{"mock-model":{"name":"Mock Model"}}}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	b := fakeServerBackend(t, srv)
	b.cfg.ConfigPath = cfgPath
	// Past the settle floor, inside the warmup: only the config check can hold it back.
	b.healthyAt.Store(time.Now().Add(-modelsSettle - time.Second).UnixNano())
	models, err := b.Models(context.Background(), "")
	if err != nil {
		t.Fatalf("Models: %v", err)
	}
	ids := map[string]bool{}
	for _, m := range models {
		ids[m.ID] = true
	}
	if !ids["pystino/mock-model"] {
		t.Fatalf("models = %v after %d reads, want the configured pystino/mock-model", ids, reads.Load())
	}
}

// opencode loads its providers per folder, at the first request naming one: a
// server up for hours still answers a folder nobody opened yet with an empty
// list, then the built-in one. Models waits for that folder's own list, and a
// list that never holds the configured models is waited for only once.
func TestModelsWaitsForAFolderTheServerHasNotLoaded(t *testing.T) {
	const builtin = `{"data":[{"id":"big-pickle","modelID":"big-pickle","providerID":"opencode","name":"Big Pickle","enabled":true}]}`
	const settled = `{"data":[{"id":"mock-model","modelID":"mock-model","providerID":"pystino","name":"Mock Model","enabled":true}]}`
	var reads atomic.Int32
	var never atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		n := reads.Load()
		if r.URL.Path == "/api/model" {
			n = reads.Add(1)
		}
		loaded := n >= 3 && !never.Load()
		switch {
		case r.URL.Path == "/api/model" && n == 1:
			_, _ = w.Write([]byte(`{"data":[]}`))
		case r.URL.Path == "/api/model" && !loaded:
			_, _ = w.Write([]byte(builtin))
		case r.URL.Path == "/api/model":
			_, _ = w.Write([]byte(settled))
		case r.URL.Path == "/api/model/default" && loaded:
			_, _ = w.Write([]byte(`{"data":{"id":"mock-model","providerID":"pystino"}}`))
		case r.URL.Path == "/api/model/default":
			_, _ = w.Write([]byte(`{"data":null}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	cfgPath := filepath.Join(t.TempDir(), "opencode.json")
	if err := os.WriteFile(cfgPath, []byte(`{"provider":{"pystino":{"models":{"mock-model":{"name":"Mock Model"}}}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	b := fakeServerBackend(t, srv)
	b.cfg.ConfigPath = cfgPath
	b.healthyAt.Store(time.Now().Add(-time.Hour).UnixNano())

	models, err := b.Models(context.Background(), "/cold")
	if err != nil {
		t.Fatalf("Models: %v", err)
	}
	if len(models) != 1 || models[0].ID != "pystino/mock-model" || !models[0].IsDefault {
		t.Fatalf("models = %+v, want the folder's own list with its default", models)
	}

	wait := modelsFolderWait
	modelsFolderWait = 300 * time.Millisecond
	t.Cleanup(func() { modelsFolderWait = wait })
	never.Store(true)
	reads.Store(10)
	if _, err := b.Models(context.Background(), "/never"); err != nil {
		t.Fatalf("Models: %v", err)
	}
	if n := reads.Load() - 10; n < 2 {
		t.Fatalf("a folder that never settles was read %d times, want it waited for", n)
	}
	reads.Store(10)
	if _, err := b.Models(context.Background(), "/never"); err != nil {
		t.Fatalf("Models: %v", err)
	}
	if n := reads.Load() - 10; n != 1 {
		t.Fatalf("the second read asked %d times, want 1: it already waited once", n)
	}
}
