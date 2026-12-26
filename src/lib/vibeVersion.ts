/**
 * The Mistral Vibe release galopin supports as an engine and the sha256 of its
 * dependency lock (every package pinned by hash, for Linux and macOS on amd64 and
 * arm64). The source of truth is `agent/packaging/vibe-version` and
 * `agent/packaging/vibe-requirements.txt`; this is the copy the served install
 * script (`galopinDist.ts`) bakes in, kept equal by `vibeVersion.spec.ts`. Change
 * all three with `agent/packaging/bump-vibe.sh <version>`.
 */
export const VIBE_VERSION = "3.2.9";

/** sha256 (hex) of `vibe-requirements.txt`, which galopin's dist serves. */
export const VIBE_LOCK_SHA256 = "f5e730c11c4152fda39bf1c8d008727b7d15ff2c0ee7ad7eb6e2d0e389c837e1";
