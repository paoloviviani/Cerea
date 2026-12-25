/**
 * Tools code cannot call through the `tools` module (ADR 0141, item 8). They stay available to the
 * model as ordinary tool calls.
 *
 * - `execute_code` itself: no recursion.
 * - `agent_start`, `agent_send`, `agent_stop` and `agent_delete`: they start, drive, stop or delete
 *   coding sessions on the person's computers.
 * - `helpers`: it can delete the chat's sub-agents and background tasks.
 * - `this_schedule`: it changes when the run's own schedule runs.
 * - `browse`: the retired browsing sub-agent (its name stays reserved).
 *
 * Any builtin that can park the turn on the person's answer (`mayPark`) is out as well, in code
 * (`executeToolCalls`): a script has no way to take an answer from a card the turn is parked on.
 */
export const NESTED_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
	"execute_code",
	"agent_start",
	"agent_send",
	"agent_stop",
	"agent_delete",
	"helpers",
	"browse",
	"this_schedule",
]);
