import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startMcpHttpServer } from "../http-server.js";
import { fakeDaemon } from "./helpers/fake-daemon.js";

const TOKEN = "t".repeat(40);
const LEGACY = "2025-06-18";

describe("startMcpHttpServer graceful drain", () => {
  it("drains an in-flight keep-alive request and closes promptly before drainMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-http-drain-"));
    const fake = await fakeDaemon(dir);
    let releaseDaemonReply!: () => void;
    let resolveDaemonReceived!: () => void;
    const daemonReceived = new Promise<void>((resolve) => { resolveDaemonReceived = resolve; });
    fake.respond = async (method) => {
      if (method === "agents") {
        resolveDaemonReceived();
        await new Promise<void>((resolve) => { releaseDaemonReply = resolve; });
        return { agents: [] };
      }
      return undefined;
    };

    const handle = await startMcpHttpServer({
      socketPath: fake.path,
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
      version: "0.2.4",
      log: () => undefined,
    });

    try {
      const baseHeaders = {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      const initRes = await fetch(handle.url, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "drain-test", version: "0" } },
        }),
      });
      expect(initRes.status).toBe(200);
      await initRes.text();
      const sid = initRes.headers.get("mcp-session-id")!;
      const sessionHeaders = { ...baseHeaders, "mcp-session-id": sid, "mcp-protocol-version": LEGACY };
      await (await fetch(handle.url, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      })).text();

      const reqPromise = fetch(handle.url, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "cello_agent_info", arguments: { section: "agents" } },
        }),
      });

      await daemonReceived;
      const closeStart = Date.now();
      const closePromise = handle.close(5000);

      await new Promise((r) => setTimeout(r, 30));
      releaseDaemonReply();

      const res = await reqPromise;
      expect(res.status).toBe(200);
      await res.text();
      await closePromise;
      // Must close promptly once the in-flight request completes (well below 5000ms drainMs).
      expect(Date.now() - closeStart).toBeLessThan(1500);
    } finally {
      await handle.close(0);
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
