package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

// discovery is the slice of the IdP metadata this client actually uses. The
// device endpoint is optional: older IdPs predate RFC 8628, and its absence
// is what steers a headless box back toward the loopback error, not a guess.
type discovery struct {
	AuthorizationEndpoint       string `json:"authorization_endpoint"`
	TokenEndpoint               string `json:"token_endpoint"`
	DeviceAuthorizationEndpoint string `json:"device_authorization_endpoint"`
	// RevocationEndpoint (RFC 7009) is where a revoked machine revokes its
	// own refresh token; optional, since not every IdP advertises one.
	RevocationEndpoint string `json:"revocation_endpoint"`
	// ScopesSupported and GrantTypesSupported are what enroll narrows its
	// scope request by: some IdPs (Infomaniak) answer invalid_scope to a
	// scope they do not list, however standard it is elsewhere.
	ScopesSupported     []string `json:"scopes_supported"`
	GrantTypesSupported []string `json:"grant_types_supported"`
	// DeviceEndpointDerived is true when DeviceAuthorizationEndpoint was not
	// advertised but derived (deriveDeviceEndpoint), so enroll can say so.
	DeviceEndpointDerived bool `json:"-"`
}

// doorkeeperAuthorize and doorkeeperDevice are where Doorkeeper, the OAuth
// server inside GitLab, serves the authorization and device authorization
// endpoints. GitLab's discovery lists the device_code grant but leaves
// device_authorization_endpoint out (gitlab.linksfoundation.com, 2026-10-12;
// a POST to /oauth/authorize_device there answers 401 for an unknown client,
// not 404), so a headless enroll stopped at "no device endpoint advertised".
const (
	doorkeeperAuthorize = "/oauth/authorize"
	doorkeeperDevice    = "/oauth/authorize_device"
)

// deriveDeviceEndpoint fills a missing device authorization endpoint for a
// provider that says it supports the device grant and whose authorization
// endpoint has Doorkeeper's shape. Nothing is guessed for any other
// provider: an endpoint that is neither advertised nor Doorkeeper's is
// --device-endpoint's to name.
func deriveDeviceEndpoint(doc *discovery) {
	if doc.DeviceAuthorizationEndpoint != "" || !supportsDeviceGrant(doc.GrantTypesSupported) {
		return
	}
	base, ok := strings.CutSuffix(strings.TrimSuffix(doc.AuthorizationEndpoint, "/"), doorkeeperAuthorize)
	if !ok || base == "" || strings.ContainsAny(base, "?#") {
		return
	}
	doc.DeviceAuthorizationEndpoint = base + doorkeeperDevice
	doc.DeviceEndpointDerived = true
}

func supportsDeviceGrant(grants []string) bool {
	for _, g := range grants {
		if g == "device_code" || g == "urn:ietf:params:oauth:grant-type:device_code" {
			return true
		}
	}
	return false
}

// applyDeviceEndpointOverride is --device-endpoint: it replaces what
// discovery advertised or deriveDeviceEndpoint derived. https only, except
// a loopback host (a development IdP); an empty value changes nothing.
func applyDeviceEndpointOverride(doc *discovery, override string) error {
	if override == "" {
		return nil
	}
	u, err := url.Parse(override)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return fmt.Errorf("--device-endpoint must be an absolute https URL, got %q", override)
	}
	if u.Scheme == "http" && !isLoopbackHost(u.Hostname()) {
		return fmt.Errorf("--device-endpoint must use https (plain http only for a loopback host), got %q", override)
	}
	doc.DeviceAuthorizationEndpoint = override
	doc.DeviceEndpointDerived = false
	return nil
}

func isLoopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// oauth2Error is an RFC 6749 §5.2 error body (error + error_description).
// Typed so callers can act on the code, never parse prose.
type oauth2Error struct {
	Code        string
	Description string
	label       string
	// Status is the HTTP status the error came with (0 when built by hand).
	Status int
	// RetryAfter is the server's Retry-After, zero when it sent none.
	RetryAfter time.Duration
}

func (e *oauth2Error) Error() string {
	if e.Code == "" {
		return fmt.Sprintf("%s answered HTTP %d", e.label, e.Status)
	}
	return fmt.Sprintf("%s refused: %s (%s)", e.label, e.Code, e.Description)
}

// oauthErrorFromBody builds the typed error for a non-200 answer. A body with
// no OAuth error (a proxy's 429 or 502 page) is still typed, so callers can
// see its status and Retry-After and back off, not just fail.
func oauthErrorFromBody(label string, body []byte, status int, header http.Header) error {
	var parsed struct {
		Error       string `json:"error"`
		Description string `json:"error_description"`
	}
	e := &oauth2Error{label: label, Status: status, RetryAfter: parseRetryAfter(header.Get("Retry-After"), time.Now())}
	if json.Unmarshal(body, &parsed) == nil && parsed.Error != "" {
		e.Code, e.Description = parsed.Error, parsed.Description
	}
	return e
}

// parseRetryAfter reads a Retry-After value: whole seconds or an HTTP date
// (RFC 9110 §10.2.3). Zero for none, junk, or a date already past.
func parseRetryAfter(v string, now time.Time) time.Duration {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	if secs, err := strconv.ParseInt(v, 10, 64); err == nil {
		if secs <= 0 {
			return 0
		}
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		if d := t.Sub(now); d > 0 {
			return d
		}
	}
	return 0
}

// retryable reports a passing condition the caller should wait out: the
// server is rate-limiting or briefly unable (temporarily_unavailable, 429,
// 5xx, server_error). Not a verdict on the grant.
func (e *oauth2Error) retryable() bool {
	return e.Code == "temporarily_unavailable" || e.Code == "server_error" ||
		e.Status == http.StatusTooManyRequests || e.Status >= 500
}

// permanent reports whether this refusal is the token endpoint's final word
// on the grant, not a passing condition. invalid_grant (RFC 6749 §5.2) is
// the one code specifically defined for "the provided authorization grant
// ... is invalid, expired, revoked" — whether the refresh token died from
// idle timeout, an IdP redeploy, or the enrollment being deleted server
// side, no retry changes the answer. Every other code (server_error,
// temporarily_unavailable, a 5xx dressed up as an OAuth body) is worth
// retrying.
func (e *oauth2Error) permanent() bool {
	return e.Code == "invalid_grant"
}

// permanentRefreshError is what a refresh becomes once the token endpoint
// has given its final word: the shim must stop pretending a retry could
// help and tell the human what to do instead.
//
// Cerea classifies gateway errors by matching
// /invalid_grant|enrollment (?:has )?expired|enrollment (?:was )?revoked/i
// against the message text — keep the invalid_grant token and the
// "expired or was revoked" wording if this message ever changes.
type permanentRefreshError struct {
	code string
}

func (e *permanentRefreshError) Error() string {
	return fmt.Sprintf(
		"This machine's sign-in to the gateway expired or was revoked (%s). "+
			"Sign in again with 'galopin auth login' — re-enroll with 'galopin enroll' only if revoked.",
		e.code,
	)
}

// tokenSet is one successful token response, both flows alike. expiresIn
// arrives in seconds; an IdP that omits it gets the conservative default so
// the shim refreshes early rather than serving a dead token.
type tokenSet struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int    `json:"expires_in"`
}

const defaultExpiresIn = 300

// enrollScopes is the scope set both flows want. groups is not
// decoration: without it the ledger bills nobody (ADR 0084) and
// /v1/billing/groups answers empty. offline_access is the whole point of
// the serve shim: it holds a refresh credential so opencode never sees
// a token, and without the scope requested (and the IdP consenting) no
// refresh token is issued — enroll fails loudly on its absence.
//
// It is the ceiling, not always the request: see requestScopes.
const enrollScopes = "openid profile email groups offline_access"

// requestScopes is enrollScopes narrowed to what the issuer's discovery
// lists, openid always kept; dropped names what was left out. A document
// with no scopes_supported says nothing, so the full set goes out as before.
//
// offline_access dropped here is not the end of refresh: an IdP that grants
// refresh_token without the scope (Infomaniak) issues one anyway, which is
// why enroll checks the token response rather than the discovery.
func requestScopes(doc *discovery) (scope string, dropped []string) {
	wanted := strings.Fields(enrollScopes)
	if len(doc.ScopesSupported) == 0 {
		return enrollScopes, nil
	}
	listed := make(map[string]bool, len(doc.ScopesSupported))
	for _, s := range doc.ScopesSupported {
		listed[s] = true
	}
	kept := make([]string, 0, len(wanted))
	for _, s := range wanted {
		if s == "openid" || listed[s] {
			kept = append(kept, s)
		} else {
			dropped = append(dropped, s)
		}
	}
	return strings.Join(kept, " "), dropped
}

// noRefreshTokenError is enroll's refusal when the token response carries no
// refresh token: the machine would sign in once and die with its first
// access token, so no enrollment is written. offline names whether
// offline_access went out in the request, to point at the right remedy.
func noRefreshTokenError(offline bool, clientID string) error {
	if offline {
		return fmt.Errorf("the IdP issued no refresh token although offline_access was requested, "+
			"so this machine could not stay signed in; allow refresh tokens (offline access) "+
			"for client %s at the IdP, then enroll again", clientID)
	}
	return fmt.Errorf("the IdP issued no refresh token (it does not list offline_access, and issues "+
		"none without it), so this machine could not stay signed in; enable refresh tokens "+
		"for client %s at the IdP, then enroll again", clientID)
}

// httpClient is the one place timeouts are set: every IdP and gateway call
// goes through here, so no flow can hang forever on a black-holed address.
var httpClient = &http.Client{Timeout: 30 * time.Second}

func fetchDiscovery(ctx context.Context, issuer string) (*discovery, error) {
	metaURL := strings.TrimSuffix(issuer, "/") + "/.well-known/openid-configuration"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, metaURL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetching discovery from %s: %w", metaURL, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("discovery at %s answered HTTP %d", metaURL, resp.StatusCode)
	}
	var doc discovery
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		return nil, fmt.Errorf("parsing discovery document: %w", err)
	}
	if doc.TokenEndpoint == "" {
		return nil, fmt.Errorf("discovery document names no token endpoint")
	}
	deriveDeviceEndpoint(&doc)
	return &doc, nil
}

// randomHex is state/nonce material: unpredictable per flow, single use.
func randomHex(bytes int) (string, error) {
	raw := make([]byte, bytes)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// oauthContext hands golang.org/x/oauth2 this client's http.Client through its
// HTTPClient context key, so every request it makes keeps the one 30-second
// timeout httpClient sets (x/oauth2 would otherwise use http.DefaultClient,
// which has none), wrapped in jsonBodyTransport.
func oauthContext(ctx context.Context) context.Context {
	c := *httpClient
	c.Transport = jsonBodyTransport{base: httpClient.Transport}
	return context.WithValue(ctx, oauth2.HTTPClient, &c)
}

// jsonBodyTransport keeps one behaviour of the hand-written client that
// x/oauth2 does not have: it read every IdP answer as JSON, whatever the
// Content-Type. x/oauth2 decodes text/plain and form-encoded answers as a
// query string, so an IdP (or a proxy in front of one) that sends a JSON body
// labelled text/plain, or no type, would stop signing in. A body that starts
// with '{' is JSON and is relabelled application/json; anything else is left
// alone, so a form-encoded answer still decodes the way x/oauth2 does it.
type jsonBodyTransport struct{ base http.RoundTripper }

func (t jsonBodyTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err != nil {
		return resp, err
	}
	if ct := resp.Header.Get("Content-Type"); strings.HasPrefix(ct, "application/json") {
		return resp, nil
	}
	body, rerr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	resp.Body.Close()
	resp.Body = io.NopCloser(bytes.NewReader(body))
	if rerr != nil {
		resp.Body = io.NopCloser(&errReader{rerr})
		return resp, nil
	}
	if trimmed := bytes.TrimLeft(body, " \t\r\n"); len(trimmed) > 0 && trimmed[0] == '{' {
		resp.Header.Set("Content-Type", "application/json")
	}
	return resp, nil
}

type errReader struct{ err error }

func (e *errReader) Read([]byte) (int, error) { return 0, e.err }

// oauthConfig is the x/oauth2 Config for one public client. AuthStyleInParams
// pins client_id into the form body: AuthStyleAutoDetect would first try HTTP
// basic auth, which changes what an IdP sees and is wrong for a public client
// with no secret.
func oauthConfig(clientID string, endpoint oauth2.Endpoint, scope string) *oauth2.Config {
	endpoint.AuthStyle = oauth2.AuthStyleInParams
	return &oauth2.Config{ClientID: clientID, Endpoint: endpoint, Scopes: strings.Fields(scope)}
}

// asOAuthError turns what x/oauth2 returned into this client's own error
// types, so the message and kind every caller acts on stay exactly what they
// were: *oauth2Error for a refusal (code, status, Retry-After; the shim and
// the device poll branch on it), and the old wording for a transport or parse
// failure. label names the endpoint in the message.
func asOAuthError(label, transport, parse string, err error) error {
	var rerr *oauth2.RetrieveError
	if errors.As(err, &rerr) {
		// x/oauth2 also reports a 2xx answer that carries an "error" field as a
		// RetrieveError. The hand-written client read that as a token response
		// with no access token: untyped, so retryable. Keep it that way: typed,
		// {"error":"invalid_grant"} would become permanent and sign the machine out.
		if rerr.Response != nil && rerr.Response.StatusCode/100 == 2 {
			return fmt.Errorf("token response carried no access token")
		}
		e := &oauth2Error{label: label, Code: rerr.ErrorCode, Description: rerr.ErrorDescription}
		if rerr.Response != nil {
			e.Status = rerr.Response.StatusCode
			e.RetryAfter = parseRetryAfter(rerr.Response.Header.Get("Retry-After"), time.Now())
		}
		return e
	}
	var uerr *url.Error
	if errors.As(err, &uerr) {
		return fmt.Errorf("%s: %w", transport, err)
	}
	if strings.Contains(err.Error(), "missing access_token") {
		return fmt.Errorf("token response carried no access token")
	}
	return fmt.Errorf("%s: %w", parse, err)
}

// tokenSetFromOAuth2 maps an x/oauth2 token back to the on-disk shape. A
// token with no expires_in gets the conservative default, as before.
func tokenSetFromOAuth2(tok *oauth2.Token) *tokenSet {
	ts := &tokenSet{AccessToken: tok.AccessToken, RefreshToken: tok.RefreshToken, ExpiresIn: int(tok.ExpiresIn)}
	if ts.ExpiresIn <= 0 {
		ts.ExpiresIn = defaultExpiresIn
	}
	return ts
}

// refreshTokens trades a refresh token for a fresh access token through
// x/oauth2. Config.TokenSource returns a reuse wrapper, but it is built per
// call around a token with no access token, so it never serves a cached
// token: every call refreshes. The shim owns the real cache, the lock, the
// cross-process adoption of a token another galopin rotated, and the
// rate-limit backoff, and its credentials file is the durable store. When the
// server does not rotate, x/oauth2 returns the refresh token it was given.
func refreshTokens(ctx context.Context, tokenEndpoint, clientID, refreshToken string) (*tokenSet, error) {
	cfg := oauthConfig(clientID, oauth2.Endpoint{TokenURL: tokenEndpoint}, "")
	tok, err := cfg.TokenSource(oauthContext(ctx), &oauth2.Token{RefreshToken: refreshToken}).Token()
	if err != nil {
		return nil, asOAuthError("token endpoint", "token request", "parsing token response", err)
	}
	return tokenSetFromOAuth2(tok), nil
}

// exchange posts one raw token request and decodes the success body. It is
// what the device flow's polling loop uses, and only that: x/oauth2's
// DeviceAccessToken polls on its own timer (no Retry-After or 429/5xx
// backoff, no clock hook for the tests, and it ends the wait on the first
// non-standard error), and its Config.Exchange cannot send a device_code
// grant without a stray empty code field. Error bodies follow RFC 6749
// (error/error_description), returned typed as *oauth2Error so callers can
// branch on the code instead of matching strings.
func exchange(ctx context.Context, tokenEndpoint string, form url.Values) (*tokenSet, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint,
		strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("token request: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("reading token response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, oauthErrorFromBody("token endpoint", body, resp.StatusCode, resp.Header)
	}
	var tokens tokenSet
	if err := json.Unmarshal(body, &tokens); err != nil {
		return nil, fmt.Errorf("parsing token response: %w", err)
	}
	if tokens.AccessToken == "" {
		return nil, fmt.Errorf("token response carried no access token")
	}
	if tokens.ExpiresIn <= 0 {
		tokens.ExpiresIn = defaultExpiresIn
	}
	return &tokens, nil
}

// loopbackCallback waits for the single authorize redirect. The listener is
// already bound (ephemeral port) so the redirect URI is exact before the
// browser ever opens; anything that is not our state or not a code is a
// refusal, never a guess.
func loopbackCallback(listener net.Listener, state string, timeout time.Duration) (string, error) {
	type result struct {
		code string
		err  error
	}
	done := make(chan result, 1)
	server := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/callback" {
				http.NotFound(w, r)
				return
			}
			query := r.URL.Query()
			if query.Get("state") != state {
				done <- result{err: fmt.Errorf("callback state mismatch: not the flow this client started")}
				fmt.Fprint(w, "Login failed: mismatched state. You can close this tab.")
				return
			}
			if oauthErr := query.Get("error"); oauthErr != "" {
				done <- result{err: fmt.Errorf("identity provider refused: %s (%s)", oauthErr, query.Get("error_description"))}
				fmt.Fprint(w, "Login refused by the identity provider. You can close this tab.")
				return
			}
			code := query.Get("code")
			if code == "" {
				done <- result{err: fmt.Errorf("callback carried no code")}
				fmt.Fprint(w, "Login failed: no code. You can close this tab.")
				return
			}
			done <- result{code: code}
			fmt.Fprint(w, "Signed in — return to the terminal. You can close this tab.")
		}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		_ = server.Serve(listener)
	}()
	defer server.Close()
	select {
	case res := <-done:
		return res.code, res.err
	case <-time.After(timeout):
		return "", fmt.Errorf("timed out waiting for the browser callback")
	}
}

// noBrowserEnv is set by the Cerea desktop app, which opens the sign-in page itself in its own
// window (already signed in there) instead of the system browser. galopin then prints the page's
// address on a line of its own, `authorize-url: <url>`, and opens nothing.
const noBrowserEnv = "GALOPIN_NO_BROWSER"

func noBrowser() bool { return os.Getenv(noBrowserEnv) == "1" }

// openBrowser is best effort on every platform: the URL is always printed,
// so a box whose opener is missing (or lies) still completes by pasting.
func openBrowser(url string) {
	if noBrowser() {
		return
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
			return
		}
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}

// runLoopbackFlow performs the authorization-code + PKCE exchange against a
// loopback redirect. The ephemeral port is bound first so redirect_uri is
// exact — the IdPs register loopback-with-any-port, and the contract is this
// shape: http://127.0.0.1:<port>/callback.
func runLoopbackFlow(ctx context.Context, doc *discovery, clientID string) (*tokenSet, error) {
	if doc.AuthorizationEndpoint == "" {
		return nil, fmt.Errorf("no authorization endpoint in discovery: this IdP cannot do the browser flow")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("binding loopback listener: %w", err)
	}
	defer listener.Close()
	redirectURI := "http://" + listener.Addr().String() + "/callback"

	// PKCE and the code exchange are x/oauth2's. GenerateVerifier mints 32
	// random bytes (a 43-character verifier; the hand-written one was 64
	// characters, both inside RFC 7636's 43-128).
	verifier := oauth2.GenerateVerifier()
	state, err := randomHex(16)
	if err != nil {
		return nil, fmt.Errorf("minting state: %w", err)
	}
	nonce, err := randomHex(16)
	if err != nil {
		return nil, fmt.Errorf("minting nonce: %w", err)
	}

	scope, _ := requestScopes(doc)
	cfg := oauthConfig(clientID, oauth2.Endpoint{AuthURL: doc.AuthorizationEndpoint, TokenURL: doc.TokenEndpoint}, scope)
	cfg.RedirectURL = redirectURI
	// nonce is OpenID Connect, not OAuth 2.0, so x/oauth2 has no option for it:
	// SetAuthURLParam carries it. Plain PKCE is never offered, only S256.
	authURL := cfg.AuthCodeURL(state, oauth2.S256ChallengeOption(verifier), oauth2.SetAuthURLParam("nonce", nonce))
	if noBrowser() {
		fmt.Fprintf(os.Stderr, "authorize-url: %s\n", authURL)
	} else {
		fmt.Fprintf(os.Stderr, "opening your browser at:\n  %s\n", authURL)
	}
	openBrowser(authURL)

	code, err := loopbackCallback(listener, state, 5*time.Minute)
	if err != nil {
		return nil, err
	}
	tok, err := cfg.Exchange(oauthContext(ctx), code, oauth2.VerifierOption(verifier))
	if err != nil {
		return nil, asOAuthError("token endpoint", "token request", "parsing token response", err)
	}
	return tokenSetFromOAuth2(tok), nil
}

// hasDisplay reports whether a browser opener has any chance of working.
// darwin and windows always can; elsewhere a display server must be present.
func hasDisplay() bool {
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		return true
	}
	return os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != ""
}
