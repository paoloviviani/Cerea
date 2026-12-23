/**
 * A typed client of the sandbox manager's HTTP API (ADR 0115). The manager is only ever reached by
 * URL and service token. `execute_code` runs through it (`codeExecution/serverBackend.ts`) when CHAT_CODE_EXECUTION=server.
 *
 * Every answer is parsed with zod; optional fields are `.nullish()` because a gateway or a proxy in
 * between may turn an absent field into null.
 */

import { z } from "zod";
import { Agent, fetch as undiciFetch } from "undici";

export type LeaseKind = "exec" | "machine";

export interface LeaseLimits {
	memory_mb?: number;
	cpus?: number;
	pids?: number;
	workspace_mb?: number;
	timeout_seconds?: number;
	max_output_bytes?: number;
	idle_seconds?: number;
}

const limitsSchema = z.object({
	memory_mb: z.number().nullish(),
	cpus: z.number().nullish(),
	pids: z.number().nullish(),
	workspace_mb: z.number().nullish(),
	timeout_seconds: z.number().nullish(),
	max_output_bytes: z.number().nullish(),
	idle_seconds: z.number().nullish(),
});

const leaseSchema = z.object({
	id: z.string(),
	kind: z.enum(["exec", "machine"]),
	owner: z.string(),
	conversation: z.string().nullish(),
	state: z.string(),
	created_at: z.string().nullish(),
	last_active_at: z.string().nullish(),
	idle_expires_at: z.string().nullish(),
	limits: limitsSchema.nullish(),
	usage: z
		.object({
			exec_calls: z.number().nullish(),
			exec_seconds: z.number().nullish(),
			wall_seconds: z.number().nullish(),
		})
		.nullish(),
});
export type SandboxLease = z.infer<typeof leaseSchema>;

const execSchema = z.object({
	exit_code: z.number().nullable(),
	stdout: z.string(),
	stderr: z.string(),
	truncated: z.boolean(),
	timed_out: z.boolean(),
	duration_ms: z.number().nullish(),
});
export type SandboxExecResult = z.infer<typeof execSchema>;

const healthSchema = z.object({
	status: z.string(),
	version: z.string().nullish(),
	runtime: z.string().nullish(),
	machines: z.boolean().nullish(),
	/** Class P (hosted machines): whether runsc is registered, and whether the manager has read its machines. */
	machines_detail: z
		.object({
			enabled: z.boolean().nullish(),
			runtime: z.string().nullish(),
			runsc_registered: z.boolean().nullish(),
			/** Whether the machines network is isolated (absent from an older manager), and what the check saw. */
			network_isolated: z.boolean().nullish(),
			network_check: z.string().nullish(),
			environments: z.number().nullish(),
			ready: z.boolean().nullish(),
			/** The galopin version a machine started now would run (the sandbox host's configured image); absent from an older manager. */
			image: z.object({ version: z.string().nullish() }).nullish(),
		})
		.nullish(),
});
export type SandboxHealth = z.infer<typeof healthSchema>;

/** How long a hosted machine's create may take: the first one on a host also downloads the image. */
export const CREATE_MACHINE_TIMEOUT_MS = 900_000;

const machineSchema = z.object({
	id: z.string(),
	kind: z.literal("machine"),
	owner: z.string(),
	state: z.enum(["running", "stopped"]),
	runtime: z.string().nullish(),
	created_at: z.string().nullish(),
	started_at: z.string().nullish(),
	enrolment_in_env: z.boolean().nullish(),
	/** The manager refuses stop and delete while this is true (C235); absent from an older manager. */
	creating: z.boolean().nullish(),
	/** Stopped because its container ended by itself, not by a stop or the idle timer; absent from an older manager. */
	exited: z.boolean().nullish(),
	idle_stop_minutes: z.number().nullish(),
	idle_seconds: z.number().nullish(),
	limits: z
		.object({
			memory_mb: z.number().nullish(),
			cpus: z.number().nullish(),
			pids: z.number().nullish(),
			disk_mb: z.number().nullish(),
		})
		.nullish(),
	usage: z.object({ disk_mb: z.number().nullish() }).nullish(),
	/**
	 * What a restart would give: the image the manager is configured with (its id and the galopin
	 * inside) against the one this machine runs. Absent from an older manager, and null in any
	 * field it could not read: unknown, never a reason to offer an update.
	 */
	image: z
		.object({
			configured_id: z.string().nullish(),
			configured_version: z.string().nullish(),
			running_id: z.string().nullish(),
		})
		.nullish(),
});
/** A hosted machine (class P) as the manager reports it. */
export type SandboxMachine = z.infer<typeof machineSchema>;

const managerLimitsSchema = z.object({
	cpus: z.number().nullish(),
	memoryMb: z.number().nullish(),
	timeoutSeconds: z.number().nullish(),
	maxLeases: z.number().nullish(),
	maxLeasesPerOwner: z.number().nullish(),
});
export type SandboxLimits = z.infer<typeof managerLimitsSchema>;

export interface ExecRequest {
	/** Exactly one of `cmd` (an argument list) or `command` (a shell string). */
	cmd?: string[];
	command?: string;
	timeoutSeconds?: number;
	cwd?: string;
	env?: Record<string, string>;
	stdin?: string;
	maxOutputBytes?: number;
}

/** A failed call. `code` is the manager's own (`quota_exceeded`, `no_such_lease`, ...) or `unreachable`. */
export class SandboxError extends Error {
	status: number;
	code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "SandboxError";
		this.status = status;
		this.code = code;
	}
}

/**
 * A fetch that does not verify the server's certificate, for ONE client: a dedicated undici
 * dispatcher passed on each request. It never touches NODE_TLS_REJECT_UNAUTHORIZED or any global
 * TLS setting, so every other outbound call keeps verifying.
 */
export function insecureTlsFetch(): typeof fetch {
	const dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
	return ((input: string, init?: RequestInit) =>
		undiciFetch(input, { ...(init as object), dispatcher } as Parameters<
			typeof undiciFetch
		>[1]) as unknown as Promise<Response>) as unknown as typeof fetch;
}

export interface SandboxClientOptions {
	url: string;
	token: string;
	fetch?: typeof fetch;
	/** Operator opt-in (SANDBOX_MANAGER_TLS_INSECURE / CLOUD_MANAGER_TLS_INSECURE): accept a self-signed certificate from this manager, https only. */
	tlsInsecure?: boolean;
	/** Added to a call's own time limit for the HTTP timeout. */
	slackMs?: number;
}

const DEFAULT_CALL_MS = 15_000;

export class SandboxClient {
	private url: string;
	private token: string;
	private fetchImpl: typeof fetch;
	private slackMs: number;

	constructor(options: SandboxClientOptions) {
		this.url = options.url.replace(/\/+$/, "");
		this.token = options.token;
		this.fetchImpl =
			options.fetch ??
			(options.tlsInsecure && this.url.startsWith("https://") ? insecureTlsFetch() : fetch);
		this.slackMs = options.slackMs ?? 10_000;
	}

	private async send(
		method: string,
		path: string,
		init: {
			json?: unknown;
			body?: Uint8Array;
			owner?: string;
			authorised?: boolean;
			timeoutMs?: number;
		} = {}
	): Promise<Response> {
		const headers: Record<string, string> = {};
		if (init.authorised !== false) headers.Authorization = `Bearer ${this.token}`;
		if (init.owner) headers["X-Sandbox-Owner"] = init.owner;
		let body: BodyInit | undefined;
		if (init.json !== undefined) {
			headers["Content-Type"] = "application/json";
			body = JSON.stringify(init.json);
		} else if (init.body) {
			headers["Content-Type"] = "application/octet-stream";
			body = init.body as BodyInit;
		}
		let res: Response;
		try {
			res = await this.fetchImpl(this.url + path, {
				method,
				headers,
				body,
				signal: AbortSignal.timeout(init.timeoutMs ?? DEFAULT_CALL_MS),
				redirect: "error",
			});
		} catch (err) {
			throw new SandboxError(
				0,
				"unreachable",
				`the sandbox manager did not answer: ${String(err)}`
			);
		}
		if (!res.ok) {
			let code = "error";
			let message = `the sandbox manager answered ${res.status}`;
			try {
				const j = (await res.json()) as { error?: { code?: string; message?: string } | null };
				code = j?.error?.code ?? code;
				message = j?.error?.message ?? message;
			} catch {
				/* not JSON */
			}
			throw new SandboxError(res.status, code, message);
		}
		return res;
	}

	private async parsed<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
		const result = schema.safeParse(await res.json());
		if (!result.success) {
			throw new SandboxError(
				502,
				"bad_reply",
				"the sandbox manager's answer has an unexpected shape"
			);
		}
		return result.data;
	}

	/** Needs no token; what the start-up log line and the admin screen use. */
	async health(): Promise<SandboxHealth> {
		return this.parsed(
			await this.send("GET", "/v1/health", { authorised: false, timeoutMs: 5_000 }),
			healthSchema
		);
	}

	/** The manager's per-sandbox defaults. Needs the token; an older manager has no such route (404). */
	async limits(): Promise<SandboxLimits> {
		return this.parsed(
			await this.send("GET", "/v1/limits", { timeoutMs: 5_000 }),
			managerLimitsSchema
		);
	}

	/** Class P: a hosted machine for the owner, named by Cerea's environment id, started with a one-time enrolment code when it is new. */
	async createMachine(
		owner: string,
		environment: string,
		enrolment?: { code: string; url: string }
	): Promise<SandboxMachine> {
		return this.parsed(
			await this.send("POST", "/v1/leases", {
				json: { kind: "machine", owner, environment, ...(enrolment ? { enrolment } : {}) },
				owner,
				timeoutMs: CREATE_MACHINE_TIMEOUT_MS,
			}),
			machineSchema
		);
	}

	/** Every hosted machine of the owner, in one call. */
	async machines(owner: string, o: { timeoutMs?: number } = {}): Promise<SandboxMachine[]> {
		const res = await this.parsed(
			await this.send("GET", "/v1/machines", { owner, timeoutMs: o.timeoutMs ?? 30_000 }),
			z.object({ machines: z.array(machineSchema) })
		);
		return res.machines;
	}

	async machine(
		owner: string,
		id: string,
		o: { timeoutMs?: number } = {}
	): Promise<SandboxMachine> {
		return this.parsed(
			await this.send("GET", `/v1/machines/${id}`, { owner, timeoutMs: o.timeoutMs ?? 30_000 }),
			machineSchema
		);
	}

	async stopMachine(owner: string, id: string): Promise<SandboxMachine> {
		return this.parsed(
			await this.send("POST", `/v1/machines/${id}/stop`, { owner, json: {}, timeoutMs: 120_000 }),
			machineSchema
		);
	}

	async startMachine(
		owner: string,
		id: string,
		enrolment?: { code: string; url: string }
	): Promise<SandboxMachine> {
		return this.parsed(
			await this.send("POST", `/v1/machines/${id}/start`, {
				owner,
				json: enrolment ? { enrolment } : {},
				timeoutMs: 900_000,
			}),
			machineSchema
		);
	}

	/** Removes the container and the volume. */
	async deleteMachine(owner: string, id: string, o: { timeoutMs?: number } = {}): Promise<void> {
		await this.send("DELETE", `/v1/machines/${id}`, { owner, timeoutMs: o.timeoutMs ?? 120_000 });
	}

	async lease(request: {
		kind: LeaseKind;
		owner: string;
		conversation?: string;
		limits?: LeaseLimits;
	}): Promise<SandboxLease> {
		// The manager requires the owner header on every lease route, and on a create it must be the body's.
		return this.parsed(
			await this.send("POST", "/v1/leases", {
				json: request,
				owner: request.owner,
				timeoutMs: 600_000,
			}),
			leaseSchema
		);
	}

	async status(id: string, owner: string): Promise<SandboxLease> {
		return this.parsed(await this.send("GET", `/v1/leases/${id}`, { owner }), leaseSchema);
	}

	async release(id: string, owner: string): Promise<void> {
		await this.send("DELETE", `/v1/leases/${id}`, { owner });
	}

	async exec(id: string, request: ExecRequest, owner: string): Promise<SandboxExecResult> {
		const timeout = (request.timeoutSeconds ?? 30) * 1000 + this.slackMs;
		const res = await this.send("POST", `/v1/leases/${id}/exec`, {
			owner,
			timeoutMs: timeout,
			json: {
				cmd: request.cmd,
				command: request.command,
				timeout_seconds: request.timeoutSeconds,
				cwd: request.cwd,
				env: request.env,
				stdin: request.stdin,
				max_output_bytes: request.maxOutputBytes,
			},
		});
		return this.parsed(res, execSchema);
	}

	async putFile(id: string, path: string, data: Uint8Array, owner: string): Promise<void> {
		await this.send("PUT", `/v1/leases/${id}/files/${encodePath(path)}`, {
			owner,
			body: data,
			timeoutMs: 60_000,
		});
	}

	async getFile(id: string, path: string, owner: string): Promise<Uint8Array> {
		const res = await this.send("GET", `/v1/leases/${id}/files/${encodePath(path)}`, {
			owner,
			timeoutMs: 60_000,
		});
		return new Uint8Array(await res.arrayBuffer());
	}
}

/**
 * Each segment encoded on its own. A `.` or `..` segment is sent as %2E, because fetch would
 * otherwise collapse it before the manager sees it; the manager refuses `..` itself.
 */
function encodePath(path: string): string {
	return path
		.split("/")
		.filter((s) => s !== "")
		.map((seg) =>
			seg === "." || seg === ".." ? seg.replace(/\./g, "%2E") : encodeURIComponent(seg)
		)
		.join("/");
}
