package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"galopin/internal/backend"
	"galopin/internal/decide"
	"galopin/internal/files"
	"galopin/internal/permrules"
)

// transcribe and extract_document: an agent sends one file of its session's
// workspace to the deployment's own gateway (Pystino) and gets text back. Not
// through Cerea: the call is made here with the machine's own gateway credential,
// billing group and usage tag (the shim's, serve.go GatewayDo), so it is metered
// to the user and goes through the gateway's privacy routing exactly like the
// engine's model traffic and the chat's own attachments.
//
//   - transcribe: POST /v1/audio/transcriptions (OpenAI's multipart shape), a
//     model of `kind: transcription` from GET /v1/models?include=transcription.
//   - extract_document: POST /v1/ocr (a data: URI of the file), a model of
//     `kind: ocr` from GET /v1/models?include=ocr. The reader is picked as the
//     chat does (Cerea's extractDocument.ts): this deployment's own local reader
//     first, else the first OCR model the user may use; an Office file or an
//     e-book only goes to a local reader; a PDF whose OCR model fails falls back
//     to the local reader (unless a privacy rule withheld it).
//
// Permission class (ADR 0097, 0107 and its 2026-12-04 Secret rules amendment,
// 0108 item 3): the `tools` class, like a connector's tool (decide.GatewayFileCall).
// The file's content leaves the computer for the deployment's gateway, the same
// destination as every model call (which already carries workspace content), so it
// is no new destination, but it is a metered call that carries a whole file, so
// it follows the session's word: Plan refuses, Ask raises a card naming the file
// and the reader, Allow runs with no card (Allow never asks), Auto runs when its
// map says tools run, a local --deny tools refuses. A file that holds secrets (a
// `.env` file, `.envrc`, a credential store, or a link to one) is refused in every
// mode, Secret rules included: the tools take audio and document types only, so
// such a file is never a legitimate input, and sending a secret off the computer
// is what Secret rules exist to stop. A call whose own arguments carry the value of
// a local secret is a card on Ask and Auto (C73), like connector_call.
const (
	// maxGatewayDocBytes is the document cap: the chat's attachment cap
	// (MAX_ATTACHMENT_BYTES, 30 MB). A data: URI of it is 40 MB of JSON, inside the
	// gateway's 64 MB /v1 body limit.
	maxGatewayDocBytes = 30 << 20
	// maxGatewayAudioBytes is the recording cap: the gateway's own upload cap
	// (GATEWAY_TRANSCRIPTION__MAX_UPLOAD_BYTES, 25 MB by default), which is also what
	// the chat applies to a recording whatever its attachment cap.
	maxGatewayAudioBytes = 25 << 20
	// maxGatewayText bounds the text one call hands the model. opencode cuts any
	// tool's output at 2000 lines or 51200 bytes and spills the rest to a file the
	// model may not read, so the part stays under it with room for the header.
	maxGatewayText = 40 << 10
	// gatewayCallsPerWindow per session within gatewayWindow: the brake on a loop
	// (every call is metered).
	gatewayCallsPerWindow = 10
	gatewayWindow         = time.Minute
	// maxGatewayPages bounds a page selection's size.
	maxGatewayPages = 500
	// gatewayCacheEntries / gatewayCacheBytes / gatewayCacheTTL bound the per-process
	// cache of recent results, which serves a read of the next part of a long text
	// (offset) without a second, billed call.
	gatewayCacheEntries = 16
	gatewayCacheBytes   = 32 << 20
	gatewayCacheTTL     = 30 * time.Minute
	// maxGatewayError bounds the gateway's error body that is read.
	maxGatewayError = 64 << 10
	// maxGatewayAnswer bounds the answer read (a document's markdown).
	maxGatewayAnswer = 64 << 20
)

// gatewayTimeouts are how long one call may take (the chat's 180 s, and the
// gateway's own 300 s for a transcription so that it answers before this gives up);
// variables so tests can shorten them.
var (
	gatewayOcrTimeout        = 180 * time.Second
	gatewayTranscribeTimeout = 300 * time.Second
	gatewayListTimeout       = 20 * time.Second
)

// docMimes are the document types extract_document takes, by extension: Cerea's
// DOCUMENT_MIME_ALLOWLIST plus the images an OCR model reads.
var docMimes = map[string]string{
	".pdf":  "application/pdf",
	".doc":  "application/msword",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xls":  "application/vnd.ms-excel",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".ppt":  "application/vnd.ms-powerpoint",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".odt":  "application/vnd.oasis.opendocument.text",
	".ods":  "application/vnd.oasis.opendocument.spreadsheet",
	".odp":  "application/vnd.oasis.opendocument.presentation",
	".epub": "application/epub+zip",
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".avif": "image/avif",
}

// audioMimes are the recordings transcribe takes, by extension (OpenAI's list,
// which the gateway's providers are written against, plus opus and aac).
var audioMimes = map[string]string{
	".mp3": "audio/mpeg", ".mpga": "audio/mpeg", ".mpeg": "audio/mpeg", ".mp4": "audio/mp4", ".m4a": "audio/mp4",
	".wav": "audio/wav", ".webm": "audio/webm", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg",
	".flac": "audio/flac", ".aac": "audio/aac",
}

func docMime(rel string) (string, bool) {
	m, ok := docMimes[strings.ToLower(path.Ext(rel))]
	return m, ok
}

func audioMime(rel string) (string, bool) {
	m, ok := audioMimes[strings.ToLower(path.Ext(rel))]
	return m, ok
}

// isOcrNative: an OCR model reads page images (a PDF, an image); every other
// document type is an Office-style container that only a local reader reads.
func isOcrNative(mime string) bool {
	return mime == "application/pdf" || strings.HasPrefix(mime, "image/")
}

func isGatewayTool(name string) bool { return name == "transcribe" || name == "extract_document" }

// gatewayModel is one card of GET /v1/models, as far as these tools read it.
type gatewayCard struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Local bool   `json:"local"`
	OCR   *struct {
		PageSelection *bool `json:"page_selection"`
	} `json:"ocr"`
}

// selectsPages: a reader that says it takes no page selection (Eden OCR) reads and
// bills the whole document; absent or null reads as true, as it always has.
func (c gatewayCard) selectsPages() bool {
	return !c.Local && (c.OCR == nil || c.OCR.PageSelection == nil || *c.OCR.PageSelection)
}

// gatewayCached is one result kept for offset reads.
type gatewayCached struct {
	at       time.Time
	text     string
	summary  string // what the header says about the read: "12 pages, read by X"
	revision string
}

type gatewayRequestArgs struct {
	path, model, language, pages string
	offset                       int64
}

func (at *agentTools) gatewayArgs(call backend.ToolCall) (gatewayRequestArgs, error) {
	keys := []string{"path", "model", "offset"}
	if call.Tool == "transcribe" {
		keys = append(keys, "language")
	} else {
		keys = append(keys, "pages")
	}
	m, err := decodeObject(call.Args, "the arguments", keys...)
	if err != nil {
		return gatewayRequestArgs{}, err
	}
	var a gatewayRequestArgs
	for key, dst := range map[string]*string{"path": &a.path, "model": &a.model, "language": &a.language, "pages": &a.pages} {
		v, ok := m[key]
		if !ok || string(v) == "null" {
			continue
		}
		if json.Unmarshal(v, dst) != nil {
			return a, refuse("argument %q must be a string", key)
		}
		*dst = strings.TrimSpace(*dst)
	}
	if v, ok := m["offset"]; ok && string(v) != "null" && string(v) != `""` {
		var f float64
		if json.Unmarshal(v, &f) != nil || f < 0 || f != float64(int64(f)) {
			return a, refuse("offset must be a whole number of bytes, 0 or more (the next_offset an earlier answer gave)")
		}
		a.offset = int64(f)
	}
	if a.path == "" {
		return a, refuse("path is required: the file in your workspace (relative to your working directory, or absolute)")
	}
	return a, nil
}

var languageRe = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$`)

// parsePages reads "1-3,7,10-12" (1-based, inclusive ranges) into sorted unique page
// numbers; "" and "all" are the whole document (nil).
func parsePages(s string) ([]int, error) {
	s = strings.TrimSpace(s)
	if s == "" || strings.EqualFold(s, "all") {
		return nil, nil
	}
	seen := map[int]bool{}
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		lo, hi, isRange := strings.Cut(part, "-")
		a, err1 := strconv.Atoi(strings.TrimSpace(lo))
		b, err2 := a, error(nil)
		if isRange {
			b, err2 = strconv.Atoi(strings.TrimSpace(hi))
		}
		if err1 != nil || err2 != nil || a < 1 || b < a {
			return nil, refuse("pages must look like \"1-3,7,10-12\" (1-based pages, ranges inclusive); %q is not", part)
		}
		if b-a+1 > maxGatewayPages || len(seen)+(b-a+1) > maxGatewayPages {
			return nil, refuse("pages: at most %d pages in one call; ask for a range at a time", maxGatewayPages)
		}
		for p := a; p <= b; p++ {
			seen[p] = true
		}
	}
	out := make([]int, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Ints(out)
	return out, nil
}

// workspaceRel resolves what the agent named against the session's folder and
// requires it to lie in the session's workspace; the files Service then confines
// the open (os.Root), refuses .git and the deny list, also through a link.
func (at *agentTools) workspaceRel(tc *toolCaller, raw, verb string) (rel, abs, root string, err error) {
	ws, ok := at.mc.workspaces.Get(tc.workspaceID)
	if !ok {
		return "", "", "", refuse("this session's workspace is not one galopin knows")
	}
	abs = raw
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(tc.dir, abs)
	}
	abs = filepath.Clean(abs)
	rel, rerr := filepath.Rel(filepath.Clean(ws.Path), abs)
	if rerr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", "", "", refuse("only a file inside this workspace can be %s (%s)", verb, ws.Path)
	}
	return filepath.ToSlash(rel), abs, ws.Path, nil
}

func (at *agentTools) transcribeTool(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	return at.gatewayFileTool(ctx, tc, call)
}

func (at *agentTools) extractDocumentTool(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	return at.gatewayFileTool(ctx, tc, call)
}

// gatewayFileTool is both tools: they differ in the file types, the reader models,
// the request and the rendering, and nothing else (gate, guards, limits, card).
func (at *agentTools) gatewayFileTool(ctx context.Context, tc *toolCaller, call backend.ToolCall) (string, string, error) {
	audio := call.Tool == "transcribe"
	a, err := at.gatewayArgs(call)
	if err != nil {
		return "", "", err
	}
	if audio && a.language != "" && !languageRe.MatchString(a.language) {
		return "", "", refuse("language must be a language code such as \"en\" or \"pt-BR\" (or empty to detect it)")
	}
	var pages []int
	if !audio {
		if pages, err = parsePages(a.pages); err != nil {
			return "", "", err
		}
	}

	// The session's word first: Plan and a local --deny tools refuse before the file
	// is looked at.
	act, err := at.gatewayGate(tc)
	if err != nil {
		return "", "", err
	}
	if at.mc.gateway == nil {
		return "", "", refuse("this machine has no gateway connection, so %s is not available here", call.Tool)
	}

	rel, abs, root, err := at.workspaceRel(tc, a.path, "sent")
	if err != nil {
		return "", "", err
	}
	to := rel
	var mime string
	var limit int64
	if audio {
		var ok bool
		if mime, ok = audioMime(rel); !ok {
			return "", to, refuse("%q is not a recording transcribe takes (mp3, mp4, mpeg, mpga, m4a, wav, webm, ogg, opus, flac, aac)", rel)
		}
		limit = maxGatewayAudioBytes
	} else {
		var ok bool
		if mime, ok = docMime(rel); !ok {
			return "", to, refuse("%q is not a document extract_document takes (pdf, doc, docx, xls, xlsx, ppt, pptx, odt, ods, odp, epub, png, jpg, webp, avif); read a plain text file directly", rel)
		}
		limit = maxGatewayDocBytes
	}
	// A secrets file is refused in every mode (see the header): by its name, and by
	// where a link leads.
	if name, secret := at.mc.protected.SecretFile(root, abs); secret {
		return "", to, refuse("%q holds secrets (%s), so it is never sent off this computer, in any mode", rel, name)
	}
	f, pr, err := at.mc.modelFiles.OpenRegular(root, rel)
	if err != nil {
		switch {
		case errors.Is(err, files.ErrNotFound):
			return "", to, refuse("there is no file %q in the workspace", rel)
		case errors.Is(err, files.ErrForbidden):
			return "", to, refuse("%q cannot be sent: it is protected by this machine's policy or leaves the workspace", rel)
		case errors.Is(err, files.ErrInvalid):
			return "", to, refuse("%q cannot be sent: it is not a regular file inside the workspace", rel)
		}
		return "", to, refuse("%q cannot be sent: %v", rel, err)
	}
	defer f.Close()
	if pr.Size > limit {
		return "", to, refuse("%q is too large (%d bytes; the limit is %d bytes, %d MB)", rel, pr.Size, limit, limit>>20)
	}
	// The file may have become a secrets link between the name check and the open.
	if _, secret := at.mc.protected.SecretFile(root, abs); secret {
		return "", to, refuse("%q holds secrets, so it is never sent off this computer, in any mode", rel)
	}

	// A next part of an earlier answer needs no new call, no card and no bill.
	ckey := strings.Join([]string{tc.session.ID, call.Tool, rel, pr.Revision, a.model, a.language, a.pages}, "\x00")
	if c, ok := at.gatewayCacheGet(ckey); ok {
		return renderGatewayText(call.Tool, rel, c.summary+"; this session's earlier read, not read again", c.text, a.offset), to, nil
	}

	// The brake on a loop: every attempt that gets past the guards counts.
	key := "gateway:" + tc.session.ID
	at.mu.Lock()
	now := at.now()
	at.sendLog[key] = recent(at.sendLog[key], now, gatewayWindow)
	if len(at.sendLog[key]) >= gatewayCallsPerWindow {
		at.mu.Unlock()
		return "", to, refuse("%s rate limit: at most %d calls per minute; every call is metered, so read what you need once (offset pages through a long answer without a new call)", call.Tool, gatewayCallsPerWindow)
	}
	at.sendLog[key] = append(at.sendLog[key], now)
	at.mu.Unlock()

	read := &gatewayRead{at: at, tc: tc, mime: mime, name: path.Base(rel), model: a.model, language: a.language, pages: pages}
	if err := read.pick(ctx, audio); err != nil {
		return "", to, err
	}

	// The card: the file's name, size and the reader, never its content.
	meta := map[string]any{
		"file": rel, "bytes": pr.Size, "kind": mime, "reader": read.card.ID,
		"destination": "this deployment's gateway",
	}
	if len(pages) > 0 {
		meta["pages"] = a.pages
	}
	title := "Send " + path.Base(rel) + " (" + humanBytes(pr.Size) + ") to the gateway to " + map[bool]string{true: "transcribe it", false: "extract its text"}[audio]
	req := backend.PermissionRequest{Tool: call.Tool, Title: title, Metadata: meta}
	if leak := at.mc.protected.SecretValueLeak(decide.Request{Key: call.Tool, Workspace: tc.dir, Args: string(call.Args)}); leak != nil {
		act = permrules.Ask
		req.SecretKey, req.SecretFile = leak.Key, leak.File
	}
	decision, message, err := at.approve(ctx, tc, call, act == permrules.Allow, to, reasonAllowedByRules, req)
	if err != nil {
		return "", to, err
	}
	if decision != backend.DecisionOnce {
		return "", to, declined(message)
	}

	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return "", to, refuse("%q could not be read: %v", rel, err)
	}
	if int64(len(data)) > limit {
		return "", to, refuse("%q is too large (the limit is %d MB)", rel, limit>>20)
	}
	var text, summary string
	if audio {
		text, summary, err = read.transcribe(ctx, data)
	} else {
		text, summary, err = read.extract(ctx, data)
	}
	if err != nil {
		return "", to, err
	}
	at.gatewayCachePut(ckey, gatewayCached{at: at.now(), text: text, summary: summary, revision: pr.Revision})
	return renderGatewayText(call.Tool, rel, summary, text, a.offset), to, nil
}

// gatewayGate is the session's word for these tools: the tools class.
func (at *agentTools) gatewayGate(tc *toolCaller) (permrules.Action, error) {
	rh, ok := at.mc.backFor(tc.session.ID).(backend.RuleHost)
	if !ok {
		return permrules.Ask, nil
	}
	act, reason := decide.GatewayFileCall(at.mc.decidePolicy(rh), at.mc.rootState(rh, tc.session.ID))
	if act == permrules.Deny {
		return permrules.Deny, refuse("%s", reason)
	}
	return act, nil
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.0f KB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%d bytes", n)
}

// renderGatewayText is the answer the model reads: one header line, then the text
// from byte offset, at most maxGatewayText bytes, with how to read the rest.
func renderGatewayText(tool, rel, summary, text string, offset int64) string {
	total := int64(len(text))
	if offset > total {
		return fmt.Sprintf("%s %s: %s. offset %d is past the end of the text (%d bytes).", tool, rel, summary, offset, total)
	}
	start := int(offset)
	for start < len(text) && !utf8.RuneStart(text[start]) {
		start++
	}
	end := start + maxGatewayText
	if end >= len(text) {
		end = len(text)
	} else {
		for end > start && !utf8.RuneStart(text[end]) {
			end--
		}
	}
	var head string
	switch {
	case start == 0 && end == len(text):
		head = fmt.Sprintf("%s %s: %s. Complete text (%d bytes).", tool, rel, summary, total)
	case end == len(text):
		head = fmt.Sprintf("%s %s: %s. Last part, bytes %d-%d of %d.", tool, rel, summary, start, end, total)
	default:
		head = fmt.Sprintf("%s %s: %s. Showing bytes %d-%d of %d; call %s again with the same arguments and offset=%d for the next part (that does not read the file again or cost anything).", tool, rel, summary, start, end, total, tool, end)
	}
	return head + "\n\n" + text[start:end]
}

func (at *agentTools) gatewayCacheGet(key string) (gatewayCached, bool) {
	at.mu.Lock()
	defer at.mu.Unlock()
	c, ok := at.gatewayCache[key]
	if !ok {
		return gatewayCached{}, false
	}
	if at.now().Sub(c.at) > gatewayCacheTTL {
		delete(at.gatewayCache, key)
		return gatewayCached{}, false
	}
	return c, true
}

func (at *agentTools) gatewayCachePut(key string, c gatewayCached) {
	if len(c.text) > gatewayCacheBytes/2 {
		return
	}
	at.mu.Lock()
	defer at.mu.Unlock()
	if at.gatewayCache == nil {
		at.gatewayCache = map[string]gatewayCached{}
	}
	at.gatewayCache[key] = c
	for {
		total, oldest := 0, ""
		for k, v := range at.gatewayCache {
			total += len(v.text)
			if oldest == "" || v.at.Before(at.gatewayCache[oldest].at) {
				oldest = k
			}
		}
		if len(at.gatewayCache) <= gatewayCacheEntries && total <= gatewayCacheBytes {
			return
		}
		delete(at.gatewayCache, oldest)
	}
}

// gatewayRead is one read in progress: the reader chosen and what to ask it.
type gatewayRead struct {
	at       *agentTools
	tc       *toolCaller
	mime     string
	name     string
	model    string // what the agent asked for, "" for the default
	language string
	pages    []int

	card  gatewayCard   // the reader chosen
	local *gatewayCard  // this deployment's own reader, when there is one (the PDF fallback)
	all   []gatewayCard // every reader of the kind the user may use
}

// pick chooses the model: the one named when the user may use it, else the chat's
// default (extractorResolution.ts: the local reader, else the first reader; for
// recordings the first transcription model).
func (g *gatewayRead) pick(ctx context.Context, audio bool) error {
	kind, include := "ocr", "ocr"
	if audio {
		kind, include = "transcription", "transcription"
	}
	cards, err := g.list(ctx, include, kind)
	if err != nil {
		return err
	}
	g.all = cards
	for i := range cards {
		if cards[i].Local {
			g.local = &cards[i]
			break
		}
	}
	if len(cards) == 0 {
		if audio {
			return refuse("this deployment has no transcription model you may use, so recordings cannot be transcribed")
		}
		return refuse("this deployment has no document reader you may use, so documents cannot be extracted")
	}
	ids := make([]string, len(cards))
	for i, c := range cards {
		ids[i] = c.ID
	}
	if g.model != "" {
		for _, c := range cards {
			if c.ID == g.model {
				if !audio && !isOcrNative(g.mime) && !c.Local {
					return refuse("%s is an OCR model and cannot read %s files; leave model empty (the local reader reads them)", c.ID, strings.TrimPrefix(path.Ext(g.name), "."))
				}
				g.card = c
				return nil
			}
		}
		return refuse("model %q is not one you may use for this; available: %s (or leave model empty for the default)", g.model, strings.Join(ids, ", "))
	}
	switch {
	case audio:
		g.card = cards[0]
	case !isOcrNative(g.mime):
		if g.local == nil {
			return refuse("this deployment has no local document reader, and an OCR model cannot read %s files", strings.TrimPrefix(path.Ext(g.name), "."))
		}
		g.card = *g.local
	case strings.HasPrefix(g.mime, "image/"):
		// the local reader reads text layers only: an image goes to an OCR model if there is one
		g.card = cards[0]
		for _, c := range cards {
			if !c.Local {
				g.card = c
				break
			}
		}
	case g.local != nil:
		g.card = *g.local
	default:
		g.card = cards[0]
	}
	return nil
}

// list is GET /v1/models?include=<include>, the cards of one kind.
func (g *gatewayRead) list(ctx context.Context, include, kind string) ([]gatewayCard, error) {
	ctx, cancel := context.WithTimeout(ctx, gatewayListTimeout)
	defer cancel()
	resp, err := g.at.mc.gateway.GatewayDo(ctx, http.MethodGet, "/models?include="+url.QueryEscape(include), "", nil, g.tc.session.ID)
	if err != nil {
		return nil, refuse("the gateway could not be reached to list its models: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, gatewayFailure(resp, "the gateway's model list", "")
	}
	var body struct {
		Data []gatewayCard `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&body); err != nil {
		return nil, refuse("the gateway's model list was not readable")
	}
	var out []gatewayCard
	for _, c := range body.Data {
		if c.Kind == kind {
			out = append(out, c)
		}
	}
	return out, nil
}

// gatewayError is what the gateway's error body says.
type gatewayError struct {
	Message string
	Code    string
}

func readGatewayError(resp *http.Response) gatewayError {
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxGatewayError))
	var b struct {
		Error struct {
			Message string `json:"message"`
			Code    string `json:"code"`
		} `json:"error"`
		Message string `json:"message"`
		Detail  any    `json:"detail"`
	}
	_ = json.Unmarshal(raw, &b)
	msg := b.Error.Message
	if msg == "" {
		msg = b.Message
	}
	if msg == "" {
		if s, ok := b.Detail.(string); ok {
			msg = s
		}
	}
	return gatewayError{Message: cleanLine(msg, 500), Code: b.Error.Code}
}

// gatewayFailure turns a non-200 answer into a refusal the model can act on, in the
// chat's words (extractDocument.ts, transcription.ts). what names the call; model
// the reader, when known.
func gatewayFailure(resp *http.Response, what, model string) error {
	e := readGatewayError(resp)
	who := what
	if model != "" {
		who = what + " " + model
	}
	switch {
	case e.Code == "routing_refused":
		return refuse("withheld by this deployment's privacy rules: %s", orDefault(e.Message, "a rule refused this content"))
	case e.Code == "pages_not_supported":
		return &pagesNotSupported{}
	case resp.StatusCode == http.StatusUnauthorized:
		return refuse("the gateway did not accept this machine's credential (HTTP 401): the user must sign in again (galopin auth login)")
	case resp.StatusCode == http.StatusForbidden:
		return refuse("%s is not available to your groups (HTTP 403)%s", who, suffix(e.Message))
	case resp.StatusCode == http.StatusRequestEntityTooLarge:
		return refuse("the gateway refused the file as too large (HTTP 413)%s", suffix(e.Message))
	case resp.StatusCode == http.StatusTooManyRequests && strings.Contains(strings.ToLower(e.Code+e.Message), "quota"):
		return refuse("your usage quota is used up (HTTP 429)%s", suffix(e.Message))
	case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
		return refuse("%s is unavailable right now (HTTP %d)%s", who, resp.StatusCode, suffix(e.Message))
	}
	return refuse("%s refused it (HTTP %d)%s", who, resp.StatusCode, suffix(e.Message))
}

// pagesNotSupported is the gateway naming that the reader takes no page selection.
type pagesNotSupported struct{}

func (*pagesNotSupported) Error() string { return "pages_not_supported" }

func orDefault(s, d string) string {
	if s == "" {
		return d
	}
	return s
}

func suffix(msg string) string {
	if msg == "" {
		return ""
	}
	return ": " + msg
}

// post sends one request and reads the 200 answer (bounded) into v.
func (g *gatewayRead) post(ctx context.Context, timeout time.Duration, path, contentType string, body io.Reader, what, model string, v any) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	resp, err := g.at.mc.gateway.GatewayDo(ctx, http.MethodPost, path, contentType, body, g.tc.session.ID)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return refuse("%s %s took longer than %d seconds; try a smaller file", what, model, int(timeout.Seconds()))
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return refuse("the gateway could not be reached: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return gatewayFailure(resp, what, model)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxGatewayAnswer)).Decode(v); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return refuse("%s %s took longer than %d seconds; try a smaller file", what, model, int(timeout.Seconds()))
		}
		return refuse("the gateway's answer was not readable")
	}
	return nil
}

// transcribe is POST /v1/audio/transcriptions, OpenAI's multipart shape; verbose_json
// carries the language and duration where the provider has them.
func (g *gatewayRead) transcribe(ctx context.Context, data []byte) (string, string, error) {
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	h := textproto.MIMEHeader{}
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename=%q`, g.name))
	h.Set("Content-Type", g.mime)
	part, _ := w.CreatePart(h)
	_, _ = part.Write(data)
	_ = w.WriteField("model", g.card.ID)
	_ = w.WriteField("response_format", "verbose_json")
	if g.language != "" {
		_ = w.WriteField("language", g.language)
	}
	if err := w.Close(); err != nil {
		return "", "", err
	}
	var ans struct {
		Text     string `json:"text"`
		Language string `json:"language"`
		Duration any    `json:"duration"`
		Usage    struct {
			Seconds  float64 `json:"audio_duration_seconds"`
			Seconds2 float64 `json:"seconds"`
		} `json:"usage"`
	}
	if err := g.post(ctx, gatewayTranscribeTimeout, "/audio/transcriptions", w.FormDataContentType(), &buf, "the transcription model", g.card.ID, &ans); err != nil {
		return "", "", err
	}
	text := strings.TrimSpace(ans.Text)
	if strings.Trim(text, ".") == "" { // silence often comes back as dots
		text = ""
	}
	summary := "transcribed by " + g.card.ID
	secs := ans.Usage.Seconds
	if secs == 0 {
		secs = ans.Usage.Seconds2
	}
	if secs == 0 {
		switch d := ans.Duration.(type) {
		case float64:
			secs = d
		case string:
			secs, _ = strconv.ParseFloat(d, 64)
		}
	}
	if secs > 0 {
		summary += fmt.Sprintf(", %d:%02d of audio", int(secs)/60, int(secs)%60)
	}
	if ans.Language != "" {
		summary += ", language " + cleanLine(ans.Language, 16)
	}
	if text == "" {
		return "", "", refuse("no speech was found in %q (the model returned no text)", g.name)
	}
	return text, summary, nil
}

type ocrAnswer struct {
	Pages []struct {
		Index    *int   `json:"index"`
		Markdown string `json:"markdown"`
	} `json:"pages"`
	Usage struct {
		Processed *int `json:"pages_processed"`
	} `json:"usage_info"`
	PageCount int `json:"page_count"`
}

type pageText struct {
	page int
	text string
}

// extract is POST /v1/ocr with the document as a data: URI (the gateway then never
// has the provider fetch it, and can apply the user's privacy rules to what it
// reads), one try, the PDF fallback, and the page selection as the chat does it.
func (g *gatewayRead) extract(ctx context.Context, data []byte) (string, string, error) {
	card := g.card
	selecting := len(g.pages) > 0 && g.mime == "application/pdf" && card.selectsPages()
	ans, err := g.ocr(ctx, card, data, selecting)
	var np *pagesNotSupported
	if errors.As(err, &np) && selecting {
		// a stale card: the gateway named the reason, so this one retry is justified
		selecting = false
		ans, err = g.ocr(ctx, card, data, false)
	}
	if err != nil && g.mime == "application/pdf" && g.local != nil && g.local.ID != card.ID && retryable(err) {
		// the OCR model failed (rate limited, down): a PDF with a text layer needs no OCR,
		// so the local reader gets a turn. A privacy refusal, a missing credential or a
		// spent quota is not retried: the local reader would read what a rule withheld.
		if fb, ferr := g.ocr(ctx, *g.local, data, false); ferr == nil {
			card, ans, err, selecting = *g.local, fb, nil, false
		}
	}
	if err != nil {
		return "", "", err
	}
	entries := make([]pageText, 0, len(ans.Pages))
	for i, p := range ans.Pages {
		n := i + 1
		switch {
		case p.Index != nil:
			n = *p.Index + 1
		case selecting && i < len(g.pages):
			n = g.pages[i]
		}
		entries = append(entries, pageText{n, p.Markdown})
	}
	processed := len(entries)
	if ans.Usage.Processed != nil {
		processed = *ans.Usage.Processed
	}
	if ans.PageCount > processed {
		processed = ans.PageCount
	}
	// one entry that says the document had other pages is the whole text in one block
	unpaged := len(entries) == 1 && ans.Usage.Processed != nil && *ans.Usage.Processed != 1

	summary := fmt.Sprintf("read by %s", card.ID)
	var text string
	switch {
	case unpaged:
		text = strings.TrimSpace(entries[0].text)
		summary = fmt.Sprintf("%d pages, %s (this reader returns the document as one block, without page markers)", processed, summary)
		if len(g.pages) > 0 {
			summary += "; it cannot select pages, so the whole document is returned"
		}
	default:
		var sb strings.Builder
		kept := 0
		want := map[int]bool{}
		for _, p := range g.pages {
			want[p] = true
		}
		for _, e := range entries {
			if !selecting && len(want) > 0 && !want[e.page] {
				continue // the reader took no selection: the pages asked for, out of the whole document
			}
			if strings.TrimSpace(e.text) == "" {
				continue
			}
			if sb.Len() > 0 {
				sb.WriteString("\n\n")
			}
			fmt.Fprintf(&sb, "[page %d]\n%s", e.page, strings.TrimSpace(e.text))
			kept++
		}
		text = sb.String()
		switch {
		case len(g.pages) > 0 && selecting:
			summary = fmt.Sprintf("pages %s of %d, %s", compactPages(g.pages), max(processed, 0), summary)
		case len(g.pages) > 0:
			summary = fmt.Sprintf("pages %s of %d, %s (this reader cannot select pages: the whole document was read and billed, only those pages are shown)", compactPages(g.pages), processed, summary)
		default:
			summary = fmt.Sprintf("%d pages, %s", processed, summary)
		}
	}
	if strings.TrimSpace(text) == "" {
		if !isOcrNative(g.mime) {
			return "", "", refuse("the local reader found no text in %q: it may be empty, or hold only images or drawings", g.name)
		}
		return "", "", refuse("%q has no readable text (a scan needs an OCR model: pass model, or the default reader read text layers only)", g.name)
	}
	return text, summary, nil
}

// retryable: a failure another reader may not share (a provider's 429 or 5xx, a
// refusal of the model for this user), not the gateway's verdict on the user.
func retryable(err error) bool {
	var r *backend.ToolRefusal
	if !errors.As(err, &r) {
		return false
	}
	m := r.Message
	return !strings.Contains(m, "privacy rules") && !strings.Contains(m, "quota") && !strings.Contains(m, "credential")
}

func (g *gatewayRead) ocr(ctx context.Context, card gatewayCard, data []byte, selecting bool) (ocrAnswer, error) {
	field := "document_url"
	typ := "document_url"
	if strings.HasPrefix(g.mime, "image/") {
		field, typ = "image_url", "image_url"
	}
	// A data: URI, built once: the file's base64 is the bulk of the body.
	var sb strings.Builder
	sb.Grow(base64.StdEncoding.EncodedLen(len(data)) + 256)
	model, _ := json.Marshal(card.ID)
	sb.WriteString(`{"model":`)
	sb.Write(model)
	sb.WriteString(`,"document":{"type":"` + typ + `","` + field + `":"data:` + g.mime + `;base64,`)
	enc := base64.NewEncoder(base64.StdEncoding, &sb)
	_, _ = enc.Write(data)
	_ = enc.Close()
	sb.WriteString(`"}`)
	if selecting {
		zero := make([]int, len(g.pages))
		for i, p := range g.pages {
			zero[i] = p - 1
		}
		b, _ := json.Marshal(zero)
		sb.WriteString(`,"pages":` + string(b))
	}
	sb.WriteString("}")
	var ans ocrAnswer
	err := g.post(ctx, gatewayOcrTimeout, "/ocr", "application/json", strings.NewReader(sb.String()), "the document reader", card.ID, &ans)
	return ans, err
}

// compactPages is a sorted page list as ranges: [1 2 3 7] -> "1-3,7".
func compactPages(p []int) string {
	var parts []string
	for i := 0; i < len(p); {
		j := i
		for j+1 < len(p) && p[j+1] == p[j]+1 {
			j++
		}
		if j > i {
			parts = append(parts, fmt.Sprintf("%d-%d", p[i], p[j]))
		} else {
			parts = append(parts, strconv.Itoa(p[i]))
		}
		i = j + 1
	}
	return strings.Join(parts, ",")
}
