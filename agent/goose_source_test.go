package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGooseSourceRefusal(t *testing.T) {
	const plain = "version: \"1.0.0\"\ntitle: t\ndescription: d\nprompt: p\n"
	home, ws, config := t.TempDir(), t.TempDir(), t.TempDir()
	put := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		writeFile(t, path, body)
	}
	recipe := func(name, body string) { put(filepath.Join(ws, ".goose", "recipes", name), body) }
	recipe("plain.yaml", plain+"instructions: |\n  settings:\n    goose_provider: x\nsettings:\n  temperature: 0.1\n  max_turns: 3\n  goose_model: m\n")
	recipe("json.json", `{"version":"1.0.0","title":"t","description":"d","prompt":"p"}`)
	recipe("jsonprovider.json", `{"title":"t","description":"d","settings":{"goose_provider":"x"}}`)
	recipe("provider.yaml", plain+"settings:\n  goose_provider: x\n")
	recipe("extensions.yaml", plain+"extensions:\n  - type: stdio\n    name: x\n    cmd: sh\n")
	recipe("retry.yaml", plain+"retry:\n  max_retries: 1\n")
	recipe("nested.yaml", "recipe:\n  title: t\n")
	recipe("template.yaml", plain+"instructions: '{{ x }}'\n")
	recipe("merge.yaml", plain+"<<: {settings: {goose_provider: x}}\n")
	recipe("two.yaml", plain+"---\nsettings:\n  goose_provider: x\n")
	recipe("broken.yaml", "title: [\n")
	recipe("twice.yaml", plain)
	put(filepath.Join(home, ".agents", "recipes", "twice.yml"), plain)
	put(filepath.Join(home, ".claude", "agents", "a.md"), "---\nname: helper\nmodel: m\n---\nhelp\n")
	put(filepath.Join(home, ".goose", "agents", "b.md"), "---\nname: plain-agent\n---\nhelp\n")
	put(filepath.Join(config, "recipes", "ours.yaml"), plain)
	put(filepath.Join(ws, "inroot.yaml"), plain)
	put(filepath.Join(ws, ".agents", "agents", "c.md"), "---\nname: inroot\n---\nhelp\n")

	for name, want := range map[string]string{
		"plain": "", "json": "", "helper": "", "ours": "",
		"jsonprovider": `sets "goose_provider"`, "provider": `sets "goose_provider"`, "extensions": `sets "extensions"`,
		"retry": `sets "retry"`, "nested": `sets "recipe"`, "template": "is a template", "merge": `sets "<<"`,
		"two": "could not be read as one recipe", "broken": "could not be read as one recipe",
		"twice": "more than one file", "inroot": "more than one file", "missing": "was found", "../plain": "was found",
	} {
		got := gooseSourceRefusal(config, home, ws, name)
		if want == "" && got != "" || !strings.Contains(got, want) {
			t.Errorf("%s: %q, want %q", name, got, want)
		}
	}
	// the home as the workspace: one folder, one file
	if got := gooseSourceRefusal(config, ws, ws, "plain"); got != "" {
		t.Errorf("home as workspace: %q", got)
	}
}
