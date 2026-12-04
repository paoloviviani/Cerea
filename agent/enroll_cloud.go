package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"galopin/internal/fsutil"
	"galopin/internal/workspaces"
)

const cloudEnrollUsage = `galopin cloud-enroll — enroll a hosted environment with the one-time code Cerea minted for it.

Usage:
  galopin cloud-enroll [--cerea URL] [--code-file PATH] [--creds PATH]

A hosted ("cloud") environment has no user to sign in. Cerea mints a one-time code, bound to one
user and one environment and valid for a few minutes, and the sandbox manager hands it to the
container at first start. This command trades it for the environment's own credential, a token
only Cerea's /api/v2/code/cloud endpoints accept. No identity-provider refresh token, password or
Cerea session cookie ever enters the container: gateway access comes from short-lived access
tokens Cerea hands out for that credential, the same way a refresh grant works for a paired
computer.

  --cerea      Cerea's address (default: $GALOPIN_CEREA_URL). https, or http only on a private network.
  --code-file  Read the code from a file instead of $GALOPIN_ENROL_CODE. Never from an argument: a
               command line is visible to every process on the machine.
  --creds      Where the credential is stored (default <config-dir>/galopin/credentials.json).

The code is removed from this process's environment as soon as it is read, so the agent and the
tools it runs never inherit it. It is single-use: a second attempt with it is refused.
`

// cloudGrant is what Cerea's one-time exchange returns for a valid code.
type cloudGrant struct {
	MachineID          string `json:"machineId"`
	MachineName        string `json:"machineName"`
	TokenEndpoint      string `json:"tokenEndpoint"`
	RevocationEndpoint string `json:"revocationEndpoint"`
	RefreshToken       string `json:"refreshToken"`
	ClientID           string `json:"clientId"`
	Gateway            string `json:"gateway"`
	Issuer             string `json:"issuer"`
}

// privateOrLoopbackHost reports whether host is a literal private or loopback address or a
// single-label name (a container's service name): a network the operator controls.
func privateOrLoopbackHost(host string) bool {
	if isLoopbackHost(host) {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsPrivate() || ip.IsLoopback()
	}
	return host != "" && !strings.Contains(host, ".")
}

// cloudURLOK is the transport rule for the exchange: https anywhere, plain http only inside a
// private network, because the code and the credential cross this connection.
func cloudURLOK(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && privateOrLoopbackHost(u.Hostname()))
}

func runCloudEnroll(args []string) error {
	fs := flagSetWithHelp("cloud-enroll", cloudEnrollUsage)
	var cerea, codeFile, creds string
	fs.StringVar(&cerea, "cerea", "", "")
	fs.StringVar(&codeFile, "code-file", "", "")
	fs.StringVar(&creds, "creds", "", "")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected arguments: %s", strings.Join(fs.Args(), " "))
	}
	code := strings.TrimSpace(os.Getenv("GALOPIN_ENROL_CODE"))
	// Out of the environment at once: opencode and every command the agent runs inherit ours.
	_ = os.Unsetenv("GALOPIN_ENROL_CODE")
	if codeFile != "" {
		body, err := os.ReadFile(codeFile)
		if err != nil {
			return fmt.Errorf("reading --code-file: %w", err)
		}
		code = strings.TrimSpace(string(body))
	}
	if code == "" {
		return fmt.Errorf("no enrolment code: set GALOPIN_ENROL_CODE or pass --code-file")
	}
	if cerea == "" {
		cerea = strings.TrimSpace(os.Getenv("GALOPIN_CEREA_URL"))
	}
	cerea = strings.TrimSuffix(cerea, "/")
	if !cloudURLOK(cerea) {
		return fmt.Errorf("Cerea's address %q must be https, or http on a private network", cerea)
	}
	if creds == "" {
		path, err := resolveDefaultCredsPath()
		if err != nil {
			return err
		}
		creds = path
	}
	if fileExists(creds) {
		return fmt.Errorf("%s exists: this environment is already enrolled", creds)
	}
	unlock, err := lockInstanceFor(creds, "cloud-enroll", 0)
	if err != nil {
		return err
	}
	defer unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	grant, err := redeemCloudCode(ctx, cerea, code)
	if err != nil {
		return err
	}
	for name, v := range map[string]string{"tokenEndpoint": grant.TokenEndpoint, "gateway": grant.Gateway} {
		if !cloudURLOK(v) {
			return fmt.Errorf("Cerea named a %s (%q) that is not https or a private-network address: refusing", name, v)
		}
	}
	if grant.RevocationEndpoint != "" && !cloudURLOK(grant.RevocationEndpoint) {
		grant.RevocationEndpoint = ""
	}
	gateway, err := normalizeGateway(grant.Gateway)
	if err != nil {
		return err
	}

	// The same defaults `galopin enroll` has, without any flag typed.
	opts := &enrollOptions{}
	efs, _ := newEnrollFlagSet(opts)
	if err := efs.Parse(nil); err != nil {
		return err
	}
	opts.set = map[string]bool{}
	opts.cloud = grant
	opts.cerea = cerea
	opts.clientID = grant.ClientID
	opts.gateway = gateway
	opts.creds = creds
	opts.yes = true
	opts.discover = true
	opts.defaultGroup = true
	out, err := filepath.Abs(defaultOpencodeConfigPath(creds))
	if err != nil {
		return err
	}
	opts.output = out

	// The first access token, from the same endpoint every later refresh uses: it proves the
	// credential works before anything is written.
	tokens, err := exchange(ctx, grant.TokenEndpoint, url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {grant.RefreshToken},
		"client_id":     {grant.ClientID},
	})
	if err != nil {
		return fmt.Errorf("the new credential did not work at Cerea's token endpoint: %w", err)
	}
	tokens.RefreshToken = grant.RefreshToken
	doc := &discovery{TokenEndpoint: grant.TokenEndpoint, RevocationEndpoint: grant.RevocationEndpoint}
	return finishEnroll(ctx, opts, grant.Issuer, gateway, doc, tokens)
}

// redeemCloudCode trades the one-time code for the environment's credential. A refused code
// (used, expired, unknown) is one error, with no hint of which.
func redeemCloudCode(ctx context.Context, cerea, code string) (*cloudGrant, error) {
	body, _ := json.Marshal(map[string]string{"code": code, "galopinVersion": agentVersion})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cerea+"/api/v2/code/cloud/enrol", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{
		Timeout: 30 * time.Second,
		// The code and the credential never follow a redirect to another origin.
		CheckRedirect: sameOriginRedirects(req.URL),
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("reaching Cerea at %s: %w", cerea, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Cerea refused the enrolment code (HTTP %d): it is used, expired or not for this environment", resp.StatusCode)
	}
	var grant cloudGrant
	if err := json.Unmarshal(raw, &grant); err != nil {
		return nil, fmt.Errorf("Cerea's answer was not understood: %w", err)
	}
	if grant.MachineID == "" || grant.RefreshToken == "" || grant.TokenEndpoint == "" || grant.ClientID == "" || grant.Gateway == "" {
		return nil, fmt.Errorf("Cerea's answer is missing fields")
	}
	return &grant, nil
}

// defaultWorkspaceName and defaultWorkspaceDir are the one workspace a new cloud environment starts
// with: a directory named "workspace" in the home, which is the environment's volume (the root file
// system is read-only; /tmp and /run are memory). The panel needs a workspace to open a session in.
const (
	defaultWorkspaceName   = "workspace"
	defaultWorkspaceMarker = "default-workspace-created"
)

// createDefaultWorkspace makes the environment's first workspace, once. It runs at the end of
// cloud-enroll (the one moment that happens exactly once per environment: a second enrolment is
// refused while credentials.json exists) and leaves a marker beside the credentials, so a workspace
// the user later deletes or renames is never brought back and a repeat never makes a second one.
// A failure is reported and does not fail the enrolment: the credential is already saved, and the
// user can add a workspace by hand.
func createDefaultWorkspace(credsPath string, roots []string) error {
	stateDir := filepath.Dir(credsPath)
	marker := filepath.Join(stateDir, defaultWorkspaceMarker)
	if fileExists(marker) {
		return nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	dir := filepath.Join(home, defaultWorkspaceName)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	reg, err := workspaces.Load(filepath.Join(stateDir, "workspaces.json"))
	if err != nil {
		return err
	}
	if _, err := reg.Create(defaultWorkspaceName, dir, roots); err != nil {
		return err
	}
	return fsutil.WriteFileAtomic(marker, []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o600)
}
