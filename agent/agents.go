package main

// The agents of this computer and their state (ADR 0180): which are found, which
// run, which one is the default. agentHost starts them; what a running one is
// wired to is the machine's (attach).

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"galopin/internal/backend"
)

const (
	agentsFileName = "agents.json"
	// How often an agent not there yet is looked for, and how often a failed one is
	// started again at most.
	agentsRetryEvery = 10 * time.Minute
	// How long an agent that ran here may be gone before its sessions are
	// taken to be gone with it (a deliberate uninstall).
	agentsForgetAfter = 7 * 24 * time.Hour

	agentReady    = "ready"
	agentStarting = "starting"
	agentFailed   = "failed"

	// An agent's setup: Cerea's settings, or the user's own (ADR 0180).
	setupCerea = "cerea"
	setupOwn   = "own"
	// setupPending is an agent found before Cerea said whether models outside
	// Pystino are allowed: it runs under Cerea's settings until then.
	setupPending = "pending"
)

// agentsLookEvery and restartPoll are variables for tests.
var (
	agentsLookEvery = time.Minute
	restartPoll     = 2 * time.Second
)

// agentsFile is <state dir>/agents.json: the user's default, and the agents that
// have run here, whose sessions a listing without them would lose.
type agentsFile struct {
	Default string   `json:"default,omitempty"`
	Ran     []string `json:"ran,omitempty"`
	// Gone is since when an agent that ran here has not been found.
	Gone map[string]time.Time `json:"gone,omitempty"`
	// Setup is each agent's recorded setup; one not here runs on Cerea's.
	Setup map[string]string `json:"setup,omitempty"`
}

type agentStatus struct {
	state, detail, version string
	skill                  bool
	back                   runningBackend
	// gone is the stopped backend a failed restart left in the machine, which
	// keeps its sessions from being taken for another agent's.
	gone  runningBackend
	tried time.Time
	// warning is the detail it started with, which comes back when it recovers.
	warning string
	// absent: its program was not there, so it is tried again as soon as it is.
	absent bool
	// setup is the one it was started on, and outside whether models that do
	// not go through the gateway were allowed then.
	setup   string
	outside bool
	// restart is set when what it was started with no longer holds: when idle,
	// or, with now, stopping the turn under way.
	restart, now bool
}

type agentHost struct {
	path   string // agents.json
	paired string // the engine of the pairing, "" for a custom ACP agent
	// discovering: other agents than the paired one are looked for and started.
	discovering bool
	find        func(engine string) (agentFound, bool)
	// later says an agent takes long to start the first time (a download): bootNow
	// leaves it to what runs in the background.
	later func(engine string) bool
	// findOwn is the user's own install of an engine. ownAllowed says models
	// outside Pystino are in force here, ownKnown that Cerea has said so or not.
	// Nil where agents are not looked for: every one runs on Cerea's settings.
	findOwn              func(engine string) (agentFound, bool)
	ownAllowed, ownKnown func() bool
	// outside says models that do not go through the gateway are allowed now;
	// nil where that never changes.
	outside func() bool
	// start runs one agent. detail is a sentence for the user (a newer version),
	// and with an error it says why it did not start.
	start func(ctx context.Context, f agentFound) (back runningBackend, version, detail string, err error)
	// skill puts the delegation skill in place for a running agent and says
	// whether it is there; nil in tests that do not care.
	skill func(engine string, b runningBackend) bool
	// models brings galopin's config of an agent up to date with the gateway's
	// models while it runs; nil in tests that do not care.
	models func(ctx context.Context, engine string, own, asked bool) error
	// attach wires an agent that became ready after the machine was built.
	attach func(ctx context.Context, b backend.Backend)
	// changed is told when an agent becomes ready after the machine was built.
	changed func()
	// busy says an agent has a turn or a command under way; retire stops them,
	// before it is restarted.
	busy   func(backend.Backend) bool
	retire func(context.Context, backend.Backend)
	logf   func(string, ...any)
	now    func() time.Time

	mu       sync.Mutex
	file     agentsFile
	status   map[string]*agentStatus
	stopped  bool
	starting sync.WaitGroup
}

func newAgentHost(stateDir, paired string) *agentHost {
	h := &agentHost{
		path: filepath.Join(stateDir, agentsFileName), paired: paired, find: findAgent, findOwn: ownAgent,
		status: map[string]*agentStatus{}, logf: logf, now: time.Now,
	}
	body, err := os.ReadFile(h.path)
	if err == nil {
		err = json.Unmarshal(body, &h.file)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		logf("warning: %s is not readable, using the pairing's agent as the default: %v", h.path, err)
	}
	return h
}

func (h *agentHost) saveLocked() error {
	body, err := json.Marshal(h.file)
	if err != nil {
		return err
	}
	return writeFileAtomic(h.path, append(body, '\n'), 0o600)
}

// preferred is the agent the user or the pairing chose as default.
func (h *agentHost) preferred() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.file.Default != "" {
		return h.file.Default
	}
	return h.paired
}

// rank orders the running backends: the chosen default first, then agentOrder,
// and last those not offered just now.
func (h *agentHost) rank(b backend.Backend) int {
	if h.isDown(b) {
		return 2 + len(agentOrder)
	}
	engine := h.engineOf(b)
	switch i := slices.Index(agentOrder, engine); {
	case engine != "" && engine == h.preferred():
		return 0
	case i >= 0:
		return 1 + i
	}
	return 1 + len(agentOrder)
}

// isDown says an agent that was running is not ready now.
func (h *agentHost) isDown(b backend.Backend) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.status {
		if s.back != nil && backend.Backend(s.back) == b {
			return s.state == agentFailed
		}
		if s.gone != nil && backend.Backend(s.gone) == b {
			return true
		}
	}
	return false
}

// engineOf is the engine a backend runs, "" for none galopin knows.
func (h *agentHost) engineOf(b backend.Backend) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	for engine, s := range h.status {
		if s.back != nil && backend.Backend(s.back) == b || s.gone != nil && backend.Backend(s.gone) == b {
			return engine
		}
	}
	return ""
}

// adopt records an agent started outside the host: the one of a run that looks
// for no other.
func (h *agentHost) adopt(engine string, b runningBackend) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.status[engine] = &agentStatus{state: agentReady, setup: setupCerea, outside: h.outsideNow(), version: b.Version(), back: b, skill: h.hasSkill(engine, b)}
}

// fail records that the one agent of a run that looks for no other did not start,
// so that agents.list says so.
func (h *agentHost) fail(engine string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.status[engine] = &agentStatus{state: agentFailed, detail: agentName(engine) + " did not start. The galopin log on that computer says why."}
}

func (h *agentHost) hasSkill(engine string, b runningBackend) bool {
	return h.skill != nil && h.skill(engine, b)
}

func (h *agentHost) outsideNow() bool { return h.outside != nil && h.outside() }

// candidate is an engine to run now: one found, or the pairing's (which is
// listed as failed when it is not).
func (h *agentHost) candidate(engine string) (agentFound, bool) {
	f, ok := h.find(engine)
	if ok {
		h.recordSetup(engine)
		if own, can := h.ownSetupOf(engine); can && h.recordedSetup(engine) == setupOwn {
			f = own
		}
	}
	if !ok {
		f = agentFound{engine: engine}
	}
	h.noteGone(engine, len(f.cmd) > 0)
	return f, ok || engine == h.paired
}

// ownSetupOf is what would run engine on the user's own setup, when it can.
func (h *agentHost) ownSetupOf(engine string) (agentFound, bool) {
	if h.ownAllowed == nil || !h.ownAllowed() || h.findOwn == nil {
		return agentFound{}, false
	}
	f, ok := h.findOwn(engine)
	f.userSetup = true
	return f, ok
}

func (h *agentHost) recordedSetup(engine string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.file.Setup[engine]
}

// recordSetup records the setup of an agent found for the first time: the
// user's own where that is allowed. The pairing's, and one that ran here before
// there was a choice, stay on Cerea's settings with nothing recorded.
func (h *agentHost) recordSetup(engine string) {
	h.mu.Lock()
	known := h.file.Setup[engine] != "" || engine == h.paired || slices.Contains(h.file.Ran, engine)
	h.mu.Unlock()
	if known || h.ownAllowed == nil {
		return
	}
	setup := setupCerea
	if _, can := h.ownSetupOf(engine); can {
		setup = setupOwn
		if h.ownKnown != nil && !h.ownKnown() {
			setup = setupPending
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.file.Setup[engine] == "" {
		h.recordSetupLocked(engine, setup)
	}
}

func (h *agentHost) recordSetupLocked(engine, setup string) {
	if h.file.Setup == nil {
		h.file.Setup = map[string]string{}
	}
	h.file.Setup[engine] = setup
	if err := h.saveLocked(); err != nil {
		h.logf("warning: could not record the agents of this computer: %v", err)
	}
}

// decidePending settles the agents that waited for Cerea's word, once it came.
func (h *agentHost) decidePending(ctx context.Context) {
	allowed := h.ownAllowed != nil && h.ownAllowed()
	h.mu.Lock()
	for engine, setup := range h.file.Setup {
		if setup != setupPending {
			continue
		}
		next := setupCerea
		if allowed {
			next = setupOwn
			if s := h.status[engine]; s != nil && s.state != agentFailed {
				s.restart = true
			}
		}
		h.recordSetupLocked(engine, next)
	}
	h.mu.Unlock()
	h.restartDue(ctx)
}

// noteGone records since when an agent that is expected here has not been found.
// One that ran here and has been gone long enough was uninstalled on purpose: it
// is not expected any more. The pairing's keeps its date, as it stays a candidate.
func (h *agentHost) noteGone(engine string, here bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	since, gone := h.file.Gone[engine]
	switch {
	case here && gone:
		delete(h.file.Gone, engine)
	case here || engine != h.paired && !slices.Contains(h.file.Ran, engine):
		return
	case !gone:
		if h.file.Gone == nil {
			h.file.Gone = map[string]time.Time{}
		}
		h.file.Gone[engine] = h.now()
	case engine != h.paired && h.uninstalledLocked(engine):
		h.file.Ran = slices.DeleteFunc(h.file.Ran, func(e string) bool { return e == engine })
		delete(h.file.Gone, engine)
	case h.file.Gone[engine] == since:
		return
	}
	if err := h.saveLocked(); err != nil {
		h.logf("warning: could not record the agents of this computer: %v", err)
	}
}

// uninstalledLocked says an engine's program has been gone for agentsForgetAfter.
func (h *agentHost) uninstalledLocked(engine string) bool {
	since, gone := h.file.Gone[engine]
	return gone && h.now().Sub(since) >= agentsForgetAfter
}

// claim marks an agent as starting; false when it is running or starting already,
// or failed too recently to be tried again.
func (h *agentHost) claim(f agentFound) bool {
	engine := f.engine
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.status[engine]
	soon := func() bool { return h.now().Sub(s.tried) < agentsRetryEvery && !(s.absent && len(f.cmd) > 0) }
	if h.stopped || s != nil && (s.state != agentFailed || s.back != nil || soon()) {
		return false
	}
	next := &agentStatus{state: agentStarting, tried: h.now(), setup: setupCerea}
	if s != nil {
		next.gone = s.gone
	}
	h.status[engine] = next
	h.starting.Add(1)
	return true
}

// run starts a claimed agent and records what became of it. Until ready is
// called it stays "starting", so that listings are not taken as whole while the
// machine does not have its sessions yet. Its caller then calls starting.Done.
func (h *agentHost) run(ctx context.Context, f agentFound) runningBackend {
	var (
		back            runningBackend
		version, detail string
		err             error
	)
	// Read before the start: a change during it is then seen by restartDue.
	outside := h.outsideNow()
	if len(f.cmd) == 0 {
		detail = agentName(f.engine) + " is not installed on this computer."
		err = errors.New("not installed")
	} else {
		back, version, detail, err = h.start(ctx, f)
	}
	// on their own setup only opencode is given galopin's skills
	skill := err == nil && (!f.userSetup || f.engine == engineOpencode) && h.hasSkill(f.engine, back)
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.status[f.engine]
	s.tried = h.now()
	s.version = version
	s.setup, s.outside = setupCerea, outside
	if f.userSetup {
		s.setup = setupOwn
	}
	if err != nil {
		if detail == "" {
			detail = agentName(f.engine) + " did not start. The galopin log on that computer says why."
		}
		if s.back != nil {
			s.gone = s.back // stopped before this start
		}
		s.state, s.detail, s.absent, s.back = agentFailed, detail, len(f.cmd) == 0, nil
		h.logf("warning: %s is not offered: %v", agentName(f.engine), err)
		return nil
	}
	s.detail, s.warning, s.back, s.gone, s.skill = detail, detail, back, nil, skill
	h.logf("%s started (backend %s %s)", agentName(f.engine), back.ID(), back.Version())
	return back
}

// ready says a started agent's sessions are the machine's now.
func (h *agentHost) ready(engine string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.status[engine].state = agentReady
	if !slices.Contains(h.file.Ran, engine) {
		h.file.Ran = append(h.file.Ran, engine)
		if err := h.saveLocked(); err != nil {
			h.logf("warning: could not record the agents of this computer: %v", err)
		}
	}
}

// offered says a backend is one to name in the hello: an agent the host knows is
// ready, or one it does not manage.
func (h *agentHost) offered(b backend.Backend) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.status {
		if s.back != nil && backend.Backend(s.back) == b {
			return s.state == agentReady
		}
		if s.gone != nil && backend.Backend(s.gone) == b {
			return false
		}
	}
	return true
}

// boot starts the first agent that will run, the chosen default before the
// others, and leaves the rest to startRest. nil when none starts. An agent is
// looked for only when its turn comes: the others' programs do not delay the
// default.
func (h *agentHost) boot(ctx context.Context) runningBackend { return h.bootFirst(ctx, false) }

// bootNow is boot without what takes long to start.
func (h *agentHost) bootNow(ctx context.Context) runningBackend { return h.bootFirst(ctx, true) }

func (h *agentHost) bootFirst(ctx context.Context, now bool) runningBackend {
	preferred := h.preferred()
	order := slices.Clone(agentOrder)
	slices.SortStableFunc(order, func(a, b string) int {
		switch preferred {
		case a:
			return -1
		case b:
			return 1
		}
		return 0
	})
	for _, engine := range order {
		f, ok := h.candidate(engine)
		if !ok || now && h.later != nil && h.later(engine) || !h.claim(f) {
			continue
		}
		b := h.run(ctx, f)
		if b != nil {
			h.ready(f.engine) // the machine is built over it before it serves anything
		}
		h.starting.Done()
		if b != nil {
			return b
		}
	}
	return nil
}

// waitFirst looks for an agent until one starts, or wait ends; it runs on run.
func (h *agentHost) waitFirst(wait, run context.Context) runningBackend {
	t := time.NewTicker(agentsLookEvery)
	defer t.Stop()
	// what bootNow left out is not kept waiting for the first tick
	if h.later != nil && slices.ContainsFunc(agentOrder, h.later) {
		if b := h.boot(run); b != nil {
			return b
		}
	}
	for {
		select {
		case <-wait.Done():
			return nil
		case <-t.C:
			if b := h.boot(run); b != nil {
				return b
			}
		}
	}
}

// pairedOnly is a host that looks for no other agent: the paired one is started
// as the run started it, wherever its program is.
func (h *agentHost) pairedOnly(start func(context.Context) (runningBackend, error)) {
	h.find = func(engine string) (agentFound, bool) {
		return agentFound{engine: engine, cmd: []string{engine}}, engine == h.paired
	}
	h.start = func(ctx context.Context, _ agentFound) (runningBackend, string, string, error) {
		b, err := start(ctx)
		if err != nil {
			return nil, "", "", err
		}
		return b, b.Version(), "", nil
	}
}

// startRest starts, in parallel and in the background, every agent found that is
// not running: none of them delays or breaks the one that runs already, or the
// caller. The group is done once these starts are.
func (h *agentHost) startRest(ctx context.Context) *sync.WaitGroup {
	batch := &sync.WaitGroup{}
	engines := agentOrder
	if !h.discovering {
		engines = []string{h.paired}
	}
	for _, engine := range engines {
		batch.Add(1)
		go func() {
			defer batch.Done()
			f, ok := h.candidate(engine)
			if !ok || !h.claim(f) {
				return
			}
			b := h.run(ctx, f)
			if b != nil {
				if h.attach != nil {
					h.attach(ctx, b)
				}
				h.ready(f.engine)
			}
			h.starting.Done()
			if b == nil {
				return
			}
			if h.changed != nil {
				h.changed()
			}
		}()
	}
	return batch
}

// restartAll marks every agent to be started again, and with now starts them
// again at once. One still starting is caught once it is ready.
func (h *agentHost) restartAll(ctx context.Context, now bool) {
	h.mu.Lock()
	for engine, s := range h.status {
		if engine != "" && s.state != agentFailed {
			s.restart, s.now = true, s.now || now
		}
	}
	h.mu.Unlock()
	h.restartDue(ctx)
}

// restartDue starts the restarts whose time has come. What an agent was started
// with is compared with what holds now, so that no change is missed: one made
// while it was starting, or while it was not offered.
func (h *agentHost) restartDue(ctx context.Context) {
	ownAllowed, outside := h.ownAllowed != nil && h.ownAllowed(), h.outsideNow()
	h.mu.Lock()
	var due, gained []string
	idle := map[string]backend.Backend{}
	for engine, s := range h.status {
		if s.back == nil || s.state == agentStarting || engine == "" {
			continue
		}
		wantOwn := ownAllowed && h.file.Setup[engine] == setupOwn
		// Something it runs with is no longer allowed or chosen: at once.
		lost := s.setup == setupOwn && !wantOwn || s.outside && !outside
		switch {
		case lost || s.restart && s.now:
			due = append(due, engine)
		case s.state != agentReady:
		case s.restart || !s.outside && outside:
			idle[engine] = s.back
		case s.setup != setupOwn && wantOwn:
			gained = append(gained, engine)
		}
	}
	h.mu.Unlock()
	// Asked outside the lock: a program is looked for, the machine's state read.
	for _, engine := range gained {
		if _, ok := h.ownSetupOf(engine); ok {
			b, _ := h.backendOf(engine)
			idle[engine] = b
		}
	}
	for engine, b := range idle {
		if h.busy == nil || !h.busy(b) {
			due = append(due, engine)
		}
	}
	for _, engine := range due {
		h.restart(ctx, engine)
	}
}

// restart stops a running agent and starts it again with what holds now.
func (h *agentHost) restart(ctx context.Context, engine string) {
	if old := h.markRestart(engine); old != nil {
		if h.changed != nil {
			go h.changed()
		}
		h.relaunch(ctx, engine, old)
	}
}

// markRestart makes a running agent "starting" for a restart and returns what to
// replace, nil when it has no process or is starting already. The old backend stays in the machine until
// the new one takes its place, so that no session of it is taken to be another
// agent's or gone.
func (h *agentHost) markRestart(engine string) runningBackend {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.status[engine]
	if h.stopped || s == nil || s.state == agentStarting || s.back == nil || h.start == nil {
		return nil
	}
	s.state, s.restart, s.now = agentStarting, false, false
	h.starting.Add(1)
	return s.back
}

// relaunch replaces a backend markRestart returned, in the background.
func (h *agentHost) relaunch(ctx context.Context, engine string, old runningBackend) {
	go func() {
		if h.retire != nil {
			h.retire(ctx, old)
		}
		if err := old.Stop(); err != nil {
			h.logf("stopping %s: %v", old.ID(), err)
		}
		f, _ := h.candidate(engine)
		if b := h.run(ctx, f); b != nil {
			if h.attach != nil {
				h.attach(ctx, b)
			}
			h.ready(engine)
		}
		h.starting.Done()
		if h.changed != nil {
			h.changed()
		}
	}()
}

// setupRefusal is why engine cannot be put on a setup, "" when it can.
func (h *agentHost) setupRefusal(engine, setup string) string {
	h.mu.Lock()
	s, discovering := h.status[engine], h.discovering
	h.mu.Unlock()
	switch {
	case setup != setupCerea && setup != setupOwn:
		return "the setup is \"cerea\" or \"own\""
	case s == nil:
		return "that agent is not on this computer"
	case setup == setupCerea:
		return ""
	case !discovering || h.ownAllowed == nil || !h.ownAllowed():
		return "Only Cerea's settings are available here: the computer was paired with \"Force Pystino models\" on, or your administrator allows only Pystino's models."
	}
	if _, ok := h.ownSetupOf(engine); !ok {
		return agentName(engine) + " is not installed on this computer for your own use."
	}
	return ""
}

// changeSetup records engine's setup. then, when not nil, restarts it; the
// agent is "starting" from this call on.
func (h *agentHost) changeSetup(ctx context.Context, engine, setup string) (then func(), err error) {
	h.mu.Lock()
	if h.file.Setup == nil {
		h.file.Setup = map[string]string{}
	}
	before, had := h.file.Setup[engine]
	h.file.Setup[engine] = setup
	if err := h.saveLocked(); err != nil {
		h.file.Setup[engine] = before
		if !had {
			delete(h.file.Setup, engine)
		}
		h.mu.Unlock()
		return nil, err
	}
	s := h.status[engine]
	same := s.setup == setup && s.state == agentReady
	if s.state == agentFailed {
		s.tried = time.Time{} // tried again at once
		same = false
	}
	h.mu.Unlock()
	if same {
		return nil, nil
	}
	if old := h.markRestart(engine); old != nil {
		return func() {
			if h.changed != nil {
				h.changed()
			}
			h.relaunch(ctx, engine, old)
		}, nil
	}
	return func() { h.startRest(ctx) }, nil
}

// backendOf is a ready agent's backend, nil when it is not ready; starting says
// it is on its way.
func (h *agentHost) backendOf(engine string) (b runningBackend, starting bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.status[engine]
	if s == nil {
		return nil, false
	}
	if s.state != agentReady {
		return nil, s.state == agentStarting
	}
	return s.back, false
}

// ownSetup says a backend runs an agent on the user's own setup.
func (h *agentHost) ownSetup(b backend.Backend) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.status {
		if s.back != nil && backend.Backend(s.back) == b {
			return s.setup == setupOwn
		}
	}
	return false
}

// restarting says an agent's backend is about to be, or is being, replaced.
func (h *agentHost) restarting(b backend.Backend) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.status {
		if s.back != nil && backend.Backend(s.back) == b {
			return s.restart || s.state == agentStarting
		}
	}
	return false
}

// checkHealth takes an agent that keeps dying out of what is offered, and puts
// it back once it stays up. Its own supervisor goes on retrying it meanwhile.
func (h *agentHost) checkHealth() {
	h.mu.Lock()
	changed := false
	for engine, s := range h.status {
		u, ok := s.back.(interface{ Unstable() bool })
		if !ok {
			continue
		}
		switch unstable := u.Unstable(); {
		case unstable && s.state == agentReady:
			s.state, s.detail, changed = agentFailed, agentName(engine)+" keeps stopping. The galopin log on that computer says why.", true
			h.logf("warning: %s keeps stopping: not offered until it stays up", agentName(engine))
		case !unstable && s.state == agentFailed:
			s.state, s.detail, changed = agentReady, s.warning, true
			h.logf("%s stays up again", agentName(engine))
		}
	}
	h.mu.Unlock()
	if changed && h.changed != nil {
		h.changed()
	}
}

// watch looks every minute: a new install is started, a failed one is tried
// again, and one that keeps dying is noticed.
func (h *agentHost) watch(ctx context.Context) {
	t := time.NewTicker(agentsLookEvery)
	defer t.Stop()
	due := time.NewTicker(restartPoll)
	defer due.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-due.C:
			h.restartDue(ctx)
		case <-t.C:
			h.checkHealth()
			h.startRest(ctx)
		}
	}
}

// stop stops every agent, once the starts under way have ended (their context is
// cancelled by then).
func (h *agentHost) stop() {
	h.mu.Lock()
	h.stopped = true
	h.mu.Unlock()
	h.starting.Wait()
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.status {
		if s.back != nil {
			if err := s.back.Stop(); err != nil {
				h.logf("stopping %s: %v", s.back.ID(), err)
			}
		}
	}
}

// missing says an agent that may hold sessions is not running, so a listing of
// the running ones is not the whole of them.
func (h *agentHost) missing() bool { return len(h.missingEngines()) > 0 }

// missingEngines is the agents whose sessions the machine may not have: those
// still starting, and, of the pairing's and (where others are looked for) those
// that have run here, the ones not ready and not uninstalled.
func (h *agentHost) missingEngines() map[string]bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.missingEnginesLocked()
}

func (h *agentHost) missingEnginesLocked() map[string]bool {
	out := map[string]bool{}
	// One still starting: its sessions are not the machine's yet.
	for engine, s := range h.status {
		if s.state == agentStarting {
			out[engine] = true
		}
	}
	may := []string{h.paired}
	if h.discovering {
		may = append(may, h.file.Ran...)
	}
	for _, engine := range may {
		if engine == "" || h.uninstalledLocked(engine) {
			continue
		}
		if s := h.status[engine]; s == nil && h.discovering || s != nil && s.state != agentReady {
			out[engine] = true
		}
	}
	return out
}

// setDefault persists the user's choice; false for an agent that is not ready.
func (h *agentHost) setDefault(engine string) (bool, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if s := h.status[engine]; s == nil || s.state != agentReady {
		return false, nil
	}
	before := h.file.Default
	h.file.Default = engine
	if err := h.saveLocked(); err != nil {
		h.file.Default = before
		return true, err
	}
	return true, nil
}

// agentInfo is one row of agents.list (PROTOCOL.md §6).
type agentInfo struct {
	Engine  string `json:"engine"`
	Name    string `json:"name"`
	Backend string `json:"backend,omitempty"`
	Version string `json:"version,omitempty"`
	Default bool   `json:"default"`
	State   string `json:"state"`
	Detail  string `json:"detail,omitempty"`
	Skill   bool   `json:"skill"`
	// Setup is whose settings it runs on, "cerea" or "own"; CanChangeSetup says
	// the other is available.
	Setup          string `json:"setup"`
	CanChangeSetup bool   `json:"canChangeSetup"`
	// Tools is Cerea's entry in the agent's own settings, null where there can be
	// none (see agents_tools.go).
	Tools *string `json:"tools"`
}

// listed says engine is one agents.list names.
func (h *agentHost) listed(engine string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.status[engine] != nil
}

// list is the agents found, in agentOrder. def is the engine of the backend that
// is the default now. One that listings wait for and that has not been looked at
// yet is "starting".
func (h *agentHost) list(def string) []agentInfo {
	// Looked for outside the lock: a program may have to be asked what it is.
	can := map[string]bool{}
	for _, engine := range agentOrder {
		if h.discovering {
			_, can[engine] = h.ownSetupOf(engine)
		}
	}
	tools := map[string]*string{}
	for _, engine := range agentOrder {
		if state := userToolsState(engine); state != "" {
			tools[engine] = &state
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []agentInfo{}
	missing := h.missingEnginesLocked()
	for _, engine := range agentOrder {
		s := h.status[engine]
		if s == nil {
			// One with a date in Gone was looked for and is not there.
			if _, gone := h.file.Gone[engine]; missing[engine] && !gone {
				out = append(out, agentInfo{Engine: engine, Name: agentName(engine), State: agentStarting, Default: engine == def, Setup: setupCerea})
			}
			continue
		}
		info := agentInfo{Engine: engine, Name: agentName(engine), Version: s.version, State: s.state, Detail: s.detail, Default: engine == def, Skill: s.skill, Setup: s.setup, CanChangeSetup: can[engine], Tools: tools[engine]}
		if info.Setup == "" {
			info.Setup = setupCerea
		}
		if s.back != nil {
			info.Backend = s.back.ID()
		}
		out = append(out, info)
	}
	return out
}
