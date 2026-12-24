package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"galopin/internal/workspaces"
)

// fakeCerea is the three endpoints a cloud enrolment touches: the one-time exchange, the token
// endpoint (an OAuth refresh grant on the environment's credential) and the gateway's model list.
type fakeCerea struct {
	srv       *httptest.Server
	redeemed  atomic.Int32
	refreshed atomic.Int32
	code      string
	// rotateTo, when set, is the refresh token the token endpoint hands back.
	rotateTo string
}

func newFakeCerea(t *testing.T) *fakeCerea {
	t.Helper()
	f := &fakeCerea{code: "cenrol_" + strings.Repeat("a", 43)}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v2/code/cloud/enrol", func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Code string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		// one use: the second redemption of the same code is refused
		if body.Code != f.code || f.redeemed.Add(1) > 1 {
			http.Error(w, "no", http.StatusForbidden)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"machineId":          "cloud-0123456789abcdef",
			"machineName":        "Cloud environment",
			"tokenEndpoint":      f.srv.URL + "/api/v2/code/cloud/token",
			"revocationEndpoint": f.srv.URL + "/api/v2/code/cloud/revoke",
			"refreshToken":       "cenv_credential-xyz",
			"clientId":           "opencode-enrollment",
			"gateway":            f.srv.URL + "/v1",
			"issuer":             "",
		})
	})
	mux.HandleFunc("/api/v2/code/cloud/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != "cenv_credential-xyz" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
			return
		}
		f.refreshed.Add(1)
		resp := map[string]any{"access_token": "short-lived-access", "token_type": "Bearer", "expires_in": 600}
		if f.rotateTo != "" {
			resp["refresh_token"] = f.rotateTo
		}
		_ = json.NewEncoder(w).Encode(resp)
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer short-lived-access" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"mock-model","display_name":"Mock","context_window":8000,"max_output_tokens":1000}]}`))
	})
	f.srv = httptest.NewServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func cloudArgs(f *fakeCerea, creds string) []string {
	return []string{"--cerea", f.srv.URL, "--creds", creds}
}

func TestCloudEnrollTradesTheCodeForACredentialWithNoIdPToken(t *testing.T) {
	f := newFakeCerea(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("GALOPIN_ENROL_CODE", f.code)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := runCloudEnroll(cloudArgs(f, creds)); err != nil {
		t.Fatal(err)
	}
	got, err := loadCredentials(creds)
	if err != nil {
		t.Fatal(err)
	}
	if got.RefreshToken != "cenv_credential-xyz" || !strings.HasSuffix(got.TokenEndpoint, "/api/v2/code/cloud/token") {
		t.Errorf("credential = %+v", got)
	}
	if got.Issuer != "" || !got.BillToDefault || got.AccessToken != "short-lived-access" {
		t.Errorf("credential = %+v", got)
	}
	// Cerea named the machine: that id is the one galopin dials with
	id, err := os.ReadFile(filepath.Join(filepath.Dir(creds), machineIDFileName))
	if err != nil || strings.TrimSpace(string(id)) != "cloud-0123456789abcdef" {
		t.Errorf("machine id = %q, %v", id, err)
	}
	// nothing the file system holds contains the one-time code
	filepath.Walk(filepath.Dir(creds), func(p string, info os.FileInfo, _ error) error {
		if info != nil && !info.IsDir() {
			b, _ := os.ReadFile(p)
			if strings.Contains(string(b), f.code) {
				t.Errorf("%s holds the one-time code", p)
			}
		}
		return nil
	})
}

// The guard: the code leaves this process's environment as soon as it is read, so the agent and
// the tools it spawns never inherit it.
// A token endpoint that rotates its refresh token on the first refresh: the
// rotated one is what must be stored, the old one is spent. One that does not
// rotate leaves the credential as it was.
func TestCloudEnrollKeepsARotatedRefreshTokenAndOtherwiseTheOriginal(t *testing.T) {
	for _, tc := range []struct{ name, rotateTo, want string }{
		{"rotated", "cenv_rotated-abc", "cenv_rotated-abc"},
		{"not rotated", "", "cenv_credential-xyz"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeCerea(t)
			f.rotateTo = tc.rotateTo
			t.Setenv("XDG_CONFIG_HOME", t.TempDir())
			t.Setenv("HOME", t.TempDir())
			t.Setenv("GALOPIN_ENROL_CODE", f.code)
			creds := filepath.Join(t.TempDir(), "credentials.json")
			if err := runCloudEnroll(cloudArgs(f, creds)); err != nil {
				t.Fatal(err)
			}
			got, err := loadCredentials(creds)
			if err != nil {
				t.Fatal(err)
			}
			if got.RefreshToken != tc.want {
				t.Errorf("stored refresh token = %q, want %q", got.RefreshToken, tc.want)
			}
		})
	}
}

func TestCloudEnrollCreatesTheDefaultWorkspaceOnceOnTheVolume(t *testing.T) {
	f := newFakeCerea(t)
	home := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", home)
	t.Setenv("GALOPIN_ENROL_CODE", f.code)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := runCloudEnroll(cloudArgs(f, creds)); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, "workspace")
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		t.Fatalf("%s: %v", dir, err)
	}
	stateDir := filepath.Dir(creds)
	reg, err := workspaces.Load(filepath.Join(stateDir, "workspaces.json"))
	if err != nil {
		t.Fatal(err)
	}
	list := reg.List(true)
	resolved, _ := filepath.EvalSymlinks(dir)
	if len(list) != 1 || list[0].Name != "workspace" || list[0].Path != resolved || list[0].Archived {
		t.Fatalf("workspaces = %+v, want one named workspace at %s", list, resolved)
	}
	// A repeat (a restart, a second call) neither duplicates it ...
	if err := createDefaultWorkspace(creds, nil); err != nil {
		t.Fatal(err)
	}
	if reg, _ = workspaces.Load(filepath.Join(stateDir, "workspaces.json")); len(reg.List(true)) != 1 {
		t.Fatalf("a repeat made a second workspace: %+v", reg.List(true))
	}
	// ... nor brings it back once the user has removed it.
	if err := os.WriteFile(filepath.Join(stateDir, "workspaces.json"), []byte("[]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := createDefaultWorkspace(creds, nil); err != nil {
		t.Fatal(err)
	}
	reg, _ = workspaces.Load(filepath.Join(stateDir, "workspaces.json"))
	if _, err := os.Stat(dir); !os.IsNotExist(err) || len(reg.List(true)) != 0 {
		t.Errorf("the default workspace came back after the user removed it")
	}
}

func TestCloudEnrollRemovesTheCodeFromTheEnvironment(t *testing.T) {
	f := newFakeCerea(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("GALOPIN_ENROL_CODE", f.code)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := runCloudEnroll(cloudArgs(f, creds)); err != nil {
		t.Fatal(err)
	}
	if v, ok := os.LookupEnv("GALOPIN_ENROL_CODE"); ok {
		t.Errorf("GALOPIN_ENROL_CODE is still set (%d bytes)", len(v))
	}
	// and also when the exchange fails
	t.Setenv("GALOPIN_ENROL_CODE", "cenrol_wrong")
	if err := runCloudEnroll(cloudArgs(f, filepath.Join(t.TempDir(), "c.json"))); err == nil {
		t.Fatal("a wrong code enrolled")
	}
	if _, ok := os.LookupEnv("GALOPIN_ENROL_CODE"); ok {
		t.Error("the code stayed in the environment after a refusal")
	}
}

func TestCloudEnrollCodeIsSingleUseAndAWrongOneWritesNothing(t *testing.T) {
	f := newFakeCerea(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("GALOPIN_ENROL_CODE", f.code)
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := runCloudEnroll(cloudArgs(f, creds)); err != nil {
		t.Fatal(err)
	}
	// the same code again, into a fresh home: refused
	t.Setenv("GALOPIN_ENROL_CODE", f.code)
	again := filepath.Join(t.TempDir(), "credentials.json")
	err := runCloudEnroll(cloudArgs(f, again))
	if err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("second use: %v", err)
	}
	if fileExists(again) {
		t.Error("a refused code left a credential file")
	}
}

func TestCloudEnrollRefusesAnInsecureCereaAddress(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	for _, bad := range []string{"http://cerea.example.org", "http://8.8.8.8:3000", "ftp://x", "", "cerea.example.org"} {
		t.Setenv("GALOPIN_ENROL_CODE", "cenrol_"+strings.Repeat("b", 43))
		err := runCloudEnroll([]string{"--cerea", bad, "--creds", filepath.Join(t.TempDir(), "c.json")})
		if err == nil || !strings.Contains(err.Error(), "must be https") {
			if bad == "" && err != nil {
				continue // no address at all is refused by the same rule
			}
			t.Errorf("%q: %v", bad, err)
		}
	}
	for _, ok := range []string{"https://cerea.example.org", "http://127.0.0.1:3000", "http://172.17.0.1:3000", "http://cerea-chat:3000"} {
		if !cloudURLOK(ok) {
			t.Errorf("%q should be allowed", ok)
		}
	}
}

func TestCloudEnrollNeedsACodeAndRefusesToReplaceAnEnrolment(t *testing.T) {
	f := newFakeCerea(t)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("GALOPIN_ENROL_CODE", "")
	creds := filepath.Join(t.TempDir(), "credentials.json")
	if err := runCloudEnroll(cloudArgs(f, creds)); err == nil || !strings.Contains(err.Error(), "no enrolment code") {
		t.Fatalf("no code: %v", err)
	}
	if err := os.WriteFile(creds, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GALOPIN_ENROL_CODE", f.code)
	if err := runCloudEnroll(cloudArgs(f, creds)); err == nil || !strings.Contains(err.Error(), "already enrolled") {
		t.Fatalf("existing credential: %v", err)
	}
	if f.redeemed.Load() != 0 {
		t.Error("an enrolled environment spent a code")
	}
}

func TestActivityTouchIgnoresReadsAndThrottles(t *testing.T) {
	dir := t.TempDir()
	a := newActivityTouch(dir)
	for _, op := range []string{"session.list", "workspace.list", "machine.upgrade", "files.read", "session.get", "mcp.list", "permissions.pending"} {
		if opIsActivity(op) {
			t.Errorf("%s counted as activity", op)
		}
	}
	for _, op := range []string{"session.prompt", "session.create", "terminal.open", "files.write", "permission.reply"} {
		if !opIsActivity(op) {
			t.Errorf("%s did not count as activity", op)
		}
	}
	a.touch()
	st1, err := os.Stat(filepath.Join(dir, activityFileName))
	if err != nil {
		t.Fatal(err)
	}
	a.touch() // throttled: no second write inside 20 s
	var nilTouch *activityTouch
	nilTouch.touch() // a nil receiver is a no-op
	if st2, _ := os.Stat(filepath.Join(dir, activityFileName)); !st2.ModTime().Equal(st1.ModTime()) {
		t.Error("touched twice inside the throttle")
	}
}
