package acp

import (
	"errors"
	"strings"
	"testing"
)

// An engine's ErrorHint rewrites an agent's error text the person sees, and leaves the
// rest alone.
func TestErrorHintRewritesOnlyWhatTheEngineRecognises(t *testing.T) {
	hint := func(m string) string {
		if strings.Contains(m, "Missing API key") {
			return "run the sign-in"
		}
		return ""
	}
	b := New(Config{ErrorHint: hint})
	if got := b.hint("Missing API key for mistral provider."); got != "run the sign-in" {
		t.Errorf("hint = %q", got)
	}
	if got := b.hint("something else"); got != "something else" {
		t.Errorf("hint = %q", got)
	}
	err := errors.New("acp: session/set_model failed: rpc error: Missing API key for mistral provider.")
	if got := b.hintErr(err); got.Error() != "run the sign-in" {
		t.Errorf("hintErr = %v", got)
	}
	other := errors.New("boom")
	if got := b.hintErr(other); got != other {
		t.Errorf("hintErr changed an unrelated error: %v", got)
	}
	plain := New(Config{})
	if plain.hint("x") != "x" || plain.hintErr(other) != other {
		t.Error("an engine without a hint changed a message")
	}
}
