//go:build linux || darwin

package files

import (
	"io/fs"
	"os"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// keepAttrs copies to tmp, the file about to replace base in dir, what a mode
// does not carry: the extended attributes and, on macOS, the creation date. old
// is what base was when it was checked. It is best effort: a file that cannot be
// opened for reading, or an attribute that cannot be copied, does not stop the
// save.
func keepAttrs(dir *os.Root, base string, old fs.FileInfo, tmp *os.File, tmpName string) {
	// Never a link's target, and never waiting on a pipe put in the file's place.
	f, err := dir.OpenFile(base, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(info, old) {
		return
	}
	copyXattrs(int(f.Fd()), int(tmp.Fd()))
	keepCreated(dir, info, tmpName)
}

func copyXattrs(from, to int) {
	names := readAttr(func(b []byte) (int, error) { return unix.Flistxattr(from, b) })
	var last []string
	for _, name := range strings.Split(string(names), "\x00") {
		switch {
		case name == "" || !keptAttr(name):
		// An access list can take away the right to set the others: it goes last.
		case name == aclAttr:
			last = append(last, name)
		default:
			copyXattr(from, to, name)
		}
	}
	for _, name := range last {
		copyXattr(from, to, name)
	}
}

func copyXattr(from, to int, name string) {
	value := readAttr(func(b []byte) (int, error) { return unix.Fgetxattr(from, name, b) })
	if value != nil {
		_ = unix.Fsetxattr(to, name, value, 0)
	}
}

// readAttr asks get for the size and then for the bytes; nil when it cannot.
func readAttr(get func([]byte) (int, error)) []byte {
	size, err := get(nil)
	if err != nil || size < 0 {
		return nil
	}
	b := make([]byte, size)
	if size == 0 {
		return b
	}
	n, err := get(b)
	if err != nil {
		return nil
	}
	return b[:n]
}
