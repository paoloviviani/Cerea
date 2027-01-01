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
//   - files.push reads the file under the confinement and deny list (the read side of
//     files.download), uploads it (tus, resumable) and answers what it read. Secret files are
//     the user's to copy (ADR 0180), except with `bundled` (a file that goes along with a page,
//     which nobody picked).
//   - files.pull downloads (Range, resumable), checks the sha256 Cerea named, and writes with
//     files.write's confinement, word for word, only while the file is
//     still at ifRevision (conflict with details.revision otherwise). Up to 50 MiB.
//
// There is no per-call card, like every file op. Each attempt that
// reaches a workspace is one audit line: the op, path, size and outcome, never a byte or the ticket.

var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

// AttachTransfer gives the machine Cerea's origin (from enrolment) and its id, for the transfer ops.
func (mc *machine) AttachTransfer(origin, machineID string, httpClient *http.Client) {
	mc.xfer = &transfer.Client{Origin: strings.TrimSuffix(origin, "/"), MachineID: machineID, HTTP: httpClient}
}

func (mc *machine) opFilesTransfer(ctx context.Context, op string, args json.RawMessage) (any, *link.OpError) {
	var a struct {
		WorkspaceID string          `json:"workspaceId"`
		Path        string          `json:"path"`
		Ticket      string          `json:"ticket"`
		MaxBytes    int64           `json:"maxBytes"`
		SHA256      string          `json:"sha256"`
		Size        *int64          `json:"size"`
		IfRevision  json.RawMessage `json:"ifRevision"`
		Bundled     bool            `json:"bundled"`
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
	if rel == "." {
		return refuse(a.Path, opErrf("invalid", "not a file"))
	}
	abs := filepath.Join(w.Path, filepath.FromSlash(rel))
	// galopin's own files never leave the computer (a pull's write is refused by refuseOwn).
	if op == "files.push" && mc.ownFile(abs) {
		return refuse(rel, opErrf("forbidden", "%q is one of galopin's own files, so it is never copied to Cerea", rel))
	}
	// A page's own files are copied without the user choosing them: no secret goes that way.
	if op == "files.push" && a.Bundled {
		if _, secret := mc.protected.SecretFile(w.Path, abs); secret || mc.modelFiles.Redacted(rel) || mc.protectedFile(w.Path, abs) {
			return refuse(rel, opErrf("forbidden", "%q holds secrets, so it is not copied along with a page", rel))
		}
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
	if err := mc.refuseOwn(root, rel); err != nil {
		return fail(err)
	}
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
