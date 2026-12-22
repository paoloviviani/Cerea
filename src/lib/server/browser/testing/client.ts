/** A plain MCP client per (server, isolation) over the local transport, without the pool's
 * negotiation and caching, for specs. */
import { Client } from "@modelcontextprotocol/client";
import { createLocalTransport } from "#lib/server/mcp/localTransport.ts";

const clients = new Map<string, Client>();

export async function getClient(
	server: { url: string },
	_signal?: AbortSignal,
	isolation = ""
): Promise<Client> {
	const key = `${server.url}|${isolation}`;
	const have = clients.get(key);
	if (have?.transport) return have;
	const client = new Client({ name: "spec", version: "0" });
	await client.connect(await createLocalTransport(server.url));
	clients.set(key, client);
	return client;
}

export async function disposeAllClientsForTests(): Promise<void> {
	await Promise.all([...clients.values()].map((c) => c.close().catch(() => {})));
	clients.clear();
}
