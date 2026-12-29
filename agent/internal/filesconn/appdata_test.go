package filesconn

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const appText = "settings-of-another-app"

// appRig shares the folders of roots, with data as the app data folder.
func appRig(t *testing.T, data string, roots ...string) *rig {
	t.Helper()
	r := &rig{t: t}
	for _, p := range roots {
		r.roots = append(r.roots, Root{Path: p, Write: true, Kind: KindFolder})
	}
	srv := New(Options{Source: func() []Root { return r.roots }, AppData: []string{data}})
	cs, err := srv.Connect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	r.cs = cs
	return r
}

// appHome is a home folder with a notes file, and app data holding one app's
// settings and a synced folder.
func appHome(t *testing.T) (dir, data, synced string) {
	t.Helper()
	dir = home(t)
	data = filepath.Join(dir, "Library")
	synced = filepath.Join(data, "Mobile Documents")
	write(t, filepath.Join(dir, "notes.txt"), "mine")
	write(t, filepath.Join(data, "Preferences", "app.plist"), appText)
	write(t, filepath.Join(synced, "doc.txt"), "synced")
	return dir, data, synced
}

func TestAppDataIsLeftOutOfASharedHome(t *testing.T) {
	dir, data, synced := appHome(t)
	r := appRig(t, data, dir)
	file := filepath.Join(data, "Preferences", "app.plist")
	paths := []string{data, synced}
	if err := os.Symlink(data, filepath.Join(dir, "shortcut")); err == nil {
		paths = append(paths, filepath.Join(dir, "shortcut"))
		r.fails("read_text_file", map[string]any{"path": filepath.Join(dir, "shortcut", "Preferences", "app.plist")}, "not found")
	}
	for _, p := range paths {
		r.fails("list_directory", map[string]any{"path": p}, "not found")
		r.fails("directory_tree", map[string]any{"path": p}, "not found")
		r.fails("search_files", map[string]any{"path": p, "pattern": "*"}, "not found")
	}
	for tool, args := range map[string]map[string]any{
		"get_file_info":    {"path": file},
		"read_text_file":   {"path": file},
		"write_file":       {"path": filepath.Join(data, "new.txt"), "content": "x"},
		"edit_file":        {"path": file, "old": "settings", "new": "x"},
		"create_directory": {"path": filepath.Join(data, "new")},
		"move_file":        {"source": file, "destination": filepath.Join(dir, "taken")},
	} {
		r.fails(tool, args, "not found")
	}
	r.fails("move_file", map[string]any{"source": filepath.Join(dir, "notes.txt"), "destination": filepath.Join(data, "notes.txt")}, "not found")
	r.fails("move_file", map[string]any{"source": data, "destination": data + "-moved"}, "not found")
	for tool, args := range map[string]map[string]any{
		"list_directory": {"path": dir},
		"directory_tree": {"path": dir, "depth": 6},
		"search_files":   {"path": dir, "pattern": "*"},
	} {
		out := r.ok(tool, args)
		if !strings.Contains(out, "notes.txt") || strings.Contains(out, "Library") || strings.Contains(out, "app.plist") || strings.Contains(out, "shortcut") {
			t.Fatalf("%s: %s", tool, out)
		}
	}
	if out := r.ok("search_files", map[string]any{"path": dir, "text": appText}); out != "No matches." {
		t.Fatalf("search: %s", out)
	}
}

func TestASharedFolderInsideAppDataWorks(t *testing.T) {
	for _, withHome := range []bool{false, true} {
		dir, data, synced := appHome(t)
		roots := []string{synced}
		if withHome {
			roots = append(roots, dir)
		}
		r := appRig(t, data, roots...)
		if out := r.ok("list_directory", nil); !strings.Contains(out, synced) {
			t.Fatalf("roots: %s", out)
		}
		doc := filepath.Join(synced, "doc.txt")
		for tool, args := range map[string]map[string]any{
			"list_directory": {"path": synced},
			"directory_tree": {"path": synced},
			"search_files":   {"path": synced, "pattern": "*"},
		} {
			if out := r.ok(tool, args); !strings.Contains(out, "doc.txt") {
				t.Fatalf("%s: %s", tool, out)
			}
		}
		r.ok("read_text_file", map[string]any{"path": doc})
		r.ok("edit_file", map[string]any{"path": doc, "old": "synced", "new": "edited"})
		r.ok("write_file", map[string]any{"path": filepath.Join(synced, "new.txt"), "content": "x"})
		r.ok("move_file", map[string]any{"source": doc, "destination": filepath.Join(synced, "moved.txt")})
		// The rest of the app data stays out.
		other := filepath.Join(data, "Preferences", "app.plist")
		want := "not inside a shared folder"
		if withHome {
			want = "not found"
		}
		r.fails("read_text_file", map[string]any{"path": other}, want)
	}
}

func TestAppDataSharedItselfWorks(t *testing.T) {
	_, data, _ := appHome(t)
	r := appRig(t, data, data)
	if out := r.ok("read_text_file", map[string]any{"path": filepath.Join(data, "Preferences", "app.plist")}); !strings.Contains(out, appText) {
		t.Fatal(out)
	}
}

// A folder shared through a link that leads into the app data lies inside it.
func TestALinkedSharedFolderInsideAppDataWorks(t *testing.T) {
	dir, data, synced := appHome(t)
	link := filepath.Join(dir, "cloud")
	if err := os.Symlink(synced, link); err != nil {
		t.Skip(err)
	}
	r := appRig(t, data, link, dir)
	r.ok("read_text_file", map[string]any{"path": filepath.Join(link, "doc.txt")})
}
