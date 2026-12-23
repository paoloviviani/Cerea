/** The user's cloud environments (`/api/v3/cloud-environments`). */
import { z } from "zod";
import { defineEndpoint, type Endpoint } from "./define.ts";
import { openEnum } from "./schema.ts";

const machine = z
	.object({
		state: openEnum(["running", "stopped"], "Whether its container runs."),
		diskMb: z.number().nullable().describe("Disk its files use, in MB."),
		limits: z
			.object({
				memoryMb: z.number().nullable(),
				cpus: z.number().nullable(),
				diskMb: z.number().nullable(),
			})
			.meta({ id: "CloudEnvironmentLimits" }),
		idleStopMinutes: z
			.number()
			.nullable()
			.describe("It is stopped after this many minutes without use."),
		restartImage: z
			.object({
				galopinVersion: z
					.string()
					.nullable()
					.describe("The galopin a restart would run. Null when not known."),
				differsFromRunning: z
					.boolean()
					.nullable()
					.describe("A restart would update it. Null when not known."),
			})
			.meta({ id: "CloudEnvironmentRestartImage" }),
	})
	.meta({ id: "CloudEnvironmentMachine" });

const environment = z
	.object({
		id: z.string(),
		name: z.string(),
		slot: z
			.number()
			.int()
			.nullable()
			.describe(
				"Its place among the user's environments (1, 2, ...), used in default names. Null for an old one."
			),
		state: openEnum(
			["starting", "ready", "stopped", "failed"],
			"`starting`: made, not connected yet. `ready`: its computer is connected. The last known one when the host did not answer (`hostAvailable`)."
		),
		creating: z
			.boolean()
			.describe("Still being made: stop and delete are refused with `conflict` until it ends."),
		note: openEnum(["admin_off", "not_deployed"])
			.nullable()
			.describe("Why it cannot be started now."),
		stopped: openEnum(["user", "idle"])
			.nullable()
			.describe(
				"Who stopped it: the user, or the idle timer. Null while it runs, or when it ended by itself."
			),
		computerId: z
			.string()
			.nullable()
			.describe(
				"Its computer in `GET /computers`, which is how its sessions and files are reached. Null until it has connected once."
			),
		machine: machine
			.optional()
			.describe("What the server that hosts it says. Absent when it could not be asked."),
		createdAt: z.string(),
		error: z.string().nullable().describe("What went wrong, when known."),
	})
	.meta({ id: "CloudEnvironment" });

export type CloudEnvironmentItem = z.input<typeof environment>;

const gatewayAccess = z
	.object({
		available: z.boolean(),
		reason: openEnum(["sign_in_again", "no_gateway"])
			.nullable()
			.describe("`sign_in_again`: sign in to Cerea again before creating one."),
	})
	.meta({ id: "CloudEnvironmentGatewayAccess" });

const list = z
	.object({
		enabled: z.boolean().describe("Environments can be created and started on this server."),
		reason: openEnum(["not_deployed", "admin_off"]).nullable().describe("Why not."),
		hostAvailable: z
			.boolean()
			.describe(
				"The server that hosts environments answered and is ready. When false, creating and starting fail for now."
			),
		gatewayAccess: gatewayAccess.describe(
			"Whether an environment of this user would reach the models. Not available while `enabled` is false."
		),
		limit: z.number().int().describe("How many the user may have."),
		used: z.number().int().describe("How many the user has."),
		environments: z.array(environment).describe("Oldest first. All of them: there are no pages."),
	})
	.meta({ id: "CloudEnvironments" });

export type CloudEnvironmentList = z.input<typeof list>;

const environmentId = z.string().min(1).max(64).describe("From `GET /cloud-environments`.");
const ref = z.object({ environmentId });
const name = z.string().max(200).describe("1 to 60 characters.");

const common = { area: "agents", access: "user", recentSignIn: true } as const;
/** What the server that hosts environments can answer. */
const hostErrors = [
	"not_found",
	"conflict",
	"cloud_environments_unavailable",
	"limit_reached",
	"unavailable",
	"upstream_error",
] as const;

export const listCloudEnvironmentsEndpoint = defineEndpoint({
	...common,
	name: "listCloudEnvironments",
	method: "GET",
	path: "/api/v3/cloud-environments",
	summary:
		"The user's cloud environments, and whether more can be made. It answers also when the feature is off. To follow a create or a start, call it again every few seconds: the event feed says nothing about environments, only that their computer went online or offline (`computer`).",
	errors: ["not_found"],
	response: list,
});

export const createCloudEnvironmentEndpoint = defineEndpoint({
	...common,
	name: "createCloudEnvironment",
	method: "POST",
	path: "/api/v3/cloud-environments",
	summary:
		"Create a cloud environment. The answer can take several minutes. Meanwhile it is listed with `creating`; then `starting` until it is `ready`. If the connection is lost, list again before creating another.",
	body: z.object({ name: name.optional() }),
	status: 201,
	errors: hostErrors,
	response: environment,
});

export const renameCloudEnvironmentEndpoint = defineEndpoint({
	...common,
	name: "renameCloudEnvironment",
	method: "PATCH",
	path: "/api/v3/cloud-environments",
	summary: "Rename a cloud environment and its computer.",
	body: ref.extend({ name }),
	errors: ["not_found"],
	response: environment,
});

export const deleteCloudEnvironmentEndpoint = defineEndpoint({
	...common,
	name: "deleteCloudEnvironment",
	method: "DELETE",
	path: "/api/v3/cloud-environments",
	summary:
		"Delete a cloud environment with its files. Its computer can no longer be used. After an error, list again: it may show `failed`, and can be deleted again.",
	query: ref,
	status: 204,
	errors: hostErrors,
	response: z.undefined(),
});

export const startCloudEnvironmentEndpoint = defineEndpoint({
	...common,
	name: "startCloudEnvironment",
	method: "POST",
	path: "/api/v3/cloud-environments/start",
	summary:
		"Start a stopped environment. The answer comes once it is asked to run; list again until it is `ready`. `conflict` while it is already being created or started, or when a delete did not finish: delete it again. `gone`: the host no longer has it, delete it.",
	body: ref,
	errors: [...hostErrors, "gone"],
	response: environment,
});

export const stopCloudEnvironmentEndpoint = defineEndpoint({
	...common,
	name: "stopCloudEnvironment",
	method: "POST",
	path: "/api/v3/cloud-environments/stop",
	summary: "Stop an environment. Its files are kept. `gone`: the host no longer has it, delete it.",
	body: ref,
	errors: [...hostErrors, "gone"],
	response: environment,
});

export const cloudEnvironmentEndpoints: readonly Endpoint[] = [
	listCloudEnvironmentsEndpoint,
	createCloudEnvironmentEndpoint,
	renameCloudEnvironmentEndpoint,
	deleteCloudEnvironmentEndpoint,
	startCloudEnvironmentEndpoint,
	stopCloudEnvironmentEndpoint,
];
