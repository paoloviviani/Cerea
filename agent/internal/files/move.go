package files

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"strings"

	"galopin/internal/foldname"
)

// ErrExists is a Move or Mkdir whose target is already there.
var ErrExists = errors.New("exists")

// Mkdir creates the folder rel and every missing folder above it, each one
// confined to the root (os.Root: no "..", no symlink out). An existing folder
// is fine; an existing file in the way is invalid. Deny-listed and .git names
// are forbidden.
func (s *Service) Mkdir(root, rel string) error {
	rel, err := CleanRel(rel)
	if err != nil {
		return err
	}
	if rel == "." {
		return nil
	}
	if isGitDir(rel) {
		return fmt.Errorf("%w: .git is not shown", ErrForbidden)
	}
	if s.Redacted(rel) {
		return fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	r, err := openRoot(root)
	if err != nil {
		return err
	}
	defer r.Close()
	loc, err := s.walk(r, rel, makeDir)
	if err != nil {
		return err
	}
	return loc.dir.Close()
}

func orDot(s string) string {
	if s == "" {
		return "."
	}
	return s
}

// Move renames fromRel to toRel inside one root, never replacing what is at
// toRel: where the system can, the rename itself refuses (renameat2 with
// RENAME_NOREPLACE), so a file that appears meanwhile is not lost. A symlink is
// moved as itself, never followed. The destination's folder must exist. Both
// names are checked against the deny list and .git, and a folder that holds a
// denied path stays where it is: a pattern may name the folders above a file.
func (s *Service) Move(root, fromRel, toRel string) error {
	fromRel, err := CleanRel(fromRel)
	if err != nil {
		return err
	}
	toRel, err = CleanRel(toRel)
	if err != nil {
		return err
	}
	if fromRel == "." || toRel == "." {
		return fmt.Errorf("%w: the folder itself cannot be moved", ErrInvalid)
	}
	for _, rel := range []string{fromRel, toRel} {
		if isGitDir(rel) {
			return fmt.Errorf("%w: .git is not shown", ErrForbidden)
		}
		if s.Redacted(rel) {
			return fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
		}
	}
	if fromRel == toRel {
		return fmt.Errorf("%w: the source and the destination are the same", ErrInvalid)
	}
	if strings.HasPrefix(toRel+"/", fromRel+"/") {
		return fmt.Errorf("%w: a folder cannot move into itself", ErrInvalid)
	}
	r, err := openRoot(root)
	if err != nil {
		return err
	}
	defer r.Close()
	if _, err := r.Lstat(fromRel); err != nil {
		return mapFSErr(err)
	}
	fromDir, fromReal, err := s.openParent(r, fromRel)
	if err != nil {
		return err
	}
	defer fromDir.Close()
	toDir, _, err := s.openParent(r, toRel)
	if err != nil {
		return err
	}
	defer toDir.Close()
	if _, err := toDir.Lstat(path.Base(toRel)); err == nil {
		return fmt.Errorf("%w: %s already exists; a move never replaces it", ErrExists, toRel)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return mapFSErr(err)
	}
	if err := s.holdsNoDenied(fromDir, path.Base(fromRel), fromReal); err != nil {
		if errors.Is(err, fs.ErrPermission) {
			return errUnread("the folder")
		}
		return err
	}
	if err := renameNoReplace(fromDir, path.Base(fromRel), toDir, path.Base(toRel)); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return fmt.Errorf("%w: %s already exists; a move never replaces it", ErrExists, toRel)
		}
		if errors.Is(err, fs.ErrNotExist) {
			return mapFSErr(err)
		}
		return err
	}
	return nil
}

// errUnread refuses the move of a folder that cannot be checked all the way down.
func errUnread(what string) error {
	return fmt.Errorf("%w: %s could not be read, so the folder cannot be moved", ErrForbidden, what)
}

// holdsNoDenied refuses when name, at real, is a folder with a denied path
// somewhere under it. Links are not followed: they move as themselves.
func (s *Service) holdsNoDenied(parent *os.Root, name, real string) error {
	info, err := parent.Lstat(name)
	if err != nil {
		return mapFSErr(err)
	}
	if !info.IsDir() || len(s.deny) == 0 {
		return nil
	}
	dir, err := enter(parent, name, info)
	if err != nil {
		return err
	}
	defer dir.Close()
	entries, err := fs.ReadDir(dir.FS(), ".")
	if err != nil {
		return mapFSErr(err)
	}
	for _, e := range entries {
		if foldname.IsGitDir(e.Name()) {
			continue
		}
		child := path.Join(real, e.Name())
		if s.Redacted(child) {
			return fmt.Errorf("%w: the folder holds a file hidden by this machine's policy, so it cannot be moved", ErrForbidden)
		}
		if e.IsDir() {
			if err := s.holdsNoDenied(dir, e.Name(), child); err != nil {
				if errors.Is(err, fs.ErrPermission) {
					return errUnread("a subfolder")
				}
				return err
			}
		}
	}
	return nil
}
