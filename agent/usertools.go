package main

// Cerea's tools in an agent's own settings (ADR 0180), so that a terminal has
// them too: one MCP server, galopin's own `tools-mcp` command (tools_mcp.go),
// added only when the user presses the button for it. The entry holds no secret.
// Each agent's file is edited in place, its other content and its mode kept. An
// entry of that name that galopin did not write is the user's: never touched.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"

	toml "github.com/pelletier/go-toml/v2"
	"gopkg.in/yaml.v3"

	"galopin/internal/localmcp"
)

const (
	// userToolsName is the server's name in opencode's and Vibe's settings; goose
	// keeps the one 'galopin goose setup' writes (gooseExtKey).
	userToolsName = "cerea"

	toolsInstalled = "installed"
	toolsMissing   = "missing"
	toolsConflict  = "conflict"

	// showUserTool is show_user as a terminal has it: there is no panel.
	showUserTool     = "show_user"
	showUserTerminal = "This needs a session started in Cerea. In a terminal, tell the user the file's path instead."
)

// isUserToolsCommand says an entry starts galopin's command, whichever galopin.
func isUserToolsCommand(program string, args []string) bool {
	return strings.HasPrefix(filepath.Base(program), "galopin") && len(args) > 0 && args[0] == toolsMCPCommand
}

// isUserToolsURL says a server is galopin's local endpoint, whatever its port:
// the entry an earlier 'galopin goose setup' wrote, which stays ours.
func isUserToolsURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost") && u.Path == localmcp.Path
}

// userToolsFile is how one agent's settings hold the entry.
type userToolsFile interface {
	// state is missing, installed or conflict for this file's content.
	state(body []byte) (string, error)
	// add writes the entry, over one of ours.
	add(body []byte, program string, args []string) ([]byte, error)
	// remove takes out our entry; nothing to do is body unchanged.
	remove(body []byte) ([]byte, error)
	// others is everything the file says but our entry: an edit that changes it
	// is not made.
	others(body []byte) (map[string]any, error)
}

// userToolsFiles are the files an agent reads its servers from, the one to write
// first; nil for an agent that cannot be offered them.
func userToolsFiles(engine string) ([]string, userToolsFile) {
	switch engine {
	case engineOpencode:
		dir := os.Getenv("XDG_CONFIG_HOME")
		if !filepath.IsAbs(dir) {
			home, err := os.UserHomeDir()
			if err != nil {
				return nil, nil
			}
			dir = filepath.Join(home, ".config")
		}
		dir = filepath.Join(dir, "opencode")
		paths := []string{filepath.Join(dir, "opencode.jsonc"), filepath.Join(dir, "opencode.json")}
		if _, err := os.Stat(paths[0]); err != nil {
			paths[0], paths[1] = paths[1], paths[0]
		}
		return paths, opencodeTools{}
	case engineGoose:
		dir, err := gooseUserConfigDir()
		if err != nil {
			return nil, nil
		}
		return []string{filepath.Join(dir, "config.yaml")}, gooseTools{}
	case engineVibe:
		home := userVibeHome()
		if home == "" {
			return nil, nil
		}
		return []string{filepath.Join(home, "config.toml")}, vibeTools{}
	}
	return nil, nil
}

func readOptional(path string) ([]byte, error) {
	body, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return body, err
}

// userToolsState is agents.list's `tools`, "" where they cannot be offered.
func userToolsState(engine string) string {
	paths, f := userToolsFiles(engine)
	if f == nil {
		return ""
	}
	out := toolsMissing
	for _, p := range paths {
		body, err := readOptional(p)
		if err != nil {
			return ""
		}
		s, err := f.state(body)
		switch {
		case err != nil:
			return ""
		case s == toolsConflict:
			return s
		case s == toolsInstalled:
			out = s
		}
	}
	return out
}

var errToolsConflict = errors.New("its settings already have an entry of that name that galopin did not write")

// writeUsersFile replaces a file of the user's, through a link to it, keeping its
// mode.
func writeUsersFile(path string, body []byte) error {
	mode := fs.FileMode(0o600)
	if real, err := filepath.EvalSymlinks(path); err == nil {
		path = real
		if info, err := os.Stat(path); err == nil {
			mode = info.Mode().Perm()
		}
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return writeFileAtomic(path, body, mode)
}

// setUserTools adds the entry to engine's settings, or takes it out of them.
// Adding it is also the opt-in to this computer's own connectors at the
// endpoint, as 'galopin goose setup' is.
func setUserTools(engine, stateDir string, install bool) error {
	paths, f := userToolsFiles(engine)
	if f == nil {
		return fmt.Errorf("Cerea's tools cannot be added to this agent")
	}
	state := userToolsState(engine)
	switch {
	case state == "":
		return fmt.Errorf("its settings (%s) could not be read", paths[0])
	case state == toolsConflict && install:
		return errToolsConflict
	}
	var program string
	var args []string
	if install {
		if _, err := ensureLocalAgentsConfig(stateDir); err != nil {
			return err
		}
		var err error
		if program, args, err = toolsEntryCommand(stateDir); err != nil {
			return err
		}
	}
	// Where the entry is already, so that it is one and stays one.
	target := 0
	for i, p := range paths {
		if body, err := readOptional(p); err == nil {
			if s, _ := f.state(body); s == toolsInstalled {
				target = i
			}
		}
	}
	for i, p := range paths {
		body, err := readOptional(p)
		if err != nil {
			return err
		}
		next := body
		switch {
		case install && i == target:
			next, err = f.add(body, program, args)
		case !install && body != nil:
			next, err = f.remove(body)
		}
		if err != nil {
			return fmt.Errorf("%s: %w", p, err)
		}
		if string(next) != string(body) {
			if err := onlyOurEntryChanged(f, body, next); err != nil {
				return fmt.Errorf("%s: %w", p, err)
			}
			if err := writeUsersFile(p, next); err != nil {
				return err
			}
		}
	}
	return nil
}

var errToolsEdit = errors.New("galopin cannot change it without changing something else in it, so it is left as it is")

func onlyOurEntryChanged(f userToolsFile, before, after []byte) error {
	was, err := f.others(before)
	if err != nil {
		return err
	}
	is, err := f.others(after)
	if err != nil || !reflect.DeepEqual(was, is) {
		return errToolsEdit
	}
	return nil
}

// dropEmpty takes a key out once nothing is in it: adding and removing our entry
// makes and leaves such containers.
func dropEmpty(m map[string]any, key string) {
	switch v := m[key].(type) {
	case nil:
		delete(m, key)
	case map[string]any:
		if len(v) == 0 {
			delete(m, key)
		}
	case []any:
		if len(v) == 0 {
			delete(m, key)
		}
	}
}

// ---- goose: YAML, the entry 'galopin goose setup' writes

type gooseTools struct{}

func (gooseTools) state(body []byte) (string, error) {
	_, root, err := parseGooseConfig(string(body))
	if err != nil {
		return "", err
	}
	i := mapIndex(root, gooseKeyExtensions)
	if i < 0 || root.Content[i].Kind != yaml.MappingNode {
		return toolsMissing, nil
	}
	exts := root.Content[i]
	j := mapIndex(exts, gooseExtKey)
	if j < 0 {
		return toolsMissing, nil
	}
	var e struct {
		URI  string   `yaml:"uri"`
		Cmd  string   `yaml:"cmd"`
		Args []string `yaml:"args"`
	}
	if exts.Content[j].Decode(&e) != nil || !isUserToolsURL(e.URI) && !isUserToolsCommand(e.Cmd, e.Args) {
		return toolsConflict, nil
	}
	return toolsInstalled, nil
}

func (gooseTools) add(body []byte, program string, args []string) ([]byte, error) {
	ext := newGooseExt(program, args)
	out, err := applyGooseConfig(string(body), &gooseSidecar{Was: map[string]*string{}, Set: map[string]string{}}, false, "", "", &ext)
	return []byte(out), err
}

func (g gooseTools) remove(body []byte) ([]byte, error) {
	if s, err := g.state(body); err != nil || s != toolsInstalled {
		return body, err
	}
	out, _, err := withdrawGooseExtension(string(body), &gooseSidecar{})
	return []byte(out), err
}

func (gooseTools) others(body []byte) (map[string]any, error) {
	m := map[string]any{}
	if err := yaml.Unmarshal(body, &m); err != nil {
		return nil, err
	}
	if m == nil {
		m = map[string]any{}
	}
	if exts, ok := m[gooseKeyExtensions].(map[string]any); ok {
		if e, ok := exts[gooseExtKey].(map[string]any); ok {
			uri, _ := e["uri"].(string)
			cmd, _ := e["cmd"].(string)
			if isUserToolsURL(uri) || isUserToolsCommand(cmd, anyStrings(e["args"])) {
				delete(exts, gooseExtKey)
			}
		}
	}
	dropEmpty(m, gooseKeyExtensions)
	return m, nil
}

func anyStrings(v any) []string {
	list, _ := v.([]any)
	out := make([]string, len(list))
	for i, e := range list {
		out[i], _ = e.(string)
	}
	return out
}

// ---- Vibe: TOML, one [[mcp_servers]] table

type vibeTools struct{}

var (
	tomlHeader     = regexp.MustCompile(`(?m)^[ \t]*\[`)
	vibeServer     = regexp.MustCompile(`(?m)^[ \t]*\[\[[ \t]*mcp_servers[ \t]*\]\][ \t]*(?:#.*)?$`)
	vibeServerSub  = regexp.MustCompile(`^[ \t]*\[\[?[ \t]*mcp_servers\.`)
	vibeServerName = regexp.MustCompile(`(?m)^[ \t]*name[ \t]*=[ \t]*["']` + userToolsName + `["']`)
	vibeInline     = regexp.MustCompile(`(?m)^[ \t]*mcp_servers[ \t]*=[ \t]*(.*?)[ \t]*$`)
)

// block is the byte range of the server named cerea, its sub-tables included.
func (vibeTools) block(text string) (start, end int, found bool) {
	for _, at := range vibeServer.FindAllStringIndex(text, -1) {
		end := len(text)
		for _, h := range tomlHeader.FindAllStringIndex(text[at[1]:], -1) {
			if next := at[1] + h[0]; !vibeServerSub.MatchString(text[next:]) {
				end = next
				break
			}
		}
		own := text[at[1]:end]
		if sub := tomlHeader.FindStringIndex(own); sub != nil {
			own = own[:sub[0]]
		}
		if vibeServerName.MatchString(own) {
			return at[0], end, true
		}
	}
	return 0, 0, false
}

// topOfTOML is what comes before the first table: where a top-level key is.
func topOfTOML(text string) string {
	if at := tomlHeader.FindStringIndex(text); at != nil {
		return text[:at[0]]
	}
	return text
}

func parseTOML(body []byte) (map[string]any, error) {
	m := map[string]any{}
	if err := toml.Unmarshal(body, &m); err != nil {
		return nil, fmt.Errorf("it is not valid TOML: %w", err)
	}
	return m, nil
}

func vibeOurs(e map[string]any) bool {
	command, _ := e["command"].(string)
	return isUserToolsCommand(command, anyStrings(e["args"]))
}

func (v vibeTools) state(body []byte) (string, error) {
	m, err := parseTOML(body)
	if err != nil {
		return "", err
	}
	if in := vibeInline.FindStringSubmatch(topOfTOML(string(body))); in != nil && in[1] != "[]" {
		return "", errors.New("mcp_servers is written on one line")
	}
	out := toolsMissing
	servers, _ := m["mcp_servers"].([]any)
	for _, s := range servers {
		e, _ := s.(map[string]any)
		if e["name"] != userToolsName {
			continue
		}
		if !vibeOurs(e) {
			return toolsConflict, nil
		}
		out = toolsInstalled
	}
	return out, nil
}

func (vibeTools) others(body []byte) (map[string]any, error) {
	m, err := parseTOML(body)
	if err != nil {
		return nil, err
	}
	if servers, ok := m["mcp_servers"].([]any); ok {
		m["mcp_servers"] = slices.DeleteFunc(servers, func(s any) bool {
			e, _ := s.(map[string]any)
			return e["name"] == userToolsName && vibeOurs(e)
		})
	}
	dropEmpty(m, "mcp_servers")
	return m, nil
}

func (v vibeTools) add(body []byte, program string, args []string) ([]byte, error) {
	without, err := v.remove(body)
	if err != nil {
		return nil, err
	}
	text := string(without)
	// `mcp_servers = []` and a [[mcp_servers]] table cannot both be.
	if m := vibeInline.FindStringIndex(topOfTOML(text)); m != nil {
		text = text[:m[0]] + strings.TrimPrefix(text[m[1]:], "\n")
	}
	if text != "" {
		text = strings.TrimRight(text, "\n") + "\n\n"
	}
	quoted := make([]string, len(args))
	for i, a := range args {
		quoted[i] = tomlString(a)
	}
	// Vibe asks before a tool of this server runs, as for any other.
	return []byte(text + "[[mcp_servers]]\n" +
		"name = " + tomlString(userToolsName) + "\n" +
		"transport = \"stdio\"\n" +
		"command = " + tomlString(program) + "\n" +
		"args = [" + strings.Join(quoted, ", ") + "]\n" +
		"tool_timeout_sec = 300\n"), nil
}

func (v vibeTools) remove(body []byte) ([]byte, error) {
	if s, err := v.state(body); err != nil || s != toolsInstalled {
		return body, err
	}
	text := string(body)
	start, end, found := v.block(text)
	if !found {
		return nil, errToolsEdit
	}
	// A comment just above the next table is that table's.
	kept := text[start:end]
	tail := ""
	lines := strings.SplitAfter(kept, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" && !strings.HasPrefix(l, "#") {
			tail = strings.TrimLeft(strings.Join(lines[i+1:], ""), "\n")
			break
		}
	}
	head := strings.TrimRight(text[:start], "\n")
	rest := tail + text[end:]
	switch {
	case head == "":
		return []byte(rest), nil
	case rest == "":
		return []byte(head + "\n"), nil
	}
	return []byte(head + "\n\n" + rest), nil
}

// ---- opencode: JSON with comments, mcp.servers (or mcp itself, as opencode 1 wrote it)

type opencodeTools struct{}

type opencodeEntry struct {
	Type    string   `json:"type"`
	Command []string `json:"command"`
}

// opencodeOurs says an entry is galopin's.
func opencodeOurs(e *jsoncObject) bool {
	var command []string
	for _, m := range e.named("command") {
		_ = json.Unmarshal(m.value, &command)
	}
	if len(command) > 0 {
		return isUserToolsCommand(command[0], command[1:])
	}
	return isUserToolsURL(e.text("url"))
}

func (o opencodeTools) others(body []byte) (map[string]any, error) {
	// With a key twice, opencode reads the second and this editor the first.
	if root, err := parseJSONC(body); err != nil || root.repeats() {
		return nil, errToolsEdit
	}
	m := map[string]any{}
	if len(bytes.TrimSpace(body)) > 0 {
		if err := json.Unmarshal(plainJSON(body), &m); err != nil {
			return nil, err
		}
	}
	delete(m, "$schema") // added to a file we create
	mcp, _ := m["mcp"].(map[string]any)
	servers, _ := mcp["servers"].(map[string]any)
	for _, at := range []map[string]any{servers, mcp} {
		e, _ := at[userToolsName].(map[string]any)
		url, _ := e["url"].(string)
		if c := anyStrings(e["command"]); len(c) > 0 && isUserToolsCommand(c[0], c[1:]) || isUserToolsURL(url) {
			delete(at, userToolsName)
		}
	}
	if mcp != nil {
		dropEmpty(mcp, "servers")
		dropEmpty(m, "mcp")
	}
	return m, nil
}

// find is the entries named cerea, and the object new ones go into: the path of
// its keys from the root.
func (opencodeTools) find(body []byte) (root *jsoncObject, found []jsoncMember, into []string, err error) {
	if root, err = parseJSONC(body); err != nil || root == nil {
		return nil, nil, []string{"mcp", "servers"}, err
	}
	into = []string{"mcp", "servers"}
	mcp := root.object("mcp")
	if mcp == nil {
		return root, nil, into, nil
	}
	if servers := mcp.object("servers"); servers != nil {
		found = append(found, servers.named(userToolsName)...)
	} else {
		for _, m := range mcp.members {
			if m.child != nil && m.child.named("type") != nil {
				into = []string{"mcp"} // opencode 1's shape, which it still reads
			}
		}
	}
	return root, append(found, mcp.named(userToolsName)...), into, nil
}

func (o opencodeTools) state(body []byte) (string, error) {
	_, found, _, err := o.find(body)
	if err != nil {
		return "", err
	}
	out := toolsMissing
	for _, m := range found {
		if m.child == nil || !opencodeOurs(m.child) {
			return toolsConflict, nil
		}
		out = toolsInstalled
	}
	return out, nil
}

func (o opencodeTools) add(body []byte, program string, args []string) ([]byte, error) {
	entry, err := json.Marshal(opencodeEntry{Type: "local", Command: append([]string{program}, args...)})
	if err != nil {
		return nil, err
	}
	if _, found, _, err := o.find(body); err == nil && len(found) == 1 && string(found[0].value) == string(entry) {
		return body, nil
	}
	without, err := o.remove(body)
	if err != nil {
		return nil, err
	}
	root, _, into, err := o.find(without)
	if err != nil {
		return nil, err
	}
	if root == nil {
		without = []byte("{\n  \"$schema\": \"https://opencode.ai/config.json\"\n}\n")
		if root, err = parseJSONC(without); err != nil {
			return nil, err
		}
	}
	// Down to the deepest object there is; what is missing is written around the entry.
	at, rest := root, into
	for len(rest) > 0 {
		next := at.object(rest[0])
		if next == nil {
			if at.named(rest[0]) != nil {
				return nil, fmt.Errorf("its %q is not an object", rest[0])
			}
			break
		}
		at, rest = next, rest[1:]
	}
	member := `"` + userToolsName + `": ` + string(entry)
	for i := len(rest) - 1; i >= 0; i-- {
		member = `"` + rest[i] + `": {` + member + "}"
	}
	return at.insert(without, member), nil
}

func (o opencodeTools) remove(body []byte) ([]byte, error) {
	if s, err := o.state(body); err != nil || s == toolsMissing {
		return body, err
	}
	for {
		_, found, _, err := o.find(body)
		if err != nil {
			return nil, err
		}
		i := -1
		for j, m := range found {
			if m.child != nil && opencodeOurs(m.child) {
				i = j
			}
		}
		if i < 0 {
			return o.prune(body)
		}
		body = found[i].cut(body)
	}
}

// prune takes out mcp.servers and mcp once nothing is in them.
func (opencodeTools) prune(body []byte) ([]byte, error) {
	for _, path := range [][]string{{"mcp", "servers"}, {"mcp"}} {
		root, err := parseJSONC(body)
		if err != nil || root == nil {
			return body, err
		}
		parent := root
		if len(path) == 2 {
			if parent = root.object(path[0]); parent == nil {
				continue
			}
		}
		for _, m := range parent.named(path[len(path)-1]) {
			if m.child != nil && len(m.child.members) == 0 && strings.Join(strings.Fields(string(m.value)), "") == "{}" {
				body = m.cut(body)
			}
		}
	}
	return body, nil
}
