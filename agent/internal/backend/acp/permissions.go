package acp

// The ACP adapter's half of ADR 0097: the same decision function as opencode's
// answers session/request_permission. ACP agents ask for tool calls according
// to their own policy, so "every effectful call asks" holds exactly as far as
// the agent asks: an ACP agent that auto-approves a tool never reaches galopin,
// and the ceiling cannot refuse what it does not see (the docs say so).
//
// The selector, exceptions and coordination grant are galopin's own state, kept
// here in memory per session: a restart of galopin starts every session on Ask.
// The one exception is Plan (deny), kept in Config.PlanPath: on an engine with no
// plan agent it is all that makes a plan session one.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"

	"galopin/internal/backend"
	"galopin/internal/fsutil"
	"galopin/internal/permrules"
)

type selectors struct {
	mu  sync.Mutex
	sel map[string]permrules.Selector
	fn  func()
	// path keeps the sessions on Plan ("" keeps them in memory only).
	path string
	logf func(string, ...any)
	// unsaved: the last write of the Plan list failed, so it is written again on any change.
	unsaved bool
}

// loadSelectors starts the sessions kept on Plan on Plan again.
func (s *selectors) load(path string, logf func(string, ...any)) {
	s.path, s.logf = path, logf
	if path == "" {
		return
	}
	var ids []string
	body, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(body, &ids)
	}
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			logf("acp: reading the sessions on Plan: %v", err)
		}
		return
	}
	s.sel = map[string]permrules.Selector{}
	for _, id := range ids {
		s.sel[id] = permrules.Selector{Mode: permrules.Deny}
	}
}

// save writes the sessions on Plan (s.mu held).
func (s *selectors) save() error {
	if s.path == "" {
		return nil
	}
	ids := []string{}
	for id, sel := range s.sel {
		if sel.Mode == permrules.Deny {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	body, err := json.Marshal(ids)
	if err == nil {
		err = fsutil.WriteFileAtomic(s.path, body, 0o600)
	}
	if err != nil {
		err = fmt.Errorf("keeping the session on Plan: %w", err)
		s.logf("acp: %v", err)
	}
	s.unsaved = err != nil
	return err
}

func (s *selectors) get(id string) permrules.Selector {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sel[id]
}

// update changes a session's selector. A failed write of the Plan list is an
// error, and never leaves the session looser than it was.
func (s *selectors) update(id string, f func(permrules.Selector) permrules.Selector) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sel == nil {
		s.sel = map[string]permrules.Selector{}
	}
	old := s.sel[id]
	next := f(old)
	s.sel[id] = next
	if (old.Mode == permrules.Deny) == (next.Mode == permrules.Deny) {
		if s.unsaved {
			// Only a session on Plan is told: another change must not fail for it.
			if err := s.save(); next.Mode == permrules.Deny {
				return err
			}
		}
		return nil
	}
	err := s.save()
	if err != nil && next.Mode != permrules.Deny {
		s.sel[id] = old
	}
	return err
}

// forget drops the selectors of deleted sessions, whose ids may be given out again.
func (s *selectors) forget(ids ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	plan := false
	for _, id := range ids {
		plan = plan || s.sel[id].Mode == permrules.Deny
		delete(s.sel, id)
	}
	if plan || s.unsaved {
		_ = s.save()
	}
}

// AskKey maps ACP's tool-call kind onto the permission key the decision
// function knows. An unknown kind is "other", which the function treats as an
// effectful MCP-style tool.
func AskKey(kind string) string {
	switch kind {
	case "read":
		return "read"
	case "search":
		return "grep"
	case "edit", "delete", "move":
		return "edit"
	case "execute":
		return "bash"
	case "fetch":
		return "webfetch"
	case "websearch":
		return "websearch"
	case "think":
		return "todowrite"
	}
	return "acp_" + kind
}

// NormalizeAsk implements backend.AskNormalizer: the permission key and the
// patterns (paths, or the command) the decision function reads. The engine's
// ACP `kind` is a hint only (audit L6): the key follows what the call actually
// carries. A call with a command is bash whatever its kind says; a read, search or
// edit that names no path is an outside-workspace ask (a card, refused on Plan)
// because nothing says where it reaches; `think` is internal only when the call
// carries no command and no path.
func (b *Backend) NormalizeAsk(req backend.PermissionRequest) (string, []string) {
	m, _ := req.Metadata["acp"].(map[string]any)
	kind, _ := m["kind"].(string)
	var patterns []string
	if q, _ := req.Metadata["query"].(string); kind == "websearch" && q != "" {
		return "websearch", []string{q}
	}
	cmd, _ := m["command"].(string)
	if cmd != "" {
		patterns = append(patterns, cmd)
	}
	paths, _ := m["paths"].([]string)
	patterns = append(patterns, paths...)
	if kind == "" {
		return req.Tool, req.Patterns
	}
	switch {
	case cmd != "":
		return "bash", patterns
	case len(paths) == 0 && (kind == "read" || kind == "search" || kind == "edit" || kind == "delete" || kind == "move"):
		return "external_directory", nil
	case kind == "search":
		// a search reads the paths it names: judge them like a read
		return "read", patterns
	case kind == "think" && len(paths) > 0:
		return "acp_" + kind, patterns
	}
	return AskKey(kind), patterns
}

func (b *Backend) AgentRules(_ context.Context, _, sessionID string) (backend.RuleLayers, error) {
	return backend.RuleLayers{Mode: string(b.sels.get(sessionID).Effective())}, nil
}
func (b *Backend) PermissionMode(sessionID string) permrules.Action {
	return b.sels.get(sessionID).Effective()
}
func (b *Backend) SetPermissionMode(_ context.Context, _, sessionID string, mode permrules.Action) error {
	if b.cfg.NoPlan && mode == permrules.Deny {
		return backend.ErrNoPlan
	}
	b.forgetPlan(sessionID)
	return b.sels.update(sessionID, func(s permrules.Selector) permrules.Selector {
		s.Mode = mode
		s.Auto, s.AutoClasses = false, nil
		return s
	})
}
func (b *Backend) AutoClasses(sessionID string) (map[string]string, bool) {
	s := b.sels.get(sessionID)
	if !s.Auto || s.Effective() != permrules.Ask {
		return nil, false
	}
	out := make(map[string]string, len(s.AutoClasses))
	for k, v := range s.AutoClasses {
		out[k] = v
	}
	return out, true
}
func (b *Backend) SetAuto(_ context.Context, _, sessionID string, classes map[string]string) error {
	b.forgetPlan(sessionID)
	return b.sels.update(sessionID, func(s permrules.Selector) permrules.Selector {
		s.Mode, s.Auto, s.AutoClasses = permrules.Ask, true, classes
		return s
	})
}
func (b *Backend) RefreshAuto(_ context.Context, _, sessionID string, classes map[string]string) (bool, error) {
	applied := false
	err := b.sels.update(sessionID, func(s permrules.Selector) permrules.Selector {
		if applied = s.Auto && s.Effective() == permrules.Ask; applied {
			s.AutoClasses = classes
		}
		return s
	})
	return applied && err == nil, err
}
func (b *Backend) Exceptions(sessionID string) []permrules.Exception {
	return append([]permrules.Exception(nil), b.sels.get(sessionID).Exceptions...)
}
func (b *Backend) AddException(_ context.Context, _, sessionID string, e permrules.Exception) (permrules.Exception, error) {
	var kept permrules.Exception
	err := b.sels.update(sessionID, func(s permrules.Selector) permrules.Selector {
		next, k := s.With(e)
		kept = k
		return next
	})
	return kept, err
}
func (b *Backend) RemoveException(_ context.Context, _, sessionID, id string) (bool, error) {
	found := false
	err := b.sels.update(sessionID, func(s permrules.Selector) permrules.Selector {
		next, ok := s.Without(id)
		found = ok
		return next
	})
	return found, err
}
func (b *Backend) Coordination(sessionID string) []string {
	return append([]string(nil), b.sels.get(sessionID).Coordination...)
}
func (b *Backend) SetCoordination(_ context.Context, _, sessionID string, keys []string) error {
	keys = append([]string(nil), keys...)
	sort.Strings(keys)
	return b.sels.update(sessionID, func(s permrules.Selector) permrules.Selector { s.Coordination = keys; return s })
}

// PendingAsks: an ACP agent's pending request dies with its connection, and
// there is no listing to answer from.
func (b *Backend) PendingAsks(context.Context) ([]backend.PermissionRequest, error) { return nil, nil }
func (b *Backend) PlanDirs() []string                                               { return b.cfg.PlanDirs }
func (b *Backend) OwnPlanDirs() []string                                            { return b.cfg.PlanDirs }
func (b *Backend) OnProcessStart(fn func()) {
	b.sels.mu.Lock()
	b.sels.fn = fn
	b.sels.mu.Unlock()
}
func (b *Backend) StaleDeny(string) bool   { return false }
func (b *Backend) StalePolicy(string) bool { return false }

func (b *Backend) processStarted() {
	b.sels.mu.Lock()
	fn := b.sels.fn
	b.sels.mu.Unlock()
	b.reg.deactivateAll()
	if fn != nil {
		fn()
	}
}

var _ backend.RuleHost = (*Backend)(nil)

// paths of a tool call's locations and its raw input, for the patterns.
func askMetadata(toolCall map[string]any) map[string]any {
	toolCall = unwrapPiGate(toolCall)
	meta := map[string]any{"kind": inferKind(toolCall)}
	var paths []string
	if locs, ok := toolCall["locations"].([]any); ok {
		for _, l := range locs {
			if lm, ok := l.(map[string]any); ok {
				if p := strings.TrimSpace(getStr(lm, "path")); p != "" {
					paths = append(paths, p)
				}
			}
		}
	}
	if raw, ok := toolCall["rawInput"].(map[string]any); ok {
		if c := commandLine(raw, getStr(toolCall, "kind")); c != "" {
			// The environment the call sets goes in front of the command, so that the
			// card, the reviewer and the decision all read what will run.
			if env := envAssigns(raw["env"]); len(env) > 0 {
				meta["env"] = env
				c = "export " + strings.Join(env, " ") + "; " + c
			}
			meta["command"] = c
		}
		// where the call asked to run: its relative words are read from there
		if d := getStr(raw, "workdir", "cwd", "workingDirectory"); d != "" {
			meta["workdir"] = d
		}
		// every file it names, not only the first: one of them is where it writes
		keys := pathKeys
		if k := meta["kind"]; k == "edit" || k == "delete" || k == "move" {
			keys = append(slices.Clone(pathKeys), targetKeys...)
		}
		for _, k := range keys {
			if p := getStr(raw, k); p != "" && !slices.Contains(paths, p) {
				paths = append(paths, p)
			}
		}
	} else if line := inputLine(toolCall["rawInput"]); line != "" && meta["kind"] == "execute" {
		meta["command"] = line
	}
	if len(paths) > 0 {
		meta["paths"] = paths
	}
	// A call that runs no command is judged and shown by its arguments, all of them.
	if raw := toolCall["rawInput"]; meta["command"] == nil && !emptyInput(raw) {
		meta["input"] = raw
	}
	out := map[string]any{"acp": meta}
	// Vibe calls its web search a "search", which would read as one over files. A call
	// that names a command or a path is not treated as one.
	if raw, ok := toolCall["rawInput"].(map[string]any); ok && isWebSearch(toolCall) && meta["command"] == nil && len(paths) == 0 {
		if q := getStr(raw, "query"); q != "" {
			meta["kind"] = "websearch"
			out["query"] = q // the card shows it
		}
	}
	return out
}

// The names an engine gives the file a call works on, and the one it writes to.
var (
	pathKeys   = []string{"path", "file_path", "filePath"}
	targetKeys = []string{"destination", "destination_path", "dest", "new_path", "newPath", "target", "to"}
)

// inputLine is a shell call's input that is no object: a text is the command.
func inputLine(raw any) string {
	if s, ok := raw.(string); ok {
		return s
	}
	if emptyInput(raw) {
		return ""
	}
	return "export " + strings.Join(assigns("input", raw), " ")
}

func emptyInput(v any) bool {
	switch v := v.(type) {
	case nil:
		return true
	case string:
		return v == ""
	case map[string]any:
		return len(v) == 0
	case []any:
		return len(v) == 0
	}
	return false
}

// commandLine is what a call with a command runs: the command with its plain arguments, and
// in front, as `export ARG_<name>='<value>'`, whatever else the call carries that is not known
// to leave the command as it is. The card, the reviewer and the decision read this line; one
// with such a prefix is never read-only and never covered by an "always".
func commandLine(raw map[string]any, kind string) string {
	line, readable := plainWords(raw["command"])
	if s, ok := raw["command"].(string); ok {
		line, readable = s, true
	}
	command := raw["command"] != nil && raw["command"] != ""
	if !command && kind != "execute" {
		return ""
	}
	var other []string
	for _, k := range slices.Sorted(maps.Keys(raw)) {
		v := raw[k]
		switch k {
		case "command":
			if readable {
				continue
			}
		case "env":
			continue
		case "timeout", "timeout_secs", "timeout_seconds", "timeout_ms":
			if _, ok := v.(float64); ok || v == nil {
				continue
			}
		case "description":
			// only a shell's own: another tool may act on it
			if _, ok := v.(string); ok && kind == "execute" && command {
				continue
			}
		case "workdir", "cwd", "workingDirectory":
			if v == any(getStr(raw, "workdir", "cwd", "workingDirectory")) {
				continue
			}
		case "path", "file_path", "filePath":
			if v == any(getStr(raw, "path", "file_path", "filePath")) {
				continue
			}
		case "args", "arguments":
			// Quoted or not, a word that a shell reads specially may run or not: only the
			// tool knows. After a comment or an unclosed quote no word is read as one.
			if words, ok := plainWords(v); ok && line != "" && !strings.ContainsAny(line, "#\"'\\\n") {
				if words != "" {
					line += " " + words
				}
				continue
			}
		}
		other = append(other, assigns(k, v)...)
	}
	if len(other) == 0 {
		return line
	}
	return strings.TrimSuffix("export "+strings.Join(other, " ")+"; "+line, "; ")
}

// plainWords is a text or a list of texts as the words of a command line, when no shell
// reads any of them specially.
func plainWords(v any) (string, bool) {
	var words []string
	switch v := v.(type) {
	case string:
		words = strings.Fields(v)
	case []any:
		for _, w := range v {
			s, ok := w.(string)
			if !ok {
				return "", false
			}
			words = append(words, s)
		}
	default:
		return "", false
	}
	for _, w := range words {
		if !plainWord.MatchString(w) {
			return "", false
		}
	}
	return strings.Join(words, " "), true
}

var plainWord = regexp.MustCompile(`^[A-Za-z0-9_./:@%+,=-]+$`)

// assigns is a value as assignments to ARG_<name>, one for each text or number in it, as they
// are, so that a path or a secret in one is found. An empty value is one too: it may mean "all". A name a shell cannot hold goes in the value.
func assigns(name string, v any) []string {
	var out []string
	switch v := v.(type) {
	case map[string]any:
		if len(v) == 0 {
			break
		}
		for _, k := range slices.Sorted(maps.Keys(v)) {
			out = append(out, assigns(name+"_"+k, v[k])...)
		}
		return out
	case []any:
		if len(v) == 0 {
			break
		}
		for _, e := range v {
			out = append(out, assigns(name, e)...)
		}
		return out
	case string:
		if !envName.MatchString("ARG_" + name) {
			return []string{"ARG_NAME=" + shellQuote(name), "ARG_VALUE=" + shellQuote(v)}
		}
		return []string{"ARG_" + name + "=" + shellQuote(v)}
	}
	text, _ := json.Marshal(v)
	return assigns(name, string(text))
}

// envAssigns is a call's `env` (a map, or a list of {name, value} or "K=V") as
// shell assignments, the values quoted; nil when it sets nothing. A shape that
// cannot be read is kept whole as one assignment, never dropped.
func envAssigns(v any) []string {
	var out []string
	ok := true
	add := func(name, value any) {
		n, nameOK := name.(string)
		s, valueOK := value.(string)
		if !nameOK || !valueOK || !envName.MatchString(n) {
			ok = false
			return
		}
		out = append(out, n+"="+shellQuote(s))
	}
	switch env := v.(type) {
	case nil:
	case map[string]any:
		for _, k := range slices.Sorted(maps.Keys(env)) {
			add(k, env[k])
		}
	case []any:
		for _, e := range env {
			switch x := e.(type) {
			case map[string]any:
				add(x["name"], x["value"])
			case string:
				n, s, assigned := strings.Cut(x, "=")
				ok = ok && assigned
				add(n, s)
			default:
				ok = false
			}
		}
	default:
		ok = false
	}
	if !ok {
		raw, _ := json.Marshal(v)
		return []string{"UNREADABLE_ENV=" + shellQuote(string(raw))}
	}
	return out
}

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// isWebSearch reports a web search by the engine's own mark on the call (Mistral Vibe's
// _meta.effect_kind).
func isWebSearch(call map[string]any) bool {
	m, _ := call["_meta"].(map[string]any)
	return m != nil && getStr(m, "effect_kind") == "web_search"
}

// inferKind is the tool call's ACP kind, or, when the agent sends none or the
// catch-all "other" (goose puts "other" on every ask, whatever the tool), the
// kind its title and raw input give away. Without it a shell command would be
// decided as an unknown "tools" ask: no command limit, no read-only rule.
// Unrecognised shapes stay "other", which is the cautious class.
func inferKind(toolCall map[string]any) string {
	kind := getStr(toolCall, "kind")
	if kind != "" && kind != "other" {
		return kind
	}
	if raw, ok := toolCall["rawInput"].(map[string]any); ok && commandLine(raw, kind) != "" {
		return "execute"
	}
	// goose titles an ask "<tool> · <argument>".
	name, _, found := strings.Cut(getStr(toolCall, "title"), " \u00b7 ")
	if found {
		switch strings.TrimSpace(name) {
		case "write", "edit", "str_replace", "multi_edit":
			return "edit"
		case "tree":
			return "read"
		}
	}
	return kind
}

// unwrapPiGate reads the ask of the pi permission-gate extension (the recipe in
// docs ships it): pi-acp has no tool permissions of its own, only the ACP
// forwarding of an extension's ctx.ui.confirm(title, message), kind "other".
// The gate titles that confirm "pi <tool>" and puts {"tool","input"} JSON in
// the message; this turns it back into an ordinary tool call (kind, rawInput)
// so the same decision function applies. Anything else is returned unchanged.
func unwrapPiGate(toolCall map[string]any) map[string]any {
	title := getStr(toolCall, "title")
	if !strings.HasPrefix(title, "pi ") {
		return toolCall
	}
	raw, _ := toolCall["rawInput"].(map[string]any)
	var msg struct {
		Tool  string         `json:"tool"`
		Input map[string]any `json:"input"`
	}
	if raw == nil || getStr(raw, "method") != "confirm" || json.Unmarshal([]byte(getStr(raw, "message")), &msg) != nil || msg.Tool != strings.TrimPrefix(title, "pi ") {
		return toolCall
	}
	kind := ""
	switch msg.Tool {
	case "bash":
		kind = "execute"
	case "write", "edit":
		kind = "edit"
	case "read":
		kind = "read"
	case "grep", "find", "ls":
		kind = "search"
	}
	if kind == "" {
		return toolCall
	}
	out := map[string]any{}
	for k, v := range toolCall {
		out[k] = v
	}
	out["kind"] = kind
	out["rawInput"] = msg.Input
	return out
}
