import type { Page, Route } from "playwright/test";

// The panel's calls about agents, answered from rows written as the panel reads them. A spec gives
// what a screen shows; the shape `/api/v3` sends is made here.

type Row = Record<string, unknown>;
type Answer<T> = () => T;

const json = (route: Route, body: unknown) =>
	route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });

/** A session as `GET /api/v3/agents` lists it. */
function session(row: Row) {
	const { provider, state, cancelled, permissionMode, autoClasses, childSummary, spawnedBy } = row;
	const children = childSummary as { children: number; running: number; waiting: number } | null;
	const from = spawnedBy as { sessionId: string; title?: string } | undefined;
	return {
		...row,
		engineId: provider,
		state: state === "waiting-permission" ? "waiting_approval" : state,
		updatedAt: new Date((row.updatedAt as string) ?? Date.now()).toISOString(),
		modeId: row.modeId ?? null,
		modelId: row.modelId ?? null,
		effort: row.effort ?? null,
		permissions: autoClasses ? "auto" : permissionMode,
		...(cancelled ? { stopped: true } : {}),
		...(children
			? {
					subagents: {
						total: children.children,
						running: children.running,
						waiting: children.waiting,
					},
				}
			: {}),
		...(from ? { startedBy: { ...from, agentId: from.sessionId } } : {}),
	};
}

const forSession = (route: Route, agentId: string) =>
	new URL(route.request().url()).searchParams.get("agentId") === agentId;

/** A GET of `path` (after `/api/v3/agents`) for one session, or for any with `null`. */
async function read(page: Page, path: string, agentId: string | null, body: Answer<unknown>) {
	await page.route(`**/api/v3/agents${path}?*`, (route) =>
		route.request().method() === "GET" && (agentId === null || forSession(route, agentId))
			? json(route, body())
			: route.fallback()
	);
}

export async function routeAgents(page: Page, body: Answer<{ agents: Row[] }>) {
	await read(page, "", null, () => ({
		items: body().agents.map(session),
		nextCursor: null,
		complete: true,
	}));
}

export async function routeAgent(
	page: Page,
	agentId: string,
	body: Answer<{ agent: Row; cwd?: string; enrollmentExpired?: boolean }>
) {
	await read(page, "/detail", agentId, () => {
		const { agent, cwd, enrollmentExpired = false } = body();
		return { agent: session(agent), cwd, enrollmentExpired };
	});
}

export async function routeSubagents(
	page: Page,
	agentId: string,
	body: Answer<{ subagents: Row[] }>
) {
	await read(page, "/subagents", agentId, () => ({
		items: body().subagents.map((row) => ({ ...row, engineId: row.provider })),
		nextCursor: null,
	}));
}

export async function routeModes(page: Page, body: Answer<{ modes: unknown[] }>) {
	await read(page, "/engines/modes", null, () => ({ items: body().modes }));
}

export async function routeModels(page: Page, body: Answer<{ models: Row[] }>) {
	await read(page, "/engines/models", null, () => ({
		items: body().models.map((model) => ({ efforts: [], ...model })),
		hidden: 0,
	}));
}

export async function routeEngines(page: Page, body: Answer<{ providers: Row[] }>) {
	await read(page, "/engines", null, () => ({
		items: body().providers.map(({ id }) => ({ id })),
		enrollmentExpired: body().providers.some((p) => p.enrollmentExpired),
	}));
}

export async function routeRules(page: Page, agentId: string, body: Answer<Row>) {
	await read(page, "/rules", agentId, () => {
		const { mode, savedApprovals, ...rules } = body();
		return {
			...rules,
			permissions: mode,
			exceptions: ((savedApprovals ?? []) as Row[]).map(({ sessionId, ...saved }) => ({
				...saved,
				agentId: sessionId,
			})),
		};
	});
}

export async function routeCommands(
	page: Page,
	agentId: string,
	body: Answer<{ commands: Row[] }>
) {
	await read(page, "/commands", agentId, () => ({
		items: body().commands.map(({ agent, model, ...command }) => ({
			shellSnippets: [],
			fileRefs: [],
			...command,
			...(agent ? { modeId: agent } : {}),
			...(model ? { modelId: model } : {}),
		})),
		nextCursor: null,
	}));
}

/** What a write sent, without the two ids every one of them names the session by. */
function sent(route: Route): Row {
	const body = { ...(route.request().postDataJSON() as Row) };
	delete body.computerId;
	delete body.agentId;
	return body;
}

/** A refused write, as `/api/v3` words one. */
export interface Refusal {
	status: number;
	detail: string;
	code?: string;
}

type Act = (body: Row) => void | Refusal | Promise<void | Refusal>;

async function write(
	page: Page,
	path: string,
	method: string,
	agentId: string,
	takes: (body: Row) => boolean,
	act: (body: Row) => unknown
) {
	await page.route(`**/api/v3/agents${path}`, async (route) => {
		const request = route.request();
		if (request.method() !== method) return route.fallback();
		const { agentId: named } = request.postDataJSON() as { agentId: string };
		const body = sent(route);
		if (named !== agentId || !takes(body)) return route.fallback();
		const answer = (await act(body)) as Refusal | Row | undefined;
		if (answer && "status" in answer) {
			return route.fulfill({
				status: answer.status as number,
				contentType: "application/problem+json",
				body: JSON.stringify({ code: "invalid_request", ...answer }),
			});
		}
		return answer ? json(route, answer) : route.fulfill({ status: 204 });
	});
}

const any = () => true;

export const onStop = (page: Page, agentId: string, act: Act) =>
	write(page, "/stop", "POST", agentId, any, act);

export const onCompact = (page: Page, agentId: string, act: Act) =>
	write(page, "/compact", "POST", agentId, any, act);

/** Rolling back names a message; undoing that names none. */
export const onRevert = (page: Page, agentId: string, act: Act) =>
	write(page, "/revert", "POST", agentId, (body) => body.messageId !== null, act);

export const onUnrevert = (page: Page, agentId: string, act: Act) =>
	write(
		page,
		"/revert",
		"POST",
		agentId,
		(body) => body.messageId === null,
		() => act({})
	);

/** One setting of a session: `mode`, `model`, `permissions`, `effort` or `name`. */
export const onSetting = (page: Page, agentId: string, setting: string, act: Act) =>
	write(page, "", "PATCH", agentId, (body) => setting in body, act);

/** A prompt, told apart from a slash command, which gets the command's own fields. */
export const onMessage = (page: Page, agentId: string, act: Act) =>
	write(page, "/messages", "POST", agentId, (body) => !("command" in body), act);

export const onCommand = (page: Page, agentId: string, act: Act) =>
	write(
		page,
		"/messages",
		"POST",
		agentId,
		(body) => "command" in body,
		({ command, messageId }) => act({ ...(command as Row), messageId })
	);

export async function onHandoff(
	page: Page,
	agentId: string,
	act: (body: Row) => { agent: Row; deviceId: string }
) {
	await write(page, "/handoff", "POST", agentId, any, ({ targetComputerId, ...body }) => {
		const made = act(targetComputerId ? { ...body, targetDevice: targetComputerId } : body);
		return { computerId: made.deviceId, agent: session(made.agent) };
	});
}
