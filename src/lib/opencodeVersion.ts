/**
 * sha256 of the pinned opencode release archives (`OPENCODE_VERSION` in
 * `codeEnrollCommand.ts`), which the served install script (`galopinDist.ts`,
 * `--with-opencode`) verifies before installing. The source of truth is
 * `agent/packaging/opencode-sha256`; this is the copy the script bakes in, kept
 * equal by `codeEnrollCommand.spec.ts`. Change all of them with
 * `agent/packaging/bump-opencode.sh <version>`.
 */
export const OPENCODE_SHA256: Record<string, string> = {
	"opencode-linux-x64.tar.gz": "140fc95561a32f527cd2508b5e4929df080c218d49865e8b87e11676e0d54541",
	"opencode-linux-x64-baseline.tar.gz":
		"140fc95561a32f527cd2508b5e4929df080c218d49865e8b87e11676e0d54541",
	"opencode-linux-x64-musl.tar.gz":
		"aaccf0335b2a22d6815aafcd968c0f59d611e132b6908e047490fc66e1ba4b0f",
	"opencode-linux-x64-baseline-musl.tar.gz":
		"aaccf0335b2a22d6815aafcd968c0f59d611e132b6908e047490fc66e1ba4b0f",
	"opencode-linux-arm64.tar.gz": "0a0429ab94b2a9ad398f1ebfbf55fc764a0d6ac885cb2ea113833cb823ed0b3d",
	"opencode-linux-arm64-musl.tar.gz":
		"3730ad4390ec5de4848eb852618a1d00fab6939f5f170639af98735bfb913817",
	"opencode-darwin-x64.zip": "c3cbd90451155d45bef3cc5f3ff55bc40d7c3fded988ef08dfc3a0a1b2256f31",
	"opencode-darwin-x64-baseline.zip":
		"2819dfa44df3bb6cf8389a48fd117c9f0b22a95a913bfc8cb93b619402cfdc3e",
	"opencode-darwin-arm64.zip": "e77676b026cac06f8a9866ba9dbc60faaf6146320113cffb173e966a2f4c2ea5",
};
