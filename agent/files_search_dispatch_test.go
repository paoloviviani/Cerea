package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"galopin/internal/policy"
)

func TestSearchOpsServeTheWorkspaceAndHideDeniedFiles(t *testing.T) {
	mc, wsID := filesMachine(t, policy.Default())
	defer mc.watcher.DropAll()
	ctx := context.Background()
	call := func(op, args string) (string, string) {
		res, operr := mc.Handle(ctx, op, json.RawMessage(args))
		if operr != nil {
			return "", operr.Code
		}
		b, _ := json.Marshal(res)
		return string(b), ""
	}
	out, code := call("files.find", `{"workspaceId":"`+wsID+`","query":"main"}`)
	if code != "" || !strings.Contains(out, `"paths":["main.go"]`) {
		t.Fatalf("find = %s %s", out, code)
	}
	// The default deny list hides id_rsa from search as it does from read.
	if out, _ = call("files.find", `{"workspaceId":"`+wsID+`","query":"id_rsa"}`); strings.Contains(out, "id_rsa") {
		t.Errorf("find returned a denied file: %s", out)
	}
	if out, _ = call("files.grep", `{"workspaceId":"`+wsID+`","pattern":"KEY"}`); strings.Contains(out, "id_rsa") || !strings.Contains(out, `"matches":[]`) {
		t.Errorf("grep returned a denied file: %s", out)
	}
	if out, code = call("files.grep", `{"workspaceId":"`+wsID+`","pattern":"package"}`); code != "" || !strings.Contains(out, `"path":"main.go","line":1,"column":1`) {
		t.Errorf("grep = %s %s", out, code)
	}
	if _, code = call("files.grep", `{"workspaceId":"`+wsID+`","pattern":"("  ,"regex":true}`); code != "invalid" {
		t.Errorf("bad regex = %q", code)
	}
	if _, code = call("files.find", `{"workspaceId":"nope","query":"x"}`); code != "not_found" {
		t.Errorf("unknown workspace = %q", code)
	}
	// Watch, renew, unwatch.
	out, code = call("files.watch", `{"workspaceId":"`+wsID+`","paths":["."]}`)
	if code != "" || !strings.Contains(out, `"ttlSeconds":60`) {
		t.Fatalf("watch = %s %s", out, code)
	}
	var w struct {
		WatchID string `json:"watchId"`
	}
	_ = json.Unmarshal([]byte(out), &w)
	if _, code = call("files.watch", `{"workspaceId":"`+wsID+`","watchId":"`+w.WatchID+`","paths":["."]}`); code != "" || mc.watcher.Leases() != 1 {
		t.Errorf("renew = %q leases=%d", code, mc.watcher.Leases())
	}
	if _, code = call("files.unwatch", `{"watchId":"`+w.WatchID+`"}`); code != "" || mc.watcher.Leases() != 0 {
		t.Errorf("unwatch = %q leases=%d", code, mc.watcher.Leases())
	}
	// A dropped link drops the watches.
	call("files.watch", `{"workspaceId":"`+wsID+`","paths":["."]}`)
	mc.LinkDown()
	if mc.watcher.Leases() != 0 {
		t.Error("LinkDown left a watch")
	}
}

func TestSearchOpsRefusedWithNoFiles(t *testing.T) {
	pol := policy.Default()
	pol.Files = policy.FilesOff
	mc, wsID := filesMachine(t, pol)
	for op, args := range map[string]string{
		"files.find":    `{"workspaceId":"` + wsID + `","query":"main"}`,
		"files.grep":    `{"workspaceId":"` + wsID + `","pattern":"main"}`,
		"files.watch":   `{"workspaceId":"` + wsID + `","paths":["."]}`,
		"files.unwatch": `{"watchId":"w_x"}`,
	} {
		_, operr := mc.Handle(context.Background(), op, json.RawMessage(args))
		if operr == nil || operr.Code != "forbidden" || !strings.Contains(operr.Message, "--no-files") {
			t.Errorf("%s = %+v, want forbidden naming --no-files", op, operr)
		}
	}
}

func TestHelloAdvertisesSearchAndWatch(t *testing.T) {
	h := buildHello(allCapsBackend{}, policy.Default())
	if !h.Machine.Capabilities["fileSearch"] || !h.Machine.Capabilities["fileWatch"] {
		t.Errorf("capabilities = %v", h.Machine.Capabilities)
	}
	c := buildConnectorsHello(policy.Default())
	if c.Machine.Capabilities["fileSearch"] || c.Machine.Capabilities["fileWatch"] {
		t.Errorf("connectors-only machine must not advertise search: %v", c.Machine.Capabilities)
	}
}
