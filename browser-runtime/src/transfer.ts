/**
 * Files that cross the link in chunks (ADR 0133): a completed download held for Cerea to pull with
 * `file_read`, and an upload Cerea stages with `file_write` before the approved `upload` action
 * uses it. The bytes never travel inside a tool result or an `act` call.
 *
 * Everything lives in the runtime's private folder (a 0700 folder of this user, the one downloads
 * already use), under names the runtime chose. A file is deleted when it has been read to its end,
 * when the task ends, or when `KEEP_MS` has passed: a transfer that stops half way leaves nothing.
 */

import { createHash, randomBytes, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
	FILE_CHUNK_BYTES,
	HARD_MAX_FILE_BYTES,
	MIN_MAX_FILE_BYTES,
	DEFAULT_MAX_FILE_BYTES,
} from "./contract.ts";
import { ToolError } from "./errors.ts";
import { safeFileName } from "./sanitize.ts";

/** A held or staged file is removed this long after it was made even if the task goes on. */
export const KEEP_MS = 10 * 60_000;
/** At most this many uploads staged at once. */
export const MAX_STAGED = 4;
/** Disk the runtime holds at once (downloads waiting to be pulled, staged uploads): this many limits. */
export const HELD_LIMITS = 4;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The limit the runtime enforces: what it was told, clamped; the default when it was told nothing. */
export function clampFileLimit(told: unknown): number {
	if (typeof told !== "number" || !Number.isFinite(told)) return DEFAULT_MAX_FILE_BYTES;
	return Math.min(HARD_MAX_FILE_BYTES, Math.max(MIN_MAX_FILE_BYTES, Math.floor(told)));
}

/** The size as the "N MB" the user reads. */
export const megabytes = (bytes: number): string =>
	`${Math.ceil((bytes / 1024 / 1024) * 10) / 10} MB`;

export const newFileId = (): string => randomBytes(16).toString("hex");

/** The size and SHA-256 of a file on disk, read as a stream (never the whole file in memory). */
export async function hashFile(path: string): Promise<{ size: number; sha256: string }> {
	const hash = createHash("sha256");
	let size = 0;
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk as Buffer);
		size += (chunk as Buffer).length;
	}
	return { size, sha256: hash.digest("hex") };
}

/**
 * The size of the biggest regular file directly in `dir` (0 when there is none): the download the
 * browser is writing, which it names itself and reports only when it is whole.
 */
export async function largestFile(dir: string): Promise<number> {
	let largest = 0;
	try {
		for (const name of await readdir(dir)) {
			const info = await stat(join(dir, name)).catch(() => undefined);
			if (info?.isFile() && info.size > largest) largest = info.size;
		}
	} catch {
		// the folder is gone: the session is closing
	}
	return largest;
}

/** Deletes the regular files directly in `dir` that are bigger than `limit`: a download that was cut off. */
export async function removeLargerThan(dir: string, limit: number): Promise<void> {
	try {
		for (const name of await readdir(dir)) {
			const path = join(dir, name);
			const info = await stat(path).catch(() => undefined);
			if (info?.isFile() && info.size > limit) await rm(path, { force: true });
		}
	} catch {
		// the folder is gone: the session is closing
	}
}

interface Held {
	path: string;
	size: number;
	at: number;
}

interface Staged {
	id: string;
	dir: string;
	/** The file inside `dir` while it is being written; renamed to `final` when whole and verified. */
	part: string;
	final: string;
	name: string;
	size: number;
	sha256: string;
	received: number;
	hash: Hash;
	handle?: FileHandle;
	complete: boolean;
	at: number;
}

export class FileTransfer {
	/** Downloads handed to Cerea, by id, until read to the end. */
	private readonly held = new Map<string, Held>();
	private readonly staged = new Map<string, Staged>();
	private seq = 0;
	private timer?: NodeJS.Timeout;

	private readonly root: () => Promise<string>;
	private readonly limit: () => number;
	private readonly pendingBytes: () => number;
	private readonly now: () => number;

	constructor(
		/** The private folder, made when first needed. */
		root: () => Promise<string>,
		limit: () => number,
		/** Bytes of captured downloads not yet handed out (they are held too). */
		pendingBytes: () => number,
		now: () => number = Date.now
	) {
		this.root = root;
		this.limit = limit;
		this.pendingBytes = pendingBytes;
		this.now = now;
	}

	// ---- downloads ---------------------------------------------------------------------------

	/** A captured file is now Cerea's to pull. */
	hold(id: string, path: string, size: number): void {
		this.held.set(id, { path, size, at: this.now() });
		this.armSweep();
	}

	/** Bytes on disk for transfers: handed-out downloads, captured ones not yet handed out, staged uploads. */
	heldBytes(): number {
		let n = this.pendingBytes();
		for (const h of this.held.values()) n += h.size;
		for (const s of this.staged.values()) n += s.size;
		return n;
	}

	/** Whether a file of `size` still fits the disk the runtime may hold at once. */
	hasRoom(size: number): boolean {
		return this.heldBytes() + size <= this.limit() * HELD_LIMITS;
	}

	/**
	 * One chunk of a held file. The last chunk deletes the file: a file is read once, front to
	 * back. A read that does not continue where the file stands (past its end) is refused.
	 */
	async read(
		id: string,
		offset: number,
		length: number
	): Promise<{ id: string; offset: number; base64: string; eof: boolean }> {
		const file = this.held.get(id);
		if (!file) throw new ToolError("No such file: it was already read, or the task ended.");
		if (offset > file.size) throw new ToolError("That offset is past the end of the file.");
		const want = Math.min(length, FILE_CHUNK_BYTES, file.size - offset);
		const buffer = Buffer.alloc(want);
		if (want > 0) {
			let handle: FileHandle | undefined;
			try {
				handle = await open(file.path, "r");
				let done = 0;
				while (done < want) {
					const { bytesRead } = await handle.read(buffer, done, want - done, offset + done);
					if (bytesRead === 0) break;
					done += bytesRead;
				}
				if (done < want) throw new ToolError("The file on disk is shorter than it was saved.");
			} finally {
				await handle?.close().catch(() => {});
			}
		}
		const eof = offset + want >= file.size;
		if (eof) {
			this.held.delete(id);
			await rm(file.path, { force: true });
		}
		return { id, offset, base64: buffer.toString("base64"), eof };
	}

	// ---- uploads -----------------------------------------------------------------------------

	/**
	 * One chunk of an upload. The first (offset 0) opens the staged file; every later one must start
	 * where the last stopped. The chunk that reaches `size` completes it only when the bytes hash to
	 * `sha256`. A refusal or a mismatch deletes what was staged for that id.
	 */
	async write(request: {
		id: string;
		name: string;
		size: number;
		sha256: string;
		offset: number;
		data: string;
	}): Promise<{ id: string; received: number; complete: boolean }> {
		const { id } = request;
		await this.sweep();
		const fail = async (message: string): Promise<never> => {
			await this.drop(id);
			throw new ToolError(message);
		};
		const limit = this.limit();
		if (request.size > limit) {
			return fail(
				`not staged: ${megabytes(request.size)} is over this deployment's ${megabytes(limit)} limit.`
			);
		}
		if (!BASE64.test(request.data)) return fail("The chunk is not base64.");
		const bytes = Buffer.from(request.data, "base64");
		if (bytes.length > FILE_CHUNK_BYTES) return fail("The chunk is larger than a chunk may be.");
		let entry = this.staged.get(id);
		if (!entry) {
			if (request.offset !== 0) return fail("That file is not being staged; start at offset 0.");
			if (this.staged.size >= MAX_STAGED) return fail("Too many files are being staged at once.");
			if (!this.hasRoom(request.size)) return fail("The runtime holds as many files as it may.");
			const root = await this.root();
			const dir = join(root, `upload-${(this.seq += 1)}`);
			await mkdir(dir, { mode: 0o700 });
			const name = safeFileName(request.name);
			entry = {
				id,
				dir,
				part: join(dir, `.part-${id}`),
				final: join(dir, name),
				name: request.name,
				size: request.size,
				sha256: request.sha256,
				received: 0,
				hash: createHash("sha256"),
				complete: false,
				at: this.now(),
			};
			this.staged.set(id, entry);
			entry.handle = await open(entry.part, "wx", 0o600);
			this.armSweep();
		} else if (
			entry.complete ||
			request.size !== entry.size ||
			request.sha256 !== entry.sha256 ||
			request.name !== entry.name
		) {
			return fail("The chunk does not belong to the file being staged.");
		}
		if (request.offset !== entry.received) {
			return fail(`The chunk starts at ${request.offset}, the file is at ${entry.received}.`);
		}
		if (entry.received + bytes.length > entry.size) {
			return fail("The file is longer than its size says.");
		}
		if (bytes.length > 0) {
			entry.hash.update(bytes);
			try {
				await entry.handle!.write(bytes);
			} catch (err) {
				return fail(`The file could not be written: ${(err as Error).message.slice(0, 100)}`);
			}
			entry.received += bytes.length;
		}
		if (entry.received < entry.size) {
			return { id, received: entry.received, complete: false };
		}
		await entry.handle!.close().catch(() => {});
		entry.handle = undefined;
		if (entry.hash.digest("hex") !== entry.sha256) {
			return fail("The file does not match its sha256: nothing was staged.");
		}
		await rename(entry.part, entry.final);
		entry.complete = true;
		return { id, received: entry.received, complete: true };
	}

	/**
	 * The staged file an `upload` names: whole, and the very file approved (name, size, sha256),
	 * re-hashed from the disk now. A file that does not check out is deleted. Returns its path.
	 */
	async use(
		id: string,
		expect: { name: string; size: number; sha256: string }
	): Promise<{ path: string } | { problem: string }> {
		const entry = this.staged.get(id);
		if (!entry || !entry.complete) {
			return { problem: "The file was not staged whole; nothing was chosen." };
		}
		if (entry.name !== expect.name || entry.size !== expect.size) {
			await this.drop(id);
			return { problem: "The file does not match its size; nothing was chosen." };
		}
		const now = await hashFile(entry.final).catch(() => undefined);
		if (!now || now.size !== expect.size || now.sha256 !== expect.sha256) {
			await this.drop(id);
			return { problem: "The file does not match the one that was approved; nothing was chosen." };
		}
		return { path: entry.final };
	}

	/** A file of bytes held in memory, staged as it always was (an older Cerea sends the bytes inline). */
	async stageBytes(name: string, bytes: Buffer): Promise<string> {
		await this.sweep();
		const root = await this.root();
		const id = newFileId();
		const dir = join(root, `upload-${(this.seq += 1)}`);
		await mkdir(dir, { mode: 0o700 });
		const final = join(dir, safeFileName(name));
		const handle = await open(final, "wx", 0o600);
		try {
			await handle.writeFile(bytes);
		} finally {
			await handle.close().catch(() => {});
		}
		this.staged.set(id, {
			id,
			dir,
			part: final,
			final,
			name,
			size: bytes.length,
			sha256: "",
			received: bytes.length,
			hash: createHash("sha256"),
			complete: true,
			at: this.now(),
		});
		this.armSweep();
		return final;
	}

	/** How many staged uploads there are (a test reads it). */
	stagedCount(): number {
		return this.staged.size;
	}

	/** How many handed-out downloads wait to be read (a test reads it). */
	heldCount(): number {
		return this.held.size;
	}

	// ---- clean-up ----------------------------------------------------------------------------

	private async drop(id: string): Promise<void> {
		const entry = this.staged.get(id);
		if (!entry) return;
		this.staged.delete(id);
		await entry.handle?.close().catch(() => {});
		await rm(entry.dir, { recursive: true, force: true }).catch(() => {});
	}

	/** Removes what is older than `KEEP_MS`. */
	async sweep(): Promise<void> {
		const cutoff = this.now() - KEEP_MS;
		for (const [id, h] of [...this.held]) {
			if (h.at > cutoff) continue;
			this.held.delete(id);
			await rm(h.path, { force: true }).catch(() => {});
		}
		for (const [id, s] of [...this.staged]) if (s.at <= cutoff) await this.drop(id);
	}

	/** The task ended (or another client took over): nothing of it stays on this machine's disk. */
	async removeAll(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		const held = [...this.held.values()];
		this.held.clear();
		await Promise.all(held.map((h) => rm(h.path, { force: true }).catch(() => {})));
		await Promise.all([...this.staged.keys()].map((id) => this.drop(id)));
	}

	/** A timer is the backstop for a task that never ends: it sweeps, and stops when nothing is held. */
	private armSweep(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.sweep().then(() => {
				if (this.held.size === 0 && this.staged.size === 0) {
					clearInterval(this.timer);
					this.timer = undefined;
				}
			});
		}, 60_000);
		this.timer.unref();
	}
}
