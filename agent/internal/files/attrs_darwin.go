package files

import (
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// macOS access lists (ACLs) are not extended attributes and can only be read and
// written through the C library, which this build (CGO_ENABLED=0) does not use:
// a replaced file does not keep them.
const aclAttr = ""

// keptAttr: every attribute that can be read (Finder tags and comments among
// them).
func keptAttr(string) bool { return true }

// keepCreated gives the file tmpName in dir the creation date of old.
func keepCreated(dir *os.Root, old fs.FileInfo, tmpName string) {
	st, ok := old.Sys().(*syscall.Stat_t)
	if !ok {
		return
	}
	created := unix.Timespec{Sec: st.Birthtimespec.Sec, Nsec: st.Birthtimespec.Nsec}
	list := unix.Attrlist{Bitmapcount: unix.ATTR_BIT_MAP_COUNT, Commonattr: unix.ATTR_CMN_CRTIME}
	buf := unsafe.Slice((*byte)(unsafe.Pointer(&created)), unsafe.Sizeof(created))
	_ = unix.Setattrlist(filepath.Join(dir.Name(), tmpName), &list, buf, unix.FSOPT_NOFOLLOW)
}
