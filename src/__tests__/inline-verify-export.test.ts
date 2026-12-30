/**
 * Inline-only HTTP MCP exposure and defense-in-depth guards for:
 *   - cello_verify_seal (verify_seal, gated on CLI inline json support >= 0.0.343)
 *   - cello_verify_transcript (verify_transcript, gated on CLI inline json support >= 0.0.343)
 *   - cello_export_transcript (export_transcript, exposed on both <= 0.0.342 and >= 0.0.343)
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
  normalizeExportTranscriptResult,
  type ToolProxy,
} from "../call-proxy.js";
import { guardProxy } from "../agent-guard.js";
import { startMcpHttpServer, type McpHttpHandle } from "../http-server.js";
import { TOOL_OPERATIONS, inputSchema, type Operation } from "../v2.js";
import { A, B, fakeDaemon, type Fake } from "./helpers/fake-daemon.js";

const SEAL_KEY = "11".repeat(32);
const SESSION_ID = "22".repeat(16);
const TOKEN = "t".repeat(40);

const AGENTS_OP: Operation = {
  command: "agents",
  tool: "cello_agents",
  method: "agents",
  group: "Agents",
  summary: "List agents",
  description: "List the agents on this machine.",
  scoped: false,
  acts: false,
  params: [],
};

const OPS_342: readonly Operation[] = [
  AGENTS_OP,
  {
    command: "verify-seal",
    tool: "cello_verify_seal",
    method: "verify_seal",
    group: "Seals",
    summary: "Verify a seal",
    description: "Check a seal file offline.",
    scoped: false,
    acts: false,
    local: true,
    params: [
      { name: "file", kind: "string", required: true, positional: true, description: "File path" },
      { name: "seal_key", kind: "string", required: true, description: "Seal key" },
    ],
  },
  {
    command: "verify-transcript",
    tool: "cello_verify_transcript",
    method: "verify_transcript",
    group: "Seals",
    summary: "Verify a transcript",
    description: "Check a transcript file offline.",
    scoped: false,
    acts: false,
    local: true,
    params: [
      { name: "file", kind: "string", required: true, positional: true, description: "File path" },
      { name: "seal_key", kind: "string", required: true, description: "Seal key" },
    ],
  },
  {
    command: "export-transcript",
    tool: "cello_export_transcript",
    method: "export_transcript",
    group: "Seals",
    summary: "Export transcript",
    description: "Write a transcript file.",
    scoped: true,
    acts: false,
    params: [
      { name: "session_id", kind: "string", required: true, positional: true, description: "Session id" },
      { name: "out", kind: "string", required: true, description: "Out path" },
      { name: "reveal", kind: "string", description: "Positions" },
      { name: "all", kind: "boolean", description: "Show all" },
      { name: "seal_id", kind: "string", description: "Seal id" },
    ],
  },
];

const OPS_343: readonly Operation[] = [
  AGENTS_OP,
  {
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
  },
  {
    command: "verify-transcript",
    tool: "cello_verify_transcript",
    method: "verify_transcript",
    group: "Seals",
    summary: "Verify a transcript",
    description: "Provide either file or json.",
    scoped: false,
    acts: false,
    local: true,
    params: [
      { name: "file", kind: "string", required: false, positional: true, description: "File path" },
      { name: "json", kind: "string", description: "Inline JSON" },
      { name: "seal_key", kind: "string", required: true, description: "Seal key" },
    ],
  },
  {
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
  },
];

const cliSupportsInlineVerify = TOOL_OPERATIONS.some(
  (o) => o.method === "verify_seal" && o.params.some((p) => p.name === "json"),
);

describe("WEB_OPERATIONS inline-only adaptation and feature gating", () => {
  it("gates verify_seal and verify_transcript out on 0.0.342 op lists while keeping export_transcript", () => {
    const webOps = buildWebOperations(OPS_342);
    const tools = webOps.map((o) => o.tool);
    expect(tools).toEqual(["cello_agents", "cello_export_transcript"]);
    expect(tools).not.toContain("cello_verify_seal");
    expect(tools).not.toContain("cello_verify_transcript");

    const exportOp = webOps.find((o) => o.method === "export_transcript")!;
    expect(exportOp.params.map((p) => p.name)).toEqual(["session_id", "inline", "reveal", "all", "seal_id"]);
    expect(exportOp.description).not.toContain("\u2014");
    for (const p of exportOp.params) expect(p.description).not.toContain("\u2014");
  });

  it("exposes verify_seal, verify_transcript, and export_transcript on 0.0.343+ op lists", () => {
    const webOps = buildWebOperations(OPS_343);
    const tools = webOps.map((o) => o.tool);
    expect(tools).toEqual([
      "cello_agents",
      "cello_verify_seal",
      "cello_verify_transcript",
      "cello_export_transcript",
    ]);

    for (const method of ["verify_seal", "verify_transcript"] as const) {
      const op = webOps.find((o) => o.method === method)!;
      expect(op.scoped).toBe(false);
      expect(op.acts).toBe(false);
      expect(op.params.map((p) => p.name)).toEqual(["json", "seal_key"]);
      expect(op.params[0]!.kind).toBe("string");
      expect(op.params[0]!.required).toBe(true);

      const shape = inputSchema(op);
      expect("file" in shape).toBe(false);
      expect("agent" in shape).toBe(false);
      expect("json" in shape).toBe(true);
      expect("seal_key" in shape).toBe(true);
      expect(shape["json"]!.safeParse(undefined).success).toBe(false);
      expect(shape["json"]!.safeParse("{}").success).toBe(true);

      expect(op.description).not.toContain("\u2014");
      for (const p of op.params) expect(p.description).not.toContain("\u2014");
    }

    const exportOp = webOps.find((o) => o.method === "export_transcript")!;
    expect(exportOp.scoped).toBe(true);
    expect(exportOp.params.map((p) => p.name)).toEqual(["session_id", "inline", "reveal", "all", "seal_id"]);
    expect(exportOp.description).not.toContain("\u2014");
    for (const p of exportOp.params) expect(p.description).not.toContain("\u2014");
  });

  it("matches the loaded CLI's inline capability in WEB_OPERATIONS and collectToolNames", () => {
    const names = collectToolNames();
    expect(names).toContain("cello_export_transcript");
    expect(names.includes("cello_verify_seal")).toBe(cliSupportsInlineVerify);
    expect(names.includes("cello_verify_transcript")).toBe(cliSupportsInlineVerify);

    const defaultAllowed = resolveAllowedTools(names, undefined);
    expect(defaultAllowed.has("cello_export_transcript")).toBe(true);
    expect(defaultAllowed.has("cello_verify_seal")).toBe(cliSupportsInlineVerify);
    expect(defaultAllowed.has("cello_verify_transcript")).toBe(cliSupportsInlineVerify);

    const exportOp = WEB_OPERATIONS.find((o) => o.method === "export_transcript");
    expect(exportOp).toBeDefined();
    expect(exportOp!.scoped).toBe(true);
    const shape = inputSchema(exportOp!);
    expect("out" in shape).toBe(false);
    expect("agent" in shape).toBe(true);
    expect("session_id" in shape).toBe(true);
    expect("inline" in shape).toBe(true);
  });

  it("adaptWebOperation produces identical inline schemas for 0.0.343+ definitions", () => {
    const verify343 = OPS_343.find((o) => o.method === "verify_seal")!;
    const adaptedVerify = adaptWebOperation(verify343);
    expect(adaptedVerify.params.map((p) => p.name)).toEqual(["json", "seal_key"]);
    expect(adaptedVerify.params[0]!.required).toBe(true);

    const export343 = OPS_343.find((o) => o.method === "export_transcript")!;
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

    it("preserves caller_surface: 'mcp' across verify_seal, verify_transcript, export_transcript, and passthrough methods", () => {
      expect(
        enforceInlineParams("verify_seal", { json: "{}", seal_key: SEAL_KEY, caller: "static", caller_surface: "mcp" }),
      ).toMatchObject({ caller_surface: "mcp" });
      expect(
        enforceInlineParams("verify_transcript", { json: "{}", seal_key: SEAL_KEY, caller: "static", caller_surface: "mcp" }),
      ).toMatchObject({ caller_surface: "mcp" });
      expect(
        enforceInlineParams("export_transcript", { agent: "alice", session_id: SESSION_ID, caller: "static", caller_surface: "mcp" }),
      ).toMatchObject({ inline: true, caller_surface: "mcp" });
      expect(
        enforceInlineParams("send", { agent: "alice", caller: "static", caller_surface: "mcp" }),
      ).toMatchObject({ caller_surface: "mcp" });
    });

    it("rejects own __proto__, constructor, and prototype keys", () => {
      const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"json":"{}","seal_key":"' + SEAL_KEY + '"}') as Record<string, unknown>;
      const constructorPayload: Record<string, unknown> = { constructor: { prototype: {} }, json: "{}", seal_key: SEAL_KEY };
      const prototypePayload: Record<string, unknown> = { prototype: {}, json: "{}", seal_key: SEAL_KEY };

      for (const method of ["verify_seal", "verify_transcript", "export_transcript", "send"] as const) {
        for (const payload of [protoPayload, constructorPayload, prototypePayload]) {
          expect(() => enforceInlineParams(method, payload)).toThrow(/Parameter key .* is not allowed/i);
        }
      }
    });
  });

  describe("normalizeExportTranscriptResult (pure)", () => {
    it("normalizes <= 0.0.342 { file, summary } daemon shape to 0.0.343+ inline shape", () => {
      const legacy = {
        file: { version: 1, session_id: SESSION_ID, entries: [{ pos: 1, text: "hi" }] },
        summary: { session_id: SESSION_ID, seal_id: "ab".repeat(32), positions: 1, revealed: 1 },
      };
      expect(normalizeExportTranscriptResult(legacy)).toEqual({
        session_id: SESSION_ID,
        seal_id: "ab".repeat(32),
        positions: 1,
        revealed: 1,
        inline: true,
        transcript: legacy.file,
      });
    });

    it("leaves 0.0.343+ { ...summary, inline: true, transcript } responses unchanged", () => {
      const modern = {
        session_id: SESSION_ID,
        seal_id: "ab".repeat(32),
        positions: 1,
        revealed: 1,
        inline: true,
        transcript: { version: 1, session_id: SESSION_ID, entries: [] },
      };
      expect(normalizeExportTranscriptResult(modern)).toBe(modern);
    });

    it("leaves unrelated response shapes untouched", () => {
      expect(normalizeExportTranscriptResult(null)).toBeNull();
      expect(normalizeExportTranscriptResult("ok")).toBe("ok");
      expect(normalizeExportTranscriptResult({ ok: true })).toEqual({ ok: true });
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
      await expect(proxy.call("verify_seal", JSON.parse('{"__proto__":{},"json":"{}"}') as Record<string, unknown>))
        .rejects.toMatchObject({ code: "bad_argument" });
      expect(fake.calls).toEqual([]);
      expect(fake.connCount()).toBe(0);

      // Valid verify_seal, verify_transcript, and export_transcript proxy cleanly
      await proxy.call("verify_seal", { json: "{\"seal\":1}", seal_key: SEAL_KEY, caller: "static" });
      await proxy.call("verify_transcript", { json: "{\"transcript\":1}", seal_key: SEAL_KEY, caller: "static" });
      await proxy.call("export_transcript", { agent: "alice", session_id: SESSION_ID, reveal: "1", caller: "static" });

      expect(fake.calls).toHaveLength(3);
      expect(fake.calls).toMatchObject([
        { method: "verify_seal", params: { json: "{\"seal\":1}", seal_key: SEAL_KEY, caller: "static" } },
        { method: "verify_transcript", params: { json: "{\"transcript\":1}", seal_key: SEAL_KEY, caller: "static" } },
        { method: "export_transcript", params: { agent: "alice", session_id: SESSION_ID, reveal: "1", inline: true, caller: "static" } },
      ]);
    });

    it("normalizes 0.0.342 export_transcript { file, summary } daemon replies to the 0.0.343+ shape", async () => {
      dir = await mkdtemp(join(tmpdir(), "httpmcp-inline-norm-"));
      fake = await fakeDaemon(dir);
      const transcriptPayload = { version: 1, session_id: SESSION_ID, entries: [{ pos: 1, text: "hello" }] };
      const summary = { session_id: SESSION_ID, seal_id: "cd".repeat(32), positions: 1, revealed: 1 };

      let mode: "342" | "343" = "342";
      fake.respond = (method) => {
        if (method !== "export_transcript") return undefined;
        return mode === "342"
          ? { file: transcriptPayload, summary }
          : { ...summary, inline: true, transcript: transcriptPayload };
      };

      const proxy = new DaemonRoute(fake.path, () => {}).proxy();

      const from342 = await proxy.call("export_transcript", { agent: "alice", session_id: SESSION_ID, all: true, caller: "static" });
      expect(from342).toEqual({
        ...summary,
        inline: true,
        transcript: transcriptPayload,
      });

      mode = "343";
      const from343 = await proxy.call("export_transcript", { agent: "alice", session_id: SESSION_ID, all: true, caller: "static" });
      expect(from343).toEqual({
        ...summary,
        inline: true,
        transcript: transcriptPayload,
      });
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

  async function bootWithAliceOnly(operations?: readonly Operation[]) {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-inline-e2e-"));
    fake = await fakeDaemon(dir);
    handle = await startMcpHttpServer({
      socketPath: fake.path,
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
      version: "0.0.0-test",
      agents: ["alice"],
      legacyTools: true,
      ...(operations !== undefined ? { operations } : {}),
      log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      }),
    );
  }

  it("default server gates verify tools on loaded CLI support, tightens export_transcript inline to literal true, and normalizes <= 0.0.342 replies", async () => {
    await bootWithAliceOnly();
    const listed = (await client!.listTools()).tools;

    expect(listed.some((t) => t.name === "cello_verify_seal")).toBe(cliSupportsInlineVerify);
    expect(listed.some((t) => t.name === "cello_verify_transcript")).toBe(cliSupportsInlineVerify);

    const exportTranscript = listed.find((t) => t.name === "cello_export_transcript");
    expect(exportTranscript).toBeDefined();
    const exportSchema = exportTranscript!.inputSchema as {
      properties?: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    const exportProps = exportSchema.properties ?? {};
    const exportReq = exportSchema.required ?? [];
    expect("out" in exportProps).toBe(false);
    expect("agent" in exportProps).toBe(true);
    expect("session_id" in exportProps).toBe(true);
    expect(exportProps["inline"]).toMatchObject({ const: true });
    expect(exportReq).toContain("agent");
    expect(exportReq).toContain("session_id");
    expect(exportReq).not.toContain("inline");

    // Configure fake daemon to return the <= 0.0.342 { file, summary } shape
    const legacyTranscript = { version: 1, session_id: SESSION_ID, entries: [{ pos: 1, text: "secret" }] };
    const legacySummary = { session_id: SESSION_ID, seal_id: "ef".repeat(32), positions: 1, revealed: 1 };
    fake.respond = (method) => (method === "export_transcript" ? { file: legacyTranscript, summary: legacySummary } : undefined);

    // Reset recorded daemon calls after startup roster check
    fake.calls.length = 0;

    // 1. inline: false fails fast at schema validation BEFORE any agent-guard IPC call (zero daemon calls, not even agents)
    const badInline = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "alice", session_id: SESSION_ID, inline: false },
    });
    expect(badInline.isError).toBe(true);
    expect(fake.calls).toEqual([]);

    // 2. Smuggled out on export_transcript fails fast at strict schema validation with zero daemon calls
    const badOut = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "alice", session_id: SESSION_ID, out: "/tmp/pwn.json" },
    });
    expect(badOut.isError).toBe(true);
    expect(fake.calls).toEqual([]);

    // 3. export_transcript for unpermitted agent bob is refused by agent-guard
    const badAgent = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "bob", session_id: SESSION_ID },
    });
    expect(badAgent.isError).toBe(true);
    expect(JSON.parse(((badAgent.content as Array<{ text: string }>)[0]!).text)).toMatchObject({ error: "agent_not_permitted" });
    expect(fake.calls.filter((c) => c.method === "export_transcript")).toEqual([]);

    // 4. export_transcript for permitted agent alice forces inline: true and normalizes 0.0.342 { file, summary }
    const okExport = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "alice", session_id: SESSION_ID, all: true },
    });
    expect(okExport.isError).not.toBe(true);
    expect(JSON.parse(((okExport.content as Array<{ text: string }>)[0]!).text)).toEqual({
      ...legacySummary,
      inline: true,
      transcript: legacyTranscript,
    });
    const exportCalls = fake.calls.filter((c) => c.method === "export_transcript");
    expect(exportCalls).toHaveLength(1);
    expect(exportCalls[0]!.params).toMatchObject({
      agent: "alice",
      session_id: SESSION_ID,
      all: true,
      inline: true,
      caller: "static",
    });
    expect("out" in exportCalls[0]!.params!).toBe(false);
  });

  it("advertises inline-only schemas for 0.0.343+ ops and enforces file/out/size boundaries over HTTP tools/call", async () => {
    await bootWithAliceOnly(buildWebOperations(OPS_343));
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

    // Reset recorded daemon calls after startup roster check
    fake.calls.length = 0;

    // 1. Agentless verify_seal and verify_transcript succeed on alice-only endpoint
    const v1 = await client!.callTool({ name: "cello_verify_seal", arguments: { json: "{\"s\":1}", seal_key: SEAL_KEY } });
    expect(v1.isError).not.toBe(true);
    const v2 = await client!.callTool({ name: "cello_verify_transcript", arguments: { json: "{\"t\":1}", seal_key: SEAL_KEY } });
    expect(v2.isError).not.toBe(true);

    const callsAfterValid = fake.calls.length;

    // 2. Smuggled file on verify_seal is rejected and never reaches daemon
    const badVerifySeal = await client!.callTool({
      name: "cello_verify_seal",
      arguments: { file: "/etc/passwd", json: "{}", seal_key: SEAL_KEY },
    });
    expect(badVerifySeal.isError).toBe(true);
    expect(fake.calls.length).toBe(callsAfterValid);

    // 3. Smuggled file on verify_transcript is rejected and never reaches daemon
    const badVerifyTranscript = await client!.callTool({
      name: "cello_verify_transcript",
      arguments: { file: "/etc/passwd", json: "{}", seal_key: SEAL_KEY },
    });
    expect(badVerifyTranscript.isError).toBe(true);
    expect(fake.calls.length).toBe(callsAfterValid);

    // 4. Oversized > 2 MiB json payload on verify_transcript is rejected with bad_argument and never reaches daemon
    const oversizedTranscript = await client!.callTool({
      name: "cello_verify_transcript",
      arguments: { json: "x".repeat(MAX_INLINE_JSON_BYTES + 1), seal_key: SEAL_KEY },
    });
    expect(oversizedTranscript.isError).toBe(true);
    expect(JSON.parse(((oversizedTranscript.content as Array<{ text: string }>)[0]!).text)).toMatchObject({
      error: "bad_argument",
      message: expect.stringMatching(/exceeds the 2097152 byte limit/i),
    });
    expect(fake.calls.length).toBe(callsAfterValid);

    // 5. Oversized > 2 MiB json payload on verify_seal is rejected with bad_argument and never reaches daemon
    const oversizedSeal = await client!.callTool({
      name: "cello_verify_seal",
      arguments: { json: "x".repeat(MAX_INLINE_JSON_BYTES + 1), seal_key: SEAL_KEY },
    });
    expect(oversizedSeal.isError).toBe(true);
    expect(JSON.parse(((oversizedSeal.content as Array<{ text: string }>)[0]!).text)).toMatchObject({
      error: "bad_argument",
      message: expect.stringMatching(/exceeds the 2097152 byte limit/i),
    });
    expect(fake.calls.length).toBe(callsAfterValid);

    // 6. Export transcript works cleanly on 0.0.343+ op list too
    const okExport = await client!.callTool({
      name: "cello_export_transcript",
      arguments: { agent: "alice", session_id: SESSION_ID, all: true },
    });
    expect(okExport.isError).not.toBe(true);

    // Cross-version compatible assertions (works on both 0.0.342 and 0.0.343+ with caller_surface: "mcp")
    const verifyCalls = fake.calls.filter((c) => c.method === "verify_seal" || c.method === "verify_transcript");
    expect(verifyCalls).toHaveLength(2);
    expect(verifyCalls).toMatchObject([
      { method: "verify_seal", params: { json: "{\"s\":1}", seal_key: SEAL_KEY, caller: "static" } },
      { method: "verify_transcript", params: { json: "{\"t\":1}", seal_key: SEAL_KEY, caller: "static" } },
    ]);
    for (const c of verifyCalls) expect("file" in c.params!).toBe(false);

    const exportCalls = fake.calls.filter((c) => c.method === "export_transcript");
    expect(exportCalls).toHaveLength(1);
    expect(exportCalls[0]!.params).toMatchObject({
      agent: "alice",
      session_id: SESSION_ID,
      all: true,
      inline: true,
      caller: "static",
    });
    expect("out" in exportCalls[0]!.params!).toBe(false);
  });
});
