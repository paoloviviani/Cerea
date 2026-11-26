package decide

import (
	"path"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// Where a word galopin cannot read could be a FILE the line sends. On a line that
// sends something off the machine, a word it cannot follow (`$F`, `"$(…)"`) is a
// card only in the places a file goes out by name:
//
//	(a) a part that starts with `@` or `<` (curl's and httpie's forms), handled by
//	    blindFileRef on the analysis' unknown words;
//	(b) a redirect source (`< $F`, `<<< "$(cat $F)"`);
//	(c) a file operand of a tool that sends files (scp, rsync, tar, rclone, aws s3
//	    cp, gh gist create, ...) and the value of an option that names one (curl -T,
//	    wget --post-file, gh --body-file, mail -a);
//	(d) the left side of a pipe into an outbound command, when the left command
//	    reads files (cat, base64, gzip ...) and has an operand it cannot read.
//
// A computed word anywhere else (`git push origin $BRANCH`, `gh pr view $n`,
// `--match-head-commit $h`, `--body "$(…)"`, `curl https://x/$id`) names no file the
// line sends and does not ask. Known gap: a file read by a command substitution
// inside an argument (`curl -d "$(cat $F)"`) is not seen when its name is computed.

// wordInfo is what a shell word is made of: its literal text, the literal text
// before its first expansion, and whether it has no expansion at all.
type wordInfo struct {
	lit, pre string
	plain    bool
}

func infoOf(w *syntax.Word) wordInfo {
	var lit, pre strings.Builder
	info := wordInfo{plain: true}
	seen := false
	var walk func(parts []syntax.WordPart)
	walk = func(parts []syntax.WordPart) {
		for _, p := range parts {
			switch x := p.(type) {
			case *syntax.Lit:
				lit.WriteString(x.Value)
				if !seen {
					pre.WriteString(x.Value)
				}
			case *syntax.SglQuoted:
				lit.WriteString(x.Value)
				if !seen {
					pre.WriteString(x.Value)
				}
			case *syntax.DblQuoted:
				walk(x.Parts)
			default:
				info.plain, seen = false, true
			}
		}
	}
	if w != nil {
		walk(w.Parts)
	}
	info.lit, info.pre = lit.String(), pre.String()
	return info
}

// remote is a word that names a place on another machine or a URL (`host:path`,
// `s3://b/$k`): a computed part of it is a destination, not a local file.
func (w wordInfo) remote() bool { return strings.Contains(w.lit, ":") }

// readerCmds read the files they are given and print them.
var readerCmds = map[string]bool{
	"cat": true, "tac": true, "base64": true, "gzip": true, "gunzip": true, "zcat": true, "bzip2": true, "bunzip2": true,
	"xz": true, "zstd": true, "xxd": true, "od": true, "hexdump": true, "head": true, "tail": true, "dd": true, "strings": true,
	"sort": true, "uniq": true, "cut": true, "paste": true, "openssl": true, "sed": true, "awk": true, "jq": true, "grep": true, "rg": true,
}

// blindFileOperand is rules (b), (c) and (d) above for a line the outbound check
// found.
func (pr Protected) blindFileOperand(r Request) bool {
	for _, text := range r.commandTexts() {
		f, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(text), "")
		if err != nil {
			continue
		}
		found := false
		syntax.Walk(f, func(n syntax.Node) bool {
			if found {
				return false
			}
			switch x := n.(type) {
			case *syntax.Redirect:
				if x.Word == nil {
					break
				}
				switch x.Op {
				case syntax.RdrIn, syntax.RdrInOut:
					found = !infoOf(x.Word).plain
				case syntax.WordHdoc:
					found = readsUnknown(x.Word)
				}
			case *syntax.BinaryCmd:
				if (x.Op == syntax.Pipe || x.Op == syntax.PipeAll) && x.Y != nil {
					lo, hi := int(x.Y.Pos().Offset()), int(x.Y.End().Offset())
					if lo >= 0 && lo <= hi && hi <= len(text) && outbound(text[lo:hi]) && readsUnknown(x.X) {
						found = true
					}
				}
			case *syntax.CallExpr:
				found = callSendsUnknownFile(x)
			}
			return !found
		})
		if found {
			return true
		}
	}
	return false
}

// readsUnknown reports a reader command inside n with an operand that cannot be read.
func readsUnknown(n syntax.Node) bool {
	found := false
	syntax.Walk(n, func(m syntax.Node) bool {
		c, ok := m.(*syntax.CallExpr)
		if !ok || found || len(c.Args) < 2 {
			return !found
		}
		name := infoOf(c.Args[0])
		if !name.plain || !readerCmds[path.Base(name.lit)] {
			return true
		}
		for _, a := range c.Args[1:] {
			if ai := infoOf(a); !ai.plain && !strings.HasPrefix(ai.pre, "-") {
				found = true
			}
		}
		return !found
	})
	return found
}

// valueOpts are the options of a tool that take a value which is not a file, so
// the word after one is not an operand.
var valueOpts = map[string]map[string]bool{
	"scp":   {"-P": true, "-i": true, "-l": true, "-o": true, "-F": true, "-J": true, "-c": true, "-S": true},
	"rsync": {"-e": true, "--rsh": true, "--exclude": true, "--include": true, "--port": true, "--bwlimit": true, "--filter": true, "-f": true, "--rsync-path": true},
	"sftp":  {"-P": true, "-i": true, "-l": true, "-o": true, "-F": true, "-J": true, "-c": true, "-S": true, "-b": true},
	"gh": {"-t": true, "--title": true, "-n": true, "--notes": true, "--notes-file": true, "-F": true, "--target": true, "-R": true, "--repo": true,
		"--desc": true, "-f": true, "--filename": true, "--discussion-category": true, "--notes-start-tag": true},
}

// fileOpts are the options whose value names a file the tool sends.
var fileOpts = map[string][]string{
	"curl": {"-T", "--upload-file"}, "wget": {"--post-file", "--body-file"},
	"gh": {"--body-file", "-F", "--input"}, "glab": {"--description-file", "--input"},
	"mail": {"-a", "-A"}, "mailx": {"-a", "-A"}, "mutt": {"-a", "-A"}, "aws": {"--body"},
}

// callSendsUnknownFile is rule (c) for one simple command.
func callSendsUnknownFile(c *syntax.CallExpr) bool {
	if len(c.Args) < 2 {
		return false
	}
	ni := infoOf(c.Args[0])
	if !ni.plain {
		return false
	}
	name := path.Base(ni.lit)
	args := make([]wordInfo, len(c.Args)-1)
	for i, a := range c.Args[1:] {
		args[i] = infoOf(a)
	}
	has := func(ws ...string) bool {
		for _, a := range args {
			if a.plain {
				for _, w := range ws {
					if a.lit == w {
						return true
					}
				}
			}
		}
		return false
	}
	// the value of an option that names a file
	for i, a := range args {
		for _, opt := range fileOpts[name] {
			long := strings.HasPrefix(opt, "--")
			var val wordInfo
			switch {
			case a.pre == opt && a.plain: // `-T $F`: the value is the next word
				if i+1 >= len(args) {
					continue
				}
				val = args[i+1]
			case long && strings.HasPrefix(a.pre, opt+"="): // `--upload-file=$F`
				val = a
			case !long && strings.HasPrefix(a.pre, opt) && (len(a.pre) > len(opt) || !a.plain): // `-T$F`, `-Tx`
				val = a
			default:
				continue
			}
			if val.plain || val.remote() {
				continue
			}
			if name == "gh" && opt == "-F" && strings.Contains(val.lit, "=") {
				continue // `-F key=$v` is a field, `key=@$f` is rule (a)
			}
			return true
		}
	}
	// the file operands of a tool that sends files
	var operands bool
	skipFirst := false
	switch name {
	case "scp", "rsync", "sftp", "lftp", "smbclient", "tar", "zip", "7z", "7za", "cpio", "pax", "azcopy":
		operands = true
	case "rclone":
		operands = has("copy", "sync", "move", "copyto", "moveto", "bisync")
	case "s3cmd":
		operands = has("put", "sync", "cp", "mv")
	case "gsutil":
		operands = has("cp", "rsync", "mv")
	case "aws":
		operands = has("s3") && has("cp", "sync", "mv")
	case "gcloud":
		operands = has("storage") && has("cp", "rsync", "mv")
	case "az":
		operands = has("upload", "upload-batch", "copy", "sync")
	case "kubectl":
		operands = has("cp")
	case "croc", "wormhole":
		operands = has("send")
	case "glab":
		operands = has("snippet")
	case "gh":
		switch {
		case has("gist") && has("create"):
			operands = true
		case has("release") && has("upload", "create"):
			operands, skipFirst = true, true // the tag comes first
		}
	case "http", "https", "xh", "httpie":
		for _, a := range args { // `field@file`
			if !a.plain && strings.Contains(a.lit, "@") {
				return true
			}
		}
	}
	if !operands {
		return false
	}
	skip := valueOpts[name]
	if name == "gh" && has("gist") && !skip["-d"] {
		skip = map[string]bool{"-d": true}
		for k := range valueOpts["gh"] {
			skip[k] = true
		}
	}
	afterSub := name != "gh" && name != "aws" && name != "gcloud" && name != "az" && name != "gsutil" && name != "rclone" && name != "s3cmd" && name != "kubectl" && name != "croc" && name != "wormhole" && name != "glab"
	seenSub, first := afterSub, true
	for i, a := range args {
		if strings.HasPrefix(a.pre, "-") {
			continue
		}
		if i > 0 && strings.HasPrefix(args[i-1].pre, "-") && args[i-1].plain && skip[args[i-1].pre] {
			continue // the value of an option that is not a file
		}
		if !seenSub { // subcommand words (`s3 cp`, `gist create`) come before the operands
			if a.plain && (a.lit == "create" || a.lit == "upload" || a.lit == "cp" || a.lit == "sync" || a.lit == "mv" ||
				a.lit == "copy" || a.lit == "put" || a.lit == "send" || a.lit == "rsync" || a.lit == "snippet" || a.lit == "move" ||
				a.lit == "copyto" || a.lit == "moveto" || a.lit == "bisync" || a.lit == "upload-batch") {
				seenSub = true
			}
			continue
		}
		if skipFirst && first {
			first = false
			continue
		}
		first = false
		if !a.plain && !a.remote() {
			return true
		}
	}
	return false
}
