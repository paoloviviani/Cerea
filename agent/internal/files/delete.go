package files

import (
	"errors"
	"fmt"
	"io/fs"
	"path"
)

// Delete removes one regular file, the review's "revert a file the agent
// created". The confinement of Write holds (os.Root, the deny list, .git and a
// symlink is never followed); a directory is refused, and baseRevision must be
// the revision on disk now: anything else is a ConflictError and nothing is
// removed. A file that is already gone is a conflict too (revision nil).
func (s *Service) Delete(root, rel string, baseRevision *string) error {
	rel, err := CleanRel(rel)
	if err != nil {
		return err
	}
	if rel == "." {
		return fmt.Errorf("%w: not a file", ErrInvalid)
	}
	if isGitDir(rel) {
		return fmt.Errorf("%w: .git is not shown", ErrForbidden)
	}
	if s.Redacted(rel) {
		return fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	if baseRevision == nil {
		return fmt.Errorf("%w: baseRevision is required", ErrInvalid)
	}
	r, err := openRoot(root)
	if err != nil {
		return err
	}
	defer r.Close()
	dirRoot, err := r.OpenRoot(path.Dir(rel))
	if err != nil {
		return mapFSErr(err)
	}
	defer dirRoot.Close()
	base := path.Base(rel)
	info, err := dirRoot.Lstat(base)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return &ConflictError{}
	case err != nil:
		return mapFSErr(err)
	case info.Mode()&fs.ModeSymlink != 0:
		return fmt.Errorf("%w: a symlink is not deleted from here", ErrInvalid)
	case info.IsDir():
		return fmt.Errorf("%w: a folder is not deleted from here", ErrInvalid)
	case !info.Mode().IsRegular():
		return fmt.Errorf("%w: not a regular file", ErrInvalid)
	}
	current := revisionOf(info)
	if *baseRevision != current {
		return &ConflictError{Revision: &current}
	}
	if err := dirRoot.Remove(base); err != nil {
		return mapFSErr(err)
	}
	return nil
}
