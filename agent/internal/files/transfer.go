package files

import (
	"fmt"
	"io"
	"os"
)

// MaxTransferBytes is the cap on one files.push / files.pull transfer (PROTOCOL.md §9.3, ADR 0152):
// deliberately above files.write's MaxWriteBytes, below an upload's.
const MaxTransferBytes = 50 << 20

// ReadForPush reads one regular file of the workspace whole, for files.push, and answers its bytes
// and the revision they were read at. Every rule of ReadBytes applies: the path is resolved through
// os.Root, .git and deny-listed paths (and links to them) are forbidden, only a regular file is
// read, at most MaxTransferBytes. The bytes are read once, from one handle, so what is hashed is
// what is sent; a file that changes while it is read is refused (it would be a torn copy).
func (s *Service) ReadForPush(root, rel string) ([]byte, string, error) {
	f, rev, size, err := s.openForPush(root, rel)
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	body := make([]byte, size)
	if _, err := io.ReadFull(f, body); err != nil {
		return nil, "", fmt.Errorf("%w: the file changed while it was read", ErrInvalid)
	}
	after, err := f.Stat()
	if err != nil {
		return nil, "", mapFSErr(err)
	}
	if revisionOf(after) != rev {
		return nil, "", fmt.Errorf("%w: the file changed while it was read", ErrInvalid)
	}
	return body, rev, nil
}

func (s *Service) openForPush(root, rel string) (*os.File, string, int64, error) {
	rel, err := CleanRel(rel)
	if err != nil {
		return nil, "", 0, err
	}
	if rel == "." || isGitDir(rel) {
		return nil, "", 0, fmt.Errorf("%w: not a readable file", ErrInvalid)
	}
	if s.Redacted(rel) {
		return nil, "", 0, fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	r, err := openRoot(root)
	if err != nil {
		return nil, "", 0, err
	}
	defer r.Close()
	if s.redactedThroughLink(root, rel) {
		return nil, "", 0, fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	f, err := r.Open(rel)
	if err != nil {
		return nil, "", 0, mapFSErr(err)
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, "", 0, mapFSErr(err)
	}
	if !info.Mode().IsRegular() {
		f.Close()
		return nil, "", 0, fmt.Errorf("%w: not a regular file", ErrInvalid)
	}
	if info.Size() > MaxTransferBytes {
		f.Close()
		return nil, "", 0, fmt.Errorf("%w: a file is transferred up to %d bytes", ErrTooLarge, MaxTransferBytes)
	}
	return f, revisionOf(info), info.Size(), nil
}

// WriteTransfer is files.pull's write: Write with the transfer cap. The confinement is Write's, word
// for word (inside the workspace root, .git and deny-listed paths forbidden, a symlink never written
// through, the folder must exist, a temp file then a rename keeping the mode, a conflict unless the
// file is still at baseRevision, nil meaning it must not exist).
func (s *Service) WriteTransfer(root, rel string, body []byte, baseRevision *string) (Entry, error) {
	return s.write(root, rel, body, baseRevision, MaxTransferBytes)
}
