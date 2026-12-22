/**
 * The person-key re-key's own progress record (ADR 0161 decision 4): one document, `_id`
 * `PERSON_KEY_MIGRATION_ID`. The migration runner skips any routine that already has a
 * `migrationResults` row (even a failed one), so this migration does not lean on that row: the
 * runner calls it on every start, and it reads this record to know where it stands.
 */
export const PERSON_KEY_MIGRATION_ID = "person-key-v1";

/** `incomplete`: the run ended with rows of mapped users still under the old key (`leftovers`). */
export type PersonKeyMigrationState = "running" | "done" | "incomplete" | "failed";

export interface PersonKeyTargetProgress {
	state: "pending" | "running" | "done";
	/** The last row `_id` whose batch is finished: the next batch starts after it. */
	lastId?: unknown;
	/** Rows whose owner field now holds the person key. */
	rewritten: number;
	/** Rows folded into a row that already held the new key (a collision on a unique index). */
	merged: number;
	/** Rows deleted instead of re-keyed (a target with `drop`). */
	dropped?: number;
	/** Rows whose owner is no user (or a user not yet mappable): left as they were. */
	left: number;
}

export interface PersonKeyMigration {
	_id: typeof PERSON_KEY_MIGRATION_ID;
	state: PersonKeyMigrationState;
	/** `gateway`: rows are re-keyed on the gateway person id. `generic`: no gateway, nothing is re-keyed. */
	mode: "gateway" | "generic";
	startedAt: Date;
	updatedAt: Date;
	finishedAt?: Date;
	/** Users with no gateway id yet, flagged `personKeyPending` and re-keyed at their next login. */
	pendingUsers?: number;
	/** Per `<collection>.<field>`. */
	targets: Record<string, PersonKeyTargetProgress>;
	error?: string;
	/** Unfinished merges with no surviving target account, left for the operator (`resumeMerges`). */
	orphanMerges?: number;
	/** `incomplete` only: per target, the rows of mapped users still under the old key. */
	leftovers?: Record<string, number>;
}
