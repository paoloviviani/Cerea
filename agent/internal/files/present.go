package files

import (
	"fmt"
	"io/fs"
	"os"
	"path"
	"strings"
)

// Presentation is what the show_user tool needs to know about one file before
// it tells Cerea to show it: the same confinement as Read (os.Root, no
// ".." or symlink escape, .git and deny-listed paths refused), without reading
// the bytes.
type Presentation struct {
	Path     string // workspace-relative, "/"-separated, cleaned
	Size     int64
	Revision string
	Mime     string
}

// Present stats rel (a workspace-relative path) for presenting. A symlink is
// followed only while it stays inside the workspace; one that leaves it is
// forbidden, and a deny-listed path is forbidden whatever it links to.
func (s *Service) Present(root, rel string) (Presentation, error) {
	rel, err := CleanRel(rel)
	if err != nil {
		return Presentation{}, err
	}
	if rel == "." || isGitDir(rel) {
		return Presentation{}, fmt.Errorf("%w: not a file that can be shown", ErrInvalid)
	}
	if s.Redacted(rel) {
		return Presentation{}, fmt.Errorf("%w: hidden by this machine's policy", ErrForbidden)
	}
	r, err := openRoot(root)
	if err != nil {
		return Presentation{}, err
	}
	defer r.Close()
	f, info, _, err := s.openFile(r, rel)
	if err != nil {
		return Presentation{}, err
	}
	defer f.Close()
	return Presentation{Path: rel, Size: info.Size(), Revision: revisionOf(info), Mime: mimeOf(rel, kindOfExt(info, rel))}, nil
}

// kindOfExt picks the mime branch without sniffing: images and known text
// extensions get their type, everything else is binary.
func kindOfExt(_ fs.FileInfo, rel string) string {
	switch strings.ToLower(path.Ext(rel)) {
	case ".html", ".htm", ".svg", ".md", ".markdown", ".csv", ".txt", ".json", ".css", ".js":
		return "text"
	}
	return "binary"
}

// OpenRegular opens rel (a workspace-relative path) for reading under the same
// confinement as Present: through os.Root, no ".." or symlink out of the
// workspace, .git and deny-listed paths (also through a link) forbidden,
// regular files only. It is for a caller that sends the bytes somewhere the
// person's explorer would not (the gateway tools); the file stays open after
// the root is closed. The caller closes it.
func (s *Service) OpenRegular(root, rel string) (*os.File, Presentation, error) {
	p, err := s.Present(root, rel)
	if err != nil {
		return nil, Presentation{}, err
	}
	r, err := openRoot(root)
	if err != nil {
		return nil, Presentation{}, err
	}
	defer r.Close()
	f, info, _, err := s.openFile(r, p.Path)
	if err != nil {
		return nil, Presentation{}, err
	}
	// A change between Present and here: judge what is open.
	if info.Size() != p.Size {
		f.Close()
		return nil, Presentation{}, fmt.Errorf("%w: the file changed while it was being opened", ErrInvalid)
	}
	return f, p, nil
}
