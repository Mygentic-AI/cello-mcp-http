import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpHttpServer, type McpHttpHandle } from "../http-server.js";
import { parseHttpArgs } from "../http-config.js";
import { LEGACY_SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS } from "../instructions.js";
import { SURFACE_TOOLS, WEB_OPERATIONS, registerSurfaceTools } from "../tool-allowlist.js";
import { fakeDaemon, type Fake } from "./helpers/fake-daemon.js";

const TOKEN = "t".repeat(40);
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

const cliHasFullParitySurface = SURFACE_TOOLS.some((t) => t.tool === "cello_wait");

describe("consolidated 34-tool full-parity HTTP MCP surface", () => {
  it("serves the consolidated surface tools by default with titles, annotations, and optional agent", async () => {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-34-"));
    fake = await fakeDaemon(dir);
    handle = await startMcpHttpServer({
      socketPath: fake.path, host: "127.0.0.1", port: 0, token: TOKEN, version: "0.0.0-test", log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));

    const { tools } = await client.listTools();
    expect(tools.length).toBe(cliHasFullParitySurface ? 34 : 28);
    expect(tools.length).toBe(SURFACE_TOOLS.length);
    for (const tool of tools) {
      expect(typeof tool.title).toBe("string");
      expect((tool.title ?? "").length).toBeGreaterThan(tool.name.length);
      expect(tool.annotations).toBeDefined();
    }
    const inbox = tools.find((t) => t.name === "cello_inbox")!;
    const props = (inbox.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect("agent" in props).toBe(true);
    expect(inbox.inputSchema.required ?? []).not.toContain("agent");

    if (cliHasFullParitySurface) {
      // cello_proof_export strips out and tightens inline to const: true over HTTP
      const proofExport = tools.find((t) => t.name === "cello_proof_export")!;
      const exportProps = (proofExport.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
      expect("out" in exportProps).toBe(false);
      expect(exportProps["inline"]).toMatchObject({ const: true });
      expect(proofExport.annotations?.readOnlyHint).toBe(true);

      // cello_proof_read strips file over HTTP
      const proofRead = tools.find((t) => t.name === "cello_proof_read")!;
      const proofReadProps = (proofRead.inputSchema.properties ?? {}) as Record<string, unknown>;
      expect("file" in proofReadProps).toBe(false);
      expect("json" in proofReadProps).toBe(true);
    }
  });

  it("omits agent from every tool schema on single-agent endpoints and ignores smuggled agent values", async () => {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-single-"));
    fake = await fakeDaemon(dir);
    handle = await startMcpHttpServer({
      socketPath: fake.path, host: "127.0.0.1", port: 0, token: TOKEN, version: "0.0.0-test",
      agents: ["alice"],
      log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));

    const { tools } = await client.listTools();
    expect(tools.length).toBe(cliHasFullParitySurface ? 34 : 28);
    for (const tool of tools) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
      expect("agent" in props).toBe(false);
    }

    // Even if a client tries to pass agent: "bob", the single-agent endpoint forces alice's agent_id.
    const res = await client.callTool({ name: "cello_inbox", arguments: { agent: "bob" } });
    expect((res as { isError?: boolean }).isError).not.toBe(true);
    const inboxCall = fake.calls.find((c) => c.method === "inbox");
    expect(inboxCall).toBeDefined();
    expect(inboxCall?.params?.["agent"]).toBe("a".repeat(64));
    expect(inboxCall?.params?.["caller_surface"]).toBe("mcp");
  });

  it.skipIf(!cliHasFullParitySurface)("enforces HTTP defaults and inline-only guards on cello_wait, cello_proof_read, cello_proof_export, and cello_agent_manage", async () => {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-parity-"));
    fake = await fakeDaemon(dir);
    const SESSION_ID = "22".repeat(16);
    const SEAL_KEY = "11".repeat(32);
    const legacyTranscript = { version: 1, session_id: SESSION_ID, entries: [{ pos: 1, text: "hi" }] };
    const legacySummary = { session_id: SESSION_ID, seal_id: "ab".repeat(32), positions: 1, revealed: 1 };
    fake.respond = (method) => {
      if (method === "export_transcript") return { file: legacyTranscript, summary: legacySummary };
      return undefined;
    };
    handle = await startMcpHttpServer({
      socketPath: fake.path, host: "127.0.0.1", port: 0, token: TOKEN, version: "0.0.0-test",
      agents: ["alice"],
      log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    fake.calls.length = 0;

    // 1. cello_wait defaults timeout_seconds to 50 over HTTP
    const waitRes = await client.callTool({ name: "cello_wait", arguments: {} });
    expect((waitRes as { isError?: boolean }).isError).not.toBe(true);
    const waitCall = fake.calls.find((c) => c.method === "wait");
    expect(waitCall?.params?.["timeout_seconds"]).toBe(50);

    // 2. cello_proof_export rejects smuggled out at schema validation (zero daemon calls)
    const callsBeforeBadOut = fake.calls.length;
    const badOut = await client.callTool({
      name: "cello_proof_export",
      arguments: { session_id: SESSION_ID, out: "/tmp/pwn.json" },
    });
    expect(badOut.isError).toBe(true);
    expect(fake.calls.length).toBe(callsBeforeBadOut);

    // 3. cello_proof_export forces inline: true and normalizes <=0.0.342 { file, summary }
    const okExport = await client.callTool({
      name: "cello_proof_export",
      arguments: { session_id: SESSION_ID, all: true },
    });
    expect(okExport.isError).not.toBe(true);
    expect(JSON.parse(((okExport.content as Array<{ text: string }>)[0]!).text)).toEqual({
      ...legacySummary,
      inline: true,
      transcript: legacyTranscript,
    });

    // 4. cello_proof_read rejects smuggled file (zero daemon calls) and allows agentless verify_seal inline
    const callsBeforeBadFile = fake.calls.length;
    const badFile = await client.callTool({
      name: "cello_proof_read",
      arguments: { action: "verify_seal", file: "/etc/passwd", json: "{}", seal_key: SEAL_KEY },
    });
    expect(badFile.isError).toBe(true);
    expect(fake.calls.length).toBe(callsBeforeBadFile);

    const okVerify = await client.callTool({
      name: "cello_proof_read",
      arguments: { action: "verify_seal", json: "{\"s\":1}", seal_key: SEAL_KEY },
    });
    expect(okVerify.isError).not.toBe(true);
    const verifyCall = fake.calls.find((c) => c.method === "verify_seal");
    expect(verifyCall?.params?.["json"]).toBe("{\"s\":1}");
    expect("agent" in (verifyCall?.params ?? {})).toBe(false);

    // 5. cello_agent_manage create is refused on single-agent endpoint
    const badCreate = await client.callTool({
      name: "cello_agent_manage",
      arguments: { action: "create", name: "charlie" },
    });
    expect(badCreate.isError).toBe(true);
    expect(JSON.parse(((badCreate.content as Array<{ text: string }>)[0]!).text)).toMatchObject({
      error: "agent_not_permitted",
    });
  });

  it("legacyTools: true exposes the full legacy web operations surface", async () => {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-legacy-"));
    fake = await fakeDaemon(dir);
    handle = await startMcpHttpServer({
      socketPath: fake.path, host: "127.0.0.1", port: 0, token: TOKEN, version: "0.0.0-test",
      legacyTools: true,
      log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));

    const { tools } = await client.listTools();
    expect(tools.length).toBe(WEB_OPERATIONS.length);
    expect(tools.some((t) => t.name === "cello_agents")).toBe(true);
    expect(client.getInstructions()).toBe(LEGACY_SERVER_INSTRUCTIONS);
  });

  it("filters cello_agent_info roster on single-agent endpoints, preserves COUNTED_READS defer_commit, and falls back cleanly on empty surfaceTools", async () => {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-extra-"));
    fake = await fakeDaemon(dir);
    fake.respond = (method) => {
      if (method === "receive") return { messages: [], commit_token: "tok-123" };
      return undefined;
    };
    handle = await startMcpHttpServer({
      socketPath: fake.path, host: "127.0.0.1", port: 0, token: TOKEN, version: "0.0.0-test",
      agents: ["alice"],
      log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);

    const agentsRes = await client.callTool({ name: "cello_agent_info", arguments: { section: "agents" } });
    const parsed = JSON.parse((agentsRes.content as Array<{ text: string }>)[0]!.text) as { agents: Array<{ name: string }> };
    expect(parsed.agents.map((a) => a.name)).toEqual(["alice"]);

    await client.callTool({ name: "cello_receive", arguments: {} });
    const receiveCall = fake.calls.find((c) => c.method === "receive");
    expect(receiveCall?.params?.["defer_commit"]).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.calls.some((c) => c.method === "commit_read" && c.params?.["token"] === "tok-123")).toBe(true);

    // Fallback when loaded CLI lacks consolidated surface
    await client.close(); client = undefined;
    await handle.close(); handle = undefined;
    const events: string[] = [];
    handle = await startMcpHttpServer({
      socketPath: fake.path, host: "127.0.0.1", port: 0, token: TOKEN, version: "0.0.0-test",
      surfaceTools: [],
      log: (ev) => events.push(ev),
    });
    expect(events).toContain("mcp.http.surface.fallback_legacy");
    expect(parseHttpArgs(["--port", "8787", "--legacy-tools"]).legacyTools).toBe(true);
    expect(() => registerSurfaceTools({ registerTool() {} }, new Set(["cello_inbox"]), { call: async () => ({}) }, { id: "s", label: "s" }, { omitAgent: true })).toThrow(/omitAgent requires defaultAgent/);
  });
});
