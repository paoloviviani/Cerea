package files

import (
	"io/fs"
	"os"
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

// keepCreated gives tmp the creation date of old. It goes by the open file, as
// the attributes do: the name of a folder opened inside a root is not a path.
// golang.org/x/sys has no Fsetattrlist, so this is the system call itself.
func keepCreated(old fs.FileInfo, tmp *os.File) {
	st, ok := old.Sys().(*syscall.Stat_t)
	if !ok {
		return
	}
	created := unix.Timespec{Sec: st.Birthtimespec.Sec, Nsec: st.Birthtimespec.Nsec}
	list := unix.Attrlist{Bitmapcount: unix.ATTR_BIT_MAP_COUNT, Commonattr: unix.ATTR_CMN_CRTIME}
	_, _, _ = unix.Syscall6(unix.SYS_FSETATTRLIST, tmp.Fd(), uintptr(unsafe.Pointer(&list)),
		uintptr(unsafe.Pointer(&created)), unsafe.Sizeof(created), 0, 0)
}
