#!/usr/bin/env node
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { createApp } from "../app.js";
import { buildServer } from "../mcp/server.js";

// 원격 MCP 클라이언트용 Streamable HTTP 서버 (stateless).
// MVP: 기본은 127.0.0.1 바인딩 + 선택적 Bearer 토큰. 다중 사용자 OAuth는 다음 단계.
const port = Number(process.env.PORT ?? 3333);
const host = process.env.HOST ?? "127.0.0.1";
const token = process.env.ABCRM_HTTP_TOKEN;
const app = await createApp();
app.startBackgroundSync();

function authorized(header: string | undefined) {
  if (!token) return true;
  const got = Buffer.from(header ?? "");
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

createServer(async (req, res) => {
  if (req.url === "/health") { res.writeHead(200).end("ok"); return; }
  if (!req.url?.startsWith("/mcp")) { res.writeHead(404).end(); return; }
  if (!authorized(req.headers.authorization)) { res.writeHead(401).end(); return; }
  if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }).end(); return; }

  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { res.writeHead(400).end("invalid json"); return; }

  const server = buildServer(app.store, app.pipeline, app.deps);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}).listen(port, host, () => {
  console.error(`[abcrm] MCP HTTP server on http://${host}:${port}/mcp (extractor: ${app.pipeline.extractor.name})`);
});
