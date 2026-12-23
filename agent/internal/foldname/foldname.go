// Package foldname compares file names the way a disk that ignores case does, so
// that every check of a name treats it alike.
package foldname

import (
	"strings"
	"unicode"
)

// Fold is name in the form two names are compared in: every letter in one case of
// its Unicode folding orbit, and invisible characters dropped.
func Fold(name string) string {
	return strings.Map(func(r rune) rune {
		if unicode.In(r, unicode.Cf, unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector) {
			return -1
		}
		low := r
		for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
			low = min(low, f)
		}
		return low
	}, name)
}

// IsGitDir reports whether name is git's own folder, as many disks open the same
// folder for ".GIT".
func IsGitDir(name string) bool { return Fold(name) == Fold(".git") }
