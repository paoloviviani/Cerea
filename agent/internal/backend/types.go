package backend

import (
	"encoding/json"
	"strings"
	"time"
)

// SessionStatus is a session's turn-boundary state, per PROTOCOL.md §6.
type SessionStatus string

const (
	StatusIdle  SessionStatus = "idle"
	StatusBusy  SessionStatus = "busy"
	StatusRetry SessionStatus = "retry"
	StatusError SessionStatus = "error"
)

// Session is the normalized session record (PROTOCOL.md §6 Types).
type Session struct {
	ID                 string        `json:"id"`
	WorkspaceID        string        `json:"workspaceId"`
	Backend            string        `json:"backend"`
	Title              string        `json:"title"`
	Status             SessionStatus `json:"status"`
	PendingPermissions int           `json:"pendingPermissions"`
	ModeID             string        `json:"modeId,omitempty"`
	ModelID            string        `json:"modelId,omitempty"`
	// PermissionMode is the session's Deny/Ask/Allow selector ("deny" | "ask" |
	// "allow"); a subagent reports its root's. Empty when the backend has no
	// permission rules of its own to select over.
	PermissionMode string `json:"permissionMode,omitempty"`
	// AutoClasses is the per-class map of an Auto session (permissionMode is
	// "ask"; ADR 0109 amendment): class -> "run" | "ask". Absent on any other.
	AutoClasses map[string]string `json:"autoClasses,omitempty"`
	// StaleDeny says the session's root carries an earlier Deny in its stored
	// rules that opencode keeps forever (its rules are append-only): subagents
	// started from here have their first turn refused. Start a new session to
	// use subagents. Absent (false) when the stored rules hold no stale
	// blanket deny, or on a backend without the verdict.
	StaleDeny bool `json:"staleDeny,omitempty"`
	// StalePolicy says the root's stored rules carry a deny the machine's
	// ceiling no longer imposes (an earlier machine policy). Absent like
	// StaleDeny.
	StalePolicy bool `json:"stalePolicy,omitempty"`
	// Cancelled says a subagent's last turn was cut short by a Stop and it is
	// idle now: its work did not finish (PROTOCOL.md §6). Absent otherwise.
	Cancelled bool   `json:"cancelled,omitempty"`
	ParentID  string `json:"parentId,omitempty"`
	// Agent is the subagent type a task child was started as (opencode's
	// session agent, e.g. "explore"), read from the session record. Empty
	// for top-level sessions and when the backend does not report it.
	Agent string `json:"agent,omitempty"`
	// ParentToolCallID is the parent's tool call that spawned this session
	// (set by session.children), so the panel can anchor it in the transcript.
	ParentToolCallID string `json:"parentToolCallId,omitempty"`
	// RootID is the top-level ancestor of a subagent session (the session
	// itself when it has no parent), so a list can say where a subagent
	// comes from even when its parent lives in another workspace.
	RootID string `json:"rootId,omitempty"`
	// Effort is the thinking effort chosen for this session (session.setEffort),
	// empty for the model's default.
	Effort string `json:"effort,omitempty"`
	// SpawnedBy names the session that created this top-level session with
	// session_spawn (PROTOCOL.md §7): not a tree edge, ParentID stays empty.
	SpawnedBy *SpawnedBy `json:"spawnedBy,omitempty"`
	// ChildSummary counts a session's subagents, for a parent row in a list:
	// nil for a session that spawned none.
	ChildSummary *ChildSummary `json:"childSummary,omitempty"`
	// Background is the session's own commands running in the background
	// (PROTOCOL.md §6): nil when there are none.
	Background *BackgroundWork `json:"background,omitempty"`
	CreatedAt  time.Time       `json:"createdAt"`
	UpdatedAt  time.Time       `json:"updatedAt"`
	Usage      *Usage          `json:"usage,omitempty"`
}

// ChildSummary is what a list row needs about a session's subagents
// (PROTOCOL.md §6): its direct children, how many of them are mid-turn, and
// how many sessions anywhere below it wait on a permission reply.
type ChildSummary struct {
	Children int `json:"children"`
	Running  int `json:"running"`
	Waiting  int `json:"waiting"`
}

// BackgroundWork counts a session's own background commands: Running ones are
// waited for, Persistent ones were left running on purpose (or are older than
// anything waits for).
type BackgroundWork struct {
	Running    int `json:"running"`
	Persistent int `json:"persistent"`
}

// Message is a normalized chat message (PROTOCOL.md §7).
type Message struct {
	ID          string     `json:"id"`
	Role        string     `json:"role"` // "user" | "assistant"
	ParentID    string     `json:"parentId,omitempty"`
	CreatedAt   time.Time  `json:"createdAt"`
	ModeID      string     `json:"modeId,omitempty"`
	ModelID     string     `json:"modelId,omitempty"`
	CompletedAt *time.Time `json:"completedAt,omitempty"`
	Error       string     `json:"error,omitempty"`
	// ErrorVerbatim: Error says what happened as it is, and is not a provider's refusal to
	// be framed as one. ACP carries no HTTP status, so every ACP failure has it, except one
	// whose text is a provider's HTTP answer.
	ErrorVerbatim bool `json:"errorVerbatim,omitempty"`
	// Aborted says the message was cut short by a Stop (opencode's
	// MessageAbortedError): not an error, so Error stays empty. Lets a
	// subagent that was cancelled be told from one that finished.
	Aborted bool `json:"aborted,omitempty"`
	// ClientMessageID echoes session.prompt's clientMessageId on the user
	// message it created (it keys Cerea's attachment store). Set once, when
	// the backend first reports the user message a prompt produced; never
	// derivable from the backend itself, since opencode has no notion of it
	// — a Backend implementation is responsible for remembering the
	// mapping durably enough to survive a restart (PROTOCOL.md §7).
	ClientMessageID string `json:"clientMessageId,omitempty"`
	// Command is the transcript marker on the user message a slash command
	// produced (PROTOCOL.md §6 session.command): "/name args" renders as
	// the bubble, the expanded template folds below it. opencode derives it
	// from the minted messageID; ACP sets it on the message it synthesizes.
	Command *MessageCommand `json:"command,omitempty"`
	// SentBy marks a user message another session wrote with session_send
	// (PROTOCOL.md §7); the backend remembers it against the message id.
	SentBy *MessageSender `json:"sentBy,omitempty"`
}

// SpawnedBy is the spawner of a session_spawn session: its id and its title
// when it spawned.
type SpawnedBy struct {
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	// ComputerID, Computer and Hop are set only on a session another COMPUTER's
	// session started (relayed coordination, ADR 0121): the spawner's Cerea
	// device id and name, and the hop of its first message. SessionID is then a
	// session of that other computer, so nothing local follows it.
	ComputerID string `json:"computerId,omitempty"`
	Computer   string `json:"computer,omitempty"`
	Hop        int    `json:"hop,omitempty"`
	// Backend is the id of the agent that holds the marker, set where the
	// markers of several are gathered.
	Backend string `json:"-"`
}

// MessageSender is the origin of a session_send message: the sender's id and
// title, and the message's hop count (1 upward; past 3 each send needs a card).
type MessageSender struct {
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	Hop       int    `json:"hop"`
	// ComputerID and Computer are set when the sender is a session of ANOTHER
	// computer of the owner (relayed coordination, ADR 0121): Cerea's device id
	// and name for it. The UI labels the message from these, never from text.
	ComputerID string `json:"computerId,omitempty"`
	Computer   string `json:"computer,omitempty"`
}

// PartType discriminates Part's per-type fields (PROTOCOL.md §7).
type PartType string

const (
	PartText       PartType = "text"
	PartReason     PartType = "reasoning"
	PartTool       PartType = "tool"
	PartFile       PartType = "file"
	PartSubtask    PartType = "subtask"
	PartCompaction PartType = "compaction"
)

// ToolStatus is a tool part's lifecycle state.
type ToolStatus string

const (
	ToolPending   ToolStatus = "pending"
	ToolRunning   ToolStatus = "running"
	ToolCompleted ToolStatus = "completed"
	ToolFailed    ToolStatus = "error"
)

// Part is one part of a message's content, shaped per Type — a text or
// reasoning span, a tool call, a file attachment, or a subagent spawn
// (PROTOCOL.md §7). Only the fields for its own Type are populated; the
// rest are zero. One struct for every part type (instead of one Go type per
// PartType with an interface) keeps the text contract's "upsert of the full
// part" and delta-application logic in internal/sessions working over a
// single concrete type it can copy and compare by field, and matches the
// wire shape closely enough that encoding it is a small, explicit mapping
// rather than a set of type switches.
type Part struct {
	ID        string   `json:"id"`
	MessageID string   `json:"messageId"`
	Role      string   `json:"role"`
	Type      PartType `json:"type"`

	// text, reasoning
	Text      string `json:"text,omitempty"`
	Synthetic bool   `json:"synthetic,omitempty"`

	// tool
	CallID     string         `json:"callId,omitempty"`
	Tool       string         `json:"tool,omitempty"`
	ToolStatus ToolStatus     `json:"status,omitempty"`
	Title      string         `json:"title,omitempty"`
	Input      map[string]any `json:"input,omitempty"`
	Output     string         `json:"output,omitempty"`
	ToolError  string         `json:"error,omitempty"`
	// Attachments are the images the call produced (a browser tool's
	// screenshot), by reference: the bytes stay on the machine and are
	// fetched by sha256 with session.attachment (PROTOCOL.md §6/§7).
	Attachments []ToolAttachment `json:"attachments,omitempty"`
	// AttachmentsOmitted counts images the call produced that are not listed
	// (over the per-call cap, over the size cap, or not a raster type), so the
	// card can say so instead of silently showing fewer.
	AttachmentsOmitted int `json:"attachmentsOmitted,omitempty"`
	// Presented is the file a completed show_user call showed the user
	// (capability showUser), by reference (PROTOCOL.md §7).
	Presented *Presented `json:"presented,omitempty"`

	// file
	Mime     string `json:"mime,omitempty"`
	Filename string `json:"filename,omitempty"`
	URL      string `json:"url,omitempty"`

	// subtask
	SubtaskSessionID string `json:"sessionId,omitempty"`
	Description      string `json:"description,omitempty"`
	Agent            string `json:"agent,omitempty"`

	// compaction (opencode's CompactionPart: a marker part on the assistant
	// message that summarized the session, PROTOCOL.md §7)
	Auto bool `json:"auto,omitempty"`
}

// ToolAttachment references one image a tool call produced (PROTOCOL.md §7).
// It carries no bytes; SHA256 is the lowercase hex digest of the decoded
// image, computed on the machine.
type ToolAttachment struct {
	SHA256   string `json:"sha256"`
	Mime     string `json:"mime"`
	Size     int    `json:"size"`
	Filename string `json:"filename,omitempty"`
}

// Decision is a human's (or auto-accept's) answer to a PermissionRequest.
type Decision string

const (
	DecisionOnce   Decision = "once"
	DecisionAlways Decision = "always"
	DecisionReject Decision = "reject"
)

// PermissionRequest is one pending ask (PROTOCOL.md §6/§7).
type PermissionRequest struct {
	ID        string         `json:"id"`
	SessionID string         `json:"sessionId"`
	Tool      string         `json:"tool"`
	Title     string         `json:"title"`
	Patterns  []string       `json:"patterns,omitempty"`
	Metadata  map[string]any `json:"metadata,omitempty"`
	CallID    string         `json:"callId,omitempty"`
	MessageID string         `json:"messageId,omitempty"`
	Always    []string       `json:"always,omitempty"`
	// Class is the permission class galopin put the ask in (edit, command,
	// web, outside, secrets, agents, tools, loop; ADR 0107), set on every ask
	// that stays a card. Absent on an ask no class covers and on a galopin
	// older than classes.
	Class string `json:"class,omitempty"`
	// ReadOnly is set by galopin alone (never read from the agent's request):
	// the ask is a bash command provably a plain read inside the workspace
	// (decide.ReadOnlyCommand). Cerea answers it by rule in an Auto session.
	ReadOnly bool `json:"readOnly,omitempty"`
	// OutsideListing is set by galopin alone: the command only reads, but lists
	// names outside the workspace (decide.OutsideListing). Never set with
	// ReadOnly, so an older Cerea keeps it an ordinary ask.
	OutsideListing bool `json:"outsideListing,omitempty"`
	// SecretKey and SecretFile are set by galopin alone: the command or tool call
	// carries the value of that key in that local file (C73). Names only, never the
	// value. Such an ask is a card in every mode.
	SecretKey  string `json:"secretKey,omitempty"`
	SecretFile string `json:"secretFile,omitempty"`
}

// Mode is a backend's named operating mode (opencode: agents with
// mode "primary" — compaction/summary/title are hidden by the backend
// implementation, never surfaced here).
type Mode struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	// Model is the agent's own configured model ("provider/model"), when
	// the backend exposes one per agent — what the command free-model gate
	// reads for a command naming that agent. Empty when unknown.
	Model string `json:"model,omitempty"`
}

// Model is one selectable model, id "<providerId>/<model>".
type Model struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	ProviderID    string `json:"providerId"`
	IsDefault     bool   `json:"isDefault,omitempty"`
	ContextWindow int    `json:"contextWindow,omitempty"`
	Images        bool   `json:"images,omitempty"`
	Reasoning     bool   `json:"reasoning,omitempty"`
	// Efforts are the model's thinking-effort levels (opencode: the ids of
	// its configured variants, low to high), empty when it takes none.
	Efforts []string `json:"efforts,omitempty"`
}

// Usage is per-session token and cost accounting (PROTOCOL.md §6).
// ContextMax is a pointer because "unknown" (the model published no limit)
// and "zero" are different answers to give the UI.
type Usage struct {
	Input       int     `json:"input"`
	Output      int     `json:"output"`
	Reasoning   int     `json:"reasoning"`
	CacheRead   int     `json:"cacheRead"`
	CacheWrite  int     `json:"cacheWrite"`
	Cost        float64 `json:"cost"`
	ContextUsed int     `json:"contextUsed"`
	ContextMax  *int    `json:"contextMax,omitempty"`
}

// FileDiffStatus is one changed file's kind of change.
type FileDiffStatus string

const (
	FileAdded    FileDiffStatus = "added"
	FileModified FileDiffStatus = "modified"
	FileDeleted  FileDiffStatus = "deleted"
)

// FileDiff is one file's change within a session (capability Differ).
type FileDiff struct {
	Path      string         `json:"path"`
	Status    FileDiffStatus `json:"status"`
	Before    string         `json:"before"`
	After     string         `json:"after"`
	Additions int            `json:"additions"`
	Deletions int            `json:"deletions"`
}

// TodoStatus is a plan item's lifecycle state.
type TodoStatus string

const (
	TodoPending    TodoStatus = "pending"
	TodoInProgress TodoStatus = "in_progress"
	TodoCompleted  TodoStatus = "completed"
	TodoCancelled  TodoStatus = "cancelled"
)

// Todo is one plan item (PROTOCOL.md §7 "todo" event).
type Todo struct {
	ID       string     `json:"id"`
	Content  string     `json:"content"`
	Status   TodoStatus `json:"status"`
	Priority string     `json:"priority,omitempty"`
}

// QueuedPrompt is a follow-up prompt held until the running turn ends (a backend
// without Steer queues rather than refuses). ID is the prompt's clientMessageId when
// it had one, the handle session.dequeue takes.
type QueuedPrompt struct {
	ID    string `json:"id"`
	Text  string `json:"text"`
	Files int    `json:"files,omitempty"`
}

// QuestionOption is one choice offered for a single question (the
// user-question tool design; opencode's own QuestionOption: a short label
// plus why someone might pick it).
type QuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// QuestionItem is one question of a (possibly multi-question) ask —
// opencode's own Question shape, verified live against 1.18.31's built-in
// "question" tool.
type QuestionItem struct {
	Question    string           `json:"question"`
	Header      string           `json:"header,omitempty"`
	Options     []QuestionOption `json:"options"`
	MultiSelect bool             `json:"multiple,omitempty"`
}

// QuestionRequest is one pending question-tool ask, the same shape
// question.asked's `request` has on the wire (PROTOCOL.md §7).
type QuestionRequest struct {
	ID        string         `json:"id"`
	Questions []QuestionItem `json:"questions"`
	CallID    string         `json:"callId,omitempty"`
}

// Attachment is a prompt's non-text input (PROTOCOL.md §6). URL is a data:
// URL for P0.
type Attachment struct {
	Type     string `json:"type"` // "file"
	Mime     string `json:"mime"`
	Filename string `json:"filename"`
	URL      string `json:"url"`
}

// TranscriptEntry pairs a message with its parts, as GET session.sync's
// snapshot and a backend's own persisted transcript both shape it.
type TranscriptEntry struct {
	Message Message `json:"message"`
	Parts   []Part  `json:"parts"`
}

// Transcript is a session's full recorded state: what internal/sessions
// seeds a session from before applying live events on top (PROTOCOL.md §7:
// "the snapshot equals the persisted transcript plus everything applied
// since, with no gap").
type Transcript struct {
	Messages    []TranscriptEntry   `json:"messages"`
	Permissions []PermissionRequest `json:"permissions"`
	// Questions are the session's unanswered question-tool asks, so a
	// client mounting from a snapshot (a reload, another device) can still
	// answer one; question.asked is not replayed by a snapshot.
	Questions []QuestionRequest `json:"questions"`
	// Queued are the follow-ups the backend holds for the running turn (capability
	// queue), so a client mounting from a snapshot shows them; absent when none.
	Queued []QueuedPrompt `json:"queued,omitempty"`
	Status SessionStatus  `json:"status"`
	// Retry says why a "retry" status is waiting (PROTOCOL.md §7); nil in any
	// other state.
	Retry *RetryInfo `json:"retry,omitempty"`
	Usage *Usage     `json:"usage,omitempty"`
	Todos []Todo     `json:"todos"`
}

// EventKind discriminates Event's per-kind fields (PROTOCOL.md §7).
type EventKind string

const (
	EventMessage           EventKind = "message"
	EventPart              EventKind = "part"
	EventDelta             EventKind = "delta"
	EventPartRemoved       EventKind = "part.removed"
	EventStatus            EventKind = "status"
	EventPermissionAsked   EventKind = "permission.asked"
	EventPermissionReplied EventKind = "permission.replied"
	EventUsage             EventKind = "usage"
	EventSession           EventKind = "session"
	EventError             EventKind = "error"
	EventTodo              EventKind = "todo"
	// EventQuestionAsked/EventQuestionResolved are the user-question tool
	// design's own events: opencode's built-in "question" tool call (its
	// own question.asked/question.replied/question.rejected — the latter
	// two unified into one resolved event here, the same normalization
	// permission.replied already does for once/always/reject).
	EventQuestionAsked    EventKind = "question.asked"
	EventQuestionResolved EventKind = "question.resolved"
	// EventQueue is the whole list of follow-up prompts a backend without Steer is
	// holding for a running turn (Capabilities.Queue), sent whenever it changes; an
	// empty list means nothing is waiting.
	EventQueue EventKind = "queue"
	// EventBackground is a session's background command counts, sent whenever
	// they change; both zero when none is left.
	EventBackground EventKind = "background"
	// EventResync is internal, never on the wire: the backend lost an event
	// it could not read (an oversized SSE line) and asks the materializer to
	// re-read the session's transcript and re-announce what changed.
	EventResync EventKind = "resync"
)

// Event is one normalized stream event (PROTOCOL.md §7). Its fields are
// grouped by Kind, populated only for that kind — the same shape the wire
// envelope needs, but this type intentionally carries no json tags of its
// own: Kind and Message both wanting the JSON key "message" for two
// different kinds is exactly the ambiguity Go's encoding/json resolves by
// silently dropping both fields, so wire encoding is done explicitly by
// internal/sessions (which already owns the envelope, epoch and seq this
// event is wrapped in) rather than trusted to struct tags here.
type Event struct {
	Kind EventKind

	// message: upsert
	Message *Message
	// part: upsert of the full part (see the text contract, PROTOCOL.md §7)
	Part *Part

	// delta: field is always "text" today, carried anyway for forward
	// compatibility with PROTOCOL.md's own wire shape.
	MessageID string
	PartID    string
	Role      string
	Field     string
	Delta     string

	// status
	Status SessionStatus
	Detail string
	// Retry accompanies Status "retry": what the provider said, which attempt
	// this is and when the next try is due.
	Retry *RetryInfo

	// permission.asked
	Request *PermissionRequest

	// permission.replied
	RequestID string
	Decision  Decision
	By        string // "user" | "auto"

	// usage
	Usage *Usage

	// session: metadata changed
	Session *Session

	// error: a turn-level failure
	ErrorMessage string
	ErrorCode    string

	// todo: full list
	Todos []Todo

	// question.asked
	QuestionRequestID string
	Questions         []QuestionItem
	QuestionCallID    string

	// queue: the prompts waiting for the running turn to end, oldest first
	Queued []QueuedPrompt

	// background: the session's counts
	Background BackgroundWork

	// question.resolved (QuestionRequestID above names the request;
	// QuestionDecision carries "answered" | "rejected")
	QuestionDecision string
	QuestionAnswers  [][]string
}

// MarshalJSON always emits arrays for the transcript's lists: a fresh session
// has no messages, permissions, questions or todos, and PROTOCOL.md types all
// of them as arrays that Cerea iterates without a null check; and a usage the
// session has not reported is null, not absent (PROTOCOL.md §6 "Types").
func (t Transcript) MarshalJSON() ([]byte, error) {
	type plain Transcript
	out := plain(t)
	if out.Messages == nil {
		out.Messages = []TranscriptEntry{}
	}
	for i := range out.Messages {
		if out.Messages[i].Parts == nil {
			out.Messages[i].Parts = []Part{}
		}
	}
	if out.Permissions == nil {
		out.Permissions = []PermissionRequest{}
	}
	if out.Questions == nil {
		out.Questions = []QuestionRequest{}
	}
	if out.Todos == nil {
		out.Todos = []Todo{}
	}
	return json.Marshal(struct {
		plain
		Usage *Usage `json:"usage"`
	}{out, out.Usage})
}

// RetryInfo is the reason a session sits in the "retry" status: the backend
// is waiting to try the model provider again (a rate limit, an outage).
// Next is epoch milliseconds of the next try, 0 when unknown.
type RetryInfo struct {
	Attempt int    `json:"attempt"`
	Message string `json:"message"`
	Next    int64  `json:"next,omitempty"`
}

// Presented is a file a session's agent showed the user with its show_user
// tool (PROTOCOL.md §7 "Presented files"). It names the file, never carries
// it: Cerea fetches the bytes through files.read / files.download when the
// user looks. It rides the tool part, so a snapshot and the live event carry
// the same one and it lives as long as the transcript does.
type Presented struct {
	// Path is workspace-relative, "/"-separated.
	Path string `json:"path"`
	// Kind is html | svg | markdown | csv | image | pdf | file: always one of
	// the kinds a Cerea older than ADR 0150 knows, so its card still shows.
	Kind string `json:"kind"`
	// View is the chat kind the file opens as when that is one an older Cerea
	// does not know: mermaid | react | code | slides (ADR 0150: the
	// extension's, or the agent's `as`). Absent otherwise, and for any galopin
	// older than the field. Kind then holds what the file's extension is
	// (or "file"), the fallback an older Cerea shows.
	View  string `json:"view,omitempty"`
	Title string `json:"title,omitempty"`
	Note  string `json:"note,omitempty"`
	Mime  string `json:"mime,omitempty"`
	Size  int64  `json:"size"`
	// Revision is files.read's revision of the file as shown: Cerea compares
	// it with the file's current one to say "changed since".
	Revision string `json:"revision"`
}

// IsShowUserTool reports whether a tool part's name is galopin's show_user
// (plain on opencode, prefixed by the MCP server on an ACP engine).
func IsShowUserTool(name string) bool {
	// An ACP engine may title the call "galopin: show user".
	name = strings.NewReplacer(" ", "_", "-", "_").Replace(strings.ToLower(name))
	if name == "show_user" {
		return true
	}
	return strings.HasSuffix(name, "show_user") && len(name) > len("show_user") && !isIdentChar(name[len(name)-len("show_user")-1])
}

func isIdentChar(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

// LiftPresented sets p.Presented from a completed show_user call's output
// (the tool's own JSON result) and leaves every other part alone.
func LiftPresented(p *Part) {
	if p.Type != PartTool || p.ToolStatus != ToolCompleted || !IsShowUserTool(p.Tool) || p.Output == "" {
		return
	}
	var out struct {
		Shown bool `json:"shown"`
		Presented
	}
	if json.Unmarshal([]byte(p.Output), &out) != nil || !out.Shown || out.Path == "" || out.Kind == "" {
		return
	}
	pr := out.Presented
	p.Presented = &pr
}

// What an error event says of a turn that the end of the agent process cut
// short. The code lets the app keep the turn marked as failed through the idle
// that follows.
const (
	ProcessRestartedCode    = "process_restarted"
	ProcessRestartedMessage = "The agent process restarted before this turn ended."
)
