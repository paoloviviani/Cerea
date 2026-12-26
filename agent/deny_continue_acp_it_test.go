package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/mockllm"
)

// A denial never stops the turn on the ACP engines either: galopin answers
// session/request_permission with the engine's own reject_once option (ACP has
// no field for a message), and the engine hands the model a tool error and asks
// it again. Real goose and real Vibe, mock LLM. What the model is told on a
// reject is the engine's own wording: goose's ends "If there are no alternative
// methods to proceed, clearly explain the situation and STOP", which is its
// text, not galopin's; the turn still goes on to the model's reply.

func TestGooseDenyContinuesTheTurn(t *testing.T) {
	r := newGooseRig(t)
	sess, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "deny"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{
		ToolCalls: []mockllm.ToolCall{{ID: "call_1", Name: "shell", Arguments: `{"command":"echo hi > denied.txt"}`}},
		Content:   []string{"after-the-refusal"}, FinishReason: "tool_calls",
	})
	asks, reply := r.turn(sess.ID, "do it", backend.DecisionReject)
	if len(asks) == 0 {
		t.Fatal("goose ran the tool without asking")
	}
	entries := mockEntries(t, r.mockURL)
	if len(entries) < 2 {
		t.Fatalf("the model was asked %d time(s): the turn stopped on the refusal", len(entries))
	}
	if got := entries[len(entries)-1].Headers["x-body-last-tool-result"]; !strings.Contains(got, "declined") {
		t.Errorf("the model's tool result = %q, want goose's refusal text", got)
	}
	if !strings.Contains(reply, "after-the-refusal") {
		t.Errorf("the turn did not reach the model's reply: %q", reply)
	}
	if _, err := os.Stat(filepath.Join(r.work, "denied.txt")); err == nil {
		t.Error("a rejected command ran")
	}
}

func TestVibeDenyContinuesTheTurn(t *testing.T) {
	r := newVibeRig(t)
	sess, err := r.b.CreateSession(context.Background(), r.work, backend.CreateSessionOptions{Title: "deny"})
	if err != nil {
		t.Fatal(err)
	}
	r.scenario(mockllm.Scenario{
		ToolCalls: []mockllm.ToolCall{{ID: "call_1", Name: "bash", Arguments: `{"command":"echo hi > denied.txt"}`}},
		Content:   []string{"after-the-refusal"}, FinishReason: "tool_calls",
	})
	asks, reply := r.turn(sess.ID, "do it", backend.DecisionReject)
	if len(asks) == 0 {
		t.Fatal("Vibe ran the tool without asking")
	}
	entries := mockEntries(t, r.mockURL)
	if len(entries) < 2 {
		t.Fatalf("the model was asked %d time(s): the turn stopped on the refusal", len(entries))
	}
	// the last entry may be Vibe's background title request, which carries no tool result
	got := ""
	for _, e := range entries {
		if v := e.Headers["x-body-last-tool-result"]; v != "" {
			got = v
		}
	}
	if !strings.Contains(got, "tool_denied") {
		t.Errorf("the model's tool result = %q, want Vibe's tool_denied", got)
	}
	if !strings.Contains(reply, "after-the-refusal") {
		t.Errorf("the turn did not reach the model's reply: %q", reply)
	}
	if _, err := os.Stat(filepath.Join(r.work, "denied.txt")); err == nil {
		t.Error("a rejected command ran")
	}
}
