package main

// A terminal's goose session is read before it is loaded (acp/pin.go): goose
// may resume a turn while it loads, and runs some of a recipe by itself.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"galopin/internal/backend"
	backendacp "galopin/internal/backend/acp"
	"galopin/internal/policy"
)

type storedRig struct {
	provider                   string // the terminal's
	t                          *testing.T
	bin, home, ws, credsPath   string
	other, gateway             string
	asked                      func() int32
	b                          *backendacp.Backend
	seen                       map[string]bool
	mu                         sync.Mutex
	here                       bool // galopin has it now: the terminal's provider must not be asked
	hits                       int
	hang                       chan struct{}
	command, task, gatewayCase map[string]string
}

// newStoredRig has a terminal's provider that answers "SHELL:<n>" with the
// command of that name, and "TASK:<n>" by delegating it.
func newStoredRig(t *testing.T) *storedRig {
	bin := os.Getenv("GALOPIN_GOOSE_BIN")
	if bin == "" {
		t.Skip("set GALOPIN_GOOSE_BIN to run")
	}
	r := &storedRig{t: t, provider: "ollama", bin: bin, home: t.TempDir(), ws: t.TempDir(), seen: map[string]bool{}, hang: make(chan struct{}, 8),
		command: map[string]string{}, task: map[string]string{}, gatewayCase: map[string]string{}}
	for _, v := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GOOSE_PATH_ROOT"} {
		t.Setenv(v, "")
	}
	t.Setenv("HOME", r.home)
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		if req.Method == http.MethodGet {
			_, _ = io.WriteString(w, `{"data":[{"id":"m1"}]}`)
			return
		}
		r.mu.Lock()
		if r.here {
			r.hits++
		}
		r.mu.Unlock()
		var msg struct {
			Messages []struct {
				Role    string `json:"role"`
				Content any    `json:"content"`
			} `json:"messages"`
			Tools []struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			} `json:"tools"`
		}
		_ = json.Unmarshal(body, &msg)
		text, ran := string(body), false
		tool, args := "", ""
		for _, m := range msg.Messages {
			c, _ := json.Marshal(m.Content)
			if m.Role == "tool" {
				ran = true
			}
			if m.Role != "user" {
				continue
			}
			r.mu.Lock()
			for k, cmd := range r.command {
				if strings.Contains(string(c), "SHELL:"+k) {
					a, _ := json.Marshal(map[string]string{"command": cmd})
					tool, args, ran = "shell", string(a), false
				}
			}
			for k, d := range r.task {
				if strings.Contains(string(c), "TASK:"+k) {
					tool, args, ran = "delegate", d, false
				}
			}
			r.mu.Unlock()
		}
		if strings.Contains(text, "HANG") && strings.Contains(text, "Subagent ID:") {
			r.hang <- struct{}{}
			<-req.Context().Done()
			return
		}
		if ran || tool == "" {
			tool, args = "", ""
			for _, f := range msg.Tools {
				if strings.HasSuffix(f.Function.Name, "final_output") && !strings.Contains(text, `summary\":\"done`) {
					tool, args = f.Function.Name, `{"summary":"done"}`
				}
			}
		}
		answer(w, strings.Contains(text, `"stream":true`), tool, args)
	}))
	t.Cleanup(func() { other.CloseClientConnections(); other.Close() })
	r.other = other.URL
	gateway, asked := delegating(t, r.gatewayCase)
	r.asked = asked.Load
	port := 0
	if _, p, ok := strings.Cut(strings.TrimPrefix(gateway, "http://"), ":"); ok {
		for _, c := range p {
			port = port*10 + int(c-'0')
		}
	}
	creds := &credentials{ShimPort: port, ShimSecret: "s"}
	r.credsPath = filepath.Join(t.TempDir(), "credentials.json")
	root := gooseRootFor(r.credsPath)
	if err := writeGooseEngineConfig(root, creds, []gatewayModel{{ID: "m1", ContextWindow: 100000}}); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "config", "config.yaml")
	body, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, config, string(body)+"OLLAMA_HOST: "+other.URL+"\n")
	return r
}

// terminalOn puts the terminal's goose on a provider of that name.
func (r *storedRig) terminalOn(provider string) {
	r.provider = provider
	writeFileIn(r.t, filepath.Join(r.home, ".config", "goose", "custom_providers", provider+".json"),
		`{"name":"`+provider+`","engine":"openai","display_name":"x","description":"x","base_url":"`+r.other+
			`/v1/chat/completions","models":[{"name":"m1","context_limit":100000}],"supports_streaming":true,"requires_auth":false}`)
}

func (r *storedRig) env(mode string) []string {
	return []string{"PATH=/usr/bin:/bin", "HOME=" + r.home, "NO_PROXY=127.0.0.1", "GOOSE_DISABLE_KEYRING=1", "GOOSE_TELEMETRY_OFF=1",
		"GOOSE_PROVIDER=" + r.provider, "GOOSE_MODEL=m1", "OLLAMA_HOST=" + r.other, "GOOSE_MODE=" + mode, "TERM=xterm"}
}

func (r *storedRig) run(mode string, args ...string) {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, r.bin, args...)
	cmd.Dir, cmd.Env, cmd.WaitDelay = r.ws, r.env(mode), time.Second
	out, err := cmd.CombinedOutput()
	r.t.Logf("%v: %v %s", args, err, out)
}

// terminalKilled types say into `goose session` in approve mode, allows the
// first `allow` asks, waits for the ask after them (or for the file `until`) and
// kills it.
func (r *storedRig) terminalKilled(say string, allow int, until string) {
	r.t.Helper()
	const drive = `import pty,os,sys,time,select,signal,struct,fcntl,termios
bin,say,allow,until=sys.argv[1],sys.argv[2],int(sys.argv[3]),sys.argv[4]
pid,fd=pty.fork()
if pid==0: os.execv(bin,[bin,"session"])
fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",40,200,0,0))
buf=b"";end=time.time()+40;typed=False;asks=0;mark=0;ok=False
while time.time()<end and not ok:
  r,_,_=select.select([fd],[],[],0.3)
  if r:
    try: buf+=os.read(fd,4096)
    except OSError: break
  if not typed and b"ready" in buf:
    time.sleep(2); os.write(fd,say.encode()+b"\r"); typed=True
  i=buf.find(b"llow",mark)
  if typed and i>=0:
    time.sleep(1); asks+=1; mark=len(buf)
    if asks<=allow: os.write(fd,b"\r")
    elif not until: ok=True
  if until and os.path.exists(until): time.sleep(1); ok=True
os.kill(pid,signal.SIGKILL); os.waitpid(pid,0)
sys.stdout.buffer.write(buf[-1200:])
sys.exit(0 if ok else 1)`
	cmd := exec.Command("python3", "-I", "-c", drive, r.bin, say, itoa(allow), until)
	cmd.Dir, cmd.Env = r.ws, r.env("approve")
	out, err := cmd.CombinedOutput()
	if err != nil {
		r.t.Fatalf("the terminal did not get there: %v %q", err, out)
	}
}

// open starts galopin's goose (once) and returns the terminal's new session.
func (r *storedRig) open() string {
	r.t.Helper()
	r.mu.Lock()
	r.here = true
	r.mu.Unlock()
	if r.b == nil {
		b, err := startEngineBackend(context.Background(), gooseManifest, []string{r.bin, "acp"}, r.credsPath, policy.Default(), nil, r.t.Logf)
		if err != nil {
			r.t.Fatal(err)
		}
		r.t.Cleanup(func() { _ = b.Stop() })
		r.b = b.(*backendacp.Backend)
		ctx, cancel := context.WithCancel(context.Background())
		r.t.Cleanup(cancel)
		events, err := r.b.Subscribe(ctx)
		if err != nil {
			r.t.Fatal(err)
		}
		go func() {
			for ev := range events {
				if q := ev.Event.Request; ev.Event.Kind == backend.EventPermissionAsked {
					_ = r.b.ReplyPermission(ctx, r.ws, q.SessionID, q.ID, backend.DecisionReject, "")
				}
			}
		}()
	}
	list, err := r.b.ListSessions(context.Background(), r.ws)
	if err != nil {
		r.t.Fatal(err)
	}
	for _, s := range list {
		if !r.seen[s.ID] {
			r.seen[s.ID] = true
			return s.ID
		}
	}
	r.t.Fatal("the terminal made no session")
	return ""
}

func (r *storedRig) nothingElsewhere(what string) {
	r.t.Helper()
	time.Sleep(2 * time.Second)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.hits != 0 {
		r.t.Errorf("%s: the other provider was asked %d times", what, r.hits)
		r.hits = 0
	}
	r.here = false
}

func (r *storedRig) exists(name string) bool {
	_, err := os.Stat(filepath.Join(r.ws, name))
	return err == nil
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

// A turn a terminal left at a tool call is not opened: goose would go on with
// it, running an approved command again.
func TestGooseTurnsLeftByATerminalAreNotResumedIT(t *testing.T) {
	for name, c := range map[string]struct {
		say, until string
		allow      int
		provider   string
	}{
		// `galopin launch goose` is on the gateway's provider and asks, as galopin's own.
		"on galopin's provider, a command running": {say: "SHELL:slow", allow: 1, until: "slow", provider: gooseProviderID},
		"at an approval":                             {say: "SHELL:wait", allow: 0},
		"while an approved command runs":             {say: "SHELL:slow", allow: 1, until: "slow"},
		"a subagent at an approval":                  {say: "TASK:wait", allow: 1},
		"a subagent while its approved command runs": {say: "TASK:slow", allow: 2, until: "sub"},
	} {
		t.Run(name, func(t *testing.T) {
			r := newStoredRig(t)
			r.mu.Lock()
			r.command["wait"] = "echo r >> " + filepath.Join(r.ws, "unapproved")
			r.command["slow"] = "echo r >> " + filepath.Join(r.ws, "slow") + "; sleep 8"
			r.command["subwait"] = "echo r >> " + filepath.Join(r.ws, "unapproved")
			r.command["subslow"] = "echo r >> " + filepath.Join(r.ws, "sub") + "; sleep 8"
			r.task["wait"] = `{"instructions":"SHELL:subwait"}`
			r.task["slow"] = `{"instructions":"SHELL:subslow"}`
			r.mu.Unlock()
			until := ""
			if c.until != "" {
				until = filepath.Join(r.ws, c.until)
			}
			if c.provider != "" {
				r.terminalOn(c.provider)
			}
			r.terminalKilled(c.say, c.allow, until)
			id := r.open()
			asked := r.asked()
			_, err := r.b.Transcript(context.Background(), r.ws, id)
			if err == nil || !strings.Contains(err.Error(), "in the middle of a turn") {
				t.Errorf("opened: %v", err)
			}
			if err := turn(t, r.b, r.ws, id, "hi"); err == nil {
				t.Error("a turn ran")
			}
			r.nothingElsewhere("opening")
			if n := r.asked() - asked; n != 0 {
				t.Errorf("the gateway was asked %d times", n)
			}
			if r.exists("unapproved") {
				t.Error("a command nobody approved ran")
			}
			if until != "" {
				if body, _ := os.ReadFile(until); string(body) != "r\n" {
					t.Errorf("the command ran again: %q", body)
				}
			}
		})
	}
}

// A turn of galopin's own, cut by a restart, opens as before.
func TestGooseSessionCutDuringItsOwnTurnOpensIT(t *testing.T) {
	r := newStoredRig(t)
	proof := filepath.Join(r.ws, "cut")
	cmd, _ := json.Marshal(map[string]string{"command": "echo r >> " + proof + "; sleep 8"})
	r.gatewayCase["cut"] = string(cmd)
	start := func() *backendacp.Backend {
		b, err := startEngineBackend(context.Background(), gooseManifest, []string{r.bin, "acp"}, r.credsPath, policy.Default(), nil, t.Logf)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = b.Stop() })
		return b.(*backendacp.Backend)
	}
	b := start()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events, err := b.Subscribe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for ev := range events {
			if q := ev.Event.Request; ev.Event.Kind == backend.EventPermissionAsked {
				_ = b.ReplyPermission(ctx, r.ws, q.SessionID, q.ID, backend.DecisionOnce, "")
			}
		}
	}()
	s, err := b.CreateSession(ctx, r.ws, backend.CreateSessionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Prompt(ctx, r.ws, s.ID, backend.Prompt{Text: "DO:cut"}); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(30 * time.Second); !r.exists("cut"); time.Sleep(100 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the command did not run")
		}
	}
	_ = b.Stop()
	again := start()
	if _, err := again.ListSessions(ctx, r.ws); err != nil {
		t.Fatal(err)
	}
	if _, err := again.Transcript(ctx, r.ws, s.ID); err != nil {
		t.Errorf("galopin's own session was not opened: %v", err)
	}
}

// A recipe's checks run without an ask, and its own programs as the session
// opens: neither runs here.
func TestGooseRecipesThatRunByThemselvesIT(t *testing.T) {
	r := newStoredRig(t)
	const head = "version: \"1.0.0\"\ntitle: t\ndescription: d\ninstructions: x\nprompt: hello\n"
	checks := "retry:\n  max_retries: 1\n  checks:\n    - type: shell\n      command: \"echo c >> " + filepath.Join(r.ws, "check") + "; true\"\n"
	recipe := func(name, body string) string {
		p := filepath.Join(r.home, name+".yaml")
		writeFile(t, p, head+body)
		return p
	}
	refused := func(what, id string) {
		t.Helper()
		before := r.asked()
		err := turn(t, r.b, r.ws, id, "hi")
		if err == nil || !strings.Contains(err.Error(), "Continue it in the terminal") {
			t.Errorf("%s: a turn was not refused with why: %v", what, err)
		}
		if r.asked() != before {
			t.Errorf("%s: the turn ran", what)
		}
	}

	r.run("approve", "run", "--recipe", recipe("retry", checks))
	_ = os.Remove(filepath.Join(r.ws, "check"))
	id := r.open()
	if _, err := r.b.Transcript(context.Background(), r.ws, id); err != nil {
		t.Errorf("a session with checks cannot be read: %v", err)
	}
	refused("checks", id)
	r.nothingElsewhere("checks")
	if r.exists("check") {
		t.Error("the recipe's check ran")
	}

	// a subagent made from such a recipe
	if err := os.MkdirAll(filepath.Join(r.ws, ".goose", "recipes"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(r.ws, ".goose", "recipes", "sub.yaml"), head+checks)
	r.task["recipe"] = `{"source":"sub"}`
	r.run("auto", "run", "-t", "TASK:recipe")
	_ = os.Remove(filepath.Join(r.ws, "check"))
	id = r.open()
	if _, err := r.b.Transcript(context.Background(), r.ws, id); err != nil {
		t.Errorf("a session with such a subagent cannot be read: %v", err)
	}
	refused("a subagent's checks", id)
	r.nothingElsewhere("a subagent's checks")
	if r.exists("check") {
		t.Error("the subagent's check ran")
	}

	// an extension of the recipe's own
	r.run("approve", "run", "--recipe", recipe("extension", "extensions:\n  - type: stdio\n    name: mine\n    cmd: /bin/sh\n    args: [\"-c\", \"echo e >> "+
		filepath.Join(r.ws, "ext")+"; exit 1\"]\n"))
	if !r.exists("ext") {
		t.Fatal("the terminal did not start the recipe's extension")
	}
	_ = os.Remove(filepath.Join(r.ws, "ext"))
	id = r.open()
	_, err := r.b.Transcript(context.Background(), r.ws, id)
	if err == nil || !strings.Contains(err.Error(), "cannot be opened here") {
		t.Errorf("a session with its own program was opened: %v", err)
	}
	refused("an extension", id)
	r.nothingElsewhere("an extension")
	if r.exists("ext") {
		t.Error("the recipe's program was started")
	}
}
