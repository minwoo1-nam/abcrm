#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createApp } from "../app.js";
import { buildServer } from "../mcp/server.js";

// Claude Desktop 등 로컬 MCP 클라이언트용 (stdout은 MCP 전용이므로 로그는 stderr로)
const app = await createApp();
app.startBackgroundSync();
const server = buildServer(app.store, app.pipeline, app.deps);
await server.connect(new StdioServerTransport());
console.error(`[abcrm] MCP stdio server ready (extractor: ${app.pipeline.extractor.name})`);

const shutdown = async () => { await server.close(); await app.close(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
