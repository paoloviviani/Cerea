package main

// The user's own models in Vibe, for a computer that keeps Vibe's own providers: those on their
// Mistral account, and those of the other providers in their own Vibe config, as opencode
// takes them from the user's opencode config.
//
// The Mistral ones are the list Mistral gives Vibe for their plan
// (its model catalog), written into galopin's Vibe config under names that say so. Vibe's own
// use of the catalog stays off (enable_model_catalog), because it would list a model under its
// plain name, which a gateway model may have, and with nothing saying who is billed.
//
// Of the user's Vibe config only [[providers]] and [[models]] are taken. A provider's key stays
// where it is: Vibe gets a command that reads it (engines/vibe/own_key.py).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// vibeMistralAPIBase is where the list is asked for. A variable for tests.
var vibeMistralAPIBase = "https://api.mistral.ai/v1"

const (
	vibeOwnModelsTimeout = 25 * time.Second
	// vibeOwnModelsEvery is how often a running galopin asks again, so that a change of plan
	// or a new model shows up by itself.
	vibeOwnModelsEvery = 30 * time.Minute
	vibeOwnDisplayMark = " (your Mistral account)"
	// vibeOwnModelsFile keeps the last Mistral list read, in the Vibe home.
	vibeOwnModelsFile = "galopin-own-models.json"
)

// vibeOwnList is what the account offers.
type vibeOwnList struct {
	models []vibeMistralModel
	locked []string // offered on a higher plan only
	cached bool     // Mistral did not answer: this is Vibe's saved copy
	err    error    // the list could not be read: models is the last one, or the usual one
	last   bool     // with err: models is the last one read here

	mistral   bool            // there is a Mistral sign-in; the fields above mean nothing without one
	providers string          // [[providers]] tables of the user's own Vibe config
	user      []vibeUserModel // the models of those
	skipped   []string        // what was left out of them, and why
}

// vibeUserModel is a model of the user's own Vibe config.
type vibeUserModel struct {
	Name, Alias string
	TOML        string // its [[models]] table
	Levels      []string
}

// has says whether id is one of these models.
func (l vibeOwnList) has(id string) bool {
	return l.mistral && slices.ContainsFunc(l.models, func(m vibeMistralModel) bool { return m.Alias == id }) ||
		slices.ContainsFunc(l.user, func(m vibeUserModel) bool { return m.Alias == id })
}

// beside is the list next to the gateway's models, whose ids always stay theirs: an own model
// with a gateway model's id becomes "own-account-<id>" (Vibe refuses duplicates), and one that
// still has a gateway model's id is left out.
func (l vibeOwnList) beside(gateway []string) vibeOwnList {
	taken := map[string]bool{}
	for _, id := range gateway {
		taken[id] = true
	}
	models, user := l.models, l.user
	l.models, l.user = nil, nil
	for _, m := range models {
		if taken[m.Alias] && !strings.HasPrefix(m.Alias, vibeOwnAliasPrefix) {
			m.Alias = vibeOwnAliasPrefix + m.Alias
		}
		if !taken[m.Alias] {
			taken[m.Alias] = true
			l.models = append(l.models, m)
		}
	}
	for _, m := range user {
		if was, is := "\nalias = "+strconv.Quote(m.Alias)+"\n", "\nalias = "+strconv.Quote(vibeOwnAliasPrefix+m.Alias)+"\n"; taken[m.Alias] && strings.Contains(m.TOML, was) {
			m.TOML, m.Alias = strings.Replace(m.TOML, was, is, 1), vibeOwnAliasPrefix+m.Alias
		}
		if !taken[m.Alias] {
			taken[m.Alias] = true
			l.user = append(l.user, m)
		}
	}
	return l
}

// notes are the lines for the log.
func (l vibeOwnList) notes() []string {
	var out []string
	if l.mistral {
		out = append(out, l.note())
	}
	if len(l.user) > 0 {
		ids := make([]string, len(l.user))
		for i, m := range l.user {
			ids[i] = m.Alias
		}
		out = append(out, "models of the providers in your own Vibe config: "+strings.Join(ids, ", "))
	}
	for _, s := range l.skipped {
		out = append(out, "left out of the providers in your own Vibe config: "+s)
	}
	return out
}

// note is the Mistral list in a line.
func (l vibeOwnList) note() string {
	names := make([]string, len(l.models))
	for i, m := range l.models {
		names[i] = m.Name
	}
	s := "models on your Mistral account: " + strings.Join(names, ", ")
	if len(names) == 0 {
		s = "Mistral lists no model for your account"
	}
	switch {
	case l.err != nil && l.last:
		return fmt.Sprintf("could not read the list of models on your Mistral account (%v), so the last one is used: %s", l.err, strings.Join(names, ", "))
	case l.err != nil:
		return fmt.Sprintf("could not read the list of models on your Mistral account (%v), so the usual ones are listed, whether or not your plan has them: %s", l.err, strings.Join(names, ", "))
	case l.cached:
		s += " (the last list saved here: Mistral did not answer)"
	}
	if len(l.locked) > 0 {
		s += "; on a higher plan only: " + strings.Join(l.locked, ", ")
	}
	return s
}

// findVibeOwnModels asks for the models, Mistral's with the sign-in s found. python has Vibe's packages, home
// is the VIBE_HOME whose cache is used, env the environment Vibe will have there. A variable so
// that tests never use a developer's account.
var findVibeOwnModels = lookForVibeOwnModels

func lookForVibeOwnModels(python, home string, s vibeSignIn, env []string) vibeOwnList {
	list, err := askVibeOwnModels(python, home, s, env)
	if err != nil {
		list = vibeOwnList{err: err}
		if _, e := os.Stat(filepath.Join(userVibeHome(), "config.toml")); e == nil {
			list.skipped = []string{"all of them: " + err.Error()}
		}
	}
	list.mistral = s.ok
	path := filepath.Join(home, vibeOwnModelsFile)
	switch {
	case !s.ok: // the next sign-in can be another account's
		_ = os.Remove(path)
	case list.err == nil:
		if b, err := json.Marshal(list.models); err == nil {
			if err := writeFileAtomic(path, b, 0o600); err != nil {
				logf("warning: keeping the list of your Mistral models: %v", err)
			}
		}
	default:
		if b, err := os.ReadFile(path); err == nil && json.Unmarshal(b, &list.models) == nil && len(list.models) > 0 {
			list.last = true
		} else {
			list.models = vibeUsualMistralModels
		}
	}
	return list
}

func askVibeOwnModels(python, home string, s vibeSignIn, env []string) (vibeOwnList, error) {
	if python == "" {
		return vibeOwnList{}, errors.New("Vibe is not installed")
	}
	body, err := engineFS.ReadFile("engines/vibe/list_own_models.py")
	if err != nil {
		return vibeOwnList{}, err
	}
	key, err := engineFS.ReadFile("engines/vibe/own_key.py")
	if err != nil {
		return vibeOwnList{}, err
	}
	keyPath, err := filepath.Abs(filepath.Join(home, "own_key.py"))
	if err != nil {
		return vibeOwnList{}, err
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return vibeOwnList{}, err
	}
	if err := writeFileAtomic(keyPath, key, 0o600); err != nil {
		return vibeOwnList{}, err
	}
	if env, err = s.env(home, env); err != nil {
		return vibeOwnList{}, err
	}
	base := ""
	if s.ok {
		base = vibeMistralAPIBase
	}
	// a guess Vibe saved earlier would hide a newer account sign-in
	removeInferredVibeAuth(home, logf)
	ctx, cancel := context.WithTimeout(context.Background(), vibeOwnModelsTimeout)
	defer cancel()
	// -P: nothing is imported from the current folder (-I would drop PYTHONPATH, which names
	// the sign-in store on a computer without a keyring)
	cmd := exec.CommandContext(ctx, python, "-P", "-c", string(body), base, userVibeHome(), keyPath, vibeProviderName)
	cmd.Env, cmd.Dir = env, home
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return vibeOwnList{}, errors.New("no answer in time")
	}
	if err != nil {
		return vibeOwnList{}, errors.New("Vibe could not ask for it")
	}
	return parseVibeOwnModels(out)
}

// parseVibeOwnModels reads the last line list_own_models.py printed.
func parseVibeOwnModels(out []byte) (vibeOwnList, error) {
	var list vibeOwnList
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	var got struct {
		Error  string
		Cached bool
		Locked []string
		Models []struct {
			ID, Label, Thinking string
			Aliases, Levels     []string
			Context, Threshold  int
			Images              bool
			Temperature         *float64
		}
		User struct {
			Providers string
			Models    []struct {
				ID, Alias, TOML string
				Levels          []string
			}
			Skipped []string
		}
	}
	if json.Unmarshal([]byte(lines[len(lines)-1]), &got) != nil {
		return vibeOwnList{}, errors.New("Vibe's answer was not understood")
	}
	list.providers, list.skipped = got.User.Providers, got.User.Skipped
	for _, m := range got.User.Models {
		list.user = append(list.user, vibeUserModel{Name: m.ID, Alias: m.Alias, TOML: m.TOML, Levels: m.Levels})
	}
	switch got.Error {
	case "":
	case "sign-in":
		list.err = errors.New("the Mistral sign-in does not work: it may have expired")
	default:
		list.err = errors.New("Mistral did not give it")
	}
	list.locked, list.cached = got.Locked, got.Cached
	taken := map[string]bool{}
	for _, m := range got.Models {
		alias := vibeOwnAlias(append([]string{m.ID}, m.Aliases...))
		if alias == "" || taken[alias] {
			alias = vibeOwnAliasPrefix + m.ID
		}
		if taken[alias] {
			continue
		}
		taken[alias] = true
		temperature := ""
		if m.Temperature != nil {
			temperature = strconv.FormatFloat(*m.Temperature, 'f', -1, 64)
		}
		list.models = append(list.models, vibeMistralModel{
			Name: m.ID, Alias: alias, Display: m.Label + vibeOwnDisplayMark,
			Context: m.Context, Threshold: m.Threshold, Levels: m.Levels, Thinking: m.Thinking,
			Images: m.Images, Temperature: temperature,
		})
	}
	return list, nil
}

// vibeOwnAlias is the id one of the usual models already has in Cerea, so that a session on it
// keeps its model; "" for any other. names are a model's id and its other names at Mistral.
func vibeOwnAlias(names []string) string {
	for _, m := range vibeUsualMistralModels {
		if slices.Contains(names, m.Name) || slices.Contains(names, strings.TrimPrefix(m.Alias, vibeOwnAliasPrefix)) {
			return m.Alias
		}
	}
	return ""
}

// userVibeHome is the home of the user's own Vibe.
func userVibeHome() string {
	user, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	home := os.Getenv("VIBE_HOME")
	switch {
	case home == "":
		home = filepath.Join(user, ".vibe")
	case home == "~" || strings.HasPrefix(home, "~/"):
		home = filepath.Join(user, home[1:])
	}
	return home
}

// sessionVibeOwnModels is the list for the supervised Vibe with this home.
func sessionVibeOwnModels(home string, s vibeSignIn) vibeOwnList {
	return findVibeOwnModels(vibePython(vibeBin()), home, s, vibeEnv(home, os.Environ()))
}

// refreshVibeOwnModelsLoop keeps the list current while galopin runs. Vibe reads its config
// again when the file changes. A Vibe that started without a Mistral sign-in does not see a
// later one, so that waits for a restart.
func refreshVibeOwnModelsLoop(ctx context.Context, home string, every time.Duration, refresh func(context.Context) error) {
	signedIn := sessionVibeSignIn(home).ok
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		// a keyring that is locked for now is no reason to take the models away
		if sessionVibeSignIn(home).ok != signedIn {
			continue
		}
		if err := refresh(ctx); err != nil && ctx.Err() == nil {
			logf("warning: model refresh skipped: %v", err)
		}
	}
}
