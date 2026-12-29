package files

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

func created(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Sys().(*syscall.Stat_t).Birthtimespec.Sec
}

func TestAReplacedFileKeepsItsAttributesAndCreationDate(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "sub", "deep", "a.txt")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	const name = "com.apple.metadata:_kMDItemUserTags"
	if err := unix.Setxattr(path, name, []byte("red"), 0); err != nil {
		t.Fatal(err)
	}
	long := unix.Timespec{Sec: time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC).Unix()}
	list := unix.Attrlist{Bitmapcount: unix.ATTR_BIT_MAP_COUNT, Commonattr: unix.ATTR_CMN_CRTIME}
	if err := unix.Setattrlist(path, &list, unsafe.Slice((*byte)(unsafe.Pointer(&long)), unsafe.Sizeof(long)), 0); err != nil {
		t.Fatal(err)
	}
	s := New(nil)
	st, err := s.Stat(root, "sub/deep/a.txt")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Write(root, "sub/deep/a.txt", []byte("new"), &st.Revision); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 16)
	n, err := unix.Getxattr(path, name, buf)
	if err != nil || string(buf[:n]) != "red" {
		t.Fatalf("the attribute is %q, %v", buf[:max(n, 0)], err)
	}
	if got := created(t, path); got != long.Sec {
		t.Fatalf("created %d, want %d", got, long.Sec)
	}
}
