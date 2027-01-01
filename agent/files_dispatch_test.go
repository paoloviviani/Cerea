package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/policy"
	"galopin/internal/sessions"
	"galopin/internal/workspaces"
)

func filesMachine(t *testing.T, pol policy.Policy) (*machine, string) {
	t.Helper()
	reg, err := workspaces.Load(filepath.Join(t.TempDir(), "workspaces.json"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	for name, body := range map[string]string{"main.go": "package main\n", ".env": "SECRET=1\n", "id_rsa": "KEY\n"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	w, err := reg.Create("ws", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	back := &fakeBackend{}
	return newMachine(reg, back, sessions.New(back, pol), pol), w.ID
}

func TestFilesOpsServeTheWorkspaceAndRedact(t *testing.T) {
	mc, wsID := filesMachine(t, policy.Default())
	ctx := context.Background()

	res, operr := mc.Handle(ctx, "files.list", json.RawMessage(`{"workspaceId":"`+wsID+`"}`))
	if operr != nil {
		t.Fatalf("files.list: %+v", operr)
	}
	raw, _ := json.Marshal(res)
	if !strings.Contains(string(raw), `"name":"main.go"`) || !strings.Contains(string(raw), `"name":".env","path":".env"`) {
		t.Fatalf("list = %s", raw)
	}
	// Nothing is hidden from the user by itself (ADR 0180).
	if !strings.Contains(string(raw), `"name":"id_rsa","path":"id_rsa","type":"file"`) || strings.Contains(string(raw), `"redacted":true`) {
		t.Errorf("list = %s, want nothing redacted", raw)
	}

	read, operr := mc.Handle(ctx, "files.read", json.RawMessage(`{"workspaceId":"`+wsID+`","path":"main.go"}`))
	if operr != nil {
		t.Fatalf("files.read: %+v", operr)
	}
	if b, _ := json.Marshal(read); !strings.Contains(string(b), `package main`) {
		t.Errorf("read = %s", b)
	}
	if env, operr := mc.Handle(ctx, "files.read", json.RawMessage(`{"workspaceId":"`+wsID+`","path":".env"}`)); operr != nil {
		t.Errorf("reading .env = %+v, want it shown", operr)
	} else if b, _ := json.Marshal(env); !strings.Contains(string(b), `SECRET=1`) {
		t.Errorf("read .env = %s", b)
	}
	if _, operr := mc.Handle(ctx, "files.read", json.RawMessage(`{"workspaceId":"`+wsID+`","path":"id_rsa"}`)); operr != nil {
		t.Errorf("reading id_rsa = %+v, want it shown", operr)
	}
	if _, operr := mc.Handle(ctx, "files.read", json.RawMessage(`{"workspaceId":"`+wsID+`","path":"../x"}`)); operr == nil || operr.Code != "invalid" {
		t.Errorf("reading ../x = %+v, want invalid", operr)
	}
	if _, operr := mc.Handle(ctx, "files.list", json.RawMessage(`{"workspaceId":"nope"}`)); operr == nil || operr.Code != "not_found" {
		t.Errorf("unknown workspace = %+v, want not_found", operr)
	}
}

func TestFilesOpsAllowedWithAnOldOffPolicy(t *testing.T) {
	mc, wsID := filesMachine(t, oldOffPolicy(t))
	ctx := context.Background()
	for _, op := range []string{"files.list", "files.stat", "files.read", "files.status"} {
		path := "main.go"
		if op == "files.list" {
			path = "."
		}
		if _, operr := mc.Handle(ctx, op, json.RawMessage(`{"workspaceId":"`+wsID+`","path":"`+path+`"}`)); operr != nil {
			t.Errorf("%s = %+v, want it allowed", op, operr)
		}
	}
	// The owner's own list and the confinement still refuse.
	hidden := oldOffPolicy(t)
	hidden.FileDeny = []string{"id_rsa"}
	mc2, ws2 := filesMachine(t, hidden)
	if _, operr := mc2.Handle(ctx, "files.read", json.RawMessage(`{"workspaceId":"`+ws2+`","path":"id_rsa"}`)); operr == nil || operr.Code != "forbidden" {
		t.Errorf("reading a --file-deny file = %+v, want forbidden", operr)
	}
	if _, operr := mc.Handle(ctx, "files.read", json.RawMessage(`{"workspaceId":"`+wsID+`","path":"../x"}`)); operr == nil || operr.Code != "invalid" {
		t.Errorf("reading ../x = %+v, want invalid", operr)
	}
}

// A connectors-only machine offers no agent folders, whatever policy.json says.
func TestConnectorsOnlyRefusesFileOps(t *testing.T) {
	mc := &machine{}
	for _, op := range []string{"files.list", "files.read", "files.write", "files.pull", "git.status"} {
		if _, operr := mc.Handle(context.Background(), op, json.RawMessage(`{}`)); operr == nil || operr.Code != "unsupported" {
			t.Errorf("%s = %+v, want unsupported", op, operr)
		}
	}
}

func TestEffectiveFileDeny(t *testing.T) {
	p := policy.Default()
	if got := p.EffectiveFileDeny(); len(got) != 0 {
		t.Errorf("hidden from the user by default = %v", got)
	}
	p.FileDeny = []string{"*.secret"}
	if got := p.EffectiveFileDeny(); len(got) != 1 || got[0] != "*.secret" {
		t.Errorf("added deny = %v", got)
	}
	if got := p.ModelFileDeny(); len(got) != len(policy.DefaultFileDeny)+1 || got[0] != "*.secret" {
		t.Errorf("kept from a model = %v", got)
	}
}
