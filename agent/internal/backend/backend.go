package backend

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"galopin/internal/permrules"
)

// Capabilities is what a backend can do beyond the floor every backend
// implements, advertised in the link's hello frame (PROTOCOL.md §5) so
// Cerea can hide affordances a given backend lacks instead of the backend
// faking them.
type Capabilities struct {
	Diff      bool `json:"diff"`
	Children  bool `json:"children"`
	Usage     bool `json:"usage"`
	Compact   bool `json:"compact"`
	Images    bool `json:"images"`
	Files     bool `json:"files"`
	Worktrees bool `json:"worktrees"`
	// Questions is the user-question tool design's own capability: whether
	// this backend has a native multiple-choice question mechanism
	// (opencode: the built-in "question" tool, GET/POST /question). ACP
	// reports false — ACP has no wire message for it.
	Questions bool `json:"questions"`
	// Revert is rolling a session back to before one of its messages (and
	// Unrevert undoing that): opencode's POST /session/:id/revert. RevertFiles
	// says whether that also restores the workspace files the reverted turns
	// changed (opencode: yes, from its per-step snapshots).
	Revert      bool `json:"revert"`
	RevertFiles bool `json:"revertFiles"`
	// Unrevert says session.unrevert works: a rollback can be undone while no prompt has
	// been sent since (opencode). An engine whose rollback is final (Vibe's rewind) says no.
	Unrevert bool `json:"unrevert"`
	// RevertPreview says session.revertPreview lists the files a rollback would restore.
	RevertPreview bool `json:"revertPreview"`
	// Fork says session.fork works: a new session that continues from a copy of this one,
	// up to a message (Vibe's session/fork).
	Fork bool `json:"fork"`
	// Efforts is a per-session thinking effort (session.setEffort), picked
	// from the model's Efforts: opencode sends it as the prompt's variant.
	Efforts bool `json:"efforts"`
	// Commands is listing and running slash commands (PROTOCOL.md §6
	// backend.commands / session.command). opencode advertises it only when
	// the server's own GET /doc lists the session.command operation — probed,
	// never a version string. ACP reports it always: its
	// available_commands_update carries the list per session.
	Commands bool `json:"commands"`
	// ToolImages is listing a tool call's images on its part and serving
	// their bytes by sha256 (PROTOCOL.md §6 session.attachment).
	ToolImages bool `json:"toolImages"`
	// AgentTools says galopin has installed its own agent-coordination tools
	// (session_list/session_spawn/session_send) into this backend
	// (PROTOCOL.md §6 "Agent tools"). Steer says a prompt sent while the
	// session's turn runs is folded into that turn instead of refused.
	AgentTools bool `json:"agentTools"`
	Steer      bool `json:"steer"`
	// Queue says a prompt sent while the session's turn runs is held and sent when the
	// turn ends instead of refused (a backend without Steer), announced with `queue`
	// events and cancellable with session.dequeue.
	Queue bool `json:"queue"`
	// CoordinationGrant is always false: session.grantCoordination is deprecated
	// and ignored (PROTOCOL.md §6), so the capability is not offered: an older
	// Cerea then shows no working switch.
	CoordinationGrant bool `json:"coordinationGrant"`
	// ScheduleTools says galopin installed its schedule tools (schedule_list,
	// schedule_create, schedule_update, schedule_delete, schedule_again; PROTOCOL.md §6 "Agent
	// tools"), which reach Cerea through machine calls (§5).
	ScheduleTools bool `json:"scheduleTools"`
	// ScheduleAgain says schedule_again is among them, so a scheduled run can plan one more check.
	ScheduleAgain bool `json:"scheduleAgain"`
	// ShowUser says galopin installed its show_user tool (an agent shows the
	// user a file of its workspace, PROTOCOL.md §6 "Agent tools") and lists
	// the shown file on the tool part as `presented` (§7). Set with
	// AgentTools; Cerea expects no presentations from a galopin without it.
	ShowUser bool `json:"showUser"`
	// GatewayTools says galopin installed its transcribe and extract_document tools
	// (an agent sends one file of its workspace to the deployment's own gateway and
	// gets text back, PROTOCOL.md §6 "Agent tools"). Set with AgentTools; the calls
	// show as ordinary tool rows.
	GatewayTools bool `json:"gatewayTools"`
	// Permissions says the backend's own permission rules can be read, that a
	// session carries a Deny/Ask/Allow selector, and that its exceptions can be
	// listed and removed (permission.rules, session.setPermissionMode,
	// permission.saved.remove — PROTOCOL.md §6 "Permissions"). opencode only.
	Permissions bool `json:"permissions"`
	// HistoryPaging is fetching a session's older transcript in pages
	// (session.history, and the limit/hasMore/before trim on session.sync's
	// snapshot — PROTOCOL.md §6): the backend's storage can serve "the
	// newest N messages older than this one". opencode pages its message
	// list; ACP has no such read, so a long session there keeps arriving as
	// one whole snapshot.
	HistoryPaging bool `json:"historyPaging"`
	// Plugins says the backend can install plugin packages requested on
	// session.create (opencode: `opencode plugin add <package>`).
	Plugins bool `json:"plugins"`
}

// HistoryPage is one session.history answer (PROTOCOL.md §6): the page's
// entries oldest first, whole messages only (a part never travels without
// the message that owns it), whether still older messages exist behind the
// page, and Before — the page's oldest message's id, the cursor the next
// request names. An empty page (nothing older, or the cursor message is no
// longer in the storage) carries HasMore false and no Before.
type HistoryPage struct {
	Entries []TranscriptEntry
	HasMore bool
	Before  string
}

// HistoryPager is the optional "historyPaging" capability: one older page of
// a session's transcript. before is a message id the caller has already seen
// (the previous page's oldest, or the snapshot's oldest); the page is the
// newest limit messages strictly older than it, in ascending order — the
// same per-message mapping Transcript produces, minus permissions,
// questions, status and usage, which are live state no older page carries.
type HistoryPager interface {
	History(ctx context.Context, workspaceDir, sessionID, before string, limit int) (HistoryPage, error)
}

// CreateSessionOptions are session.create's optional fields (PROTOCOL.md
// §6). Empty ModeID/ModelID mean "let the backend choose its default".
type CreateSessionOptions struct {
	Title   string
	ModeID  string
	ModelID string
	// Plugins are npm or git package specifiers to install for opencode before
	// creating the session.
	Plugins []string
	// SpawnedBy marks the new top-level session as one another session
	// created with session_spawn; the backend persists it.
	SpawnedBy *SpawnedBy
}

const (
	MaxSessionPlugins = 16
	MaxPluginNameLen  = 200
)

// NormalizePlugins trims, deduplicates and validates opencode plugin package
// specifiers. A specifier may never start with "-" (flag injection) or carry
// whitespace or control characters.
func NormalizePlugins(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		pkg := strings.TrimSpace(entry)
		if pkg == "" {
			continue
		}
		if len(pkg) > MaxPluginNameLen {
			return nil, fmt.Errorf("plugin %q is too long (max %d characters)", pkg[:32]+"…", MaxPluginNameLen)
		}
		if strings.HasPrefix(pkg, "-") {
			return nil, fmt.Errorf("plugin %q cannot start with '-'", pkg)
		}
		for i := 0; i < len(pkg); i++ {
			if pkg[i] <= 0x20 || pkg[i] == 0x7f {
				return nil, fmt.Errorf("plugin %q cannot contain whitespace or control characters", pkg)
			}
		}
		if seen[pkg] {
			continue
		}
		seen[pkg] = true
		out = append(out, pkg)
		if len(out) > MaxSessionPlugins {
			return nil, fmt.Errorf("at most %d plugins per session or profile", MaxSessionPlugins)
		}
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// Prompt is one session.prompt call's payload (PROTOCOL.md §6).
type Prompt struct {
	Text            string
	ClientMessageID string
	Attachments     []Attachment
	// Command, when set, marks the user message this prompt creates as a
	// slash command run (PROTOCOL.md §6 session.command). The ACP backend
	// sets it — the message is its own synthesis; opencode ignores it, its
	// marker is derived from the minted messageID instead.
	Command *MessageCommand
	// SentBy marks the user message this prompt creates as another
	// session's session_send; Preface is the text (a synthetic part) that
	// tells the target's model who wrote it.
	SentBy  *MessageSender
	Preface string
}

// Backend is what internal/sessions drives per coding-agent backend: create
// and manage sessions, send prompts, stream normalized events, answer
// permission requests, and report modes/models. See the package doc for why
// this is shaped like ACP without being ACP.
//
// workspaceDir is always an absolute, already-validated directory (internal
// /workspaces and internal/policy have done their checks before a Backend
// method is ever called); a Backend implementation trusts it.
type Backend interface {
	ID() string
	Version() string
	Capabilities() Capabilities

	ListSessions(ctx context.Context, workspaceDir string) ([]Session, error)
	GetSession(ctx context.Context, workspaceDir, sessionID string) (Session, error)
	CreateSession(ctx context.Context, workspaceDir string, opts CreateSessionOptions) (Session, error)
	RenameSession(ctx context.Context, workspaceDir, sessionID, title string) (Session, error)
	DeleteSession(ctx context.Context, workspaceDir, sessionID string) error

	Prompt(ctx context.Context, workspaceDir, sessionID string, prompt Prompt) error
	Cancel(ctx context.Context, workspaceDir, sessionID string) error

	SetMode(ctx context.Context, workspaceDir, sessionID, modeID string) (Session, error)
	SetModel(ctx context.Context, workspaceDir, sessionID, modelID string) (Session, error)

	ReplyPermission(ctx context.Context, workspaceDir, sessionID, requestID string, decision Decision, message string) error

	Modes(ctx context.Context, workspaceDir string) ([]Mode, error)
	Models(ctx context.Context, workspaceDir string) ([]Model, error)

	// Transcript is the backend's own persisted record of a session. It is
	// what internal/sessions seeds a session's state from lazily, the first
	// time anything asks about a session it hasn't seen an event for yet
	// since this process started (PROTOCOL.md §7).
	Transcript(ctx context.Context, workspaceDir, sessionID string) (Transcript, error)

	// Subscribe streams every event of every session this backend knows
	// about, from now on. internal/sessions subscribes once, at process
	// start, and keeps the channel for the process's lifetime; a backend
	// implementation is responsible for reconnecting its own underlying
	// transport (opencode's SSE stream) internally and must not close the
	// channel just because one connection attempt failed. The channel
	// closing at all means the subscription is over for good — the caller
	// treats that as fatal (PROTOCOL.md §7: a new epoch, because this
	// process's view of events cannot be trusted to resume).
	Subscribe(ctx context.Context) (<-chan BackendEvent, error)
}

// BackgroundStopper ends the ordinary background commands of the named
// sessions (persistent ones are left) and reports which sessions had any: each
// of those starts a new turn for the news of it. A backend without background
// commands does not implement it.
type BackgroundStopper interface {
	StopBackground(ctx context.Context, sessionIDs []string) ([]string, error)
}

// BackendEvent pairs a backend's own session identity with the normalized
// Event, so a subscriber fanning out events (internal/sessions) can route
// each one without the backend having to know about workspace or session
// registries that live above it.
type BackendEvent struct {
	WorkspaceDir string
	SessionID    string
	Event        Event
}

// The two ways a DeleteSession fails that a caller tells apart from the engine
// refusing it. Their text is what the user reads.
var (
	// ErrDeleteUnsupported: the engine has no way to delete a session. Nothing was done.
	ErrDeleteUnsupported = errors.New("this engine cannot delete sessions, so the session was not deleted")
	// ErrDeleteNoAnswer: the engine is not running or did not answer, so the
	// delete may or may not have happened.
	ErrDeleteNoAnswer = errors.New("the engine did not answer, so it is not known whether the session was deleted")
)

// CompleteLister is implemented by a backend that can say when a listing is not
// whole. complete is false when it was cut (a page limit, a later page that
// failed) or failed; on an error the sessions the backend still knows of may be
// returned with it. ListSessions is the same listing without the flag.
type CompleteLister interface {
	ListSessionsComplete(ctx context.Context, workspaceDir string) (sessions []Session, complete bool, err error)
}

// MemoryLister is implemented by a backend whose engine cannot list sessions:
// its listing is only what this process has seen, so a session it does not hold
// may still exist.
type MemoryLister interface {
	ListsFromMemory() bool
}

// Differ is the optional "diff" capability (PROTOCOL.md §6 session.diff).
type Differ interface {
	Diff(ctx context.Context, workspaceDir, sessionID string) ([]FileDiff, error)
}

// Childrener is the optional "children" capability (session.children):
// subagent sessions spawned within a parent.
type Childrener interface {
	Children(ctx context.Context, workspaceDir, sessionID string) ([]Session, error)
}

// Reverter is the optional "revert" capability: roll a session back to just
// before messageID (that message and everything after it leave the
// transcript, and with RevertFiles the files they changed are restored), and
// undo the last such rollback while no new prompt has been sent.
type Reverter interface {
	Revert(ctx context.Context, workspaceDir, sessionID, messageID string) error
	Unrevert(ctx context.Context, workspaceDir, sessionID string) error
}

// Forker is the optional "fork" capability: a new session continuing from a copy of this
// one up to (and including) the turn that ends with messageID ("" for the whole session).
type Forker interface {
	Fork(ctx context.Context, workspaceDir, sessionID, messageID, title string) (Session, error)
}

// RevertPreviewer is the optional "revertPreview" capability.
type RevertPreviewer interface {
	// RevertPreview lists the files Revert would restore, relative to the workspace,
	// and changes nothing. It refuses what Revert would refuse.
	RevertPreview(ctx context.Context, workspaceDir, sessionID, messageID string) ([]string, error)
}

// ErrUnrevertUnsupported is session.unrevert on an engine whose rollback cannot be undone.
var ErrUnrevertUnsupported = errors.New("this engine's rollback cannot be undone")

// EffortSetter is the optional "efforts" capability: remember a thinking
// effort for a session ("" for the model's default), used on every prompt.
type EffortSetter interface {
	SetEffort(ctx context.Context, workspaceDir, sessionID, effort string) (Session, error)
}

// Compactor is the optional "compact" capability: manual context
// compaction (opencode: POST /session/:id/summarize).
type Compactor interface {
	Compact(ctx context.Context, workspaceDir, sessionID string) error
}

// Asker is the optional "questions" capability (the user-question tool
// design): answering or dismissing a pending multi-question ask (opencode:
// POST /question/:id/reply|reject). answers is one slice per question, each
// the labels chosen for that question, in order — the same shape opencode's
// own reply body takes ("each answer is an array of selected labels").
type Asker interface {
	ReplyQuestion(ctx context.Context, workspaceDir, sessionID, requestID string, answers [][]string) error
	RejectQuestion(ctx context.Context, workspaceDir, sessionID, requestID string) error
}

// QuestionHost is the "questions" capability of a backend that has no native question
// tool of its own: it holds a question galopin's own ask_user tool puts to the person
// (the same card opencode's built-in question tool raises) until they answer through
// Asker's ReplyQuestion/RejectQuestion. answers is one slice of chosen labels (or the
// person's own words) per question, in order; a dismissed question, or a ctx cancelled
// first (the turn was stopped), is ErrQuestionDismissed and withdraws the card.
type QuestionHost interface {
	AskQuestions(ctx context.Context, workspaceDir, sessionID string, questions []QuestionItem) ([][]string, error)
}

// Dequeuer is the optional "queue" capability's other half: withdrawing a prompt that
// has not been sent yet (session.dequeue). A prompt already sent is ErrNotQueued.
type Dequeuer interface {
	Dequeue(ctx context.Context, workspaceDir, sessionID, id string) error
}

// AttachmentSource is the optional "toolImages" capability: the bytes of an
// image a tool part listed, by the sha256 it listed. A backend that no longer
// holds them answers ErrAttachmentGone; a sha the session never produced is
// ErrAttachmentUnknown.
type AttachmentSource interface {
	Attachment(ctx context.Context, workspaceDir, sessionID, sha256 string) (mime string, data []byte, err error)
}

// ToolCall is one call of a galopin-installed tool (PROTOCOL.md §6 "Agent
// tools"), as the backend's tool shim relays it: the tool's name, the
// calling session and its call/message ids, and the model's raw arguments.
type ToolCall struct {
	Tool      string
	SessionID string
	CallID    string
	MessageID string
	Args      []byte
}

// ToolRefusal is a handler error the model should read as the tool's
// answer (a gate said no, the person declined): reported as a tool error
// with exactly this text. Any other handler error is an internal failure,
// reported generically.
type ToolRefusal struct{ Message string }

func (e *ToolRefusal) Error() string { return e.Message }

// ToolHandler answers a tool call; the text is the tool's result. It may
// block (an approval), and ctx is cancelled when the call is aborted.
type ToolHandler func(ctx context.Context, call ToolCall) (string, error)

// ToolHost is the optional "agentTools" capability: a backend that installed
// galopin's tools, relays their calls to a handler, and holds galopin's own
// approvals (never opencode's permission system).
type ToolHost interface {
	// SetToolHandler installs the handler; calls before it is set are refused.
	SetToolHandler(h ToolHandler)
	// Ask raises galopin's own permission request for a held tool call and
	// blocks until a person answers it through ReplyPermission (or ctx is
	// cancelled, which withdraws it). The request is never auto-accepted.
	Ask(ctx context.Context, workspaceDir, sessionID string, req PermissionRequest) (Decision, string, error)
	// SpawnMarks is every session_spawn marker the backend remembers, by
	// child session id (a copy).
	SpawnMarks() map[string]SpawnedBy
	// ForgetSpawnMarks drops the spawn markers of sessions that no longer
	// exist (session_cleanup, ADR 0129), so nothing keeps naming them as a
	// spawner or a delegate. Unknown ids are ignored.
	ForgetSpawnMarks(ids ...string)
}

// MCPEndpoint is one session's galopin MCP endpoint: where the agent reaches
// the coordination tools, and the bearer secret that makes a call that
// session's (PROTOCOL.md §6, "Coordination tools over MCP").
type MCPEndpoint interface {
	URL() string
	// Token is the bearer secret; it goes only into the agent's own session
	// configuration and is never logged.
	Token() string
	// Bind names the session the endpoint acts as, once the backend knows its
	// id; until then no tool runs. Revoke ends the endpoint.
	Bind(sessionID string)
	Revoke()
}

// MCPIssuer is galopin's MCP server as a backend sees it.
type MCPIssuer interface {
	// Mint creates an endpoint for a session about to be created or loaded.
	Mint() MCPEndpoint
	// RevokeSession ends every endpoint bound to a session that has ended.
	RevokeSession(sessionID string)
}

// MCPHost is the optional capability of a backend that hands its agents MCP
// servers per session (ACP's session/new "mcpServers"), so galopin's
// coordination tools reach an agent that is not opencode. The issuer is set
// once, before any session is created. Requires ToolHost.
type MCPHost interface {
	// MCPCapable reports whether the agent can use an HTTP MCP server.
	MCPCapable() bool
	SetMCPIssuer(MCPIssuer)
}

// Rule sources, as permission.rules labels them.
const (
	// SourceDefault is opencode's own: its built-in defaults and each built-in
	// agent's rules.
	SourceDefault = "default"
	// SourceFile is the static opencode.json galopin's enroll wrote.
	SourceFile = "file"
	// SourceFloor is galopin's own ask defaults at agent level: the ceiling
	// restated as config (OPENCODE_CONFIG_CONTENT).
	SourceFloor = "floor"
	// SourceMachine is the machine's own rules (policy.json permission.rules),
	// applied to every session; they beat the file.
	SourceMachine = "machine"
	// SourceCerea is the session's own block: the mode block of the selector
	// (session.setPermissionMode) and the exceptions a person made with "always
	// allow".
	SourceCerea = "cerea"
	// SourceCeiling is the cap, always last.
	SourceCeiling = "ceiling"
)

// SourcedRule is a rule with where it came from.
type SourcedRule struct {
	permrules.Rule
	Source string
}

// RuleLayers is one session's effective rules, in evaluation order. opencode
// merges an agent's ruleset without recording which layer a rule came from, so
// Source is attributed by galopin: the floor and the file are read from what
// galopin itself wrote, everything else in the agent's list is opencode's.
type RuleLayers struct {
	Agent string
	// Mode is the selector's word for the session (a subagent reports its
	// root's).
	Mode  string
	Rules []SourcedRule
}

// Plain is the rules without their sources.
func (l RuleLayers) Plain() []permrules.Rule {
	out := make([]permrules.Rule, 0, len(l.Rules))
	for _, r := range l.Rules {
		out = append(out, r.Rule)
	}
	return out
}

// SavedApproval is one exception as permission.rules lists it under
// savedApprovals: an "always allow" a person gave on a card, kept by galopin on
// the ROOT session (permrules.Exception) and removable. galopin answers
// opencode with "once" whatever the person chose, so opencode keeps no
// approval of its own for it.
type SavedApproval struct {
	ID string `json:"id"`
	// SessionID is the root session the exception belongs to.
	SessionID string `json:"sessionId"`
	// Permission is the tool class the exception covers; Patterns what of it
	// (for bash, the command text — shown to the person who gave it, never
	// written to the audit log).
	Permission string   `json:"permission"`
	Patterns   []string `json:"patterns"`
	Removable  bool     `json:"removable"`
	GrantedAt  string   `json:"grantedAt,omitempty"`
}

// OwnModes is implemented by a backend whose modes are the engine's own, which may
// include neither "plan" nor "build" (ACP). On such an engine the word is a matter of
// the permission mode (PROTOCOL.md §6 "Modes"). opencode does not implement it: its
// agents may not be listed yet, which does not mean they are missing.
type OwnModes interface {
	// LacksMode says whether the session's engine has no mode of this id.
	LacksMode(ctx context.Context, workspaceDir, sessionID, modeID string) (bool, error)
	// SafeMode is the engine's mode that asks before changing anything, "" if unknown.
	SafeMode() string
}

// RuleHost is the optional "permissions" capability: a ROOT session's selector
// (Plan·Ask·Allow, stored as deny|ask|allow), its exceptions and coordination
// grant, which are galopin's own state (ADR 0097), plus what the backend can
// show of its agent's rules. galopin writes no rule into the agent: the
// decision function (internal/decide) answers every ask from this state.
type RuleHost interface {
	// AgentRules is the session's agent and its rules as the agent reports
	// them. Display only.
	AgentRules(ctx context.Context, workspaceDir, sessionID string) (RuleLayers, error)
	// PermissionMode is the selector's word for a session: its root's, ask when
	// nobody set one. deny is Plan.
	PermissionMode(sessionID string) permrules.Action
	// SetPermissionMode sets a root session's mode. Nothing is written to the
	// agent; the change governs the next ask.
	SetPermissionMode(ctx context.Context, workspaceDir, sessionID string, mode permrules.Action) error
	// Exceptions is the root's exceptions, in the order they were given.
	Exceptions(sessionID string) []permrules.Exception
	// AddException records an exception on the session's root (one already
	// there for the same permission and patterns is returned instead).
	AddException(ctx context.Context, workspaceDir, sessionID string, e permrules.Exception) (permrules.Exception, error)
	// RemoveException withdraws one by id; false when the root holds none by
	// that id.
	RemoveException(ctx context.Context, workspaceDir, sessionID, id string) (bool, error)
	// Coordination is the coordination grant on the session's root (sorted,
	// empty when none).
	Coordination(sessionID string) []string
	// SetCoordination records a coordination grant on a ROOT session (keys are
	// already validated, de-duplicated and sorted; empty clears it).
	SetCoordination(ctx context.Context, workspaceDir, sessionID string, keys []string) error
	// PendingAsks is every permission ask the agent still holds, for the
	// answer-on-start pass (fail safe: an ask raised while galopin was down
	// stays pending).
	PendingAsks(ctx context.Context) ([]PermissionRequest, error)
	// PlanDirs are directories the agent's plan mode writes plans into.
	PlanDirs() []string
	// OnProcessStart registers a callback run every time the backend's process
	// starts. What the process held in memory — its pending asks — is gone
	// with the old one, and the machine forgets them here.
	OnProcessStart(fn func())
	// StaleDeny is the cached verdict for a LEGACY session's root: its stored
	// rules (written by an older galopin, kept forever because the agent's
	// rules are append-only) carry a blanket deny that still seeds every new
	// subagent. Never true for a session this galopin created.
	StaleDeny(sessionID string) bool
	// StalePolicy is the same cache's second verdict: a deny the ceiling no
	// longer imposes (an earlier machine policy).
	StalePolicy(sessionID string) bool
}

// AskNormalizer is optionally implemented by a backend whose permission
// requests do not carry opencode's permission keys: it maps one onto the key
// and patterns the decision function reads (ACP's tool-call kind and paths).
type AskNormalizer interface {
	NormalizeAsk(req PermissionRequest) (key string, patterns []string)
}

// AutoHost is the part of a permission surface that keeps an Auto session's
// per-class map (ADR 0109 amendment, PROTOCOL.md §6 "The selector"): both
// shipped backends implement it next to RuleHost.
type AutoHost interface {
	// AutoClasses is the session's root's Auto map; ok is false when the root
	// is not on Auto.
	AutoClasses(sessionID string) (classes map[string]string, ok bool)
	// SetAuto puts a root session on Auto (mode ask) with the map, which is
	// already sanitised. SetPermissionMode takes a session off Auto.
	SetAuto(ctx context.Context, workspaceDir, sessionID string, classes map[string]string) error
}
