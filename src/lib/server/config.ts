import { env as publicEnv } from "$env/dynamic/public";
import { env as serverEnv } from "$env/dynamic/private";
import { building } from "$app/environment";
import type { Collection } from "mongodb";
import type { ConfigKey as ConfigKeyType } from "$lib/types/ConfigKey";
import type { Semaphore } from "$lib/types/Semaphore";
import { Semaphores } from "$lib/types/Semaphore";

export type PublicConfigKey = keyof typeof publicEnv;
const keysFromEnv = { ...publicEnv, ...serverEnv };
export type ConfigKey = keyof typeof keysFromEnv;

class ConfigManager {
	private keysFromDB: Partial<Record<ConfigKey, string>> = {};
	private isInitialized = false;

	// The `= undefined` is load-bearing: under ES2018 `useDefineForClassFields` is off, so a
	// declaration-only field is erased and never becomes an own property. The Proxy below
	// then falls through to `get()`, and these would read as `""` rather than undefined,
	// defeating every `?.` on them.
	private configCollection: Collection<ConfigKeyType> | undefined = undefined;
	private semaphoreCollection: Collection<Semaphore> | undefined = undefined;
	private lastConfigUpdate: Date | undefined = undefined;

	async init() {
		if (this.isInitialized) return;

		if (building || import.meta.env.MODE === "test") {
			this.isInitialized = true;
			return;
		}

		const { getCollectionsEarly } = await import("./database");
		const collections = await getCollectionsEarly();

		this.configCollection = collections.config;
		this.semaphoreCollection = collections.semaphores;

		await this.checkForUpdates().then(() => {
			this.isInitialized = true;
		});
	}

	get ConfigManagerEnabled() {
		return serverEnv.ENABLE_CONFIG_MANAGER === "true" && import.meta.env.MODE !== "test";
	}

	async checkForUpdates() {
		if (await this.isConfigStale()) {
			await this.updateConfig();
		}
	}

	async isConfigStale(): Promise<boolean> {
		if (!this.lastConfigUpdate || !this.isInitialized) {
			return true;
		}
		const count = await this.semaphoreCollection?.countDocuments({
			key: Semaphores.CONFIG_UPDATE,
			updatedAt: { $gt: this.lastConfigUpdate },
		});
		return count !== undefined && count > 0;
	}

	async updateConfig() {
		const configs = (await this.configCollection?.find({}).toArray()) ?? [];
		this.keysFromDB = configs.reduce(
			(acc, curr) => {
				acc[curr.key as ConfigKey] = curr.value;
				return acc;
			},
			{} as Record<ConfigKey, string>
		);

		this.lastConfigUpdate = new Date();
	}

	get(key: ConfigKey): string {
		if (!this.ConfigManagerEnabled) {
			return keysFromEnv[key] || "";
		}
		return this.keysFromDB[key] || keysFromEnv[key] || "";
	}

	/**
	 * What an administrator saved under this key, or undefined when nothing was
	 * saved. Unlike `get`, a saved empty string counts: `get` treats "" as unset
	 * and falls back to the environment, which is right for most settings and
	 * wrong for one whose clearing must stick.
	 */
	getSaved(key: ConfigKey | ExtraConfigKeys): string | undefined {
		if (!this.ConfigManagerEnabled) return undefined;
		return Object.prototype.hasOwnProperty.call(this.keysFromDB, key)
			? this.keysFromDB[key as ConfigKey]
			: undefined;
	}

	async updateSemaphore() {
		await this.semaphoreCollection?.updateOne(
			{ key: Semaphores.CONFIG_UPDATE },
			{
				$set: {
					updatedAt: new Date(),
				},
				$setOnInsert: {
					createdAt: new Date(),
				},
			},
			{ upsert: true }
		);
	}

	async set(key: ConfigKey | ExtraConfigKeys, value: string) {
		if (!this.ConfigManagerEnabled) throw new Error("Config manager is disabled");
		await this.configCollection?.updateOne({ key }, { $set: { value } }, { upsert: true });
		this.keysFromDB[key as ConfigKey] = value;
		await this.updateSemaphore();
	}

	async delete(key: ConfigKey) {
		if (!this.ConfigManagerEnabled) throw new Error("Config manager is disabled");
		await this.configCollection?.deleteOne({ key });
		delete this.keysFromDB[key];
		await this.updateSemaphore();
	}

	async clear() {
		if (!this.ConfigManagerEnabled) throw new Error("Config manager is disabled");
		await this.configCollection?.deleteMany({});
		this.keysFromDB = {};
		await this.updateSemaphore();
	}

	getPublicConfig() {
		let config = {
			...Object.fromEntries(
				Object.entries(keysFromEnv).filter(([key]) => key.startsWith("PUBLIC_"))
			),
		} as Record<PublicConfigKey, string>;

		if (this.ConfigManagerEnabled) {
			config = {
				...config,
				...Object.fromEntries(
					Object.entries(this.keysFromDB).filter(([key]) => key.startsWith("PUBLIC_"))
				),
			};
		}

		const publicEnvKeys = Object.keys(publicEnv);

		return Object.fromEntries(
			Object.entries(config).filter(([key]) => publicEnvKeys.includes(key))
		) as Record<PublicConfigKey, string>;
	}
}

// Create the instance and initialize it.
const configManager = new ConfigManager();

export const ready = (async () => {
	if (!building) {
		await configManager.init();
	}
})();

type ExtraConfigKeys =
	| "OLD_MODELS"
	| "METRICS_ENABLED"
	| "METRICS_PORT"
	| "MCP_SERVERS"
	| "MCP_FORWARD_HF_USER_TOKEN"
	| "MCP_TOOL_TIMEOUT_MS"
	/** Longest silence (ms) tolerated inside a model stream; default 300000, at least 30000. */
	| "CHAT_STREAM_IDLE_TIMEOUT_MS"
	/** Longest silence (ms) once a tool call has started; default 1200000, never below the base limit. */
	| "CHAT_STREAM_TOOLCALL_IDLE_TIMEOUT_MS"
	/** Hard cap (minutes) on one chat turn; default 30, at least 1. */
	| "CHAT_TURN_MAX_MINUTES"
	| "EXA_API_KEY"
	/** Where the chat reaches Gotenberg (the kit's `office` profile); empty is off. */
	| "CHAT_GOTENBERG_URL"
	/** Where the chat reaches the redaction service's `/healthz`, for the admin Services page only; empty tries the kit's own address. */
	| "CHAT_REDACTION_URL"
	/** The Pystino release the kit pins (`kit/compose.yaml`), shown by the admin Services page when the gateway does not say. */
	| "PYSTINO_VERSION"
	/** Where the chat reaches the document service (ADR 0103); with the secret, turns `doc_*` on. */
	| "CHAT_DOCUMENTS_URL"
	/** The shared secret the document service expects in `X-Cerea-Documents-Secret`. */
	| "CHAT_DOCUMENTS_SECRET"
	/** Where browsers reach a Euro-Office Document Server; with the secret, Word, Excel and PowerPoint files open in its editor. */
	| "CHAT_EURO_OFFICE_URL"
	/** Where browsers reach a CryptPad instance (main origin); with a key secret, Word, Excel and PowerPoint files open in its editors. */
	| "CHAT_CRYPTPAD_URL"
	/** Where Cerea itself reaches the server, when that is not the public URL. */
	| "CHAT_EURO_OFFICE_INTERNAL_URL"
	/** Where the server reaches Cerea (base path included); the public origin when empty. */
	| "CHAT_EURO_OFFICE_CALLBACK_URL"
	/** The issuer a machine link's bearer must carry (`iss`, exact match after
	 * trailing-slash normalization). Defaults to `OPENID_PROVIDER_URL` so a
	 * normal deployment needs nothing extra; set separately so a test harness
	 * can point machine tokens at a mock issuer without touching the browser
	 * login's OIDC config. */
	| "CODE_MACHINE_ISSUER"
	/** The audience (`aud`) a machine link's bearer must carry. */
	| "CODE_MACHINE_AUDIENCE"
	/** The authorized party (`azp`/`client_id`) a machine link's bearer must
	 * carry — the enrollment CLI's OAuth client id. */
	| "CODE_MACHINE_CLIENT_ID"
	/** How galopin signs in: `device`, `loopback` or `auto` (the default: it decides on the machine). */
	| "CODE_MACHINE_FLOW"
	/** The gateway's own service credential for `/internal/*` (ADR 0093
	 * §9.3): minted by `./configure`, passed over the compose network only,
	 * compared in constant time (`internalAuth.ts`). Not in `.env` — a
	 * deployment secret, not a documented setting a person edits. */
	| "CHAT_ERASURE_TOKEN"
	/** Web Push identity (`server/push/`): the key pair and contact `./configure`
	 * mints once. Unset, or not a matching pair, switches push off everywhere. */
	| "CHAT_VAPID_PUBLIC_KEY"
	| "CHAT_VAPID_PRIVATE_KEY"
	| "CHAT_VAPID_SUBJECT"
	/** The gateway origin (or `/v1` base) `galopin enroll`'s `--gateway`
	 * needs, printed by the pairing dialog and the device list's re-enroll
	 * prompt. Unset on a deployment that serves no gateway to machines;
	 * the dialog falls back to the browser's own origin rather than
	 * guessing a gateway address server-side. */
	| "CODE_GATEWAY_ORIGIN"
	/** The administrator's switch for cloud environments (ADR 0130): exactly "false" turns them off; never turns them on beyond the operator's CLOUD_ENVIRONMENTS. */
	| "CLOUD_ENVIRONMENTS_ENABLED"
	/** Artifact share links (ADR 0120): on unless exactly "false"; the admin toggle overrides it. */
	| "ARTIFACT_SHARING_ENABLED"
	/** Versions kept per artifact (C122): empty or 0 = unlimited; the admin value overrides it. */
	| "ARTIFACT_MAX_VERSIONS"
	/** The share subdomain's full origin; unset means links live at a path on the app's origin. */
	| "ARTIFACT_SHARE_ORIGIN"
	/** The path prefix links carry on the app's origin (default `<base>/s`). */
	| "ARTIFACT_SHARE_PATH";

type ConfigProxy = ConfigManager & { [K in ConfigKey | ExtraConfigKeys]: string };

export const config: ConfigProxy = new Proxy(configManager, {
	get(target, prop, receiver) {
		if (prop in target) {
			return Reflect.get(target, prop, receiver);
		}
		if (typeof prop === "string") {
			return target.get(prop as ConfigKey);
		}
		return undefined;
	},
	set(target, prop, value, receiver) {
		if (prop in target) {
			return Reflect.set(target, prop, value, receiver);
		}
		if (typeof prop === "string") {
			target.set(prop as ConfigKey, value);
			return true;
		}
		return false;
	},
}) as ConfigProxy;
