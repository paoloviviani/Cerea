#!/usr/bin/env node
// A stand-in for the browser executable that Playwright MCP's extension mode spawns: it hands the
// connect URL to the fake Cerea and exits.
import http from "node:http";

const [host, port] = process.env.CEREA_ANNOUNCE.split(":");
const req = http.request({ host, port: Number(port), method: "POST", path: "/announce" }, (res) =>
	res.resume().on("end", () => process.exit(0))
);
req.on("error", () => process.exit(1));
req.end(JSON.stringify({ url: process.argv[process.argv.length - 1] }));
