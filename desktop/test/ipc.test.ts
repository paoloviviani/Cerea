import { describe, expect, it } from "vitest";
import { CHANNELS, validate, IpcError } from "../src/shared/ipc.ts";

describe("IPC validation", () => {
	it("has a validator for every channel and refuses unknown ones", () => {
		for (const c of CHANNELS) {
			expect(() => validate(c, { bogus: 1 })).toThrow(IpcError);
		}
		expect(() => validate("fs:read" as never, {})).toThrow(IpcError);
	});

	it("takes no argument where none is expected", () => {
		expect(validate("galopin:status", undefined)).toBeUndefined();
		expect(() => validate("galopin:status", { x: 1 })).toThrow(IpcError);
		expect(validate("panel:note-dismiss", undefined)).toBeUndefined();
		expect(() => validate("panel:note-dismiss", { seen: true })).toThrow(IpcError);
		expect(validate("app:cerea-home", undefined)).toBeUndefined();
		expect(() => validate("app:cerea-home", { url: "https://evil.example" })).toThrow(IpcError);
	});

	it("only allows the known tools and refuses flags smuggled in as values", () => {
		expect(validate("galopin:launch", { tool: "claude" })).toEqual({ tool: "claude" });
		expect(() => validate("galopin:launch", { tool: "bash" })).toThrow(IpcError);
		expect(() => validate("galopin:launch", { tool: "claude", dir: "relative" })).toThrow(IpcError);
		expect(() => validate("galopin:launch", { tool: "claude", dir: "/ok", extra: 1 })).toThrow(
			IpcError
		);
		expect(() => validate("galopin:pair", { agent: true, group: "--yes" })).toThrow(IpcError);
		expect(() => validate("galopin:pair", { agent: true, workspaceRoots: ["--x"] })).toThrow(
			IpcError
		);
		expect(() => validate("galopin:pair", { agent: true, workspaceRoots: ["relative"] })).toThrow(
			IpcError
		);
	});

	it("keeps connectors-only pairing free of agent options", () => {
		expect(validate("galopin:pair", { agent: false, flow: "device" })).toEqual({
			agent: false,
			flow: "device",
		});
		expect(() => validate("galopin:pair", { agent: false, noTerminals: true })).toThrow(IpcError);
		// galopin refuses --no-terminal now (ADR 0180): the app has no such option to pass.
		expect(() => validate("galopin:pair", { agent: true, noTerminal: true })).toThrow(IpcError);
		expect(() => validate("galopin:pair", { agent: true, engine: "emacs" })).toThrow(IpcError);
	});

	it("takes profile ids only in the form the app generates", () => {
		expect(validate("profile:switch", { id: "0123456789ab" }).id).toBe("0123456789ab");
		for (const id of [
			"../etc",
			"work",
			"0123456789AB",
			"0123456789a",
			"0123456789abc",
			"../../x/0123456789",
			5,
		]) {
			expect(() => validate("profile:switch", { id }), String(id)).toThrow(IpcError);
			expect(() => validate("profile:remove", { id }), String(id)).toThrow(IpcError);
			expect(() => validate("profile:rename", { id, name: "x" }), String(id)).toThrow(IpcError);
		}
		expect(validate("profile:rename", { id: "0123456789ab", name: "Home" }).name).toBe("Home");
		expect(() => validate("profile:rename", { id: "0123456789ab", name: "x".repeat(100) })).toThrow(
			IpcError
		);
		expect(validate("profile:add", { address: "chat.example.org" })).toEqual({
			address: "chat.example.org",
		});
		expect(() => validate("profile:add", { address: "x", extra: 1 })).toThrow(IpcError);
	});

	it("checks the browser layout numbers and control modes", () => {
		expect(() =>
			validate("browser:layout", { x: -1, y: 0, width: 1, height: 1, visible: true })
		).toThrow(IpcError);
		expect(() =>
			validate("browser:layout", { x: NaN, y: 0, width: 1, height: 1, visible: true })
		).toThrow(IpcError);
		expect(
			validate("browser:layout", {
				x: 1.4,
				y: 0,
				width: 10,
				height: 10,
				visible: false,
			}).x
		).toBe(1);
		expect(() => validate("browser:control", { mode: "root" })).toThrow(IpcError);
		expect(validate("browser:control", { mode: "user" }).mode).toBe("user");
	});

	it("validates the browser navigation actions", () => {
		expect(validate("browser:nav", { action: "back" })).toEqual({ action: "back" });
		expect(validate("browser:nav", { action: "reload" })).toEqual({ action: "reload" });
		expect(validate("browser:nav", { action: "home" })).toEqual({ action: "home" });
		expect(() => validate("browser:nav", { action: "walk" })).toThrow(IpcError);
		expect(() => validate("browser:nav", { action: "home", url: "https://x/" })).toThrow(IpcError);
	});

	it("validates the panel changes", () => {
		expect(validate("panel:set", { open: true, pane: "browser", width: 500.4 })).toEqual({
			open: true,
			pane: "browser",
			width: 500,
		});
		expect(validate("panel:set", { open: false })).toEqual({ open: false });
		for (const bad of [
			{ open: "yes" },
			{ pane: "terminal" },
			{ width: -1 },
			{ width: NaN },
			{ width: 99999 },
			{ width: "wide" },
			{ extra: 1 },
		]) {
			expect(() => validate("panel:set", bad), JSON.stringify(bad)).toThrow(IpcError);
		}
	});

	it("rejects NUL bytes and oversized strings", () => {
		expect(() => validate("browser:open", { url: "https://a\0b" })).toThrow(IpcError);
		expect(() => validate("browser:open", { url: "x".repeat(5000) })).toThrow(IpcError);
	});

	it("validates the shared folder calls: absolute paths, no leading dash, no control characters", () => {
		expect(validate("files:remove", { path: "/home/u/Documents" })).toEqual({
			path: "/home/u/Documents",
		});
		expect(validate("files:remove", { path: "C:\\Users\\u" })).toEqual({ path: "C:\\Users\\u" });
		expect(validate("files:set", { path: "/data", write: true })).toEqual({
			path: "/data",
			write: true,
		});
		for (const bad of ["relative/dir", "~/docs", "-rf", "--write", "", "/a\nb", "/a\0b", 5, null]) {
			expect(() => validate("files:remove", { path: bad })).toThrow(IpcError);
			expect(() => validate("files:set", { path: bad, write: false })).toThrow(IpcError);
		}
		expect(() => validate("files:set", { path: "/data", write: "yes" })).toThrow(IpcError);
		expect(() => validate("files:set", { path: "/data" })).toThrow(IpcError);
		expect(() => validate("files:set", { path: "/data", write: true, extra: 1 })).toThrow(IpcError);
		expect(() => validate("files:remove", "/data")).toThrow(IpcError);
		// the picker is the main process's: the renderer names no folder to add
		expect(validate("files:add", undefined)).toBeUndefined();
		expect(() => validate("files:add", { path: "/etc" })).toThrow(IpcError);
		expect(validate("files:list", undefined)).toBeUndefined();
	});

	it("adds coding agents only with agent options, validated like a pairing", () => {
		expect(validate("galopin:add-agents", { agent: true, engine: "goose" })).toEqual({
			agent: true,
			engine: "goose",
		});
		expect(() => validate("galopin:add-agents", { agent: false })).toThrow(IpcError);
		expect(() => validate("galopin:add-agents", { agent: true, group: "--yes" })).toThrow(IpcError);
		expect(() => validate("galopin:add-agents", { agent: true, safeDirs: ["x"] })).toThrow(
			IpcError
		);
		expect(validate("galopin:use-app-browser", undefined)).toBeUndefined();
	});
});
