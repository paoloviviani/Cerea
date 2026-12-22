package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"golang.org/x/oauth2"
)

// deviceAuthorization is the RFC 8628 §3.2 response. Interval and expiry are
// defaulted here, not at use sites: an IdP that omits them gets the
// specification's own floor (5s polling) and its suggested lifetime (600s),
// so a sparse response still produces a correct loop.
type deviceAuthorization struct {
	DeviceCode              string `json:"device_code"`
	UserCode                string `json:"user_code"`
	VerificationURI         string `json:"verification_uri"`
	VerificationURIComplete string `json:"verification_uri_complete"`
	ExpiresIn               int    `json:"expires_in"`
	Interval                int    `json:"interval"`
}

// requestDeviceCode starts the device flow. Errors carry the endpoint's own
// RFC 6749 words (invalid_client, ...) via the same typed error the token
// endpoint produces, so a refused client_id reads as the refusal it is.
//
// The request is written by hand, not by x/oauth2's Config.DeviceAuth: that
// builds its request without the caller's context (http.NewRequest), so
// Ctrl-C or a deadline would not cancel it. The config still supplies the
// request's form (client_id, scope) and the answer is decoded into the same
// shape its response type has.
func requestDeviceCode(ctx context.Context, endpoint, clientID, scope string) (*deviceAuthorization, error) {
	cfg := oauthConfig(clientID, oauth2.Endpoint{DeviceAuthURL: endpoint}, scope)
	form := url.Values{"client_id": {cfg.ClientID}, "scope": {strings.Join(cfg.Scopes, " ")}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.Endpoint.DeviceAuthURL,
		strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("device authorization request: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("reading device authorization response: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, oauthErrorFromBody("device authorization endpoint", body, resp.StatusCode, resp.Header)
	}
	var authz deviceAuthorization
	if err := json.Unmarshal(body, &authz); err != nil {
		return nil, fmt.Errorf("parsing device authorization response: %w", err)
	}
	if authz.DeviceCode == "" || authz.UserCode == "" {
		return nil, fmt.Errorf("device authorization response is missing the device or user code")
	}
	if authz.VerificationURI == "" && authz.VerificationURIComplete == "" {
		return nil, fmt.Errorf("device authorization response names no verification URI")
	}
	// A response carrying only verification_uri_complete still names a page:
	// fall back rather than refusing a IdP that is merely terse.
	if authz.VerificationURI == "" {
		authz.VerificationURI = authz.VerificationURIComplete
	}
	if authz.Interval <= 0 {
		authz.Interval = 5
	}
	if authz.ExpiresIn <= 0 {
		authz.ExpiresIn = 600
	}
	return &authz, nil
}

// deviceFlowHooks isolates the two things a unit test replaces: the wall
// clock and the wait between polls. Production hooks sleep the real
// interval and read the real clock; tests no-op the sleep and move time by
// hand, so the poll loop is exercised in milliseconds.
type deviceFlowHooks struct {
	sleep func(context.Context, time.Duration) error
	now   func() time.Time
}

func defaultDeviceHooks() deviceFlowHooks {
	return deviceFlowHooks{
		sleep: func(ctx context.Context, d time.Duration) error {
			timer := time.NewTimer(d)
			defer timer.Stop()
			select {
			case <-timer.C:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		now: time.Now,
	}
}

// runDeviceFlowWithHooks polls until the human approves at the verification
// URI, the code expires, or the issuer refuses. The sleep comes before the
// first poll on purpose: RFC 8628 §3.5 says the client waits at least
// interval between polls, and polling immediately after printing the code
// races the human who has not reached the browser yet.
func runDeviceFlowWithHooks(ctx context.Context, doc *discovery, clientID string, hooks deviceFlowHooks) (*tokenSet, error) {
	scope, _ := requestScopes(doc)
	authz, err := requestDeviceCode(ctx, doc.DeviceAuthorizationEndpoint, clientID, scope)
	if err != nil {
		return nil, err
	}
	interval := time.Duration(authz.Interval) * time.Second
	deadline := hooks.now().Add(time.Duration(authz.ExpiresIn) * time.Second)

	// The complete URL carries the code as a query parameter, so one paste
	// does what open-plus-type does (Keycloak and Authelia both issue it —
	// the IdP that omits it gets the legacy two-line form below). The code
	// stays printed as its own line: a wrapped URL still pastes broken,
	// and a typed code never does.
	openURL := authz.VerificationURIComplete
	if openURL == "" {
		openURL = authz.VerificationURI
	}
	fmt.Fprintf(os.Stderr, "sign in with the device code flow:\n  open:  %s\n  enter: %s\n",
		openURL, authz.UserCode)
	if hasDisplay() {
		if authz.VerificationURIComplete != "" {
			openBrowser(authz.VerificationURIComplete)
		} else {
			openBrowser(authz.VerificationURI)
		}
	}

	limited := false // the issuer rate-limited a poll at some point
	expired := func() error {
		msg := fmt.Sprintf("the user code %s expired before approval; run 'enroll enroll' again", authz.UserCode)
		if limited {
			msg = fmt.Sprintf("the sign-in server kept rate-limiting this sign-in until the code %s expired. "+
				"Wait a few minutes and run it again; an administrator can raise the token endpoint's rate limit "+
				"(see \"Too many requests\" in docs/agent-machines-reference.md)", authz.UserCode)
		}
		return errors.New(msg)
	}
	for {
		if hooks.now().After(deadline) {
			return nil, expired()
		}
		if err := hooks.sleep(ctx, interval); err != nil {
			return nil, fmt.Errorf("waiting for approval: %w", err)
		}
		tokens, err := exchange(ctx, doc.TokenEndpoint, url.Values{
			"grant_type":  {"urn:ietf:params:oauth:grant-type:device_code"},
			"device_code": {authz.DeviceCode},
			"client_id":   {clientID},
		})
		if err == nil {
			return tokens, nil
		}
		var oerr *oauth2Error
		// Transport and parse failures are not polling states: retrying them
		// would mask an unreachable issuer as "still waiting".
		if !errors.As(err, &oerr) {
			return nil, err
		}
		switch oerr.Code {
		case "authorization_pending":
			continue
		case "slow_down":
			// §3.5: the penalty is exactly 5 seconds, added to the interval
			// the issuer advertised — not a doubling we invent.
			interval += 5 * time.Second
			continue
		case "expired_token":
			return nil, expired()
		case "access_denied":
			return nil, fmt.Errorf("the sign-in was denied at the identity provider")
		}
		if !oerr.retryable() {
			return nil, err
		}
		// Rate-limited or briefly unavailable (temporarily_unavailable, 429,
		// 5xx): the code is still good, so keep polling, but slower. The
		// server's Retry-After wins; else the interval doubles up to a minute.
		// Polling every 5 s through a limiter is what keeps it limited.
		limited = true
		if oerr.RetryAfter > 0 {
			interval = oerr.RetryAfter
		} else {
			interval = min(interval*2, deviceBackoffMax)
		}
		if rem := deadline.Sub(hooks.now()); interval > rem {
			interval = max(rem, time.Second) // never sleep past the code's life
		}
		fmt.Fprintf(os.Stderr, "the sign-in server is rate-limiting; waiting %s before asking again (the code stays valid)\n", humanWait(interval))
	}
}

// deviceBackoffMax caps the doubled poll interval after a rate limit.
const deviceBackoffMax = 60 * time.Second
