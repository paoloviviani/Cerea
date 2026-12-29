package filesconn

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"galopin/internal/files"
)

// Name is the connector's name in mcp.list; mcp.json may not use it.
const Name = "cerea-files"

// Description is what mcp.list says about the connector.
const Description = "Files in the folders you chose on this computer"

// Keys of a result's _meta, for Cerea's own bookkeeping (PROTOCOL.md §10.8):
// which file a call read or wrote and at which revision, and what a move renamed.
const (
	metaFile  = "cerea/file"
	metaMoved = "cerea/moved"
)

// Limits.
const (
	MaxDocumentBytes = 30 << 20
	MaxImageBytes    = 8 << 20
	maxTextScan      = 4 << 20
	maxTextOut       = 100 << 10
	defaultLines     = 2000
)

// Options wires a Server to its machine.
type Options struct {
	// Source returns the roots to serve now (folder list plus workspaces). It
	// is called on every tool call: a change to the list needs no restart.
	Source func() []Root
	// Signature changes whenever Source's answer may have changed (for the
	// hub's change poll). Optional.
	Signature func() string
	// Deny is the machine's file deny list (policy EffectiveFileDeny).
	Deny []string
	// Audit records one write: the operation, the absolute path, the bytes
	// written and the outcome ("ok" or "error"). Optional.
	Audit func(op, path string, size int, outcome string)
	// Version is reported in the MCP initialize answer.
	Version string
	// Downloads returns the folder the browser engine saves downloads in ("" when
	// there is none). It serves only read_download, which Cerea calls to bring a
	// download into the conversation; the folder is not one of the shared folders
	// and no other tool reaches it. Optional.
	Downloads func() string
	// UndoDir is where the replaced files are kept for 30 days, so that Cerea
	// can undo a replacement (undo_change). Optional: none are kept without it.
	UndoDir string
	// Own are galopin's own folders and files (credentials, configuration):
	// no tool reaches them, whatever is shared. UndoDir is always among them.
	Own []string
	// AppData are the folders where the computer's apps keep their data
	// (~/Library on macOS, ~/AppData on Windows). They are left out of a shared
	// folder that holds them, as Own is; a shared folder that is one, or lies
	// inside it, is served as any other.
	AppData []string
}

// Server is the connector.
type Server struct {
	o    Options
	svc  *files.Service
	undo *undoStore
	// undoing serialises undo_change.
	undoing sync.Mutex
}

// New builds the connector.
func New(o Options) *Server {
	if o.Source == nil {
		o.Source = func() []Root { return nil }
	}
	if o.Version == "" {
		o.Version = "1"
	}
	s := &Server{o: o, svc: files.New(o.Deny)}
	if o.UndoDir != "" {
		s.undo = newUndoStore(o.UndoDir)
	}
	return s
}

// Present reports whether the connector has anything to serve: at least one
// shared folder or workspace (a missing one counts: it is reported, not hidden).
func (s *Server) Present() bool { return len(s.o.Source()) > 0 || s.downloadsDir() != "" }

// downloadsDir is the browser downloads folder, or "" when there is none.
func (s *Server) downloadsDir() string {
	if s.o.Downloads == nil {
		return ""
	}
	return s.o.Downloads()
}

// Signature is a string that changes when the roots change.
func (s *Server) Signature() string {
	if s.o.Signature != nil {
		return s.o.Signature()
	}
	var b strings.Builder
	for _, r := range s.o.Source() {
		fmt.Fprintf(&b, "%s|%v|%v|%s;", r.Path, r.Write, r.Missing, r.Kind)
	}
	fmt.Fprintf(&b, "downloads|%s;", s.downloadsDir())
	return b.String()
}

type tool struct {
	name, desc, schema string
	run                func(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error)
}

func (s *Server) tools() []tool {
	list := s.baseTools()
	if s.downloadsDir() != "" {
		list = append(list, tool{"read_download", "For Cerea only: one piece of a file the browser downloaded (the name; length 0 asks for its size and sha256).",
			`{"type":"object","properties":{"name":{"type":"string"},"offset":{"type":"integer"},"length":{"type":"integer"}},"required":["name"]}`, s.readDownload})
	}
	if s.undo != nil {
		list = append(list, tool{undoTool, "For Cerea only: put back the file one change replaced.",
			`{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}`, s.undoChange})
	}
	return list
}

func (s *Server) baseTools() []tool {
	return []tool{
		{"list_directory", "List a folder with sizes. With no path, list the shared folders.",
			`{"type":"object","properties":{"path":{"type":"string"}}}`, s.listDirectory},
		{"directory_tree", "Show a folder as an indented tree.",
			`{"type":"object","properties":{"path":{"type":"string"},"depth":{"type":"integer"}},"required":["path"]}`, s.directoryTree},
		{"search_files", "Find files by name pattern (glob, like *.docx) and optionally by text inside them.",
			`{"type":"object","properties":{"path":{"type":"string"},"pattern":{"type":"string"},"text":{"type":"string"},"limit":{"type":"integer"}},"required":["path"]}`, s.searchFiles},
		{"get_file_info", "Type, size, modified time and revision of a file or folder.",
			`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`, s.getFileInfo},
		{"read_text_file", "Read a text file: head or tail lines, or offset and limit (lines).",
			`{"type":"object","properties":{"path":{"type":"string"},"head":{"type":"integer"},"tail":{"type":"integer"},"offset":{"type":"integer"},"limit":{"type":"integer"}},"required":["path"]}`, s.readTextFile},
		{"read_document", "Return a Word, Excel, PowerPoint, PDF, OpenDocument or RTF file itself (up to 30 MB).",
			`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`, s.readDocument},
		{"read_image", "Show a PNG, JPEG, GIF or WebP image (up to 8 MB).",
			`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`, s.readImage},
		{"write_file", "Create or replace a file of any type. A file of the chat is passed as content by reference: {\"$file\":\"/mnt/data/<name>\"}. Replacing needs overwrite=true. Only where changes are allowed.",
			`{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"},"encoding":{"type":"string","enum":["utf-8","base64"]},"overwrite":{"type":"boolean"},"revision":{"type":"string"}},"required":["path","content"]}`, s.writeFile},
		{"edit_file", "Replace exact text in a file once (replace_all for every match). Only where changes are allowed.",
			`{"type":"object","properties":{"path":{"type":"string"},"old":{"type":"string"},"new":{"type":"string"},"replace_all":{"type":"boolean"}},"required":["path","old","new"]}`, s.editFile},
		{"create_directory", "Create a folder and any missing parents. Only where changes are allowed.",
			`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}`, s.createDirectory},
		{"move_file", "Move or rename a file or folder; never replaces one. Only where changes are allowed.",
			`{"type":"object","properties":{"source":{"type":"string"},"destination":{"type":"string"}},"required":["source","destination"]}`, s.moveFile},
	}
}

// ToolInfo is one tool as listed, for tests and size checks.
type ToolInfo struct {
	Name, Description, Schema string
}

// Tools lists the tools this connector offers.
func Tools() []ToolInfo {
	var out []ToolInfo
	for _, t := range (&Server{}).tools() {
		out = append(out, ToolInfo{t.name, t.desc, t.schema})
	}
	return out
}

const instructions = "Files in the folders the user shared. Paths are absolute: call list_directory with no path to see the folders. " +
	"Names starting with a dot are never visible. Nothing can be deleted."

func (s *Server) mcpServer() *mcp.Server {
	srv := mcp.NewServer(&mcp.Implementation{Name: Name, Version: s.o.Version}, &mcp.ServerOptions{Instructions: instructions})
	for _, t := range s.tools() {
		t := t
		srv.AddTool(&mcp.Tool{Name: t.name, Description: t.desc, InputSchema: json.RawMessage(t.schema)},
			func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
				args := req.Params.Arguments
				if len(args) == 0 {
					args = json.RawMessage(`{}`)
				}
				res, err := t.run(ctx, args)
				if err != nil {
					return failure(err), nil
				}
				return res, nil
			})
	}
	srv.AddReceivingMiddleware(unlisted)
	return srv
}

// unlisted leaves undo_change out of tools/list: it can be called, by Cerea
// itself, but is never offered to a model.
func unlisted(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
		res, err := next(ctx, method, req)
		if list, ok := res.(*mcp.ListToolsResult); ok && err == nil {
			shown := list.Tools[:0:0]
			for _, t := range list.Tools {
				if t.Name != undoTool {
					shown = append(shown, t)
				}
			}
			list.Tools = shown
		}
		return res, err
	}
}

// Serve runs one MCP session over newline-delimited JSON on in and out until
// the session ends or ctx does.
func (s *Server) Serve(ctx context.Context, in io.ReadCloser, out io.WriteCloser) error {
	return s.mcpServer().Run(ctx, &mcp.IOTransport{Reader: in, Writer: out})
}

// Connect returns an in-memory client session to a fresh server, for tests.
func (s *Server) Connect(ctx context.Context) (*mcp.ClientSession, error) {
	ct, st := mcp.NewInMemoryTransports()
	if _, err := s.mcpServer().Connect(ctx, st, nil); err != nil {
		return nil, err
	}
	return mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, ct, nil)
}

func text(format string, args ...any) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: fmt.Sprintf(format, args...)}}}
}

func failure(err error) *mcp.CallToolResult {
	return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: err.Error()}}}
}

func bad(format string, args ...any) error { return fmt.Errorf(format, args...) }

// resolved is a path inside one root.
type resolved struct {
	root Root
	rel  string // "/"-separated, "." for the root itself
	abs  string
	own  *guard
}

func hiddenSeg(rel string) bool {
	if rel == "." || rel == "" {
		return false
	}
	for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

func notFound(p string) error { return bad("not found: %s", p) }

// errMissing is a shared folder that is not there now (a drive unplugged).
var errMissing = errors.New("folder not found")

func (s *Server) guard() *guard {
	return newGuard(append([]string{s.o.UndoDir}, s.o.Own...))
}

// guardIn is guard for a path in the shared folder at root (realRoot with its
// links resolved): the app data folders that do not cover the folder itself are
// added.
func (s *Server) guardIn(root, realRoot string) *guard {
	paths := append([]string{s.o.UndoDir}, s.o.Own...)
	info, err := os.Stat(realRoot)
	for _, p := range s.o.AppData {
		data := newGuard([]string{p})
		// Spelled inside it but leading above it, the folder still holds it.
		if data.covers(realRoot) || (data.covers(root) && err == nil && !data.within(info)) {
			continue
		}
		paths = append(paths, p)
	}
	return newGuard(paths)
}

// resolve maps an absolute path to its root, applying every rule that is not
// the file layer's own: the root's write flag, dot names (as spelled and as
// resolved through symlinks), and the deny list on both.
func (s *Server) resolve(p string, write bool) (resolved, error) {
	if p == "" || !filepath.IsAbs(p) {
		return resolved{}, bad("the path must be absolute; list_directory with no path shows the shared folders")
	}
	abs := filepath.Clean(p)
	var best *Root
	roots := s.o.Source()
	for i := range roots {
		r := &roots[i]
		if abs == r.Path || strings.HasPrefix(abs, strings.TrimSuffix(r.Path, string(filepath.Separator))+string(filepath.Separator)) {
			if best == nil || len(r.Path) > len(best.Path) {
				best = r
			}
		}
	}
	if best == nil {
		return resolved{}, bad("%s is not inside a shared folder; list_directory with no path shows them", abs)
	}
	root := *best
	if root.Missing {
		return resolved{}, fmt.Errorf("%w: the folder %s was not found (is it connected?)", errMissing, root.Path)
	}
	relOS, err := filepath.Rel(root.Path, abs)
	if err != nil {
		return resolved{}, notFound(abs)
	}
	rel := filepath.ToSlash(relOS)
	if hiddenSeg(rel) {
		return resolved{}, notFound(abs)
	}
	if write && !root.Write {
		return resolved{}, bad("the folder %s does not allow changes", root.Path)
	}
	// Where the path leads once symlinks are followed: the nearest part that
	// exists is resolved and must stay inside the root without a dot name.
	anc := abs
	for anc != root.Path {
		if _, err := os.Lstat(anc); err == nil {
			break
		}
		anc = filepath.Dir(anc)
	}
	realAnc, err1 := filepath.EvalSymlinks(anc)
	realRoot, err2 := filepath.EvalSymlinks(root.Path)
	// Fail closed: a path whose real location cannot be worked out is not shown.
	if err1 != nil || err2 != nil {
		return resolved{}, notFound(abs)
	}
	// galopin's own, and the app data left out of this folder, as spelled or as
	// reached, are not there for any tool.
	own := s.guardIn(root.Path, realRoot)
	if own.reaches(abs) {
		return resolved{}, notFound(abs)
	}
	{
		back, err := filepath.Rel(realRoot, realAnc)
		if err != nil || back == ".." || strings.HasPrefix(back, ".."+string(filepath.Separator)) {
			return resolved{}, bad("%s leaves the shared folder", abs)
		}
		back = filepath.ToSlash(back)
		if hiddenSeg(back) {
			return resolved{}, notFound(abs)
		}
		tail := strings.TrimPrefix(strings.TrimPrefix(filepath.ToSlash(strings.TrimPrefix(abs, anc)), "/"), "./")
		full := back
		if tail != "" {
			if back == "." {
				full = tail
			} else {
				full = back + "/" + tail
			}
		}
		if full != "." && s.svc.Redacted(full) {
			return resolved{}, bad("hidden by this computer's policy: %s", abs)
		}
	}
	if rel != "." && s.svc.Redacted(rel) {
		return resolved{}, bad("hidden by this computer's policy: %s", abs)
	}
	return resolved{root: root, rel: rel, abs: abs, own: own}, nil
}

// OpenShared opens one regular file inside a shared folder for a reader that copies its bytes
// elsewhere on this computer (the browser's upload staging): the same rules as the tools, the
// path must be absolute and inside a shared folder, no dot names, nothing on the deny list, no
// link out of the folder. It returns the open file (the caller closes it), its size and its name.
func (s *Server) OpenShared(p string) (*os.File, int64, string, error) {
	res, err := s.resolve(p, false)
	if err != nil {
		return nil, 0, "", err
	}
	if res.rel == "." {
		return nil, 0, "", bad("%s is a folder, not a file", res.abs)
	}
	f, pr, err := s.svc.OpenRegular(res.root.Path, res.rel)
	if err != nil {
		return nil, 0, "", bad("%s cannot be read: %v", res.abs, err)
	}
	return f, pr.Size, filepath.Base(filepath.FromSlash(res.rel)), nil
}

// shown answers which listed entries of dir may be shown: no dot name, not on
// the deny list, not galopin's own, and a symlink only when it stays inside the
// root and does not lead to any of those.
func (s *Server) shown(dir resolved) func(files.Entry) bool {
	var own []os.FileInfo
	if info, err := os.Stat(dir.abs); err == nil {
		own = dir.own.childrenIn(info)
	}
	return func(e files.Entry) bool {
		if strings.HasPrefix(e.Name, ".") || e.Redacted || s.svc.Redacted(e.Name) {
			return false
		}
		if e.Type == "symlink" {
			if e.Symlink == nil || e.Symlink.Escapes || e.Symlink.Dangling {
				return false
			}
			_, err := s.resolve(filepath.Join(dir.abs, e.Name), false)
			return err == nil
		}
		if len(own) > 0 {
			info, err := os.Lstat(filepath.Join(dir.abs, e.Name))
			if err != nil || slices.ContainsFunc(own, func(o os.FileInfo) bool { return os.SameFile(o, info) }) {
				return false
			}
		}
		return true
	}
}

func humanSize(n int64) string {
	switch {
	case n < 1<<10:
		return fmt.Sprintf("%d B", n)
	case n < 1<<20:
		return fmt.Sprintf("%.1f KB", float64(n)/(1<<10))
	case n < 1<<30:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	}
	return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
}

func decode(args json.RawMessage, into any) error {
	if err := json.Unmarshal(args, into); err != nil {
		return bad("the arguments are not valid: %v", err)
	}
	return nil
}

func (s *Server) listDirectory(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path string `json:"path"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Path == "" {
		own := s.guard()
		// A folder that is galopin's own, or inside it, serves nothing.
		roots := slices.DeleteFunc(slices.Clone(s.o.Source()), func(r Root) bool { return own.covers(r.Path) })
		if len(roots) == 0 {
			return text("No folders are shared."), nil
		}
		var b strings.Builder
		for _, r := range roots {
			note := "read-only"
			switch {
			case r.Missing:
				note = "not found"
			case r.Kind == KindWorkspace:
				note = "workspace, read-only"
			case r.Write:
				note = "changes allowed"
			}
			fmt.Fprintf(&b, "%s  (%s)\n", r.Path, note)
		}
		return text("%s", strings.TrimRight(b.String(), "\n")), nil
	}
	res, err := s.resolve(a.Path, false)
	if err != nil {
		return nil, err
	}
	l, err := s.svc.List(ctx, res.root.Path, res.rel, false)
	if err != nil {
		return nil, err
	}
	var b strings.Builder
	n := 0
	shown := s.shown(res)
	for _, e := range l.Entries {
		if !shown(e) {
			continue
		}
		n++
		switch e.Type {
		case "dir":
			fmt.Fprintf(&b, "[dir]  %s/\n", e.Name)
		case "symlink":
			fmt.Fprintf(&b, "[link] %s\n", e.Name)
		default:
			fmt.Fprintf(&b, "[file] %s  (%s)\n", e.Name, humanSize(e.Size))
		}
	}
	if n == 0 {
		return text("(empty)"), nil
	}
	if l.Truncated {
		b.WriteString("[list cut at 5000 entries]\n")
	}
	return text("%s", strings.TrimRight(b.String(), "\n")), nil
}

func (s *Server) directoryTree(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path  string `json:"path"`
		Depth int    `json:"depth"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Depth <= 0 {
		a.Depth = 2
	}
	if a.Depth > 6 {
		a.Depth = 6
	}
	res, err := s.resolve(a.Path, false)
	if err != nil {
		return nil, err
	}
	const maxLines = 1000
	var b strings.Builder
	lines := 0
	cut := false
	var walk func(d resolved, depth int, indent string)
	walk = func(d resolved, depth int, indent string) {
		l, err := s.svc.List(ctx, d.root.Path, d.rel, false)
		if err != nil {
			return
		}
		shown := s.shown(d)
		for _, e := range l.Entries {
			if ctx.Err() != nil || !shown(e) {
				continue
			}
			if lines >= maxLines {
				cut = true
				return
			}
			lines++
			switch e.Type {
			case "dir":
				fmt.Fprintf(&b, "%s%s/\n", indent, e.Name)
				if depth < a.Depth {
					walk(resolved{root: d.root, rel: childRel(d.rel, e.Name), abs: filepath.Join(d.abs, e.Name), own: d.own}, depth+1, indent+"  ")
				}
			case "symlink":
				fmt.Fprintf(&b, "%s%s@\n", indent, e.Name)
			default:
				fmt.Fprintf(&b, "%s%s\n", indent, e.Name)
			}
		}
	}
	walk(res, 1, "")
	out := strings.TrimRight(b.String(), "\n")
	if out == "" {
		out = "(empty)"
	}
	if cut {
		out += "\n[tree cut at 1000 entries; ask for a deeper folder]"
	}
	return text("%s", out), nil
}

func childRel(dir, name string) string {
	if dir == "." {
		return name
	}
	return dir + "/" + name
}

func (s *Server) getFileInfo(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path string `json:"path"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	res, err := s.resolve(a.Path, false)
	if err != nil {
		return nil, err
	}
	e, err := s.svc.Stat(res.root.Path, res.rel)
	if err != nil {
		return nil, err
	}
	var b strings.Builder
	fmt.Fprintf(&b, "path: %s\ntype: %s\n", res.abs, e.Type)
	if e.Type == "file" {
		fmt.Fprintf(&b, "size: %d bytes (%s)\nrevision: %s\n", e.Size, humanSize(e.Size), e.Revision)
	}
	fmt.Fprintf(&b, "modified: %s\n", e.Mtime)
	access := "read-only"
	if res.root.Write {
		access = "changes allowed"
	}
	fmt.Fprintf(&b, "folder: %s (%s)", res.root.Path, access)
	return text("%s", b.String()), nil
}

func (s *Server) searchFiles(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path    string `json:"path"`
		Pattern string `json:"pattern"`
		Text    string `json:"text"`
		Limit   int    `json:"limit"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Pattern == "" && a.Text == "" {
		return nil, bad("give a name pattern, text to look for, or both")
	}
	if a.Limit <= 0 {
		a.Limit = 50
	}
	if a.Limit > 200 {
		a.Limit = 200
	}
	if a.Pattern != "" {
		if _, err := globMatch(a.Pattern, "x"); err != nil {
			return nil, bad("the pattern is not valid: %v", err)
		}
	}
	res, err := s.resolve(a.Path, false)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	needle := strings.ToLower(a.Text)
	var out []string
	matches, visited, scanned := 0, 0, int64(0)
	truncated := false
	var walk func(d resolved) bool
	walk = func(d resolved) bool {
		l, err := s.svc.List(ctx, d.root.Path, d.rel, false)
		if err != nil {
			return true
		}
		shown := s.shown(d)
		for _, e := range l.Entries {
			if ctx.Err() != nil || visited > 20000 {
				truncated = true
				return false
			}
			if !shown(e) || e.Type == "symlink" || e.Type == "other" {
				continue
			}
			visited++
			child := resolved{root: d.root, rel: childRel(d.rel, e.Name), abs: filepath.Join(d.abs, e.Name), own: d.own}
			if e.Type == "dir" {
				if !walk(child) {
					return false
				}
				continue
			}
			nameOK := a.Pattern == "" || mustMatch(a.Pattern, e.Name)
			if !nameOK {
				continue
			}
			if needle == "" {
				out = append(out, child.abs)
				matches++
			} else if e.Size <= files.MaxGrepFileBytes && scanned < 64<<20 {
				scanned += e.Size
				r, err := s.svc.Read(child.root.Path, child.rel, 0, files.MaxReadLength, "")
				if err != nil || r.Kind != "text" {
					continue
				}
				for i, line := range strings.Split(r.Content, "\n") {
					if strings.Contains(strings.ToLower(line), needle) {
						line = strings.TrimSpace(line)
						if len(line) > 160 {
							line = line[:160] + "…"
						}
						out = append(out, fmt.Sprintf("%s:%d: %s", child.abs, i+1, line))
						matches++
						if matches >= a.Limit {
							break
						}
					}
				}
			}
			if matches >= a.Limit {
				truncated = true
				return false
			}
		}
		return true
	}
	walk(res)
	if len(out) == 0 {
		return text("No matches."), nil
	}
	if truncated {
		out = append(out, "[more may exist: narrow the search]")
	}
	return text("%s", strings.Join(out, "\n")), nil
}

func globMatch(pattern, name string) (bool, error) {
	return filepath.Match(strings.ToLower(pattern), strings.ToLower(name))
}

func mustMatch(pattern, name string) bool {
	ok, _ := globMatch(pattern, name)
	return ok
}

// readAll reads a file up to max bytes in 1 MiB steps through the file layer.
func (s *Server) readText(res resolved, from int64, max int64) (content string, size int64, revision string, eof bool, err error) {
	var b strings.Builder
	off := from
	first := ""
	for off-from < max {
		r, err := s.svc.Read(res.root.Path, res.rel, off, files.MaxReadLength, "")
		if err != nil {
			return "", 0, "", false, err
		}
		if r.Kind != "text" {
			return "", 0, "", false, bad("%s is not a text file; use read_document or read_image", res.abs)
		}
		size, revision = r.Size, r.Revision
		if first == "" {
			first = revision
		}
		b.WriteString(r.Content)
		off += r.Length
		if r.EOF || r.Length == 0 {
			eof = true
			break
		}
	}
	// A file rewritten between two steps, or during the last one, would not be
	// at the revision answered: asked again, it says so.
	again, err := s.svc.Read(res.root.Path, res.rel, 0, 1, "")
	if err != nil {
		return "", 0, "", false, err
	}
	if again.Revision != revision || first != revision {
		return "", 0, "", false, bad("%s changed while it was read: read it again", res.abs)
	}
	return b.String(), size, revision, eof, nil
}

func (s *Server) readTextFile(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path   string `json:"path"`
		Head   int    `json:"head"`
		Tail   int    `json:"tail"`
		Offset int    `json:"offset"`
		Limit  int    `json:"limit"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Head < 0 || a.Tail < 0 || a.Offset < 0 || a.Limit < 0 {
		return nil, bad("head, tail, offset and limit must not be negative")
	}
	if a.Head > 0 && a.Tail > 0 {
		return nil, bad("use head or tail, not both")
	}
	res, err := s.resolve(a.Path, false)
	if err != nil {
		return nil, err
	}
	st, err := s.svc.Stat(res.root.Path, res.rel)
	if err != nil {
		return nil, err
	}
	if st.Type != "file" && st.Type != "symlink" {
		return nil, bad("%s is not a file", res.abs)
	}
	from := int64(0)
	tailMode := a.Tail > 0
	if tailMode && st.Size > files.MaxReadLength {
		from = st.Size - files.MaxReadLength
	}
	content, size, rev, eof, err := s.readText(res, from, maxTextScan)
	if err != nil {
		return nil, err
	}
	if from > 0 { // start at a line boundary
		if i := strings.IndexByte(content, '\n'); i >= 0 {
			content = content[i+1:]
		}
	}
	lines := strings.SplitAfter(content, "\n")
	if n := len(lines); n > 0 && lines[n-1] == "" {
		lines = lines[:n-1]
	}
	total := len(lines)
	first, last := 1, total
	switch {
	case tailMode:
		if a.Tail < len(lines) {
			lines = lines[len(lines)-a.Tail:]
		}
		first = last - len(lines) + 1
	case a.Head > 0:
		if a.Head < len(lines) {
			lines = lines[:a.Head]
		}
		last = len(lines)
	default:
		start := a.Offset
		if start < 1 {
			start = 1
		}
		limit := a.Limit
		if limit == 0 {
			limit = defaultLines
		}
		if start > len(lines) {
			if !eof {
				return nil, bad("%s is larger than can be paged; use search_files or head/tail", res.abs)
			}
			lines = nil
		} else {
			lines = lines[start-1:]
			if limit < len(lines) {
				lines = lines[:limit]
			}
		}
		first, last = start, start+len(lines)-1
	}
	var b strings.Builder
	cut := false
	for i, l := range lines {
		if b.Len()+len(l) > maxTextOut {
			cut = true
			last = first + i - 1
			break
		}
		b.WriteString(l)
	}
	body := b.String()
	if body != "" && !strings.HasSuffix(body, "\n") {
		body += "\n"
	}
	foot := fmt.Sprintf("[lines %d-%d", first, last)
	if first > last {
		foot = "[no lines"
	}
	if cut {
		foot += fmt.Sprintf("; output cut, continue with offset=%d", last+1)
	} else if !tailMode && (!eof || last < total) {
		foot += "; more follows"
	}
	foot += fmt.Sprintf("; %d bytes; revision %s]", size, rev)
	return withFile(text("%s%s", body, foot), res, rev), nil
}

var documentMime = map[string]string{
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".pdf":  "application/pdf",
	".odt":  "application/vnd.oasis.opendocument.text",
	".ods":  "application/vnd.oasis.opendocument.spreadsheet",
	".odp":  "application/vnd.oasis.opendocument.presentation",
	".doc":  "application/msword",
	".xls":  "application/vnd.ms-excel",
	".ppt":  "application/vnd.ms-powerpoint",
	".rtf":  "application/rtf",
}

var imageMime = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
}

// openCapped reads a visible regular file whole, up to max bytes, with the
// revision of the bytes read.
func (s *Server) openCapped(res resolved, max int64, kind string) ([]byte, string, error) {
	body, rev, size, err := s.svc.ReadWhole(res.root.Path, res.rel, max)
	if size > max && errors.Is(err, files.ErrTooLarge) {
		return nil, "", bad("%s is %s: %s are read up to %s", res.abs, humanSize(size), kind, humanSize(max))
	}
	return body, rev, err
}

// withFile says in the result's _meta which file it read or wrote, and at which
// revision.
func withFile(r *mcp.CallToolResult, res resolved, revision string) *mcp.CallToolResult {
	path, _ := throughLink(res)
	r.Meta = mcp.Meta{metaFile: map[string]any{"path": path, "revision": revision}}
	return r
}

// throughLink reports whether a folder of res's path below its shared root is a
// link leading somewhere else, and answers the path without it, spelled under
// the root as the user shared it (res.abs when there is none). The root may
// itself be reached through a link (/tmp on macOS), and a difference in case
// only is the same path. The last name is not followed: a link to a file is not
// written through, and moving a link moves only the link.
func throughLink(res resolved) (string, bool) {
	dir := path.Dir(res.rel)
	if res.rel == "." || dir == "." {
		return res.abs, false
	}
	// A short or differently composed name also differs once resolved, so a
	// link has to be there (a Windows junction shows as irregular).
	link, at := false, res.root.Path
	for _, seg := range strings.Split(dir, "/") {
		at = filepath.Join(at, seg)
		if info, err := os.Lstat(at); err == nil && info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			link = true
		}
	}
	if !link {
		return res.abs, false
	}
	realRoot, err1 := filepath.EvalSymlinks(res.root.Path)
	realDir, err2 := filepath.EvalSymlinks(at)
	if err1 != nil || err2 != nil {
		return res.abs, false
	}
	back, err := filepath.Rel(realRoot, realDir)
	if err != nil || strings.EqualFold(filepath.ToSlash(back), dir) {
		return res.abs, false
	}
	return filepath.Join(res.root.Path, back, filepath.Base(res.abs)), true
}

func (s *Server) readDocument(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path string `json:"path"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	res, err := s.resolve(a.Path, false)
	if err != nil {
		return nil, err
	}
	mime, ok := documentMime[strings.ToLower(filepath.Ext(res.abs))]
	if !ok {
		return nil, bad("read_document reads .docx .xlsx .pptx .pdf .odt .ods .odp .doc .xls .ppt and .rtf; use read_text_file for text")
	}
	body, rev, err := s.openCapped(res, MaxDocumentBytes, "documents")
	if err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(res.abs)}
	if !strings.HasPrefix(u.Path, "/") {
		u.Path = "/" + u.Path
	}
	return withFile(&mcp.CallToolResult{Content: []mcp.Content{&mcp.EmbeddedResource{
		Resource: &mcp.ResourceContents{URI: u.String(), MIMEType: mime, Blob: body},
	}}}, res, rev), nil
}

func (s *Server) readImage(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path string `json:"path"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	res, err := s.resolve(a.Path, false)
	if err != nil {
		return nil, err
	}
	mime, ok := imageMime[strings.ToLower(filepath.Ext(res.abs))]
	if !ok {
		return nil, bad("read_image reads .png .jpg .jpeg .gif and .webp")
	}
	body, rev, err := s.openCapped(res, MaxImageBytes, "images")
	if err != nil {
		return nil, err
	}
	return withFile(&mcp.CallToolResult{Content: []mcp.Content{&mcp.ImageContent{Data: body, MIMEType: mime}}}, res, rev), nil
}

func (s *Server) audit(op, path string, size int, err error) {
	if s.o.Audit == nil {
		return
	}
	outcome := "ok"
	if err != nil {
		outcome = "error"
	}
	s.o.Audit(op, path, size, outcome)
}

func (s *Server) writeFile(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path      string  `json:"path"`
		Content   *string `json:"content"`
		Encoding  string  `json:"encoding"`
		Overwrite bool    `json:"overwrite"`
		Revision  string  `json:"revision"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Content == nil {
		return nil, bad("content is required")
	}
	res, err := s.resolve(a.Path, true)
	if err != nil {
		return nil, err
	}
	body, err := decodeContent(*a.Content, a.Encoding)
	if err != nil {
		s.audit("write_file", res.abs, len(*a.Content), err)
		return nil, err
	}
	var base *string
	switch cur, serr := s.svc.Stat(res.root.Path, res.rel); {
	case serr == nil:
		if cur.Type != "file" {
			err = bad("%s is not a file", res.abs)
		} else if !a.Overwrite {
			err = bad("%s already exists; pass overwrite=true to replace it", res.abs)
		} else if a.Revision != "" {
			base = &a.Revision
		} else if real, linked := throughLink(res); linked {
			// Cerea keeps revisions by path, so under another spelling it sends none.
			err = bad("%s leads through a link to another folder: write to %s instead. Nothing was written", res.abs, real)
		} else {
			base = &cur.Revision
		}
	case errors.Is(serr, files.ErrNotFound):
	default:
		err = serr
	}
	if err != nil {
		s.audit("write_file", res.abs, len(body), err)
		return nil, err
	}
	var kept string
	var tooBig bool
	if base != nil {
		if kept, tooBig, err = s.copyBeforeReplace(res, *base); err != nil {
			s.audit("write_file", res.abs, len(body), err)
			return nil, err
		}
	}
	// The transfer write, for its larger cap; the confinement and the atomic
	// replace are Write's.
	e, werr := s.svc.WriteTransfer(res.root.Path, res.rel, body, base)
	s.audit("write_file", res.abs, len(body), werr)
	if werr != nil {
		if kept != "" {
			s.undo.drop(kept)
		}
		var ce *files.ConflictError
		if errors.As(werr, &ce) {
			return nil, bad("%s changed since it was read (or appeared): read it again before changing it", res.abs)
		}
		return nil, werr
	}
	wrote := withFile(text("Wrote %s (%d bytes; revision %s)", res.abs, e.Size, e.Revision), res, e.Revision)
	s.replaced(wrote, res, kept, tooBig, e.Revision)
	return wrote, nil
}

// decodeContent turns write_file's content into bytes: "utf-8" (the default) is
// the string itself, "base64" is decoded strictly. Both are held to the size a
// document is read up to.
func decodeContent(content, encoding string) ([]byte, error) {
	tooLarge := bad("a file is saved up to %s", humanSize(MaxDocumentBytes))
	var body []byte
	switch encoding {
	case "", "utf-8":
		if len(content) > MaxDocumentBytes {
			return nil, tooLarge
		}
		return []byte(content), nil
	case "base64":
		if base64.StdEncoding.DecodedLen(len(content)) > MaxDocumentBytes+2 {
			return nil, tooLarge
		}
		var err error
		if body, err = base64.StdEncoding.Strict().DecodeString(content); err != nil {
			return nil, bad("content is not valid base64: nothing was written")
		}
	default:
		return nil, bad("encoding must be utf-8 or base64")
	}
	if len(body) > MaxDocumentBytes {
		return nil, tooLarge
	}
	return body, nil
}

func (s *Server) editFile(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path       string  `json:"path"`
		Old        string  `json:"old"`
		New        *string `json:"new"`
		ReplaceAll bool    `json:"replace_all"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Old == "" || a.New == nil {
		return nil, bad("old (not empty) and new are required")
	}
	res, err := s.resolve(a.Path, true)
	if err != nil {
		return nil, err
	}
	r, err := s.svc.Read(res.root.Path, res.rel, 0, files.MaxReadLength, "")
	if err != nil {
		return nil, err
	}
	if r.Kind != "text" || !r.EOF {
		return nil, bad("%s is not a text file of at most %s", res.abs, humanSize(files.MaxReadLength))
	}
	n := strings.Count(r.Content, a.Old)
	switch {
	case n == 0:
		return nil, bad("the text to replace was not found in %s", res.abs)
	case n > 1 && !a.ReplaceAll:
		return nil, bad("the text appears %d times in %s; add context to make it unique, or pass replace_all=true", n, res.abs)
	}
	updated := strings.Replace(r.Content, a.Old, *a.New, -1)
	rev := r.Revision
	kept, tooBig, err := s.copyBeforeReplace(res, rev)
	if err != nil {
		s.audit("edit_file", res.abs, len(updated), err)
		return nil, err
	}
	e, werr := s.svc.Write(res.root.Path, res.rel, []byte(updated), &rev)
	s.audit("edit_file", res.abs, len(updated), werr)
	if werr != nil {
		if kept != "" {
			s.undo.drop(kept)
		}
		var ce *files.ConflictError
		if errors.As(werr, &ce) {
			return nil, bad("%s changed while it was being edited: try again", res.abs)
		}
		return nil, werr
	}
	edited := withFile(text("Edited %s (%d replacement(s); revision %s)", res.abs, n, e.Revision), res, e.Revision)
	// The edit starts from the file as it is now, not as the chat read it: Cerea
	// takes the new revision only if it had this one.
	edited.Meta[metaFile].(map[string]any)["previous"] = rev
	s.replaced(edited, res, kept, tooBig, e.Revision)
	return edited, nil
}

func (s *Server) createDirectory(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Path string `json:"path"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	res, err := s.resolve(a.Path, true)
	if err != nil {
		return nil, err
	}
	merr := s.svc.Mkdir(res.root.Path, res.rel)
	s.audit("create_directory", res.abs, 0, merr)
	if merr != nil {
		return nil, merr
	}
	return text("Folder %s exists", res.abs), nil
}

func (s *Server) moveFile(ctx context.Context, args json.RawMessage) (*mcp.CallToolResult, error) {
	var a struct {
		Source      string `json:"source"`
		Destination string `json:"destination"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	from, err := s.resolve(a.Source, true)
	if err != nil {
		return nil, err
	}
	to, err := s.resolve(a.Destination, true)
	if err != nil {
		return nil, err
	}
	if from.root.Path != to.root.Path {
		return nil, bad("a move stays inside one shared folder")
	}
	if info, err := os.Lstat(from.abs); err == nil && info.IsDir() && from.own.within(info) {
		return nil, bad("%s holds files that are not shared, so it cannot be moved", from.abs)
	}
	merr := s.svc.Move(from.root.Path, from.rel, to.rel)
	s.audit("move_file", to.abs, 0, merr)
	if merr != nil {
		return nil, merr
	}
	moved := text("Moved %s to %s", from.abs, to.abs)
	// Spelled as the files under them were recorded; asked after the move, which
	// leaves the parent folders where they were.
	oldPath, _ := throughLink(from)
	newPath, _ := throughLink(to)
	moved.Meta = mcp.Meta{metaMoved: map[string]any{"from": oldPath, "to": newPath}}
	return moved, nil
}
