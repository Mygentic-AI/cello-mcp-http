/**
 * Hosted portal 1-click OAuth handoff:
 * When `portalApproveUrl` is set, `/authorize` sets an HttpOnly browser-binding cookie (`cello_oauth_bind`)
 * and redirects straight to the CELLO Trust Portal consent page. Submitting `/authorize/approve` with
 * `via=portal` succeeds only when that same browser presents the matching binding cookie; a missing or
 * mismatched cookie (cross-browser link copy or login-CSRF attempt) falls back to the manual pairing-code
 * form without burning the container's pairing code.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpHttpServer, type McpHttpHandle } from "../http-server.js";
import { parseHttpArgs } from "../http-config.js";
import { createPairingCode } from "../pairing.js";
import { OAUTH_BIND_COOKIE } from "../oauth-provider.js";
import { fakeDaemon, type Fake } from "./helpers/fake-daemon.js";

const STATIC = "s".repeat(40);
const REDIRECT = "https://claude.example/api/mcp/auth_callback";
const PORTAL_APPROVE = "https://trust.celloprotocol.com/oauth/hosted-approve";

let dir: string;
let stateDir: string;
let fake: Fake;
let handle: McpHttpHandle | undefined;
let base: string;
const clients: Client[] = [];

async function freePort(): Promise<number> {
  return new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const p = typeof a === "object" && a ? a.port : 0;
      s.close(() => r(p));
    });
  });
}

beforeEach(async () => {
  vi.stubEnv("CELLO_DOCUMENTS", "");
  dir = await mkdtemp(join(tmpdir(), "portal-oauth-"));
  stateDir = join(dir, "mcp-http");
  fake = await fakeDaemon(dir);
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  handle = await startMcpHttpServer({
    socketPath: fake.path,
    host: "127.0.0.1",
    port,
    token: STATIC,
    version: "0.0.0-test",
    toolsFileText: "cello_agent_info\ncello_inbox\n",
    oauth: {
      publicUrl: base,
      stateDir,
      codeUrl: "https://trust.celloprotocol.com",
      portalApproveUrl: PORTAL_APPROVE,
    },
    log: () => {},
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await handle?.close().catch(() => {});
  handle = undefined;
  await fake?.close().catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

const b64url = (b: Buffer) => b.toString("base64url");

async function register(clientName = "Claude"): Promise<{ client_id: string }> {
  const r = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(r.status).toBe(201);
  return (await r.json()) as { client_id: string };
}

async function startPortalAuthorize(clientId: string, state = "st-portal") {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource: `${base}/mcp`,
  });
  const r = await fetch(`${base}/authorize?${q}`, { redirect: "manual" });
  expect(r.status).toBe(302);
  const setCookie = r.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain(`${OAUTH_BIND_COOKIE}=`);
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Lax");
  expect(setCookie).toContain("Path=/authorize");
  const cookiePair = setCookie.split(";")[0]!;
  const loc = new URL(r.headers.get("location")!);
  expect(`${loc.origin}${loc.pathname}`).toBe(PORTAL_APPROVE);
  expect(loc.searchParams.get("endpoint")).toBe(base);
  expect(loc.searchParams.get("client")).toBe("Claude");
  const request = loc.searchParams.get("request")!;
  expect(request.length).toBeGreaterThan(20);
  return { request, verifier, cookiePair };
}

describe("portal OAuth handoff", () => {
  it("completes 1-click portal approval when the initiating browser sends its binding cookie", async () => {
    const { client_id } = await register();
    const { request, verifier, cookiePair } = await startPortalAuthorize(client_id);
    const code = await createPairingCode(stateDir);

    const r = await fetch(`${base}/authorize/approve`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookiePair,
      },
      body: new URLSearchParams({ request, code, via: "portal" }).toString(),
      redirect: "manual",
    });
    expect(r.status).toBe(302);
    expect(r.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
    const cb = new URL(r.headers.get("location")!);
    expect(`${cb.origin}${cb.pathname}`).toBe(REDIRECT);
    expect(cb.searchParams.get("state")).toBe("st-portal");

    const tokRes = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: cb.searchParams.get("code")!,
        code_verifier: verifier,
        client_id,
        redirect_uri: REDIRECT,
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const { access_token } = (await tokRes.json()) as { access_token: string };

    const c = new Client({ name: "oauth-portal-test", version: "0" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${access_token}` } },
      }),
    );
    clients.push(c);
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual(["cello_agent_info", "cello_inbox"]);
  });

  it("rejects portal auto-approval when the binding cookie is missing or forged without burning the pairing code", async () => {
    const { client_id } = await register();
    const { request } = await startPortalAuthorize(client_id);
    const code = await createPairingCode(stateDir);

    // Missing cookie (e.g. phished link opened in victim's browser)
    const missing = await fetch(`${base}/authorize/approve`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request, code, via: "portal" }).toString(),
      redirect: "manual",
    });
    expect(missing.status).toBe(403);
    const missingHtml = await missing.text();
    expect(missingHtml).toContain("different browser");
    expect(missingHtml).toContain('name="code"');

    // Forged cookie of different length / content
    const forged = await fetch(`${base}/authorize/approve`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: `${OAUTH_BIND_COOKIE}=wrong-nonce`,
      },
      body: new URLSearchParams({ request, code, via: "portal" }).toString(),
      redirect: "manual",
    });
    expect(forged.status).toBe(403);

    // Because neither attempt touched consumePairingCode, manual entry with the same code still works!
    const manualOk = await fetch(`${base}/authorize/approve`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request, code }).toString(),
      redirect: "manual",
    });
    expect(manualOk.status).toBe(302);
  });

  it("serves /authorize/manual fallback for pending, already-approved, and expired requests", async () => {
    const { client_id } = await register();
    const { request } = await startPortalAuthorize(client_id);

    const pendingPage = await fetch(`${base}/authorize/manual?request=${encodeURIComponent(request)}`);
    expect(pendingPage.status).toBe(200);
    const pendingHtml = await pendingPage.text();
    expect(pendingHtml).toContain('name="code"');
    expect(pendingHtml).toContain("https://trust.celloprotocol.com");

    const code = await createPairingCode(stateDir);
    const approved = await fetch(`${base}/authorize/approve`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request, code }).toString(),
      redirect: "manual",
    });
    expect(approved.status).toBe(302);

    const already = await fetch(`${base}/authorize/manual?request=${encodeURIComponent(request)}`);
    expect(already.status).toBe(200);
    expect(await already.text()).toContain("Already approved");

    const unknown = await fetch(`${base}/authorize/manual?request=unknown-id`);
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("expired");
  });

  it("parses --portal-approve-url and rejects insecure non-loopback portalApproveUrl", async () => {
    const parsed = parseHttpArgs(["--port", "8787", "--portal-approve-url", PORTAL_APPROVE]);
    expect(parsed.portalApproveUrl).toBe(PORTAL_APPROVE);

    await expect(
      startMcpHttpServer({
        socketPath: fake.path,
        host: "127.0.0.1",
        port: 0,
        token: STATIC,
        version: "0.0.0-test",
        oauth: {
          publicUrl: "https://pod.hosted.celloprotocol.com",
          stateDir,
          portalApproveUrl: "http://portal.example/oauth/hosted-approve",
        },
        log: () => {},
      }),
    ).rejects.toThrow(/https/);
  });
});
