package decide

import (
	"os"
	"path/filepath"
	"testing"

	"galopin/internal/permrules"
)

// The gateway tools (transcribe, extract_document) are the tools class: Plan refuses,
// Ask is a card, Allow runs, Auto runs when its map says tools run, a local deny
// refuses (ADR 0107, 0108).
func TestGatewayFileCallIsTheToolsClass(t *testing.T) {
	cases := []struct {
		name   string
		p      Policy
		s      State
		want   permrules.Action
		reason string
	}{
		{"plan", pol(), State{Mode: permrules.Deny}, permrules.Deny, PlanReason},
		{"ask", pol(), State{Mode: permrules.Ask}, permrules.Ask, ""},
		{"allow", pol(), State{Mode: permrules.Allow}, permrules.Allow, ""},
		{"auto, tools run", pol(), State{Mode: permrules.Ask, Auto: true, AutoRun: map[Class]bool{ClassTools: true}}, permrules.Allow, ""},
		{"auto, tools ask", pol(), State{Mode: permrules.Ask, Auto: true, AutoRun: map[Class]bool{ClassEdit: true}}, permrules.Ask, ""},
		{"auto, secret rules alone run nothing here", pol(), State{Mode: permrules.Ask, Auto: true, SecretRules: true, AutoRun: map[Class]bool{ClassOutside: true}}, permrules.Ask, ""},
		{"local deny", pol(ClassTools), State{Mode: permrules.Allow}, permrules.Deny, denyReason(ClassTools)},
	}
	for _, c := range cases {
		got, reason := GatewayFileCall(c.p, c.s)
		if got != c.want || reason != c.reason {
			t.Errorf("%s: %v %q, want %v %q", c.name, got, reason, c.want, c.reason)
		}
	}
}

func TestSecretFileNamesEnvFilesCredentialStoresAndLinksToThem(t *testing.T) {
	ws := t.TempDir()
	home := t.TempDir()
	pr := NewProtected(home, filepath.Join(home, ".config", "galopin"))
	write := func(p string) string {
		p = filepath.Join(ws, p)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	secret := []string{write(".env"), write("app/.env.local"), write(".envrc"), write("prod.env"), write("report.env.pdf")}
	for _, p := range secret {
		if name, ok := pr.SecretFile(ws, p); !ok || name != filepath.Base(p) {
			t.Errorf("%s: %q %v", p, name, ok)
		}
	}
	for _, p := range []string{write("report.pdf"), write("environment.pdf"), write(".env.example")} {
		if _, ok := pr.SecretFile(ws, p); ok {
			t.Errorf("%s was taken for a secret", p)
		}
	}
	if err := os.MkdirAll(filepath.Join(home, ".ssh"), 0o700); err != nil {
		t.Fatal(err)
	}
	key := filepath.Join(home, ".ssh", "id_ed25519")
	if err := os.WriteFile(key, []byte("k"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := pr.SecretFile(ws, key); !ok {
		t.Error("a file in ~/.ssh")
	}
	for link, target := range map[string]string{"notes.pdf": secret[0], "id.mp3": key} {
		l := filepath.Join(ws, link)
		if err := os.Symlink(target, l); err != nil {
			t.Fatal(err)
		}
		if _, ok := pr.SecretFile(ws, l); !ok {
			t.Errorf("a link %s to a secrets file", link)
		}
	}
}
