import { describe, expect, it } from "vitest";
import { DaemonRoute, requestScope } from "../call-proxy.js";
import { DaemonRefused, type IpcClient } from "../v2.js";

function fakeClient(result: unknown): IpcClient {
  return {
    call: async () => result,
    close: () => undefined,
  } as unknown as IpcClient;
}

describe("DaemonRoute transient connect retry", () => {
  it("retries ENOENT/ECONNREFUSED while daemon restarts and succeeds once back", async () => {
    let attempts = 0;
    const route = new DaemonRoute("/tmp/fake.sock", () => undefined, {
      connectRetryMs: 1000,
      connectRetryIntervalMs: 20,
      connect: async () => {
        attempts += 1;
        if (attempts < 4) {
          const err = new Error("connect ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return fakeClient({ ok: true, attempt: attempts });
      },
    });

    const out = await route.proxy().call("status", { agent: "a1" });
    expect(out).toEqual({ ok: true, attempt: 4 });
    expect(attempts).toBe(4);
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

  it("aborts retry immediately when request scope signal aborts", async () => {
    let attempts = 0;
    const ac = new AbortController();
    const route = new DaemonRoute("/tmp/fake.sock", () => undefined, {
      connectRetryMs: 5000,
      connectRetryIntervalMs: 100,
      connect: async () => {
        attempts += 1;
        if (attempts === 1) setTimeout(() => ac.abort(), 15);
        const err = new Error("connect ECONNREFUSED") as NodeJS.ErrnoException;
        err.code = "ECONNREFUSED";
        throw err;
      },
    });

    await expect(
      requestScope.run({ signal: ac.signal, commits: [] }, () => route.proxy().call("status", { agent: "a1" })),
    ).rejects.toThrow(DaemonRefused);
    expect(attempts).toBeLessThanOrEqual(2);
  });
});
