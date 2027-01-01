package main

// The agents this galopin runs (ADR 0180). Every session belongs to one of
// them: an op or a tool call about a session goes to the backend that owns it,
// never to "the machine's engine". Ownership is what the materializer learned
// from the listing, creation or event that named the session.

import (
	"slices"
	"sync"

	"galopin/internal/backend"
)

// engineSet is the running backends, the default first.
type engineSet struct {
	mu   sync.RWMutex
	list []backend.Backend
}

// enginesOf is a set of the given backends, the first one the default; nils are
// skipped (a connectors-only machine has none).
func enginesOf(backs ...backend.Backend) *engineSet {
	e := &engineSet{}
	for _, b := range backs {
		if b != nil {
			e.list = append(e.list, b)
		}
	}
	return e
}

// add puts a backend that became ready into the set, in the place of an earlier
// one of the same id (an agent started again).
func (e *engineSet) add(b backend.Backend, rank func(backend.Backend) int) {
	id := b.ID()
	e.mu.Lock()
	e.list = append(slices.DeleteFunc(e.list, func(o backend.Backend) bool { return o.ID() == id }), b)
	e.mu.Unlock()
	e.arrange(rank)
}

// arrange orders the set by rank, so that the default stays first.
func (e *engineSet) arrange(rank func(backend.Backend) int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	slices.SortStableFunc(e.list, func(a, b backend.Backend) int { return rank(a) - rank(b) })
}

// backs is every running backend, the default first.
func (mc *machine) backs() []backend.Backend {
	if mc.engines == nil {
		return nil
	}
	mc.engines.mu.RLock()
	defer mc.engines.mu.RUnlock()
	return slices.Clone(mc.engines.list)
}

// defaultBack is the default agent's backend, nil on a machine with none.
func (mc *machine) defaultBack() backend.Backend {
	if l := mc.backs(); len(l) > 0 {
		return l[0]
	}
	return nil
}

// backByID is the running backend with this id.
func (mc *machine) backByID(id string) (backend.Backend, bool) {
	for _, b := range mc.backs() {
		if b.ID() == id {
			return b, true
		}
	}
	return nil, false
}

// backFor is the backend that owns a session; the default's for one nothing
// has named.
func (mc *machine) backFor(sessionID string) backend.Backend {
	if mc.mat != nil {
		if b, ok := mc.backByID(mc.mat.Source(sessionID)); ok {
			return b
		}
	}
	return mc.defaultBack()
}
