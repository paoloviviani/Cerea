package main

// Claude Code's own side calls (a session's title, the summary of a fetched
// page) run on one model for the whole process, and carry what the session
// holds. They are given a name that is no model's, and the proxy puts the
// session's own model there as it is at that moment.

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

// claudeSideModel is that name. A call the proxy cannot place is refused, never
// sent on another model.
const claudeSideModel = "galopin-session-model"

const claudeSessionHeader = "x-claude-code-session-id"

// setSessionModel installs what says the model a session is on, "" when unknown.
func (s *shim) setSessionModel(fn func(sessionID string) string) {
	s.mu.Lock()
	s.sessionModel = fn
	s.mu.Unlock()
}

// withSessionModel is the request's body with the session's model in the place of
// claudeSideModel; any other body comes back as it was. ok is false when the
// call was answered with a refusal.
func (s *shim) withSessionModel(w http.ResponseWriter, r *http.Request) (body io.Reader, size int64, ok bool) {
	id := strings.TrimSpace(r.Header.Get(claudeSessionHeader))
	if r.Method != http.MethodPost || id == "" {
		return r.Body, -1, true
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxUsageRequestBody+1))
	if err != nil {
		http.Error(w, "reading the request: "+err.Error(), http.StatusBadRequest)
		return nil, 0, false
	}
	if len(raw) > maxUsageRequestBody {
		if bytes.Contains(raw, []byte(claudeSideModel)) {
			writeOpenAIError(w, http.StatusRequestEntityTooLarge, "the request is too large", "invalid_request_error", "too_large")
			return nil, 0, false
		}
		return io.MultiReader(bytes.NewReader(raw), r.Body), -1, true
	}
	var m map[string]json.RawMessage
	var model string
	if json.Unmarshal(raw, &m) == nil {
		_ = json.Unmarshal(m["model"], &model)
	}
	if model != claudeSideModel {
		return bytes.NewReader(raw), int64(len(raw)), true
	}
	s.mu.Lock()
	fn := s.sessionModel
	s.mu.Unlock()
	now := ""
	if fn != nil {
		now = fn(id)
	}
	if now == "" || now == claudeSideModel {
		writeOpenAIError(w, http.StatusBadRequest, "galopin does not know this session's model", "invalid_request_error", "unknown_session")
		return nil, 0, false
	}
	m["model"], _ = json.Marshal(now)
	out, err := json.Marshal(m)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return nil, 0, false
	}
	return bytes.NewReader(out), int64(len(out)), true
}

// sessionModelOf is the model a session of a running agent is on.
func (mc *machine) sessionModelOf(sessionID string) string {
	b, ok := mc.backFor(sessionID).(interface{ SessionModel(string) string })
	if !ok {
		return ""
	}
	return b.SessionModel(sessionID)
}
