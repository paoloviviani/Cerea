// The trial's way in, in place of a sign-in server. It keeps one local user in Cerea's
// database, and its page (whose address holds a secret) gives the browser a session.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const env = process.env;
const { MongoClient, ObjectId } = createRequire(process.argv[2])("mongodb");
const key = readFileSync(env.TRIAL_KEY_FILE, "utf8").trim();
const answer = await fetch(`${env.TRIAL_GATEWAY}/v1/me`, { headers: { authorization: `Bearer ${key}` } });
if (!answer.ok) throw new Error(`Pystino answered ${answer.status} to the local user's key`);
const me = await answer.json();

const client = await new MongoClient(env.TRIAL_MONGO_URL).connect();
const db = client.db("cerea");
const now = new Date();
await db.collection("users").updateOne(
	{ gatewayUserId: me.id },
	{
		$set: { updatedAt: now },
		$setOnInsert: {
			_id: new ObjectId(), name: "Local user", username: "local", email: me.email,
			hfUserId: "local", issuer: "local", createdAt: now,
		},
	},
	{ upsert: true }
);
const user = await db.collection("users").findOne({ gatewayUserId: me.id });

const YEAR = 365 * 24 * 3600_000;
async function newSession() {
	const secret = randomUUID();
	const at = new Date();
	const end = new Date(at.getTime() + YEAR);
	await db.collection("sessions").insertOne({
		_id: new ObjectId(), sessionId: createHash("sha256").update(secret).digest("hex"), userId: user._id,
		createdAt: at, updatedAt: at, expiresAt: end, authTime: at,
		oauth: { token: { value: key, expiresAt: end } },
	});
	return secret;
}

const secret = randomBytes(24).toString("hex");
writeFileSync(env.TRIAL_SECRET_FILE, secret, { mode: 0o600 });
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

createServer(async (req, res) => {
	if (req.url === "/") return res.end("Local Cerea trial\n");
	const path = Buffer.from((req.url ?? "").slice(1)).toString("latin1");
	if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${env.TRIAL_PORT}` || !same(path, secret)) {
		return res.writeHead(404).end();
	}
	try {
		const cookie = `cerea-local-trial=${await newSession()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${YEAR / 1000}`;
		res.writeHead(302, {
			location: `${env.TRIAL_CHAT}/`, "set-cookie": cookie,
			"referrer-policy": "no-referrer", "cache-control": "no-store",
		}).end();
	} catch (err) {
		console.error(err);
		res.writeHead(500).end("Could not sign in: see the log.\n");
	}
}).listen(Number(env.TRIAL_PORT), "127.0.0.1");

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => client.close().finally(() => process.exit(0)));
