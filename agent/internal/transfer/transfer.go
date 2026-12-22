// Package transfer is galopin's side of Cerea's ticketed transfer endpoint (ADR 0152, PROTOCOL.md
// §9.3 files.push / files.pull): plain HTTPS to Cerea's own origin, the ticket in the
// X-Transfer-Ticket header (never in a URL), uploads resumable with the tus 1.0.0 protocol
// (creation, HEAD, PATCH: a small client against the specification, as the ADR allows), downloads
// resumable with Range. Every download is checked against the sha256 Cerea named.
package transfer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	// TicketHeader carries the ticket secret; MachineHeader the machine id the ticket was minted for.
	TicketHeader  = "X-Transfer-Ticket"
	MachineHeader = "X-Transfer-Machine"
	// UploadPath and DownloadPath are the endpoint's two routes, on Cerea's origin.
	UploadPath   = "/api/v2/transfer/files"
	DownloadPath = "/api/v2/transfer/blob"

	tusVersion = "1.0.0"
	// chunkBytes is one PATCH.
	chunkBytes = 4 << 20
)

// Errors a caller maps to op errors.
var (
	// ErrHashMismatch: the bytes do not match the digest they were announced or named with.
	ErrHashMismatch = errors.New("sha256 mismatch")
	// ErrTicket: Cerea refused the ticket (unknown, expired, used, another machine's).
	ErrTicket = errors.New("transfer ticket refused")
	// ErrTooLarge: the file is over the ticket's cap.
	ErrTooLarge = errors.New("file larger than the ticket allows")
)

// Client talks to one Cerea origin.
type Client struct {
	// Origin is Cerea's origin ("https://cerea.example.org"), from enrolment.
	Origin string
	// MachineID is sent so Cerea can check the ticket is presented by the machine it was minted for.
	MachineID string
	HTTP      *http.Client
	// Retries bounds the attempts a transfer makes after a broken connection or a 5xx, resuming
	// each time. Backoff is the first wait, doubled up to a few seconds.
	Retries int
	Backoff time.Duration
}

// ErrOutsideOrigin: a URL Cerea named (the tus Location) does not resolve to Cerea's own origin.
var ErrOutsideOrigin = errors.New("cerea named a location outside its own origin")

// client never follows a redirect: the ticket header would go wherever it points. A 3xx comes back
// as the response and is refused as an unexpected status.
func (c *Client) client() *http.Client {
	var h http.Client
	if c.HTTP != nil {
		h = *c.HTTP
	} else {
		h = http.Client{Timeout: 5 * time.Minute}
	}
	h.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &h
}

// sameOrigin reports whether u has the scheme and host (with port) of Cerea's origin.
func (c *Client) sameOrigin(u *url.URL) bool {
	o, err := url.Parse(c.Origin)
	if err != nil || o.Host == "" {
		return false
	}
	return strings.EqualFold(u.Scheme, o.Scheme) && strings.EqualFold(u.Host, o.Host) && u.User == nil
}

// resolveLocation resolves a Location against the endpoint and refuses one outside Cerea's origin.
func (c *Client) resolveLocation(endpoint, loc string) (string, error) {
	base, err := url.Parse(endpoint)
	if err != nil {
		return "", err
	}
	ref, err := url.Parse(loc)
	if err != nil {
		return "", err
	}
	u := base.ResolveReference(ref)
	if !c.sameOrigin(u) {
		return "", ErrOutsideOrigin
	}
	return u.String(), nil
}

func (c *Client) retries() int {
	if c.Retries > 0 {
		return c.Retries
	}
	return 5
}

func (c *Client) wait(ctx context.Context, attempt int) error {
	d := c.Backoff
	if d == 0 {
		d = 500 * time.Millisecond
	}
	for i := 1; i < attempt && d < 8*time.Second; i++ {
		d *= 2
	}
	select {
	case <-time.After(d):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *Client) req(ctx context.Context, method, rawURL, ticket string, body io.Reader) (*http.Request, error) {
	r, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, err
	}
	r.Header.Set(TicketHeader, ticket)
	if c.MachineID != "" {
		r.Header.Set(MachineHeader, c.MachineID)
	}
	r.Header.Set("Tus-Resumable", tusVersion)
	return r, nil
}

// statusErr maps a refusal to an error; the body is Cerea's one-line reason, never the ticket.
func statusErr(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	reason := strings.TrimSpace(string(b))
	switch resp.StatusCode {
	case 401, 403, 410:
		return fmt.Errorf("%w: %s", ErrTicket, reason)
	case 413:
		return fmt.Errorf("%w: %s", ErrTooLarge, reason)
	case 460:
		return fmt.Errorf("%w: Cerea computed a different digest", ErrHashMismatch)
	}
	return &httpError{Status: resp.StatusCode, Reason: reason}
}

type httpError struct {
	Status int
	Reason string
}

func (e *httpError) Error() string { return fmt.Sprintf("cerea answered %d: %s", e.Status, e.Reason) }

func retryable(err error) bool {
	var h *httpError
	if errors.As(err, &h) {
		return h.Status >= 500
	}
	if errors.Is(err, ErrTicket) || errors.Is(err, ErrHashMismatch) || errors.Is(err, ErrTooLarge) ||
		errors.Is(err, ErrOutsideOrigin) {
		return false
	}
	return !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)
}

// errRetryNow: the attempt learned where the upload is; the next one resumes from there, at once.
var errRetryNow = errors.New("resume from the upload's location")

// Sum is the lower-case hex sha256 of body.
func Sum(body []byte) string {
	h := sha256.Sum256(body)
	return hex.EncodeToString(h[:])
}

// Push uploads body to Cerea with the upload ticket, resuming after a broken connection from the
// offset Cerea reports. The digest is announced in the creation request; Cerea hashes the bytes
// itself and refuses the upload (ErrHashMismatch) when they differ.
func (c *Client) Push(ctx context.Context, ticket string, body []byte) error {
	sum := Sum(body)
	endpoint := strings.TrimSuffix(c.Origin, "/") + UploadPath
	var location string
	var lastErr error
	resumes := 0
	for attempt := 0; attempt <= c.retries(); attempt++ {
		if attempt > 0 {
			if err := c.wait(ctx, attempt); err != nil {
				return err
			}
		}
		var err error
		location, err = c.pushOnce(ctx, endpoint, ticket, body, sum, location)
		if err == nil {
			return nil
		}
		if errors.Is(err, errRetryNow) {
			// Not a failure: the location is known, resume without waiting. Still counts as an attempt.
			lastErr = errors.New("the upload had been created already")
			attempt--
			resumes++
			if resumes > c.retries() {
				return fmt.Errorf("the upload did not finish: %w", lastErr)
			}
			continue
		}
		lastErr = err
		if !retryable(err) {
			return err
		}
	}
	return fmt.Errorf("the upload did not finish: %w", lastErr)
}

func (c *Client) pushOnce(ctx context.Context, endpoint, ticket string, body []byte, sum, location string) (string, error) {
	offset := int64(0)
	if location == "" {
		meta := "sha256 " + base64.StdEncoding.EncodeToString([]byte(sum))
		r, err := c.req(ctx, http.MethodPost, endpoint, ticket, nil)
		if err != nil {
			return "", err
		}
		r.Header.Set("Upload-Length", strconv.Itoa(len(body)))
		r.Header.Set("Upload-Metadata", meta)
		resp, err := c.client().Do(r)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		switch resp.StatusCode {
		case http.StatusCreated:
		case http.StatusConflict:
			// The upload exists: an earlier creation landed and its answer was lost. Cerea names it
			// in Location; carry on from its HEAD.
			loc := resp.Header.Get("Location")
			if loc == "" {
				return "", statusErr(resp)
			}
			resolved, err := c.resolveLocation(endpoint, loc)
			if err != nil {
				return "", err
			}
			return resolved, errRetryNow
		default:
			return "", statusErr(resp)
		}
		loc := resp.Header.Get("Location")
		if loc == "" {
			return "", errors.New("cerea gave no upload location")
		}
		location, err = c.resolveLocation(endpoint, loc)
		if err != nil {
			return "", err
		}
	} else {
		o, err := c.headOffset(ctx, location, ticket)
		if err != nil {
			return location, err
		}
		offset = o
	}
	conflicts := 0
	// An empty file is complete at creation: tus answers the creation of a zero-length upload as finished.
	for offset < int64(len(body)) {
		end := offset + chunkBytes
		if end > int64(len(body)) {
			end = int64(len(body))
		}
		r, err := c.req(ctx, http.MethodPatch, location, ticket, bytes.NewReader(body[offset:end]))
		if err != nil {
			return location, err
		}
		r.Header.Set("Content-Type", "application/offset+octet-stream")
		r.Header.Set("Upload-Offset", strconv.FormatInt(offset, 10))
		resp, err := c.client().Do(r)
		if err != nil {
			return location, err
		}
		if resp.StatusCode != http.StatusNoContent {
			err := statusErr(resp)
			resp.Body.Close()
			var h *httpError
			if errors.As(err, &h) && h.Status == http.StatusConflict {
				// Our idea of the offset is stale (a PATCH that landed after its answer was lost):
				// ask again, as many times as a retry allows and no more.
				conflicts++
				if conflicts > c.retries() {
					return location, fmt.Errorf("the upload offset keeps disagreeing: %w", err)
				}
				o, herr := c.headOffset(ctx, location, ticket)
				if herr != nil {
					return location, herr
				}
				offset = o
				continue
			}
			return location, err
		}
		resp.Body.Close()
		next, err := strconv.ParseInt(resp.Header.Get("Upload-Offset"), 10, 64)
		if err != nil || next <= offset {
			return location, errors.New("cerea did not advance the upload")
		}
		offset = next
	}
	return location, nil
}

func (c *Client) headOffset(ctx context.Context, location, ticket string) (int64, error) {
	r, err := c.req(ctx, http.MethodHead, location, ticket, nil)
	if err != nil {
		return 0, err
	}
	resp, err := c.client().Do(r)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusNoContent {
		return 0, statusErr(resp)
	}
	return strconv.ParseInt(resp.Header.Get("Upload-Offset"), 10, 64)
}

// Pull downloads the blob a download ticket names, resuming with Range after a broken connection,
// and checks it against wantSum (the digest Cerea named) and wantSize. Nothing is returned for
// bytes that do not match.
func (c *Client) Pull(ctx context.Context, ticket, wantSum string, wantSize int64, maxBytes int64) ([]byte, error) {
	if wantSize < 0 || wantSize > maxBytes {
		return nil, fmt.Errorf("%w: %d bytes", ErrTooLarge, wantSize)
	}
	endpoint := strings.TrimSuffix(c.Origin, "/") + DownloadPath
	buf := make([]byte, 0, wantSize)
	var lastErr error
	for attempt := 0; attempt <= c.retries() && int64(len(buf)) < wantSize || (wantSize == 0 && attempt == 0); attempt++ {
		if attempt > 0 {
			if err := c.wait(ctx, attempt); err != nil {
				return nil, err
			}
		}
		var err error
		buf, err = c.pullOnce(ctx, endpoint, ticket, buf, wantSize)
		if err == nil {
			break
		}
		lastErr = err
		if !retryable(err) {
			return nil, err
		}
	}
	if int64(len(buf)) != wantSize {
		if lastErr == nil {
			lastErr = errors.New("short download")
		}
		return nil, fmt.Errorf("the download did not finish: %w", lastErr)
	}
	if got := Sum(buf); got != strings.ToLower(wantSum) {
		return nil, fmt.Errorf("%w: downloaded %s, expected %s", ErrHashMismatch, got, wantSum)
	}
	return buf, nil
}

func (c *Client) pullOnce(ctx context.Context, endpoint, ticket string, buf []byte, wantSize int64) ([]byte, error) {
	r, err := c.req(ctx, http.MethodGet, endpoint, ticket, nil)
	if err != nil {
		return buf, err
	}
	if len(buf) > 0 {
		r.Header.Set("Range", fmt.Sprintf("bytes=%d-", len(buf)))
	}
	resp, err := c.client().Do(r)
	if err != nil {
		return buf, err
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusOK && len(buf) == 0, resp.StatusCode == http.StatusPartialContent && len(buf) > 0:
	case resp.StatusCode == http.StatusOK:
		// The server ignored Range: start over rather than splice.
		buf = buf[:0]
	default:
		return buf, statusErr(resp)
	}
	// Never read past what Cerea said the file is.
	n, err := io.Copy(appendWriter{&buf}, io.LimitReader(resp.Body, wantSize-int64(len(buf))+1))
	_ = n
	if int64(len(buf)) > wantSize {
		return buf[:0], fmt.Errorf("%w: more bytes than the %d announced", ErrHashMismatch, wantSize)
	}
	return buf, err
}

type appendWriter struct{ b *[]byte }

func (w appendWriter) Write(p []byte) (int, error) {
	*w.b = append(*w.b, p...)
	return len(p), nil
}
