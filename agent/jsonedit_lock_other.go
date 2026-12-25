//go:build !unix

package main

// lockDir does nothing where galopin does not ship (see lock_other.go).
func lockDir(string) (unlock func(), err error) { return func() {}, nil }
