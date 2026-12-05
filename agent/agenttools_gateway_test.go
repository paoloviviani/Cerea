package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// A fake gateway (Pystino) behind the real shim: the tools' calls carry the
// machine's own credential, billing group and usage tag, and the requests have the
// shapes the gateway documents.

type gwSeen struct {
	method, path, query string
	header              http.Header
	body                []byte
}

type fakeGateway struct {
	mu   sync.Mutex
	seen []gwSeen
	// models is the "data" of GET /v1/models, filtered by ?include as the gateway does.
	models []map[string]any
	// ocr / transcription answer by model id: status and body; the default is a 200 with the
	// text field below.
	ocr           func(model string, body map[string]any) (int, string)
	transcription func(model string, form map[string]string) (int, string)
	delay         time.Duration
}

func (g *fakeGateway) calls(path string) []gwSeen {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []gwSeen
	for _, s := range g.seen {
		if s.path == path {
			out = append(out, s)
		}
	}
	return out
}

func (g *fakeGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	g.mu.Lock()
	g.seen = append(g.seen, gwSeen{r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Clone(), body})
	delay := g.delay
	g.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay)
	}
	write := func(status int, body string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
	switch r.URL.Path {
	case "/v1/models":
		kinds := map[string]bool{}
		for _, k := range strings.Split(r.URL.Query().Get("include"), ",") {
			kinds[k] = true
		}
		var data []map[string]any
		for _, m := range g.models {
			if k, _ := m["kind"].(string); kinds[k] || k == "chat" {
				data = append(data, m)
			}
		}
		b, _ := json.Marshal(map[string]any{"data": data})
		write(200, string(b))
	case "/v1/ocr":
		var req map[string]any
		_ = json.Unmarshal(body, &req)
		model, _ := req["model"].(string)
		if g.ocr != nil {
			status, out := g.ocr(model, req)
			write(status, out)
			return
		}
		write(200, `{"pages":[{"index":0,"markdown":"# Title"},{"index":1,"markdown":"Second page"}],"usage_info":{"pages_processed":2}}`)
	case "/v1/audio/transcriptions":
		mt, params, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		form := map[string]string{}
		if strings.HasPrefix(mt, "multipart/") {
			mr := multipart.NewReader(strings.NewReader(string(body)), params["boundary"])
			for {
				p, err := mr.NextPart()
				if err != nil {
					break
				}
				data, _ := io.ReadAll(p)
				if p.FormName() == "file" {
					form["file.name"] = p.FileName()
					form["file.type"] = p.Header.Get("Content-Type")
					form["file.bytes"] = string(data)
				} else {
					form[p.FormName()] = string(data)
				}
			}
		}
		if g.transcription != nil {
			status, out := g.transcription(form["model"], form)
			write(status, out)
			return
		}
		write(200, `{"text":" hello there ","language":"english","duration":75.4}`)
	default:
		write(404, `{"error":{"message":"no such route"}}`)
	}
}

// the default catalogue: a chat model, two transcription models, a local reader and two OCR models.
func defaultModels() []map[string]any {
	return []map[string]any{
		{"id": "chat-1", "kind": "chat"},
		{"id": "stt-a", "kind": "transcription"},
		{"id": "stt-b", "kind": "transcription"},
		{"id": "remote-ocr", "kind": "ocr", "local": false, "ocr": map[string]any{"page_selection": true}},
		{"id": "local-reader", "kind": "ocr", "local": true},
		{"id": "eden-ocr", "kind": "ocr", "local": false, "ocr": map[string]any{"page_selection": false}},
	}
}

type gwRig struct {
	*coordRig
	gw   *fakeGateway
	shim *shim
	root string
}

// newGwRig is a coordRig whose machine reaches a fake gateway through a real shim
// (group "Team A", the usage tag resolved to "root-of-<session>").
func newGwRig(t *testing.T, mode permrules.Action, mutate any) *gwRig {
	t.Helper()
	r := newCoordRig(t, mutate)
	r.cb.mu.Lock()
	r.cb.sel["caller"] = permrules.Selector{Mode: mode}
	r.cb.mu.Unlock()
	gw := &fakeGateway{models: defaultModels()}
	sh := shimFor(t, gw)
	r.mc.gateway = sh
	return &gwRig{coordRig: r, gw: gw, shim: sh, root: r.w1.Path}
}

// shimFor is a real shim (group "Team A", the usage tag resolved to "root-of-<session>")
// in front of the fake gateway.
func shimFor(t *testing.T, gw *fakeGateway) *shim {
	t.Helper()
	srv := httptest.NewServer(gw)
	t.Cleanup(srv.Close)
	creds := &credentials{
		Gateway: srv.URL + "/v1", AccessToken: "tok-123", RefreshToken: "r", Group: "Team A",
		ExpiresIn: 3600, ObtainedAt: time.Now().Unix(),
	}
	path := filepath.Join(t.TempDir(), "creds.json")
	if err := saveCredentials(path, creds); err != nil {
		t.Fatal(err)
	}
	sh := newShim(creds, path, statusPathFor(path), 0)
	sh.setSessionTag(func(id string) string { return "root-of-" + id })
	return sh
}

func (r *gwRig) write(name string, data []byte) string {
	r.t.Helper()
	p := filepath.Join(r.root, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		r.t.Fatal(err)
	}
	if err := os.WriteFile(p, data, 0o644); err != nil {
		r.t.Fatal(err)
	}
	return p
}

func (r *gwRig) refused(tool string, args map[string]any, want string) {
	r.t.Helper()
	out, err := r.call("caller", tool, args)
	if err == nil {
		r.t.Fatalf("%s %v: want a refusal containing %q, got %q", tool, args, want, out)
	}
	if !strings.Contains(err.Error(), want) {
		r.t.Fatalf("%s %v: refusal %q does not contain %q", tool, args, err.Error(), want)
	}
}

func (r *gwRig) ok(tool string, args map[string]any) string {
	r.t.Helper()
	out, err := r.call("caller", tool, args)
	if err != nil {
		r.t.Fatalf("%s %v: %v", tool, args, err)
	}
	return out
}

func ocrBody(t *testing.T, s gwSeen) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(s.body, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

// --- transcribe ---------------------------------------------------------------

func TestTranscribeSendsTheGatewaysMultipartShapeWithTheMachinesCredential(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	audio := []byte("RIFFfake-wave-bytes")
	r.write("rec/meeting.wav", audio)
	out := r.ok("transcribe", map[string]any{"path": "rec/meeting.wav", "language": "en", "model": "", "offset": 0})

	calls := r.gw.calls("/v1/audio/transcriptions")
	if len(calls) != 1 {
		t.Fatalf("transcription calls = %d", len(calls))
	}
	c := calls[0]
	// the credential, billing group and usage tag are the shim's, never the agent's
	if got := c.header.Get("Authorization"); got != "Bearer tok-123" {
		t.Errorf("Authorization = %q", got)
	}
	if got := c.header.Get("x-bill-to"); got != "Team A" {
		t.Errorf("x-bill-to = %q", got)
	}
	if got := c.header.Get("x-pystino-tag"); got != "root-of-caller" {
		t.Errorf("x-pystino-tag = %q", got)
	}
	if !strings.HasPrefix(c.header.Get("Content-Type"), "multipart/form-data; boundary=") {
		t.Fatalf("Content-Type = %q", c.header.Get("Content-Type"))
	}
	_, params, _ := mime.ParseMediaType(c.header.Get("Content-Type"))
	mr := multipart.NewReader(strings.NewReader(string(c.body)), params["boundary"])
	fields := map[string]string{}
	for {
		p, err := mr.NextPart()
		if err != nil {
			break
		}
		data, _ := io.ReadAll(p)
		if p.FormName() == "file" {
			if p.FileName() != "meeting.wav" || p.Header.Get("Content-Type") != "audio/wav" || string(data) != string(audio) {
				t.Errorf("file part: name %q type %q data %q", p.FileName(), p.Header.Get("Content-Type"), data)
			}
			continue
		}
		fields[p.FormName()] = string(data)
	}
	if fields["model"] != "stt-a" || fields["response_format"] != "verbose_json" || fields["language"] != "en" {
		t.Errorf("fields = %v", fields)
	}
	// the model list asked for transcription models
	if m := r.gw.calls("/v1/models"); len(m) != 1 || m[0].query != "include=transcription" {
		t.Errorf("model list calls = %+v", m)
	}
	if !strings.Contains(out, "transcribe rec/meeting.wav: transcribed by stt-a, 1:15 of audio, language english. Complete text") ||
		!strings.HasSuffix(out, "\n\nhello there") {
		t.Errorf("answer = %q", out)
	}
	if n := len(r.asks()); n != 0 {
		t.Errorf("Allow raised %d cards", n)
	}
}

func TestTranscribeModelChoiceAndRefusals(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	r.write("a.mp3", []byte("x"))
	r.ok("transcribe", map[string]any{"path": "a.mp3", "model": "stt-b"})
	if got := r.gw.calls("/v1/audio/transcriptions"); len(got) != 1 || !strings.Contains(string(got[0].body), "stt-b") {
		t.Fatalf("model not used: %+v", got)
	}
	// a model the user may not use (or a chat model) is named back with what is available
	r.refused("transcribe", map[string]any{"path": "a.mp3", "model": "chat-1"}, "available: stt-a, stt-b")
	r.refused("transcribe", map[string]any{"path": "a.mp3", "language": "english please"}, "language code")
	// a deployment with no transcription model
	r.gw.models = []map[string]any{{"id": "chat-1", "kind": "chat"}}
	r.refused("transcribe", map[string]any{"path": "a.mp3", "model": ""}, "no transcription model")
	// silence
	r.gw.models = defaultModels()
	r.gw.transcription = func(string, map[string]string) (int, string) { return 200, `{"text":"..."}` }
	r.refused("transcribe", map[string]any{"path": "a.mp3", "model": "stt-a"}, "no speech was found")
}

func TestTranscribeRefusesWhatIsNotARecording(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	r.write("notes.txt", []byte("x"))
	r.write("doc.pdf", []byte("x"))
	r.refused("transcribe", map[string]any{"path": "notes.txt"}, "not a recording")
	r.refused("transcribe", map[string]any{"path": "doc.pdf"}, "not a recording")
	r.refused("extract_document", map[string]any{"path": "notes.txt"}, "not a document")
	if n := len(r.gw.calls("/v1/audio/transcriptions")) + len(r.gw.calls("/v1/ocr")); n != 0 {
		t.Fatalf("%d calls reached the gateway", n)
	}
}

func TestTranscribeSizeCapIsTheGatewaysAndNothingIsSent(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	p := r.write("big.mp3", nil)
	if err := os.Truncate(p, maxGatewayAudioBytes+1); err != nil {
		t.Fatal(err)
	}
	r.refused("transcribe", map[string]any{"path": "big.mp3"}, "too large")
	if len(r.gw.seen) != 0 {
		t.Fatalf("an oversized file reached the gateway: %d requests", len(r.gw.seen))
	}
	// exactly at the cap is fine
	if err := os.Truncate(p, maxGatewayAudioBytes); err != nil {
		t.Fatal(err)
	}
	r.ok("transcribe", map[string]any{"path": "big.mp3"})
}

// --- extract_document ---------------------------------------------------------

func TestExtractDocumentSendsADataURIToTheLocalReaderByDefault(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	pdf := []byte("%PDF-1.7 fake bytes")
	r.write("docs/report.pdf", pdf)
	out := r.ok("extract_document", map[string]any{"path": "docs/report.pdf", "pages": "", "model": "", "offset": 0})

	calls := r.gw.calls("/v1/ocr")
	if len(calls) != 1 {
		t.Fatalf("ocr calls = %d", len(calls))
	}
	c := calls[0]
	if c.header.Get("Authorization") != "Bearer tok-123" || c.header.Get("x-bill-to") != "Team A" || c.header.Get("x-pystino-tag") != "root-of-caller" {
		t.Errorf("headers = %v", c.header)
	}
	if m := r.gw.calls("/v1/models"); len(m) != 1 || m[0].query != "include=ocr" {
		t.Errorf("model list calls = %+v", m)
	}
	body := ocrBody(t, c)
	doc, _ := body["document"].(map[string]any)
	want := "data:application/pdf;base64," + base64.StdEncoding.EncodeToString(pdf)
	if body["model"] != "local-reader" || doc["type"] != "document_url" || doc["document_url"] != want {
		t.Errorf("body = %v", body)
	}
	if _, has := body["pages"]; has {
		t.Errorf("pages sent without a selection: %v", body["pages"])
	}
	if !strings.Contains(out, "extract_document docs/report.pdf: 2 pages, read by local-reader. Complete text") ||
		!strings.Contains(out, "[page 1]\n# Title\n\n[page 2]\nSecond page") {
		t.Errorf("answer = %q", out)
	}
}

func TestExtractDocumentReaderChoice(t *testing.T) {
	cases := []struct {
		name   string
		models []map[string]any
		file   string
		model  string
		want   string // the model the call used, or a refusal fragment prefixed "refused:"
	}{
		{"pdf: the local reader first", defaultModels(), "a.pdf", "", "local-reader"},
		{"pdf: no local reader, the first OCR model", defaultModels()[:4], "a.pdf", "", "remote-ocr"},
		{"pdf: the named model", defaultModels(), "a.pdf", "remote-ocr", "remote-ocr"},
		{"pdf: an unknown model is named back", defaultModels(), "a.pdf", "nope", "refused:available: remote-ocr, local-reader, eden-ocr"},
		{"docx: only a local reader", defaultModels(), "a.docx", "", "local-reader"},
		{"docx: an OCR model is refused", defaultModels(), "a.docx", "remote-ocr", "refused:cannot read docx"},
		{"docx: no local reader", defaultModels()[:4], "a.docx", "", "refused:no local document reader"},
		{"png: an OCR model, not the text-layer reader", defaultModels(), "a.png", "", "remote-ocr"},
		{"png: only the local reader is what there is", append(defaultModels()[:1:1], defaultModels()[4]), "a.png", "", "local-reader"},
		{"no reader at all", defaultModels()[:3], "a.pdf", "", "refused:no document reader"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := newGwRig(t, permrules.Allow, nil)
			r.gw.models = c.models
			r.write(c.file, []byte("x"))
			args := map[string]any{"path": c.file, "model": c.model}
			if want, isRefusal := strings.CutPrefix(c.want, "refused:"); isRefusal {
				r.refused("extract_document", args, want)
				if len(r.gw.calls("/v1/ocr")) != 0 {
					t.Fatal("a refused read reached /v1/ocr")
				}
				return
			}
			r.ok("extract_document", args)
			calls := r.gw.calls("/v1/ocr")
			if len(calls) != 1 || ocrBody(t, calls[0])["model"] != c.want {
				t.Fatalf("calls = %d, model %v; want %s", len(calls), ocrBody(t, calls[0])["model"], c.want)
			}
			if strings.HasSuffix(c.file, ".png") {
				doc := ocrBody(t, calls[0])["document"].(map[string]any)
				if doc["type"] != "image_url" || !strings.HasPrefix(doc["image_url"].(string), "data:image/png;base64,") {
					t.Errorf("image document = %v", doc)
				}
			}
		})
	}
}

func TestExtractDocumentPageSelection(t *testing.T) {
	fivePages := `{"pages":[{"index":0,"markdown":"p1"},{"index":1,"markdown":"p2"},{"index":2,"markdown":"p3"},{"index":3,"markdown":"p4"},{"index":4,"markdown":"p5"}],"usage_info":{"pages_processed":5}}`

	t.Run("a reader that selects is sent 0-based pages and only those are read", func(t *testing.T) {
		r := newGwRig(t, permrules.Allow, nil)
		r.write("a.pdf", []byte("x"))
		r.gw.ocr = func(string, map[string]any) (int, string) {
			return 200, `{"pages":[{"index":0,"markdown":"p1"},{"index":1,"markdown":"p2"},{"index":2,"markdown":"p3"},{"index":6,"markdown":"p7"}],"usage_info":{"pages_processed":4}}`
		}
		out := r.ok("extract_document", map[string]any{"path": "a.pdf", "model": "remote-ocr", "pages": " 3 ,1-2,7,2 "})
		body := ocrBody(t, r.gw.calls("/v1/ocr")[0])
		if got, _ := json.Marshal(body["pages"]); string(got) != "[0,1,2,6]" {
			t.Errorf("pages sent = %s", got)
		}
		if !strings.Contains(out, "pages 1-3,7 of 4, read by remote-ocr") || !strings.Contains(out, "[page 7]\np7") {
			t.Errorf("answer = %q", out)
		}
	})

	t.Run("a reader that cannot select (Eden) reads the whole file and only the asked pages are shown", func(t *testing.T) {
		r := newGwRig(t, permrules.Allow, nil)
		r.write("a.pdf", []byte("x"))
		r.gw.ocr = func(string, map[string]any) (int, string) { return 200, fivePages }
		out := r.ok("extract_document", map[string]any{"path": "a.pdf", "model": "eden-ocr", "pages": "2,4"})
		if _, sent := ocrBody(t, r.gw.calls("/v1/ocr")[0])["pages"]; sent {
			t.Error("pages were sent to a reader that refuses them")
		}
		if !strings.Contains(out, "cannot select pages: the whole document was read and billed, only those pages are shown") ||
			!strings.Contains(out, "[page 2]\np2\n\n[page 4]\np4") || strings.Contains(out, "p1") || strings.Contains(out, "p5") {
			t.Errorf("answer = %q", out)
		}
	})

	t.Run("a stale card: the gateway names pages_not_supported and the whole document is read once", func(t *testing.T) {
		r := newGwRig(t, permrules.Allow, nil)
		r.write("a.pdf", []byte("x"))
		r.gw.ocr = func(model string, body map[string]any) (int, string) {
			if _, has := body["pages"]; has {
				return 400, `{"error":{"message":"pages are not supported by this reader","code":"pages_not_supported"}}`
			}
			return 200, fivePages
		}
		out := r.ok("extract_document", map[string]any{"path": "a.pdf", "model": "remote-ocr", "pages": "5"})
		if n := len(r.gw.calls("/v1/ocr")); n != 2 {
			t.Fatalf("ocr calls = %d, want the refused one and the retry", n)
		}
		if !strings.Contains(out, "[page 5]\np5") || strings.Contains(out, "p4") {
			t.Errorf("answer = %q", out)
		}
	})

	t.Run("the local reader returns one block: the whole text, said so", func(t *testing.T) {
		r := newGwRig(t, permrules.Allow, nil)
		r.write("a.pdf", []byte("x"))
		r.gw.ocr = func(string, map[string]any) (int, string) {
			return 200, `{"pages":[{"index":0,"markdown":"whole document text"}],"usage_info":{"pages_processed":12}}`
		}
		out := r.ok("extract_document", map[string]any{"path": "a.pdf", "pages": "3"})
		if _, sent := ocrBody(t, r.gw.calls("/v1/ocr")[0])["pages"]; sent {
			t.Error("pages were sent to the local reader")
		}
		if !strings.Contains(out, "12 pages, read by local-reader (this reader returns the document as one block, without page markers); it cannot select pages, so the whole document is returned") ||
			!strings.HasSuffix(out, "\n\nwhole document text") || strings.Contains(out, "[page") {
			t.Errorf("answer = %q", out)
		}
	})

	t.Run("a malformed selection is refused before anything is sent", func(t *testing.T) {
		r := newGwRig(t, permrules.Allow, nil)
		r.write("a.pdf", []byte("x"))
		for _, bad := range []string{"0", "3-1", "a", "1,,2", "1-", "-2", "1-9999"} {
			r.refused("extract_document", map[string]any{"path": "a.pdf", "pages": bad}, "pages")
		}
		if len(r.gw.seen) != 0 {
			t.Fatalf("%d requests reached the gateway", len(r.gw.seen))
		}
	})
}

func TestExtractDocumentFallsBackToTheLocalReaderForAPDF(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	r.write("a.pdf", []byte("x"))
	r.gw.ocr = func(model string, _ map[string]any) (int, string) {
		if model == "remote-ocr" {
			return 503, `{"error":{"message":"upstream down"}}`
		}
		return 200, `{"pages":[{"index":0,"markdown":"from the local reader"}],"usage_info":{"pages_processed":1}}`
	}
	out := r.ok("extract_document", map[string]any{"path": "a.pdf", "model": "remote-ocr"})
	if !strings.Contains(out, "read by local-reader") || !strings.Contains(out, "from the local reader") {
		t.Errorf("answer = %q", out)
	}
	if n := len(r.gw.calls("/v1/ocr")); n != 2 {
		t.Errorf("ocr calls = %d", n)
	}
}

func TestExtractDocumentPrivacyRefusalIsNotRetriedElsewhere(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	r.write("a.pdf", []byte("x"))
	r.gw.ocr = func(string, map[string]any) (int, string) {
		return 403, `{"error":{"message":"rule 'no-eu-docs' refused this document","code":"routing_refused"}}`
	}
	r.refused("extract_document", map[string]any{"path": "a.pdf", "model": "remote-ocr"}, "withheld by this deployment's privacy rules: rule 'no-eu-docs'")
	if n := len(r.gw.calls("/v1/ocr")); n != 1 {
		t.Fatalf("ocr calls = %d: a withheld document was offered to the local reader", n)
	}
}

func TestGatewayErrorsAreReadable(t *testing.T) {
	for name, c := range map[string]struct {
		status int
		body   string
		want   string
	}{
		"credential": {401, `{"error":{"message":"bad token"}}`, "did not accept this machine's credential"},
		"group":      {403, `{"error":{"message":"model restricted"}}`, "local-reader is not available to your groups"},
		"too large":  {413, `{"error":{"message":"body too big"}}`, "too large (HTTP 413): body too big"},
		"quota":      {429, `{"error":{"message":"usage quota exceeded","code":"quota_exceeded"}}`, "usage quota is used up"},
		"provider":   {500, `not json at all`, "local-reader is unavailable right now (HTTP 500)"},
		"refusal":    {422, `{"error":{"message":"this document has no text layer"}}`, "refused it (HTTP 422): this document has no text layer"},
		"no text":    {200, `{"pages":[{"index":0,"markdown":"  "}],"usage_info":{"pages_processed":1}}`, "has no readable text"},
		"garbage":    {200, `<html>`, "answer was not readable"},
	} {
		t.Run(name, func(t *testing.T) {
			r := newGwRig(t, permrules.Allow, nil)
			r.write("a.pdf", []byte("x"))
			r.gw.ocr = func(string, map[string]any) (int, string) { return c.status, c.body }
			r.refused("extract_document", map[string]any{"path": "a.pdf"}, c.want)
		})
	}
}

func TestGatewayTimeoutIsAReadableRefusal(t *testing.T) {
	old := gatewayOcrTimeout
	gatewayOcrTimeout = 100 * time.Millisecond
	defer func() { gatewayOcrTimeout = old }()
	r := newGwRig(t, permrules.Allow, nil)
	r.write("a.pdf", []byte("x"))
	r.gw.ocr = func(string, map[string]any) (int, string) { time.Sleep(600 * time.Millisecond); return 200, `{}` }
	r.refused("extract_document", map[string]any{"path": "a.pdf", "model": "eden-ocr"}, "took longer than")
}

func TestNoGatewayConnectionIsAClearRefusal(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	r.mc.gateway = nil
	r.write("a.pdf", []byte("x"))
	r.refused("extract_document", map[string]any{"path": "a.pdf"}, "no gateway connection")
}

// --- the path guards ----------------------------------------------------------

func TestGatewayToolsPathGuards(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "elsewhere.pdf"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	r.write("ok.pdf", []byte("x"))
	r.write("server.pem", []byte("x")) // on the files deny list
	r.write(".git/objects/doc.pdf", []byte("x"))
	r.write("dir.pdf/inner.txt", []byte("x"))
	for link, target := range map[string]string{
		"escape.pdf":   filepath.Join(outside, "elsewhere.pdf"),
		"outdir":       outside,
		"to-pem.pdf":   "server.pem",
		"dangling.pdf": "nope.pdf",
		"inside.pdf":   "ok.pdf",
	} {
		if err := os.Symlink(target, filepath.Join(r.root, link)); err != nil {
			t.Fatal(err)
		}
	}
	for name, c := range map[string]struct{ path, want string }{
		"absolute outside":       {filepath.Join(outside, "elsewhere.pdf"), "only a file inside this workspace"},
		"dotdot":                 {"../" + filepath.Base(outside) + "/elsewhere.pdf", "only a file inside this workspace"},
		"symlink out":            {"escape.pdf", "cannot be sent"},
		"symlinked folder out":   {"outdir/elsewhere.pdf", "cannot be sent"},
		"symlink to deny-listed": {"to-pem.pdf", "cannot be sent"},
		"dangling":               {"dangling.pdf", "there is no file"},
		"missing":                {"nope.pdf", "there is no file"},
		"inside .git":            {".git/objects/doc.pdf", "cannot be sent"},
		"a folder":               {"dir.pdf", "not a regular file"},
		"empty":                  {"", "path is required"},
	} {
		t.Run(name, func(t *testing.T) {
			r.refused("extract_document", map[string]any{"path": c.path}, c.want)
		})
	}
	if len(r.gw.seen) != 0 {
		t.Fatalf("a refused path reached the gateway: %d requests", len(r.gw.seen))
	}
	// a link that stays inside the workspace is fine, and an absolute path inside is too
	r.ok("extract_document", map[string]any{"path": "inside.pdf"})
	r.ok("extract_document", map[string]any{"path": filepath.Join(r.root, "ok.pdf"), "model": "eden-ocr"})
	// a file too large for documents: nothing sent
	p := r.write("huge.pdf", nil)
	if err := os.Truncate(p, maxGatewayDocBytes+1); err != nil {
		t.Fatal(err)
	}
	before := len(r.gw.seen)
	r.refused("extract_document", map[string]any{"path": "huge.pdf"}, "too large")
	if len(r.gw.seen) != before {
		t.Fatal("an oversized document reached the gateway")
	}
	// unknown arguments are refused by name
	r.refused("extract_document", map[string]any{"path": "ok.pdf", "out_path": "x.txt"}, `unsupported key "out_path"`)
	r.refused("transcribe", map[string]any{"path": "a.mp3", "pages": "1"}, `unsupported key "pages"`)
}

// A secrets file is never sent, whatever the session's word says: by name, and
// through a link.
func TestGatewayToolsNeverSendASecretsFile(t *testing.T) {
	for _, mode := range []permrules.Action{permrules.Ask, permrules.Allow} {
		t.Run(string(mode), func(t *testing.T) {
			r := newGwRig(t, mode, nil)
			r.write(".env", []byte("API_KEY=sk-live-0123456789abcdef0123\n"))
			r.write(".env.production.pdf", []byte("x"))
			r.write(".env.m4a", []byte("x"))
			r.write(".envrc", []byte("export X=1\n"))
			if err := os.Symlink(".env", filepath.Join(r.root, "innocent.pdf")); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(".env", filepath.Join(r.root, "innocent.mp3")); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{".env.production.pdf", "innocent.pdf"} {
				r.refused("extract_document", map[string]any{"path": name}, "holds secrets")
			}
			for _, name := range []string{".env.m4a", "innocent.mp3"} {
				r.refused("transcribe", map[string]any{"path": name}, "holds secrets")
			}
			// not even the type check lets a bare .env through, and it names the file, not a value
			out, err := r.call("caller", "extract_document", map[string]any{"path": ".env"})
			if err == nil || strings.Contains(err.Error()+out, "sk-live") {
				t.Fatalf(".env: %q, %v", out, err)
			}
			if len(r.gw.seen) != 0 {
				t.Fatalf("a secrets file reached the gateway: %d requests", len(r.gw.seen))
			}
			if n := len(r.asks()); n != 0 {
				t.Fatalf("a refused file raised %d cards", n)
			}
		})
	}
	// the credential stores: a file in one, and a link to one
	r := newGwRig(t, permrules.Allow, nil)
	home := t.TempDir()
	r.mc.protected.SecretDirs = []string{filepath.Join(home, ".aws")}
	if err := os.MkdirAll(filepath.Join(home, ".aws"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".aws", "credentials.pdf"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(home, ".aws", "credentials.pdf"), filepath.Join(r.root, "linked.pdf")); err != nil {
		t.Fatal(err)
	}
	r.refused("extract_document", map[string]any{"path": "linked.pdf"}, "holds secrets")
	if len(r.gw.seen) != 0 {
		t.Fatal("a credential file reached the gateway")
	}
	// a name that merely contains "env" is a document like any other
	r.write("environment.pdf", []byte("x"))
	r.ok("extract_document", map[string]any{"path": "environment.pdf"})
}

// --- permission, per mode -----------------------------------------------------

func TestGatewayToolsPlanRefusesBeforeLookingAtTheFile(t *testing.T) {
	r := newGwRig(t, permrules.Deny, nil)
	r.write("a.pdf", []byte("x"))
	r.write("a.mp3", []byte("x"))
	r.refused("extract_document", map[string]any{"path": "a.pdf"}, "Plan")
	r.refused("transcribe", map[string]any{"path": "a.mp3"}, "Plan")
	if len(r.gw.seen) != 0 || len(r.asks()) != 0 {
		t.Fatalf("Plan: %d requests, %d cards", len(r.gw.seen), len(r.asks()))
	}
}

func TestGatewayToolsAskRaisesAToolsCardNamingTheFile(t *testing.T) {
	r := newGwRig(t, permrules.Ask, nil)
	r.write("docs/contract.pdf", []byte("%PDF-1.4 secret clause"))
	r.cb.answer = func(backend.PermissionRequest) (backend.Decision, string) {
		return backend.DecisionReject, "not this one"
	}
	_, err := r.call("caller", "extract_document", map[string]any{"path": "docs/contract.pdf"})
	if err == nil || !strings.Contains(err.Error(), "declined") {
		t.Fatalf("err = %v", err)
	}
	asks := r.asks()
	if len(asks) != 1 || asks[0].Tool != "extract_document" {
		t.Fatalf("asks = %+v", asks)
	}
	a := asks[0]
	if !strings.Contains(a.Title, "contract.pdf") || !strings.Contains(a.Title, "gateway") {
		t.Errorf("title = %q", a.Title)
	}
	if a.Metadata["file"] != "docs/contract.pdf" || a.Metadata["reader"] != "local-reader" || a.Metadata["destination"] != "this deployment's gateway" {
		t.Errorf("metadata = %v", a.Metadata)
	}
	if raw, _ := json.Marshal(a); strings.Contains(string(raw), "secret clause") {
		t.Errorf("the card carries the file's content: %s", raw)
	}
	if len(r.gw.calls("/v1/ocr")) != 0 {
		t.Fatal("a declined call sent the file")
	}
	// its class is tools, so Auto routes it like any MCP tool
	dir, _, _ := r.mc.resolveSession("caller")
	for _, tool := range []string{"extract_document", "transcribe"} {
		ask := a
		ask.ID, ask.Tool = "gp_x", tool
		if class, _ := r.mc.askClass(dir, ask); class != "tools" {
			t.Errorf("%s class = %q", tool, class)
		}
	}
	// accepting it sends the file
	r.cb.answer = nil
	r.ok("extract_document", map[string]any{"path": "docs/contract.pdf"})
	if len(r.gw.calls("/v1/ocr")) != 1 {
		t.Fatal("an approved call did not send the file")
	}
	r.write("a.mp3", []byte("x"))
	r.ok("transcribe", map[string]any{"path": "a.mp3"})
	if asks := r.asks(); len(asks) != 3 || asks[2].Tool != "transcribe" || !strings.Contains(asks[2].Title, "transcribe it") {
		t.Fatalf("asks = %+v", asks)
	}
}

func TestGatewayToolsAllowRunsWithNoCard(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	r.write("a.pdf", []byte("x"))
	r.write("a.mp3", []byte("x"))
	r.ok("extract_document", map[string]any{"path": "a.pdf"})
	r.ok("transcribe", map[string]any{"path": "a.mp3"})
	if n := len(r.asks()); n != 0 {
		t.Fatalf("Allow raised %d cards", n)
	}
}

func TestGatewayToolsOnAuto(t *testing.T) {
	setup := func(t *testing.T, classes map[string]string) *gwRig {
		r := newGwRig(t, permrules.Ask, nil)
		dir, _, _ := r.mc.resolveSession("caller")
		if err := r.cb.SetAuto(context.Background(), dir, "caller", classes); err != nil {
			t.Fatal(err)
		}
		r.write("a.pdf", []byte("x"))
		return r
	}
	// the tools class on run: no card
	r := setup(t, map[string]string{"tools": "run"})
	r.ok("extract_document", map[string]any{"path": "a.pdf"})
	if n := len(r.asks()); n != 0 {
		t.Errorf("Auto with tools=run raised %d cards", n)
	}
	// anywhere else a card (Cerea routes it to the reviewer or the person)
	for name, classes := range map[string]map[string]string{
		"tools=ask": {"tools": "ask"}, "no word": {}, "Secret rules only touch outside": {"outside": "rules"},
	} {
		r := setup(t, classes)
		r.ok("extract_document", map[string]any{"path": "a.pdf"})
		if asks := r.asks(); len(asks) != 1 || asks[0].SecretKey != "" {
			t.Errorf("%s: asks = %+v", name, asks)
		}
	}
	// Secret rules (the outside row) with tools run: a call whose own arguments carry a
	// secret's value is a card, naming the key and the file (C73)
	r = setup(t, map[string]string{"tools": "run", "outside": "rules"})
	r.write(".env", []byte("DEPLOY_TOKEN=tok_9f8e7d6c5b4a39281706\n"))
	r.write("tok_9f8e7d6c5b4a39281706.pdf", []byte("x"))
	r.ok("extract_document", map[string]any{"path": "tok_9f8e7d6c5b4a39281706.pdf"})
	asks := r.asks()
	if len(asks) != 1 || asks[0].SecretKey != "DEPLOY_TOKEN" || asks[0].SecretFile != ".env" {
		t.Fatalf("asks = %+v", asks)
	}
}

func TestGatewayToolsLocalDenyOfToolsRefuses(t *testing.T) {
	r := newGwRig(t, permrules.Allow, withDeny("tools"))
	r.write("a.pdf", []byte("x"))
	r.refused("extract_document", map[string]any{"path": "a.pdf"}, "refused")
	if len(r.gw.seen) != 0 {
		t.Fatalf("%d requests reached the gateway", len(r.gw.seen))
	}
}

// --- limits -------------------------------------------------------------------

func TestGatewayToolsRateLimit(t *testing.T) {
	r := newGwRig(t, permrules.Allow, nil)
	for i := 0; i < gatewayCallsPerWindow; i++ {
		r.write("f"+string(rune('a'+i))+".pdf", []byte("x"))
		r.ok("extract_document", map[string]any{"path": "f" + string(rune('a'+i)) + ".pdf"})
	}
	r.write("one-more.pdf", []byte("x"))
	r.refused("extract_document", map[string]any{"path": "one-more.pdf"}, "rate limit")
	if n := len(r.gw.calls("/v1/ocr")); n != gatewayCallsPerWindow {
		t.Fatalf("ocr calls = %d", n)
	}
}

func TestLongAnswersPageThroughOffsetWithoutANewCall(t *testing.T) {
	r := newGwRig(t, permrules.Ask, nil)
	long := strings.Repeat("é", maxGatewayText) // 2 bytes each: 80 KB, with a cut that must land on a boundary
	r.gw.ocr = func(string, map[string]any) (int, string) {
		b, _ := json.Marshal(map[string]any{"pages": []map[string]any{{"index": 0, "markdown": long}}, "usage_info": map[string]any{"pages_processed": 1}})
		return 200, string(b)
	}
	r.write("big.pdf", []byte("x"))
	first := r.ok("extract_document", map[string]any{"path": "big.pdf"})
	if !strings.Contains(first, "Showing bytes 0-") || !strings.Contains(first, "offset=") {
		t.Fatalf("first part header = %q", strings.SplitN(first, "\n", 2)[0])
	}
	if len(first) > maxGatewayText+600 {
		t.Fatalf("first part is %d bytes", len(first))
	}
	var text string
	header := strings.SplitN(first, "\n\n", 2)
	text = header[1]
	next := 0
	for {
		h := header[0]
		i := strings.Index(h, "offset=")
		if i < 0 {
			break
		}
		n := 0
		for _, c := range h[i+len("offset="):] {
			if c < '0' || c > '9' {
				break
			}
			n = n*10 + int(c-'0')
		}
		next = n
		out := r.ok("extract_document", map[string]any{"path": "big.pdf", "offset": next})
		header = strings.SplitN(out, "\n\n", 2)
		text += header[1]
	}
	if !strings.Contains(header[0], "Last part") {
		t.Fatalf("last header = %q", header[0])
	}
	if want := "[page 1]\n" + long; text != want {
		t.Fatalf("paged text is %d bytes, want %d (a cut inside a character, or a part lost)", len(text), len(want))
	}
	// one call to the gateway and one card for the whole read
	if n := len(r.gw.calls("/v1/ocr")); n != 1 {
		t.Errorf("ocr calls = %d", n)
	}
	if n := len(r.asks()); n != 1 {
		t.Errorf("cards = %d", n)
	}
	// past the end
	out := r.ok("extract_document", map[string]any{"path": "big.pdf", "offset": 10 << 20})
	if !strings.Contains(out, "past the end") {
		t.Errorf("answer = %q", out)
	}
	for _, bad := range []any{-1, 1.5, "x"} {
		r.refused("extract_document", map[string]any{"path": "big.pdf", "offset": bad}, "offset must be")
	}
	// a changed file is read anew (the revision is part of the cache key)
	time.Sleep(10 * time.Millisecond)
	r.write("big.pdf", []byte("changed and longer"))
	r.ok("extract_document", map[string]any{"path": "big.pdf"})
	if n := len(r.gw.calls("/v1/ocr")); n != 2 {
		t.Errorf("ocr calls after the file changed = %d", n)
	}
}

func TestGatewayCacheIsBounded(t *testing.T) {
	at := &agentTools{now: time.Now}
	for i := 0; i < gatewayCacheEntries*2; i++ {
		at.gatewayCachePut(string(rune('a'+i)), gatewayCached{at: time.Now().Add(time.Duration(i) * time.Second), text: "t"})
	}
	if n := len(at.gatewayCache); n != gatewayCacheEntries {
		t.Fatalf("entries = %d", n)
	}
	// the oldest went first
	if _, ok := at.gatewayCacheGet(string(rune('a'))); ok {
		t.Error("the oldest entry survived")
	}
	// a stale entry is not served
	at.gatewayCache["old"] = gatewayCached{at: time.Now().Add(-2 * gatewayCacheTTL), text: "t"}
	if _, ok := at.gatewayCacheGet("old"); ok {
		t.Error("an entry past its time was served")
	}
}

func TestRenderGatewayTextShortAnswerIsWhole(t *testing.T) {
	out := renderGatewayText("transcribe", "a.mp3", "transcribed by m", "hi", 0)
	if out != "transcribe a.mp3: transcribed by m. Complete text (2 bytes).\n\nhi" {
		t.Fatalf("%q", out)
	}
}

func TestParsePages(t *testing.T) {
	got, err := parsePages("1-3, 7,2,10-11")
	if err != nil || len(got) != 6 || got[0] != 1 || got[5] != 11 {
		t.Fatalf("%v, %v", got, err)
	}
	if got, err := parsePages("all"); got != nil || err != nil {
		t.Fatalf("all: %v, %v", got, err)
	}
	if compactPages([]int{1, 2, 3, 7, 9, 10}) != "1-3,7,9-10" {
		t.Fatal(compactPages([]int{1, 2, 3, 7, 9, 10}))
	}
}

// the real shim's own path: a fresh bearer, no empty x-bill-to, the tag
func TestShimGatewayDoSendsNoBillToWithoutAGroup(t *testing.T) {
	s, seen := tagShim(t)
	s.creds.Group = ""
	resp, err := s.GatewayDo(context.Background(), http.MethodGet, "/models?include=ocr", "", nil, "ses_1")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if _, has := (*seen)["X-Bill-To"]; has {
		t.Errorf("x-bill-to = %q: an empty group must send no header", seen.Get("x-bill-to"))
	}
	if seen.Get("Authorization") != "Bearer tok" || seen.Get("x-pystino-tag") != "" {
		t.Errorf("headers = %v", *seen)
	}
}
