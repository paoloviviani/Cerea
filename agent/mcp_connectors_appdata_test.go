package main

import (
	"path/filepath"
	"slices"
	"testing"
)

func TestAppDataDirs(t *testing.T) {
	home := filepath.Join("home", "u")
	for goos, want := range map[string][]string{
		"darwin":  {filepath.Join(home, "Library")},
		"windows": {filepath.Join(home, "AppData")},
		"linux":   nil,
	} {
		if got := appDataDirs(home, goos); !slices.Equal(got, want) {
			t.Errorf("%s: %v, want %v", goos, got, want)
		}
	}
	if got := appDataDirs("", "darwin"); got != nil {
		t.Errorf("no home: %v", got)
	}
}
