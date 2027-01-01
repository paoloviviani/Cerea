package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"galopin/internal/backend"
	"galopin/internal/delegation"
	"galopin/internal/mcpserve"
	"galopin/internal/mockllm"
)

// The skill names every tool of the group, so that a new one is not left out of it.
func TestVibeToolsSkillNamesEveryTool(t *testing.T) {
	credsPath := filepath.Join(t.TempDir(), "credentials.json")
	path := filepath.Join(skillsDirFor(engineVibe, credsPath), delegation.ToolsName, "SKILL.md")
	if !delegationSkillFor(engineVibe, credsPath, true) {
		t.Fatal("not installed")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	skill := string(b)
	for _, tool := range mcpTools {
		if !strings.Contains(skill, "`"+tool.Name) {
			t.Errorf("the skill does not name %s", tool.Name)
		}
	}
	_, d, _ := strings.Cut(skill, "\ndescription: ")
	d, _, _ = strings.Cut(d, "\n")
	if d == "" || len(d) > 1024 {
		t.Errorf("the description is %d characters, and a skill may have 1024", len(d))
	}
	if strings.Contains(d, ": ") {
		t.Error("the description holds \": \", which YAML reads as a key")
	}
	delegationSkillFor(engineVibe, credsPath, false)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("tools off: the skill is still there (%v)", err)
	}
	// goose gives its model every tool with its description
	delegationSkillFor(engineGoose, credsPath, true)
	if _, err := os.Stat(filepath.Join(skillsDirFor(engineGoose, credsPath), delegation.ToolsName)); !os.IsNotExist(err) {
		t.Errorf("goose has the skill too (%v)", err)
	}
}

// What a user calls an artifact leads a real Vibe's model to show_user: the skill is in
// the first request, loading it asks nothing, and a search for the word finds the tool.
func TestVibeEngineKnowsHowToShowAnArtifact(t *testing.T) {
	r := newVibeRig(t)
	delegationSkillFor(engineVibe, r.credsPath, true)
	ctx := context.Background()
	srv := mcpserve.New(mcpTools, func(context.Context, string, string, json.RawMessage) (string, error) {
		return "", errors.New("unexpected call")
	}, "test")
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() { _ = r.b.Stop(); ts.Close() })
	r.b.(backend.MCPHost).SetMCPIssuer(&mcpGate{srv: srv, base: ts.URL})
	sess, err := r.b.CreateSession(ctx, r.work, backend.CreateSessionOptions{Title: "artifact"})
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct{ name, args, want string }{
		{"skill", `{"name":"` + delegation.ToolsName + `"}`, "This is what the user means by an artifact"},
		{"search_tool_functions", `{"mode":"best_match","query":"artifact"}`, "1. mcp_galopin.show_user"},
	} {
		r.scenario(mockllm.Scenario{
			ToolCalls:    []mockllm.ToolCall{{ID: "call_" + step.name, Name: step.name, Arguments: step.args}},
			Content:      []string{"not found"},
			FinishReason: "tool_calls",
			Routes:       []mockllm.Route{{Contains: step.want, Scenario: mockllm.Scenario{Content: []string{"found it"}, FinishReason: "stop"}}},
		})
		asks, reply := r.turn(sess.ID, "can you send it as an artifact?", backend.DecisionOnce)
		if len(asks) != 0 {
			t.Errorf("%s asked for permission: %+v", step.name, asks)
		}
		if !strings.Contains(reply, "found it") {
			t.Errorf("%s: the model was not given %q (reply %q)", step.name, step.want, reply)
		}
	}
	first := strings.Join(r.requestLog()[0].Prompts, "\n")
	if !strings.Contains(first, "- "+delegation.ToolsName+": How to show the user a file") {
		t.Error("the first request does not list the skill")
	}
}
