package main

// The agents' model lists, read again at their source while galopin runs: no
// agent is restarted and no turn is interrupted (PROTOCOL.md §6 backend.models).
// opencode watches its config file, Vibe and goose read theirs when a model is
// set, so writing the file is enough under Cerea's settings. On the user's own
// the agent is asked (backend.ModelRefresher).

import (
	"context"
	"errors"
	"sync"
	"time"

	"galopin/internal/backend"
)

// modelsFresh is how old a list may be before asking for it reads it again;
// modelsWait is how long that may hold up the answer, which then is the list as
// it was. Variables for tests.
var (
	modelsFresh = time.Minute
	modelsWait  = 3 * time.Second
)

// modelsReadTimeout bounds one reading, which goes on after modelsWait.
const modelsReadTimeout = 45 * time.Second

// modelReads runs at most one reading per agent at a time.
type modelReads struct {
	mu sync.Mutex
	of map[string]*modelRead // by backend id
}

type modelRead struct {
	started time.Time
	asked   bool
	done    chan struct{}
	err     error // once done is closed
}

// begin is the reading to wait for: the one running, else a new one; nil when the
// last is recent enough. One the user asked for never makes do with one that was
// not, as that one may have left things out.
func (r *modelReads) begin(id string, asked bool, read func() error) *modelRead {
	r.mu.Lock()
	defer r.mu.Unlock()
	last := r.of[id]
	if last != nil {
		select {
		case <-last.done:
			if !asked && time.Since(last.started) < modelsFresh {
				return nil
			}
		default:
			if last.asked || !asked {
				return last
			}
		}
	}
	now := &modelRead{started: time.Now(), asked: asked, done: make(chan struct{})}
	if r.of == nil {
		r.of = map[string]*modelRead{}
	}
	r.of[id] = now
	go func() {
		if last != nil {
			<-last.done
		}
		now.err = read()
		close(now.done)
	}()
	return now
}

// refreshModels reads the models of an agent again. Unasked, only when the last
// reading is not recent, and no longer than modelsWait; what fails is logged.
func (mc *machine) refreshModels(ctx context.Context, back backend.Backend, dir string, asked bool) error {
	if mc.agents == nil || mc.agents.models == nil {
		return nil
	}
	engine, own := mc.engineOf(back), mc.agents.ownSetup(back)
	read := mc.modelReads.begin(back.ID(), asked, func() error {
		rctx, cancel := context.WithTimeout(mc.runCtx(), modelsReadTimeout)
		defer cancel()
		err := mc.agents.models(rctx, engine, own, asked)
		if r, ok := back.(backend.ModelRefresher); ok && err == nil {
			err = r.RefreshModels(rctx, dir, asked)
		}
		if err != nil {
			logf("warning: %s's models were not read again: %v", agentName(engine), err)
		}
		return err
	})
	if read == nil {
		return nil
	}
	if !asked {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, modelsWait)
		defer cancel()
	}
	select {
	case <-read.done:
		if asked {
			return read.err
		}
		return nil
	case <-ctx.Done():
		if asked {
			return ctx.Err()
		}
		return nil
	}
}

// refreshModels writes the gateway's models into the config galopin keeps for an
// agent. Unasked, a config whose models did not change is left alone. On the
// user's own setup only opencode is offered them.
func (s *agentStarter) refreshModels(ctx context.Context, engine string, own, asked bool) error {
	creds := s.creds
	if own && engine != engineOpencode {
		return nil
	}
	paired := engine == engineOpencode && engine == s.paired
	if s.opts.noRefreshModels || s.opts.noShim || paired && (creds.OpencodeConfig == "" || s.opts.opencodeConfig != creds.OpencodeConfig) {
		if asked && !own {
			return errors.New("galopin was started with options that keep its model list as it is")
		}
		return nil
	}
	var err error
	switch engine {
	case engineOpencode:
		if !paired {
			var models []gatewayModel
			if models, err = discoverModels(ctx, &creds, s.sh.Token); err == nil {
				err = writeAgentOpencodeConfig(agentOpencodeConfigFor(s.credsPath), &creds, models, s.pol)
			}
		} else {
			_, err = refreshModels(ctx, &creds, s.sh.Token)
		}
	case engineGoose:
		_, err = refreshGooseConfigIf(ctx, &creds, s.credsPath, s.sh.Token, asked)
	case engineVibe:
		_, err = refreshVibeConfigIf(ctx, &creds, s.credsPath, s.sh.Token, asked || s.pol.OwnPaired())
	case engineClaude:
		err = s.writeClaudeModels(ctx, asked)
	}
	return err
}
