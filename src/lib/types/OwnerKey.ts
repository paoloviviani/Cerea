import type { ObjectId } from "mongodb";

/**
 * A person's key in a per-user row (ADR 0161): the gateway user id, or the hex of Cerea's own
 * `users._id` on an install with no gateway. A string.
 */
export type PersonId = string;

/**
 * What a per-user row's owner field may hold: the person key, or the `ObjectId` it was written with
 * (until the re-key has moved the row, and for a user it has not mapped yet). Mongo matches either in
 * one `$in`.
 */
export type OwnerKey = ObjectId | PersonId;
