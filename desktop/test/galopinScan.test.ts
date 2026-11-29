import { describe, expect, it } from "vitest";
import {
	isGalopinServe,
	lockHolderPid,
	otherGalopins,
	parseEnv,
	parsePs,
	restartedAfterStop,
	startedByConnector,
	stillTheSameProcess,
} from "../src/main/galopinScan.ts";

const T = "Sat Nov 29 10:00:00 2026";
const ps = `
  100     1  1000 ${T} /usr/bin/zsh
  200   100  1000 ${T} /home/u/bin/galopin run
  201   200  1000 ${T} /bin/sh -c helper
  300     1  1000 ${T} /opt/Cerea Desktop/galopin run --creds /x/credentials.json
  400     1  1000 ${T} /usr/local/bin/galopin status
  500     1  1001 ${T} /usr/local/bin/galopin run
  600     1  1000 ${T} vim notes.txt
  700     1  1000 ${T} node /tmp/x/galopin serve
  800     1  1000 ${T} /usr/local/bin/galopin-helper run
  900     1  1000 ${T}   
`;

describe("parsing ps lines", () => {
	it("reads pid, ppid, uid, start time and the whole command, spaces included", () => {
		const rows = parsePs(ps);
		expect(rows[3]).toEqual({
			pid: 300,
			ppid: 1,
			uid: 1000,
			started: T,
			command: "/opt/Cerea Desktop/galopin run --creds /x/credentials.json",
		});
		expect(rows.some((r) => r.pid === 900)).toBe(false);
	});
	it("reads a day-padded start time as one space-separated text", () => {
		const rows = parsePs(" 5 1 1000 Mon Nov  9 08:00:01 2026 /x/galopin run");
		expect(rows[0]?.started).toBe("Mon Nov 9 08:00:01 2026");
	});
});

describe("which command lines are galopin run or serve", () => {
	it("matches galopin run and serve, by path or bare", () => {
		expect(isGalopinServe("/home/u/bin/galopin run")).toBe(true);
		expect(isGalopinServe("galopin serve --port 1")).toBe(true);
		expect(isGalopinServe("/opt/Cerea Desktop/galopin run")).toBe(true);
		expect(isGalopinServe("node /tmp/x/galopin serve")).toBe(true);
	});
	it("matches run or serve after galopin's own flags", () => {
		expect(isGalopinServe("galopin --creds X run")).toBe(true);
		expect(isGalopinServe("/path with space/galopin serve")).toBe(true);
	});
	it("does not match galopin launch, a tool named claude-galopin, or opencode's own run", () => {
		expect(isGalopinServe('galopin launch claude -- -p "run the tests"')).toBe(false);
		expect(isGalopinServe("claude-galopin run")).toBe(false);
		expect(isGalopinServe("/usr/local/bin/opencode run --model x")).toBe(false);
	});
	it("does not match other galopin commands, other programs or other names", () => {
		expect(isGalopinServe("/usr/local/bin/galopin status")).toBe(false);
		expect(isGalopinServe("vim notes.txt")).toBe(false);
		expect(isGalopinServe("/usr/local/bin/galopin-helper run")).toBe(false);
		expect(isGalopinServe("/x/galopin runner")).toBe(false);
		expect(isGalopinServe("galopin")).toBe(false);
	});
});

describe("other galopin copies of this user", () => {
	const rows = parsePs(ps);
	it("lists the galopin run of this user and leaves out other users and other commands", () => {
		expect(otherGalopins(rows, { excluded: [], uid: 1000 }).map((g) => g.pid)).toEqual([
			200, 300, 700,
		]);
	});
	it("leaves out the app's own child and everything it started", () => {
		const withChild = [
			...rows,
			{ pid: 210, ppid: 200, uid: 1000, started: T, command: "/x/galopin run" },
		];
		expect(otherGalopins(withChild, { excluded: [200], uid: 1000 }).map((g) => g.pid)).toEqual([
			300, 700,
		]);
	});
	it("marks a galopin the retired connector app started, by its command or its parent's", () => {
		const c = parsePs(
			[
				` 10 1 1000 ${T} /Applications/Cerea connector.app/Contents/MacOS/Cerea connector`,
				` 11 10 1000 ${T} /Applications/Cerea connector.app/Contents/Resources/galopin run`,
				` 12 10 1000 ${T} /x/galopin serve`,
				` 13 1 1000 ${T} /usr/local/bin/galopin run`,
			].join("\n")
		);
		const found = otherGalopins(c, { excluded: [], uid: 1000 });
		expect(found.map((g) => [g.pid, g.fromConnector])).toEqual([
			[11, true],
			[12, true],
			[13, false],
		]);
		expect(startedByConnector(c[3]!, c)).toBe(false);
	});
});

describe("re-checking a process before signalling it", () => {
	const rows = parsePs(ps);
	const target = {
		pid: 300,
		command: "/opt/Cerea Desktop/galopin run --creds /x/credentials.json",
		started: T,
		fromConnector: false,
	};
	it("is the same process while its pid, owner, command line and start time are unchanged", () => {
		expect(stillTheSameProcess(rows, target, 1000)).toBe(true);
	});
	it("is not, when the pid now runs another command, another user's process, or has gone", () => {
		expect(stillTheSameProcess(rows, { ...target, command: "/other galopin run" }, 1000)).toBe(
			false
		);
		expect(stillTheSameProcess(rows, target, 1001)).toBe(false);
		expect(stillTheSameProcess(rows, { ...target, pid: 999 }, 1000)).toBe(false);
	});
	it("is not, when the pid was reused by a galopin started at another time", () => {
		expect(
			stillTheSameProcess(rows, { ...target, started: "Sun Nov 29 09:00:00 2026" }, 1000)
		).toBe(false);
	});
	it("sees a galopin with the same command line running again after a stop", () => {
		const after = parsePs(` 999 1 1000 ${T} /usr/local/bin/galopin run`);
		const stopped = {
			pid: 300,
			command: "/usr/local/bin/galopin run",
			started: T,
			fromConnector: false,
		};
		expect(restartedAfterStop(after, stopped, 1000)).toBe(true);
		expect(restartedAfterStop(after, stopped, 1001)).toBe(false);
		expect(restartedAfterStop(parsePs(""), stopped, 1000)).toBe(false);
	});
});

describe("galopin's lock refusal", () => {
	it("gives the holder's PID", () => {
		expect(
			lockHolderPid(
				"another galopin is already running with this pairing (PID 4242). Stop it first (Ctrl-C ..."
			)
		).toBe(4242);
	});
	it("gives nothing for other lines, or a refusal with no PID", () => {
		expect(lockHolderPid("galopin run stopped at once 3 times")).toBeUndefined();
		expect(
			lockHolderPid("another galopin is already running with this pairing. Stop it first")
		).toBeUndefined();
	});
});

describe("the start time read in any locale", () => {
	it("still yields a galopin whose lstart is localised (an Italian Mac's dom nov 29)", () => {
		const rows = parsePs(" 77 1 1000 dom nov 29 10:12:01 2026 /usr/local/bin/galopin run");
		expect(rows).toEqual([
			{
				pid: 77,
				ppid: 1,
				uid: 1000,
				started: "dom nov 29 10:12:01 2026",
				command: "/usr/local/bin/galopin run",
			},
		]);
		expect(otherGalopins(rows, { excluded: [], uid: 1000 }).map((g) => g.pid)).toEqual([77]);
	});
	it("keeps a row whose start time has an unknown shape, with no start time", () => {
		const rows = parsePs(" 78 1 1000 jeu 29 nov 10h12 2026 /usr/local/bin/galopin run");
		expect(rows.map((r) => [r.pid, r.started, r.command])).toEqual([
			[78, null, "/usr/local/bin/galopin run"],
		]);
	});
	it("still drops a row with no command", () => {
		expect(parsePs(` 79 1 1000 ${T}   `)).toEqual([]);
	});
	it("re-checks a process without a start time by PID, owner and exact command", () => {
		const rows = parsePs(` 80 1 1000 ${T} /usr/local/bin/galopin run`);
		const unknownStart = {
			pid: 80,
			command: "/usr/local/bin/galopin run",
			started: null,
			fromConnector: false,
		};
		expect(stillTheSameProcess(rows, unknownStart, 1000)).toBe(true);
		expect(stillTheSameProcess(rows, { ...unknownStart, pid: 81 }, 1000)).toBe(false);
		expect(stillTheSameProcess(rows, unknownStart, 1001)).toBe(false);
		expect(
			stillTheSameProcess(rows, { ...unknownStart, command: "/usr/local/bin/galopin serve" }, 1000)
		).toBe(false);
	});
	it("asks ps and launchctl for the C locale", () => {
		expect(parseEnv()).toMatchObject({ LC_ALL: "C", LANG: "C" });
	});
});

describe("the restart check ignores the app's own galopin", () => {
	const own = { pid: 500, command: "/usr/local/bin/galopin run", started: T, fromConnector: false };
	it("is not a restart when only the app's own child, or what it started, has the command", () => {
		const rows = parsePs(
			[
				` 500 1 1000 ${T} /usr/local/bin/galopin run`,
				` 501 500 1000 ${T} /usr/local/bin/galopin run`,
			].join("\n")
		);
		expect(restartedAfterStop(rows, own, 1000, [500])).toBe(false);
	});
	it("is a restart when another galopin with the same command runs, beside the app's own", () => {
		const rows = parsePs(
			[
				` 500 1 1000 ${T} /usr/local/bin/galopin run`,
				` 999 1 1000 ${T} /usr/local/bin/galopin run`,
			].join("\n")
		);
		expect(restartedAfterStop(rows, own, 1000, [500])).toBe(true);
	});
});
