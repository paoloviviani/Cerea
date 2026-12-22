/**
 * The unique index behind content-addressed blobs (ADR 0152): at most one blob per bucket, owner
 * and sha256. Only rows that carry `metadata.cas.sha256` are indexed, so every other blob (and
 * a content-addressed one still being written, which gets its digest last) is outside it.
 * `$exists: true` is the one partial-index operator MongoDB 4.4 has for this.
 */
export const CAS_INDEX_KEYS = { "metadata.cas.owner": 1, "metadata.cas.sha256": 1 } as const;
export const CAS_INDEX_OPTIONS = {
	unique: true,
	partialFilterExpression: { "metadata.cas.sha256": { $exists: true } },
	name: "cas_owner_sha256",
};
