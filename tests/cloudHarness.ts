/**
 * What the cloud environments specs share: the user's background grant, the mock sandbox manager's
 * control routes, and galopin of an environment dialling the machine link.
 */
import { createHash, randomBytes } from "node:crypto";
import { ObjectId, type Db } from "mongodb";
import { E2E_APP_URL } from "./fixtures";
import { FakeMachine } from "./fake-machine";
import { MOCK_MANAGER_ORIGIN } from "./mock-sandbox-manager";

export const SUB = "e2e-cloud-sub";

export async function seedGrant(db: Db, userId: ObjectId) {
	await db.collection("scheduleGrants").insertOne({
		userId,
		refreshSealed: "x",
		sub: SUB,
		createdAt: new Date(),
		updatedAt: new Date(),
	} as never);
}

export async function managerState(): Promise<{
	machines: { id: string; state: string; enrolmentInEnv: boolean }[];
}> {
	return (await fetch(`${MOCK_MANAGER_ORIGIN}/__control/state`)).json();
}
export const control = (path: string, body: unknown = {}) =>
	fetch(`${MOCK_MANAGER_ORIGIN}/__control/${path}`, { method: "POST", body: JSON.stringify(body) });

/**
 * galopin of an environment dials the machine link with an access token Cerea handed it. The
 * token endpoint needs the user's real background grant (an identity provider), so the spec writes
 * the same row that endpoint would, and connects with it.
 */
export async function connectEnvironment(
	db: Db,
	userId: ObjectId,
	envId: string
): Promise<FakeMachine> {
	const env = await db.collection("cloudEnvironments").findOne({ _id: new ObjectId(envId) });
	if (!env) throw new Error("no such environment row");
	// What the one-time enrolment would have left: the environment's own credential (its hash).
	await db.collection("cloudEnvironments").updateOne(
		{ _id: env._id },
		{
			$set: {
				credential: {
					hash: createHash("sha256").update("e2e").digest("hex"),
					createdAt: new Date(),
				},
				enrolledAt: new Date(),
			},
		}
	);
	const token = randomBytes(24).toString("hex");
	const exp = Math.floor(Date.now() / 1000) + 3600;
	await db.collection("cloudEnvTokens").insertOne({
		tokenHash: createHash("sha256").update(token).digest("hex"),
		userId,
		environmentId: env._id,
		machineId: env.machineId,
		machineName: env.name,
		sub: SUB,
		exp,
		expireAt: new Date((exp + 120) * 1000),
	} as never);
	const fake = new FakeMachine(
		`${E2E_APP_URL.replace(/^http/, "ws")}/api/v2/code/machine`,
		{ authorization: `Bearer ${token}`, "x-pystino-machine-id": env.machineId as string },
		{ policy: { workspaceRoots: [], allowFreeModels: false } }
	);
	await fake.hello();
	return fake;
}
