import { describe, expect, it } from "vitest";
import { DaemonRoute, requestScope } from "../call-proxy.js";
import { DaemonGone, DaemonRefused, type IpcClient } from "../v2.js";

function fakeClient(result: unknown, onCall?: (method: string) => void): IpcClient {
  return {
    call: async (method: string) => {
      onCall?.(method);
      return result;
    },
    close: () => undefined,
  } as unknown as IpcClient;
}

describe("DaemonRoute transient connect retry", () => {
  it("retries ENOENT, ECONNREFUSED, DaemonGone, and cause.code while daemon restarts", async () => {
    let attempts = 0;
    const route = new DaemonRoute("/tmp/fake.sock", () => undefined, {
      connectRetryMs: 1000,
      connectRetryIntervalMs: 15,
      connect: async () => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error("connect ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        if (attempts === 2) throw new DaemonGone();
        if (attempts === 3) {
          const cause = new Error("refused") as NodeJS.ErrnoException;
          cause.code = "ECONNREFUSED";
          throw new Error("wrapped", { cause });
        }
        return fakeClient({ ok: true, attempt: attempts });
      },
    });

    const out = await route.proxy().call("status", { agent: "a1" });
    expect(out).toEqual({ ok: true, attempt: 4 });
    expect(attempts).toBe(4);
  });

  it("rethrows transient error once connectRetryMs deadline is exhausted", async () => {
    let attempts = 0;
    const route = new DaemonRoute("/tmp/fake.sock", () => undefined, {
      connectRetryMs: 60,
      connectRetryIntervalMs: 15,
      connect: async () => {
        attempts += 1;
        throw new DaemonGone();
      },
    });

    await expect(route.proxy().call("status", { agent: "a1" })).rejects.toThrow(DaemonGone);
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  it("does not retry non-transient errors", async () => {
    let attempts = 0;
    const route = new DaemonRoute("/tmp/fake.sock", () => undefined, {
      connectRetryMs: 1000,
      connectRetryIntervalMs: 20,
      connect: async () => {
        attempts += 1;
        throw new Error("permission denied");
      },
    });

    await expect(route.proxy().call("status", { agent: "a1" })).rejects.toThrow("permission denied");
    expect(attempts).toBe(1);
  });

  it("aborts immediately if signal aborts while connect() is resolving (never executes RPC)", async () => {
    const ac = new AbortController();
    let rpcCalled = false;
    let clientClosed = false;
    const route = new DaemonRoute("/tmp/fake.sock", () => undefined, {
      connectRetryMs: 1000,
      connectRetryIntervalMs: 20,
      connect: async () => {
        await new Promise((r) => setTimeout(r, 20));
        ac.abort();
        return {
          call: async () => {
            rpcCalled = true;
            return { ok: true };
          },
          close: () => {
            clientClosed = true;
          },
        } as unknown as IpcClient;
      },
    });

    await expect(
      requestScope.run({ signal: ac.signal, commits: [] }, () => route.proxy().call("send", { agent: "a1" })),
    ).rejects.toThrow(DaemonRefused);
    expect(rpcCalled).toBe(false);
    expect(clientClosed).toBe(true);
  });

  it("retries transient connect failures in commit() and completes commit_read", async () => {
    let attempts = 0;
    const called: string[] = [];
    const route = new DaemonRoute("/tmp/fake.sock", () => undefined, {
      connectRetryMs: 500,
      connectRetryIntervalMs: 15,
      connect: async () => {
        attempts += 1;
        if (attempts < 3) throw new DaemonGone();
        return fakeClient({ committed: true }, (m) => called.push(m));
      },
    });

    route.commit({ id: "static", label: "static" }, [{ agent: "a1", token: "tok1" }]);
    await route.flush(1000);
    expect(attempts).toBe(3);
    expect(called).toEqual(["commit_read"]);
  });

  it("logs commit_failed without throwing when commit() exhausts retries", async () => {
    const events: string[] = [];
    const route = new DaemonRoute("/tmp/fake.sock", (ev) => events.push(ev), {
      connectRetryMs: 40,
      connectRetryIntervalMs: 15,
      connect: async () => {
        throw new DaemonGone();
      },
    });

    route.commit({ id: "static", label: "static" }, [{ agent: "a1", token: "tok1" }]);
    await route.flush(1000);
    expect(events).toContain("mcp.http.read.commit_failed");
  });
});
