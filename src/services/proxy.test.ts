import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CookUnityAuth } from "./auth.js";

test("behind a proxy the sign-in refresh asks for a CONNECT tunnel", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cookunity-mcp-"));
  const path = join(directory, "token.json");
  writeFileSync(path, JSON.stringify({ refresh_token: "made-up" }));
  const seen: string[] = [];
  const proxy = createServer((request, response) => { seen.push(`${request.method} ${request.url}`); response.writeHead(405).end(); });
  proxy.on("connect", (request, socket) => { seen.push(`CONNECT ${request.url}`); socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const saved = { ...process.env };
  context.after(() => { process.env = saved; proxy.close(); rmSync(directory, { recursive: true, force: true }); });
  for (const name of ["https_proxy", "no_proxy", "NO_PROXY"]) delete process.env[name];
  process.env.HTTPS_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

  await assert.rejects(new CookUnityAuth({ kind: "refresh", tokenFile: path }).getAccessToken(), /refresh failed/);
  assert.deepEqual(seen, ["CONNECT auth.cookunity.com:443"]);
});
