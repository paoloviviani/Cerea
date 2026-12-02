/** The opt-in to a self-signed manager certificate (ADR 0134): this client only, https only, never global. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SandboxClient } from "./client";
import { parseSandboxSettings } from "./config";
import { parseCloudSettings } from "./cloudConfig";

let dir: string;
let server: https.Server;
let url: string;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "tls-insecure-"));
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost,IP:127.0.0.1",
			"-keyout",
			join(dir, "key.pem"),
			"-out",
			join(dir, "cert.pem"),
		],
		{ stdio: "ignore" }
	);
	server = https.createServer(
		{ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) },
		(req, res) => {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ status: "ok", version: "t", runtime: "runsc", machines: true }));
		}
	);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("a manager with a self-signed certificate", () => {
	it("is refused by default", async () => {
		await expect(new SandboxClient({ url, token: "t" }).health()).rejects.toMatchObject({
			code: "unreachable",
		});
		await expect(
			new SandboxClient({ url, token: "t", tlsInsecure: false }).health()
		).rejects.toMatchObject({ code: "unreachable" });
	});

	it("is accepted with the opt-in", async () => {
		const health = await new SandboxClient({ url, token: "t", tlsInsecure: true }).health();
		expect(health.status).toBe("ok");
	});

	it("never changes global TLS: other outbound calls still verify", async () => {
		await new SandboxClient({ url, token: "t", tlsInsecure: true }).health();
		expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
		// the global fetch, which every other caller uses, still refuses the same server
		await expect(fetch(`${url}/v1/health`)).rejects.toThrow();
		// and a default client made after the opt-in one still refuses
		await expect(new SandboxClient({ url, token: "t" }).health()).rejects.toMatchObject({
			code: "unreachable",
		});
	});

	it("does nothing for an http URL", async () => {
		const plain = new SandboxClient({ url: "http://127.0.0.1:9", token: "t", tlsInsecure: true });
		await expect(plain.health()).rejects.toMatchObject({ code: "unreachable" });
	});
});

describe("the settings of the opt-in", () => {
	const sandbox = {
		SANDBOX: "remote",
		SANDBOX_MANAGER_URL: "https://m.example.org",
		SANDBOX_MANAGER_TOKEN: "t",
	};
	const cloud = {
		CLOUD_ENVIRONMENTS: "remote",
		CLOUD_MANAGER_URL: "https://m.example.org",
		CLOUD_MANAGER_TOKEN: "t",
	};

	it("is off by default and for anything but exactly true (a typo is a problem line)", () => {
		expect(parseSandboxSettings(sandbox).config?.tlsInsecure).toBe(false);
		expect(parseCloudSettings(cloud).config?.tlsInsecure).toBe(false);
		for (const v of ["TRUE", "1", "yes", "on"]) {
			const s = parseSandboxSettings({ ...sandbox, SANDBOX_MANAGER_TLS_INSECURE: v });
			expect(s.config?.tlsInsecure).toBe(false);
			expect(s.problems.join()).toContain("SANDBOX_MANAGER_TLS_INSECURE");
			const c = parseCloudSettings({ ...cloud, CLOUD_MANAGER_TLS_INSECURE: v });
			expect(c.config?.tlsInsecure).toBe(false);
			expect(c.problems.join()).toContain("CLOUD_MANAGER_TLS_INSECURE");
		}
		expect(
			parseSandboxSettings({ ...sandbox, SANDBOX_MANAGER_TLS_INSECURE: "false" }).problems
		).toEqual([]);
	});

	it("is on for exactly true with https, each class on its own flag", () => {
		const s = parseSandboxSettings({ ...sandbox, SANDBOX_MANAGER_TLS_INSECURE: "true" });
		expect(s.config?.tlsInsecure).toBe(true);
		expect(s.problems).toEqual([]);
		const c = parseCloudSettings({ ...cloud, CLOUD_MANAGER_TLS_INSECURE: "true" });
		expect(c.config?.tlsInsecure).toBe(true);
		// the other class's flag does not leak across
		expect(
			parseCloudSettings({ ...cloud, SANDBOX_MANAGER_TLS_INSECURE: "true" }).config?.tlsInsecure
		).toBe(false);
		expect(
			parseSandboxSettings({ ...sandbox, CLOUD_MANAGER_TLS_INSECURE: "true" }).config?.tlsInsecure
		).toBe(false);
	});

	it("with an http URL is a problem line and stays off", () => {
		const s = parseSandboxSettings({
			...sandbox,
			SANDBOX_MANAGER_URL: "http://m:8080",
			SANDBOX_MANAGER_TLS_INSECURE: "true",
		});
		expect(s.config?.tlsInsecure).toBe(false);
		expect(s.problems.join()).toContain("not https");
		const c = parseCloudSettings({
			...cloud,
			CLOUD_MANAGER_URL: "http://m:8080",
			CLOUD_MANAGER_TLS_INSECURE: "true",
		});
		expect(c.config?.tlsInsecure).toBe(false);
		expect(c.problems.join()).toContain("not https");
	});
});
