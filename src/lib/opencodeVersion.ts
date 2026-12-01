/**
 * sha256 of the pinned opencode release archives (`OPENCODE_VERSION` in
 * `codeEnrollCommand.ts`), which the served install script (`galopinDist.ts`,
 * `--with-opencode`) verifies before installing. The source of truth is
 * `agent/packaging/opencode-sha256`; this is the copy the script bakes in, kept
 * equal by `codeEnrollCommand.spec.ts`. Change all of them with
 * `agent/packaging/bump-opencode.sh <version>`.
 */
export const OPENCODE_SHA256: Record<string, string> = {
	"opencode-linux-x64.tar.gz": "1bf509e8055b00693bf14d1623fd74712a7c6c107565e2acf38044944e7535d7",
	"opencode-linux-x64-baseline.tar.gz":
		"1bf509e8055b00693bf14d1623fd74712a7c6c107565e2acf38044944e7535d7",
	"opencode-linux-x64-musl.tar.gz":
		"c20fcaac71aec0b6d34c474f5679406862e4cd6dd307a10a2fc8f59b229ac09f",
	"opencode-linux-x64-baseline-musl.tar.gz":
		"c20fcaac71aec0b6d34c474f5679406862e4cd6dd307a10a2fc8f59b229ac09f",
	"opencode-linux-arm64.tar.gz": "6c7390a391917b0c241a1530b2efb40ac7255d9a2c49dd363f5c7dc8178adaeb",
	"opencode-linux-arm64-musl.tar.gz":
		"25523be398c27925efb7265a1834e8544eec9f95ebbf33583ed268f81f726979",
	"opencode-darwin-x64.zip": "59b31589021b96f6817e04c6e4d0ca5ee929233a39e11aec35f1fb89b8277aac",
	"opencode-darwin-x64-baseline.zip":
		"ca22a1deb848ed90fd2bed5536f9ad0257c7273313132f7e3a40bb4461fec098",
	"opencode-darwin-arm64.zip": "81a7abcf4587e2d48ff814206a41ae9ff3937efec155eb4e74d4ba034e678233",
};
