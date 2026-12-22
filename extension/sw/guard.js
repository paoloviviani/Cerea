/**
 * A network rule for the tabs the debugger is attached to: a page there cannot load Cerea, even by
 * sending itself to it between two checks. Cerea's approval cards live there.
 */

const RULE_ID = 1;

/** @param {typeof chrome} api @param {string | undefined} origin @param {number[]} tabIds */
export async function guardTabs(api, origin, tabIds) {
	const addRules =
		origin && tabIds.length
			? [
					{
						id: RULE_ID,
						priority: 1,
						action: { type: /** @type {const} */ ("block") },
						condition: {
							urlFilter: `|${origin}/`,
							resourceTypes: /** @type {any} */ (["main_frame", "sub_frame"]),
							tabIds,
						},
					},
				]
			: [];
	await api.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RULE_ID], addRules });
}
