import { describe, expect, it } from "vitest";
import {
	isGalopinServe,
	lockHolderPid,
	otherGalopins,
	parsePs,
	stillTheSameProcess,
} from "../src/main/galopinScan.ts";

const ps = `
  100     1  1000 /usr/bin/zsh
  200   100  1000 /home/u/bin/galopin run
  201   200  1000 /bin/sh -c helper
  300     1  1000 /opt/Cerea Desktop/galopin run --creds /x/credentials.json
  400     1  1000 /usr/local/bin/galopin status
  500     1  1001 /usr/local/bin/galopin run
  600     1  1000 vim notes.txt
  700     1  1000 node /tmp/x/galopin serve
  800     1  1000 /usr/local/bin/galopin-helper run
  900     1  1000   
`;

describe("parsing ps lines", () => {
	it("reads pid, ppid, uid and the whole command, spaces included", () => {
		const rows = parsePs(ps);
		expect(rows[3]).toEqual({
			pid: 300,
			ppid: 1,
			uid: 1000,
			command: "/opt/Cerea Desktop/galopin run --creds /x/credentials.json",
		});
		expect(rows.some((r) => r.pid === 900)).toBe(false);
	});
});

describe("which command lines are galopin run or serve", () => {
	it("matches galopin run and serve, by path or bare", () => {
		expect(isGalopinServe("/home/u/bin/galopin run")).toBe(true);
		expect(isGalopinServe("galopin serve --port 1")).toBe(true);
		expect(isGalopinServe("/opt/Cerea Desktop/galopin run")).toBe(true);
		expect(isGalopinServe("node /tmp/x/galopin serve")).toBe(true);
	});
	it("does not match other galopin commands, other programs or other names", () => {
		expect(isGalopinServe("/usr/local/bin/galopin status")).toBe(false);
		expect(isGalopinServe("vim notes.txt")).toBe(false);
		expect(isGalopinServe("/usr/local/bin/galopin-helper run")).toBe(false);
		expect(isGalopinServe("/x/galopin runner")).toBe(false);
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
		const withChild = [...rows, { pid: 210, ppid: 200, uid: 1000, command: "/x/galopin run" }];
		expect(otherGalopins(withChild, { excluded: [200], uid: 1000 }).map((g) => g.pid)).toEqual([
			300, 700,
		]);
	});
});

describe("re-checking a process before signalling it", () => {
	const rows = parsePs(ps);
	const target = {
		pid: 300,
		command: "/opt/Cerea Desktop/galopin run --creds /x/credentials.json",
	};
	it("is the same process while its pid, owner and command line are unchanged", () => {
		expect(stillTheSameProcess(rows, target, 1000)).toBe(true);
	});
	it("is not, when the pid now runs another command, another user's process, or has gone", () => {
		expect(stillTheSameProcess(rows, { ...target, command: "/other galopin run" }, 1000)).toBe(
			false
		);
		expect(stillTheSameProcess(rows, target, 1001)).toBe(false);
		expect(stillTheSameProcess(rows, { pid: 999, command: target.command }, 1000)).toBe(false);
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
