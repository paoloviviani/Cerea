package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Vibe's sessions go to the store the user's config names, the source is kept,
// and galopin's config points there only once they are over.
func TestVibeSessionsAreCarriedToTheUsersStore(t *testing.T) {
	user, home := t.TempDir(), t.TempDir()
	t.Setenv("HOME", user)
	t.Setenv("VIBE_HOME", "")
	mkdir := func(p string) {
		if err := os.MkdirAll(p, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	mkdir(filepath.Join(user, ".vibe"))
	theirs := filepath.Join(user, "kept")
	writeFile(t, filepath.Join(user, ".vibe", "config.toml"), "[session_logging]\nsave_dir = \"~/kept\"\n")
	one := filepath.Join(vibeOwnSessions(home), "session_1")
	mkdir(one)
	writeFile(t, filepath.Join(one, "messages.jsonl"), "{}\n")
	config := filepath.Join(home, "config.toml")
	writeFile(t, config, "a = 1\n[tools.bash]\n")
	read := func() string {
		if err := pinVibeSessions(home); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(config)
		return string(b)
	}
	if got := read(); strings.Contains(got, "session_logging") {
		t.Errorf("before the copy:\n%s", got)
	}

	// A store that cannot be written keeps galopin's own in use.
	writeFile(t, theirs, "a file, not a folder")
	if err := carryVibeSessions(home); err == nil {
		t.Fatal("copied into a file")
	}
	if _, err := os.Stat(filepath.Join(one, "messages.jsonl")); err != nil {
		t.Fatalf("the source: %v", err)
	}
	if err := os.Remove(theirs); err != nil {
		t.Fatal(err)
	}

	if err := carryVibeSessions(home); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{filepath.Join(theirs, "session_1", "messages.jsonl"), filepath.Join(vibeOwnSessions(home)+carriedSuffix, "session_1", "messages.jsonl")} {
		if b, err := os.ReadFile(p); err != nil || string(b) != "{}\n" {
			t.Errorf("%s: %q %v", p, b, err)
		}
	}
	want := "a = 1\nsession_logging = { save_dir = " + tomlString(theirs) + " }\n[tools.bash]\n"
	if got := read(); got != want {
		t.Errorf("config:\n%s\nwant:\n%s", got, want)
	}
	if got := read(); got != want {
		t.Errorf("a second time:\n%s", got)
	}
}

// Vibe rewrites its config with a [session_logging] table: the store is named
// inside it, never a second time.
func TestVibeSessionStoreInAWrittenOutTable(t *testing.T) {
	user, home := t.TempDir(), t.TempDir()
	t.Setenv("HOME", user)
	t.Setenv("VIBE_HOME", "")
	config := filepath.Join(home, "config.toml")
	writeFile(t, config, "a = 1\n[session_logging]\nsave_dir = \"/old\"\nenabled = true\n[tools.bash]\n")
	for range 2 {
		if err := pinVibeSessions(home); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	want := "a = 1\n[session_logging]\nsave_dir = " + tomlString(userVibeSessions()) + "\nenabled = true\n[tools.bash]\n"
	if string(got) != want {
		t.Errorf("config:\n%s\nwant:\n%s", got, want)
	}
}

// The store named on one line, as galopin and Vibe may write it, is the user's.
func TestVibeSessionStoreInAnInlineTable(t *testing.T) {
	user := t.TempDir()
	t.Setenv("HOME", user)
	t.Setenv("VIBE_HOME", "")
	if err := os.MkdirAll(filepath.Join(user, ".vibe"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(user, ".vibe", "config.toml"), "session_logging = { enabled = true, save_dir = \"~/kept\" }\n")
	if got := userVibeSessions(); got != filepath.Join(user, "kept") {
		t.Errorf("store = %s", got)
	}
}
