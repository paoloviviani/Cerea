package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
	"galopin/internal/policy"
)

// showRig is a machine with one workspace, a session s1 in it, and the tool
// state show_user needs.
func showRig(t *testing.T, mode permrules.Action, pol policy.Policy) (*agentTools, *toolCaller, string) {
	t.Helper()
	mc, _ := treeMachine(t, mode, pol)
	list := mc.workspaces.List(false)
	if len(list) != 1 {
		t.Fatalf("workspaces = %d", len(list))
	}
	at := &agentTools{mc: mc, now: time.Now, sendLog: map[string][]time.Time{}}
	root := list[0].Path
	return at, &toolCaller{dir: root, workspaceID: list[0].ID, session: backend.Session{ID: "s1"}}, root
}

func showCall(args string) backend.ToolCall {
	return backend.ToolCall{Tool: "show_user", SessionID: "s1", CallID: "c1", Args: json.RawMessage(args)}
}

func writeSized(t *testing.T, path string, size int) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Repeat("a", size)), 0o644); err != nil {
		t.Fatal(err)
	}
}

func showRefusedWith(t *testing.T, err error, want string) {
	t.Helper()
	var ref *backend.ToolRefusal
	if !errors.As(err, &ref) {
		t.Fatalf("want a refusal containing %q, got %v", want, err)
	}
	if !strings.Contains(ref.Message, want) {
		t.Fatalf("refusal %q does not contain %q", ref.Message, want)
	}
}

func TestShowUserEachKind(t *testing.T) {
	at, tc, root := showRig(t, permrules.Ask, policy.Default())
	for name, kind := range map[string]string{
		"page.html": "html", "page.HTM": "html", "chart.svg": "svg", "report.md": "markdown", "t.csv": "csv",
		"a.png": "image", "a.jpg": "image", "a.jpeg": "image", "a.gif": "image", "a.webp": "image",
		"doc.pdf": "pdf", "data.bin": "file", "notes.txt": "file", "noext": "file",
	} {
		writeSized(t, filepath.Join(root, "out", name), 10)
		out, err := at.showUser(context.Background(), tc, showCall(`{"path":"out/`+name+`"}`))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		// the answer is the record the backend lifts onto the tool part
		part := backend.Part{Type: backend.PartTool, Tool: "show_user", ToolStatus: backend.ToolCompleted, Output: out}
		backend.LiftPresented(&part)
		p := part.Presented
		if p == nil || p.Kind != kind || p.Path != "out/"+name || p.Size != 10 || p.Revision == "" || p.Title != name {
			t.Errorf("%s: presented %+v (output %s)", name, p, out)
		}
	}
}

func TestShowUserTitleNoteAndAbsolutePath(t *testing.T) {
	at, tc, root := showRig(t, permrules.Allow, policy.Default())
	writeSized(t, filepath.Join(root, "r.html"), 5)
	out, err := at.showUser(context.Background(), tc, showCall(`{"path":"`+filepath.Join(root, "r.html")+`","title":"  The\nreport ","note":"`+strings.Repeat("n", 900)+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	var r struct {
		Title, Note, Path string
	}
	if err := json.Unmarshal([]byte(out), &r); err != nil {
		t.Fatal(err)
	}
	if r.Title != "The report" || r.Path != "r.html" || len([]rune(r.Note)) != maxShowNote {
		t.Errorf("title %q path %q note %d runes", r.Title, r.Path, len([]rune(r.Note)))
	}
}

func TestShowUserNoCardOnAnyMode(t *testing.T) {
	for _, mode := range []permrules.Action{permrules.Deny, permrules.Ask, permrules.Allow} {
		at, tc, root := showRig(t, mode, policy.Default())
		writeSized(t, filepath.Join(root, "p.html"), 5)
		if _, err := at.showUser(context.Background(), tc, showCall(`{"path":"p.html"}`)); err != nil {
			t.Errorf("mode %s: %v", mode, err)
		}
		if n := at.mc.mat.PendingPermissions("s1"); n != 0 {
			t.Errorf("mode %s: %d cards", mode, n)
		}
	}
}

func TestShowUserRefusals(t *testing.T) {
	at, tc, root := showRig(t, permrules.Ask, policy.Default())
	outside := t.TempDir()
	writeSized(t, filepath.Join(outside, "secret.html"), 5)
	writeSized(t, filepath.Join(root, "server.pem"), 5)
	writeSized(t, filepath.Join(root, "id_rsa"), 5)
	writeSized(t, filepath.Join(root, ".git", "config"), 5)
	writeSized(t, filepath.Join(root, "big.html"), maxShowText+1)
	writeSized(t, filepath.Join(root, "big.png"), maxShowImage+1)
	if err := os.MkdirAll(filepath.Join(root, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	// symlinks: one inside the workspace (fine), one out of it (refused),
	// one to a folder that leads out, one to a deny-listed file.
	writeSized(t, filepath.Join(root, "real.html"), 5)
	for link, target := range map[string]string{
		"inside.html":  "real.html",
		"escape.html":  filepath.Join(outside, "secret.html"),
		"outdir":       outside,
		"to-pem.html":  "server.pem",
		"dangling.svg": "nope",
	} {
		if err := os.Symlink(target, filepath.Join(root, link)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := at.showUser(context.Background(), tc, showCall(`{"path":"inside.html"}`)); err != nil {
		t.Errorf("a symlink that stays inside should show: %v", err)
	}
	for name, c := range map[string]struct{ args, want string }{
		"no path":                  {`{}`, "path is required"},
		"empty path":               {`{"path":"  "}`, "path is required"},
		"bad key":                  {`{"path":"a.html","x":1}`, "unsupported key"},
		"not an object":            {`[1]`, "not a JSON object"},
		"path not a string":        {`{"path":3}`, "must be a string"},
		"dotdot":                   {`{"path":"../x.html"}`, "only a file inside this workspace"},
		"dotdot deep":              {`{"path":"a/../../x.html"}`, "only a file inside this workspace"},
		"absolute outside":         {`{"path":"` + filepath.Join(outside, "secret.html") + `"}`, "only a file inside this workspace"},
		"missing":                  {`{"path":"nope.html"}`, "no file"},
		"folder":                   {`{"path":"dir"}`, "not a regular file"},
		"workspace root":           {`{"path":"."}`, "cannot be shown"},
		"symlink escape":           {`{"path":"escape.html"}`, "protected by this machine's policy or leaves the workspace"},
		"symlinked folder":         {`{"path":"outdir/secret.html"}`, "leaves the workspace"},
		"symlink to a denied file": {`{"path":"to-pem.html"}`, "protected"},
		"dangling":                 {`{"path":"dangling.svg"}`, "no file"},
		"deny: pem":                {`{"path":"server.pem"}`, "protected"},
		"deny: id_rsa":             {`{"path":"id_rsa"}`, "protected"},
		"deny: .git":               {`{"path":".git/config"}`, "not a regular file inside the workspace"},
		"html too large":           {`{"path":"big.html"}`, "too large"},
		"image too large":          {`{"path":"big.png"}`, "too large"},
	} {
		_, err := at.showUser(context.Background(), tc, showCall(c.args))
		t.Run(name, func(t *testing.T) { showRefusedWith(t, err, c.want) })
	}
}

func TestShowUserTextLimitIsExact(t *testing.T) {
	at, tc, root := showRig(t, permrules.Ask, policy.Default())
	writeSized(t, filepath.Join(root, "ok.html"), maxShowText)
	if _, err := at.showUser(context.Background(), tc, showCall(`{"path":"ok.html"}`)); err != nil {
		t.Errorf("a page of exactly the limit should show: %v", err)
	}
	// a pdf or other file is a download card: far above the page limit is fine
	writeSized(t, filepath.Join(root, "big.pdf"), maxShowText+1)
	if _, err := at.showUser(context.Background(), tc, showCall(`{"path":"big.pdf"}`)); err != nil {
		t.Errorf("a pdf over the page limit should show as a file card: %v", err)
	}
}

func TestShowUserRefusesWhenFilesPolicyIsOff(t *testing.T) {
	pol := policy.Default()
	pol.Files = policy.FilesOff
	at, tc, root := showRig(t, permrules.Allow, pol)
	writeSized(t, filepath.Join(root, "p.html"), 5)
	_, err := at.showUser(context.Background(), tc, showCall(`{"path":"p.html"}`))
	showRefusedWith(t, err, "file browser off")
}

func TestShowUserRateLimit(t *testing.T) {
	at, tc, root := showRig(t, permrules.Allow, policy.Default())
	writeSized(t, filepath.Join(root, "p.html"), 5)
	for i := 0; i < showsPerWindow; i++ {
		if _, err := at.showUser(context.Background(), tc, showCall(`{"path":"p.html"}`)); err != nil {
			t.Fatalf("call %d: %v", i, err)
		}
	}
	_, err := at.showUser(context.Background(), tc, showCall(`{"path":"p.html"}`))
	showRefusedWith(t, err, "rate limit")
}

func TestShowUserRevisionChangesWithTheFile(t *testing.T) {
	at, tc, root := showRig(t, permrules.Allow, policy.Default())
	p := filepath.Join(root, "p.html")
	writeSized(t, p, 5)
	rev := func() string {
		out, err := at.showUser(context.Background(), tc, showCall(`{"path":"p.html"}`))
		if err != nil {
			t.Fatal(err)
		}
		var r struct{ Revision string }
		_ = json.Unmarshal([]byte(out), &r)
		return r.Revision
	}
	first := rev()
	writeSized(t, p, 50)
	if second := rev(); second == first {
		t.Errorf("revision did not change: %s", first)
	}
}

func TestShowUserIsAnInstalledTool(t *testing.T) {
	found := false
	for _, tl := range mcpTools {
		if tl.Name == "show_user" {
			found = strings.Contains(string(tl.Schema), `"path"`)
		}
	}
	if !found {
		t.Fatal("show_user is not in the MCP tools")
	}
}

func TestLiftPresentedOnlyForACompletedShowUserCall(t *testing.T) {
	out := `{"shown":true,"path":"a.html","kind":"html","size":1,"revision":"r","message":"m"}`
	mk := func(tool string, st backend.ToolStatus, o string) backend.Part {
		p := backend.Part{Type: backend.PartTool, Tool: tool, ToolStatus: st, Output: o}
		backend.LiftPresented(&p)
		return p
	}
	if p := mk("show_user", backend.ToolCompleted, out); p.Presented == nil || p.Presented.Path != "a.html" {
		t.Errorf("completed show_user: %+v", p.Presented)
	}
	for name, p := range map[string]backend.Part{
		"galopin: show user (ACP title)": mk("galopin: show user", backend.ToolCompleted, out),
		"mcp name":                       mk("mcp_galopin_show_user", backend.ToolCompleted, out),
	} {
		if p.Presented == nil {
			t.Errorf("%s: not lifted", name)
		}
	}
	for name, p := range map[string]backend.Part{
		"running":         mk("show_user", backend.ToolRunning, out),
		"another tool":    mk("bash", backend.ToolCompleted, out),
		"a look-alike":    mk("reshow_user", backend.ToolCompleted, out),
		"not shown":       mk("show_user", backend.ToolCompleted, `{"shown":false,"path":"a.html","kind":"html"}`),
		"not json":        mk("show_user", backend.ToolCompleted, "shown"),
		"no path":         mk("show_user", backend.ToolCompleted, `{"shown":true,"kind":"html"}`),
		"error text only": mk("show_user", backend.ToolFailed, "refused"),
	} {
		if p.Presented != nil {
			t.Errorf("%s: lifted %+v", name, p.Presented)
		}
	}
}
