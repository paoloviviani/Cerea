package acp

import (
	"encoding/json"
	"maps"
	"slices"
	"sync"
	"time"

	"galopin/internal/backend"
	"galopin/internal/permrules"
)

// pendingPermission is one outstanding session/request_permission the agent
// asked us, kept just long enough for ReplyPermission (or Cancel) to answer
// it. jsonrpcID is the agent's own request id (echoed back verbatim in the
// response); options is the agent's own option list, which ReplyPermission
// matches a Decision against by kind (PROTOCOL.md/the task: allow_once
// /allow_always/reject_once, with fallbacks).
type pendingPermission struct {
	jsonrpcID json.RawMessage
	options   []permissionOption
	request   backend.PermissionRequest
	planExit  bool
}

type permissionOption struct {
	OptionID string `json:"optionId"`
	Kind     string `json:"kind"`
	Name     string `json:"name"`
}

func findOptionByKind(opts []permissionOption, kinds ...string) string {
	for _, want := range kinds {
		for _, o := range opts {
			if o.Kind == want {
				return o.OptionID
			}
		}
	}
	return ""
}

// sessionState is everything this backend remembers about one ACP session
// between events: it is both the Session metadata (title/mode/model
// overlay — ACP gives session/set_mode|set_model no confirming session
// object back, found live, so the backend is the only place that
// remembers the choice) and the accumulated Transcript, built up as
// session/update notifications arrive (live, or replayed by session/load —
// see events.go's turn-vs-replay split).
type sessionState struct {
	mu sync.Mutex

	id           string
	workspaceDir string
	title        string
	modeID       string
	modelID      string
	// modeConfigID/modelConfigID are the session config option ids behind the
	// mode and model selectors ("" when the agent only has the legacy
	// session/set_mode|set_model form).
	modeConfigID  string
	modelConfigID string
	// agentProvider and agentModel are what the agent last said it is on, and
	// pinnedOn the process they were put on the gateway's under (pin.go).
	agentProvider, agentModel string
	pinnedOn                  *rpcConn
	// Delegations under Cerea's settings (pin.go): the subagents the history names,
	// those started here, the delegate calls let through and why others were
	// refused, and the subrecipes the session carries.
	ownSubagents, letThrough map[string]bool
	// turnRefusal is why no turn of this session runs here (pin.go), "" for none.
	turnRefusal string
	refused     map[string]string
	// usedShell: a shell, or a subagent that may have, ran in it.
	usedShell bool
	// modelHeld: modelID is the stored choice, and the agent was not put on it yet since
	// it opened the session; what it reports meanwhile is not a choice.
	modelHeld bool
	// effortConfigID is the thinking-level option's id ("" when the agent has none);
	// effortNow is the value the agent is on, effortValues what it offers, and effort
	// the person's choice ("" for the model's default): see efforts.go.
	// userMsgID is the running turn's user message (galopin's own id); entryIDs maps such
	// ids to the agent's own entry id for that message (rewind and fork name it).
	userMsgID string
	userText  string
	echoSeen  bool
	entryIDs  map[string]string
	// lateReplay is set when a session/load was given up while the agent was still replaying:
	// an old message can then arrive during a turn and look like the echo of its prompt, so
	// no id is taken from an echo any more (learnEntryIDs asks instead).
	lateReplay bool
	// naming is non-nil while a session/load runs only to learn those ids (rewind.go
	// learnEntryIDs): its replayed user messages are collected here and every other update is
	// dropped, so nothing held or streamed changes.
	naming *[]replayedUser
	// deleted is set when the session is deleted through galopin: its id may be given out
	// again (goose numbers a new session after the newest one left), so nothing that
	// still holds this state may speak for that id (registry.delete).
	deleted bool
	// parentID is set for a subagent's session; children lists a session's own, in order.
	parentID string
	children []string
	// queue is the follow-up prompts held until the running turn ends (queue.go).
	queue []queuedPrompt
	// draining is set from the end of a turn that leaves prompts waiting until the next one
	// has taken the session (busy), so a prompt arriving between cannot overtake the queue.
	draining bool
	// rewinding is held for a whole rewind or fork: prompts queue behind it, commands wait.
	rewinding bool
	// previewing is non-nil while the rewind held is only a preview; closed when it is done.
	previewing chan struct{}
	// recentIDs are the clientMessageIds of prompts already sent (oldest first), so a retry
	// of one is not sent twice.
	recentIDs []string

	effortConfigID string
	effortNow      string
	effortValues   []string
	effort         string
	// active is set once this process's agent holds the session in memory
	// (created, loaded or resumed since the agent last started); a listed or
	// restart-orphaned session must be reopened before it can be prompted.
	active bool
	// usedAt is the last time the session was prompted, read or set, and wroteAt
	// the last time a turn of ours wrote to it; closedAt is set when it was closed for
	// being idle (elsewhere.go).
	usedAt, wroteAt, closedAt time.Time
	// openedOn is what the agent said it was on when last opened.
	openedOn sessionConfig
	// seenAt is when the held history was last known to be all of it (read
	// from the agent, or a turn of ours ended); reread is set when it was found
	// not to be, until the history is handed out again.
	seenAt time.Time
	reread bool
	// agentHolds is set when galopin dropped a session the agent process still holds
	// (history.go trimReplays): its reload offers the same MCP endpoint, because the
	// agent may ignore the servers of a session it has.
	agentHolds bool
	usage      *backend.Usage
	// reasserting is non-nil while a hidden mode is being put back (modeguard.go);
	// closed when it is done. Permission answers wait on it.
	reasserting chan struct{}
	// modeGen counts mode changes, so a put-back that a newer change overtook is dropped.
	modeGen int
	// planBefore is the step the session was on when the agent entered its plan
	// mode by itself; planApproved, that the person let it leave (planfollow.go).
	planBefore   *permrules.Selector
	planApproved bool
	status       backend.SessionStatus
	createdAt    time.Time
	updatedAt    time.Time

	messages  []backend.TranscriptEntry
	msgIndex  map[string]int // message id -> index into messages
	partIndex map[string]int // part id -> index into messages[..].Parts, keyed cross-message via partOwner
	partOwner map[string]int // part id -> which messages[] entry owns it
	todos     []backend.Todo

	pending map[string]pendingPermission // our local request id -> pending

	// calls is the latest kind/title/rawInput/locations each tool call announced,
	// by toolCallId, so a sparse permission ask can be completed (ask_enrich.go).
	calls map[string]map[string]any

	// spawnedBy is the session_spawn marker (in memory, like the session).
	spawnedBy *backend.SpawnedBy
	// mcp is this session's galopin MCP endpoint, revoked when it is deleted.
	mcp backend.MCPEndpoint

	// turn tracking: set by Prompt for the duration of one session/prompt
	// call, so session/update chunks arriving while busy are folded into
	// this turn's single user/assistant message pair (PROTOCOL.md/the
	// task: "one message per turn per role; part id derived from the
	// turn"), rather than trusting ACP's own per-chunk message ids (an
	// agent is free to mint a fresh one per chunk).
	busy            bool
	turn            int
	assistantMsgID  string
	textPartID      string
	textSeen        bool
	reasoningPartID string
	reasoningSeen   bool

	// commands is the session's last available_commands_update list, mapped
	// to the wire shape as it arrived (PROTOCOL.md §6 backend.commands):
	// empty until the agent sends one, which is exactly what backend.commands
	// answers before that — the menu is the help, and before an update there
	// is nothing this session has said it can run.
	commands []backend.Command

	// loaded is set once the session's history is known: created here, or
	// replayed by session/load. A session only listed by the agent is not.
	loaded bool
	// replayed is set when the transcript came from a session/load replay
	// (and so can be dropped and replayed again, history.go trimReplays).
	replayed bool
	// replaying is set while session/load's replay arrives (ops.go
	// Transcript): chunks then build the transcript from the agent's own
	// history. replaySeq/replayRole group an agent's id-less chunks into
	// one message per run of the same role.
	replaying  bool
	replaySeq  int
	replayRole string
	// replayMsgID is the assistant message the replay is currently filling.
	replayMsgID string
}

func newSessionState(id, workspaceDir string) *sessionState {
	now := time.Now()
	return &sessionState{
		id: id, workspaceDir: workspaceDir,
		status: backend.StatusIdle, createdAt: now, updatedAt: now, usedAt: now,
		msgIndex: map[string]int{}, partIndex: map[string]int{}, partOwner: map[string]int{},
		pending: map[string]pendingPermission{}, entryIDs: map[string]string{},
	}
}

// upsertMessage inserts msg if unseen, else leaves the existing entry's
// Parts alone and just refreshes the fields msg carries (used both for the
// initial insert and for the "completed" pass that fills CompletedAt/Error
// once a turn ends).
func (s *sessionState) upsertMessage(msg backend.Message) {
	if idx, ok := s.msgIndex[msg.ID]; ok {
		s.messages[idx].Message = msg
		return
	}
	s.msgIndex[msg.ID] = len(s.messages)
	s.messages = append(s.messages, backend.TranscriptEntry{Message: msg})
}

// upsertPart inserts part if unseen (recording which message owns it for
// future updates), else replaces it in place — the shape session/update's
// tool_call_update and the text contract's "part" events both need.
func (s *sessionState) upsertPart(part backend.Part) {
	if idx, ok := s.partIndex[part.ID]; ok {
		msgIdx := s.partOwner[part.ID]
		s.messages[msgIdx].Parts[idx] = part
		return
	}
	msgIdx, ok := s.msgIndex[part.MessageID]
	if !ok {
		s.upsertMessage(backend.Message{ID: part.MessageID, Role: part.Role, CreatedAt: time.Now()})
		msgIdx = s.msgIndex[part.MessageID]
	}
	s.partIndex[part.ID] = len(s.messages[msgIdx].Parts)
	s.partOwner[part.ID] = msgIdx
	s.messages[msgIdx].Parts = append(s.messages[msgIdx].Parts, part)
}

func (s *sessionState) appendDelta(partID, text string) {
	if idx, ok := s.partIndex[partID]; ok {
		msgIdx := s.partOwner[partID]
		s.messages[msgIdx].Parts[idx].Text += text
	}
}

// toSession is st on the wire (st.mu held).
func (b *Backend) toSession(st *sessionState) backend.Session {
	sess := st.toSession(b.ID())
	// A kept level the model does not offer is not what the agent runs on (effortTarget).
	// The model is unknown until the session is opened.
	if st.modelID != "" && !slices.Contains(b.offeredEfforts(st), st.effort) {
		sess.Effort = ""
	}
	return sess
}

func (s *sessionState) toSession(backendID string) backend.Session {
	return backend.Session{
		ID: s.id, Backend: backendID, Title: s.title, Status: s.status,
		ParentID: s.parentID, PendingPermissions: len(s.pending), ModeID: s.modeID, ModelID: s.modelID, Effort: s.effort, Usage: s.usage,
		CreatedAt: s.createdAt, UpdatedAt: s.updatedAt, SpawnedBy: s.spawnedBy,
	}
}

func (s *sessionState) toTranscript() backend.Transcript {
	tr := backend.Transcript{Status: s.status, Todos: append([]backend.Todo{}, s.todos...)}
	tr.Messages = append(tr.Messages, s.messages...)
	// An idle session whose last message failed reads as failed, as opencode's does.
	// Only the last one: a later turn does not carry an older error.
	if n := len(s.messages); tr.Status == backend.StatusIdle && n > 0 {
		if m := s.messages[n-1].Message; m.Role == "assistant" && m.Error != "" {
			tr.Status = backend.StatusError
		}
	}
	for _, p := range s.pending {
		tr.Permissions = append(tr.Permissions, p.request)
	}
	return tr
}

// registry is the process's session tables: sessionMu/sessions keyed by
// session id (every session this process has created, loaded or heard an
// event about), and capsMu/caps caching each workspace's modes/models —
// ACP has no session-independent "list the models" call, only session/new
// /session/load answer with them (found live), so the first session
// created or loaded for a workspace is what populates its entry.
type registry struct {
	sessionMu sync.Mutex
	sessions  map[string]*sessionState
	// gone holds ids deleted through galopin: an agent without session/delete
	// would otherwise list them again.
	gone map[string]bool
	// efforts is the stored thinking level a new state starts with (efforts.go).
	efforts *effortStore
	// models is the stored model a new state starts with, kept the same way; nil for none.
	models *effortStore

	capsMu sync.Mutex
	caps   map[string]workspaceCaps
	// lastCaps is the key setCaps last filled: a workspace with no caps of its own
	// (no session has been opened in it yet) answers with these, the same engine's
	// models and modes for another folder on this machine.
	lastCaps string
}

type workspaceCaps struct {
	modes  []backend.Mode
	models []backend.Model
}

func newRegistry() *registry {
	return &registry{sessions: map[string]*sessionState{}, gone: map[string]bool{}, caps: map[string]workspaceCaps{}}
}

func (r *registry) get(id string) (*sessionState, bool) {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	st, ok := r.sessions[id]
	return st, ok
}

func (r *registry) getOrCreate(id, workspaceDir string) *sessionState {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	return r.getOrCreateLocked(id, workspaceDir)
}

// getOrCreateListed is getOrCreate for a session the agent listed: false for one
// deleted through galopin, checked under the same lock so that a delete running
// at the same time cannot bring it back.
func (r *registry) getOrCreateListed(id, workspaceDir string) (*sessionState, bool) {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	if r.gone[id] {
		return nil, false
	}
	return r.getOrCreateLocked(id, workspaceDir), true
}

func (r *registry) getOrCreateLocked(id, workspaceDir string) *sessionState {
	if st, ok := r.sessions[id]; ok {
		// A notification can arrive before session/new's answer (Vibe sends the
		// command list first) and create the state with no workspace: the caller
		// that knows it fills it in, or the session is never listed for it.
		if workspaceDir != "" {
			st.mu.Lock()
			if st.workspaceDir == "" {
				st.workspaceDir = workspaceDir
			}
			st.mu.Unlock()
		}
		return st
	}
	st := newSessionState(id, workspaceDir)
	st.effort = r.efforts.get(id)
	st.modelID = r.models.get(id)
	r.sessions[id] = st
	return st
}

// all is every session the registry holds.
func (r *registry) all() []*sessionState {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	out := make([]*sessionState, 0, len(r.sessions))
	for _, st := range r.sessions {
		out = append(out, st)
	}
	return out
}

func (r *registry) isGone(id string) bool {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	return r.gone[id]
}

// revive takes back an id the engine has just given to a new session, and says
// whether it was another's: one deleted here, or one whose delete was never
// confirmed, seen by a state that was opened or has messages. That state is
// marked deleted and dropped. One holding only early notifications of the new
// session stays.
func (r *registry) revive(id string) bool {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	st, used := r.sessions[id], false
	if st != nil {
		st.mu.Lock()
		defer st.mu.Unlock()
		used = st.loaded || st.active || len(st.messages) > 0
	}
	if !r.gone[id] && !used {
		return false
	}
	if st != nil {
		st.deleted, st.queue = true, nil
	}
	delete(r.gone, id)
	delete(r.sessions, id)
	return true
}

func (r *registry) delete(id string) {
	r.sessionMu.Lock()
	if st := r.sessions[id]; st != nil {
		st.mu.Lock()
		st.deleted = true
		st.queue = nil
		st.mu.Unlock()
	}
	delete(r.sessions, id)
	r.gone[id] = true
	r.sessionMu.Unlock()
}

func (r *registry) list(workspaceDir string) []*sessionState {
	r.sessionMu.Lock()
	defer r.sessionMu.Unlock()
	var out []*sessionState
	for _, st := range r.sessions {
		if st.workspaceDir == workspaceDir {
			out = append(out, st)
		}
	}
	return out
}

func (r *registry) setCaps(workspaceDir string, c workspaceCaps) {
	if len(c.modes) == 0 && len(c.models) == 0 {
		return
	}
	r.capsMu.Lock()
	r.caps[workspaceDir] = c
	r.lastCaps = workspaceDir
	r.capsMu.Unlock()
}

// setLastCaps makes a workspace's caps the ones a workspace without any goes by.
func (r *registry) setLastCaps(workspaceDir string) {
	r.capsMu.Lock()
	defer r.capsMu.Unlock()
	if _, ok := r.caps[workspaceDir]; ok {
		r.lastCaps = workspaceDir
	}
}

// capsDirs is every workspace whose caps are known.
func (r *registry) capsDirs() []string {
	r.capsMu.Lock()
	defer r.capsMu.Unlock()
	return slices.Sorted(maps.Keys(r.caps))
}

// getCaps is the caps for workspaceDir, or, when none were filled for it yet, the
// caps of the workspace filled last (see lastCaps). Both are this backend's own: a
// registry belongs to one engine process.
func (r *registry) getCaps(workspaceDir string) workspaceCaps {
	r.capsMu.Lock()
	defer r.capsMu.Unlock()
	if c, ok := r.caps[workspaceDir]; ok {
		return c
	}
	return r.caps[r.lastCaps]
}

// ownCaps is workspaceDir's own caps only, with no fallback: the update path
// copies them before it changes one of them.
func (r *registry) ownCaps(workspaceDir string) workspaceCaps {
	r.capsMu.Lock()
	defer r.capsMu.Unlock()
	return r.caps[workspaceDir]
}

// deactivateAll marks every session as not held by the (new) agent process.
func (r *registry) deactivateAll() {
	for _, st := range r.all() {
		st.mu.Lock()
		st.active, st.agentHolds = false, false
		st.mu.Unlock()
	}
}
