//go:build !linux && !darwin

package files

import (
	"io/fs"
	"os"
)

// keepAttrs does nothing here: only Linux and macOS attributes are copied.
func keepAttrs(*os.Root, string, fs.FileInfo, *os.File, string) {}
