// Package decide is galopin's one permission decision (ADR 0097): every
// permission request an agent raises, from any backend, is answered here with
// reject, once or card. It performs no I/O and knows nothing of opencode's rule
// algebra; adapters normalise their agent's request into a Request and send the
// Result back as the agent's own reply. galopin never answers "always".
package decide

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"galopin/internal/permrules"
)

// Verdict is what to do with one request, ordered by how much it permits.
type Verdict int

const (
	// Reject refuses the request (galopin answers the agent, no card).
	Reject Verdict = iota
	// Card shows the request to a person.
	Card
	// Once answers "once" at once.
	Once
)

func (v Verdict) String() string {
	switch v {
	case Reject:
		return "reject"
	case Card:
		return "card"
	default:
		return "once"
	}
}

// Category is the kind of call a permission key stands for.
type Category string

const (
	Read         Category = "read"
	Edit         Category = "edit"
	Bash         Category = "bash"
	Web          Category = "web"
	Outside      Category = "outside-workspace"
	Spawn        Category = "spawn"
	Internal     Category = "internal"
	Brake        Category = "brake"
	MCP          Category = "mcp"
	Coordination Category = "coordination"
)

// Request is one permission request, normalised. Key is the agent's own
// permission name (opencode's: read, edit, bash, external_directory, ...).
type Request struct {
	Key      string
	Patterns []string
	// Command is a bash ask's full command line (opencode's metadata.command),
	// which can name more than its patterns do (a redirect, a substitution, a
	// background job). Empty when the agent sent none.
	Command string
	// Workspace is the root directory of the session's workspace.
	Workspace string
	// Workdir is the directory the agent's bash call asked to run in (opencode's
	// tool input workdir), when it named one. "" means the session's own.
	Workdir string
	// Removes marks an edit ask that deletes or moves a file, when the agent
	// says which it is: an "always" given on an edit does not cover it.
	Removes bool
	// Args is the text of a tool call's arguments (a connector or MCP tool, a
	// web fetch), for the secret-value guard to search. Never shown or logged.
	Args string
	// SecretRules is set by Decide, never by a caller: the session is on Auto with
	// the outside-access row on Secret rules, so the outgoing check reads a computed
	// word narrowly (envblind.go). With any other row it stays false and the check
	// is the one every other word has always had.
	SecretRules bool
}

// State is the ROOT session's state: a subagent is decided by its root's.
type State struct {
	Mode       permrules.Action
	Exceptions []permrules.Exception
	// Auto marks an Auto session (Mode is Ask): the classes in AutoRun run with
	// no card, every other class is a card (ADR 0109 amendment). A nil AutoRun
	// on an Auto session runs nothing.
	Auto    bool
	AutoRun map[Class]bool
	// SecretRules is the outside-access row's fourth value on an Auto session
	// ("Secret rules", C175). Only then: reading and editing any file runs
	// (credential stores included), a card comes only when a secret would leave the
	// computer, and the outside class runs. The row set to Reviewer, You or Runs
	// does not apply any of this: those rows behave as they always did.
	SecretRules bool
}

// Policy is the machine's, never a session's.
type Policy struct {
	// Deny is the classes this machine's owner refuses locally (--deny; ADR
	// 0109): refuse-only, never set over the link.
	Deny map[Class]bool
	// SafeDirs are the safe external directories: their contents never ask.
	SafeDirs []string
	// PlanDirs are directories the plan agent writes its plans into.
	PlanDirs []string
	// OwnPlan is the asking session's plan file, less ".md", where it lies among
	// galopin's own files: it (and its subagents' plans) is read and written
	// despite that. Ending in a separator it is the plans folder of a session
	// whose plan name is not known yet: only a file nobody has written.
	OwnPlan string
	// Protected is galopin's own paths (a fixed refusal) and the credential
	// stores (the secrets class). The zero value protects nothing.
	Protected Protected
}

// Result is a verdict with the step that produced it and a refusal text.
type Result struct {
	Verdict  Verdict
	Step     string
	Category Category
	// Class is the permission class the request belongs to ("" for an
	// in-project read and the like): the label a card carries.
	Class  Class
	Reason string
	// Leak is set when the request carries the value of a local secret (step
	// "secret-value"): the key and file, never the value.
	Leak *SecretLeak
}

// Refusal texts, which the agent shows its model.
const (
	PlanReason = "This session is set to Plan: running commands, editing files, fetching from the web and other changes are switched off. Reading and searching the project still work. Say what you would run or change and ask the person to switch the session to Ask or Allow."
)

// FloorReason is the refusal for galopin's own state and configuration.
const FloorReason = "This is galopin's own configuration or state, which no session may touch."

func denyReason(c Class) string {
	return "This machine's owner has refused " + c.Meaning() + " (galopin --deny " + string(c) + ")."
}

// Classify maps a request to its category. sensitive is set for a read that
// opencode keeps behind a card on its own (*.env files).
func Classify(p Policy, r Request) (cat Category, sensitive bool) {
	switch r.Key {
	case "read":
		for _, pat := range r.Patterns {
			if strings.HasPrefix(pat, "mcp:") {
				return MCP, false
			}
		}
		for _, pat := range r.Patterns {
			if isSensitive(pat) {
				sensitive = true
			}
			if !p.withinPattern(r.Workspace, pat) {
				return Outside, sensitive
			}
		}
		return Read, sensitive
	case "glob", "grep", "list", "lsp", "skill":
		return Read, false
	case "edit":
		for _, pat := range r.Patterns {
			if !p.withinPattern(r.Workspace, pat) {
				return Outside, false
			}
		}
		return Edit, false
	case "bash":
		return Bash, p.Protected.bashSensitive(r)
	case "webfetch", "websearch", "codesearch":
		return Web, false
	case "external_directory":
		return Outside, false
	case "task":
		return Spawn, false
	case "todowrite", "todoread", "question", "plan_enter", "plan_exit":
		return Internal, false
	case "doom_loop":
		return Brake, false
	case "session_list", "session_read", "session_send", "session_spawn", "session_cleanup", "schedule":
		return Coordination, false
	}
	return MCP, false
}

// NamedKeys are the permission names Classify reads as something other than an
// MCP tool.
var NamedKeys = []string{
	"read", "glob", "grep", "list", "lsp", "skill", "edit", "bash", "webfetch", "websearch", "codesearch",
	"external_directory", "task", "todowrite", "todoread", "question", "plan_enter", "plan_exit", "doom_loop",
	"session_list", "session_read", "session_send", "session_spawn", "session_cleanup", "schedule",
}

// Known reports whether key is a permission name the function classifies on
// purpose, as opposed to the cautious default every other name gets (MCP: an
// effectful tool). The live canary fails when opencode adds a name that is not
// known here, so each new name is decided by a person.
func Known(key string) bool {
	// opencode 2's own tools beyond the file/shell set: `execute` (Code Mode, denied
	// by the floor) and `browser` (denied by default) are decided on purpose to
	// get the cautious default, and its `opencode_*` utility tools (session
	// rename/move, worktrees, MCP resource and model lists) likewise ask like any
	// effectful tool, because session_move and worktree_* can leave the workspace.
	// opencode 2's `automation_*` tools (list, create, delete, pause, resume) manage
	// opencode's own scheduled automations. They do not ask by themselves, and an
	// automation runs later with no one there, so galopin turns the feature off
	// (`automations: false`). Were one offered anyway, the permission plugin asks
	// for it, and it takes the cautious default (MCP, class Tools) rather than Read.
	if key == "execute" || key == "browser" || strings.HasPrefix(key, "opencode_") || strings.HasPrefix(key, "automation_") {
		return true
	}
	switch key {
	case "read", "glob", "grep", "list", "lsp", "skill", "edit", "bash", "webfetch", "websearch",
		"codesearch", "external_directory", "task", "todowrite", "todoread", "question", "plan_enter",
		"plan_exit", "doom_loop", "session_list", "session_read", "session_send", "session_spawn", "session_cleanup", "schedule":
		return true
	}
	return false
}

func isSensitive(path string) bool {
	// case-insensitive: `.ENV` is the same file on macOS
	base := strings.ToLower(filepath.Base(path))
	if strings.HasSuffix(base, ".env.example") {
		return false
	}
	// .envrc is direnv's: it exports secrets (and runs code) for the directory
	return strings.HasSuffix(base, ".env") || strings.Contains(base, ".env.") || base == ".envrc"
}

// withinPattern is within for a read or edit pattern: a relative one (`../x`)
// is taken from the session's directory, and `~/` from the home directory, so
// neither slips past as "not absolute".
func (p Policy) withinPattern(workspace, pat string) bool {
	if workspace == "" && !strings.HasPrefix(pat, "~") && !filepath.IsAbs(pat) {
		return true // nothing to resolve against
	}
	return p.within(workspace, p.patternPath(workspace, pat))
}

// patternPath is a read or edit pattern as an absolute path, its `..` left in.
func (p Policy) patternPath(workspace, pat string) string {
	if strings.HasPrefix(pat, "~") {
		return p.Protected.rawAbs(pat, workspace)
	}
	return joinRaw(workspace, pat)
}

// within reports whether path is inside the workspace or a safe directory. It is
// judged on where the path really is: a symlink inside the workspace that points
// outside is outside (audit L2), so both the lexical and the symlink-resolved
// forms must be inside.
func (p Policy) within(workspace, path string) bool {
	if workspace != "" && underReal(workspace, path) {
		return true
	}
	for _, d := range p.SafeDirs {
		if underReal(d, path) {
			return true
		}
	}
	return false
}

// underReal is under both on the paths as written and on where they really lead.
// A path that cannot be resolved is not inside.
func underReal(dir, path string) bool {
	if !under(dir, path) {
		return false
	}
	rp, ok := resolve(strings.TrimSuffix(path, "/*"))
	if !ok {
		return false
	}
	rd, ok := resolve(dir)
	if !ok {
		rd = filepath.Clean(dir)
	}
	return under(rd, rp)
}

func under(dir, path string) bool {
	dir = strings.TrimSuffix(filepath.Clean(dir), "/")
	path = filepath.Clean(strings.TrimSuffix(path, "/*"))
	return path == dir || strings.HasPrefix(path, dir+"/")
}

func (p Policy) planPath(workspace, pat string) bool {
	if workspace == "" {
		if permrules.Match(pat, ".opencode/plans/*.md") && !strings.Contains(pat, "..") {
			return true
		}
	} else if strings.HasSuffix(pat, ".md") {
		// under the workspace's own plans folder, even if that is a link
		ws, ok := resolve(workspace)
		to, toOK := resolve(p.patternPath(workspace, pat))
		if ok && toOK && under(filepath.Join(ws, ".opencode", "plans"), to) {
			return true
		}
	}
	return underAny(p.PlanDirs, pat)
}

// ownPlan says r only reads or writes the asking session's own plan files.
func (p Policy) ownPlan(r Request) bool {
	if p.OwnPlan == "" || (r.Key != "edit" && r.Key != "read") || r.Removes {
		return false
	}
	dir := filepath.Dir(p.OwnPlan)
	base := regexp.QuoteMeta(filepath.Base(p.OwnPlan)) + `(-agent-[A-Za-z0-9-]+)?`
	// the plan's name is not known yet: only a file nobody has written
	unnamed := strings.HasSuffix(p.OwnPlan, string(filepath.Separator))
	if unnamed {
		base = `[a-z0-9-]+`
	}
	real, ok := resolve(dir)
	if !ok {
		real = filepath.Clean(dir)
	}
	name := regexp.MustCompile("^" + base + `\.md$`)
	return allMatch(r.Patterns, func(pat string) bool {
		to, ok := resolve(pat)
		if unnamed {
			if _, err := os.Lstat(pat); !errors.Is(err, fs.ErrNotExist) {
				return false
			}
		}
		return ok && filepath.IsAbs(pat) && name.MatchString(filepath.Base(pat)) &&
			filepath.Dir(to) == real && name.MatchString(filepath.Base(to))
	})
}

// coveredBy reports whether one of an exception's patterns matches s.
func coveredBy(patterns []string, s string) bool {
	return slices.ContainsFunc(patterns, func(ep string) bool { return permrules.MatchException(s, ep) })
}

// elsewhere reports a command asked to run outside the session's own folder
// (the folder however it is written).
func (p Policy) elsewhere(r Request) bool {
	if r.Workdir == "" {
		return false
	}
	dir := p.Protected.workdirOf(r)
	at, ok := resolve(dir)
	// also as text: an engine may tidy the name before it goes there
	tidy, tidyOK := resolve(filepath.Clean(dir))
	ws, wsOK := resolve(r.Workspace)
	return !ok || !tidyOK || !wsOK || r.Workspace == "" || at != ws || tidy != ws
}

// Unexceptable reports a request no "always" of its own ever answers: a command
// in another folder, or an edit that reaches outside the workspace or deletes or
// moves a file.
func (p Policy) Unexceptable(r Request) bool {
	switch r.Key {
	case "bash":
		return p.elsewhere(r)
	case "edit":
		cat, _ := Classify(p, r)
		return cat == Outside || r.Removes
	}
	return false
}

// Covers reports whether the exception answers this request.
func (p Policy) Covers(e permrules.Exception, r Request) bool {
	return p.excepted([]permrules.Exception{e}, r)
}

func (p Policy) excepted(exs []permrules.Exception, r Request, overAskOnly ...bool) bool {
	if p.Unexceptable(r) {
		return false
	}
	overAsk := len(overAskOnly) > 0 && overAskOnly[0]
	// the full command line, which an "always" stores and matches as it is
	line := ""
	if r.Key == "bash" {
		line = strings.TrimSpace(r.Command)
	}
	pats := r.Patterns
	if len(pats) == 0 {
		pats = []string{"*"}
	}
	for _, e := range exs {
		// opencode 2 raises two asks for a file outside the workspace: external_directory,
		// then the read itself. An exception for the directory covers a READ of it (1.x asked
		// only the first), so one "always allow" is still one decision. It never covers an
		// edit: a write outside the project is its own card every time.
		sameKey := e.Permission == r.Key ||
			(e.Permission == "external_directory" && r.Key == "read")
		if !sameKey || (overAsk && !e.OverAsk) {
			continue
		}
		// An "always" on reading a file of the workspace is not one for where a link now leads.
		if e.Permission == "read" && r.Key == "read" && p.leadsOut(r) {
			continue
		}
		covered := true
		whole := line != "" && slices.Contains(e.Patterns, line)
		// A bash exception names the commands that run: every text of the ask
		// (the full command line and each pattern) must be a plain line (no
		// redirect to a file, substitution, background job, env assignment that
		// runs code). A line stored whole, exactly as asked, covers it and the
		// patterns taken from it; otherwise every simple command of the line must
		// itself be covered, so nothing rides along that the patterns do not show
		// (audit H1).
		if r.Key == "bash" {
			for _, text := range r.commandTexts() {
				calls, ok := plainCalls(text)
				if !ok {
					covered = false
					break
				}
				if text == r.Command && !whole {
					for _, call := range calls {
						if !coveredBy(e.Patterns, call) {
							covered = false
						}
					}
				}
			}
		}
		for _, pat := range pats {
			if !covered {
				break
			}
			covered = whole && strings.Contains(r.Command, pat) || coveredBy(e.Patterns, pat)
		}
		if covered {
			return true
		}
	}
	return false
}

// leadsOut reports a path written inside the workspace that is really outside it.
func (p Policy) leadsOut(r Request) bool {
	return slices.ContainsFunc(r.Patterns, func(pat string) bool {
		return under(r.Workspace, p.patternPath(r.Workspace, pat)) && !p.withinPattern(r.Workspace, pat)
	})
}

// priority orders the classes a request can belong to when more than one
// applies: the label a card carries is the first of these it is in, so a
// `.env` read outside the project is a secrets card, not an outside one.
var priority = []Class{ClassSecrets, ClassLoop, ClassOutside, ClassCommand, ClassAgents, ClassTools, ClassWeb, ClassEdit}

// classesOf is every class the request belongs to. An in-project read, galopin's
// own bookkeeping tools and a safe-directory access belong to none.
func (p Policy) classesOf(r Request, cat Category, sensitive bool, leak *SecretLeak) []Class {
	var cs []Class
	switch cat {
	case Edit:
		cs = append(cs, ClassEdit)
	case Bash:
		cs = append(cs, ClassCommand)
	case Web:
		cs = append(cs, ClassWeb)
	case Outside:
		if !(r.Key == "external_directory" && allMatch(r.Patterns, p.safeDirGlob)) {
			cs = append(cs, ClassOutside)
		}
	case Spawn, Coordination:
		cs = append(cs, ClassAgents)
	case MCP:
		cs = append(cs, ClassTools)
	case Brake:
		cs = append(cs, ClassLoop)
	}
	if _, hit := p.Protected.SecretHit(r); sensitive || hit || leak != nil {
		cs = append(cs, ClassSecrets)
	}
	return cs
}

// ClassOf is the class a request is labelled with ("" for none): what a card
// carries as `class` (PROTOCOL.md §7).
func ClassOf(p Policy, r Request) Class {
	cat, sensitive := Classify(p, r)
	return primary(p.classesOf(r, cat, sensitive, p.Protected.SecretValueLeak(r)))
}

func primary(cs []Class) Class {
	for _, c := range priority {
		for _, x := range cs {
			if x == c {
				return c
			}
		}
	}
	return ""
}

// Decide answers one request from a session whose ROOT is in state s (ADR
// 0109): galopin's own state is refused outright; a class the owner denied
// locally is refused; otherwise the session's word decides (Plan refuses, Ask
// is a card, Allow runs, Auto runs the classes its map says run). On Allow
// nothing else is ever a card. On Ask and Auto the floor lifts a run to a card:
// credential paths, a secret leaving the machine, a write into .git (on Ask,
// into CI configuration too) and a repeating agent.
func Decide(p Policy, s State, r Request) Result {
	secretRules := s.Auto && s.SecretRules && s.Mode != permrules.Allow
	r.SecretRules = secretRules
	cat, sensitive := Classify(p, r)
	leak := p.Protected.SecretValueLeak(r)
	classes := p.classesOf(r, cat, sensitive, leak)
	class := primary(classes)
	if _, hit := p.Protected.OwnHit(r); cat != Internal && (hit && !p.ownPlan(r) || p.settingsWrite(r)) {
		return Result{Verdict: Reject, Step: "floor", Category: cat, Class: class, Reason: FloorReason}
	}
	for _, c := range classes {
		if p.Deny[c] {
			return Result{Verdict: Reject, Step: "deny", Category: cat, Class: class, Reason: denyReason(c)}
		}
	}
	// Allow never asks: past the two refusals above (galopin's own files and the
	// machine owner's --deny) everything runs, credential stores, a secret leaving
	// the machine, git internals, CI configuration and a looping agent included.
	// Those lifts to a card belong to Ask and Auto.
	if s.Mode == permrules.Allow && !s.Auto {
		return Result{Verdict: Once, Step: "allow", Category: cat, Class: class}
	}
	// On Auto, reading or editing a .env file is an ordinary action: what makes a
	// request a credential one there is a credential store, or a secret leaving the
	// machine (leak), not the file's name. Ask and Plan still read the name (a
	// card, a refusal), and a local --deny of the class above still refuses it.
	if _, hit := p.Protected.SecretHit(r); sensitive && !hit && leak == nil && s.Auto {
		sensitive = false
		classes = without(classes, ClassSecrets)
		class = primary(classes)
	}
	// Secret rules: a credential store is read like any file (reading is not the
	// harm); what leaves the computer is the leak above, which stays a card.
	if secretRules && leak == nil {
		unchecked := false // a command that cannot be checked stays a card
		if r.Key == "bash" {
			_, unchecked = p.Protected.bashUnknown(r)
		}
		if _, hit := p.Protected.credentialHit(r); !unchecked && (sensitive || hit) {
			sensitive = false
			classes = without(classes, ClassSecrets)
			class = primary(classes)
		}
	}
	loop, secret := false, false
	for _, c := range classes {
		loop = loop || c == ClassLoop
		secret = secret || c == ClassSecrets
	}
	// A secrets ask only stands on a human's "always" (Exception.OverAsk).
	res := modeAnswer(p, s, r, cat, sensitive, classes, secret && !loop, loop)
	// A write into a repository's .git (config, hooks, info) is never answered by
	// the session's word or an exception: it is a card, wherever the repository
	// is (a safe directory, another checkout's main repository, beside an
	// outside path). So is a write to CI configuration in the workspace, except
	// on an Auto session that runs edits, where it is an edit like any other.
	// Plan and Allow answer as before.
	if res.Verdict == Once && res.Step != "plan-file" && s.Mode != permrules.Deny {
		_, hit := p.Protected.CIHit(r)
		if p.Protected.GitHit(r) || cat == Edit && hit && !(s.Auto && s.AutoRun[ClassEdit]) {
			res.Verdict, res.Step = Card, "git-internals"
		}
	}
	// The command that serves Cerea's tools to a terminal would serve them to the
	// session outside its word: it is asked for, and by a person (Cerea's static
	// list keeps a command naming galopin from the approval model).
	if res.Verdict == Once && s.Mode != permrules.Allow && namesToolsCommand(r) {
		res.Verdict, res.Step = Card, "galopin-command"
	}
	res.Category, res.Class = cat, class
	switch {
	case res.Verdict != Reject && leak != nil:
		// A secret found leaving (its value, or a file that holds secrets) is
		// always a card on Ask and Auto, whatever Auto's map or an exception
		// says; who answers it on Auto is the client's choice. Allow returned
		// above; Plan, a deny and the floor already refused.
		res.Verdict, res.Step, res.Leak = Card, "secret-value", leak
	case res.Verdict == Once && loop:
		res.Verdict, res.Step = Card, "loop"
	case res.Verdict == Once && secret && res.Step != "exception-ask":
		res.Verdict, res.Step = Card, "secrets"
	}
	return res
}

// namesToolsCommand reports a shell command naming galopin's tools-mcp.
func namesToolsCommand(r Request) bool {
	return r.Key == "bash" && slices.ContainsFunc(r.commandTexts(), func(text string) bool {
		text = strings.ToLower(text)
		return strings.Contains(text, "galopin") && strings.Contains(text, "tools-mcp")
	})
}

func without(cs []Class, drop Class) []Class {
	out := make([]Class, 0, len(cs))
	for _, c := range cs {
		if c != drop {
			out = append(out, c)
		}
	}
	return out
}

func modeAnswer(p Policy, s State, r Request, cat Category, sensitive bool, classes []Class, askOnly, loop bool) Result {
	mode := s.Mode
	if !mode.Valid() {
		mode = permrules.Ask
	}
	once := func(step string) Result { return Result{Verdict: Once, Step: step} }
	card := func(step string) Result { return Result{Verdict: Card, Step: step} }
	reject := func(step string) Result { return Result{Verdict: Reject, Step: step, Reason: PlanReason} }

	// Never an effect on the machine: no mode refuses or asks for these.
	if cat == Internal || cat == Spawn {
		return once("internal")
	}
	if mode == permrules.Deny { // Plan
		switch {
		case cat == Read && !sensitive:
			return once("plan-read")
		case cat == Edit && allMatch(r.Patterns, func(pt string) bool { return p.planPath(r.Workspace, pt) }):
			return once("plan-file")
		case cat == Outside && allMatch(r.Patterns, func(pt string) bool { return p.safeOrPlan(pt) }):
			return once("plan-safe-dir")
		}
		return reject("plan")
	}
	if cat == Outside && allMatch(r.Patterns, func(pt string) bool { return p.safeDirGlob(pt) }) {
		return once("safe-dir")
	}
	// An "always allow": a credential ask only stands when a human gave it
	// over the ask (OverAsk); a repeating agent never.
	if !loop {
		if !askOnly && p.excepted(s.Exceptions, r) {
			return once("exception")
		}
		if askOnly && p.excepted(s.Exceptions, r, true) {
			return once("exception-ask")
		}
	}
	if mode == permrules.Allow {
		return once("allow")
	}
	if cat == Read && !sensitive {
		return once("ask-read")
	}
	if s.Auto && len(classes) > 0 {
		all := true
		for _, c := range classes {
			all = all && s.AutoRun[c]
		}
		if all {
			return once("auto-run")
		}
	}
	return card("ask")
}

func allMatch(pats []string, f func(string) bool) bool {
	if len(pats) == 0 {
		return false
	}
	for _, p := range pats {
		if !f(p) {
			return false
		}
	}
	return true
}

func (p Policy) safeDirGlob(pat string) bool { return underAny(p.SafeDirs, pat) }

// underAny reports an absolute path that is, and really leads, inside one of dirs.
func underAny(dirs []string, pat string) bool {
	return filepath.IsAbs(pat) && slices.ContainsFunc(dirs, func(d string) bool { return underReal(d, pat) })
}

func (p Policy) safeOrPlan(pat string) bool {
	return p.safeDirGlob(pat) || underAny(p.PlanDirs, pat)
}

// DelegateHook reports whether caller and target are a spawner and the session
// it spawned (in either direction). The delegation agent implements it from the
// persisted spawn marks; nil means false.
type DelegateHook func(caller, target string) bool

// CoordinationTool decides one call of galopin's own coordination tools (and
// `schedule`) before any card is raised: allow means no card, ask a card,
// deny a refusal the model reads. delegate says the call is between a spawner
// and the session it spawned. See CoordinationFor for the target's word.
func CoordinationTool(p Policy, s State, key string, delegate bool) (permrules.Action, string) {
	return CoordinationFor(p, s, key, delegate, "", false)
}

// wordRank orders the session words by how cautious they are: Plan is the
// most cautious.
func wordRank(a permrules.Action) int {
	switch a {
	case permrules.Deny:
		return 0
	case permrules.Allow:
		return 2
	}
	return 1
}

// askCallersAreFree says whether the agents rank rule also frees a caller on
// Ask. ADR 0107 §1 words the rule for every caller, but its table also says the
// defaults reproduce today's behaviour, where an Ask session's spawn, send and
// read raise a card; the two disagree for Ask callers, and loosening cards for
// them is the unsafe way to be wrong. Until the owner rules, the rule frees
// callers on Allow only (an Ask caller keeps its cards, as today).
var askCallersAreFree = false

// CoordinationFor is CoordinationTool with the word of the session the call
// reaches: target is that session's root's word, or the caller's own for a
// spawn (a child is never looser than its spawner) and a schedule; "" when
// there is no target. A call is free when the target's word is the same or more
// cautious than the caller's on Allow; otherwise the caller's word applies. An
// Auto caller is on Ask here, except that its agents class running (Cerea's
// fixed policy sends it as run) makes a call free the way Allow does. There is no
// per-session grant: session.grantCoordination is a deprecated no-op.
//
// relayed is the call reaching a session on ANOTHER computer (ADR 0121). It
// narrows the function: a remote session is never a delegate, so Plan refuses
// even session_read; and nothing frees the call except listing: no blanket
// exception, no Auto agents class, no same-or-more-cautious target and not the
// Allow word. A relayed call is an Ask here on Ask, Allow and Auto alike:
// Cerea answers that ask itself where the step the user chose is Allow or Auto,
// and shows it as a card otherwise.
func CoordinationFor(p Policy, s State, key string, delegate bool, target permrules.Action, relayed bool) (permrules.Action, string) {
	if p.Deny[ClassAgents] {
		return permrules.Deny, denyReason(ClassAgents)
	}
	if relayed {
		if key == "session_list" {
			return permrules.Allow, ""
		}
		if s.Mode == permrules.Deny {
			return permrules.Deny, PlanReason
		}
		return permrules.Ask, ""
	}
	// Plan changes nothing: only reading one's own delegate gets through it. A
	// send, a spawn or a schedule is refused delegate or not, because a delegate
	// spawned on Allow would otherwise carry the change for the Plan caller.
	if s.Mode == permrules.Deny && !(delegate && key == "session_read") {
		return permrules.Deny, PlanReason
	}
	autoRuns := s.Auto && s.AutoRun[ClassAgents]
	answer := permrules.Ask
	switch {
	case delegate:
		answer = permrules.Allow
	case key == "session_list":
		answer = permrules.Allow
	case p.excepted(s.Exceptions, Request{Key: key}):
		// An explicit allow for the tool (a blanket exception on the root)
		// applies as for any other tool.
		answer = permrules.Allow
	case autoRuns:
		// The agents class of the session's Auto map: run frees every agents
		// call, read included (galopin's own guards on another workspace and on
		// a subagent's send still raise their card); anything else is a card.
		answer = permrules.Allow
	case target.Valid() && wordRank(target) <= wordRank(s.Mode) && (s.Mode == permrules.Allow || askCallersAreFree):
		answer = permrules.Allow
	case s.Mode == permrules.Allow:
		answer = permrules.Allow
	}
	return answer, ""
}

// AskAlwaysOK reports whether a human's "always allow" on this request is an
// over-ask one: the request is in the credential class (which is a card on Ask and
// Auto), so only a human's exception stands there. The loop class and
// galopin's own paths never get one.
func AskAlwaysOK(p Policy, r Request) bool {
	cat, sensitive := Classify(p, r)
	if _, hit := p.Protected.OwnHit(r); cat != Internal && (hit || p.settingsWrite(r)) {
		return false
	}
	leak := p.Protected.SecretValueLeak(r)
	if leak != nil {
		return false // a secret's value in a command is a card every time
	}
	secret := false
	for _, c := range p.classesOf(r, cat, sensitive, leak) {
		if c == ClassLoop {
			return false
		}
		secret = secret || c == ClassSecrets
	}
	return secret
}

// GatewayFileCall decides one call of galopin's gateway tools (transcribe,
// extract_document), which send one file of the workspace to the deployment's own
// gateway and bring text back. It is the `tools` class, like a connector's tool
// (ConnectorCall): the content goes to the same destination as every model call,
// but it is a call the person did not make themselves and it is metered. Plan
// refuses, Ask raises a card, Allow runs, Auto runs when its map says tools run;
// a local --deny tools refuses. A file that holds secrets is refused before this
// is asked (Protected.SecretFile), whatever the mode.
func GatewayFileCall(p Policy, s State) (permrules.Action, string) {
	return ConnectorCall(p, s, false)
}

// ConnectorCall decides one call of a connector's tool through galopin's
// connector tools (ADR 0108, item 3), which are the `tools` class like any other
// MCP tool: allow means no card, ask a card, deny a refusal the model reads. The
// session's word decides (Plan refuses, Ask raises a card, Allow runs, Auto runs
// when its map says tools run); a local --deny tools refuses. Reading what is on
// offer (list true) changes nothing, so it is free unless denied.
func ConnectorCall(p Policy, s State, list bool) (permrules.Action, string) {
	if p.Deny[ClassTools] {
		return permrules.Deny, denyReason(ClassTools)
	}
	if list {
		return permrules.Allow, ""
	}
	if s.Mode == permrules.Deny {
		return permrules.Deny, PlanReason
	}
	if s.Mode == permrules.Allow || (s.Auto && s.AutoRun[ClassTools]) {
		return permrules.Allow, ""
	}
	return permrules.Ask, ""
}
