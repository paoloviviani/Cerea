/**
 * The goose release galopin supports as an engine (ADR 0110) and the sha256 of
 * its official release archives (upstream publishes none, so they are recorded
 * here). The source of truth is `agent/packaging/goose-version` and
 * `agent/packaging/goose-sha256`; this is the copy the served install script
 * (`galopinDist.ts`) bakes in, kept equal by `gooseVersion.spec.ts`. Change all
 * three with `agent/packaging/bump-goose.sh <version>`.
 */
export const GOOSE_VERSION = "1.61.1";

/** Archive name -> sha256 (hex). */
export const GOOSE_SHA256: Record<string, string> = {
	"goose-aarch64-apple-darwin.tar.gz":
		"e9e697504fbf0df389ebff883fd12cc675da654239b1d2d9825addcfa373f6c8",
	"goose-aarch64-unknown-linux-gnu.tar.gz":
		"f1ce19c3358df0b0270c844908bb08f5ca246f64692c5b95aeecbaa783dd925f",
	"goose-x86_64-apple-darwin.tar.gz":
		"9e8b22ed662464357f7af6c1cf88863eb4543fe9c68ed1a61194aa48105427c2",
	"goose-x86_64-unknown-linux-gnu.tar.gz":
		"f578c76447adf07f561201f1984318accc8f907f53e8bc07c350fe31b9c4264b",
};
