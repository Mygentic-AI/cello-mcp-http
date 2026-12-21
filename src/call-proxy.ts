/**
 * One daemon socket per tool call. ChatGPT and the Claude.ai connector open a new MCP session for
 * every call and never close it, so no socket here outlives its call. The caller is in every request,
 * from the verified token, and the hold belongs to that caller, so closing a socket loses nothing.
 *
 * The HTTP request that carried the call is its scope. If the client hangs up first, the socket closes
 * and the daemon ends any wait. A read is counted only once the HTTP reply has been written, so a reply
 * lost on the way out leaves the messages unread. The commit token never reaches the model.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { LogFn } from "./log.js";
import { DaemonRefused, IpcClient } from "./v2.js";

export interface Caller {
  /** Opaque to the daemon: `oauth:<clientId>` or `static`. Never taken from anything the client sends. */
  id: string;
  /** Display only. */
  label: string;
}

export interface PendingCommit { agent: string; token: string }

export interface RequestScope {
  signal: AbortSignal;
  commits: PendingCommit[];
}

export interface ToolProxy {
  call(method: string, params: Record<string, unknown>, limitMs?: number): Promise<unknown>;
}

export const requestScope = new AsyncLocalStorage<RequestScope>();

const COUNTED_READS: ReadonlySet<string> = new Set(["receive", "channel_read"]);

export const MAX_INLINE_JSON_BYTES = 2 * 1024 * 1024;
const VERIFY_INLINE_METHODS: ReadonlySet<string> = new Set(["verify_seal", "verify_transcript"]);
const FORBIDDEN_PARAM_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

function assertNoForbiddenOwnKeys(params: Record<string, unknown>): void {
  for (const key of FORBIDDEN_PARAM_KEYS) {
    if (Object.hasOwn(params, key)) {
      throw new DaemonRefused("bad_argument", `Parameter key ${JSON.stringify(key)} is not allowed.`);
    }
  }
}

/**
 * Defense-in-depth boundary for inline-only HTTP operations.
 * Rejects prototype-pollution own keys, file-path arguments on verify tools and export_transcript,
 * enforces the 2 MiB cap on inline verification JSON, and forces inline: true on export_transcript.
 */
export function enforceInlineParams(method: string, params: Record<string, unknown>): Record<string, unknown> {
  assertNoForbiddenOwnKeys(params);

  if (VERIFY_INLINE_METHODS.has(method)) {
    if ("file" in params && params["file"] !== undefined) {
      throw new DaemonRefused(
        "bad_argument",
        `Reading files from disk with file is not allowed over HTTP for ${method}. Pass inline json instead.`,
      );
    }
    const json = params["json"];
    if (typeof json !== "string" || json.trim() === "") {
      throw new DaemonRefused("bad_argument", `${method} requires a non-empty JSON string in json.`);
    }
    if (Buffer.byteLength(json, "utf8") > MAX_INLINE_JSON_BYTES) {
      throw new DaemonRefused("bad_argument", `json exceeds the ${MAX_INLINE_JSON_BYTES} byte limit.`);
    }
    const { file: _droppedFile, ...rest } = params;
    return { ...rest, json };
  }

  if (method === "export_transcript") {
    if ("out" in params && params["out"] !== undefined) {
      throw new DaemonRefused(
        "bad_argument",
        "Writing to a file path with out is not allowed over HTTP. Export inline instead.",
      );
    }
    if (params["inline"] === false) {
      throw new DaemonRefused(
        "bad_argument",
        "inline: false is not allowed over HTTP. Transcript exports over HTTP are always inline.",
      );
    }
    if (params["inline"] !== undefined && typeof params["inline"] !== "boolean") {
      throw new DaemonRefused("bad_argument", "inline must be true when provided over HTTP.");
    }
    const { out: _droppedOut, ...rest } = params;
    return { ...rest, inline: true };
  }

  return params;
}

/**
 * Normalizes the <= 0.0.342 export_transcript daemon response (`{ file, summary }`)
 * into the 0.0.343+ inline response shape (`{ ...summary, inline: true, transcript }`).
 */
export function normalizeExportTranscriptResult(result: unknown): unknown {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  if (record["inline"] === true) return result;
  if (
    "file" in record &&
    record["file"] !== undefined &&
    typeof record["summary"] === "object" &&
    record["summary"] !== null &&
    !Array.isArray(record["summary"])
  ) {
    return {
      ...(record["summary"] as Record<string, unknown>),
      inline: true,
      transcript: record["file"],
    };
  }
  return result;
}

export interface DaemonRouteOptions {
  /** Max time to wait for a restarting daemon socket before failing (ms). Default: 3000. */
  connectRetryMs?: number;
  /** Interval between reconnect probes (ms). Default: 150. */
  connectRetryIntervalMs?: number;
  /** Optional connector override for deterministic testing. */
  connect?: (socketPath: string) => Promise<IpcClient>;
}

function isTransientConnectError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "DaemonGone") return true;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ECONNREFUSED") return true;
  const causeCode = (err.cause as NodeJS.ErrnoException | undefined)?.code;
  return causeCode === "ENOENT" || causeCode === "ECONNREFUSED";
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class DaemonRoute {
  readonly #socketPath: string;
  readonly #log: LogFn;
  readonly #connectRetryMs: number;
  readonly #connectRetryIntervalMs: number;
  readonly #connect: (socketPath: string) => Promise<IpcClient>;
  readonly #shutdownController = new AbortController();
  // A later call waits for commits already under way, so "more": true can't return the same page again.
  #commits: Promise<void> = Promise.resolve();

  constructor(socketPath: string, log: LogFn, options: DaemonRouteOptions = {}) {
    this.#socketPath = socketPath;
    this.#log = log;
    this.#connectRetryMs = Math.max(0, options.connectRetryMs ?? 3000);
    this.#connectRetryIntervalMs = Math.max(1, options.connectRetryIntervalMs ?? 150);
    this.#connect = options.connect ?? ((p) => IpcClient.connect(p));
  }

  async #connectWithRetry(signal?: AbortSignal): Promise<IpcClient> {
    const deadline = Date.now() + this.#connectRetryMs;
    for (;;) {
      if (signal?.aborted) throw new DaemonRefused("caller_gone", "The request was closed before the call ran.");
      try {
        const client = await this.#connect(this.#socketPath);
        if (signal?.aborted) {
          client.close();
          throw new DaemonRefused("caller_gone", "The request was closed before the call ran.");
        }
        return client;
      } catch (err: unknown) {
        const remaining = deadline - Date.now();
        if (!isTransientConnectError(err) || remaining <= 0) throw err;
        await sleepWithAbort(Math.min(this.#connectRetryIntervalMs, remaining), signal);
      }
    }
  }

  async #waitForCommits(signal?: AbortSignal): Promise<void> {
    if (!signal) {
      await this.#commits;
      return;
    }
    if (signal.aborted) throw new DaemonRefused("caller_gone", "The request was closed before the call ran.");
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => reject(new DaemonRefused("caller_gone", "The request was closed before the call ran."));
      signal.addEventListener("abort", onAbort, { once: true });
      this.#commits.finally(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  /** Await pending read commits during graceful shutdown; aborts stalled retries after timeoutMs. */
  async flush(timeoutMs = 0): Promise<void> {
    if (timeoutMs <= 0) {
      this.#shutdownController.abort();
      await this.#commits;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.#commits,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.#shutdownController.abort();
            resolve();
          }, timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  proxy(): ToolProxy {
    return {
      call: async (method, params, limitMs) => {
        const safeParams = enforceInlineParams(method, params);
        const scope = requestScope.getStore();
        await this.#waitForCommits(scope?.signal);
        if (scope?.signal.aborted) throw new DaemonRefused("caller_gone", "The request was closed before the call ran.");
        const client = await this.#connectWithRetry(scope?.signal);
        const hangUp = (): void => client.close();
        scope?.signal.addEventListener("abort", hangUp, { once: true });
        try {
          const deferred = COUNTED_READS.has(method) && scope !== undefined;
          const rawResult = await client.call(method, deferred ? { ...safeParams, defer_commit: true } : safeParams, limitMs);
          const result = method === "export_transcript" ? normalizeExportTranscriptResult(rawResult) : rawResult;
          if (!deferred) return result;
          const { commit_token: token, ...shown } = result as { commit_token?: string };
          if (typeof token !== "string") throw new Error(`the daemon's ${method} answer has no commit_token`);
          if (scope.signal.aborted) this.#log("mcp.http.read.uncommitted", { reason: "caller_gone" });
          else scope.commits.push({ agent: safeParams["agent"] as string, token });
          return shown;
        } finally {
          scope?.signal.removeEventListener("abort", hangUp);
          client.close();
        }
      },
    };
  }

  /** Count delivered reads. A failure is logged: the messages stay unread and come back. */
  commit(caller: Caller, commits: readonly PendingCommit[]): void {
    if (commits.length === 0) return;
    this.#commits = this.#commits.then(async () => {
      let client: IpcClient | undefined;
      try {
        client = await this.#connectWithRetry(this.#shutdownController.signal);
        for (const { agent, token } of commits) await client.call("commit_read", { agent, token, caller: caller.id });
      } catch (err: unknown) {
        this.#log("mcp.http.read.commit_failed", { reason: err instanceof Error ? err.message : String(err), impact: "these messages stay unread and the next read returns them" });
      } finally {
        client?.close();
      }
    });
  }
}
