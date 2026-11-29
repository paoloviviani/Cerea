/**
 * Other galopin copies on this computer: one the user started in a terminal or a service, not the
 * app's own. Two copies confuse which one Cerea talks to, and a second with the same pairing is
 * refused by galopin's instance lock. Pure parsing here (tested); `scanOtherGalopins` runs `ps`.
 * Windows is not scanned: there is no `ps`, and a simple listing is not there (the lock message
 * still names the PID when galopin refuses to start).
 */
import { execFile } from "node:child_process";

export interface PsRow {
	pid: number;
	ppid: number;
	uid: number;
	command: string;
}

export interface OtherGalopin {
	pid: number;
	command: string;
}

/** Lines of `ps -axo pid=,ppid=,uid=,command=`. Lines that do not parse are dropped. */
export function parsePs(text: string): PsRow[] {
	const rows: PsRow[] = [];
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
		if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), uid: Number(m[3]), command: m[4]! });
	}
	return rows;
}

/**
 * Whether a command line is galopin running `run` or `serve`: the program is named galopin (a path
 * ending in `/galopin`, with spaces in it allowed) and one of its arguments is run or serve.
 */
export function isGalopinServe(command: string): boolean {
	const m = /(?:^|[\\/])galopin(?=\s|$)(.*)$/.exec(command);
	return !!m && /(?:^|\s)(?:run|serve)(?=\s|$)/.test(m[1]!);
}

/** Every process of this user that is `galopin run` or `serve`, except the excluded PIDs and what they started. */
export function otherGalopins(
	rows: PsRow[],
	opts: { excluded: number[]; uid: number }
): OtherGalopin[] {
	const children = new Map<number, number[]>();
	for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r.pid]);
	const skip = new Set<number>();
	const queue = [...opts.excluded];
	while (queue.length) {
		const pid = queue.shift()!;
		if (skip.has(pid)) continue;
		skip.add(pid);
		queue.push(...(children.get(pid) ?? []));
	}
	return rows
		.filter((r) => r.uid === opts.uid && !skip.has(r.pid) && isGalopinServe(r.command))
		.map((r) => ({ pid: r.pid, command: r.command }));
}

/**
 * Re-checked right before a signal: the PID is still a galopin run or serve of this user, with the
 * same command line the user was shown (a PID can be reused by another process).
 */
export function stillTheSameProcess(rows: PsRow[], target: OtherGalopin, uid: number): boolean {
	return rows.some(
		(r) =>
			r.pid === target.pid &&
			r.uid === uid &&
			r.command === target.command &&
			isGalopinServe(r.command)
	);
}

/** The PID of the holder, from galopin's refusal ("another galopin is already running with this pairing (PID n)"). */
export function lockHolderPid(line: string): number | undefined {
	const m = /another galopin is already running with this pairing \(PID (\d+)\)/i.exec(line);
	return m ? Number(m[1]) : undefined;
}

/** The process rows as `ps` lists them now (macOS and Linux). Empty when ps fails or on Windows. */
export function listProcesses(): Promise<PsRow[]> {
	if (process.platform === "win32") return Promise.resolve([]);
	return new Promise((resolve) => {
		execFile(
			"ps",
			["-axo", "pid=,ppid=,uid=,command="],
			{ maxBuffer: 8 * 1024 * 1024, timeout: 5000 },
			(err, stdout) => resolve(err ? [] : parsePs(stdout))
		);
	});
}

/** The other galopin copies of this user, not the app's own child (`excluded`) or what it started. */
export async function scanOtherGalopins(excluded: number[]): Promise<OtherGalopin[]> {
	if (process.platform === "win32") return [];
	const uid = process.getuid?.() ?? -1;
	return otherGalopins(await listProcesses(), { excluded, uid });
}
