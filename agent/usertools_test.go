package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// usersHome is a home with none of the agents' settings.
func usersHome(t *testing.T) (home, state string) {
	home, state = vibeTempDir(t), t.TempDir()
	t.Setenv("HOME", home)
	for _, name := range []string{"XDG_CONFIG_HOME", "VIBE_HOME", "GOOSE_PATH_ROOT"} {
		t.Setenv(name, "")
	}
	return home, state
}

// Adding Cerea's tools keeps the rest of the file and its mode; adding again
// changes nothing; removing takes out only what was added.
func TestCereasToolsAreAddedAndRemovedInPlace(t *testing.T) {
	for name, c := range map[string]struct{ engine, file, before string }{
		"opencode":         {engineOpencode, ".config/opencode/opencode.jsonc", "{\n  // mine\n  \"model\": \"a/b\",\n}\n"},
		"opencode servers": {engineOpencode, ".config/opencode/opencode.json", "{\n  \"mcp\": {\n    \"servers\": {\n      \"other\": {\"type\": \"local\", \"command\": [\"x\"]} // kept\n    }\n  }\n}\n"},
		"opencode 1":       {engineOpencode, ".config/opencode/opencode.json", "{\"mcp\": {\"other\": {\"type\": \"local\", \"command\": [\"x\"]}}}\n"},
		"vibe":             {engineVibe, ".vibe/config.toml", "# mine\nactive_model = \"x\"\n\n[[mcp_servers]]\nname = \"other\"\ncommand = \"true\"\n\n# tools\n[tools.bash]\npermission = \"ask\"\n"},
		"goose":            {engineGoose, ".config/goose/config.yaml", "# mine\nGOOSE_MODEL: x\nextensions:\n  other:\n    enabled: true\n"},
	} {
		t.Run(name, func(t *testing.T) {
			home, state := usersHome(t)
			path := filepath.Join(home, c.file)
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			writeFile(t, path, c.before)
			if err := os.Chmod(path, 0o640); err != nil {
				t.Fatal(err)
			}
			read := func() string { b, _ := os.ReadFile(path); return string(b) }
			if got := userToolsState(c.engine); got != toolsMissing {
				t.Fatalf("state = %q", got)
			}
			if err := setUserTools(c.engine, state, true); err != nil {
				t.Fatal(err)
			}
			added := read()
			la, _ := readLocalAgentsConfig(state)
			if !la.LocalConnectors || !strings.Contains(added, toolsMCPCommand) || !strings.Contains(added, state) {
				t.Errorf("entry or opt-in missing: %+v\n%s", la, added)
			}
			if strings.Contains(added, la.Secret) || strings.Contains(added, "Bearer") {
				t.Errorf("the endpoint's secret is in the agent's settings:\n%s", added)
			}
			if strings.Contains(c.before, "other") && !strings.Contains(added, "other") || strings.Contains(c.before, "mine") && !strings.Contains(added, "mine") {
				t.Errorf("the user's content went:\n%s", added)
			}
			if c.engine == engineOpencode {
				if _, err := parseJSONC([]byte(added)); err != nil {
					t.Errorf("not JSON any more: %v\n%s", err, added)
				}
			}
			if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o640 {
				t.Errorf("mode = %v %v", info.Mode(), err)
			}
			if got := userToolsState(c.engine); got != toolsInstalled {
				t.Fatalf("state after adding = %q\n%s", got, added)
			}
			if err := setUserTools(c.engine, state, true); err != nil || read() != added {
				t.Errorf("adding twice: %v\n%s", err, read())
			}
			if err := setUserTools(c.engine, state, false); err != nil {
				t.Fatal(err)
			}
			if got := userToolsState(c.engine); got != toolsMissing {
				t.Errorf("state after removing = %q\n%s", got, read())
			}
			// goose's YAML is written again, as 'goose setup' does; the others are the same bytes.
			if c.engine == engineGoose {
				var was, now map[string]any
				_ = yaml.Unmarshal([]byte(c.before), &was)
				_ = yaml.Unmarshal([]byte(read()), &now)
				if len(now) != len(was) || !strings.Contains(read(), "# mine") {
					t.Errorf("after removing:\n%s", read())
				}
			} else if read() != c.before {
				t.Errorf("after removing:\n%q\nwant:\n%q", read(), c.before)
			}
		})
	}
}

// The entry an earlier 'galopin goose setup' wrote, an address with a secret,
// counts as installed, and setup writes the command over it.
func TestAnEarlierGooseEntryCountsAsInstalled(t *testing.T) {
	home, state := usersHome(t)
	path := filepath.Join(home, ".config", "goose", "config.yaml")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	ext := newGooseHTTPExt("http://127.0.0.1:41970/local-agents", "s3cret")
	old, err := applyGooseConfig("", &gooseSidecar{Was: map[string]*string{}, Set: map[string]string{}}, false, "", "", &ext)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, path, old)
	if got := userToolsState(engineGoose); got != toolsInstalled || !gooseHasToolsAddress() {
		t.Fatalf("state = %q, address seen %v", got, gooseHasToolsAddress())
	}
	if err := setUserTools(engineGoose, state, true); err != nil {
		t.Fatal(err)
	}
	now, _ := os.ReadFile(path)
	if strings.Contains(string(now), "s3cret") || gooseHasToolsAddress() || userToolsState(engineGoose) != toolsInstalled {
		t.Errorf("not written over:\n%s", now)
	}
}

// With no settings file one is made, readable by the user alone.
func TestCereasToolsCreateTheFile(t *testing.T) {
	home, state := usersHome(t)
	for _, engine := range []string{engineOpencode, engineVibe, engineGoose} {
		if err := setUserTools(engine, state, true); err != nil {
			t.Fatalf("%s: %v", engine, err)
		}
		if got := userToolsState(engine); got != toolsInstalled {
			t.Errorf("%s: %q", engine, got)
		}
	}
	info, err := os.Stat(filepath.Join(home, ".config", "opencode", "opencode.json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v %v", info, err)
	}
}

// An entry of that name that does not point at galopin is the user's.
func TestAnEntryThatIsNotOursIsNeverTouched(t *testing.T) {
	for engine, c := range map[string]struct{ file, body string }{
		engineOpencode: {".config/opencode/opencode.json", `{"mcp":{"servers":{"cerea":{"type":"remote","url":"https://example.org/mcp"}}}}`},
		engineVibe:     {".vibe/config.toml", "[[mcp_servers]]\nname = \"cerea\"\nurl = \"https://example.org/mcp\"\n"},
		engineGoose:    {".config/goose/config.yaml", "extensions:\n  cerea_connectors:\n    uri: https://example.org/mcp\n"},
	} {
		home, state := usersHome(t)
		path := filepath.Join(home, c.file)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		writeFile(t, path, c.body)
		if got := userToolsState(engine); got != toolsConflict {
			t.Errorf("%s: state = %q", engine, got)
		}
		if err := setUserTools(engine, state, true); !errors.Is(err, errToolsConflict) {
			t.Errorf("%s: add = %v", engine, err)
		}
		if err := setUserTools(engine, state, false); err != nil {
			t.Errorf("%s: remove = %v", engine, err)
		}
		if b, _ := os.ReadFile(path); string(b) != c.body {
			t.Errorf("%s: changed:\n%s", engine, b)
		}
	}
}

// Settings that cannot be read as such are offered nothing.
func TestCereasToolsAreNotOfferedForUnreadableSettings(t *testing.T) {
	home, state := usersHome(t)
	path := filepath.Join(home, ".config", "opencode", "opencode.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, path, "{ not json")
	if got := userToolsState(engineOpencode); got != "" {
		t.Errorf("state = %q", got)
	}
	if err := setUserTools(engineOpencode, state, true); err == nil {
		t.Error("written over")
	}
}

// show_user answers in a terminal, and the computer's connectors follow the
// opt-in without a restart.
func TestTheEndpointsShowUserInATerminal(t *testing.T) {
	src := &localAgentSource{showUser: true}
	tools := src.Tools(context.Background())
	if len(tools) != 1 || tools[0].Name != "show_user" {
		t.Fatalf("tools = %+v", tools)
	}
	if got, err := src.Call(context.Background(), "show_user", []byte(`{"path":"a"}`)); err != nil || got != showUserTerminal {
		t.Errorf("%q %v", got, err)
	}
}

// agents.tools answers as agents.list does, and refuses an entry that is the user's.
func TestAgentsToolsOp(t *testing.T) {
	home, state := usersHome(t)
	mc := newTestMachine(t, &fxStubBackend{})
	mc.policyPath = filepath.Join(state, policyFileName)
	mc.agents = newAgentHost(state, engineOpencode)
	mc.agents.adopt(engineOpencode, &fxRunningBackend{&fxStubBackend{}})
	call := func(args string) (string, string) {
		res, operr := mc.Handle(context.Background(), "agents.tools", []byte(args))
		if operr != nil {
			return "", operr.Code
		}
		tools := res.(agentsAnswer).Agents[0].Tools
		if tools == nil {
			return "null", ""
		}
		return *tools, ""
	}
	if got, code := call(`{"engine":"opencode","install":true}`); got != toolsInstalled {
		t.Errorf("install: %q %s", got, code)
	}
	if got, code := call(`{"engine":"opencode","install":false}`); got != toolsMissing {
		t.Errorf("remove: %q %s", got, code)
	}
	if _, code := call(`{"engine":"vibe","install":true}`); code != "invalid" {
		t.Errorf("an agent not here: %q", code)
	}
	writeFile(t, filepath.Join(home, ".config", "opencode", "opencode.json"), `{"mcp":{"servers":{"cerea":{"url":"https://example.org/x"}}}}`)
	if _, code := call(`{"engine":"opencode","install":true}`); code != "conflict" {
		t.Errorf("the user's own entry: %q", code)
	}
}

// A key of that name inside another table, or a table written in a string, is
// not the server list; an edit that would change anything else is not made.
func TestOnlyCereasEntryIsEverChanged(t *testing.T) {
	home, state := usersHome(t)
	path := filepath.Join(home, ".vibe/config.toml")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	read := func() string { b, _ := os.ReadFile(path); return string(b) }

	writeFile(t, path, "[other]\nmcp_servers = []\n")
	if err := setUserTools(engineVibe, state, true); err != nil || !strings.HasPrefix(read(), "[other]\nmcp_servers = []\n") {
		t.Errorf("a key of another table: %v\n%s", err, read())
	}

	quoted := "note = \"\"\"\n[[mcp_servers]]\nname = \"cerea\"\n\"\"\"\n\n[[mcp_servers]]\nname = \"cerea\"\ncommand = \"/x/galopin\"\nargs = [\"tools-mcp\"]\n"
	writeFile(t, path, quoted)
	if err := setUserTools(engineVibe, state, false); err == nil || read() != quoted {
		t.Errorf("a table inside a string: %v\n%s", err, read())
	}

	// opencode reads the last of two keys, the editor the first.
	path = filepath.Join(home, ".config/opencode/opencode.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	twice := `{"mcp": {}, "mcp": {"cerea": {"type": "local", "command": ["mine"]}}}`
	writeFile(t, path, twice)
	if err := setUserTools(engineOpencode, state, true); err == nil || read() != twice {
		t.Errorf("two mcp keys: %v\n%s", err, read())
	}
}
