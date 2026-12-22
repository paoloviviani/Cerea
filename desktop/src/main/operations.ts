/**
 * How galopin operations that can take minutes (an engine install, a pairing) share the queue of
 * profile operations (mutex.ts).
 */
import { Mutex } from "./mutex.ts";
import { IpcError } from "../shared/ipc.ts";

/**
 * `ops.run(work)` for an operation that must not wait for an engine install: the one under way is
 * ended now, and those queued ahead of `work` are refused until its turn comes.
 */
export function aheadOfInstalls<T>(
	ops: Mutex,
	galopin: { interrupt(): () => void },
	work: () => Promise<T> | T
): Promise<T> {
	const release = galopin.interrupt();
	return ops.run(() => {
		release();
		return work();
	});
}

/**
 * One pairing, or addition of coding agents, or engine install at a time. A second one is refused
 * rather than queued: run after the first, it would enrol over the pairing just made.
 */
export class Enrolling {
	private on = false;
	constructor(private readonly onChange: () => void = () => {}) {}

	get busy(): boolean {
		return this.on;
	}

	async run<T>(work: () => Promise<T> | T): Promise<T> {
		if (this.on) throw new IpcError("This computer is already being set up.");
		this.on = true;
		this.onChange();
		try {
			return await work();
		} finally {
			this.on = false;
			this.onChange();
		}
	}
}
