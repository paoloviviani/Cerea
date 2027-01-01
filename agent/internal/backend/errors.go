package backend

import (
	"context"
	"errors"
)

// ErrNoPlan refuses Plan where it cannot be guaranteed (Capabilities.NoPlan).
var ErrNoPlan = errors.New("This agent's own settings can let it change things without asking, so Plan cannot be guaranteed here. " +
	"Use Ask, or use Cerea's settings for this agent.")

// ErrSessionBusy is returned by a backend whose Prompt cannot run while the
// session is mid-turn (the ACP adapter: a second session/prompt would
// overwrite the turn ids the first one is still streaming under). Backends
// that queue instead — opencode's prompt_async joins the running loop's
// next LLM step — never return it. dispatch.go maps it to the wire code
// "invalid", the same code every other invalid-state refusal carries.
var ErrSessionBusy = errors.New("the session is mid-turn; stop it before sending another prompt")

// ErrSessionNotFound matches an engine's answer that it has no such session: one
// deleted since it was listed. dispatch.go maps it to "not_found".
var ErrSessionNotFound = errors.New("no such session")

// ErrCommandNotFound is ResolveCommand's answer for a name the workspace
// listing does not carry — a menu gone stale, never a server error.
// dispatch.go maps it to the wire code "not_found".
var ErrCommandNotFound = errors.New("no such command here")

// ErrAttachmentUnknown is session.attachment's answer for a sha the session
// never listed. dispatch.go maps it to "not_found".
var ErrAttachmentUnknown = errors.New("no such attachment in this session")

// ErrAttachmentGone is its answer for an image that was listed but is no
// longer on the machine (the ACP backend keeps them in memory only; a galopin
// restart loses them). dispatch.go maps it to "not_found".
var ErrAttachmentGone = errors.New("this image is no longer on the machine")

// ErrPermissionGone is returned by ReplyPermission when the backend no longer
// holds the ask: it was answered elsewhere or the backend's process restarted.
// The ask is resolved, so a caller treats it as answered, not as a failure.
var ErrPermissionGone = errors.New("the permission request is no longer pending")

// IsNotFound reports whether err says a permission ask is already gone.
func IsNotFound(err error) bool { return errors.Is(err, ErrPermissionGone) }

// ErrQuestionDismissed is what a question put to the person comes back as when they
// dismissed it (or the turn ended before they answered).
var ErrQuestionDismissed = errors.New("the person dismissed the question")

// ErrQuestionGone is a reply to a question that is no longer pending.
var ErrQuestionGone = errors.New("the question is no longer pending")

// ErrNotQueued is a dequeue of a prompt that is not (or no longer) waiting.
var ErrNotQueued = errors.New("that message is not waiting to be sent")

// ErrQuestionTimeout is a question the person did not answer in time (the agent's own tool
// timeout is shorter than a person's patience).
var ErrQuestionTimeout = errors.New("the question was not answered in time")

// ErrQuestionPending is a second question while one is still waiting in the session.
var ErrQuestionPending = errors.New("a question is already waiting for the person")

// PartialRevertError is a rollback that took place (the history is back) but could not put
// every file back: Detail says which.
type PartialRevertError struct{ Detail string }

func (e *PartialRevertError) Error() string {
	return "the session was rolled back, but some files could not be restored: " + e.Detail
}

// ErrNotSent matches a prompt or command refused before anything was sent to the
// engine, because galopin could not confirm it would ask first. It can be sent
// again later.
var ErrNotSent = errors.New("nothing was sent")

// NotSentError is such a refusal, with the sentence shown to the user.
type NotSentError string

func (e NotSentError) Error() string { return string(e) }

// Is makes errors.Is(err, ErrNotSent) true.
func (NotSentError) Is(target error) bool { return target == ErrNotSent }

// SendChecker is a backend that can tell, before a session is created for a
// prompt, whether that prompt would be refused with ErrNotSent.
type SendChecker interface {
	CheckSend(ctx context.Context, workspaceDir string) error
}

// OpenElsewhereError says a session is open in a terminal, so no turn started
// (ADR 0180). Force says one can be sent all the same.
type OpenElsewhereError struct {
	Force bool
	Agent string
}

func (e *OpenElsewhereError) Error() string {
	if e.Force {
		return "This session may be open in a terminal."
	}
	return "This session is open in a terminal. Close it there, then try again."
}

// Is: nothing was sent.
func (e *OpenElsewhereError) Is(target error) bool { return target == ErrNotSent }

// ElsewhereChecker is implemented by a backend that can tell, but not for sure,
// that another program is using a session.
type ElsewhereChecker interface {
	OpenElsewhere(ctx context.Context, workspaceDir, sessionID string) bool
}

// ModelRefresher is implemented by a backend that can read its models again
// itself, after galopin's config of the agent was brought up to date. asked says
// the user asked for it: only then may it take a moment.
type ModelRefresher interface {
	RefreshModels(ctx context.Context, workspaceDir string, asked bool) error
}

// ChangeChecker is implemented by a backend whose sessions another program can
// add to: whether the history handed out before is no longer all of a session.
// held says the caller has the message of that id, finished if completed is.
type ChangeChecker interface {
	Changed(ctx context.Context, workspaceDir, sessionID string, held func(messageID string, completed bool) bool) bool
}
