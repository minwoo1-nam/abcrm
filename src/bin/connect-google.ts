#!/usr/bin/env node
// Google 계정(Gmail + Calendar) 연결. 한 번만 실행하면 이후 자동 수집된다.
import { createServer } from "node:http";
import { createApp } from "../app.js";
import { GOOGLE_SCOPES, oauthClient } from "../connectors/google/client.js";
import { sealSecret } from "../connectors/secrets.js";

const port = Number(process.env.ABCRM_OAUTH_PORT ?? 53682);
const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
const client = oauthClient(redirectUri);
const url = client.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: GOOGLE_SCOPES });

const app = await createApp();
const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", redirectUri);
  if (u.pathname !== "/oauth2callback") { res.writeHead(404).end(); return; }
  const code = u.searchParams.get("code");
  if (!code) { res.writeHead(400).end(u.searchParams.get("error") ?? "no code"); return; }
  try {
    const { tokens } = await client.getToken(code);
    if (!tokens.refresh_token) throw new Error("refresh token을 받지 못했습니다. 다시 시도해 주세요.");
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token!, audience: process.env.GOOGLE_CLIENT_ID });
    const account = ticket.getPayload()?.email ?? "google";
    const secret = sealSecret(JSON.stringify({ refresh_token: tokens.refresh_token }));
    await app.store.upsertConnection({ channel: "gmail", account, secret });
    await app.store.upsertConnection({ channel: "gcal", account, secret });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<p>${account} 연결 완료. 이 창을 닫아도 됩니다.</p>`);
    console.log(`연결 완료: ${account}. 'npm run sync'로 첫 수집을 시작하세요.`);
  } catch (e) {
    res.writeHead(500).end(String(e));
    console.error(e);
  } finally {
    server.close();
    await app.close();
  }
});
server.listen(port, "127.0.0.1", () => {
  console.log(`아래 주소를 브라우저에서 열어 Google 계정을 연결하세요:\n\n${url}\n`);
});
