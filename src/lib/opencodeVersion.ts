/**
 * sha256 of the pinned opencode release archives (`OPENCODE_VERSION` in
 * `codeEnrollCommand.ts`), which the served install script (`galopinDist.ts`,
 * `--with-opencode`) verifies before installing. The source of truth is
 * `agent/packaging/opencode-sha256`; this is the copy the script bakes in, kept
 * equal by `codeEnrollCommand.spec.ts`. Change all of them with
 * `agent/packaging/bump-opencode.sh <version>`.
 */
export const OPENCODE_SHA256: Record<string, string> = {
	"opencode-linux-x64.tar.gz": "c70a43cb2fbbf9724aaba2c7fa47124f5af434f382083fab01508e08ed51c93c",
	"opencode-linux-x64-baseline.tar.gz":
		"c70a43cb2fbbf9724aaba2c7fa47124f5af434f382083fab01508e08ed51c93c",
	"opencode-linux-x64-musl.tar.gz":
		"c7c28b97a13c04e6c17580cb1c315ba651d0848fa90038e4513c8727e42b1645",
	"opencode-linux-x64-baseline-musl.tar.gz":
		"c7c28b97a13c04e6c17580cb1c315ba651d0848fa90038e4513c8727e42b1645",
	"opencode-linux-arm64.tar.gz": "dabc62db332545a43a8fa176fefd99294527ddf44d882772a6a9b527430a2e9a",
	"opencode-linux-arm64-musl.tar.gz":
		"3ef28ed19de51dacf6011cf5af668b73f589f7515a2e647e947abecf28670c3f",
	"opencode-darwin-x64.zip": "388128cce52ff78f4f28ec72a3d3e99b237c8c474b16bb7e406939d42035644b",
	"opencode-darwin-x64-baseline.zip":
		"b1e114feb0a9cac3b5e575d71f3cf5ed0cc2ac20afba56009fa63c8bfa336918",
	"opencode-darwin-arm64.zip": "c625fe4af6a9351b80f11eecb3932a58484bd3c83dd71dfe4428fbe327317b7b",
};
