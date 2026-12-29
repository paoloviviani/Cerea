package files

import (
	"io/fs"
	"os"
	"strings"
)

// aclAttr is the file's POSIX access list.
const aclAttr = "system.posix_acl_access"

// keptAttr: the user's own attributes and the access list. The rest (security
// labels, capabilities) belongs to the system.
func keptAttr(name string) bool {
	return strings.HasPrefix(name, "user.") || name == aclAttr
}

// keepCreated does nothing: Linux has no way to set a file's creation date.
func keepCreated(*os.Root, fs.FileInfo, string) {}
