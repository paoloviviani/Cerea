package main

import (
	"context"
	"encoding/json"
	"errors"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"galopin/internal/backend"
	"galopin/internal/files"
)

// show_user (PROTOCOL.md §6 "Agent tools", ADR 0108 item 2 amendment): the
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
	// maxShowText caps what Cerea renders as a page or document (html, svg,
	// markdown, csv): they are fetched whole into the browser and framed.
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

// showKind is the card kind an extension presents as, and the size cap that
// kind has (0: the download cap).
func showKind(rel string) (kind string, limit int64) {
	switch strings.ToLower(path.Ext(rel)) {
	case ".html", ".htm":
		return "html", maxShowText
	case ".svg":
		return "svg", maxShowText
	case ".md", ".markdown":
		return "markdown", maxShowText
	case ".csv":
		return "csv", maxShowText
	case ".png", ".jpg", ".jpeg", ".gif", ".webp":
		return "image", maxShowImage
	case ".pdf":
		return "pdf", files.MaxDownloadBytes
	}
	return "file", files.MaxDownloadBytes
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
	m, err := decodeObject(call.Args, "the arguments", "path", "title", "note")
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
	kind, limit := showKind(pr.Path)
	if pr.Size > limit {
		return "", refuse("%q is too large to show (%d bytes; the limit for this kind of file is %d bytes)", pr.Path, pr.Size, limit)
	}
	title = cleanLine(title, maxShowTitle)
	if title == "" {
		title = path.Base(pr.Path)
	}
	out := showResult{
		Shown: true,
		Presented: backend.Presented{
			Path: pr.Path, Kind: kind, Title: title, Note: cleanLine(note, maxShowNote),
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
