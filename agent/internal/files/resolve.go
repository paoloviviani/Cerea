package files

// Paths are judged by where they lead, not only as typed: a link that stays
// inside the workspace is followed, and .git and the deny list are applied to
// every folder really passed through. The walk goes one name at a time and
// hands back the handle it checked, so the caller acts on that same folder.

import (
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// maxLinks bounds the links followed in one path, so a loop ends.
const maxLinks = 40

var errLeaves = fmt.Errorf("%w: the path leaves the workspace", ErrForbidden)

// allowed refuses a workspace-relative path, links already resolved, that is in
// .git or on the deny list.
func (s *Service) allowed(real string) error {
	if real == "." {
		return nil
	}
	if isGitDir(real) {
		return errGit
	}
	if s.Redacted(real) {
		return fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	return nil
}

// sameAsGit reports whether info is dir's own .git under another name.
func sameAsGit(dir *os.Root, info fs.FileInfo) bool {
	git, err := dir.Lstat(".git")
	return err == nil && os.SameFile(info, git)
}

var errGit = fmt.Errorf("%w: .git is not shown", ErrForbidden)

func segments(p string) []string {
	var out []string
	for _, seg := range strings.Split(p, "/") {
		if seg != "" && seg != "." {
			out = append(out, seg)
		}
	}
	return out
}

// enter opens the folder name of parent, which info (an Lstat) described. What
// was opened must be that same folder: a name swapped meanwhile is refused.
func enter(parent *os.Root, name string, info fs.FileInfo) (*os.Root, error) {
	sub, err := parent.OpenRoot(name)
	if err != nil {
		return nil, mapFSErr(err)
	}
	got, err := sub.Stat(".")
	if err != nil || !os.SameFile(info, got) {
		sub.Close()
		return nil, fmt.Errorf("%w: the folder changed while it was opened", ErrInvalid)
	}
	return sub, nil
}

type walkMode int

const (
	toDir   walkMode = iota // the path names a folder
	toEntry                 // the last name may be anything
	makeDir                 // toDir, creating the typed folders that are missing
)

// location is where a path leads: the folder's handle (the caller closes it),
// the entry's name in it ("." for the folder itself), its Lstat (toEntry), and
// its real workspace-relative path.
type location struct {
	dir  *os.Root
	name string
	info fs.FileInfo
	real string
}

// walk follows rel (cleaned) through r.
func (s *Service) walk(r *os.Root, rel string, mode walkMode) (location, error) {
	type step struct {
		name  string
		typed bool // from rel itself, not from a link's target
	}
	var queue []step
	for _, seg := range segments(rel) {
		queue = append(queue, step{seg, true})
	}
	var (
		stack []*os.Root
		names []string
		links int
	)
	defer func() {
		for _, h := range stack {
			h.Close()
		}
	}()
	here := func() *os.Root {
		if len(stack) == 0 {
			return r
		}
		return stack[len(stack)-1]
	}
	for len(queue) > 0 {
		seg := queue[0]
		queue = queue[1:]
		if seg.name == ".." {
			if len(stack) == 0 {
				return location{}, errLeaves
			}
			stack[len(stack)-1].Close()
			stack, names = stack[:len(stack)-1], names[:len(names)-1]
			continue
		}
		real := path.Join(path.Join(names...), seg.name)
		info, err := here().Lstat(seg.name)
		if err != nil && mode == makeDir && seg.typed && os.IsNotExist(err) {
			if err := s.allowed(real); err != nil {
				return location{}, err
			}
			if err := here().Mkdir(seg.name, 0o777); err != nil && !os.IsExist(err) {
				return location{}, mapFSErr(err)
			}
			info, err = here().Lstat(seg.name)
		}
		if err != nil {
			return location{}, mapFSErr(err)
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			if links++; links > maxLinks {
				return location{}, fmt.Errorf("%w: too many links", ErrInvalid)
			}
			// The target is only a route: where it leads is walked and checked below.
			target, err := os.Readlink(filepath.Join(r.Name(), filepath.FromSlash(real)))
			if err != nil {
				return location{}, mapFSErr(err)
			}
			if filepath.IsAbs(target) {
				return location{}, errLeaves
			}
			var next []step
			for _, t := range segments(filepath.ToSlash(target)) {
				next = append(next, step{name: t})
			}
			queue = append(next, queue...)
			continue
		}
		if sameAsGit(here(), info) {
			return location{}, errGit
		}
		if mode == toEntry && len(queue) == 0 {
			if err := s.allowed(real); err != nil {
				return location{}, err
			}
			dir, err := here().OpenRoot(".")
			if err != nil {
				return location{}, mapFSErr(err)
			}
			return location{dir: dir, name: seg.name, info: info, real: real}, nil
		}
		if !info.IsDir() {
			return location{}, fmt.Errorf("%w: %s is not a folder", ErrInvalid, real)
		}
		if err := s.allowed(real); err != nil {
			return location{}, err
		}
		sub, err := enter(here(), seg.name, info)
		if err != nil {
			return location{}, err
		}
		stack, names = append(stack, sub), append(names, seg.name)
	}
	dir, err := here().OpenRoot(".")
	if err != nil {
		return location{}, mapFSErr(err)
	}
	loc := location{dir: dir, name: ".", real: orDot(path.Join(names...))}
	if mode == toEntry {
		if loc.info, err = dir.Stat("."); err != nil {
			dir.Close()
			return location{}, mapFSErr(err)
		}
	}
	return loc, nil
}

// openDir opens the folder rel leads to, and says where that really is.
func (s *Service) openDir(r *os.Root, rel string) (*os.Root, string, error) {
	loc, err := s.walk(r, rel, toDir)
	return loc.dir, loc.real, err
}

// openParent opens the folder that holds rel's last name, links on the way
// followed, and judges the name there. The last name itself is not followed.
func (s *Service) openParent(r *os.Root, rel string) (*os.Root, string, error) {
	dir, real, err := s.openDir(r, path.Dir(rel))
	if err != nil {
		return nil, "", err
	}
	real = path.Join(real, path.Base(rel))
	err = s.allowed(real)
	if info, serr := dir.Lstat(path.Base(rel)); err == nil && serr == nil && sameAsGit(dir, info) {
		err = errGit
	}
	if err != nil {
		dir.Close()
		return nil, "", err
	}
	return dir, real, nil
}

// openFile opens the regular file rel leads to, and says where that really is.
func (s *Service) openFile(r *os.Root, rel string) (*os.File, fs.FileInfo, string, error) {
	loc, err := s.walk(r, rel, toEntry)
	if err != nil {
		return nil, nil, "", err
	}
	defer loc.dir.Close()
	if loc.info.IsDir() {
		return nil, nil, "", fmt.Errorf("%w: that is a folder, not a file", ErrInvalid)
	}
	// Checked before opening: opening a pipe would wait for a writer.
	if !loc.info.Mode().IsRegular() {
		return nil, nil, "", fmt.Errorf("%w: not a regular file", ErrInvalid)
	}
	f, err := loc.dir.Open(loc.name)
	if err != nil {
		return nil, nil, "", mapFSErr(err)
	}
	info, err := f.Stat()
	if err != nil || !os.SameFile(loc.info, info) {
		f.Close()
		return nil, nil, "", fmt.Errorf("%w: the file changed while it was being opened", ErrInvalid)
	}
	return f, info, loc.real, nil
}

// openPlain is openFile for a path that must hold no link at all.
func (s *Service) openPlain(r *os.Root, rel string) (*os.File, fs.FileInfo, error) {
	o := s.plainOpener(r)
	defer o.close()
	return o.open(rel)
}

// plainOpener opens such files one after another, keeping the folders of the
// last one open. A kept folder is used again only while its name still leads to
// it, checked from the root down. The caller closes it.
type plainOpener struct {
	s     *Service
	r     *os.Root
	chain []plainFolder
}

type plainFolder struct {
	name string
	info fs.FileInfo
	dir  *os.Root
}

func (s *Service) plainOpener(r *os.Root) *plainOpener { return &plainOpener{s: s, r: r} }

// keep closes the kept folders below the first n.
func (o *plainOpener) keep(n int) {
	for len(o.chain) > n {
		o.chain[len(o.chain)-1].dir.Close()
		o.chain = o.chain[:len(o.chain)-1]
	}
}

func (o *plainOpener) close() { o.keep(0) }

// lstatPlain is what name is in dir, refused when it is a link or git's own.
func lstatPlain(dir *os.Root, name string) (fs.FileInfo, error) {
	info, err := dir.Lstat(name)
	if err != nil {
		return nil, mapFSErr(err)
	}
	if info.Mode()&fs.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: a link is not followed", ErrInvalid)
	}
	if sameAsGit(dir, info) {
		return nil, errGit
	}
	return info, nil
}

// folder opens the folder that segs name, one checked name at a time.
func (o *plainOpener) folder(segs []string) (*os.Root, error) {
	here := o.r
	for i, name := range segs {
		info, err := lstatPlain(here, name)
		if err != nil {
			return nil, err
		}
		if i < len(o.chain) && o.chain[i].name == name && os.SameFile(o.chain[i].info, info) {
			here = o.chain[i].dir
			continue
		}
		o.keep(i)
		real := strings.Join(segs[:i+1], "/")
		if !info.IsDir() {
			return nil, fmt.Errorf("%w: %s is not a folder", ErrInvalid, real)
		}
		if err := o.s.allowed(real); err != nil {
			return nil, err
		}
		if here, err = enter(here, name, info); err != nil {
			return nil, err
		}
		o.chain = append(o.chain, plainFolder{name: name, info: info, dir: here})
	}
	o.keep(len(segs))
	return here, nil
}

// open opens the regular file rel names.
func (o *plainOpener) open(rel string) (*os.File, fs.FileInfo, error) {
	if rel == "." || rel != path.Clean(rel) || !filepath.IsLocal(filepath.FromSlash(rel)) {
		return nil, nil, fmt.Errorf("%w: not a plain file path", ErrInvalid)
	}
	segs := strings.Split(rel, "/")
	dir, err := o.folder(segs[:len(segs)-1])
	if err != nil {
		return nil, nil, err
	}
	name := segs[len(segs)-1]
	info, err := lstatPlain(dir, name)
	if err != nil {
		return nil, nil, err
	}
	if err := o.s.allowed(rel); err != nil {
		return nil, nil, err
	}
	// Checked before opening: opening a pipe would wait for a writer.
	if !info.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("%w: not a regular file", ErrInvalid)
	}
	f, err := dir.Open(name)
	if err != nil {
		return nil, nil, mapFSErr(err)
	}
	got, err := f.Stat()
	if err != nil || !os.SameFile(info, got) {
		f.Close()
		return nil, nil, fmt.Errorf("%w: the file changed while it was being opened", ErrInvalid)
	}
	return f, got, nil
}
