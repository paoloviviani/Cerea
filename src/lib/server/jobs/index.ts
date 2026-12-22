/**
 * The jobs module (ADR 0153): what every durable runner in Cerea does the same way, over the lease
 * primitive (`lease.ts`). A runner keeps its own rows, states and names (`JobFields` says where the
 * lease and the attempt count live on them) and uses this for the parts that were written four
 * times:
 *
 * - `claim`: one atomic `findOneAndUpdate` takes a due row, or a row whose lease ran out, with the
 *   attempt counted. Two instances racing for a row produce one winner.
 * - `giveUp`: rows whose lease ran out with no attempts left go to the runner's dead state, set by
 *   the runner (`set`), not run again.
 * - `keepAlive`: the heartbeat that renews the lease while the work runs, and says when it was lost.
 * - `every`: the loop, stopped between passes (no new pass starts once stopped; a pass already
 *   running finishes on its own).
 *
 * Retries are the runner's: the lease running out is the retry trigger, and a runner that puts a
 * row back for later (`requeue`, `deferClaim`) says when. Nothing here adds a delay of its own.
 */

import type { Collection, Document, Filter, Sort, WithId } from "mongodb";
import { logger } from "#lib/server/logger.ts";
import { onExit } from "#lib/server/exitHandler.ts";
import { clear, expired, take, type LeaseFields } from "./lease";

export * as lease from "./lease";

export interface JobFields extends LeaseFields {
	/** The attempt counter: bumped by every claim. */
	attempts?: string;
}

/**
 * Take one row matching `filter` (which says what is due, and what counts as expired: see
 * `lease.expired`) for `owner`. `set` is the runner's own state change, written in the same update.
 */
export async function claim<T extends Document>(
	coll: Collection<T>,
	f: JobFields,
	o: {
		filter: Filter<T>;
		/** Who takes it; left out for a lease with no owner field. */
		owner?: string;
		ttlMs: number;
		now?: Date;
		sort?: Sort;
		set?: Document;
		inc?: Document;
		unset?: string[];
		returnDocument?: "before" | "after";
	}
): Promise<WithId<T> | null> {
	const now = o.now ?? new Date();
	const update = take(f, o.owner, now, o.ttlMs, {
		set: o.set,
		inc: { ...(f.attempts ? { [f.attempts]: 1 } : {}), ...o.inc },
		unset: o.unset,
	});
	return coll.findOneAndUpdate(o.filter, update, {
		...(o.sort ? { sort: o.sort } : {}),
		returnDocument: o.returnDocument ?? "after",
	});
}

/** Rows matching `filter` whose lease ran out with `maxAttempts` spent: the dead state is `set`. */
export async function giveUp<T extends Document>(
	coll: Collection<T>,
	f: JobFields & { attempts: string },
	o: {
		filter: Filter<T>;
		maxAttempts: number;
		/** The allowed silence of a `beat` lease; an `until` lease ignores it. */
		ttlMs?: number;
		now: Date;
		set: Document;
	}
): Promise<number> {
	const res = await coll.updateMany(
		{
			...o.filter,
			...expired(f, o.now, o.ttlMs),
			[f.attempts]: { $gte: o.maxAttempts },
		} as Filter<T>,
		clear(f, o.set)
	);
	return res.modifiedCount;
}

/**
 * Run `beat` every `everyMs` while the work runs. When it answers false the lease is lost: the
 * heartbeat stops and `onLost` runs. A beat that throws (the database is away) is `onError`'s and
 * the next one tries again. Returns the function that stops it.
 */
export function keepAlive(
	everyMs: number,
	beat: () => Promise<boolean>,
	o: { onLost?: () => void; onError?: (err: unknown) => void } = {}
): () => void {
	const timer = setInterval(() => {
		beat()
			.then((held) => {
				if (held) return;
				clearInterval(timer);
				o.onLost?.();
			})
			.catch((err) => o.onError?.(err));
	}, everyMs);
	timer.unref?.();
	return () => clearInterval(timer);
}

/** Run `pass` every `ms`. Returns `stop`, also called at exit: no pass starts after it. */
export function every(ms: number, pass: () => Promise<unknown>, failed: string): () => void {
	let stopped = false;
	const timer = setInterval(() => {
		if (!stopped) pass().catch((err) => logger.error({ err }, failed));
	}, ms);
	timer.unref?.();
	const stop = () => {
		stopped = true;
		clearInterval(timer);
	};
	onExit(stop);
	return stop;
}
