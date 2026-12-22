package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"

	"galopin/internal/files"
	"galopin/internal/link"
	"galopin/internal/transfer"
)

// files.push and files.pull (PROTOCOL.md §9.3, ADR 0152): a file moves between the workspace and
// Cerea over HTTPS on Cerea's own origin with a ticket Cerea minted, not as base64 on the link.
//
//   - files.push reads the file under the files policy, confinement and deny list (the read side of
//     files.download), refuses a secret file, uploads it (tus, resumable) and answers what it read.
//   - files.pull downloads (Range, resumable), checks the sha256 Cerea named, and writes with
//     files.write's confinement, word for word, behind the fileWrite policy, only while the file is
//     still at ifRevision (conflict with details.revision otherwise). Up to 50 MiB.
//
// Approval is the policy gate, like every file op: there is no per-call card. Each attempt that
// reaches a workspace is one audit line: the op, path, size and outcome, never a byte or the ticket.

var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// AttachTransfer gives the machine Cerea's origin (from enrolment) and its id, for the transfer ops.
func (mc *machine) AttachTransfer(origin, machineID string, httpClient *http.Client) {
	mc.xfer = &transfer.Client{Origin: strings.TrimSuffix(origin, "/"), MachineID: machineID, HTTP: httpClient}
}

func (mc *machine) opFilesTransfer(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	if !mc.pol.FilesAllowed() {
		mc.audit.refusal(op, "files off by machine policy")
		return nil, opErrf("forbidden", "this machine was enrolled with --no-files: re-enroll without it to move files here")
	}
	if op == "files.pull" && !mc.pol.FileWriteAllowed() {
		mc.audit.refusal(op, "file write denied by machine policy")
		return nil, opErrf("forbidden", "file saving is off on this machine: run `galopin policy set --allow-file-write` (or re-enroll without --no-file-write) to receive files here")
	}
	var a struct {
		WorkspaceID string          `json:"workspaceId"`
		Path        string          `json:"path"`
		Ticket      string          `json:"ticket"`
		MaxBytes    int64           `json:"maxBytes"`
		SHA256      string          `json:"sha256"`
		Size        *int64          `json:"size"`
		IfRevision  json.RawMessage `json:"ifRevision"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, invalidArgs(err)
	}
	if a.Ticket == "" {
		return nil, opErrf("invalid", "ticket is required")
	}
	if mc.xfer == nil {
		return nil, opErrf("unavailable", "this machine does not know Cerea's address: re-run 'galopin enroll'")
	}
	w, ok := mc.workspaces.Get(a.WorkspaceID)
	if !ok {
		return nil, notFound("workspace")
	}
	// From here the call has reached a workspace: whatever refuses it is one audit line, as
	// files.write's are (the path as sent when it does not even clean).
	refuse := func(shown string, operr *link.OpError) (any, *link.OpError) {
		mc.audit.fileTransfer(w.ID, op, shown, 0, operr.Code)
		return nil, operr
	}
	rel, err := files.CleanRel(a.Path)
	if err != nil {
		return refuse(auditPathForm(a.Path), filesErr(err))
	}
	// Secret files are refused in both directions, whatever the deny list says (ADR 0152).
	if rel == "." {
		return refuse(a.Path, opErrf("invalid", "not a file"))
	}
	if name, secret := mc.protected.SecretFile(w.Path, filepath.Join(w.Path, filepath.FromSlash(rel))); secret {
		mc.audit.fileTransfer(w.ID, op, rel, 0, "forbidden")
		return nil, opErrf("forbidden", "%q holds secrets (%s), so it is never moved to or from Cerea", rel, name)
	}
	if op == "files.push" {
		return mc.filesPush(ctx, w.ID, w.Path, rel, a.Ticket, a.MaxBytes)
	}
	if a.Size == nil || *a.Size < 0 || *a.Size > files.MaxTransferBytes {
		if a.Size != nil && *a.Size > files.MaxTransferBytes {
			return refuse(rel, opErrf("too_large", "a file is received up to %d bytes", files.MaxTransferBytes))
		}
		return refuse(rel, opErrf("invalid", "size is required"))
	}
	sum := strings.ToLower(a.SHA256)
	if !sha256Hex.MatchString(sum) {
		return refuse(rel, opErrf("invalid", "sha256 must be 64 hex digits"))
	}
	if len(a.IfRevision) == 0 {
		return refuse(rel, opErrf("invalid", "ifRevision is required (null: the file must not exist yet)"))
	}
	var ifRev *string
	if err := json.Unmarshal(a.IfRevision, &ifRev); err != nil {
		return refuse(rel, opErrf("invalid", "ifRevision must be a string or null"))
	}
	return mc.filesPull(ctx, w.ID, w.Path, rel, a.Ticket, sum, *a.Size, ifRev)
}

// maxAuditRawPath caps how much of a path that does not even clean is logged.
const maxAuditRawPath = 256

// auditPathForm is a raw path as one audit line may carry it: cut to maxAuditRawPath runes.
func auditPathForm(p string) string {
	if r := []rune(p); len(r) > maxAuditRawPath {
		return string(r[:maxAuditRawPath]) + "…"
	}
	return p
}

func transferErr(err error) *link.OpError {
	switch {
	case errors.Is(err, transfer.ErrTicket):
		return opErrf("forbidden", "%v", err)
	case errors.Is(err, transfer.ErrTooLarge):
		return opErrf("too_large", "%v", err)
	case errors.Is(err, transfer.ErrHashMismatch):
		return opErrf("backend", "%v", err)
	}
	return opErrf("unavailable", "%v", err)
}

func (mc *machine) filesPush(ctx context.Context, wsID, root, rel, ticket string, maxBytes int64) (any, *link.OpError) {
	body, rev, err := mc.files.ReadForPush(root, rel)
	if err != nil {
		operr := filesErr(err)
		mc.audit.fileTransfer(wsID, "files.push", rel, 0, operr.Code)
		return nil, operr
	}
	if maxBytes > 0 && int64(len(body)) > maxBytes {
		mc.audit.fileTransfer(wsID, "files.push", rel, len(body), "too_large")
		return nil, opErrf("too_large", "the file is %d bytes; this transfer allows %d", len(body), maxBytes)
	}
	if err := mc.xfer.Push(ctx, ticket, body); err != nil {
		operr := transferErr(err)
		mc.audit.fileTransfer(wsID, "files.push", rel, len(body), operr.Code)
		return nil, operr
	}
	mc.audit.fileTransfer(wsID, "files.push", rel, len(body), "ok")
	return map[string]any{"sha256": transfer.Sum(body), "size": len(body), "revision": rev}, nil
}

func (mc *machine) filesPull(ctx context.Context, wsID, root, rel, ticket, sum string, size int64, ifRev *string) (any, *link.OpError) {
	fail := func(err error) (any, *link.OpError) {
		var operr *link.OpError
		if errors.Is(err, transfer.ErrTicket) || errors.Is(err, transfer.ErrTooLarge) || errors.Is(err, transfer.ErrHashMismatch) {
			operr = transferErr(err)
		} else {
			operr = filesErr(err)
		}
		mc.audit.fileTransfer(wsID, "files.pull", rel, int(size), operr.Code)
		return nil, operr
	}
	// Refuse what the write would refuse, and a stale revision, before any byte is downloaded (a
	// finished download uses the ticket up).
	if mc.files.Redacted(rel) {
		return fail(files.ErrForbidden)
	}
	if cur, err := mc.files.Stat(root, rel); err == nil {
		if ifRev == nil || *ifRev != cur.Revision {
			rev := cur.Revision
			return fail(&files.ConflictError{Revision: &rev})
		}
	} else if errors.Is(err, files.ErrNotFound) {
		if ifRev != nil {
			return fail(&files.ConflictError{})
		}
	} else {
		return fail(err)
	}
	body, err := mc.xfer.Pull(ctx, ticket, sum, size, files.MaxTransferBytes)
	if err != nil {
		return fail(err)
	}
	entry, err := mc.files.WriteTransfer(root, rel, body, ifRev)
	if err != nil {
		return fail(err)
	}
	mc.audit.fileTransfer(wsID, "files.pull", rel, len(body), "ok")
	return map[string]any{"entry": entry, "sha256": sum, "size": len(body)}, nil
}
