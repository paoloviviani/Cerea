package opencode

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The relay plugin runs inside opencode, whose shell commands inherit its environment. It must take the
// relay token, then remove it and the server password from process.env, and still authenticate to the relay.
func TestToolPluginRemovesCredentialsFromTheEnvironmentAndStillRelays(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		fmt.Fprintln(w, `{"ok":true,"output":"relayed"}`)
	}))
	defer srv.Close()

	dir := t.TempDir()
	plugin := filepath.Join(dir, "plugin.mjs")
	src := fmt.Sprintf(toolPluginJS, `  { name: "t", description: "d", args: {} },`+"\n")
	if err := os.WriteFile(plugin, []byte(src), 0o600); err != nil {
		t.Fatal(err)
	}
	driver := filepath.Join(dir, "driver.mjs")
	// Load the plugin twice (a second evaluation must keep working), run setup, call the tool, report what a
	// child process would inherit.
	js := `
import { execFileSync } from "node:child_process";
const m = await import(process.argv[2]);
const again = await import(process.argv[2] + "?again");
let tool;
await again.default.setup({ tool: { transform: async (cb) => cb({ add: (t) => { tool = t; } }) } });
const out = await tool.execute({}, { sessionID: "s", id: "c", messageID: "m", signal: undefined });
const child = execFileSync("/usr/bin/env", { encoding: "utf8" });
console.log(JSON.stringify({ out: out.content, env: [process.env.GALOPIN_TOOL_TOKEN ?? null, process.env.OPENCODE_SERVER_PASSWORD ?? null], child }));
`
	if err := os.WriteFile(driver, []byte(js), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(node, driver, "file://"+plugin)
	cmd.Env = append(os.Environ(),
		"GALOPIN_TOOL_URL="+srv.URL,
		"GALOPIN_TOOL_TOKEN=tool-token-secret-value",
		"OPENCODE_SERVER_PASSWORD=server-password-secret-value",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node: %v\n%s", err, out)
	}
	text := string(out)
	if !strings.Contains(text, `"out":"relayed"`) {
		t.Fatalf("the tool did not relay: %s", text)
	}
	if gotAuth != "Bearer tool-token-secret-value" {
		t.Fatalf("the relay got authorization %q, want the token the plugin captured", gotAuth)
	}
	for _, secret := range []string{"tool-token-secret-value", "server-password-secret-value"} {
		if strings.Contains(strings.Replace(text, `Bearer `+secret, "", 1), secret) {
			t.Errorf("%q is still in the environment a child inherits: %s", secret, text)
		}
	}
	if !strings.Contains(text, `"env":[null,null]`) {
		t.Errorf("process.env still holds a credential: %s", text)
	}
}
