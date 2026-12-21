import { createServer as createNetServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startMcpHttpServer } from "../http-server.js";

describe("startMcpHttpServer graceful drain", () => {
  it("drains an in-flight keep-alive request and closes promptly before drainMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-http-drain-"));
    const sock = join(dir, "daemon.sock");
    let releaseDaemonReply!: () => void;
    let resolveDaemonReceived!: () => void;
    const daemonReceived = new Promise<void>((resolve) => { resolveDaemonReceived = resolve; });
    const srv = createNetServer((socket) => {
      socket.on("data", (chunk) => {
        const line = chunk.toString("utf8").trim();
        if (!line) return;
        const req = JSON.parse(line) as { id: number };
        resolveDaemonReceived();
        releaseDaemonReply = () => {
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result: { pid: 123 } })}\n`);
        };
      });
    });
    await new Promise<void>((resolve) => srv.listen(sock, resolve));
    srv.unref();

    const handle = await startMcpHttpServer({
      socketPath: sock,
      host: "127.0.0.1",
      port: 0,
      token: "secret-token",
      version: "0.2.4",
      log: () => undefined,
    });

    try {
      const reqPromise = fetch(handle.url, {
        method: "POST",
        headers: {
          authorization: "Bearer secret-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "cello_status", arguments: {} },
        }),
      });

      await daemonReceived;
      const closeStart = Date.now();
      const closePromise = handle.close(5000);

      // Give close() a tick to enter closing mode, then let the in-flight daemon reply finish.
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
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
