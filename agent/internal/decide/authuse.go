package decide

import (
	"regexp"
	"strings"
)

// Secret rules: a credential-store path that a client is given as the value of its
// own authentication or configuration option is local use, not a file being sent
// (`ssh -i ~/.ssh/key host`, `KUBECONFIG=~/.kube/c kubectl get pods`). stripAuthUse
// replaces those values with a placeholder before the credential check; the same path
// as a file operand, a `@file` argument or a redirect source is left alone and still
// asks. Anything it does not recognise stays as written, so the failure is a card.

const authPlaceholder = "AUTH"

var (
	sepRe = regexp.MustCompile(`[|;&\n]+`)
	// the value of an option or assignment: quoted or a bare word
	valRe = `("[^"]*"|'[^']*'|[^\s"']+)`

	envAuthRe = regexp.MustCompile(`\b(GIT_SSH_COMMAND|KUBECONFIG|AWS_SHARED_CREDENTIALS_FILE|AWS_CONFIG_FILE|GOOGLE_APPLICATION_CREDENTIALS)=` + valRe)
	kubeRe    = regexp.MustCompile(`(--kubeconfig|--credential-file-override)(=|\s+)` + valRe)

	sshHeadRe   = regexp.MustCompile(`^\s*(?:[A-Za-z_]\w*=\S*\s+)*(ssh|scp|sftp)\b`)
	rsyncHeadRe = regexp.MustCompile(`^\s*(?:[A-Za-z_]\w*=\S*\s+)*rsync\b`)
	gitHeadRe   = regexp.MustCompile(`^\s*(?:[A-Za-z_]\w*=\S*\s+)*git\b`)

	sshIFRe  = regexp.MustCompile(`(^|\s)(-[iF])\s*` + valRe)
	sshOptRe = regexp.MustCompile(`(-o\s*["']?)(IdentityFile|UserKnownHostsFile|CertificateFile|GlobalKnownHostsFile)(\s*=\s*|\s+)([^\s"']+)`)
	rshRe    = regexp.MustCompile(`(^|\s)(-e\s*|--rsh[=\s]\s*)` + valRe)
	gitCfgRe = regexp.MustCompile(`(-c\s+core\.sshCommand=)` + valRe)
)

func stripAuthUse(text string) string {
	text = envAuthRe.ReplaceAllString(text, "${1}="+authPlaceholder)
	text = kubeRe.ReplaceAllString(text, "${1}${2}"+authPlaceholder)
	var b strings.Builder
	last := 0
	for _, loc := range sepRe.FindAllStringIndex(text, -1) {
		b.WriteString(stripSegment(text[last:loc[0]]))
		b.WriteString(text[loc[0]:loc[1]])
		last = loc[1]
	}
	b.WriteString(stripSegment(text[last:]))
	return b.String()
}

func stripSegment(seg string) string {
	switch {
	case sshHeadRe.MatchString(seg):
		seg = sshIFRe.ReplaceAllString(seg, "${1}${2} "+authPlaceholder)
		seg = sshOptRe.ReplaceAllString(seg, "${1}${2}${3}"+authPlaceholder)
	case rsyncHeadRe.MatchString(seg):
		seg = rshRe.ReplaceAllString(seg, "${1}${2}"+authPlaceholder)
	case gitHeadRe.MatchString(seg):
		seg = gitCfgRe.ReplaceAllString(seg, "${1}"+authPlaceholder)
	}
	return seg
}

// withoutAuthUse is the request with those values replaced.
func withoutAuthUse(r Request) Request {
	if r.Key != "bash" {
		return r
	}
	r.Command = stripAuthUse(r.Command)
	ps := make([]string, len(r.Patterns))
	for i, p := range r.Patterns {
		ps[i] = stripAuthUse(p)
	}
	r.Patterns = ps
	return r
}
