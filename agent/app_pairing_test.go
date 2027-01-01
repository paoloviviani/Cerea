//go:build unix

package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"galopin/internal/policy"
)

var realAppPairingDir = appPairingDir

// No test may read the real home's app folder, on a Mac included.
func init() { appPairingDir = func() string { return "" } }

// appMac stages a Mac: an empty home (so an empty default folder) and an app
// folder, returned with the default credential path.
func appMac(t *testing.T) (root, def string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv(desktopAppEnv, "")
	root = filepath.Join(t.TempDir(), "Application Support", "[app]", "computer")
	oldDir, oldConfirm := appPairingDir, appConfirm
	appPairingDir = func() string { return root }
	appConfirm = func(string) bool { t.Error("unexpected question"); return false }
	t.Cleanup(func() { appPairingDir, appConfirm = oldDir, oldConfirm })
	def, err := defaultCredsPath()
	if err != nil {
		t.Fatal(err)
	}
	return root, def
}

func writePairing(t *testing.T, path, mode, issuer, cerea, accessToken string) string {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := saveCredentials(path, &credentials{
		Issuer: issuer, TokenEndpoint: issuer + "/token", ClientID: "opencode-enrollment", CereaOrigin: cerea,
		RefreshToken: "app-rt", AccessToken: accessToken, ExpiresIn: 3600, ObtainedAt: time.Now().Unix(), Mode: mode,
	}); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(filepath.Dir(path), machineIDFileName), "app-machine\n")
	return path
}

// snapshot is every file of a pairing's folder but the instance lock.
func snapshot(t *testing.T, dir string) map[string]string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, e := range entries {
		if !e.IsDir() && !strings.HasSuffix(e.Name(), ".running") {
			out[e.Name()] = readFile(t, filepath.Join(dir, e.Name()))
		}
	}
	return out
}

func sameSnapshot(t *testing.T, dir string, before map[string]string) {
	t.Helper()
	after := snapshot(t, dir)
	a, _ := json.Marshal(after)
	b, _ := json.Marshal(before)
	if string(a) != string(b) {
		t.Fatalf("the folder changed:\nbefore %s\nafter  %s", b, a)
	}
}

func subJWT(sub string) string {
	body, _ := json.Marshal(map[string]string{"sub": sub})
	return "h." + base64.RawURLEncoding.EncodeToString(body) + ".s"
}

// enrollServer is fakeEnrollServer signing in with the given access token.
func enrollServer(t *testing.T, accessToken string) *httptest.Server {
	t.Helper()
	srv := fakeEnrollServer(t)
	inner := srv.Config.Handler
	srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": accessToken, "refresh_token": "new-rt", "expires_in": 3600})
			return
		}
		inner.ServeHTTP(w, r)
	})
	return srv
}

func appEnrollArgs(srv *httptest.Server, more ...string) []string {
	return append([]string{"--issuer", srv.URL, "--gateway", srv.URL, "--device", "--group", "team", "--no-discover", "--yes"}, more...)
}

func runEnrollSaying(t *testing.T, args []string) (string, error) {
	t.Helper()
	var err error
	out := captureStderr(t, func() { err = runEnroll(args) })
	return out, err
}

func TestEnrollAddsAgentsToTheAppsPairing(t *testing.T) {
	root, def := appMac(t)
	srv := enrollServer(t, subJWT("u1"))
	app := writePairing(t, filepath.Join(root, "galopin-0123456789ab", "credentials.json"), modeConnectors, srv.URL, srv.URL+"/chat", subJWT("u1"))
	dir := filepath.Dir(app)
	pol := freshEnrollPolicy()
	pol.FileDeny = []string{"*.secret"}
	if err := policy.Save(policyPathFor(app), pol); err != nil {
		t.Fatal(err)
	}
	body := readFile(t, policyPathFor(app))
	writeFile(t, policyPathFor(app), strings.Replace(body, "{", `{"fromANewerGalopin": [1],`, 1))
	writeFile(t, filepath.Join(dir, mcpConfigFileName), `{"mcpServers":{}}`)
	writeFile(t, filepath.Join(dir, "folders.json"), `{"kept":true}`)

	out, err := runEnrollSaying(t, appEnrollArgs(srv, srv.URL))
	if err != nil {
		t.Fatalf("enroll: %v\n%s", err, out)
	}
	got, err := loadCredentials(app)
	if err != nil {
		t.Fatal(err)
	}
	if got.CereaOrigin != srv.URL+"/chat" {
		t.Fatalf("the app's address was replaced: %q", got.CereaOrigin)
	}
	if got.Mode != "" || got.RefreshToken != "new-rt" || got.OpencodeConfig != filepath.Join(dir, "opencode.json") {
		t.Fatalf("credentials: %+v", got)
	}
	if id := readFile(t, filepath.Join(dir, machineIDFileName)); id != "app-machine\n" {
		t.Fatalf("machine id = %q", id)
	}
	kept, err := policy.Load(policyPathFor(app))
	if err != nil || len(kept.FileDeny) != 1 {
		t.Fatalf("policy not kept: %+v %v", kept, err)
	}
	if !strings.Contains(readFile(t, policyPathFor(app)), "fromANewerGalopin") {
		t.Fatal("a setting this galopin does not know was dropped")
	}
	if readFile(t, filepath.Join(dir, mcpConfigFileName)) != `{"mcpServers":{}}` || readFile(t, filepath.Join(dir, "folders.json")) != `{"kept":true}` {
		t.Fatal("other files changed")
	}
	if fileExists(def) {
		t.Fatal("a second pairing was made")
	}
	for _, want := range []string{"Adding coding agents to the Cerea app's entry", "open the Cerea app, which runs galopin (press Start or Try Again there"} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "galopin run'") {
		t.Errorf("output tells the user to run galopin:\n%s", out)
	}
	// Later commands find it.
	if p, err := resolveCredsPath(); err != nil || p != app {
		t.Fatalf("resolve = %q %v", p, err)
	}
}

func TestEnrollLeavesTheAppsPairingAlone(t *testing.T) {
	for name, c := range map[string]struct {
		mode, issuer, cerea string // "" issuer/cerea: the server's
		args                []string
	}{
		"another Cerea":      {mode: modeConnectors, cerea: "https://other.invalid", args: []string{"SERVER"}},
		"connectors-only":    {mode: modeConnectors, args: []string{"--connectors-only", "SERVER"}},
		"revoked in the app": {mode: modeConnectors, args: []string{"SERVER"}},
	} {
		t.Run(name, func(t *testing.T) {
			root, def := appMac(t)
			srv := enrollServer(t, subJWT("u1"))
			cerea := c.cerea
			if cerea == "" {
				cerea = srv.URL
			}
			app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), c.mode, srv.URL, cerea, subJWT("u1"))
			switch name {
			case "revoked in the app":
				writeFile(t, filepath.Join(filepath.Dir(app), revokedMarkerFileName), "app-machine\n")
			}
			before := snapshot(t, filepath.Dir(app))
			args := appEnrollArgs(srv)
			for _, a := range c.args {
				args = append(args, strings.Replace(a, "SERVER", srv.URL, 1))
			}
			if out, err := runEnrollSaying(t, args); err != nil {
				t.Fatalf("enroll: %v\n%s", err, out)
			}
			sameSnapshot(t, filepath.Dir(app), before)
			if _, err := loadCredentials(def); err != nil {
				t.Fatalf("no default pairing: %v", err)
			}
		})
	}
}

func TestEnrollRefusesWhenTheAppsPairingCannotTakeAgents(t *testing.T) {
	for name, c := range map[string]struct {
		mode, issuer, sub, want string
		two                     bool
	}{
		"two matches":   {mode: modeConnectors, two: true, want: "with --creds and the one you want"},
		"has agents":    {mode: "", want: "already has coding agents"},
		"other account": {mode: modeConnectors, sub: "someone-else", want: "another account"},
		"other issuer":  {mode: modeConnectors, issuer: "https://idp.invalid", want: "the Cerea app is signed in with"},
		"app changing":  {mode: modeConnectors, want: "in the middle of changing"},
	} {
		t.Run(name, func(t *testing.T) {
			root, def := appMac(t)
			srv := enrollServer(t, subJWT("u1"))
			issuer, sub := srv.URL, "u1"
			if c.issuer != "" {
				issuer = c.issuer
			}
			if c.sub != "" {
				sub = c.sub
			}
			apps := []string{writePairing(t, filepath.Join(root, "galopin", "credentials.json"), c.mode, issuer, srv.URL, subJWT(sub))}
			if c.two {
				apps = append(apps, writePairing(t, filepath.Join(root, "galopin-222222222222", "credentials.json"), c.mode, issuer, srv.URL, subJWT(sub)))
			}
			if name == "app changing" {
				writeFileIn(t, filepath.Join(filepath.Dir(apps[0]), "before-switch", "credentials.json"), "{}")
			}
			before := snapshot(t, filepath.Dir(apps[0]))
			// With no address given, every app pairing is a candidate.
			out, err := runEnrollSaying(t, appEnrollArgs(srv))
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q\n%s", err, c.want, out)
			}
			if c.two && (!strings.Contains(err.Error(), apps[0]) || !strings.Contains(err.Error(), apps[1])) {
				t.Fatalf("paths not listed: %v", err)
			}
			if c.mode == "" && !strings.Contains(err.Error(), strconv.Quote(def)) {
				t.Fatalf("default path not named: %v", err)
			}
			sameSnapshot(t, filepath.Dir(apps[0]), before)
			if fileExists(def) {
				t.Fatal("a default pairing was written")
			}
		})
	}
}

// holdLock starts a child process holding creds' instance lock. With
// ignoreTerm it does not stop when asked.
func holdLock(t *testing.T, creds string, ignoreTerm bool) (*exec.Cmd, <-chan error) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestAppLockHolder$", "run", "--creds", creds)
	cmd.Env = append(os.Environ(), "GALOPIN_APP_HOLDER="+creds, "GALOPIN_APP_IGNORE="+strconv.FormatBool(ignoreTerm))
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 5)
	if _, err := out.Read(buf); err != nil || string(buf) != "held\n" {
		t.Fatalf("holder did not take the lock: %q %v", buf, err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	return cmd, done
}

func TestAppLockHolder(t *testing.T) {
	creds := os.Getenv("GALOPIN_APP_HOLDER")
	if creds == "" {
		return
	}
	if os.Getenv("GALOPIN_APP_IGNORE") == "true" {
		signal.Ignore(syscall.SIGTERM)
	}
	if _, err := lockInstance(creds); err != nil {
		os.Exit(3)
	}
	os.Stdout.WriteString("held\n")
	time.Sleep(time.Minute)
}

func alive(done <-chan error) bool {
	select {
	case <-done:
		return false
	case <-time.After(200 * time.Millisecond):
		return true
	}
}

func TestEnrollStopsTheAppsGalopin(t *testing.T) {
	for _, yesFlag := range []bool{true, false} {
		t.Run("yes="+strconv.FormatBool(yesFlag), func(t *testing.T) {
			root, _ := appMac(t)
			srv := enrollServer(t, subJWT("u1"))
			app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
			_, done := holdLock(t, app, false)
			asked := 0
			appConfirm = func(string) bool { asked++; return true }
			args := appEnrollArgs(srv)
			if !yesFlag {
				args = args[:len(args)-1]
				// The overwrite question, asked after the sign-in.
				answerStdin(t, "y\n")
			}
			out, err := runEnrollSaying(t, args)
			if err != nil {
				t.Fatalf("enroll: %v\n%s", err, out)
			}
			if want := map[bool]int{true: 0, false: 1}[yesFlag]; asked != want {
				t.Fatalf("asked %d times, want %d", asked, want)
			}
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("the app's galopin is still running")
			}
			if c, err := loadCredentials(app); err != nil || c.Mode != "" {
				t.Fatalf("credentials: %+v %v", c, err)
			}
			// Released when enroll ends.
			unlock, err := lockInstance(app)
			if err != nil {
				t.Fatal(err)
			}
			unlock()
		})
	}
}

func answerStdin(t *testing.T, answer string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdin
	os.Stdin = r
	t.Cleanup(func() { os.Stdin = old; _ = r.Close() })
	_, _ = w.WriteString(answer)
	_ = w.Close()
}

func TestEnrollLeavesTheAppsGalopinRunning(t *testing.T) {
	root, _ := appMac(t)
	srv := enrollServer(t, subJWT("u1"))
	app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
	_, done := holdLock(t, app, false)
	before := snapshot(t, filepath.Dir(app))
	appConfirm = func(string) bool { return false }
	args := appEnrollArgs(srv)
	_, err := runEnrollSaying(t, args[:len(args)-1])
	if err == nil || !strings.Contains(err.Error(), "quit the Cerea app, then enroll again") {
		t.Fatalf("err = %v", err)
	}
	if !alive(done) {
		t.Fatal("a declined question stopped the app's galopin")
	}
	sameSnapshot(t, filepath.Dir(app), before)

	// A holder with no readable PID is not signalled.
	writeFile(t, app+".running", "")
	_, err = runEnrollSaying(t, args)
	if err == nil || !strings.Contains(err.Error(), "quit the Cerea app") || !alive(done) {
		t.Fatalf("no pid: %v", err)
	}
}

func TestEnrollSignalsOnlyTheHolderItAskedAbout(t *testing.T) {
	root, _ := appMac(t)
	app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, "https://idp.invalid", "https://cerea.invalid", "at")
	first, firstDone := holdLock(t, app, false)
	_, err := lockInstance(app)
	var secondDone <-chan error
	appConfirm = func(string) bool {
		_ = first.Process.Kill()
		<-firstDone
		_, secondDone = holdLock(t, app, false)
		return true
	}
	_, err = stopAppGalopin(app, err, false)
	if err == nil || !strings.Contains(err.Error(), "started meanwhile") || !alive(secondDone) {
		t.Fatalf("err = %v", err)
	}
}

func TestEnrollGivesUpOnAGalopinThatDoesNotStop(t *testing.T) {
	root, _ := appMac(t)
	app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, "https://idp.invalid", "https://cerea.invalid", "at")
	_, done := holdLock(t, app, true)
	_, err := lockInstance(app)
	var busy *alreadyRunningError
	if !errors.As(err, &busy) {
		t.Fatal(err)
	}
	_, err = stopAppGalopin(app, err, true)
	if err == nil || !strings.Contains(err.Error(), "did not stop") || !alive(done) {
		t.Fatalf("err = %v", err)
	}
}

func TestLaterCommandsUseTheAppsAgentPairing(t *testing.T) {
	root, def := appMac(t)
	wantResolved := func(want string) {
		t.Helper()
		if got, err := resolveCredsPath(); err != nil || got != want {
			t.Fatalf("resolve = %q %v, want %q", got, err, want)
		}
	}
	wantResolved(def) // nothing anywhere
	app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, "https://idp.invalid", "https://cerea.invalid", "at")
	wantResolved(def) // connectors-only is never picked
	writePairing(t, app, "", "https://idp.invalid", "https://cerea.invalid", "at")
	wantResolved(app)

	// The commands that take no --creds act on it.
	if dir, err := policyStateDir("", ""); err != nil || dir != filepath.Dir(app) {
		t.Fatalf("policy dir = %q %v", dir, err)
	}
	if dir, err := connectorsStateDir(&connectorsOptions{}); err != nil || dir != filepath.Dir(app) {
		t.Fatalf("connectors dir = %q %v", dir, err)
	}
	out, err := captureStdout(t, func() error { return runAuth([]string{"status"}) })
	if err != nil || !strings.Contains(out, "credential file: "+app) {
		t.Fatalf("auth status: %v\n%s", err, out)
	}

	// --state-dir and --creds win.
	if p, err := pickCredsPath("/elsewhere"); err != nil || p != def {
		t.Fatalf("with --state-dir: %q %v", p, err)
	}
	if dir, err := policyStateDir("/x/credentials.json", ""); err != nil || dir != "/x" {
		t.Fatalf("with --creds: %q %v", dir, err)
	}

	// A revoked default pairing gives way to the app's; alone, it still says revoked.
	writePairing(t, def, "", "https://idp.invalid", "https://cerea.invalid", "at")
	wantResolved(def)
	writeFile(t, filepath.Join(filepath.Dir(def), revokedMarkerFileName), "app-machine\n")
	wantResolved(app)
	appPairingDir = func() string { return "" }
	wantResolved(def)
	said := captureStderr(t, func() { err = runRun(nil) })
	if err != nil || !strings.Contains(said, "was revoked") {
		t.Fatalf("run: %v\n%s", err, said)
	}
	appPairingDir = func() string { return root }

	// Two app pairings with agents: neither.
	writePairing(t, filepath.Join(root, "galopin-222222222222", "credentials.json"), "", "https://idp.invalid", "https://cerea.invalid", "at")
	wantResolved(def)
}

func TestServiceInstallRefusesTheAppsPairing(t *testing.T) {
	root, _ := appMac(t)
	writePairing(t, filepath.Join(root, "galopin", "credentials.json"), "", "https://idp.invalid", "https://cerea.invalid", "at")
	home := t.TempDir()
	env := &serviceEnv{goos: "darwin", home: home, exe: "/usr/local/bin/galopin", out: os.Stderr}
	err := env.install(nil)
	if err == nil || !strings.Contains(err.Error(), "already runs galopin") {
		t.Fatalf("install = %v", err)
	}
	if fileExists(env.plistPath()) {
		t.Fatal("a LaunchAgent was written")
	}
	for _, args := range [][]string{{"--creds", "/x"}, {"--state-dir=/x"}} {
		if err := refuseAppPairingService(args); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
}

// Many sign-in servers give tokens that say nothing: the account is asked for.
func TestEnrollAsksTheSignInServerForTheAccount(t *testing.T) {
	for name, c := range map[string]struct {
		app  string // the account the app's token belongs to, "" when the server tells of none
		want string
	}{
		"same account":    {app: "u1"},
		"another account": {app: "u2", want: "another account"},
		"cannot be told":  {want: "cannot tell which account"},
	} {
		t.Run(name, func(t *testing.T) {
			root, _ := appMac(t)
			srv := enrollServer(t, "opaque-new")
			inner := srv.Config.Handler
			signIns := 0
			srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/.well-known/openid-configuration":
					_ = json.NewEncoder(w).Encode(map[string]string{
						"token_endpoint": srv.URL + "/token", "device_authorization_endpoint": srv.URL + "/device", "userinfo_endpoint": srv.URL + "/userinfo",
					})
				case "/userinfo":
					sub := map[string]string{"Bearer opaque-new": "u1", "Bearer opaque-app": c.app}[r.Header.Get("Authorization")]
					if sub == "" || c.app == "" {
						w.WriteHeader(http.StatusUnauthorized)
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]string{"sub": sub})
				default:
					if r.URL.Path == "/device" {
						signIns++
					}
					inner.ServeHTTP(w, r)
				}
			})
			app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, "opaque-app")
			before := snapshot(t, filepath.Dir(app))
			out, err := runEnrollSaying(t, appEnrollArgs(srv, srv.URL))
			if c.want == "" {
				if err != nil {
					t.Fatalf("enroll: %v\n%s", err, out)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q", err, c.want)
			}
			if c.app == "" {
				// The app's token was renewed to find out, and nothing else.
				if got, err := loadCredentials(app); signIns != 0 || err != nil || got.Mode != modeConnectors {
					t.Fatalf("%d sign-ins, credentials %+v %v", signIns, got, err)
				}
				return
			}
			sameSnapshot(t, filepath.Dir(app), before)
		})
	}
}

// A pairing the app has set aside after a disconnect is not the app's any more.
func TestEnrollIgnoresAPairingTheAppSetAside(t *testing.T) {
	root, def := appMac(t)
	srv := enrollServer(t, subJWT("u1"))
	aside := writePairing(t, filepath.Join(root, "galopin.unpaired-1700000000000", "credentials.json"), "", srv.URL, srv.URL, subJWT("u1"))
	writePairing(t, filepath.Join(root, "galopin-0123456789ab.unpaired-1700000000000", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
	if p, err := resolveCredsPath(); err != nil || p != def {
		t.Fatalf("resolve = %q %v", p, err)
	}
	before := snapshot(t, filepath.Dir(aside))
	live := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
	if out, err := runEnrollSaying(t, appEnrollArgs(srv, srv.URL)); err != nil {
		t.Fatalf("enroll: %v\n%s", err, out)
	}
	if p, err := resolveCredsPath(); err != nil || p != live {
		t.Fatalf("resolve = %q %v", p, err)
	}
	sameSnapshot(t, filepath.Dir(aside), before)
}

// A failure before the end leaves the app's pairing connectors-only, so enroll can be run again.
func TestAFailedEnrollLeavesTheAppsPairing(t *testing.T) {
	root, _ := appMac(t)
	srv := enrollServer(t, subJWT("u1"))
	app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
	before := readFile(t, app)
	blocked := filepath.Join(writeFile(t, filepath.Join(t.TempDir(), "file"), ""), "opencode.json")
	if out, err := runEnrollSaying(t, appEnrollArgs(srv, "--output", blocked)); err == nil {
		t.Fatalf("enroll wrote below a file:\n%s", out)
	}
	if readFile(t, app) != before {
		t.Fatal("the credentials changed")
	}
	if out, err := runEnrollSaying(t, appEnrollArgs(srv)); err != nil {
		t.Fatalf("second enroll: %v\n%s", err, out)
	}
}

// The user may use the app while the browser is open.
func TestEnrollLooksAgainAfterTheSignIn(t *testing.T) {
	for name, c := range map[string]struct {
		meanwhile func(t *testing.T, dir string)
		want      string
	}{
		"disconnected":    {func(t *testing.T, dir string) { _ = os.Rename(dir, dir+".unpaired-1") }, "disconnected in the Cerea app"},
		"connected again": {func(t *testing.T, dir string) { writeFile(t, filepath.Join(dir, machineIDFileName), "other\n") }, "connected again"},
		"changing": {func(t *testing.T, dir string) {
			writeFileIn(t, filepath.Join(dir, "before-switch", "credentials.json"), "{}")
		}, "in the middle of changing"},
	} {
		t.Run(name, func(t *testing.T) {
			root, _ := appMac(t)
			srv := enrollServer(t, subJWT("u1"))
			app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
			before := readFile(t, app)
			inner := srv.Config.Handler
			srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/token" {
					c.meanwhile(t, filepath.Dir(app))
				}
				inner.ServeHTTP(w, r)
			})
			_, err := runEnrollSaying(t, appEnrollArgs(srv, srv.URL))
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q", err, c.want)
			}
			if name == "disconnected" {
				if fileExists(app) {
					t.Fatal("the pairing was made again")
				}
			} else if readFile(t, app) != before {
				t.Fatal("the credentials changed")
			}
		})
	}
}

// Naming the app's file with --creds has the same protections.
func TestTheAppsPairingByNameIsProtectedToo(t *testing.T) {
	root, _ := appMac(t)
	srv := enrollServer(t, subJWT("someone-else"))
	app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
	before := snapshot(t, filepath.Dir(app))
	if _, err := runEnrollSaying(t, appEnrollArgs(srv, "--creds", app)); err == nil || !strings.Contains(err.Error(), "another account") {
		t.Fatalf("enroll: %v", err)
	}
	if err := runAuth([]string{"login", "--device", "--creds", app}); err == nil || !strings.Contains(err.Error(), "another account") {
		t.Fatalf("auth login: %v", err)
	}
	t.Chdir(filepath.Dir(app))
	if _, err := runEnrollSaying(t, appEnrollArgs(srv, "--creds", "credentials.json")); err == nil || !strings.Contains(err.Error(), "another account") {
		t.Fatalf("enroll with a relative path: %v", err)
	}
	sameSnapshot(t, filepath.Dir(app), before)
}

// The app's own enroll of its pairing, marked and with nobody at the keyboard, is left to the app.
func TestTheAppsOwnEnrollIsLeftToIt(t *testing.T) {
	root, _ := appMac(t)
	srv := enrollServer(t, subJWT("u1"))
	app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, subJWT("u1"))
	writeFileIn(t, filepath.Join(filepath.Dir(app), "before-switch", "credentials.json"), "{}")
	t.Setenv(desktopAppEnv, "1")
	answerStdin(t, "")
	if _, err := runEnrollSaying(t, appEnrollArgs(srv, srv.URL)); err == nil || !strings.Contains(err.Error(), "in the middle of changing") {
		t.Fatalf("without --creds: %v", err)
	}
	if out, err := runEnrollSaying(t, appEnrollArgs(srv, "--creds", app)); err != nil {
		t.Fatalf("the app's own: %v\n%s", err, out)
	}
}

// auth login renews an app sign-in that has ended, which is what it is for.
func TestAuthLoginRenewsTheAppsEndedSignIn(t *testing.T) {
	for name, c := range map[string]struct {
		old, want string
		yes       bool
		asked     int
	}{
		"same account":           {old: subJWT("u1")},
		"another account":        {old: subJWT("u2"), want: "another account"},
		"not told, user says so": {old: "opaque", yes: true, asked: 1},
		"not told, user says no": {old: "opaque", want: "has ended", asked: 1},
	} {
		t.Run(name, func(t *testing.T) {
			root, _ := appMac(t)
			srv := enrollServer(t, subJWT("u1"))
			inner := srv.Config.Handler
			srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/token" && r.FormValue("grant_type") == "refresh_token" {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_grant"})
					return
				}
				inner.ServeHTTP(w, r)
			})
			app := writePairing(t, filepath.Join(root, "galopin", "credentials.json"), modeConnectors, srv.URL, srv.URL, c.old)
			creds, err := loadCredentials(app)
			if err != nil {
				t.Fatal(err)
			}
			creds.ObtainedAt = 1
			if err := saveCredentials(app, creds); err != nil {
				t.Fatal(err)
			}
			asked := 0
			appConfirm = func(string) bool { asked++; return c.yes }
			if c.old == "opaque" {
				_, err := runEnrollSaying(t, appEnrollArgs(srv, srv.URL))
				if err == nil || !strings.Contains(err.Error(), "auth login --creds "+strconv.Quote(app)) {
					t.Fatalf("enroll: %v", err)
				}
			}
			err = runAuth([]string{"login", "--device", "--creds", app})
			if (c.want == "") != (err == nil) || (err != nil && !strings.Contains(err.Error(), c.want)) || asked != c.asked {
				t.Fatalf("auth login: %v, asked %d", err, asked)
			}
			got, err := loadCredentials(app)
			if err != nil || (got.RefreshToken == "new-rt") != (c.want == "") {
				t.Fatalf("credentials: %+v %v", got, err)
			}
		})
	}
}

func TestRunAndServeLeaveTheAppsPairingToTheApp(t *testing.T) {
	root, def := appMac(t)
	writePairing(t, filepath.Join(root, "galopin", "credentials.json"), "", "https://idp.invalid", "https://cerea.invalid", "at")
	for _, revoked := range []bool{false, true} {
		if revoked {
			writePairing(t, def, "", "https://idp.invalid", "https://cerea.invalid", "at")
			writeFile(t, filepath.Join(filepath.Dir(def), revokedMarkerFileName), "app-machine\n")
		}
		for name, run := range map[string]func([]string) error{"run": runRun, "serve": runServe} {
			if err := run(nil); !errors.Is(err, errAppRunsGalopin) {
				t.Errorf("%s, revoked %v: %v", name, revoked, err)
			}
		}
	}
	out, err := captureStdout(t, func() error { return runStatus(nil) })
	if err != nil || !strings.Contains(out, "open the Cerea app, which runs it") {
		t.Errorf("status: %v\n%s", err, out)
	}
}

func TestAppPairingsAreOnlyOnAMac(t *testing.T) {
	t.Setenv("HOME", "/h")
	got := realAppPairingDir()
	want := ""
	if runtime.GOOS == "darwin" {
		want = "/h/Library/Application Support/org.cerea.app.native/computer"
	}
	if got != want {
		t.Fatalf("appPairingDir = %q, want %q", got, want)
	}
}

func TestJWTSub(t *testing.T) {
	if jwtSub(subJWT("u1")) != "u1" || jwtSub("opaque") != "" || jwtSub("a.!!.c") != "" {
		t.Fatal("jwtSub")
	}
}
