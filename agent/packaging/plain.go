package packaging

import "regexp"

var colourCodes = regexp.MustCompile("\x1b\\[[0-9;]*m")

// Plain is what a program printed, without colours. A program asked for its
// version colours the answer when the environment forces it (FORCE_COLOR), even
// into a pipe.
func Plain(out []byte) string {
	return colourCodes.ReplaceAllString(string(out), "")
}
