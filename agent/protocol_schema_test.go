package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/google/jsonschema-go/jsonschema"

	"galopin/internal/backend"
	"galopin/internal/files"
	"galopin/internal/link"
	"galopin/internal/policy"
	"galopin/internal/protofix"
	"galopin/internal/terminal"
	"galopin/internal/workspaces"
)

// The conformance test of ADR 0165 (Decision 4). Cerea's zod schemas are the source of
// the wire shapes; `npm run protocol-schema` emits them as JSON Schema into
// protocol-schema/protocol.schema.json, and this test checks galopin against that file:
//
//  1. every shared fixture's frame validates against the schema for its type, op and
//     direction (the frame, and for a req/res the op's args/result);
//  2. a schema is inferred from each registered Go struct (jsonschema.For) and its
//     property names and required set are compared with the emitted schema's, at every
//     level; the op results use resultTarget's shapes, which are test-local except where
//     the header there says otherwise (protocol_fixtures_test.go);
//  3. coverage: every property of every shape in $defs appears in at least one fixture
//     that validated against that shape (protoCoverageAllowed names the few that cannot).
//
// What this does and does not catch. The emitted objects are open, and an op's args and the
// frames galopin writes as maps (res, event, notice, mcp, credential, auth) have no Go
// struct, so (2) does not reach them. A property added only to the schema is caught by (3):
// no fixture carries it. A field galopin reads from args, or writes into such a frame, that
// the schema lacks is NOT caught (the fixtures are decoded strictly into the structs of
// results, events, notices and hello, which covers those, and run through the real dispatch,
// which accepts unknown args). A struct-backed shape is caught both ways by (2).
//
// Only property names and which are required are compared, not types: the fixtures,
// decoded strictly into the real structs, already pin the types. A known difference goes
// in protoSchemaAllowed with the reason; an entry nothing needs any more fails too, so the
// list cannot rot.

const protoSchemaFile = "protocol-schema/protocol.schema.json"

type protoSchema struct {
	Defs map[string]*jsonschema.Schema `json:"$defs"`
}

func loadProtoSchema(t *testing.T) *protoSchema {
	t.Helper()
	raw, err := os.ReadFile(filepath.FromSlash(protoSchemaFile))
	if err != nil {
		t.Fatalf("%v (run `npm run protocol-schema` in the repository root)", err)
	}
	var ps protoSchema
	if err := json.Unmarshal(raw, &ps); err != nil {
		t.Fatalf("%s: %v", protoSchemaFile, err)
	}
	if len(ps.Defs) < 50 {
		t.Fatalf("%s holds only %d shapes", protoSchemaFile, len(ps.Defs))
	}
	return &ps
}

// resolved is the validator for one named shape.
func (ps *protoSchema) resolved(t *testing.T, id string) *jsonschema.Resolved {
	t.Helper()
	if ps.Defs[id] == nil {
		t.Fatalf("the schema has no shape %q", id)
	}
	root := &jsonschema.Schema{Ref: "#/$defs/" + id, Defs: ps.Defs}
	rs, err := root.Resolve(nil)
	if err != nil {
		t.Fatalf("resolving %q: %v", id, err)
	}
	return rs
}

// callShapes: the machine calls whose args and result have a named shape.
var callShapes = map[string]struct{ args, result string }{
	"tools.token": {"ToolsTokenArgs", "ToolsTokenResult"},
}

// frameShapes: the schema shape of each frame type, and the directions it travels.
var frameShapes = map[string]struct {
	def        string
	directions []string
}{
	"hello":      {"HelloFrame", []string{"M→C"}},
	"welcome":    {"WelcomeFrame", []string{"C→M"}},
	"status":     {"StatusFrame", []string{"C→M"}},
	"req":        {"ReqFrame", []string{"C→M"}},
	"res":        {"ResFrame", []string{"M→C"}},
	"event":      {"EventFrame", []string{"M→C"}},
	"credential": {"CredentialFrame", []string{"M→C"}},
	"auth":       {"AuthFrame", []string{"M→C"}},
	"notice":     {"NoticeFrame", []string{"M→C"}},
	"call":       {"CallFrame", []string{"M→C"}},
	"callres":    {"CallResFrame", []string{"C→M"}},
	"mcp":        {"McpFrame", []string{"M→C", "C→M"}},
	// The browser extension's own frames (§10.9): not galopin's (see extensionOnlyFixtures).
	"connect":   {"ConnectFrame", []string{"M→C"}},
	"connected": {"ConnectedFrame", []string{"C→M"}},
	"browser":   {"BrowserFrame", []string{"M→C", "C→M"}},
	"ping":      {"PingFrame", []string{"M→C"}},
	"pong":      {"PongFrame", []string{"C→M"}},
}

func decodeAny(t *testing.T, raw []byte) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestProtocolFixturesValidateAgainstTheSchema(t *testing.T) {
	ps := loadProtoSchema(t)
	validated := map[string]int{}
	cov := newCoverage(ps)
	check := func(t *testing.T, f protofix.Fixture, def string, instance json.RawMessage) {
		t.Helper()
		v := decodeAny(t, instance)
		if err := ps.resolved(t, def).Validate(v); err != nil {
			t.Errorf("%s does not validate against %s: %v", f.File, def, err)
			return
		}
		validated[def]++
		cov.record(t, def, v)
	}
	for _, f := range protofix.Load(t) {
		h := f.Head(t)
		shape, ok := frameShapes[h.Type]
		if !ok {
			t.Errorf("%s: frame type %q has no schema shape in frameShapes", f.File, h.Type)
			continue
		}
		dirOK := false
		for _, d := range shape.directions {
			dirOK = dirOK || d == f.Meta.Direction
		}
		if !dirOK {
			t.Errorf("%s: a %q frame travels %v, the fixture says %q", f.File, h.Type, shape.directions, f.Meta.Direction)
		}
		check(t, f, shape.def, f.Frame)
		// A call frame carries its op, a callres only in the fixture's _meta.
		if shape, ok := callShapes[f.Meta.Op]; ok && (h.Type == "call" || h.Type == "callres") {
			switch {
			case h.Type == "call":
				check(t, f, shape.args, protofix.Field(f.Frame, "args"))
			case h.OK != nil && *h.OK:
				check(t, f, shape.result, protofix.Field(f.Frame, "result"))
			}
		}
		switch {
		case h.Type == "req":
			check(t, f, "op."+h.Op+".req", protofix.Field(f.Frame, "args"))
		case h.Type == "res" && h.OK != nil && *h.OK:
			check(t, f, "op."+f.Meta.Op+".res", protofix.Field(f.Frame, "result"))
		}
	}

	// Every op the machine dispatches has a request and a result shape, and the schema
	// has none for an op it does not.
	ops := dispatchedOps(t)
	for op := range fxRetiredOps {
		delete(ops, op)
	}
	for op := range ops {
		for _, side := range []string{"req", "res"} {
			if validated["op."+op+"."+side] == 0 {
				t.Errorf("op %s: no fixture was checked against op.%s.%s (is it in the schema?)", op, op, side)
			}
		}
	}
	for id := range ps.Defs {
		if !strings.HasPrefix(id, "op.") {
			continue
		}
		op := strings.TrimSuffix(strings.TrimSuffix(strings.TrimPrefix(id, "op."), ".req"), ".res")
		if !ops[op] {
			t.Errorf("the schema has %s for an op the machine does not dispatch", id)
		}
	}
	cov.assert(t)
}

// -- Coverage: every schema property is carried by a fixture ------------------------------

// The emitted schema's objects are open (additionalProperties is not false), and an op's
// args and the frames galopin writes as maps have no Go struct to compare, so a property
// only the schema has would validate and decode everywhere. Coverage closes that: every
// property of every shape in $defs (named "Def.prop", "Def.inline.prop" for an object
// written inline in a shape, the names protoSchemaAllowed uses) must appear in at least one
// fixture that validated against that shape. A new property therefore needs a fixture that
// carries it, and the fixtures are decoded strictly into the Go structs (results, events,
// notices, hello) and run through the real dispatch (op args), so galopin must accept it.
// A property no fixture can carry yet goes in protoCoverageAllowed with the reason; an
// entry a fixture now covers fails, so the list cannot rot.
type coverage struct {
	ps      *protoSchema
	w       shapeWalker
	seen    map[string]bool
	resolve map[string]*jsonschema.Resolved
}

func newCoverage(ps *protoSchema) *coverage {
	return &coverage{ps: ps, w: shapeWalker{defs: ps.Defs}, seen: map[string]bool{}, resolve: map[string]*jsonschema.Resolved{}}
}

// record marks the properties the instance, validated against def, carries.
func (c *coverage) record(t *testing.T, def string, inst any) {
	t.Helper()
	c.walk(t, def, "", c.ps.Defs[def], inst, 0)
}

func (c *coverage) walk(t *testing.T, owner, rel string, s *jsonschema.Schema, inst any, depth int) {
	t.Helper()
	if s == nil || depth > 60 {
		return
	}
	if s.Ref != "" {
		// A named shape: the instance counts toward it only if it validates against it
		// (the branch of a union it is not).
		id := strings.TrimPrefix(s.Ref, "#/$defs/")
		if c.validates(t, id, inst) {
			c.walk(t, id, "", c.ps.Defs[id], inst, depth+1)
		}
		return
	}
	if len(s.AnyOf)+len(s.OneOf) > 0 {
		for _, b := range append(append([]*jsonschema.Schema{}, s.AnyOf...), s.OneOf...) {
			c.walk(t, owner, rel, b, inst, depth+1)
		}
		return
	}
	switch x := inst.(type) {
	case []any:
		for _, e := range x {
			c.walk(t, owner, rel, s.Items, e, depth+1)
		}
	case map[string]any:
		if len(s.Properties) == 0 {
			// A map: its values are the shape.
			if s.AdditionalProperties != nil && s.AdditionalProperties.Not == nil {
				for _, v := range x {
					c.walk(t, owner, rel, s.AdditionalProperties, v, depth+1)
				}
			}
			return
		}
		for name, v := range x {
			if p, ok := s.Properties[name]; ok {
				c.seen[owner+rel+"."+name] = true
				c.walk(t, owner, rel+"."+name, p, v, depth+1)
			}
		}
	}
}

func (c *coverage) validates(t *testing.T, def string, inst any) bool {
	t.Helper()
	rs, ok := c.resolve[def]
	if !ok {
		rs = c.ps.resolved(t, def)
		c.resolve[def] = rs
	}
	return rs.Validate(inst) == nil
}

// universe: every property key of every shape.
func (c *coverage) universe() map[string]bool {
	out := map[string]bool{}
	for id, s := range c.ps.Defs {
		c.keys(id, "", s, out, 0)
	}
	return out
}

func (c *coverage) keys(owner, rel string, s *jsonschema.Schema, out map[string]bool, depth int) {
	if s == nil || depth > 20 {
		return
	}
	for _, branch := range c.w.flatten(s, owner, 0) {
		if branch.owner != owner {
			continue // a named shape reached from here has its own entry in $defs
		}
		for name, p := range branch.s.Properties {
			out[owner+rel+"."+name] = true
			c.keys(owner, rel+"."+name, p, out, depth+1)
		}
	}
}

func (c *coverage) assert(t *testing.T) {
	t.Helper()
	all := c.universe()
	var missing []string
	for k := range all {
		if c.seen[k] {
			if _, ok := protoCoverageAllowed[k]; ok {
				t.Errorf("protoCoverageAllowed has an entry a fixture now covers: %q", k)
			}
			continue
		}
		if _, ok := protoCoverageAllowed[k]; !ok {
			missing = append(missing, k)
		}
	}
	sort.Strings(missing)
	for _, k := range missing {
		t.Errorf("no fixture carries %s: add one (agent/protocol-fixtures) that sets it, or, if none can yet, add it to protoCoverageAllowed with the reason", k)
	}
	for k := range protoCoverageAllowed {
		if !all[k] {
			t.Errorf("protoCoverageAllowed names %q, which is not a property of the schema", k)
		}
	}
}

// protoCoverageAllowed: properties no fixture carries, each with why. Prefer a fixture.
var protoCoverageAllowed = map[string]string{
	"Policy.permission.rules": "ts-only in protoSchemaAllowed: galopin's policy.PermissionInfo has no rules (retired, ADR 0109), and a fixture carrying it fails the strict decode into link.Hello",
	"SavedApproval.action":    "ts-only in protoSchemaAllowed: backend.SavedApproval has no such field, so a fixture cannot carry it",
	"SavedApproval.resource":  "ts-only in protoSchemaAllowed: backend.SavedApproval has no such field, so a fixture cannot carry it",
	"Question.custom":         "ts-only in protoSchemaAllowed: backend.Question has no such field, so a fixture cannot carry it",
}

// -- Go structs against the schema -------------------------------------------------

// A struct's schema comes from jsonschema.For: a field is required unless it is omitempty
// or omitzero.
type goShape struct {
	name string
	// def is the schema shape the struct is compared with.
	def string
	typ reflect.Type
	// tsIgnore: top-level properties the schema has that never belong to this struct
	// (the link adds them when it writes the frame).
	tsIgnore []string
}

func shapeOf[T any](name, def string, tsIgnore ...string) goShape {
	return goShape{name: name, def: def, typ: reflect.TypeFor[T](), tsIgnore: tsIgnore}
}

// The registered structs: every Go type that is a wire shape of its own. Ops' result
// shapes are added from resultTarget below. Frames galopin writes as maps (res, event,
// notice, mcp, credential, auth) have no struct; the fixtures cover them.
func registeredShapes() []goShape {
	return []goShape{
		// hello: link.Hello holds what the link then wraps in type, protocol and credential.
		shapeOf[link.Hello]("link.Hello", "HelloFrame", "type", "protocol", "credential"),
		shapeOf[link.BackendInfo]("link.BackendInfo", "Backend"),
		shapeOf[link.PolicyInfo]("link.PolicyInfo", "Policy"),
		shapeOf[link.MachineInfo]("link.MachineInfo", "Machine"),
		shapeOf[runToken]("runToken", "ToolsTokenResult"),
		shapeOf[workspaceView]("workspaceView", "Workspace"),
		shapeOf[workspaces.Directory]("workspaces.Directory", "Directory"),
		shapeOf[backend.Session]("backend.Session", "Session"),
		shapeOf[backend.Message]("backend.Message", "Message"),
		shapeOf[backend.Part]("backend.Part", "Part"),
		shapeOf[backend.ToolAttachment]("backend.ToolAttachment", "ToolAttachment"),
		shapeOf[backend.Presented]("backend.Presented", "ToolPresented"),
		shapeOf[backend.PermissionRequest]("backend.PermissionRequest", "PermissionRequest"),
		shapeOf[backend.Mode]("backend.Mode", "Mode"),
		shapeOf[backend.Model]("backend.Model", "Model"),
		shapeOf[backend.Usage]("backend.Usage", "Usage"),
		shapeOf[backend.FileDiff]("backend.FileDiff", "FileDiff"),
		shapeOf[backend.Todo]("backend.Todo", "Todo"),
		shapeOf[backend.QueuedPrompt]("backend.QueuedPrompt", "QueuedPrompt"),
		shapeOf[backend.QuestionItem]("backend.QuestionItem", "Question"),
		shapeOf[backend.QuestionRequest]("backend.QuestionRequest", "QuestionRequest"),
		shapeOf[backend.TranscriptEntry]("backend.TranscriptEntry", "TranscriptEntry"),
		shapeOf[backend.Transcript]("backend.Transcript", "Transcript"),
		shapeOf[backend.RetryInfo]("backend.RetryInfo", "RetryInfo"),
		shapeOf[backend.Command]("backend.Command", "Command"),
		shapeOf[backend.Attachment]("backend.Attachment", "Attachment"),
		shapeOf[backend.SavedApproval]("backend.SavedApproval", "SavedApproval"),
		shapeOf[ruleView]("ruleView", "PermissionRule"),
		shapeOf[files.Entry]("files.Entry", "FileEntry"),
		shapeOf[files.ListResult]("files.ListResult", "FilesListResult"),
		shapeOf[files.ReadResult]("files.ReadResult", "FilesReadResult"),
		shapeOf[files.StatusResult]("files.StatusResult", "FilesStatusResult"),
		shapeOf[files.FindResult]("files.FindResult", "FilesFindResult"),
		shapeOf[files.GrepMatch]("files.GrepMatch", "GrepMatch"),
		shapeOf[files.GrepResult]("files.GrepResult", "FilesGrepResult"),
		shapeOf[files.WatchResult]("files.WatchResult", "FilesWatchResult"),
		shapeOf[files.GitStatusResult]("files.GitStatusResult", "GitStatusResult"),
		shapeOf[files.GitDiffResult]("files.GitDiffResult", "GitDiffResult"),
		shapeOf[files.GitBranchResult]("files.GitBranchResult", "GitBranchResult"),
		shapeOf[files.GitCommitResult]("files.GitCommitResult", "GitCommitResult"),
		shapeOf[terminal.Snapshot]("terminal.Snapshot", "Terminal"),
		// files.changed is the watcher's notice, written as a map; terminal.Notice is the other three.
		shapeOf[terminal.Notice]("terminal.Notice", "Notice", "paths", "overflow"),
	}
}

// protoSchemaAllowed lists every known difference between a Go struct and the schema, by
// "<shape>.<property> <kind>", each with why it is not a bug to fix now. The shape is the
// schema's name for the object that owns the property ("Session"; "op.session.diff.res" for
// an op's result; a property of an object written inline in a shape is "Policy.permission.max").
// A struct nested in another is compared where it appears, so a difference is listed once.
// Kinds:
//
//	go-only        galopin sends the property, the schema does not name it
//	ts-only        the schema names it, galopin never sends it
//	required-go    galopin always sends it, the schema makes it optional
//	required-ts    the schema requires it, galopin leaves it out when empty
//
// An entry nothing needs any more fails the test, so the list cannot rot.
var protoSchemaAllowed = func() map[string]string {
	out := map[string]string{}
	for _, g := range []struct {
		why  string
		keys []string
	}{
		{
			"Cerea reads a missing or null list as none; galopin always sends one",
			[]string{"op.agents.list.res.agents required-go", "op.agents.setDefault.res.agents required-go"},
		},
		{
			"galopin always sends it; optional in the schema, which also reads an older galopin",
			[]string{
				"op.agents.list.res.agents.setup required-go",
				"op.agents.list.res.agents.canChangeSetup required-go",
				"op.agents.list.res.agents.tools required-go",
				"op.agents.setDefault.res.agents.setup required-go",
				"op.agents.setDefault.res.agents.canChangeSetup required-go",
				"op.agents.setDefault.res.agents.tools required-go",
				"op.agents.setSetup.res.agents required-go",
				"op.agents.setSetup.res.agents.setup required-go",
				"op.agents.setSetup.res.agents.canChangeSetup required-go",
				"op.agents.setSetup.res.agents.tools required-go",
				"op.agents.tools.res.agents required-go",
				"op.agents.tools.res.agents.setup required-go",
				"op.agents.tools.res.agents.canChangeSetup required-go",
				"op.agents.tools.res.agents.tools required-go",
			},
		},
		{
			"galopin sends it; Cerea does not read it, so the schema does not name it yet (the field is " +
				"documented in PROTOCOL.md where noted there). Adding it to the zod schema is a one-line change " +
				"that gives the type an optional field: left for the owner, as a type change.",
			[]string{
				"Policy.commandShell go-only",
				"Policy.projectConfig go-only",
				"Policy.warnings go-only",
				"Workspace.archived go-only",
				"Workspace.projectConfigIgnored go-only",
				"Session.agent go-only",
				"Message.aborted go-only",
				"Mode.model go-only",
				"ToolPresented.view go-only",
				"Backend.capabilities.commands go-only",
				"Backend.capabilities.permissions go-only",
			},
		},
		{
			"the schema reads it, galopin never sends it today: an older galopin's spelling or a field the " +
				"Go struct dropped. Left in the schema because Cerea still reads it; to be removed or " +
				"restored once the owner decides which side is right.",
			[]string{
				"Policy.permission.rules ts-only",
				"SavedApproval.action ts-only",
				"SavedApproval.resource ts-only",
				"Question.custom ts-only", // consequence: Cerea reads q.custom !== false (codeInboxCards.ts:78) and galopin never sends it, so the question card always offers "other" (allowOther) even for a backend question that disallows a custom answer
			},
		},
		{
			"session.sync adds hasMore and before around the Transcript struct (checkSync strips them from " +
				"the snapshot the same way), so the struct has no field for them.",
			[]string{"Transcript.hasMore ts-only", "Transcript.before ts-only"},
		},
		{
			"a tolerant reader: the schema makes it optional because an older galopin, or a gateway that nulls " +
				"what is unset, may leave it out, while current galopin always sends it (a hello's older " +
				"machines are named in PROTOCOL.md §4/§5).",
			[]string{
				"HelloFrame.machine required-go",
				"Policy.autoAccept required-go",
				"Policy.fileDeny required-go",
				"Policy.files required-go",
				"Policy.maxTerminals required-go",
				"Policy.permission required-go",
				"Policy.permission.max required-go",
				"Policy.terminal required-go",
				"Transcript.questions required-go",
				"HistoryPage.before required-go",
				"PermissionRule.source required-go",
				"Command.origin required-go",
				"Command.shell required-go",
			},
		},
		{
			"the lenient reader of a result (parsePermissionRules, parseMcpList, parseDelegateProfiles, " +
				"session.changes): every field is optional or nullish on purpose, because the gateway nulls " +
				"optional fields and a malformed entry must not drop the whole answer.",
			[]string{
				"SavedApproval.patterns required-go",
				"SavedApproval.permission required-go",
				"SavedApproval.removable required-go",
				"SavedApproval.sessionId required-go",
				"op.permission.rules.res.agent required-go",
				"op.permission.rules.res.coordination required-go",
				"op.permission.rules.res.mode required-go",
				"op.permission.rules.res.safeDirs required-go",
				"op.mcp.list.res.servers required-go",
				"op.mcp.list.res.servers.allowedTools required-go",
				"op.mcp.list.res.servers.description required-go",
				"op.mcp.list.res.servers.detail required-go",
				"op.mcp.list.res.servers.openChannels required-go",
				"op.profiles.list.res.default required-go",
				"op.profiles.list.res.profiles required-go",
				"op.profiles.list.res.profiles.model required-go",
				"op.profiles.set.res.default required-go",
				"op.profiles.set.res.profiles required-go",
				"op.profiles.set.res.profiles.model required-go",
				"SessionChangesResult.files required-go",
				"SessionChangesResult.files.additions required-go",
				"SessionChangesResult.files.after required-go",
				"SessionChangesResult.files.before required-go",
				"SessionChangesResult.files.deletions required-go",
				"SessionChangesResult.running required-go",
				"SessionChangesResult.since required-go",
			},
		},
		{
			"the Cerea browser extension's capability (§10.9): galopin is not an extension.",
			[]string{"Machine.capabilities.browserPipe ts-only"},
		},
	} {
		for _, k := range g.keys {
			if out[k] != "" {
				panic("protoSchemaAllowed: duplicate " + k)
			}
			out[k] = g.why
		}
	}
	return out
}()

type shapeView struct {
	props    map[string]*jsonschema.Schema
	required map[string]bool
	// owner is the named shape the view was reached through (the schema's `$defs` name), "" for
	// an object written inline.
	owner string
}

// shapeWalker flattens a schema into the object shape(s) it describes: it follows $ref,
// takes the branches of anyOf and oneOf (a nullable or a union), and looks through an array's
// items and a map's values.
type shapeWalker struct{ defs map[string]*jsonschema.Schema }

type ownedSchema struct {
	s     *jsonschema.Schema
	owner string
}

func (w shapeWalker) flatten(s *jsonschema.Schema, owner string, depth int) []ownedSchema {
	if s == nil || depth > 40 {
		return nil
	}
	if s.Ref != "" {
		id := strings.TrimPrefix(s.Ref, "#/$defs/")
		return w.flatten(w.defs[id], id, depth+1)
	}
	var out []ownedSchema
	for _, b := range append(append([]*jsonschema.Schema{}, s.AnyOf...), s.OneOf...) {
		out = append(out, w.flatten(b, owner, depth+1)...)
	}
	if len(out) > 0 {
		return out
	}
	if s.Items != nil {
		return w.flatten(s.Items, owner, depth+1)
	}
	if len(s.Properties) == 0 && s.AdditionalProperties != nil && s.AdditionalProperties.Not == nil {
		return w.flatten(s.AdditionalProperties, owner, depth+1)
	}
	return []ownedSchema{{s, owner}}
}

// view merges the object shapes among the flattened schemas: a property is there when any
// variant has it, and required when every variant requires it.
func (w shapeWalker) view(s *jsonschema.Schema, owner string) (shapeView, bool) {
	v := shapeView{props: map[string]*jsonschema.Schema{}, required: map[string]bool{}}
	n := 0
	for _, os := range w.flatten(s, owner, 0) {
		o := os.s
		if len(o.Properties) == 0 {
			continue
		}
		n++
		if n == 1 {
			v.owner = os.owner
		}
		for name, p := range o.Properties {
			if _, ok := v.props[name]; !ok {
				v.props[name] = p
			}
			req := false
			for _, r := range o.Required {
				req = req || r == name
			}
			if n == 1 {
				v.required[name] = req
			} else if !req {
				v.required[name] = false
			}
		}
		// A property an earlier variant lacks is not required of all of them.
		for name := range v.required {
			if _, ok := o.Properties[name]; !ok {
				v.required[name] = false
			}
		}
	}
	return v, n > 0
}

// diffShapes compares the Go side's schema with the emitted one at every level. A
// difference is named by the schema shape that owns the property: "Session.modeId", or
// "Policy.permission.max" for a property of an object written inline in a shape.
func (w shapeWalker) diffShapes(owner, rel string, goS, tsS *jsonschema.Schema, tsIgnore map[string]bool, out map[string]bool) {
	gv, gok := w.view(goS, "")
	tv, tok := w.view(tsS, owner)
	if !gok || !tok {
		return
	}
	if tv.owner != "" && tv.owner != owner {
		owner, rel = tv.owner, ""
	}
	for name := range tsIgnore {
		delete(tv.props, name)
		delete(tv.required, name)
	}
	names := map[string]bool{}
	for n := range gv.props {
		names[n] = true
	}
	for n := range tv.props {
		names[n] = true
	}
	for n := range names {
		at := owner + rel + "." + n
		_, inGo := gv.props[n]
		_, inTS := tv.props[n]
		switch {
		case inGo && !inTS:
			out[at+" go-only"] = true
		case !inGo && inTS:
			out[at+" ts-only"] = true
		default:
			if gv.required[n] && !tv.required[n] {
				out[at+" required-go"] = true
			}
			if !gv.required[n] && tv.required[n] {
				out[at+" required-ts"] = true
			}
			w.diffShapes(owner, rel+"."+n, gv.props[n], tv.props[n], nil, out)
		}
	}
}

// goSchemaOptions: jsonschema.For reads struct tags, but a type with its own MarshalJSON
// (backend/marshal.go) writes fields the tags would drop (modeId as null, patterns as an empty
// array). For each such type the required set is taken from what its zero value marshals, the
// keys it always writes, and the patched schema stands in wherever the type is nested.
func goSchemaOptions(t *testing.T, shapes []goShape) *jsonschema.ForOptions {
	t.Helper()
	marshaler := reflect.TypeFor[json.Marshaler]()
	var types []reflect.Type
	for _, sh := range shapes {
		if sh.typ.Implements(marshaler) {
			types = append(types, sh.typ)
		}
	}
	overrides := map[reflect.Type]*jsonschema.Schema{}
	for pass := 0; pass < 2; pass++ {
		for _, typ := range types {
			rest := map[reflect.Type]*jsonschema.Schema{}
			for k, v := range overrides {
				if k != typ {
					rest[k] = v
				}
			}
			base, err := jsonschema.ForType(typ, &jsonschema.ForOptions{IgnoreInvalidTypes: true, TypeSchemas: rest})
			if err != nil {
				t.Fatalf("%s: %v", typ, err)
			}
			raw, err := json.Marshal(reflect.New(typ).Elem().Interface())
			if err != nil {
				t.Fatalf("%s: %v", typ, err)
			}
			var always map[string]json.RawMessage
			if err := json.Unmarshal(raw, &always); err != nil {
				t.Fatalf("%s: %v", typ, err)
			}
			base.Required = nil
			for name := range base.Properties {
				if _, ok := always[name]; ok {
					base.Required = append(base.Required, name)
				}
			}
			for name := range always {
				if _, ok := base.Properties[name]; !ok {
					t.Errorf("%s marshals %q, which jsonschema.For does not see", typ, name)
				}
			}
			sort.Strings(base.Required)
			overrides[typ] = base
		}
	}
	return &jsonschema.ForOptions{IgnoreInvalidTypes: true, TypeSchemas: overrides}
}

func TestGoStructsMatchTheSchema(t *testing.T) {
	ps := loadProtoSchema(t)
	w := shapeWalker{defs: ps.Defs}

	shapes := registeredShapes()
	// Every dispatched op's result: the Go shape resultTarget decodes it into.
	ops := dispatchedOps(t)
	for op := range fxRetiredOps {
		delete(ops, op)
	}
	for _, op := range fxSortedKeys(ops) {
		target := resultTarget(op)
		if target == nil {
			continue // session.sync: two shapes, checked through backend.Transcript
		}
		shapes = append(shapes, goShape{name: "result " + op, def: "op." + op + ".res", typ: reflect.TypeOf(target).Elem()})
	}

	forOpts := goSchemaOptions(t, shapes)
	used := map[string]bool{}
	reported := map[string]bool{}
	for _, sh := range shapes {
		goS, err := jsonschema.ForType(sh.typ, forOpts)
		if err != nil {
			t.Errorf("%s: %v", sh.name, err)
			continue
		}
		tsS := ps.Defs[sh.def]
		if tsS == nil {
			t.Errorf("%s: the schema has no shape %q", sh.name, sh.def)
			continue
		}
		ignore := map[string]bool{}
		for _, n := range sh.tsIgnore {
			ignore[n] = true
		}
		diffs := map[string]bool{}
		w.diffShapes(sh.def, "", goS, tsS, ignore, diffs)
		for key := range diffs {
			if _, ok := protoSchemaAllowed[key]; ok {
				used[key] = true
				continue
			}
			if !reported[key] {
				reported[key] = true
				t.Errorf("%s: %s (compared %s with %s)\n\tfix the Go struct or the zod schema; if the difference is meant, add %q to protoSchemaAllowed with the reason", sh.name, key, sh.name, sh.def, key)
			}
		}
	}

	// The capability maps are maps in Go: their keys are what buildHello sends.
	built := buildHello(allCapsBackend{}, policy.Default())
	capKeys := func(m map[string]bool) map[string]bool {
		out := map[string]bool{}
		for k := range m {
			out[k] = true
		}
		return out
	}
	for _, c := range []struct {
		name string
		def  string
		keys map[string]bool
	}{
		{"backend capabilities", "Backend", capKeys(built.Backends[0].Capabilities)},
		{"machine capabilities", "Machine", capKeys(built.Machine.Capabilities)},
	} {
		v, _ := w.view(ps.Defs[c.def].Properties["capabilities"], c.def)
		got := map[string]bool{}
		for n := range v.props {
			got[n] = true
		}
		missing, extra := fxDiffSets(c.keys, got)
		for _, n := range missing {
			if key := c.def + ".capabilities." + n + " go-only"; protoSchemaAllowed[key] != "" {
				used[key] = true
				continue
			}
			t.Errorf("%s: galopin sends %q, the schema does not list it", c.name, n)
		}
		for _, n := range extra {
			if key := c.def + ".capabilities." + n + " ts-only"; protoSchemaAllowed[key] != "" {
				used[key] = true
				continue
			}
			t.Errorf("%s: the schema lists %q, galopin never sends it", c.name, n)
		}
		for _, n := range v.requiredNames() {
			if !c.keys[n] {
				t.Errorf("%s: %q is required by the schema but galopin does not send it", c.name, n)
			}
		}
	}
	for key := range protoSchemaAllowed {
		if !used[key] {
			t.Errorf("protoSchemaAllowed has an entry no longer needed: %q", key)
		}
	}
}

func (v shapeView) requiredNames() []string {
	var out []string
	for n, r := range v.required {
		if r {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}
