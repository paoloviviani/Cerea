/**
 * The typed, frozen configuration object (ADR 0155, step 1): `appConfig.CHAT_CODE_MODE` is a
 * boolean, `appConfig.OPENAI_BASE_URL` a string. Server-only: nothing here may reach the client
 * bundle, and no secret is ever copied into public environment.
 *
 * The object is a typed VIEW, not a copy taken at start-up, because two things change under it:
 * the administrator's database overlay (`config`, when the config manager is on) and the process
 * environment in tests. Each property is read when asked and parsed by the one parser in
 * `env/schema.ts`, so it keeps exactly the value the old `config.X === "true"` sites computed.
 * Keys with `source: "env"` / `"process"` never see the database overlay, as before.
 *
 * `validateConfigAtBoot` parses the whole environment once at start-up and logs what the schema
 * dislikes. It never refuses to start: an invalid value behaves as it always did.
 */
import { env as serverEnv } from "$env/dynamic/private";
import { config } from "#lib/server/config.ts";
import {
	ENV_KEYS,
	parseEnv,
	parseValue,
	type EnvConfig,
	type EnvKey,
} from "#lib/server/env/schema.ts";

function raw(key: EnvKey): string | undefined {
	const source = ENV_KEYS[key].source;
	if (source === "process") return process.env[key];
	if (source === "env") return serverEnv[key];
	// Through the proxy, so the database overlay applies (and a mocked `config` object works).
	return (config as unknown as Record<string, string | undefined>)[key];
}

const view = {} as Record<string, unknown>;
for (const key of Object.keys(ENV_KEYS) as EnvKey[]) {
	// Saved-row-only keys are not offered here: reading them through env + overlay would be wrong.
	// Read them with `config.getSaved`.
	if (ENV_KEYS[key].savedOnly) continue;
	Object.defineProperty(view, key, { enumerable: true, get: () => parseValue(key, raw(key)) });
}

export const appConfig: EnvConfig = Object.freeze(view) as EnvConfig;

/** Parse the whole environment once; returns the warnings (the caller logs them). */
export function validateConfigAtBoot() {
	return parseEnv((key) => raw(key)).warnings;
}
