package opencode

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/permrules"
)

func envMap(env []string) map[string]string {
	m := map[string]string{}
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		m[k] = v
	}
	return m
}

func TestLaunchEnvStripsProviderCredentialsAndSelectors(t *testing.T) {
	cfg := Config{Env: []string{
		"PATH=/usr/bin", "HOME=/h",
		"ANTHROPIC_API_KEY=a", "ANTHROPIC_AUTH_TOKEN=a", "OPENAI_API_KEY=o", "OPENROUTER_API_KEY=r",
		"OPENAI_BASE_URL=http://elsewhere", "OPENCODE_PERMISSION={}", "OPENCODE_SERVER_PASSWORD=p",
		"GROQ_API_KEY=g", "AWS_BEARER_TOKEN_BEDROCK=b",
	}, StateDir: t.TempDir(), Permissions: func() permrules.Layers { return permrules.Layers{} }}
	env, err := LaunchEnv(cfg)
	if err != nil {
		t.Fatal(err)
	}
	m := envMap(env)
	for _, k := range LaunchStripped() {
		if _, ok := m[k]; ok {
			t.Errorf("%s survived", k)
		}
	}
	if m["PATH"] != "/usr/bin" || m["HOME"] != "/h" {
		t.Errorf("ordinary variables lost: %v", m)
	}
	if _, ok := m["OPENCODE_SERVER_PASSWORD"]; ok {
		t.Error("server password reached an interactive opencode")
	}
}

// The launched env is the supervised one's, not a copy of it: same
// OPENCODE_CONFIG and OPENCODE_CONFIG_CONTENT, TMPDIR, project switch.
func TestLaunchEnvIsTheSupervisedEnvMinusTheStripped(t *testing.T) {
	dir := t.TempDir()
	conf := filepath.Join(dir, "opencode.json")
	if err := os.WriteFile(conf, []byte(`{"provider":{"pystino":{"models":{"m":{}}}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, project := range []bool{false, true} {
		cfg := Config{
			Env: []string{"PATH=/bin", "ANTHROPIC_API_KEY=a", "OPENCODE_CONFIG_PROJECT_DISABLE=0"}, ConfigPath: conf, TmpDir: filepath.Join(dir, "tmp"), StateDir: dir,
			ProjectConfig: project, Permissions: func() permrules.Layers { return permrules.Layers{} },
		}
		sup, err := childEnv(cfg)
		if err != nil {
			t.Fatal(err)
		}
		got, err := LaunchEnv(cfg)
		if err != nil {
			t.Fatal(err)
		}
		a, b := envMap(sup), envMap(got)
		delete(a, "ANTHROPIC_API_KEY")
		if len(a) != len(b) {
			t.Fatalf("project=%v: supervised %v vs launch %v", project, a, b)
		}
		for k, v := range a {
			if b[k] != v {
				t.Errorf("project=%v: %s differs: %q vs %q", project, k, v, b[k])
			}
		}
		if b["OPENCODE_CONFIG"] != conf || b["TMPDIR"] != filepath.Join(dir, "tmp") {
			t.Errorf("config/tmp not set: %v", b)
		}
		for _, name := range []string{"OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_CONFIG_PROJECT_DISABLE"} {
			// opencode 2 reads the second name first: both must be set when project config is off
			if v, off := b[name]; off == project || (off && v != "1") {
				t.Errorf("project=%v but %s = %q (present=%v)", project, name, v, off)
			}
		}
		if !strings.Contains(b["OPENCODE_CONFIG_CONTENT"], `"permissions"`) {
			t.Errorf("no permission floor: %q", b["OPENCODE_CONFIG_CONTENT"])
		}
		if project && !strings.Contains(b["OPENCODE_CONFIG_CONTENT"], `"model":"pystino/m"`) {
			t.Errorf("project config loaded but the gateway model is not pinned: %q", b["OPENCODE_CONFIG_CONTENT"])
		}
	}
}

func TestLaunchArgs(t *testing.T) {
	for in, want := range map[string]string{
		"":                           "--standalone",
		"-c":                         "--standalone -c",
		"some/dir":                   "--standalone some/dir",
		"-s run":                     "--standalone -s run",
		"run hi":                     "run --standalone hi",
		"--log-level debug run x":    "--log-level debug run --standalone x",
		"session list":               "session list --standalone",
		"mcp list":                   "mcp list --standalone",
		"mcp add x":                  "mcp add x",
		"mcp --print-logs list":      "mcp --print-logs list --standalone",
		"session --log-level x list": "session --log-level x list --standalone",
		"serve":                      "serve",
		"acp":                        "acp",
		"upgrade":                    "upgrade",
		"--standalone run hi":        "--standalone run hi",
		"run --server http://h x":    "run --server http://h x",
		"--server=http://h":          "--server=http://h",
		"run -- --standalone":        "run --standalone -- --standalone",
	} {
		if got := strings.Join(LaunchArgs(Config{}, strings.Fields(in)), " "); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
}
