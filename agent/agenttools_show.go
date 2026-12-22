package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"galopin/internal/backend"
	"galopin/internal/files"
)

// show_user (PROTOCOL.md §6 "Agent tools", ADR 0108 item 2 amendment, ADR 0150): the
// agent presents one file of its workspace to the person: a card in the
// conversation that opens the file beside it (the chat's own artifact card and
// panel). The tool only names the file: Cerea fetches the bytes through
// files.read / files.download when the person looks.
//
// Permission class: none of the card-raising ones. It changes nothing, runs
// nothing and reaches no other session or computer; it points the person's own
// Cerea at a file the person's own file explorer could already open, under the
// same confinement and deny list. So it is never a card, on Plan, Ask, Allow
// and Auto alike, like session_list, schedule_list and connector_list. It
// refuses when the machine's files policy is off (the explorer would be too).
const (
	// maxShowText caps what Cerea renders as a page, document or source file
	// (html, svg, markdown, csv, mermaid, react, code, slides): they are
	// fetched whole into the browser and framed.
	maxShowText = 2 << 20
	// maxShowImage is the raster image cap: files.read serves an image whole
	// up to this size (files.MaxImageBytes).
	maxShowImage = files.MaxImageBytes
	// maxShowTitle / maxShowNote bound what a card prints.
	maxShowTitle = 120
	maxShowNote  = 500
	// showsPerWindow per session within showWindow: the brake on a loop.
	showsPerWindow = 20
	showWindow     = time.Minute
)

// codeExts are the source and plain-text extensions the chat shows as code
// (ADR 0150 item 1). A notebook (.ipynb) is JSON but opens as a file, not code.
var codeExts = map[string]bool{
	".py": true, ".js": true, ".mjs": true, ".ts": true, ".go": true, ".rs": true,
	".java": true, ".kt": true, ".c": true, ".h": true, ".cpp": true, ".hpp": true,
	".cs": true, ".rb": true, ".php": true, ".sh": true, ".bash": true, ".zsh": true,
	".ps1": true, ".sql": true, ".json": true, ".yaml": true, ".yml": true,
	".toml": true, ".ini": true, ".xml": true, ".css": true, ".scss": true,
	".txt": true, ".log": true,
}

// binaryExts never present as text, whatever `as` says: images and PDFs have
// their own kinds, and the rest (Office, archives, notebooks) are downloads.
var binaryExts = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true, ".pdf": true,
	".docx": true, ".xlsx": true, ".pptx": true, ".doc": true, ".xls": true, ".ppt": true,
	".odt": true, ".ods": true, ".odp": true, ".epub": true, ".zip": true, ".gz": true,
	".tar": true, ".tgz": true, ".7z": true, ".rar": true, ".bz2": true, ".xz": true,
	".ipynb": true,
}

// showAs are the kinds `as` may name: the text kinds the extension cannot tell.
var showAs = []string{"slides", "react", "mermaid", "code", "html", "markdown"}

// sniffSize is how much of a file `as` looks at to tell text from binary.
const sniffSize = 8 << 10

// showKind is the kind an extension presents as, and the size cap that kind
// has. Kinds beyond the ones a Cerea older than ADR 0150 knows (mermaid, react,
// code, slides) are views: see showPlan.
func showKind(rel string) (kind string, limit int64) {
	ext := strings.ToLower(path.Ext(rel))
	switch ext {
	case ".html", ".htm":
		return "html", maxShowText
	case ".svg":
		return "svg", maxShowText
	case ".md", ".markdown":
		return "markdown", maxShowText
	case ".csv":
		return "csv", maxShowText
	case ".mmd", ".mermaid":
		return "mermaid", maxShowText
	case ".jsx", ".tsx":
		return "react", maxShowText
	case ".png", ".jpg", ".jpeg", ".gif", ".webp":
		return "image", maxShowImage
	case ".pdf":
		return "pdf", files.MaxDownloadBytes
	}
	if codeExts[ext] {
		return "code", maxShowText
	}
	return "file", files.MaxDownloadBytes
}

// oldKinds are the kinds a Cerea older than ADR 0150 accepts in a presented
// record (its normalizePresented drops any other, and the card with it).
var oldKinds = map[string]bool{
	"html": true, "svg": true, "markdown": true, "csv": true, "image": true, "pdf": true, "file": true,
}

// showPlan is how a shown file presents: the record's Kind (always an old
// one) and View (a newer chat kind, or empty), and the size cap that follows
// the kind the file opens as.
type showPlan struct {
	kind, view string
	limit      int64
	// bySniff: `as` named the kind, so the content must be checked for text.
	bySniff bool
}

// showPlanFor works out how rel presents, with the agent's `as` applied (empty
// `as` is the extension's kind). It needs only the name: the content check
// (looksLikeText) is the caller's.
//
// Wire compatibility: an older Cerea drops a record whose kind it does not
// know, so a file that opens as mermaid, react, code or slides says so in View
// and carries, as Kind, what its extension is when that is an old kind
// (.md as slides is markdown, .html as code is html) and "file" otherwise (.py
// is a file, a download card, to an older Cerea). as html / markdown need no view.
func showPlanFor(rel, as string) (showPlan, error) {
	extKind, extLimit := showKind(rel)
	as = strings.ToLower(strings.TrimSpace(as))
	resolved, limit, bySniff := extKind, extLimit, false
	if as != "" {
		ok := false
		for _, k := range showAs {
			ok = ok || k == as
		}
		if !ok {
			return showPlan{}, refuse("argument \"as\" must be one of %s (got %q)", strings.Join(showAs, ", "), as)
		}
		if binaryExts[strings.ToLower(path.Ext(rel))] {
			return showPlan{}, refuse("%q is not a text file, so it cannot be shown as %s (omit \"as\": images, PDFs and other files show by their own kind)", rel, as)
		}
		resolved, limit, bySniff = as, maxShowText, true
	}
	switch resolved {
	case "mermaid", "react", "code", "slides":
		kind := extKind
		if !oldKinds[kind] {
			kind = "file"
		}
		return showPlan{kind: kind, view: resolved, limit: limit, bySniff: bySniff}, nil
	}
	return showPlan{kind: resolved, limit: limit, bySniff: bySniff}, nil
}

// looksLikeText reports whether the start of a file is text: no NUL byte and
// valid UTF-8 (a rune cut by the end of the chunk is not counted against it).
func looksLikeText(b []byte, more bool) bool {
	if bytes.IndexByte(b, 0) >= 0 {
		return false
	}
	if more {
		for i := 0; i < utf8.UTFMax-1 && len(b) > 0 && !utf8.Valid(b); i++ {
			b = b[:len(b)-1]
		}
	}
	return utf8.Valid(b)
}

// cleanLine trims s, drops control characters and cuts it to n runes.
func cleanLine(s string, n int) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' {
			return -1
		}
		if r == '\n' {
			return ' '
		}
		return r
	}, strings.TrimSpace(s))
	if utf8.RuneCountInString(s) > n {
		s = string([]rune(s)[:n-1]) + "…"
	}
	return s
}

// showResult is the tool's answer: JSON the model reads, and the record the
// backend lifts onto the tool part (backend.LiftPresented) so the card
// survives a reload with the transcript.
type showResult struct {
	Shown bool `json:"shown"`
	backend.Presented
	Message string `json:"message"`
}

// showUser implements show_user.
func (at *agentTools) showUser(_ context.Context, tc *toolCaller, call backend.ToolCall) (string, error) {
	m, err := decodeObject(call.Args, "the arguments", "path", "title", "note", "as")
	if err != nil {
		return "", err
	}
	str := func(key string) (string, error) {
		v, ok := m[key]
		if !ok || string(v) == "null" {
			return "", nil
		}
		var s string
		if json.Unmarshal(v, &s) != nil {
			return "", refuse("argument %q must be a string", key)
		}
		return s, nil
	}
	rawPath, err := str("path")
	if err != nil {
		return "", err
	}
	title, err := str("title")
	if err != nil {
		return "", err
	}
	note, err := str("note")
	if err != nil {
		return "", err
	}
	as, err := str("as")
	if err != nil {
		return "", err
	}
	rawPath = strings.TrimSpace(rawPath)
	if rawPath == "" {
		return "", refuse("path is required: the file in your workspace to show (relative to your working directory, or absolute)")
	}
	if !at.mc.pol.FilesAllowed() {
		return "", refuse("this machine's owner turned the file browser off, so files cannot be shown to the person from here")
	}
	ws, ok := at.mc.workspaces.Get(tc.workspaceID)
	if !ok {
		return "", refuse("this session's workspace is not one galopin knows")
	}

	// The path is resolved against the session's folder, then must lie in the
	// workspace the person's file explorer is rooted at. os.Root (files.Present)
	// then refuses a ".." or symlink that leaves it.
	abs := rawPath
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(tc.dir, abs)
	}
	rel, err := filepath.Rel(filepath.Clean(ws.Path), filepath.Clean(abs))
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", refuse("only a file inside this workspace can be shown (%s)", ws.Path)
	}
	rel = filepath.ToSlash(rel)

	// Everything that can be refused from the arguments alone comes before the
	// rate limit, so a mistake does not spend one of the slots.
	plan, err := showPlanFor(rel, as)
	if err != nil {
		return "", err
	}

	key := "show:" + tc.session.ID
	at.mu.Lock()
	now := at.now()
	at.sendLog[key] = recent(at.sendLog[key], now, showWindow)
	if len(at.sendLog[key]) >= showsPerWindow {
		at.mu.Unlock()
		return "", refuse("show_user rate limit: at most %d files per minute; show the person the ones that matter", showsPerWindow)
	}
	at.sendLog[key] = append(at.sendLog[key], now)
	at.mu.Unlock()

	// A file that holds secrets (.env, .envrc, a credential store, or a link to
	// one) is never shown, by its name, before anything of it is read: the same
	// test the gateway tools apply. The files policy's deny list says the rest.
	if name, secret := at.mc.protected.SecretFile(ws.Path, filepath.Join(ws.Path, filepath.FromSlash(rel))); secret {
		return "", refuse("%q holds secrets (%s), so it cannot be shown", rel, name)
	}

	pr, err := at.mc.files.Present(ws.Path, rel)
	if err != nil {
		switch {
		case errors.Is(err, files.ErrNotFound):
			return "", refuse("there is no file %q in the workspace", rel)
		case errors.Is(err, files.ErrForbidden):
			return "", refuse("%q cannot be shown: it is protected by this machine's policy or leaves the workspace", rel)
		case errors.Is(err, files.ErrInvalid):
			return "", refuse("%q cannot be shown: it is not a regular file inside the workspace", rel)
		}
		return "", refuse("%q cannot be shown: %v", rel, err)
	}
	// A big source or text file, by its extension alone, is a plain download
	// rather than a refusal: only what the browser would have to frame is capped.
	if plan.view == "code" && !plan.bySniff && pr.Size > plan.limit {
		plan = showPlan{kind: "file", limit: files.MaxDownloadBytes}
	}
	if pr.Size > plan.limit {
		return "", refuse("%q is too large to show (%d bytes; the limit for this kind of file is %d bytes)", pr.Path, pr.Size, plan.limit)
	}
	if plan.bySniff {
		f, _, err := at.mc.files.OpenRegular(ws.Path, pr.Path)
		if err != nil {
			return "", refuse("%q cannot be shown: %v", pr.Path, err)
		}
		buf := make([]byte, sniffSize)
		n, err := io.ReadFull(f, buf)
		f.Close()
		if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return "", refuse("%q cannot be shown: it could not be read (%v)", pr.Path, err)
		}
		if !looksLikeText(buf[:n], pr.Size > int64(n)) {
			return "", refuse("%q is not a text file (it has binary content), so it cannot be shown as %s", pr.Path, strings.ToLower(strings.TrimSpace(as)))
		}
	}
	title = cleanLine(title, maxShowTitle)
	if title == "" {
		title = path.Base(pr.Path)
	}
	out := showResult{
		Shown: true,
		Presented: backend.Presented{
			Path: pr.Path, Kind: plan.kind, View: plan.view, Title: title, Note: cleanLine(note, maxShowNote),
			Mime: pr.Mime, Size: pr.Size, Revision: pr.Revision,
		},
		Message: "Shown to the person as a card in their conversation; they open it from there. Do not paste its content again. If you change the file later, call show_user again to show it anew.",
	}
	b, err := json.Marshal(out)
	if err != nil {
		return "", err
	}
	return string(b), nil
}
