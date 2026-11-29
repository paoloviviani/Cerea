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
	/**
	 * When the process started (`ps` lstart, read in the C locale so it is the same text on every
	 * machine): a PID reused later differs. Null when the start time could not be read; the row is kept.
	 */
	started: string | null;
	command: string;
}

export interface OtherGalopin {
	pid: number;
	command: string;
	started: string | null;
	/** Started by the retired Cerea connector app (its command or its parent's names the app). */
	fromConnector: boolean;
}

/** The retired connector app's bundle name: a galopin it started is named after it. */
export const CONNECTOR_APP = "Cerea connector.app";

/**
 * The environment for `ps` and `launchctl` calls whose output is parsed: the C locale, so lstart is
 * English (`Sun Nov 29 ...`) on any machine, not `dom nov 29 ...` on an Italian Mac.
 */
export function parseEnv(): NodeJS.ProcessEnv {
	return { ...process.env, LC_ALL: "C", LANG: "C" };
}

/** lstart as `Sun Nov 29 10:00:00 2026`, or day-padded (`Sun Nov  9 ...`), in any locale's words. */
const WITH_START =
	/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+ \S+ +\d{1,2} \d{1,2}:\d{2}:\d{2} \d{4})\s+(.*\S)\s*$/;
/** lstart is five words in every locale; when its shape is unknown the row is kept with no start time. */
const WITHOUT_START = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+\S+(?:\s+\S+){4}\s+(.*\S)\s*$/;

/**
 * Lines of `ps -axo pid=,ppid=,uid=,lstart=,command=`. A line whose start time cannot be read is
 * kept with `started: null` (a locale's words still split off the command); only a line with no
 * command at all is dropped.
 */
export function parsePs(text: string): PsRow[] {
	const rows: PsRow[] = [];
	for (const line of text.split(/\r?\n/)) {
		const m = WITH_START.exec(line);
		if (m) {
			rows.push({
				pid: Number(m[1]),
				ppid: Number(m[2]),
				uid: Number(m[3]),
				started: m[4]!.replace(/\s+/g, " "),
				command: m[5]!,
			});
			continue;
		}
		const u = WITHOUT_START.exec(line);
		if (u)
			rows.push({
				pid: Number(u[1]),
				ppid: Number(u[2]),
				uid: Number(u[3]),
				started: null,
				command: u[4]!,
			});
	}
	return rows;
}

/** galopin's own command-line flags that take a value (the next word is that value, not the command). */
const VALUE_FLAGS = ["--creds"];

/**
 * Whether a command line is galopin running `run` or `serve`. The program is galopin (a word named
 * exactly galopin, a path ending in `/galopin` with spaces in it allowed), and the first word after
 * it that is not a flag is run or serve. Flags come first (`galopin --creds X run`). So `galopin
 * launch claude -- -p "run the tests"`, `claude-galopin run` and an opencode `run` do not match.
 */
export function isGalopinServe(command: string): boolean {
	const m = /(?:^|[\\/\s])galopin(?=\s|$)/.exec(command);
	if (!m) return false;
	const words = command
		.slice(m.index + m[0].length)
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	for (let i = 0; i < words.length; i++) {
		const w = words[i]!;
		if (w.startsWith("-")) {
			if (VALUE_FLAGS.includes(w)) i++;
			continue;
		}
		return w === "run" || w === "serve";
	}
	return false;
}

/** Whether the process is started by the retired connector app: its command, or its parent's, names the app. */
export function startedByConnector(row: PsRow, rows: PsRow[]): boolean {
	if (row.command.includes(CONNECTOR_APP)) return true;
	const parent = rows.find((r) => r.pid === row.ppid);
	return !!parent && parent.command.includes(CONNECTOR_APP);
}

/** The excluded PIDs and every process they started (their descendants, found through the parent PIDs). */
function excludedTree(rows: PsRow[], excluded: number[]): Set<number> {
	const children = new Map<number, number[]>();
	for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r.pid]);
	const skip = new Set<number>();
	const queue = [...excluded];
	while (queue.length) {
		const pid = queue.shift()!;
		if (skip.has(pid)) continue;
		skip.add(pid);
		queue.push(...(children.get(pid) ?? []));
	}
	return skip;
}

/** Every process of this user that is `galopin run` or `serve`, except the excluded PIDs and what they started. */
export function otherGalopins(
	rows: PsRow[],
	opts: { excluded: number[]; uid: number }
): OtherGalopin[] {
	const skip = excludedTree(rows, opts.excluded);
	return rows
		.filter((r) => r.uid === opts.uid && !skip.has(r.pid) && isGalopinServe(r.command))
		.map((r) => ({
			pid: r.pid,
			command: r.command,
			started: r.started,
			fromConnector: startedByConnector(r, rows),
		}));
}

/** The start times agree; when either one could not be read, the PID, owner and command decide alone. */
function sameStart(a: string | null, b: string | null): boolean {
	return a === null || b === null || a === b;
}

/**
 * Re-checked right before a signal: the PID is still the same galopin run or serve of this user, with
 * the command line and the start time the user was shown (a PID can be reused by another process).
 */
export function stillTheSameProcess(rows: PsRow[], target: OtherGalopin, uid: number): boolean {
	return rows.some(
		(r) =>
			r.pid === target.pid &&
			r.uid === uid &&
			r.command === target.command &&
			sameStart(r.started, target.started) &&
			isGalopinServe(r.command)
	);
}

/**
 * After "Stop it": a galopin with the same command line is running again (a KeepAlive or a service
 * restarted it, under a new PID). The app's own child (`excluded`) and what it started do not count:
 * the app's own galopin with the same arguments is not a restart.
 */
export function restartedAfterStop(
	rows: PsRow[],
	stopped: OtherGalopin,
	uid: number,
	excluded: number[] = []
): boolean {
	const skip = excludedTree(rows, excluded);
	return rows.some(
		(r) =>
			r.uid === uid &&
			!skip.has(r.pid) &&
			r.command === stopped.command &&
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
			["-axo", "pid=,ppid=,uid=,lstart=,command="],
			{ maxBuffer: 8 * 1024 * 1024, timeout: 5000, env: parseEnv() },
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
