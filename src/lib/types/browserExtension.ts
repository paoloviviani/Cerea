/**
 * The Cerea browser extension's identity (ADR 0149). The manifest's `key` fixes the unpacked
 * extension's ID, so the server can name exactly this one (the link's Origin check and
 * `frame-ancestors`). Only the public key exists: an unpacked extension needs no private one, and
 * none is kept. No imports, so the extension's build can read this file as it is.
 */

/** The manifest's `key`: the public key, base64 DER (SubjectPublicKeyInfo). */
export const BROWSER_EXTENSION_KEY =
	"MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoRwr8s7jIiwwDzwEyvqQnyNWyGrodZRtWWTyC7iyL4Ys31EZLFgDi9x5c9MjX2l1oqfQRo5B6CKhtcuO3MCTh2tYQqlZ9gyj4sk7YE3D4bDho2ChsGCVazLYyTwbAcj/CWbMgRcEv+4JSDkJ293lDgCOR7nriVP1L7RO3MQcKyUHhAXfQg/465O1Iyagz0olai8k1e63iDxFUO+cnvR2zj+K54ahrBFCOATZubclmandkklkhLnX9RVWIA2t/lS5Ki2Yyqo7u3axZMRfYJYXD9FYfKwG/w26HB8JKffhPLY6A8I8Qh0dc0kiP+DD31fyEvXLLTHncOVRbEijyYGHeQIDAQAB";

/** Derived from the key: SHA-256 of its DER bytes, the first 32 hex digits written a to p. */
export const BROWSER_EXTENSION_ID = "lpegnjpncoplgdembkpmngfimliiphaj";
