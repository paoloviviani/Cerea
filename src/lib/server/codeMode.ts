import { appConfig } from "#lib/server/appConfig.ts";

/**
 * The deployment switch for code mode (ADR 0141, `CHAT_CODE_MODE`): whether code the model runs in
 * the server sandbox may call the conversation's tools through its `tools` module.
 *
 * On unless explicitly `"false"`: code mode needs the server sandbox (`CHAT_CODE_EXECUTION=server`
 * with a manager answering), and where there is none this switch changes nothing. An administrator
 * turns it off under Administration -> Assistant -> Code mode to compare a deployment with and
 * without it; `execute_code` then behaves as it did before, and its description does not mention
 * `tools`.
 */
export function codeModeSwitchOn(): boolean {
	return appConfig.CHAT_CODE_MODE;
}
