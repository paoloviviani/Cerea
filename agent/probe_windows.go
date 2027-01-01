//go:build windows

package main

import "os/exec"

// killGroupOnCancel leaves the default: there are no process groups to signal.
func killGroupOnCancel(*exec.Cmd) {}
