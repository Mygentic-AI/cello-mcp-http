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

describe("consolidated 28-tool HTTP MCP surface", () => {
  it("serves the 28 consolidated tools by default with titles, annotations, and optional agent", async () => {
    dir = await mkdtemp(join(tmpdir(), "httpmcp-28-"));
    fake = await fakeDaemon(dir);
    handle = await startMcpHttpServer({
      socketPath: fake.path, host: "127.0.0.1", port: 0, token: TOKEN, version: "0.0.0-test", log: () => {},
    });
    client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));

    const { tools } = await client.listTools();
    expect(tools.length).toBe(28);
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
    expect(tools.length).toBe(28);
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
