/**
 * Inline-only HTTP MCP exposure and defense-in-depth guards for:
 *   - cello_verify_seal (verify_seal)
 *   - cello_verify_transcript (verify_transcript)
 *   - cello_export_transcript (export_transcript)
 * Also verifies signals-endorse-propose / signals-endorse-pending pass through WEB_OPERATIONS automatically.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  WEB_OPERATIONS,
  adaptWebOperation,
  buildWebOperations,
  collectToolNames,
  resolveAllowedTools,
} from "../tool-allowlist.js";
import {
  DaemonRoute,
  MAX_INLINE_JSON_BYTES,
  enforceInlineParams,
  type ToolProxy,
} from "../call-proxy.js";
import { guardProxy } from "../agent-guard.js";
import { startMcpHttpServer, type McpHttpHandle } from "../http-server.js";
import { inputSchema, type Operation } from "../v2.js";
import { A, B, fakeDaemon, type Fake } from "./helpers/fake-daemon.js";

const SEAL_KEY = "11".repeat(32);
const SESSION_ID = "22".repeat(16);
const TOKEN = "t".repeat(40);

describe("WEB_OPERATIONS inline-only adaptation", () => {
  it("exposes verify_seal, verify_transcript, and export_transcript in WEB_OPERATIONS and collectToolNames", () => {
    const names = collectToolNames();
    expect(names).toContain("cello_verify_seal");
    expect(names).toContain("cello_verify_transcript");
    expect(names).toContain("cello_export_transcript");

    const defaultAllowed = resolveAllowedTools(names, undefined);
    expect(defaultAllowed.has("cello_verify_seal")).toBe(true);
    expect(defaultAllowed.has("cello_verify_transcript")).toBe(true);
    expect(defaultAllowed.has("cello_export_transcript")).toBe(true);
  });

  it("strips file and requires inline json on verify_seal and verify_transcript (agentless)", () => {
    for (const method of ["verify_seal", "verify_transcript"] as const) {
      const op = WEB_OPERATIONS.find((o) => o.method === method);
      expect(op, `${method} in WEB_OPERATIONS`).toBeDefined();
      expect(op!.scoped).toBe(false);
      expect(op!.acts).toBe(false);

      const paramNames = op!.params.map((p) => p.name);
      expect(paramNames).not.toContain("file");
      expect(paramNames).toContain("json");
      expect(paramNames).toContain("seal_key");

      const jsonParam = op!.params.find((p) => p.name === "json")!;
      expect(jsonParam.kind).toBe("string");
      expect(jsonParam.required).toBe(true);

      const shape = inputSchema(op!);
      expect("file" in shape).toBe(false);
      expect("agent" in shape).toBe(false);
      expect("json" in shape).toBe(true);
      expect("seal_key" in shape).toBe(true);
      expect(shape["json"]!.safeParse(undefined).success).toBe(false);
      expect(shape["json"]!.safeParse("{}").success).toBe(true);

      // Zero em-dashes in user-facing copy
      expect(op!.description).not.toContain("\u2014");
      for (const p of op!.params) expect(p.description).not.toContain("\u2014");
    }
  });

  it("strips out and exposes inline export cleanly on export_transcript (agent-scoped)", () => {
    const op = WEB_OPERATIONS.find((o) => o.method === "export_transcript");
    expect(op).toBeDefined();
    expect(op!.scoped).toBe(true);

    const paramNames = op!.params.map((p) => p.name);
    expect(paramNames).not.toContain("out");
    expect(paramNames).toContain("session_id");
    expect(paramNames).toContain("inline");
    expect(paramNames).toContain("reveal");
    expect(paramNames).toContain("all");
    expect(paramNames).toContain("seal_id");

    const shape = inputSchema(op!);
    expect("out" in shape).toBe(false);
    expect("agent" in shape).toBe(true);
    expect("session_id" in shape).toBe(true);
    expect("inline" in shape).toBe(true);
    expect(shape["inline"]!.safeParse(undefined).success).toBe(true);
    expect(shape["inline"]!.safeParse(true).success).toBe(true);

    // Zero em-dashes in user-facing copy
    expect(op!.description).not.toContain("\u2014");
    for (const p of op!.params) expect(p.description).not.toContain("\u2014");
  });

  it("produces identical inline schemas against 0.0.343+ operation definitions that already have json/inline", () => {
    const verify343: Operation = {
      command: "verify-seal",
      tool: "cello_verify_seal",
      method: "verify_seal",
      group: "Seals",
      summary: "Verify a seal",
      description: "Provide either file or json.",
      scoped: false,
      acts: false,
      local: true,
      params: [
        { name: "file", kind: "string", required: false, positional: true, description: "File path" },
        { name: "json", kind: "string", description: "Inline JSON" },
        { name: "seal_key", kind: "string", required: true, description: "Seal key" },
      ],
    };
    const adaptedVerify = adaptWebOperation(verify343);
    expect(adaptedVerify.params.map((p) => p.name)).toEqual(["json", "seal_key"]);
    expect(adaptedVerify.params[0]!.required).toBe(true);

    const export343: Operation = {
      command: "export-transcript",
      tool: "cello_export_transcript",
      method: "export_transcript",
      group: "Seals",
      summary: "Export transcript",
      description: "Pass out or inline: true.",
      scoped: true,
      acts: false,
      params: [
        { name: "session_id", kind: "string", required: true, positional: true, description: "Session id" },
        { name: "out", kind: "string", required: false, description: "Out path" },
        { name: "inline", kind: "boolean", description: "Inline JSON" },
        { name: "reveal", kind: "string", description: "Positions" },
        { name: "all", kind: "boolean", description: "Show all" },
        { name: "seal_id", kind: "string", description: "Seal id" },
      ],
    };
    const adaptedExport = adaptWebOperation(export343);
    expect(adaptedExport.params.map((p) => p.name)).toEqual(["session_id", "inline", "reveal", "all", "seal_id"]);
  });

  it("passes signals-endorse-propose and signals-endorse-pending through WEB_OPERATIONS automatically", () => {
    const endorseOps: Operation[] = [
      {
        command: "signals-endorse-propose",
        tool: "cello_signals_endorse_propose",
        method: "signals_endorse_propose",
        group: "Trust signals",
        summary: "Draft an outgoing endorsement.",
        description: "Draft an outgoing endorsement for another agent.",
        scoped: true,
        acts: false,
        params: [
          { name: "subject", kind: "string", required: true, positional: true, description: "Agent id" },
          { name: "statement", kind: "string", required: true, positional: true, description: "Statement" },
        ],
      },
      {
        command: "signals-endorse-pending",
        tool: "cello_signals_endorse_pending",
        method: "signals_endorse_pending",
        group: "Trust signals",
        summary: "List pending endorsement drafts.",
        description: "List staged outgoing endorsement drafts.",
        scoped: true,
        acts: false,
        params: [],
      },
    ];
    const webOps = buildWebOperations(endorseOps);
    expect(webOps.map((o) => o.tool)).toEqual(["cello_signals_endorse_propose", "cello_signals_endorse_pending"]);
    expect(webOps[0]).toBe(endorseOps[0]);
    expect(webOps[1]).toBe(endorseOps[1]);
  });
});

describe("call-proxy inline-only defense-in-depth", () => {
  describe("enforceInlineParams (pure)", () => {
    for (const method of ["verify_seal", "verify_transcript"] as const) {
      it(`${method}: rejects file argument (path, empty string, null)`, () => {
        for (const badFile of ["/etc/passwd", "", null]) {
          expect(() => enforceInlineParams(method, { file: badFile, json: "{}", seal_key: SEAL_KEY }))
            .toThrow(/not allowed over HTTP/i);
        }
      });

      it(`${method}: requires non-empty string json`, () => {
        for (const badJson of [undefined, "", "   ", 123, { a: 1 }, null]) {
          expect(() => enforceInlineParams(method, { json: badJson, seal_key: SEAL_KEY }))
            .toThrow(/non-empty JSON string/i);
        }
      });

      it(`${method}: enforces 2 MiB UTF-8 byte cap`, () => {
        const atLimit = "a".repeat(MAX_INLINE_JSON_BYTES);
        expect(enforceInlineParams(method, { json: atLimit, seal_key: SEAL_KEY })).toEqual({
          json: atLimit,
          seal_key: SEAL_KEY,
        });

        const overAscii = "a".repeat(MAX_INLINE_JSON_BYTES + 1);
        expect(() => enforceInlineParams(method, { json: overAscii, seal_key: SEAL_KEY }))
          .toThrow(/exceeds the 2097152 byte limit/i);

        // Multi-byte UTF-8: fewer than 2 MiB code units, but > 2 MiB UTF-8 bytes
        const overUtf8 = "\u00e9".repeat(MAX_INLINE_JSON_BYTES / 2 + 1);
        expect(overUtf8.length).toBeLessThan(MAX_INLINE_JSON_BYTES);
        expect(() => enforceInlineParams(method, { json: overUtf8, seal_key: SEAL_KEY }))
          .toThrow(/exceeds the 2097152 byte limit/i);
      });

      it(`${method}: drops explicit undefined file key and preserves seal_key and caller`, () => {
        const out = enforceInlineParams(method, { file: undefined, json: "{\"ok\":true}", seal_key: SEAL_KEY, caller: "static" });
        expect("file" in out).toBe(false);
        expect(out).toEqual({ json: "{\"ok\":true}", seal_key: SEAL_KEY, caller: "static" });
      });
    }

    it("export_transcript: rejects out argument (path, empty string, null)", () => {
      for (const badOut of ["/tmp/transcript.json", "", null]) {
        expect(() => enforceInlineParams("export_transcript", { agent: "alice", session_id: SESSION_ID, out: badOut }))
          .toThrow(/out is not allowed over HTTP/i);
      }
    });

    it("export_transcript: rejects inline: false and non-boolean inline", () => {
      expect(() => enforceInlineParams("export_transcript", { agent: "alice", session_id: SESSION_ID, inline: false }))
        .toThrow(/inline: false is not allowed over HTTP/i);
      expect(() => enforceInlineParams("export_transcript", { agent: "alice", session_id: SESSION_ID, inline: "true" }))
        .toThrow(/inline must be true/i);
    });

    it("export_transcript: forces inline: true when omitted or true and drops undefined out", () => {
      const fromOmitted = enforceInlineParams("export_transcript", {
        agent: "alice",
        session_id: SESSION_ID,
        reveal: "1-2",
        out: undefined,
      });
      expect("out" in fromOmitted).toBe(false);
      expect(fromOmitted).toEqual({ agent: "alice", session_id: SESSION_ID, reveal: "1-2", inline: true });

      const fromTrue = enforceInlineParams("export_transcript", {
        agent: "alice",
        session_id: SESSION_ID,
        inline: true,
        all: true,
      });
      expect(fromTrue).toEqual({ agent: "alice", session_id: SESSION_ID, inline: true, all: true });
    });
  });

  describe("DaemonRoute.proxy against fake daemon", () => {
    let dir: string;
    let fake: Fake;

    afterEach(async () => {
      await fake?.close().catch(() => {});
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    it("rejects disallowed verify/export calls BEFORE opening any daemon socket, and proxies valid calls", async () => {
      dir = await mkdtemp(join(tmpdir(), "httpmcp-inline-proxy-"));
      fake = await fakeDaemon(dir);
      const proxy = new DaemonRoute(fake.path, () => {}).proxy();

      // Rejected calls must never touch the daemon socket
      await expect(proxy.call("verify_seal", { file: "/etc/passwd", json: "{}", seal_key: SEAL_KEY }))
        .rejects.toMatchObject({ code: "bad_argument" });
      await expect(proxy.call("verify_transcript", { file: "/etc/passwd", seal_key: SEAL_KEY }))
        .rejects.toMatchObject({ code: "bad_argument" });
      await expect(proxy.call("verify_seal", { json: "x".repeat(MAX_INLINE_JSON_BYTES + 1), seal_key: SEAL_KEY }))
        .rejects.toMatchObject({ code: "bad_argument" });
      await expect(proxy.call("export_transcript", { agent: "alice", session_id: SESSION_ID, out: "/tmp/leak.json" }))
        .rejects.toMatchObject({ code: "bad_argument" });
      await expect(proxy.call("export_transcript", { agent: "alice", session_id: SESSION_ID, inline: false }))
        .rejects.toMatchObject({ code: "bad_argument" });
      expect(fake.calls).toEqual([]);
      expect(fake.connCount()).toBe(0);

      // Valid verify_seal, verify_transcript, and export_transcript proxy cleanly
      await proxy.call("verify_seal", { json: "{\"seal\":1}", seal_key: SEAL_KEY, caller: "static" });
      await proxy.call("verify_transcript", { json: "{\"transcript\":1}", seal_key: SEAL_KEY, caller: "static" });
      await proxy.call("export_transcript", { agent: "alice", session_id: SESSION_ID, reveal: "1", caller: "static" });

      expect(fake.calls.map((c) => ({ method: c.method, params: c.params }))).toEqual([
        { method: "verify_seal", params: { json: "{\"seal\":1}", seal_key: SEAL_KEY, caller: "static" } },
        { method: "verify_transcript", params: { json: "{\"transcript\":1}", seal_key: SEAL_KEY, caller: "static" } },
        { method: "export_transcript", params: { agent: "alice", session_id: SESSION_ID, reveal: "1", inline: true, caller: "static" } },
      ]);
    });
  });
});

describe("agent-guard scoping for verify vs export_transcript", () => {
  const both = [{ name: "alice", agent_id: A }, { name: "bob", agent_id: B }];

  function makeInner() {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const proxy: ToolProxy = {
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === "agents") return { agents: both };
        return { ok: true, method };
      },
    };
    return { proxy, calls };
  }

  it("allows agentless verify_seal and verify_transcript without requiring or injecting agent", async () => {
    const { proxy, calls } = makeInner();
    const guarded = guardProxy(proxy, new Set([A]), () => {});

    await expect(guarded.call("verify_seal", { json: "{}", seal_key: SEAL_KEY })).resolves.toEqual({ ok: true, method: "verify_seal" });
    await expect(guarded.call("verify_transcript", { json: "{}", seal_key: SEAL_KEY })).resolves.toEqual({ ok: true, method: "verify_transcript" });

    expect(calls).toEqual([
      { method: "verify_seal", params: { json: "{}", seal_key: SEAL_KEY } },
      { method: "verify_transcript", params: { json: "{}", seal_key: SEAL_KEY } },
    ]);
    for (const c of calls) expect("agent" in c.params).toBe(false);
  });

  it("enforces agent scope on export_transcript (permits allowed, refuses other and missing agent)", async () => {
    const { proxy, calls } = makeInner();
    const guarded = guardProxy(proxy, new Set([A]), () => {});

    await expect(guarded.call("export_transcript", { agent: "alice", session_id: SESSION_ID }))
      .resolves.toEqual({ ok: true, method: "export_transcript" });

    await expect(guarded.call("export_transcript", { agent: "bob", session_id: SESSION_ID }))
      .rejects.toMatchObject({ code: "agent_not_permitted" });

    await expect(guarded.call("export_transcript", { agent: B, session_id: SESSION_ID }))
      .rejects.toMatchObject({ code: "agent_not_permitted" });

    await expect(guarded.call("export_transcript", { session_id: SESSION_ID }))
      .rejects.toMatchObject({ code: "agent_not_permitted" });

    const exports = calls.filter((c) => c.method === "export_transcript");
    expect(exports).toEqual([{ method: "export_transcript", params: { agent: "alice", session_id: SESSION_ID } }]);
  });
});

describe("end-to-end HTTP MCP wire checks for inline verify/export", () => {
  let dir: string;
  let fake: Fake;
  let handle: McpHttpHandle | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close().catch(() => {});
    client = undefined;
    await handle?.close().catch(() => {});
    handle = undefined;
    await fake?.close().catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function bootWithAliceOnly() {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-inline-e2e-"));
    fake = await fakeDaemon(dir);
    handle = await startMcpHttpServer({
      socketPath: fake.path,
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
      version: "0.0.0-test",
      agents: ["alice"],
      log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      }),
    );
  }

  it("advertises inline-only schemas over tools/list and enforces boundaries over tools/call", async () => {
    await bootWithAliceOnly();
    const listed = (await client!.listTools()).tools;

    const verifySeal = listed.find((t) => t.name === "cello_verify_seal");
    const verifyTranscript = listed.find((t) => t.name === "cello_verify_transcript");
    const exportTranscript = listed.find((t) => t.name === "cello_export_transcript");
    expect(verifySeal).toBeDefined();
    expect(verifyTranscript).toBeDefined();
    expect(exportTranscript).toBeDefined();

    for (const tool of [verifySeal!, verifyTranscript!]) {
      const props = (tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] }).properties ?? {};
      const required = (tool.inputSchema as { required?: string[] }).required ?? [];
      expect("file" in props).toBe(false);
      expect("agent" in props).toBe(false);
      expect("json" in props).toBe(true);
      expect("seal_key" in props).toBe(true);
      expect(required).toContain("json");
      expect(required).toContain("seal_key");
    }

    const exportProps = (exportTranscript!.inputSchema as { properties?: Record<string, unknown>; required?: string[] }).properties ?? {};
    const exportReq = (exportTranscript!.inputSchema as { required?: string[] }).required ?? [];
    expect("out" in exportProps).toBe(false);
    expect("agent" in exportProps).toBe(true);
    expect("session_id" in exportProps).toBe(true);
    expect(exportReq).toContain("agent");
    expect(exportReq).toContain("session_id");

    // Reset recorded daemon calls after startup roster check
    fake.calls.length = 0;

    // 1. Agentless verify_seal and verify_transcript succeed on alice-only endpoint
    const v1 = await client!.callTool({ name: "cello_verify_seal", arguments: { json: "{\"s\":1}", seal_key: SEAL_KEY } });
    expect(v1.isError).not.toBe(true);
    const v2 = await client!.callTool({ name: "cello_verify_transcript", arguments: { json: "{\"t\":1}", seal_key: SEAL_KEY } });
    expect(v2.isError).not.toBe(true);

    // 2. Smuggled file on verify_seal is rejected and never reaches daemon
    const callsBefore = fake.calls.length;
    const badVerify = await client!.callTool({
      name: "cello_verify_seal",
      arguments: { file: "/etc/passwd", json: "{}", seal_key: SEAL_KEY },
    });
    expect(badVerify.isError).toBe(true);
    expect(fake.calls.length).toBe(callsBefore);

    // 3. Smuggled out on export_transcript is rejected and never reaches daemon
    const badOut = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "alice", session_id: SESSION_ID, out: "/tmp/pwn.json" },
    });
    expect(badOut.isError).toBe(true);
    expect(fake.calls.length).toBe(callsBefore);

    // 4. inline: false on export_transcript is rejected and never reaches daemon
    const badInline = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "alice", session_id: SESSION_ID, inline: false },
    });
    expect(badInline.isError).toBe(true);
    expect(fake.calls.filter((c) => c.method === "export_transcript")).toEqual([]);

    // 5. export_transcript for unpermitted agent bob is refused by agent-guard
    const badAgent = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "bob", session_id: SESSION_ID },
    });
    expect(badAgent.isError).toBe(true);
    expect(JSON.parse(((badAgent.content as Array<{ text: string }>)[0]!).text)).toMatchObject({ error: "agent_not_permitted" });
    expect(fake.calls.filter((c) => c.method === "export_transcript")).toEqual([]);

    // 6. export_transcript for permitted agent alice succeeds with inline: true forced
    const okExport = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "alice", session_id: SESSION_ID, all: true },
    });
    expect(okExport.isError).not.toBe(true);
    expect(fake.calls.filter((c) => c.method === "verify_seal" || c.method === "verify_transcript").map((c) => ({ method: c.method, params: c.params }))).toEqual([
      { method: "verify_seal", params: { json: "{\"s\":1}", seal_key: SEAL_KEY, caller: "static" } },
      { method: "verify_transcript", params: { json: "{\"t\":1}", seal_key: SEAL_KEY, caller: "static" } },
    ]);
    expect(fake.calls.filter((c) => c.method === "export_transcript").map((c) => c.params)).toEqual([
      { agent: "alice", session_id: SESSION_ID, all: true, inline: true, caller: "static" },
    ]);
  });
});
