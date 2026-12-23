/**
 * Mock of the sandbox manager's class P routes (ADR 0130), enough for the Agents panel's cloud
 * environments flow: health, make a hosted machine, list, read, stop, start, delete, with the real
 * manager's rules that matter to the panel (every route keyed by the owner header, an id that is
 * another owner's is a 404, a per-user limit, a service token). No Docker: a machine is a row.
 *
 * Control routes (no token), for a spec: `/__control/state`, `/__control/reset`,
 * `/__control/idle` (what the idle reaper does), `/__control/settle` (the container that carried
 * the one-time code has been replaced), `/__control/delay` (a create answers after this many ms: a
 * real one waits for the image and the container).
 */
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";

export const MOCK_MANAGER_PORT = Number(process.env.MOCK_SANDBOX_MANAGER_PORT ?? 8795);
export const MOCK_MANAGER_TOKEN = "e2e-sandbox-manager-token-0123456789";
export const MOCK_MANAGER_ORIGIN = `http://127.0.0.1:${MOCK_MANAGER_PORT}`;
const PER_USER = 3;

export interface MockMachine {
	id: string;
	owner: string;
	state: "running" | "stopped";
	/** Still being made: every change is refused. */
	busy: boolean;
	enrolmentInEnv: boolean;
	enrolmentCode: string | null;
	createdAt: string;
	diskMb: number;
}

export function createMockManager(): { server: Server; machines: Map<string, MockMachine> } {
	const machines = new Map<string, MockMachine>(); // "owner/id"
	let createDelayMs = 0;
	let deleteDelayMs = 0;
	const view = (m: MockMachine) => ({
		id: m.id,
		kind: "machine",
		owner: m.owner,
		state: m.state,
		runtime: "runsc",
		created_at: m.createdAt,
		started_at: m.state === "running" ? m.createdAt : null,
		enrolment_in_env: m.enrolmentInEnv,
		creating: m.state === "running" && m.enrolmentInEnv,
		idle_stop_minutes: 60,
		idle_seconds: null,
		limits: { memory_mb: 4096, cpus: 2, pids: 1024, disk_mb: 10240 },
		usage: { disk_mb: m.diskMb },
	});
	const server = createServer((req, res) => {
		const send = (status: number, value?: unknown) => {
			if (value === undefined) return res.writeHead(status).end();
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(value));
		};
		const url = new URL(req.url ?? "/", "http://x");
		const path = url.pathname;
		const body = (cb: (b: Record<string, unknown>) => void) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				try {
					cb(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
				} catch {
					send(400, { error: { code: "bad_json", message: "bad json" } });
				}
			});
		};
		if (path === "/__control/health") return send(200, { ok: true });
		if (path === "/__control/state") return send(200, { machines: [...machines.values()] });
		if (path === "/__control/reset") {
			machines.clear();
			createDelayMs = 0;
			deleteDelayMs = 0;
			return send(200, {});
		}
		if (path === "/__control/delay") {
			return body((b) => {
				createDelayMs = Number(b.ms) || 0;
				deleteDelayMs = Number(b.deleteMs) || 0;
				send(200, { ms: createDelayMs, deleteMs: deleteDelayMs });
			});
		}
		if (path === "/__control/idle" || path === "/__control/settle") {
			return body((b) => {
				const m = machines.get(`${b.owner}/${b.id}`);
				if (!m) return send(404, {});
				if (path === "/__control/idle") m.state = "stopped";
				else m.enrolmentInEnv = false;
				send(200, view(m));
			});
		}
		if (path === "/v1/health") {
			return send(200, {
				status: "ok",
				version: "mock",
				runtime: "runsc",
				machines: true,
				machines_detail: {
					enabled: true,
					runtime: "runsc",
					runsc_registered: true,
					environments: machines.size,
					ready: true,
				},
			});
		}
		if (req.headers.authorization !== `Bearer ${MOCK_MANAGER_TOKEN}`) {
			return send(401, { error: { code: "unauthorized", message: "token" } });
		}
		const owner = req.headers["x-sandbox-owner"];
		if (typeof owner !== "string" || !owner) {
			return send(400, { error: { code: "owner_required", message: "owner" } });
		}
		const mine = () => [...machines.values()].filter((m) => m.owner === owner);
		if (path === "/v1/leases" && req.method === "POST") {
			return body((b) => {
				const id = b.environment;
				if (b.kind !== "machine" || b.owner !== owner || typeof id !== "string") {
					return send(400, { error: { code: "bad_request", message: "bad" } });
				}
				if (machines.has(`${owner}/${id}`)) {
					return send(409, { error: { code: "machine_exists", message: "exists" } });
				}
				if (mine().length >= PER_USER) {
					return send(429, { error: { code: "quota_user", message: "limit" } });
				}
				const enrolment = b.enrolment as { code?: string } | undefined;
				const m: MockMachine = {
					id,
					owner,
					// as the real manager: listed from the start, and stopped until its container runs
					state: "stopped",
					busy: true,
					enrolmentInEnv: !!enrolment,
					enrolmentCode: enrolment?.code ?? null,
					createdAt: new Date().toISOString(),
					diskMb: 120,
				};
				machines.set(`${owner}/${id}`, m);
				setTimeout(() => {
					m.state = "running";
					m.busy = false;
					send(201, view(m));
				}, createDelayMs);
			});
		}
		if (path === "/v1/machines" && req.method === "GET") {
			return send(200, { machines: mine().map(view) });
		}
		const pm = /^\/v1\/machines\/([0-9a-f]{24})(?:\/(stop|start))?$/.exec(path);
		if (!pm) return send(404, { error: { code: "not_found", message: "no such route" } });
		const m = machines.get(`${owner}/${pm[1]}`);
		if (!m) return send(404, { error: { code: "no_such_machine", message: "none" } });
		if (!pm[2] && req.method === "GET") return send(200, view(m));
		if (m.busy)
			return send(409, {
				error: { code: "busy", message: "the hosted machine is changing state" },
			});
		// as the real manager: no stop or delete while the machine still carries its enrolment code
		if (
			(pm[2] === "stop" || (!pm[2] && req.method === "DELETE")) &&
			m.state === "running" &&
			m.enrolmentInEnv
		)
			return send(409, { error: { code: "environment_busy", message: "still being created" } });
		if (!pm[2] && req.method === "DELETE") {
			// a real removal waits for the container to stop
			return void setTimeout(() => {
				machines.delete(`${owner}/${m.id}`);
				send(204);
			}, deleteDelayMs);
		}
		if (pm[2] === "stop") {
			m.state = "stopped";
			return send(200, view(m));
		}
		if (pm[2] === "start") {
			return body((b) => {
				m.state = "running";
				const enrolment = b.enrolment as { code?: string } | undefined;
				if (enrolment) {
					m.enrolmentInEnv = true;
					m.enrolmentCode = enrolment.code ?? null;
				}
				send(200, view(m));
			});
		}
		send(404, { error: { code: "not_found", message: "no such route" } });
	});
	return { server, machines };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const { server } = createMockManager();
	server.listen(MOCK_MANAGER_PORT, "127.0.0.1", () => {
		console.log(`mock sandbox manager on ${MOCK_MANAGER_ORIGIN}`);
	});
}
