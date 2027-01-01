package main

import "galopin/internal/backend"

// useBack replaces a test machine's agents with b.
func (mc *machine) useBack(b backend.Backend) { mc.engines = enginesOf(b) }
