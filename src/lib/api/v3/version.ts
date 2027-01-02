/**
 * The public API's version facts (ADR 0169, section 3), shared by discovery and the OpenAPI file.
 */
export const API_PATH = "/api/v3";

/** `preview`: breaking changes are allowed and listed in the release notes. `stable`: frozen. */
export const API_STATUS: "preview" | "stable" = "preview";

/**
 * The contract's revision, so an app can tell that a server is older than it needs. Raise it by one
 * in the first change after a release that alters `docs/api/openapi-v3.json` (CI checks).
 */
export const API_REVISION = 11;
