package backend

import "strings"

// What a refused permission request tells the model (ADR 0097 amendment: a
// denial never ends the turn). A refusal means "do without this tool call",
// never "stop": opencode 2 halts the turn on a rejection that carries no
// message, and continues, handing the model the message as the tool's error,
// on one that does. So every refusal galopin sends carries one of these notes,
// each ending in the instruction to carry on.

const continueNote = "Continue without this action, or try another approach."

// PolicyRefusalNote is the message for a refusal galopin itself decided (a
// floor path, the owner's --deny, Plan): the reason is the machine's own text.
func PolicyRefusalNote(reason string) string {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "this action is not allowed here."
	}
	if !strings.HasSuffix(reason, ".") && !strings.HasSuffix(reason, "!") && !strings.HasSuffix(reason, "?") {
		reason += "."
	}
	return "Refused by this machine's policy: " + reason + " " + continueNote
}

// maxFeedback caps the words a person adds to a Deny.
const maxFeedback = 500

// UserDeclinedNote is the message for a person's Deny; feedback is what they
// typed on the card, if anything.
func UserDeclinedNote(feedback string) string {
	feedback = strings.TrimSpace(feedback)
	if len(feedback) > maxFeedback {
		feedback = strings.ToValidUTF8(feedback[:maxFeedback], "") + "…"
	}
	note := "The user declined this action."
	if feedback != "" {
		note += " They said: " + feedback
		if !strings.HasSuffix(feedback, ".") && !strings.HasSuffix(feedback, "!") && !strings.HasSuffix(feedback, "?") {
			note += "."
		}
	}
	return note + " " + continueNote + " If you are unsure what they want, ask them."
}
