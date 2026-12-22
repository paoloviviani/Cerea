package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

// These tests pin the on-wire shape of every request this client makes to an
// IdP and how every answer is read, so the implementation underneath
// (hand-written or golang.org/x/oauth2) can change without the wire moving.

// seenRequest is one request a recording token endpoint received.
type seenRequest struct {
	method      string
	contentType string
	authz       string
	form        url.Values
}

// recordingTokenServer answers every POST with (status, body) and records it.
func recordingTokenServer(t *testing.T, status int, body string, hdr map[string]string) (*httptest.Server, func() []seenRequest) {
	t.Helper()
	var mu sync.Mutex
	var seen []seenRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		mu.Lock()
		seen = append(seen, seenRequest{r.Method, r.Header.Get("Content-Type"), r.Header.Get("Authorization"), r.PostForm})
		mu.Unlock()
		for k, v := range hdr {
			w.Header().Set(k, v)
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv, func() []seenRequest {
		mu.Lock()
		defer mu.Unlock()
		return append([]seenRequest(nil), seen...)
	}
}

func assertPublicClientRequest(t *testing.T, r seenRequest) {
	t.Helper()
	if r.method != http.MethodPost {
		t.Errorf("method = %s, want POST", r.method)
	}
	if r.contentType != "application/x-www-form-urlencoded" {
		t.Errorf("content-type = %q", r.contentType)
	}
	// A public client: client_id travels in the body, never as basic auth, and
	// there is no client secret.
	if r.authz != "" {
		t.Errorf("Authorization header sent: %q", r.authz)
	}
	if r.form.Get("client_id") != "opencode-enrollment" {
		t.Errorf("client_id = %q", r.form.Get("client_id"))
	}
	if r.form.Has("client_secret") {
		t.Errorf("client_secret sent")
	}
}

// A stored credential, written by an earlier galopin (JSON literal, not built
// from the struct), still loads and refreshes with the same request, and the
// rotated token and the default lifetime land back in the same file format.
func TestStoredCredentialLoadsAndRefreshesOnTheWire(t *testing.T) {
	srv, seen := recordingTokenServer(t, 200, `{"access_token":"new-at","refresh_token":"rotated-rt","token_type":"Bearer"}`, nil)
	dir := t.TempDir()
	path := filepath.Join(dir, "credentials.json")
	legacy := `{"issuer":"https://idp.example.org","token_endpoint":"` + srv.URL + `/token","client_id":"opencode-enrollment",` +
		`"gateway":"http://unused.example/v1","group":"research","refresh_token":"old-rt","access_token":"stale",` +
		`"expires_in":300,"obtained_at_unix":1000}`
	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	creds, err := loadCredentials(path)
	if err != nil {
		t.Fatal(err)
	}
	sh := newShim(creds, path, filepath.Join(dir, "status.json"), 0)
	if err := sh.refresh(); err != nil {
		t.Fatal(err)
	}
	reqs := seen()
	if len(reqs) != 1 {
		t.Fatalf("token endpoint hit %d times", len(reqs))
	}
	assertPublicClientRequest(t, reqs[0])
	if g := reqs[0].form.Get("grant_type"); g != "refresh_token" {
		t.Errorf("grant_type = %q", g)
	}
	if g := reqs[0].form.Get("refresh_token"); g != "old-rt" {
		t.Errorf("refresh_token = %q", g)
	}
	if reqs[0].form.Has("scope") || reqs[0].form.Has("code") {
		t.Errorf("unexpected fields in refresh request: %v", reqs[0].form)
	}
	saved, err := loadCredentials(path)
	if err != nil {
		t.Fatal(err)
	}
	if saved.AccessToken != "new-at" || saved.RefreshToken != "rotated-rt" {
		t.Errorf("saved tokens wrong: %+v", saved)
	}
	if saved.ExpiresIn != defaultExpiresIn {
		t.Errorf("a response without expires_in must store %d, got %d", defaultExpiresIn, saved.ExpiresIn)
	}
	if saved.Group != "research" || saved.Issuer != "https://idp.example.org" || saved.ObtainedAt <= 1000 {
		t.Errorf("other fields not preserved: %+v", saved)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("credentials mode = %v, want 0600", info.Mode().Perm())
	}
}

// A refresh whose answer carries no new refresh token keeps the old one.
func TestRefreshWithoutRotationKeepsTheRefreshToken(t *testing.T) {
	srv, _ := recordingTokenServer(t, 200, `{"access_token":"new-at","expires_in":120}`, nil)
	dir := t.TempDir()
	path := filepath.Join(dir, "credentials.json")
	creds := expiredCreds(srv.URL)
	sh := newShim(creds, path, filepath.Join(dir, "status.json"), 0)
	if err := sh.refresh(); err != nil {
		t.Fatal(err)
	}
	if creds.RefreshToken != "refresh-abc" || creds.AccessToken != "new-at" || creds.ExpiresIn != 120 {
		t.Fatalf("creds after refresh: %+v", creds)
	}
}

// Every way the token endpoint can refuse a refresh keeps the message and
// classification Cerea and the shim act on.
func TestRefreshErrorsKeepTheirMessagesAndKinds(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		hdr    map[string]string
		check  func(t *testing.T, err error)
	}{
		{"invalid_grant is permanent", 400, `{"error":"invalid_grant","error_description":"token revoked"}`, nil,
			func(t *testing.T, err error) {
				var p *permanentRefreshError
				if !errors.As(err, &p) || p.code != "invalid_grant" {
					t.Fatalf("err = %v", err)
				}
			}},
		{"rate limit carries Retry-After", 429, `{"error":"temporarily_unavailable","error_description":"slow"}`, map[string]string{"Retry-After": "90"},
			func(t *testing.T, err error) {
				var w *refreshWaitError
				if !errors.As(err, &w) || w.RetryAfter() != 90*time.Second {
					t.Fatalf("err = %v", err)
				}
			}},
		{"a proxy's 502 page is retryable", 502, `<html>bad gateway</html>`, nil,
			func(t *testing.T, err error) {
				if err == nil {
					t.Fatal("no error")
				}
				var w *refreshWaitError
				if !errors.As(err, &w) {
					t.Fatalf("not a retryable wait: %v", err)
				}
			}},
		{"other OAuth code is final, with its words", 400, `{"error":"invalid_client","error_description":"unknown client"}`, nil,
			func(t *testing.T, err error) {
				if err == nil || err.Error() != "refresh rejected (invalid_client): unknown client" {
					t.Fatalf("err = %v", err)
				}
			}},
		{"200 with no access token", 200, `{"expires_in":300}`, nil,
			func(t *testing.T, err error) {
				if err == nil || !strings.Contains(err.Error(), "token response carried no access token") {
					t.Fatalf("err = %v", err)
				}
			}},
		// x/oauth2 reports a 2xx answer carrying an "error" field as a
		// RetrieveError. The old client read it as a response with no access
		// token: untyped and retryable, so it must never become permanent.
		{"200 with invalid_grant stays untyped, not permanent", 200, `{"error":"invalid_grant"}`, nil,
			func(t *testing.T, err error) {
				var p *permanentRefreshError
				var o *oauth2Error
				if err == nil || errors.As(err, &p) || errors.As(err, &o) ||
					!strings.Contains(err.Error(), "token response carried no access token") {
					t.Fatalf("err = %T %v", err, err)
				}
			}},
		{"200 with temporarily_unavailable stays untyped", 200, `{"error":"temporarily_unavailable"}`, nil,
			func(t *testing.T, err error) {
				var p *permanentRefreshError
				var o *oauth2Error
				if err == nil || errors.As(err, &p) || errors.As(err, &o) ||
					!strings.Contains(err.Error(), "token response carried no access token") {
					t.Fatalf("err = %T %v", err, err)
				}
			}},
		// The one wording that moved: x/oauth2 reads a non-JSON 200 as a form body,
		// finds no access token in it, and says so (the hand-written client said
		// "parsing token response"). Still a clear failure, never a sign-in.
		{"200 with junk", 200, `not json`, nil,
			func(t *testing.T, err error) {
				if err == nil || !strings.Contains(err.Error(), "token response") {
					t.Fatalf("err = %v", err)
				}
			}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv, _ := recordingTokenServer(t, c.status, c.body, c.hdr)
			dir := t.TempDir()
			sh := newShim(expiredCreds(srv.URL), filepath.Join(dir, "credentials.json"), filepath.Join(dir, "status.json"), 0)
			c.check(t, sh.refresh())
		})
	}
}

// The oauth2Error a failed exchange yields carries code, status and
// Retry-After, for the device poll loop and the shim to branch on.
func TestExchangeErrorIsTyped(t *testing.T) {
	srv, _ := recordingTokenServer(t, 429, `{"error":"slow_down","error_description":"d"}`, map[string]string{"Retry-After": "7"})
	_, err := exchange(context.Background(), srv.URL, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {"x"}, "client_id": {"opencode-enrollment"}})
	var oerr *oauth2Error
	if !errors.As(err, &oerr) {
		t.Fatalf("err = %T %v", err, err)
	}
	if oerr.Code != "slow_down" || oerr.Description != "d" || oerr.Status != 429 || oerr.RetryAfter != 7*time.Second {
		t.Fatalf("typed error wrong: %+v", oerr)
	}
	if got := oerr.Error(); got != "token endpoint refused: slow_down (d)" {
		t.Fatalf("message = %q", got)
	}
}

// The browser flow's two requests: the authorize URL the user is shown, and
// the code exchange, with PKCE S256 tying them together.
func TestLoopbackFlowWireFormat(t *testing.T) {
	t.Setenv(noBrowserEnv, "1")
	srv, seen := recordingTokenServer(t, 200, `{"access_token":"at","refresh_token":"rt"}`, nil)
	doc := &discovery{AuthorizationEndpoint: srv.URL + "/auth", TokenEndpoint: srv.URL + "/token"}

	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	real := os.Stderr
	os.Stderr = w
	t.Cleanup(func() { os.Stderr = real })
	type result struct {
		tokens *tokenSet
		err    error
	}
	done := make(chan result, 1)
	go func() {
		tok, err := runLoopbackFlow(context.Background(), doc, "opencode-enrollment")
		done <- result{tok, err}
	}()
	var authURL string
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		if rest, ok := strings.CutPrefix(sc.Text(), "authorize-url: "); ok {
			authURL = rest
			break
		}
	}
	os.Stderr = real
	u, err := url.Parse(authURL)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(authURL, srv.URL+"/auth?") {
		t.Fatalf("authorize URL = %q", authURL)
	}
	q := u.Query()
	want := map[string]string{"response_type": "code", "client_id": "opencode-enrollment", "scope": enrollScopes, "code_challenge_method": "S256"}
	for k, v := range want {
		if q.Get(k) != v {
			t.Errorf("authorize %s = %q, want %q", k, q.Get(k), v)
		}
	}
	for _, k := range []string{"state", "nonce", "code_challenge", "redirect_uri"} {
		if q.Get(k) == "" {
			t.Errorf("authorize URL lacks %s", k)
		}
	}
	if !strings.HasPrefix(q.Get("redirect_uri"), "http://127.0.0.1:") || !strings.HasSuffix(q.Get("redirect_uri"), "/callback") {
		t.Errorf("redirect_uri = %q", q.Get("redirect_uri"))
	}
	if q.Get("state") == q.Get("nonce") {
		t.Errorf("state and nonce must be independent")
	}
	resp, err := http.Get(q.Get("redirect_uri") + "?code=the-code&state=" + url.QueryEscape(q.Get("state")))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	got := <-done
	if got.err != nil {
		t.Fatal(got.err)
	}
	if got.tokens.AccessToken != "at" || got.tokens.RefreshToken != "rt" || got.tokens.ExpiresIn != defaultExpiresIn {
		t.Fatalf("tokens = %+v", got.tokens)
	}
	reqs := seen()
	if len(reqs) != 1 {
		t.Fatalf("token endpoint hit %d times", len(reqs))
	}
	assertPublicClientRequest(t, reqs[0])
	f := reqs[0].form
	if f.Get("grant_type") != "authorization_code" || f.Get("code") != "the-code" || f.Get("redirect_uri") != q.Get("redirect_uri") {
		t.Errorf("exchange form = %v", f)
	}
	verifier := f.Get("code_verifier")
	if len(verifier) < 43 || len(verifier) > 128 {
		t.Fatalf("verifier length %d outside RFC 7636", len(verifier))
	}
	sum := sha256.Sum256([]byte(verifier))
	if base64.RawURLEncoding.EncodeToString(sum[:]) != q.Get("code_challenge") {
		t.Errorf("code_verifier does not hash to the code_challenge")
	}
	if f.Has("state") || f.Has("scope") || f.Has("nonce") {
		t.Errorf("unexpected fields in code exchange: %v", f)
	}
}

// The loopback flow refuses a callback for another state and surfaces an IdP
// refusal, and the verifier is fresh per flow.
func TestLoopbackCallbackRefusals(t *testing.T) {
	for _, c := range []struct{ name, query, want string }{
		{"wrong state", "code=x&state=nope", "state mismatch"},
		{"idp error", "error=access_denied&error_description=no&state=S", "identity provider refused: access_denied (no)"},
		{"no code", "state=S", "no code"},
	} {
		t.Run(c.name, func(t *testing.T) {
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			errc := make(chan error, 1)
			go func() { _, err := loopbackCallback(ln, "S", 5*time.Second); errc <- err }()
			resp, err := http.Get("http://" + ln.Addr().String() + "/callback?" + c.query)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if err := <-errc; err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q", err, c.want)
			}
		})
	}
}

// The device flow's two requests: the authorization request and the polls.
func TestDeviceFlowWireFormat(t *testing.T) {
	var mu sync.Mutex
	var authz, poll seenRequest
	mux := http.NewServeMux()
	rec := func(dst *seenRequest, r *http.Request) {
		_ = r.ParseForm()
		mu.Lock()
		*dst = seenRequest{r.Method, r.Header.Get("Content-Type"), r.Header.Get("Authorization"), r.PostForm}
		mu.Unlock()
	}
	mux.HandleFunc("/device", func(w http.ResponseWriter, r *http.Request) {
		rec(&authz, r)
		_ = json.NewEncoder(w).Encode(map[string]any{"device_code": "dc", "user_code": "AAAA-BBBB", "verification_uri": "https://idp.example.org/device", "interval": 1, "expires_in": 600})
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		rec(&poll, r)
		_, _ = w.Write([]byte(`{"access_token":"at","refresh_token":"rt"}`))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	doc := &discovery{TokenEndpoint: srv.URL + "/token", DeviceAuthorizationEndpoint: srv.URL + "/device"}
	tokens, err := runDeviceFlowWithHooks(context.Background(), doc, "opencode-enrollment", noopHooks())
	if err != nil {
		t.Fatal(err)
	}
	if tokens.ExpiresIn != defaultExpiresIn {
		t.Errorf("ExpiresIn = %d", tokens.ExpiresIn)
	}
	assertPublicClientRequest(t, authz)
	if authz.form.Get("scope") != enrollScopes || len(authz.form) != 2 {
		t.Errorf("device authorization form = %v", authz.form)
	}
	assertPublicClientRequest(t, poll)
	if poll.form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:device_code" || poll.form.Get("device_code") != "dc" {
		t.Errorf("poll form = %v", poll.form)
	}
	if poll.form.Has("code") || poll.form.Has("scope") || len(poll.form) != 3 {
		t.Errorf("poll form has extra fields: %v", poll.form)
	}
}

// Device authorization answers that are unusable are refused with the same words.
func TestRequestDeviceCodeValidation(t *testing.T) {
	for _, c := range []struct{ name, body, want string }{
		{"no codes", `{"verification_uri":"https://x"}`, "missing the device or user code"},
		{"no uri", `{"device_code":"d","user_code":"u"}`, "names no verification URI"},
		{"junk", `nope`, "parsing device authorization response"},
	} {
		t.Run(c.name, func(t *testing.T) {
			srv, _ := recordingTokenServer(t, 200, c.body, nil)
			_, err := requestDeviceCode(context.Background(), srv.URL, "opencode-enrollment", enrollScopes)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q", err, c.want)
			}
		})
	}
	// A response with only the complete URI falls back to it.
	srv, _ := recordingTokenServer(t, 200, `{"device_code":"d","user_code":"u","verification_uri_complete":"https://x/?c=u"}`, nil)
	a, err := requestDeviceCode(context.Background(), srv.URL, "opencode-enrollment", enrollScopes)
	if err != nil || a.VerificationURI != "https://x/?c=u" {
		t.Fatalf("fallback failed: %+v %v", a, err)
	}
	// A refusal is typed with the endpoint's label, status and Retry-After.
	srv, _ = recordingTokenServer(t, 429, `busy`, map[string]string{"Retry-After": "3"})
	_, err = requestDeviceCode(context.Background(), srv.URL, "opencode-enrollment", enrollScopes)
	var oerr *oauth2Error
	if !errors.As(err, &oerr) || oerr.Status != 429 || oerr.RetryAfter != 3*time.Second || err.Error() != "device authorization endpoint answered HTTP 429" {
		t.Fatalf("err = %v (%+v)", err, oerr)
	}
}

// asOAuthError recognises x/oauth2's "no access token" failure by its words,
// which are not a typed error. If a newer x/oauth2 rewords it, this fails
// here, loudly, instead of the failure quietly turning into "parsing token
// response" in production.
func TestOAuth2MissingAccessTokenWordingIsStillMatched(t *testing.T) {
	srv, _ := recordingTokenServer(t, 200, `{"expires_in":300}`, map[string]string{"Content-Type": "application/json"})
	cfg := oauthConfig("opencode-enrollment", oauth2.Endpoint{TokenURL: srv.URL}, "")
	_, err := cfg.TokenSource(oauthContext(context.Background()), &oauth2.Token{RefreshToken: "r"}).Token()
	if err == nil {
		t.Fatal("x/oauth2 accepted a response with no access token")
	}
	if !strings.Contains(err.Error(), "missing access_token") {
		t.Fatalf("x/oauth2 now words the failure %q: update asOAuthError's match", err)
	}
	if got := asOAuthError("token endpoint", "token request", "parsing token response", err); got.Error() != "token response carried no access token" {
		t.Fatalf("asOAuthError = %q", got)
	}
}
