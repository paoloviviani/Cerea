package opencode

import (
	"regexp"
	"strings"
	"sync"
)

const (
	stderrTailBytes = 8 << 10
	stderrTailLines = 40
)

// tailBuf keeps the last few lines of a child's stderr, bounded in bytes and
// lines. It is only ever read when opencode dies unexpectedly: stderr can be
// chatty, so nothing is logged while it runs.
type tailBuf struct {
	mu  sync.Mutex
	buf []byte
}

func (t *tailBuf) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > stderrTailBytes {
		t.buf = append([]byte(nil), t.buf[len(t.buf)-stderrTailBytes:]...)
	}
	return len(p), nil
}

// tail returns the last lines, trimmed.
func (t *tailBuf) tail() string {
	t.mu.Lock()
	s := strings.TrimSpace(string(t.buf))
	t.mu.Unlock()
	lines := strings.Split(s, "\n")
	if len(lines) > stderrTailLines {
		lines = lines[len(lines)-stderrTailLines:]
	}
	return strings.Join(lines, "\n")
}

var (
	// Authorization / Bearer / Basic credentials, whole header value.
	reAuthHeader = regexp.MustCompile(`(?i)(authorization["']?\s*[:=]\s*)[^\r\n]*`)
	reBearer     = regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}`)
	// name=value or "name": "value" where the name looks like a secret.
	reSecretKV = regexp.MustCompile(`(?i)((?:token|secret|password|passwd|api[_-]?key|apikey|credential|refresh[_-]?token|access[_-]?token)["']?\s*[:=]\s*["']?)[^\s"',;}]+`)
	// Well-known token shapes: sk-..., JWTs, ghp_/gho_ tokens.
	reTokenShape = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*|gh[pousr]_[A-Za-z0-9]{16,})`)
)

// redactSecrets removes credentials from text bound for galopin's log: the
// exact secret values galopin handed the child (exact), Authorization
// headers, bearer tokens, secret-named key/value pairs and common token
// shapes. galopin has no other log redaction; this is the one place child
// output reaches the log.
func redactSecrets(s string, exact ...string) string {
	for _, e := range exact {
		if len(e) >= 6 {
			s = strings.ReplaceAll(s, e, "[redacted]")
		}
	}
	s = reAuthHeader.ReplaceAllString(s, "${1}[redacted]")
	s = reBearer.ReplaceAllString(s, "${1} [redacted]")
	s = reSecretKV.ReplaceAllString(s, "${1}[redacted]")
	return reTokenShape.ReplaceAllString(s, "[redacted]")
}

// secretEnvValues are the values of the child's secret-looking environment
// variables (the server password, the tool relay token, anything inherited).
func secretEnvValues(env []string) []string {
	var out []string
	for _, kv := range env {
		name, val, ok := strings.Cut(kv, "=")
		if !ok || val == "" {
			continue
		}
		u := strings.ToUpper(name)
		if strings.Contains(u, "TOKEN") || strings.Contains(u, "SECRET") || strings.Contains(u, "PASSWORD") || strings.Contains(u, "KEY") {
			out = append(out, val)
		}
	}
	return out
}
