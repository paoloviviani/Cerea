package opencode

import (
	"context"
	"net/http"
	"net/url"
	"sync"
	"time"

	"galopin/internal/backend"
)

// opencode's background commands (the shell tool's `background: true`, and a
// foreground command it moved there itself): `experimental.job.updated` and
// GET /api/experimental/job, verified against 2.6.0. Subagent jobs are left to
// the session tree, which already shows their turns.

// defaultBackgroundLimit is how long a command is waited for. An older one
// counts as persistent, so a forgotten server does not hold a session for ever.
const defaultBackgroundLimit = 6 * time.Hour

type shellJob struct {
	sessionID  string
	started    time.Time
	persistent bool
}

type jobState struct {
	mu   sync.Mutex
	jobs map[string]shellJob
	// dirs and sent are per session: its directory, and the counts last
	// forwarded (absent for none).
	dirs map[string]string
	sent map[string]backend.BackgroundWork
	// timer runs only while an ordinary command does, for the oldest of them.
	timer      *time.Timer
	listFailed bool
	// since is when the current opencode process was spawned, in Unix ms.
	// opencode persists its jobs and goes on listing an earlier process's as
	// running, so a listed job that started before it is not one of this
	// process's, unless an event of this process has named it (events are not
	// replayed, so one is good whatever its time: the clock may step back).
	since int64
	// listed is the since of the last list read. The first list of a process
	// trusts no earlier event: one could be the old process's, read late.
	listed int64
}

// spawning is called before every launch of opencode, so that no job of the
// new process is earlier than the mark, short of the clock stepping back.
// Same machine, same wall clock as opencode's time.started, both cut to whole
// milliseconds.
func (b *Backend) spawning() {
	b.jobs.mu.Lock()
	b.jobs.since = b.now().UnixMilli()
	b.jobs.mu.Unlock()
}

func (b *Backend) backgroundLimit() time.Duration {
	if b.cfg.BackgroundLimit > 0 {
		return b.cfg.BackgroundLimit
	}
	return defaultBackgroundLimit
}

func (b *Backend) now() time.Time {
	if b.cfg.Now != nil {
		return b.cfg.Now()
	}
	return time.Now()
}

// backgroundMarker is what travels the event stream for a session whose counts
// may have changed. Its counts are filled in by forwardBackground, so that
// markers from the stream and from the timer cannot overtake one another.
func backgroundMarker(dir, sessionID string) backend.BackendEvent {
	return backend.BackendEvent{WorkspaceDir: dir, SessionID: sessionID, Event: backend.Event{Kind: backend.EventBackground}}
}

// forwardBackground gives a marker the counts as they stand, and drops it when
// they are what was last forwarded.
func (b *Backend) forwardBackground(ev *backend.BackendEvent) bool {
	j := &b.jobs
	j.mu.Lock()
	defer j.mu.Unlock()
	now := b.countLocked(ev.SessionID)
	if now == j.sent[ev.SessionID] {
		return false
	}
	ev.Event.Background = now
	if ev.WorkspaceDir == "" {
		ev.WorkspaceDir = j.dirs[ev.SessionID]
	}
	if now == (backend.BackgroundWork{}) {
		delete(j.sent, ev.SessionID)
		delete(j.dirs, ev.SessionID)
	} else {
		j.sent[ev.SessionID] = now
	}
	return true
}

func (b *Backend) countLocked(sessionID string) backend.BackgroundWork {
	var c backend.BackgroundWork
	now := b.now()
	for _, job := range b.jobs.jobs {
		if job.sessionID != sessionID {
			continue
		}
		if b.ordinary(job, now) {
			c.Running++
		} else {
			c.Persistent++
		}
	}
	return c
}

// ordinary: a command that is still waited for.
func (b *Backend) ordinary(job shellJob, now time.Time) bool {
	return !job.persistent && now.Sub(job.started) < b.backgroundLimit()
}

// noteJobLocked applies one job record and reports the session it changed.
func (b *Backend) noteJobLocked(info map[string]any, dir string) string {
	id, sid := getStr(info, "id"), getStr(info, "sessionID")
	if id == "" || sid == "" || getStr(info, "kind") != "shell" {
		return ""
	}
	j := &b.jobs
	ms := int64(getFloat(getMap(info, "time"), "started"))
	if dir != "" {
		j.dirs[sid] = dir
	}
	if getStr(info, "status") != "running" {
		delete(j.jobs, id)
		return sid
	}
	persistent, _ := info["persistent"].(bool)
	started := b.now()
	if ms > 0 {
		started = time.UnixMilli(ms)
	}
	j.jobs[id] = shellJob{sessionID: sid, started: started, persistent: persistent}
	return sid
}

// armLocked sets the timer for the next command to stop being waited for, and
// stops it when there is none.
func (b *Backend) armLocked() {
	j := &b.jobs
	if j.timer != nil {
		j.timer.Stop()
		j.timer = nil
	}
	now := b.now()
	var next time.Duration
	for _, job := range j.jobs {
		if !b.ordinary(job, now) {
			continue
		}
		if left := job.started.Add(b.backgroundLimit()).Sub(now); next == 0 || left < next {
			next = left
		}
	}
	if next > 0 {
		j.timer = time.AfterFunc(next, b.ageJobs)
	}
}

// ageJobs announces the commands that have just stopped being waited for.
func (b *Backend) ageJobs() {
	j := &b.jobs
	j.mu.Lock()
	b.armLocked()
	sids := make([]string, 0, len(j.sent))
	for sid := range j.sent {
		sids = append(sids, sid)
	}
	j.mu.Unlock()
	b.injectBackground(sids)
}

// injectBackground puts markers into the stream from outside it.
func (b *Backend) injectBackground(sids []string) {
	b.injectMu.Lock()
	ch := b.injectCh
	b.injectMu.Unlock()
	lifecycle, ok := b.lifecycleContext()
	if ch == nil {
		return
	}
	if !ok {
		lifecycle = context.Background()
	}
	for _, sid := range sids {
		select {
		case ch <- backgroundMarker("", sid):
		case <-lifecycle.Done():
			return
		}
	}
}

// jobEvent takes one experimental.job.updated record from the stream.
func (b *Backend) jobEvent(info map[string]any, dir string, out chan<- backend.BackendEvent) {
	b.jobs.mu.Lock()
	sid := b.noteJobLocked(info, dir)
	if sid != "" {
		b.armLocked()
	}
	b.jobs.mu.Unlock()
	if sid != "" {
		out <- backgroundMarker(dir, sid)
	}
}

// reconcileJobs replaces what is known with opencode's own list of active jobs.
// It runs on the stream's goroutine before the first line is read: events that
// happen meanwhile wait in the stream and are applied after, so a command that
// ends while the list is in flight does not come back.
func (b *Backend) reconcileJobs(ctx context.Context, out chan<- backend.BackendEvent) {
	var list []any
	err := b.doData(ctx, http.MethodGet, "/api/experimental/job", nil, &list)
	j := &b.jobs
	j.mu.Lock()
	if err != nil {
		if !j.listFailed {
			j.listFailed = true
			b.cfg.Logf("opencode: could not list background commands: %v", err)
		}
		j.mu.Unlock()
		return
	}
	changed := map[string]bool{}
	known := map[string]bool{}
	for id, job := range j.jobs {
		changed[job.sessionID], known[id] = true, j.listed == j.since
		delete(j.jobs, id)
	}
	j.listed = j.since
	for _, info := range asMaps(list) {
		ms := int64(getFloat(getMap(info, "time"), "started"))
		if ms > 0 && ms < j.since && !known[getStr(info, "id")] {
			continue
		}
		if sid := b.noteJobLocked(info, j.dirs[getStr(info, "sessionID")]); sid != "" {
			changed[sid] = true
		}
	}
	b.armLocked()
	j.mu.Unlock()
	for sid := range changed {
		dir := b.sessionDir(ctx, sid)
		out <- backgroundMarker(dir, sid)
	}
}

// forgetJobs drops the commands of one session, or of all of them (sessionID
// ""), and returns the sessions to announce.
func (b *Backend) forgetJobs(sessionID string) []string {
	j := &b.jobs
	j.mu.Lock()
	defer j.mu.Unlock()
	changed := map[string]bool{}
	for id, job := range j.jobs {
		if sessionID == "" || job.sessionID == sessionID {
			changed[job.sessionID] = true
			delete(j.jobs, id)
		}
	}
	b.armLocked()
	sids := make([]string, 0, len(changed))
	for sid := range changed {
		sids = append(sids, sid)
	}
	return sids
}

// StopBackground implements backend.BackgroundStopper.
func (b *Backend) StopBackground(ctx context.Context, sessionIDs []string) ([]string, error) {
	want := map[string]bool{}
	for _, id := range sessionIDs {
		want[id] = true
	}
	ids := map[string][]string{}
	b.jobs.mu.Lock()
	now := b.now()
	for id, job := range b.jobs.jobs {
		if want[job.sessionID] && b.ordinary(job, now) {
			ids[job.sessionID] = append(ids[job.sessionID], id)
		}
	}
	b.jobs.mu.Unlock()
	var had []string
	var firstErr error
	// in the order asked for
	for _, sid := range sessionIDs {
		cancelled := false
		for _, id := range ids[sid] {
			err := b.doJSON(ctx, http.MethodPost, "/api/experimental/job/"+url.PathEscape(id)+"/cancel", nil, nil)
			switch {
			case err == nil:
				cancelled = true
			case !notFound(err) && firstErr == nil:
				firstErr = err
			}
		}
		if cancelled {
			had = append(had, sid)
		}
		delete(ids, sid)
	}
	return had, firstErr
}

var _ backend.BackgroundStopper = (*Backend)(nil)
