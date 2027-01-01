package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"galopin/internal/decide"
	"galopin/internal/files"
	"galopin/internal/permrules"
	"galopin/internal/policy"
)

const ownMarker = "zz-own-marker"

// homeWorkspace is a machine whose workspace is the home folder, which holds galopin's
// config folder, with "alias" a link to it and "link.json" a link to one of its files.
func homeWorkspace(t *testing.T) (mc *machine, wsID, home string) {
	t.Helper()
	mc, wsID, home, _ = transferMachine(t, policy.Default(), newFakeTransferCerea(t))
	t.Setenv("HOME", home)
	state := filepath.Join(home, ".config", "galopin")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{filepath.Join(state, "credentials.json"), filepath.Join(home, "notes.txt")} {
		if err := os.WriteFile(p, []byte(ownMarker+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	mc.ownPaths = ownPaths(state, filepath.Join(state, "credentials.json"), filepath.Join(state, "mcp.json"))
	mc.protected = decide.NewProtected(home, state)
	if runtime.GOOS != "windows" {
		for name, to := range map[string]string{"alias": ".config/galopin", "link.json": ".config/galopin/credentials.json"} {
			if err := os.Symlink(to, filepath.Join(home, name)); err != nil {
				t.Fatal(err)
			}
		}
	}
	return mc, wsID, home
}

var ownNames = []string{".config/galopin/credentials.json", "alias/credentials.json", "link.json"}

func handleJSON(t *testing.T, mc *machine, op string, args map[string]any) (string, string) {
	t.Helper()
	res, operr := mc.Handle(context.Background(), op, mustJSONArgs(t, args))
	if operr != nil {
		return "", operr.Code
	}
	b, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	return string(b), ""
}

func TestEveryFileOpRefusesGalopinsOwnFiles(t *testing.T) {
	mc, wsID, home := homeWorkspace(t)
	rev := "x"
	for _, name := range ownNames {
		for op, args := range map[string]map[string]any{
			"files.stat":     {},
			"files.read":     {},
			"files.download": {},
			"files.write":    {"content": "x", "encoding": "utf-8", "baseRevision": rev},
			"files.delete":   {"baseRevision": rev},
		} {
			args["workspaceId"], args["path"] = wsID, name
			if _, code := handleJSON(t, mc, op, args); code != "forbidden" {
				t.Errorf("%s %s = %q, want forbidden", op, name, code)
			}
		}
	}
	for _, dir := range []string{".config/galopin", "alias"} {
		if _, code := handleJSON(t, mc, "files.zip.begin", map[string]any{"workspaceId": wsID, "path": dir}); code != "forbidden" {
			t.Errorf("zip %s = %q, want forbidden", dir, code)
		}
		if _, code := handleJSON(t, mc, "files.upload.begin", uploadArgs(wsID, dir, "new.json")); code != "forbidden" {
			t.Errorf("upload into %s = %q, want forbidden", dir, code)
		}
	}
	assertAbsent(t, filepath.Join(home, ".config", "galopin", "new.json"))
	// An ordinary file is served as before, and a listing still shows the names.
	if _, code := handleJSON(t, mc, "files.read", map[string]any{"workspaceId": wsID, "path": "notes.txt"}); code != "" {
		t.Errorf("read notes.txt = %q", code)
	}
	list, code := handleJSON(t, mc, "files.list", map[string]any{"workspaceId": wsID, "path": ".config/galopin"})
	if code != "" || !strings.Contains(list, "credentials.json") || !strings.Contains(list, `"redacted":true`) {
		t.Errorf("list = %s %q, want the name, marked", list, code)
	}
}

func TestZipFindAndGrepSkipGalopinsOwnFiles(t *testing.T) {
	mc, wsID, _ := homeWorkspace(t)
	found, code := handleJSON(t, mc, "files.find", map[string]any{"workspaceId": wsID, "query": "json"})
	if code != "" || strings.Contains(found, "credentials") {
		t.Errorf("find = %s %q, want no file of galopin's", found, code)
	}
	grep, code := handleJSON(t, mc, "files.grep", map[string]any{"workspaceId": wsID, "pattern": ownMarker})
	if code != "" || strings.Contains(grep, "credentials") || !strings.Contains(grep, "notes.txt") {
		t.Errorf("grep = %s %q, want notes.txt alone", grep, code)
	}
	info, err := mc.files.ZipBegin(mustWorkspace(t, mc, wsID), ".")
	if err != nil {
		t.Fatal(err)
	}
	var whole []byte
	for {
		chunk, err := mc.files.ZipRead(info.ID, 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := base64.StdEncoding.DecodeString(chunk.Content)
		whole = append(whole, b...)
		if chunk.EOF {
			break
		}
	}
	z, err := zip.NewReader(bytes.NewReader(whole), int64(len(whole)))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, f := range z.File {
		if strings.HasSuffix(f.Name, "SKIPPED.txt") {
			continue
		}
		r, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(r)
		r.Close()
		if strings.Contains(string(body), ownMarker) {
			names = append(names, filepath.Base(f.Name))
		}
	}
	if !slices.Equal(names, []string{"notes.txt"}) {
		t.Errorf("zipped files holding the marker = %v, want notes.txt alone", names)
	}
}

func TestGitOpsRefuseGalopinsOwnFiles(t *testing.T) {
	mc, wsID, home := homeWorkspace(t)
	for _, args := range [][]string{{"init", "-q"}, {"add", "-f", ".config/galopin/credentials.json", "notes.txt"}} {
		if out, err := exec.Command("git", append([]string{"-C", home}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	for _, name := range ownNames {
		for _, staged := range []bool{false, true} {
			if _, code := handleJSON(t, mc, "git.diff", map[string]any{"workspaceId": wsID, "path": name, "staged": staged}); code != "forbidden" {
				t.Errorf("git.diff %s staged=%v = %q, want forbidden", name, staged, code)
			}
		}
	}
	if err := os.WriteFile(filepath.Join(home, ".config", "galopin", "credentials.json"), []byte("changed"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, code := handleJSON(t, mc, "git.stage", map[string]any{"workspaceId": wsID, "paths": []string{".config"}}); code != "forbidden" {
		t.Errorf("git.stage .config = %q, want forbidden", code)
	}

	// Status offers none of them for staging, so staging everything it lists works.
	if err := os.WriteFile(filepath.Join(home, "notes.txt"), []byte("edited\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	status, code := handleJSON(t, mc, "git.status", map[string]any{"workspaceId": wsID})
	if code != "" {
		t.Fatalf("git.status = %q", code)
	}
	var st files.GitStatusResult
	if err := json.Unmarshal([]byte(status), &st); err != nil {
		t.Fatal(err)
	}
	// What the panel's "Stage all" names: the entries with work tree changes.
	var listed []string
	for _, e := range st.Entries {
		if e.Y != "." {
			listed = append(listed, e.Path)
		}
	}
	if !slices.Contains(listed, "notes.txt") || slices.ContainsFunc(listed, func(p string) bool {
		return strings.Contains(p, "credentials.json") || p == "link.json" || p == "alias"
	}) {
		t.Errorf("git.status lists %v", listed)
	}
	if _, code := handleJSON(t, mc, "git.stage", map[string]any{"workspaceId": wsID, "paths": listed}); code != "" {
		t.Errorf("stage all = %q", code)
	}

	// One staged from a terminal is listed as staged, with nothing to stage, and
	// can be taken out again.
	after, code := handleJSON(t, mc, "git.status", map[string]any{"workspaceId": wsID})
	if code != "" {
		t.Fatalf("git.status = %q", code)
	}
	st = files.GitStatusResult{}
	if err := json.Unmarshal([]byte(after), &st); err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(st.Entries, func(e files.StatusEntry) bool { return e.Path == ".config/galopin/credentials.json" })
	if i < 0 || st.Entries[i].X != "A" || st.Entries[i].Y != "." {
		t.Errorf("staged own file listed as %+v", st.Entries)
	}
	if err := os.WriteFile(filepath.Join(home, ".config", "galopin", "credentials.json"), []byte(ownMarker+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, code := handleJSON(t, mc, "git.unstage", map[string]any{"workspaceId": wsID, "paths": []string{".config/galopin/credentials.json"}}); code != "" {
		t.Errorf("unstage own file = %q", code)
	}
	out, err := exec.Command("git", "-C", home, "ls-files", "--cached", ".config/galopin/credentials.json").Output()
	if err != nil || len(out) != 0 {
		t.Errorf("still staged: %q %v", out, err)
	}
}

func mustWorkspace(t *testing.T, mc *machine, id string) string {
	t.Helper()
	w, ok := mc.workspaces.Get(id)
	if !ok {
		t.Fatal("no workspace")
	}
	return w.Path
}

// The user's own engine folders are theirs in Files; an agent's side keeps its wider rule,
// and a file that holds a secret galopin issued stays refused.
func TestFilesOpenTheUsersEngineConfigsAndNotGalopinsSecrets(t *testing.T) {
	mc, wsID, home := homeWorkspace(t)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("GOOSE_PATH_ROOT", "")
	state := filepath.Join(home, ".config", "galopin")
	write := func(rel, body string) {
		t.Helper()
		p := filepath.Join(home, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	open := []string{".config/opencode/opencode.json", ".vibe/config.toml", ".config/goose/config.yaml"}
	for _, rel := range open {
		write(rel, "mine\n")
	}
	const provider = ".config/goose/custom_providers/galopin.json"
	write(provider, "shim secret\n")
	write("elsewhere/opencode.json", "shim secret\n")
	mc.ownPaths = append(mc.ownPaths, issuedSecretFiles(&credentials{OpencodeConfig: filepath.Join(home, "elsewhere", "opencode.json")})...)

	for _, rel := range open {
		if _, code := handleJSON(t, mc, "files.read", map[string]any{"workspaceId": wsID, "path": rel}); code != "" {
			t.Errorf("read %s = %q", rel, code)
		}
		base := ownRevision(t, home, rel)
		if _, code := handleJSON(t, mc, "files.write", map[string]any{"workspaceId": wsID, "path": rel, "content": "edited\n", "encoding": "utf-8", "baseRevision": base}); code != "" {
			t.Errorf("write %s = %q", rel, code)
		}
		if !mc.protectedFile(home, filepath.Join(home, filepath.FromSlash(rel))) {
			t.Errorf("%s: the agent's side no longer protects it", rel)
		}
		if _, _, err := mc.modelFiles.OpenRegular(home, rel); err == nil {
			t.Errorf("%s: can be sent to a model", rel)
		}
	}
	refused := []string{".config/galopin/credentials.json", provider, "elsewhere/opencode.json"}
	for _, rel := range refused {
		if _, code := handleJSON(t, mc, "files.read", map[string]any{"workspaceId": wsID, "path": rel}); code != "forbidden" {
			t.Errorf("read %s = %q, want forbidden", rel, code)
		}
		if _, code := handleJSON(t, mc, "files.write", map[string]any{"workspaceId": wsID, "path": rel, "content": "x", "encoding": "utf-8", "baseRevision": "x"}); code != "forbidden" {
			t.Errorf("write %s = %q, want forbidden", rel, code)
		}
	}

	// goose's config.yaml holds the local endpoint's secret once connectors are set up.
	mc.policyPath = filepath.Join(state, policyFileName)
	write(".config/galopin/"+localAgentsFileName, `{"port":1,"secret":"zz-local-secret"}`)
	write(".config/goose/config.yaml", "Authorization: Bearer zz-local-secret\n")
	if _, code := handleJSON(t, mc, "files.read", map[string]any{"workspaceId": wsID, "path": ".config/goose/config.yaml"}); code != "forbidden" {
		t.Errorf("read goose config holding the secret = %q, want forbidden", code)
	}
}

func TestShowChangesAndPushRefuseGalopinsOwnFiles(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	own := filepath.Join(r.root, "state")
	r.mc.ownPaths = []string{own}
	writeSized(t, filepath.Join(own, "credentials.json"), 5)
	if err := os.Symlink(filepath.Join(own, "credentials.json"), filepath.Join(r.root, "link.json")); err != nil {
		t.Fatal(err)
	}
	r.refused("show_user", map[string]any{"path": "state/credentials.json"}, "cannot be shown")
	r.refused("show_user", map[string]any{"path": "link.json"}, "cannot be shown")

	f := newFakeTransferCerea(t)
	mc, wsID, dir, _ := transferMachine(t, policy.Default(), f)
	mc.ownPaths = []string{filepath.Join(dir, "state")}
	writeSized(t, filepath.Join(dir, "state", "credentials.json"), 5)
	if _, operr := mc.Handle(context.Background(), "files.push", pushArgs(wsID, "state/credentials.json", f.ticket, 0)); operr == nil || operr.Code != "forbidden" {
		t.Errorf("push of galopin's own file = %+v, want forbidden", operr)
	}

	changes := newTestMachine(t, &fakeBackend{})
	repo := gitWorkspaceSession(t, changes, "s1")
	changes.ownPaths = []string{filepath.Join(repo, "cache")}
	if err := os.MkdirAll(filepath.Join(repo, "cache"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "cache", "state.json"), []byte("own\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	res := changesFor(t, changes, `{"sessionId":"s1","messageId":"unseen"}`)
	// An uncommitted folder may be listed as one entry, which is not read.
	if file := fileNamed(res, "cache/state.json"); file != nil && file["after"] == "own\n" {
		t.Errorf("change review read galopin's own file: %v", file)
	}
}
