// Failover-hardening tests: forward() must always resolve (never reject) and
// must fall over / finish cleanly instead of letting an exception escape to a
// 500. We drive a real engine against an in-memory DB, using an unserializable
// request body (a BigInt) to force the request-serialization path to throw -
// which exercises the guarded attempt path deterministically with no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import { Writable } from "stream";
import { once } from "events";
import type { AddressInfo } from "net";
import type { Database as DB } from "better-sqlite3";
import { openDatabase, closeDatabase } from "../db";
import { createProvider } from "../repo/providers";
import { createModel, getModel } from "../repo/models";
import { createApiKey } from "../repo/api-keys";
import { listRequestLogs, getRequestLogDetail } from "../repo/request-logs";
import { getUsage } from "../repo/usage";
import { upsertPricing } from "../repo/pricing";
import { getUnifiedUsage } from "../repo/provider-key-usage";
import { credHash, listProviderKeys } from "../repo/provider-keys";
import { Logger } from "../logger";
import { ThinkingConverter } from "../formats/thinking";
import { ForwardingEngine, type ForwardContext } from "./engine";
import { KeyHealthStore, hashKey } from "./key-health";
import type { Model } from "../types";
import { WireKind } from "../types";
import type { ProviderCredentialService } from "../services/provider-credentials";
import { ProviderCredentialService as RealProviderCredentialService } from "../services/provider-credentials";
import { ProviderAuthCrypto } from "../services/provider-auth/crypto";
import { createProviderOAuth } from "../repo/provider-oauth";
import {
  CODEX_CLIENT_VERSION,
  CODEX_ORIGINATOR,
  codexUserAgent,
} from "../providers/codex";
import fs from "fs";
import os from "os";
import path from "path";

// A quiet logger (suppress console noise during the test run).
function quietLogger(): Logger {
  const l = new Logger();
  const noop = () => {};
  // Silence the write paths; we only assert on behavior, not log output.
  (l as unknown as { write: () => void }).write = noop;
  (l as unknown as { request: () => void }).request = noop;
  (l as unknown as { transform: () => void }).transform = noop;
  (l as unknown as { upstreamError: () => void }).upstreamError = noop;
  return l;
}

// Minimal Express-ish response capturing status + json. Covers both the
// failover/finish502 path (res.status().json()) and the normal buffered
// forward path (res.writeHead(status, headers) + res.end(buf)) - the latter
// is what a successful (possibly cross-format-converted) response goes
// through, so `end()` captures + JSON-parses whatever bytes it's given into
// state.body for assertions.
function mockRes() {
  const state = {
    statusCode: 0 as number,
    body: null as unknown,
    headersSent: false,
    writableEnded: false,
    headers: {} as Record<string, unknown>,
  };
  const res = {
    get headersSent() {
      return state.headersSent;
    },
    get writableEnded() {
      return state.writableEnded;
    },
    status(code: number) {
      state.statusCode = code;
      return {
        json(b: unknown) {
          state.body = b;
          state.headersSent = true;
          state.writableEnded = true;
        },
      };
    },
    // finishChainExhausted sets Retry-After before status().json() on the 503
    // path; capture it into state.headers for assertions.
    setHeader(name: string, value: unknown) {
      state.headers[name] = value;
      return res;
    },
    // Present in case a path reaches them; unused in the BigInt path.
    on() {
      return res;
    },
    once() {
      return res;
    },
    off() {
      return res;
    },
    writeHead(code: number, headers?: Record<string, unknown>) {
      state.statusCode = code;
      state.headers = headers ?? {};
      state.headersSent = true;
      return res;
    },
    end(chunk?: Buffer | string) {
      state.writableEnded = true;
      if (chunk === undefined) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      try {
        state.body = JSON.parse(text);
      } catch {
        state.body = text;
      }
    },
    write() {
      return true;
    },
  };
  return { res, state };
}

function seededModel(db: ReturnType<typeof openDatabase>): Model {
  createProvider(db, {
    id: "p",
    name: "p",
    baseUrl: "http://127.0.0.1:9",
    apiKeys: ["k1"],
    // one attempt so the test finishes fast and deterministically
    retryAttempts: 1,
  });
  const m = createModel(db, {
    alias: "test-model",
    providers: [{ providerId: "p", upstreamModel: "up-1" }],
  });
  return getModel(db, m.id)!;
}

function ctxFor(
  model: Model,
  body: Record<string, unknown>,
  clientPath = "/v1/chat/completions",
): ForwardContext {
  return {
    clientPath,
    requestBody: body,
    resolvedModel: model,
    alias: model.alias,
    apiKey: null,
    inputTokens: 0,
    reservedTokens: 0,
    isStream: false,
    client: null,
    debug: false,
  };
}

// claude-code is a managed-auth (import-only) provider - the engine reads
// its key pool from provider_oauth_credentials, never from plain apiKeys
// (see services/provider-auth/integrations/claude-code.ts and
// requiresManagedAuth in engine.ts). This creates N long-lived, non-refreshing
// OAuth accounts whose access token is EXACTLY the given raw string, so every
// existing assertion on the literal `Bearer key-1`-style header, or on
// KeyHealthStore keyed by that literal candidate string, keeps working
// unchanged - only the health-key IDENTITY changes, from the raw key itself
// to `oauth:<accountId>`. Returns the health keys in the SAME order as
// `rawKeys`, matching listActiveProviderOAuthHealthKeys's stable
// created_at/rowid ordering (accounts are created sequentially here).
function createClaudeCodeOAuthKeys(
  db: ReturnType<typeof openDatabase>,
  dir: string,
  providerId: string,
  rawKeys: string[],
): { crypto: InstanceType<typeof ProviderAuthCrypto>; healthKeys: string[] } {
  const crypto = new ProviderAuthCrypto(db, dir);
  const healthKeys = rawKeys.map((rawKey, i) => {
    const view = createProviderOAuth(db, crypto, providerId, {
      integrationId: "claude-code",
      secrets: { accessToken: rawKey },
      expiresAt: Date.now() + 60 * 60_000,
      account: {
        accountId: `acct-${i}`,
        tokenKind: "long_lived",
        authKind: "api_key",
      },
    });
    return `oauth:${view.id}`;
  });
  return { crypto, healthKeys };
}

test("forward() resolves with 502 when request serialization throws (no escape)", async () => {
  const db = openDatabase(":memory:");
  try {
    const model = seededModel(db);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    // A BigInt makes JSON.stringify throw inside attemptOnce's guarded block.
    const body: Record<string, unknown> = {
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      // eslint-disable-next-line no-undef
      bad: BigInt(1),
    };

    // The contract: this promise resolves (never rejects), and the client gets
    // a clean 502 rather than an unhandled exception bubbling to a 500.
    await assert.doesNotReject(async () => {
      await engine.forward(
        { method: "POST", headers: {} } as never,
        res as never,
        ctxFor(model, body),
      );
    });
    assert.equal(state.statusCode, 502);
  } finally {
    closeDatabase(db);
  }
});

test("disconnected managed providers fail over without forwarding client auth", async () => {
  const captured: { auth?: string; requests: number } = { requests: 0 };
  const server = http.createServer((req, res) => {
    captured.requests++;
    captured.auth = req.headers.authorization;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", usage: {} }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "managed",
      name: "Cline Free",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "clinefree",
      retryAttempts: 1,
    });
    createProvider(db, {
      id: "fallback",
      name: "Fallback",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["fallback-secret"],
      catalogId: "openai",
      retryAttempts: 1,
    });
    const model = getModel(
      db,
      createModel(db, {
        alias: "test-model",
        providers: [
          { providerId: "managed", upstreamModel: "managed-model" },
          { providerId: "fallback", upstreamModel: "fallback-model" },
        ],
      }).id,
    )!;
    const providerCredentials = {
      candidates() {
        return [];
      },
    } as unknown as ProviderCredentialService;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();

    await engine.forward(
      {
        method: "POST",
        headers: { authorization: "Bearer client-secret" },
      } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    assert.equal(state.statusCode, 200);
    assert.equal(captured.requests, 1);
    assert.equal(captured.auth, "Bearer fallback-secret");
  } finally {
    closeDatabase(db);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("disconnected managed providers skip web-tool turns", async () => {
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "managed",
      name: "Cline Free",
      baseUrl: "http://127.0.0.1:9",
      catalogId: "clinefree",
      retryAttempts: 1,
    });
    const model = getModel(
      db,
      createModel(db, {
        alias: "test-model",
        providers: [{ providerId: "managed", upstreamModel: "managed-model" }],
      }).id,
    )!;
    const providerCredentials = {
      candidates() {
        return [];
      },
    } as unknown as ProviderCredentialService;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const result = await engine.runMessagesTurn(
      {
        method: "POST",
        headers: { authorization: "Bearer client-secret" },
      } as never,
      ctxFor(model, {}),
      { model: "test-model", messages: [] },
    );
    assert.deepEqual(result, {
      ok: false,
      status: 502,
      reason: "managed authentication is not connected",
    });
  } finally {
    closeDatabase(db);
  }
});

test("forward() sends the adapter-built request to the wire (verbatim default)", async () => {
  // A real local upstream captures what the engine actually sent: path, auth
  // header, and the body with the upstream model id stamped by the builder path.
  const captured: {
    path?: string;
    auth?: string;
    body?: Record<string, unknown>;
  } = {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      captured.path = req.url;
      captured.auth = req.headers["authorization"] as string;
      try {
        captured.body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        captured.body = undefined;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k-secret"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.ok(captured.path?.endsWith("/v1/chat/completions"));
    assert.equal(captured.auth, "Bearer k-secret");
    // The builder path stamps the upstream model id onto the body it sends.
    assert.equal(captured.body?.model, "up-1");
    assert.equal(listRequestLogs(db)[0]?.upstreamKeyMask, "k-…");
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("provider response header is off by default and strictly opt-in", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", usage: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      catalogId: "openai",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const model = getModel(db, m.id)!;
    const call = async () => {
      const { res, state } = mockRes();
      await engine.forward(
        { method: "POST", headers: {} } as never,
        res as never,
        ctxFor(model, {
          model: "test-model",
          messages: [{ role: "user", content: "hi" }],
        }),
      );
      assert.equal(state.statusCode || 200, 200);
      return state;
    };

    // Default: the header reveals routing internals, so it stays off.
    assert.equal((await call()).headers["x-gateway-provider"], undefined);
    engine.setProviderHeaderEnabled(true);
    assert.equal((await call()).headers["x-gateway-provider"], "up");
    engine.setProviderHeaderEnabled(false);
    assert.equal((await call()).headers["x-gateway-provider"], undefined);
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("settleUsage: cached tokens are billed at a discount but excluded from the quota-debited/logged token total", async () => {
  // Upstream reports 1000 prompt tokens (600 of which were a cache hit) + 200
  // completion tokens. The daily quota counter and request_logs.tokens-equiv
  // total must reflect only the REALIZED (non-cached) work - 400 + 200 = 600
  // - while the cost calculation still applies the cache discount to the
  // full 600 cached tokens. A naive input+output sum would debit 1200,
  // silently overcharging the key's daily quota for tokens it got a cache
  // discount on.
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            prompt_tokens_details: { cached_tokens: 600 },
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k-secret"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    // Cache-aware pricing so cost differs meaningfully from a naive calc:
    // $1/1M prompt, $0.10/1M cached, $2/1M completion.
    upsertPricing(db, {
      alias: "test-model",
      promptPer1m: 1,
      completionPer1m: 2,
      cachedPer1m: 0.1,
      cacheWritePer1m: 0.1,
    });
    const { id: apiKeyId } = createApiKey(db, {
      name: "test-key",
      tokensPerDay: null,
    });
    const apiKey = {
      id: apiKeyId,
      name: "test-key",
      keyPrefix: "k-",
      userId: null,
      userName: null,
      tokensPerDay: null,
      enabled: true,
      accessAllModels: true,
      modelIds: [],
      lastUsedAt: null,
      createdAt: new Date().toISOString(),
    };

    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    const ctx = ctxFor(model, {
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
    });
    ctx.apiKey = apiKey;
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctx,
    );
    assert.equal(state.statusCode || 200, 200);

    // The daily quota counter reflects only realized tokens: 400 + 200 = 600,
    // NOT the naive 1000 + 200 = 1200.
    const usage = getUsage(db, apiKeyId);
    assert.equal(usage.tokens, 600);

    // The logged row still carries the full input/cached breakdown for
    // billing transparency - those raw fields are untouched by this fix.
    const log = listRequestLogs(db)[0];
    assert.equal(log?.inputTokens, 1000);
    assert.equal(log?.outputTokens, 200);
    assert.equal(log?.cachedTokens, 600);

    // Cost still applies the cache discount to the full cached amount:
    // uncached input billable = 1000 - 600 = 400 @ $1/1M
    // cached = 600 @ $0.10/1M
    // output = 200 @ $2/1M
    // cost = (400*1 + 600*0.1 + 200*2) / 1e6 = (400+60+400)/1e6 = 0.00086
    assert.ok(log?.costUsd != null);
    assert.ok(
      Math.abs((log!.costUsd as number) - 0.00086) < 1e-9,
      `expected cost ~0.00086, got ${log?.costUsd}`,
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("settleUsage: cache reads and writes are both excluded from quota but billed at the cache rate", async () => {
  // Upstream reports 1000 prompt tokens (600 cache reads + 200 cache writes)
  // + 100 completion tokens. Realized input = max(0, 1000-600-200) = 200;
  // daily quota counter must be 200 + 100 = 300 while the log retains both
  // buckets and cost bills each bucket at the cached rate.
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 100,
            prompt_tokens_details: {
              cached_tokens: 600,
              cache_write_tokens: 200,
            },
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k-secret"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    upsertPricing(db, {
      alias: "test-model",
      promptPer1m: 1,
      completionPer1m: 2,
      cachedPer1m: 0.1,
      cacheWritePer1m: 0.1,
    });
    const { id: apiKeyId } = createApiKey(db, {
      name: "test-key",
      tokensPerDay: null,
    });
    const apiKey = {
      id: apiKeyId,
      name: "test-key",
      keyPrefix: "k-",
      userId: null,
      userName: null,
      tokensPerDay: null,
      enabled: true,
      accessAllModels: true,
      modelIds: [],
      lastUsedAt: null,
      createdAt: new Date().toISOString(),
    };

    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    const ctx = ctxFor(model, {
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
    });
    ctx.apiKey = apiKey;
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctx,
    );
    assert.equal(state.statusCode || 200, 200);

    // Realized input = max(0, 1000-600-200) = 200; plus 100 output = 300.
    const usage = getUsage(db, apiKeyId);
    assert.equal(usage.tokens, 300);

    const log = listRequestLogs(db)[0];
    assert.equal(log?.inputTokens, 1000);
    assert.equal(log?.outputTokens, 100);
    assert.equal(log?.cachedTokens, 600);
    assert.equal(log?.cacheWriteTokens, 200);

    // cost = (200*1 + 600*0.1 + 200*0.1 + 100*2)/1e6 = 480/1e6 = 0.00048
    assert.ok(log?.costUsd != null);
    assert.ok(
      Math.abs((log!.costUsd as number) - 0.00048) < 1e-9,
      `expected cost ~0.00048, got ${log?.costUsd}`,
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Claude Code captures unified usage headers for the selected key", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, {
        "content-type": "application/json",
        "anthropic-ratelimit-unified-status": "allowed",
        "anthropic-ratelimit-unified-5h-status": "allowed",
        "anthropic-ratelimit-unified-5h-utilization": "0.25",
        "anthropic-ratelimit-unified-5h-reset": "1784607600",
        "request-id": "must-not-persist",
      });
      res.end(JSON.stringify({ id: "x", content: [], usage: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  // claude-code is a managed-auth (import-only) provider - credentials live
  // as OAuth accounts in provider_oauth_credentials, not plain apiKeys (see
  // services/provider-auth/integrations/claude-code.ts). Mirrors the
  // openai-codex managed-credential test setup elsewhere in this file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-claude-code-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      retryAttempts: 1,
      tlsVerify: false,
    });
    const crypto = new ProviderAuthCrypto(db, dir);
    const oauth = createProviderOAuth(db, crypto, "cc", {
      integrationId: "claude-code",
      secrets: { accessToken: "sk-ant-captured" },
      expiresAt: Date.now() + 60 * 60_000,
      account: { tokenKind: "long_lived", authKind: "api_key" },
    });
    const created = createModel(db, {
      alias: "claude-test",
      providers: [{ providerId: "cc", upstreamModel: "claude-opus-4-6" }],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "claude-test",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    const snapshot = getUnifiedUsage(db, "cc", oauth.credHash);
    assert.equal(state.headers["content-type"], "application/json");
    assert.equal(state.headers["content-length"] !== undefined, true);
    assert.equal(state.headers["request-id"], undefined);
    assert.equal(
      state.headers["anthropic-ratelimit-unified-status"],
      undefined,
    );
    assert.equal(snapshot?.httpStatus, 200);
    assert.equal(
      snapshot?.headers["anthropic-ratelimit-unified-5h-utilization"],
      "0.25",
    );
    assert.equal(snapshot?.headers["request-id"], undefined);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Claude Code captures unified usage headers from 429 responses", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "1",
        "anthropic-ratelimit-unified-status": "rate_limited",
        "anthropic-ratelimit-unified-5h-status": "rejected",
        "anthropic-ratelimit-unified-5h-utilization": "1",
      });
      res.end(JSON.stringify({ error: { message: "limited" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-claude-code-429-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      retryAttempts: 1,
      tlsVerify: false,
    });
    const crypto = new ProviderAuthCrypto(db, dir);
    const oauth = createProviderOAuth(db, crypto, "cc", {
      integrationId: "claude-code",
      secrets: { accessToken: "sk-ant-limited" },
      expiresAt: Date.now() + 60 * 60_000,
      account: { tokenKind: "long_lived", authKind: "api_key" },
    });
    const created = createModel(db, {
      alias: "claude-test",
      providers: [{ providerId: "cc", upstreamModel: "claude-opus-4-6" }],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "claude-test",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    const snapshot = getUnifiedUsage(db, "cc", oauth.credHash);
    assert.equal(snapshot?.httpStatus, 429);
    assert.equal(
      snapshot?.headers["anthropic-ratelimit-unified-status"],
      "rate_limited",
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("forward() merges client headers first, then the gateway's own values win on collision", async () => {
  // The header-merge contract (TransformCtx.headers / engine.ts buildHeaders):
  // client headers form the base, then the gateway's own values (auth from
  // the selected key, host) are layered on top and WIN - a client sending its
  // own bogus `authorization` must never reach the upstream; a harmless
  // client-only header must still pass through untouched.
  const captured: { headers?: http.IncomingHttpHeaders } = {};
  const server = http.createServer((req, res) => {
    captured.headers = req.headers;
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k-secret"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      {
        method: "POST",
        headers: {
          // A harmless client header - should pass through untouched.
          "x-client-trace": "abc123",
          // A client trying to smuggle its OWN auth - the gateway's key must
          // win instead (buildHeaders drops client authorization entirely).
          authorization: "Bearer client-supplied-and-must-be-dropped",
        },
      } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.equal(captured.headers?.["x-client-trace"], "abc123");
    assert.equal(captured.headers?.["authorization"], "Bearer k-secret");
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("forward() with authScheme 'passthrough' forwards the client's own auth header upstream", async () => {
  // Passthrough means "the gateway holds no auth of its own for this
  // provider - send the client's own credentials through untouched." Before
  // this fix, buildHeaders unconditionally stripped authorization/x-api-key
  // from the client-passthrough loop, and applyAuthHeaders is correctly a
  // no-op for "passthrough" - so the client's auth was silently dropped and
  // the upstream got NO auth header at all.
  const captured: { headers?: http.IncomingHttpHeaders } = {};
  const server = http.createServer((req, res) => {
    captured.headers = req.headers;
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      // A configured key exists, but authScheme "passthrough" means it's
      // never applied - client auth must be forwarded instead.
      apiKeys: ["k-unused-in-passthrough"],
      catalogId: "openai",
      authScheme: "passthrough",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      {
        method: "POST",
        headers: { authorization: "Bearer client-own-token" },
      } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.equal(
      captured.headers?.["authorization"],
      "Bearer client-own-token",
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("forward() with no provider key configured forwards the client's own auth header upstream", async () => {
  // A keyless provider (e.g. a local server) still routes (key-health.ts:
  // "a keyless provider still routes - the engine sends no auth" is about
  // the GATEWAY's own auth; the client's own credentials, if any, are the
  // only auth available and must reach the upstream, not be dropped.
  const captured: { headers?: http.IncomingHttpHeaders } = {};
  const server = http.createServer((req, res) => {
    captured.headers = req.headers;
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: [], // no key at all
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      {
        method: "POST",
        headers: { authorization: "Bearer client-own-token" },
      } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.equal(
      captured.headers?.["authorization"],
      "Bearer client-own-token",
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("forward() resolves with 502 when the model has no usable provider chain", async () => {
  const db = openDatabase(":memory:");
  try {
    // A model with a provider link that references a disabled provider -> empty
    // chain -> clean 502, no throw.
    createProvider(db, {
      id: "off",
      name: "off",
      baseUrl: "http://127.0.0.1:9",
      apiKeys: ["k"],
      enabled: false,
    });
    const m = createModel(db, {
      alias: "orphan",
      providers: [{ providerId: "off", upstreamModel: "x" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await assert.doesNotReject(async () => {
      await engine.forward(
        { method: "POST", headers: {} } as never,
        res as never,
        ctxFor(model, {
          model: "orphan",
          messages: [{ role: "user", content: "hi" }],
        }),
      );
    });
    assert.equal(state.statusCode, 502);
  } finally {
    closeDatabase(db);
  }
});

// A Writable that captures everything written, usable as the streaming `res`
// (streamPipeline pipes the SSE bytes into it). Tracks headers + collected text.
function streamRes() {
  const state = {
    statusCode: 0,
    headers: {} as Record<string, unknown>,
    text: "",
  };
  const w = new Writable({
    write(chunk, _enc, cb) {
      state.text += chunk.toString("utf8");
      cb();
    },
  }) as Writable & {
    headersSent: boolean;
    writeHead: (c: number, h?: Record<string, unknown>) => unknown;
    status: (c: number) => { json: (b: unknown) => void };
  };
  w.headersSent = false;
  w.writeHead = (code: number, h?: Record<string, unknown>) => {
    state.statusCode = code;
    state.headers = h ?? {};
    w.headersSent = true;
    return w;
  };
  w.status = (code: number) => ({
    json: () => {
      state.statusCode = code;
      w.headersSent = true;
    },
  });
  return { res: w, state };
}

function codexEngineForServer(
  db: DB,
  port: number,
): { engine: ForwardingEngine; model: Model } {
  createProvider(db, {
    id: "codex-up",
    name: "OpenAI Codex",
    baseUrl: `http://127.0.0.1:${port}`,
    endpoints: [WireKind.Responses, WireKind.Chat],
    catalogId: "openai-codex",
    retryAttempts: 1,
  });
  const model = getModel(
    db,
    createModel(db, {
      alias: "codex-model",
      providers: [{ providerId: "codex-up", upstreamModel: "gpt-5-codex" }],
    }).id,
  )!;
  const providerCredentials = {
    candidates() {
      return ["oauth:test-account"];
    },
    async resolveHealthKey() {
      return {
        source: "oauth" as const,
        value: "synthetic-codex-bearer",
        healthKey: "oauth:test-account",
        mask: "e2e@example.com",
        metadata: { accountId: "test-account" },
      };
    },
  } as unknown as ProviderCredentialService;
  return {
    model,
    engine: new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    ),
  };
}

test("streaming: primes a ping on connect + surfaces upstream error as SSE event", async () => {
  // Upstream sends an event-stream, one chunk, then destroys the socket WITHOUT
  // a terminating [DONE] - an abnormal end the gateway must surface, not swallow.
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    setTimeout(() => res.destroy(), 20); // abnormal mid-stream termination
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      catalogId: "openai",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    // Messages streams always prime a protocol-native ping immediately.
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      15000,
    );
    const { res, state } = streamRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      {
        ...ctxFor(
          model,
          {
            model: "test-model",
            messages: [{ role: "user", content: "hi" }],
          },
          "/v1/messages",
        ),
        isStream: true,
      },
    );
    // Streaming settles asynchronously (forward() returns once the upstream 2xx
    // is committed; the pipeline error/settle fires after). Wait for the stream
    // to finish before asserting on the collected bytes.
    await new Promise<void>((r) => {
      const started = Date.now();
      const iv = setInterval(() => {
        if (
          state.text.includes("event: error") ||
          Date.now() - started > 2000
        ) {
          clearInterval(iv);
          r();
        }
      }, 10);
    });
    // Primed ping landed at connect, the one content chunk streamed, and the
    // abnormal upstream end surfaced as a terminal SSE error event (not a hang).
    assert.ok(
      state.text.startsWith('event: ping\ndata: {"type":"ping"}\n\n'),
      "expected a primed Anthropic ping event first",
    );
    assert.ok(
      state.text.includes('"text":"hi"'),
      "expected the converted Anthropic text delta",
    );
    assert.ok(
      state.text.includes("event: error"),
      "expected a terminal error event",
    );
    assert.equal(listRequestLogs(db)[0]?.upstreamKeyMask, "k…");
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Claude Code streaming responses expose only bare SSE headers", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "request-id": "req-secret",
      "anthropic-ratelimit-unified-status": "allowed",
      "x-ratelimit-remaining": "99",
      "cf-ray": "infra-secret",
      "set-cookie": "account=secret",
    });
    res.end(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-6","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "engine-cc-stream-headers-"),
  );
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc-stream-headers",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const { crypto } = createClaudeCodeOAuthKeys(db, dir, "cc-stream-headers", [
      "key",
    ]);
    const created = createModel(db, {
      alias: "claude-stream",
      type: "anthropic",
      providers: [
        {
          providerId: "cc-stream-headers",
          upstreamModel: "claude-sonnet-4-6",
        },
      ],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = streamRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      {
        ...ctxFor(
          getModel(db, created.id)!,
          {
            model: "claude-stream",
            max_tokens: 16,
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          },
          "/v1/messages",
        ),
        isStream: true,
      },
    );
    await new Promise<void>((resolve) => {
      if (res.writableFinished) return resolve();
      res.once("finish", resolve);
    });
    assert.equal(state.headers["content-type"], "text/event-stream");
    assert.equal(state.headers["cache-control"], "no-cache, no-transform");
    assert.equal(state.headers["x-accel-buffering"], "no");
    assert.equal(state.headers["request-id"], undefined);
    assert.equal(
      state.headers["anthropic-ratelimit-unified-status"],
      undefined,
    );
    assert.equal(state.headers["x-ratelimit-remaining"], undefined);
    assert.equal(state.headers["cf-ray"], undefined);
    assert.equal(state.headers["set-cookie"], undefined);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("pipeThrough SSE: a native event-stream that dies surfaces a terminal error", async () => {
  // isStream=false but the upstream returns an event-stream and NO conversion is
  // needed (chat client -> chat provider) -> the passthrough path. It must still
  // prime a ping and surface an abnormal end as event: error (parity with
  // streamConvert), not a silent truncation.
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    setTimeout(() => res.destroy(), 20);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      catalogId: "openai",
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      15000,
    );
    const { res, state } = streamRes();
    // isStream stays false -> handleUpstreamResponse falls through to pipeThrough.
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      {
        ...ctxFor(
          model,
          {
            model: "test-model",
            messages: [{ role: "user", content: "hi" }],
          },
          "/v1/messages",
        ),
        isStream: false,
      },
    );
    await new Promise<void>((r) => {
      const started = Date.now();
      const iv = setInterval(() => {
        if (
          state.text.includes("event: error") ||
          Date.now() - started > 2000
        ) {
          clearInterval(iv);
          r();
        }
      }, 10);
    });
    assert.ok(
      state.text.startsWith('event: ping\ndata: {"type":"ping"}\n\n'),
      "expected a primed Anthropic ping event first",
    );
    assert.ok(
      state.text.includes('"content":"hi"'),
      "expected the streamed chunk",
    );
    assert.ok(
      state.text.includes("event: error"),
      "expected a terminal error event",
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ===========================================================================
// Cross-format round-trip tests - per the format-route completeness audit,
// engine.test.ts previously only ever exercised chat->chat (no conversion).
// Every cross-format check elsewhere in the suite is a unit test on an
// isolated converter function; these instead drive a REAL request through
// engine.forward() end-to-end (client body -> converted upstream request ->
// upstream response -> converted client response), proving the pipeline
// COMPOSITION + engine plumbing (not just the converter math) works for a
// genuinely mismatched (clientFmt, providerFmt) pair - the exact gap the
// audit flagged as having zero coverage.
// ===========================================================================

// A local http server that always replies with a fixed CHAT-shaped body,
// regardless of what was sent - used as the "chat-native provider" in the
// cross-format tests below (the client format differs from this).
function chatUpstream(): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cc1",
          model: "up-1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "hello from upstream" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 3 },
        }),
      );
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

test("cross-format round-trip: a messages CLIENT against a chat-native PROVIDER converts both ways", async () => {
  const { server, port } = await chatUpstream();
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      catalogId: "openai", // openai adapter -> chat-native
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    // A MESSAGES-shaped client body against a chat-native provider.
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        model,
        {
          model: "test-model",
          max_tokens: 100,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    assert.equal(state.statusCode, 200);
    // The response the client receives must be MESSAGES-shaped (content
    // blocks, not choices[].message), proving the reverse conversion ran.
    const body = state.body as {
      content?: Array<{ type: string; text?: string }>;
      role?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    assert.equal(body.role, "assistant");
    assert.ok(
      body.content?.some(
        (b) => b.type === "text" && b.text === "hello from upstream",
      ),
      `expected a text content block, got: ${JSON.stringify(body)}`,
    );
    assert.equal(body.usage?.input_tokens, 4);
    assert.equal(body.usage?.output_tokens, 3);
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Mistral preserves a Responses cache key and reports the cached input separately", async () => {
  let upstream: Record<string, unknown> = {};
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    upstream = JSON.parse(raw);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chat-mistral",
        choices: [
          {
            message: {
              role: "assistant",
              content: [
                {
                  type: "thinking",
                  thinking: [{ type: "text", text: "Reasoning" }],
                },
                { type: "text", text: "Hello" },
                { type: "text", text: " world" },
              ],
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 1029,
          completion_tokens: 30,
          total_tokens: 1059,
          prompt_tokens_details: { cached_tokens: 1024 },
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "mistral",
      name: "Mistral",
      catalogId: "mistral",
      apiKeys: ["test-key"],
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "m",
      providers: [
        { providerId: "mistral", upstreamModel: "mistral-large-latest" },
      ],
    });
    upsertPricing(db, {
      alias: "m",
      promptPer1m: 1,
      cachedPer1m: 0.1,
      completionPer1m: 2,
      cacheWritePer1m: null,
    });
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, m.id)!,
        {
          input: "hi",
          prompt_cache_key: "conversation-42",
          prompt_cache_retention: "24h",
        },
        "/v1/responses",
      ),
    );
    assert.equal(state.statusCode, 200);
    assert.equal(upstream.prompt_cache_key, "conversation-42");
    assert.equal(upstream.prompt_cache_retention, undefined);
    const response = state.body;
    assert.ok(response && typeof response === "object" && "usage" in response);
    assert.ok("output" in response && Array.isArray(response.output));
    assert.deepEqual(response.output[0]?.summary, [
      { type: "summary_text", text: "Reasoning" },
    ]);
    assert.deepEqual(response.output[1]?.content, [
      { type: "output_text", text: "Hello world", annotations: [] },
    ]);
    assert.deepEqual(response.usage, {
      input_tokens: 1029,
      output_tokens: 30,
      total_tokens: 1059,
      input_tokens_details: { cached_tokens: 1024 },
    });
    const log = listRequestLogs(db)[0];
    assert.equal(log?.inputTokens, 1029);
    assert.equal(log?.cachedTokens, 1024);
    assert.equal(log?.costUsd, (5 + 1024 * 0.1 + 30 * 2) / 1_000_000);
  } finally {
    closeDatabase(db);
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

test("Mistral streams chunked answers to Messages and Responses clients", async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const deltas = [
      {
        content: [
          { type: "thinking", thinking: [{ type: "text", text: "Reasoning" }] },
          { type: "text", text: "Hello" },
        ],
      },
      { content: [{ type: "text", text: " world" }] },
    ];
    for (const [i, delta] of deltas.entries()) {
      const chunk = {
        id: "chat-mistral",
        choices: [{ index: 0, delta, finish_reason: i === 1 ? "stop" : null }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const db = openDatabase(":memory:");
  t.after(async () => {
    closeDatabase(db);
    const closed = once(server, "close");
    server.close();
    await closed;
  });
  createProvider(db, {
    id: "mistral",
    name: "Mistral",
    catalogId: "mistral",
    apiKeys: ["test-key"],
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    retryAttempts: 1,
  });
  const m = createModel(db, {
    alias: "m",
    providers: [
      { providerId: "mistral", upstreamModel: "magistral-small-latest" },
    ],
  });
  const engine = new ForwardingEngine(
    db,
    quietLogger(),
    new ThinkingConverter(),
    0,
  );
  for (const path of ["/v1/messages", "/v1/responses"]) {
    await t.test(path, async () => {
      const { res, state } = streamRes();
      const messages = path === "/v1/messages";
      const body = messages
        ? { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }
        : { input: "hi" };
      const ctx = ctxFor(getModel(db, m.id)!, { ...body, stream: true }, path);
      await engine.forward(
        { method: "POST", headers: {} } as never,
        res as never,
        { ...ctx, isStream: true },
      );
      assert.equal(state.statusCode, 200);
      const events = state.text
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)));
      const answer = messages
        ? events
            .filter((e) => e.delta?.type === "text_delta")
            .map((e) => e.delta.text)
        : events
            .filter((e) => e.type === "response.output_text.delta")
            .map((e) => e.delta);
      const reasoning = messages
        ? events
            .filter((e) => e.delta?.type === "thinking_delta")
            .map((e) => e.delta.thinking)
        : events
            .filter((e) => e.type === "response.reasoning_summary_text.delta")
            .map((e) => e.delta);
      assert.equal(reasoning.join(""), "Reasoning");
      assert.equal(answer.join(""), "Hello world");
    });
  }
});

test("cross-format round-trip: a chat CLIENT against a responses-native PROVIDER converts both ways (the GPT-5 routing gap this session fixed)", async () => {
  // The upstream here speaks RESPONSES shape (not chat) - proving the engine
  // actually built + sent a Responses-shaped request (via
  // requestFromChatCompletions -> the "chat->responses" REQUEST_CONVERTERS
  // entry) and correctly parsed a Responses-shaped reply back (via
  // responseToChatCompletions -> "responses->chat" RESPONSE_CONVERTERS).
  let capturedBody: Record<string, unknown> | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      try {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        capturedBody = undefined;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "resp_1",
          object: "response",
          created_at: 100,
          model: "up-1",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "hello from responses" }],
            },
          ],
          usage: { input_tokens: 6, output_tokens: 4 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    // No catalogId -> generic adapter, routed by declared endpoints: a
    // provider that only accepts WireKind.Responses is responses-native.
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      endpoints: [WireKind.Responses],
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    // A CHAT-shaped client body against a responses-native provider.
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    // Before this session's fix, this hop was `unsupported` and the request
    // would 502 (no provider left to try) - this asserts it now succeeds.
    assert.equal(
      state.statusCode,
      200,
      `expected 200, got ${state.statusCode} body=${JSON.stringify(state.body)}`,
    );
    assert.ok(capturedBody, "expected the upstream to receive a request body");
    // The upstream received Responses shape: `input`, not `messages`.
    assert.ok(
      Array.isArray(capturedBody!.input),
      "expected Responses-shaped `input`",
    );
    assert.equal(capturedBody!.messages, undefined);
    // The client receives CHAT shape back: choices[].message, not `output`.
    const body = state.body as {
      choices?: Array<{ message?: { role?: string; content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    assert.equal(body.choices?.[0]?.message?.role, "assistant");
    assert.equal(body.choices?.[0]?.message?.content, "hello from responses");
    assert.equal(body.usage?.prompt_tokens, 6);
    assert.equal(body.usage?.completion_tokens, 4);
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("buffered Responses client assembles delta-only SSE and preserves terminal usage", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const response = {
        id: "resp_sse",
        object: "response",
        status: "completed",
        model: "up-1",
        output: [],
        usage: { input_tokens: 7, output_tokens: 3 },
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_sse", status: "in_progress" } })}\n\n` +
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "msg_sse", type: "message", role: "assistant", content: [] } })}\n\n` +
          `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "msg_sse", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } })}\n\n` +
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_sse", output_index: 0, content_index: 0, delta: "buffered " })}\n\n` +
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_sse", output_index: 0, content_index: 0, delta: "result" })}\n\n` +
          `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_sse", output_index: 0, content_index: 0 })}\n\n` +
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "msg_sse", type: "message", role: "assistant", content: [] } })}\n\n` +
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      endpoints: [WireKind.Responses],
      retryAttempts: 1,
    });
    const model = getModel(
      db,
      createModel(db, {
        alias: "test-model",
        providers: [{ providerId: "up", upstreamModel: "up-1" }],
      }).id,
    )!;
    const { id: apiKeyId } = createApiKey(db, {
      name: "test-key",
      tokensPerDay: null,
    });
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    const ctx = ctxFor(
      model,
      { model: "test-model", input: "hi", stream: false },
      "/v1/responses",
    );
    ctx.apiKey = {
      id: apiKeyId,
      name: "test-key",
      keyPrefix: "k-",
      userId: null,
      userName: null,
      tokensPerDay: null,
      enabled: true,
      accessAllModels: true,
      modelIds: [],
      lastUsedAt: null,
      createdAt: new Date().toISOString(),
    };
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctx,
    );

    assert.equal(state.statusCode, 200);
    assert.equal(state.headers["content-type"], "application/json");
    const body = state.body as {
      id?: string;
      output?: Array<{ content?: Array<{ text?: string }> }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    assert.equal(body.id, "resp_sse");
    assert.equal(body.output?.[0]?.content?.[0]?.text, "buffered result");
    assert.equal(body.usage?.input_tokens, 7);
    assert.equal(body.usage?.output_tokens, 3);
    const log = listRequestLogs(db)[0];
    assert.equal(log?.inputTokens, 7);
    assert.equal(log?.outputTokens, 3);
    assert.equal(getUsage(db, apiKeyId).tokens, 10);
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("buffered Chat client preserves partial Responses SSE content and reports length", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const frames = [
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: "delta-only chat text",
        },
        {
          type: "response.incomplete",
          response: {
            id: "resp_chat_sse",
            object: "response",
            status: "incomplete",
            model: "up-1",
            output: [],
            usage: { input_tokens: 5, output_tokens: 4 },
          },
        },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      endpoints: [WireKind.Responses],
      retryAttempts: 1,
    });
    const model = getModel(
      db,
      createModel(db, {
        alias: "test-model",
        providers: [{ providerId: "up", upstreamModel: "up-1" }],
      }).id,
    )!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const result = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      result.res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    assert.equal(result.state.statusCode, 200);
    const body = result.state.body as {
      choices?: Array<{
        message?: { content?: string };
        finish_reason?: string;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    assert.equal(body.choices?.[0]?.message?.content, "delta-only chat text");
    assert.equal(body.choices?.[0]?.finish_reason, "length");
    assert.equal(body.usage?.prompt_tokens, 5);
    assert.equal(body.usage?.completion_tokens, 4);
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("buffered Responses SSE keeps populated terminal output exact", async () => {
  const terminalOutput = [
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "terminal text" }],
    },
  ];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const frames = [
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: "terminal text",
        },
        {
          type: "response.completed",
          response: {
            id: "resp_full_sse",
            object: "response",
            status: "completed",
            model: "up-1",
            output: terminalOutput,
          },
        },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      endpoints: [WireKind.Responses],
      retryAttempts: 1,
    });
    const model = getModel(
      db,
      createModel(db, {
        alias: "test-model",
        providers: [{ providerId: "up", upstreamModel: "up-1" }],
      }).id,
    )!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const result = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      result.res as never,
      ctxFor(
        model,
        { model: "test-model", input: "hi", stream: false },
        "/v1/responses",
      ),
    );

    assert.equal(result.state.statusCode, 200);
    const body = result.state.body;
    assert.ok(body && typeof body === "object" && "output" in body);
    assert.deepEqual(body.output, terminalOutput);
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("buffered Responses client rejects missing terminals, malformed events and failures", async () => {
  let requests = 0;
  const streams = [
    'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
    "data: {not-json}\n\n",
    'event: response.completed\ndata: {"type":"response.completed"}\n\n',
    'data: {"type":"response.failed","response":{"status":"failed"}}\n\n',
  ];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(streams[requests++]);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      endpoints: [WireKind.Responses],
      retryAttempts: 1,
    });
    const model = getModel(
      db,
      createModel(db, {
        alias: "test-model",
        providers: [{ providerId: "up", upstreamModel: "up-1" }],
      }).id,
    )!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    for (const stream of streams) {
      const result = mockRes();
      await engine.forward(
        { method: "POST", headers: {} } as never,
        result.res as never,
        ctxFor(
          model,
          { model: "test-model", input: "hi", stream: false },
          "/v1/responses",
        ),
      );
      assert.equal(result.state.statusCode, 502, stream);
    }
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("anthropic:thinking-signature strips a client-echoed thinking block (real OR synthetic signature) before it reaches a native messages upstream", async () => {
  // End-to-end proof for the strip-thinking-signatures request hook: a
  // messages CLIENT continuing a prior turn echoes back an assistant message
  // that carries a `thinking` block with a signature (as Claude Code and the
  // Anthropic SDKs do on a tool-use continuation). The gateway can never
  // prove that signature is valid for whatever provider this hop actually
  // lands on, so it must arrive upstream as plain text, never as a
  // `thinking`-typed block.
  let capturedBody: Record<string, unknown> | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      try {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        capturedBody = undefined;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "up-1",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    // catalogId "anthropic" + endpoints:[Messages] -> native messages
    // provider (no format bridge on this hop - the default `openai` catalog
    // adapter's routeFor() falls back to provider.endpoints[0] absent an
    // explicit per-link endpoint, and an "anthropic"-catalog provider with no
    // endpoints declared defaults to ["chat"], which would otherwise route
    // this hop through messagesRequestToChat instead of passing through
    // untouched). Declaring Messages here means the ONLY thing that can
    // strip the thinking block is the request-hook stack, not a
    // chat<->messages converter side effect.
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k"],
      catalogId: "anthropic",
      endpoints: [WireKind.Messages],
      retryAttempts: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        model,
        {
          model: "test-model",
          max_tokens: 100,
          messages: [
            { role: "user", content: "search for x" },
            {
              role: "assistant",
              content: [
                {
                  type: "thinking",
                  thinking: "I should search for x",
                  signature: "a-real-looking-anthropic-signature==",
                },
                { type: "text", text: "searching now" },
              ],
            },
          ],
        },
        "/v1/messages",
      ),
    );
    assert.equal(state.statusCode, 200);
    assert.ok(capturedBody, "expected the upstream to receive a request body");
    const messages = capturedBody!.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const assistantTurn = messages.find((m) => m.role === "assistant")!;
    assert.ok(
      assistantTurn.content.every((b) => b.type !== "thinking"),
      `expected no thinking-typed block upstream, got: ${JSON.stringify(assistantTurn.content)}`,
    );
    assert.ok(
      assistantTurn.content.some(
        (b) => b.type === "text" && b.text === "I should search for x",
      ),
      "expected the reasoning prose preserved as plain text",
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("forward() on a 401: doesn't fail the request, disables the dead key, and retries with another", async () => {
  // key "bad" always 401s; key "good" always 200s. Whichever key round-robin
  // picks first, the request must still succeed (the client never sees the
  // 401) and "bad" must end up disabled in provider_keys.
  const server = http.createServer((req, res) => {
    const auth = req.headers["authorization"];
    req.resume();
    req.on("end", () => {
      if (auth === "Bearer bad") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["bad", "good"],
      catalogId: "openai",
      authScheme: "bearer",
      // 1 configured retry - the engine must still widen the attempt budget
      // to the usable-key count so a dead key fails over within this request.
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    // The client sees a clean 200, never the 401.
    assert.equal(state.statusCode || 200, 200);

    const keys = listProviderKeys(db, "up");
    const badKey = keys.find((k) => k.credential === "bad")!;
    const goodKey = keys.find((k) => k.credential === "good")!;
    assert.equal(badKey.enabled, false, "the 401-ing key must be disabled");
    assert.equal(
      badKey.metadata.disabledReason,
      "auth failure (401)",
      "disable reason should be recorded",
    );
    assert.equal(goodKey.enabled, true, "the healthy key stays enabled");
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("forward() falls over to the next provider once every key on the first is dead", async () => {
  // Provider "dead" has a single key that's already disabled (simulating a
  // prior request's auth failures having exhausted it). The chain's second
  // provider "alive" must serve the request - and the client must never see
  // an attempt against "dead" (no auth header leak, no wasted round trip).
  let aliveHit = false;
  const server = http.createServer((req, res) => {
    aliveHit = true;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "dead",
      name: "dead",
      // A bogus address that would hang/refuse if ever actually hit -
      // proves the engine skips it outright rather than attempting first.
      baseUrl: "http://127.0.0.1:1",
      apiKeys: [],
      disabledApiKeys: ["exhausted-key"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    createProvider(db, {
      id: "alive",
      name: "alive",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["good"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [
        { providerId: "dead", upstreamModel: "up-1" },
        { providerId: "alive", upstreamModel: "up-1" },
      ],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.ok(aliveHit, "the second provider in the chain must have served it");
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Claude Code rotates immediately past a key without long-context usage credits", async () => {
  const seenKeys: string[] = [];
  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization);
    seenKeys.push(auth);
    req.resume();
    req.on("end", () => {
      if (auth === "Bearer key-1") {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "60",
          "request-id": "req-secret",
          "anthropic-ratelimit-unified-status": "rate_limited",
        });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "Usage credits are required for long context requests.",
            },
            request_id: "req-secret",
          }),
        );
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "request-id": "success-secret",
        "anthropic-ratelimit-unified-status": "allowed",
        "x-ratelimit-remaining": "99",
      });
      res.end(JSON.stringify({ id: "ok", content: [], usage: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-credits-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc-credits",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 5_000,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(
      db,
      dir,
      "cc-credits",
      ["key-1", "key-2"],
    );
    const created = createModel(db, {
      alias: "claude-sonnet",
      type: "anthropic",
      providers: [
        { providerId: "cc-credits", upstreamModel: "claude-sonnet-4-6" },
      ],
    });
    const logger = quietLogger();
    const warnings: string[] = [];
    let upstreamErrors = 0;
    logger.warn = (message: string) => warnings.push(message);
    logger.upstreamError = () => {
      upstreamErrors++;
    };
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      logger,
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    const started = Date.now();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "claude-sonnet",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.deepEqual(seenKeys, ["Bearer key-1", "Bearer key-2"]);
    assert.ok(Date.now() - started < 1_000, "must not wait retryIntervalMs");
    assert.equal(upstreamErrors, 0);
    assert.equal(warnings.includes("provider_attempt_failed"), false);
    assert.equal(
      new KeyHealthStore(db).usableCount(
        "cc-credits",
        healthKeys,
        "claude-sonnet-4-6",
      ),
      2,
    );
    assert.equal(state.headers["request-id"], undefined);
    assert.equal(
      state.headers["anthropic-ratelimit-unified-status"],
      undefined,
    );
    assert.equal(state.headers["x-ratelimit-remaining"], undefined);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Claude Code rotates past a key without premium-model (Fable) credits, no penalty", async () => {
  // key-1 has no Fable access → premium-model credits 429. It must be skipped
  // (not rate-limited, not failed), rotated past immediately, and stay fully
  // usable for base models afterwards; key-2 serves the request.
  const seenKeys: string[] = [];
  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization);
    seenKeys.push(auth);
    req.resume();
    req.on("end", () => {
      if (auth === "Bearer key-1") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "Usage credits are required for this model.",
              details: {
                error_code: "credits_required",
                has_chargeable_saved_payment_method: false,
              },
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", content: [], usage: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-modelcred-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc-modelcred",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 5_000,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(
      db,
      dir,
      "cc-modelcred",
      ["key-1", "key-2"],
    );
    const created = createModel(db, {
      alias: "fable",
      type: "anthropic",
      providers: [
        { providerId: "cc-modelcred", upstreamModel: "claude-fable-5" },
      ],
    });
    const logger = quietLogger();
    const warnings: string[] = [];
    let upstreamErrors = 0;
    logger.warn = (message: string) => warnings.push(message);
    logger.upstreamError = () => {
      upstreamErrors++;
    };
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      logger,
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    const started = Date.now();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "fable",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.deepEqual(seenKeys, ["Bearer key-1", "Bearer key-2"]);
    assert.ok(Date.now() - started < 1_000, "must not wait retryIntervalMs");
    // Not logged as an upstream error, not a normal attempt failure.
    assert.equal(upstreamErrors, 0);
    assert.equal(warnings.includes("provider_attempt_failed"), false);
    const health = new KeyHealthStore(db);
    // Both keys stay fully usable for base models - key-1 wasn't penalized…
    assert.equal(
      health.usableCount("cc-modelcred", healthKeys, "claude-opus-4-8"),
      2,
    );
    // …and its long-context credit proof was never touched (still unproven).
    assert.equal(
      health.isCreditProven("cc-modelcred", hashKey(healthKeys[0])),
      false,
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Claude Code fails a fully premium-credit-less provider over to the next hop cleanly", async () => {
  // Every key on the first provider lacks Fable credits → the provider fails
  // over to the fallback with NO key-health penalty; the fallback serves it.
  const modelCredBody = JSON.stringify({
    type: "error",
    error: {
      type: "rate_limit_error",
      message: "Usage credits are required for this model.",
      details: { error_code: "credits_required" },
    },
  });
  const primary = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(modelCredBody);
    });
  });
  let fallbackHit = false;
  const fallback = http.createServer((req, res) => {
    fallbackHit = true;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", content: [], usage: {} }));
    });
  });
  await new Promise<void>((r) => primary.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => fallback.listen(0, "127.0.0.1", r));
  const pPort = (primary.address() as AddressInfo).port;
  const fPort = (fallback.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-prem-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc-prem",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${pPort}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(
      db,
      dir,
      "cc-prem",
      ["key-1", "key-2"],
    );
    createProvider(db, {
      id: "fb",
      name: "Anthropic",
      baseUrl: `http://127.0.0.1:${fPort}`,
      apiKeys: ["fb-key"],
      catalogId: "anthropic",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const created = createModel(db, {
      alias: "fable",
      type: "anthropic",
      providers: [
        { providerId: "cc-prem", upstreamModel: "claude-fable-5" },
        { providerId: "fb", upstreamModel: "claude-fable-5" },
      ],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "fable",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.equal(fallbackHit, true);
    // The premium-less keys are NOT rate-limited/dead - still usable for base.
    assert.equal(
      new KeyHealthStore(db).usableCount(
        "cc-prem",
        healthKeys,
        "claude-opus-4-8",
      ),
      2,
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => primary.close(() => r()));
    await new Promise<void>((r) => fallback.close(() => r()));
  }
});

test("Claude Code bounds all-keys-without-credits retries without logging or cooldown", async () => {
  const seenKeys: string[] = [];
  const server = http.createServer((req, res) => {
    seenKeys.push(String(req.headers.authorization));
    req.resume();
    req.on("end", () => {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "60",
      });
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "rate_limit_error",
            message: "Usage credits are required for long context requests.",
          },
          request_id: "req-secret",
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-no-credits-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc-no-credits",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 5_000,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(
      db,
      dir,
      "cc-no-credits",
      ["key-1", "key-2"],
    );
    const created = createModel(db, {
      alias: "claude-sonnet",
      type: "anthropic",
      providers: [
        {
          providerId: "cc-no-credits",
          upstreamModel: "claude-sonnet-4-6",
        },
      ],
    });
    const logger = quietLogger();
    const warnings: string[] = [];
    let upstreamErrors = 0;
    logger.warn = (message: string) => warnings.push(message);
    logger.upstreamError = () => {
      upstreamErrors++;
    };
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      logger,
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    const started = Date.now();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "claude-sonnet",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    assert.equal(state.statusCode, 502);
    assert.deepEqual(seenKeys, ["Bearer key-1", "Bearer key-2"]);
    assert.ok(Date.now() - started < 1_000, "must not wait retryIntervalMs");
    assert.equal(upstreamErrors, 0);
    assert.equal(warnings.includes("provider_attempt_failed"), false);
    assert.equal(
      new KeyHealthStore(db).usableCount(
        "cc-no-credits",
        healthKeys,
        "claude-sonnet-4-6",
      ),
      2,
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("credit rotation marks the surviving key credit-proven and prefers it next time", async () => {
  // key-1 always lacks long-context credits; key-2 always serves. After the
  // first request rotates key-1 → key-2, key-2 is credit-proven, so the NEXT
  // request must pick key-2 first (no wasted rotation through key-1).
  const seenKeys: string[] = [];
  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization);
    seenKeys.push(auth);
    req.resume();
    req.on("end", () => {
      if (auth === "Bearer key-1") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "rate_limit_error",
              message: "Usage credits are required for long context requests.",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", content: [], usage: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-proven-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(db, dir, "cc", [
      "key-1",
      "key-2",
    ]);
    const created = createModel(db, {
      alias: "claude-sonnet",
      type: "anthropic",
      providers: [{ providerId: "cc", upstreamModel: "claude-sonnet-4-6" }],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const model = getModel(db, created.id)!;
    const body = {
      model: "claude-sonnet",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    };
    // Request 1: rotates key-1 (credit-less) → key-2 (serves).
    const r1 = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      r1.res as never,
      ctxFor(model, body, "/v1/messages"),
    );
    assert.equal(r1.state.statusCode || 200, 200);
    assert.deepEqual(seenKeys, ["Bearer key-1", "Bearer key-2"]);
    // key-2 is now credit-proven and persisted.
    assert.equal(
      new KeyHealthStore(db).isCreditProven("cc", hashKey(healthKeys[1])),
      true,
    );

    // Request 2: key-2 is preferred, so key-1 is never tried again.
    seenKeys.length = 0;
    const r2 = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      r2.res as never,
      ctxFor(model, body, "/v1/messages"),
    );
    assert.equal(r2.state.statusCode || 200, 200);
    assert.deepEqual(seenKeys, ["Bearer key-2"]);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("all-keys-credit-less fails over to the next provider with no key issues", async () => {
  // Provider 1 (claude-code): every key returns the long-context credits 429.
  // Provider 2 (anthropic): serves the request. The chain must fail provider 1
  // over CLEANLY - provider 1's keys stay fully usable (not a key fault).
  const p1Keys: string[] = [];
  const server1 = http.createServer((req, res) => {
    p1Keys.push(String(req.headers.authorization));
    req.resume();
    req.on("end", () => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "rate_limit_error",
            message: "Usage credits are required for long context requests.",
          },
        }),
      );
    });
  });
  let p2Served = false;
  const server2 = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      p2Served = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", content: [], usage: {} }));
    });
  });
  await new Promise<void>((r) => server1.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => server2.listen(0, "127.0.0.1", r));
  const port1 = (server1.address() as AddressInfo).port;
  const port2 = (server2.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-allcredless-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${port1}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 5_000,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(db, dir, "cc", [
      "key-1",
      "key-2",
    ]);
    createProvider(db, {
      id: "an",
      name: "Anthropic",
      baseUrl: `http://127.0.0.1:${port2}`,
      apiKeys: ["an-key"],
      catalogId: "anthropic",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const created = createModel(db, {
      alias: "claude-sonnet",
      type: "anthropic",
      providers: [
        { providerId: "cc", upstreamModel: "claude-sonnet-4-6" },
        { providerId: "an", upstreamModel: "claude-sonnet-4-6" },
      ],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    const started = Date.now();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "claude-sonnet",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    // Provider 2 served the client.
    assert.equal(state.statusCode || 200, 200);
    assert.ok(p2Served, "next provider must serve");
    // Provider 1 tried both keys once each, then failed over - no retry sleep.
    assert.deepEqual(p1Keys, ["Bearer key-1", "Bearer key-2"]);
    assert.ok(Date.now() - started < 1_000, "must not wait retryIntervalMs");
    // Provider 1's keys stay fully usable - the credits 429 is not a key fault.
    assert.equal(
      new KeyHealthStore(db).usableCount("cc", healthKeys, "claude-sonnet-4-6"),
      2,
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server1.close(() => r()));
    await new Promise<void>((r) => server2.close(() => r()));
  }
});

// A local Anthropic-ish upstream answering /v1/messages/count_tokens (with a
// configurable input-token count) and the real /v1/messages. Records which
// paths were hit so a gate test can assert the real request was (not) sent.
function countGateServer(inputTokens: number) {
  const seen = { countPath: false, messagesPath: false };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if ((req.url || "").includes("/count_tokens")) {
        seen.countPath = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: inputTokens }));
        return;
      }
      seen.messagesPath = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", content: [], usage: {} }));
    });
  });
  return { server, seen };
}

test("Sonnet 4.6 count_tokens gate skips claude-code when input exceeds the 200k window", async () => {
  // Provider 1 (claude-code) reports 250k tokens → over 200k, so it's skipped
  // WITHOUT sending the real request. Provider 2 serves the long context.
  const cc = countGateServer(250_000);
  const fb = countGateServer(250_000); // its count endpoint stays unused
  await new Promise<void>((r) => cc.server.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => fb.server.listen(0, "127.0.0.1", r));
  const ccPort = (cc.server.address() as AddressInfo).port;
  const fbPort = (fb.server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-countgate-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${ccPort}`,
      catalogId: "claude-code",
      endpoints: [WireKind.Messages],
      retryAttempts: 3, // prove a skip doesn't retry keys
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(db, dir, "cc", [
      "sk-ant-cc",
    ]);
    createProvider(db, {
      id: "fb",
      name: "Anthropic",
      baseUrl: `http://127.0.0.1:${fbPort}`,
      apiKeys: ["sk-ant-fb"],
      catalogId: "anthropic",
      endpoints: [WireKind.Messages],
      retryAttempts: 1,
    });
    const created = createModel(db, {
      alias: "sonnet",
      type: "anthropic",
      providers: [
        { providerId: "cc", upstreamModel: "claude-sonnet-4-6" },
        { providerId: "fb", upstreamModel: "claude-sonnet-4-6" },
      ],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const keyHealth = (engine as unknown as { keyHealth: KeyHealthStore })
      .keyHealth;
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "sonnet",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    // count ran on claude-code; the real request did NOT.
    assert.equal(cc.seen.countPath, true, "count_tokens must be called");
    assert.equal(
      cc.seen.messagesPath,
      false,
      "the real request must NOT be sent when over the window",
    );
    // Served by the fallback; claude-code key stays fully usable (no penalty).
    assert.equal(state.statusCode || 200, 200);
    assert.equal(fb.seen.messagesPath, true);
    assert.equal(
      keyHealth.usableCount("cc", healthKeys, "claude-sonnet-4-6"),
      1,
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => cc.server.close(() => r()));
    await new Promise<void>((r) => fb.server.close(() => r()));
  }
});

test("Sonnet 4.6 count_tokens gate proceeds when input is within the 200k window", async () => {
  const cc = countGateServer(100_000); // under 200k → proceed
  await new Promise<void>((r) => cc.server.listen(0, "127.0.0.1", r));
  const ccPort = (cc.server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-countgate2-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${ccPort}`,
      catalogId: "claude-code",
      endpoints: [WireKind.Messages],
      retryAttempts: 1,
    });
    const { crypto } = createClaudeCodeOAuthKeys(db, dir, "cc", ["sk-ant-cc"]);
    const created = createModel(db, {
      alias: "sonnet",
      type: "anthropic",
      providers: [{ providerId: "cc", upstreamModel: "claude-sonnet-4-6" }],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "sonnet",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    // Both the count AND the real request ran; the client got the 200.
    assert.equal(cc.seen.countPath, true);
    assert.equal(cc.seen.messagesPath, true);
    assert.equal(state.statusCode || 200, 200);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => cc.server.close(() => r()));
  }
});

test("count_tokens gate does not fire for a non-Sonnet-4-6 model (Opus 4.6 1M)", async () => {
  const cc = countGateServer(250_000); // would exceed IF it were checked
  await new Promise<void>((r) => cc.server.listen(0, "127.0.0.1", r));
  const ccPort = (cc.server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-countgate3-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc",
      name: "Claude Code",
      baseUrl: `http://127.0.0.1:${ccPort}`,
      catalogId: "claude-code",
      endpoints: [WireKind.Messages],
      retryAttempts: 1,
    });
    const { crypto } = createClaudeCodeOAuthKeys(db, dir, "cc", ["sk-ant-cc"]);
    const created = createModel(db, {
      alias: "opus",
      type: "anthropic",
      providers: [{ providerId: "cc", upstreamModel: "claude-opus-4-6" }],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(
        getModel(db, created.id)!,
        {
          model: "opus",
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
    );
    // Opus 4.6 1M is NOT gated - no pre-flight count, straight to the request.
    assert.equal(cc.seen.countPath, false);
    assert.equal(cc.seen.messagesPath, true);
    assert.equal(state.statusCode || 200, 200);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => cc.server.close(() => r()));
  }
});

test("Claude Code 7d_oi exhaustion cools a key for Fable without blocking Opus", async () => {
  let fableHits = 0;
  let opusHits = 0;
  const reset = Math.floor((Date.now() + 60_000) / 1000);
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const chunks: Buffer[] = [];
      // request body has already been consumed by resume(); route by a counter:
      // first hit is the Fable request, second is Opus.
      if (fableHits === 0) {
        fableHits++;
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "60",
          "anthropic-ratelimit-unified-status": "rate_limited",
          "anthropic-ratelimit-unified-5h-status": "allowed",
          "anthropic-ratelimit-unified-5h-utilization": "0.2",
          "anthropic-ratelimit-unified-7d-status": "allowed",
          "anthropic-ratelimit-unified-7d-utilization": "0.4",
          "anthropic-ratelimit-unified-7d_oi-status": "rejected",
          "anthropic-ratelimit-unified-7d_oi-utilization": "1",
          "anthropic-ratelimit-unified-7d_oi-reset": String(reset),
        });
        res.end(
          JSON.stringify({ error: { message: "Fable quota exhausted" } }),
        );
        void chunks;
        return;
      }
      opusHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ok", usage: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-scope-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc-scope",
      name: "cc-scope",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(
      db,
      dir,
      "cc-scope",
      ["key-1"],
    );
    const fable = createModel(db, {
      alias: "fable-client",
      type: "anthropic",
      providers: [{ providerId: "cc-scope", upstreamModel: "claude-fable-5" }],
    });
    const opus = createModel(db, {
      alias: "opus-client",
      type: "anthropic",
      providers: [{ providerId: "cc-scope", upstreamModel: "claude-opus-4-8" }],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );

    const fableRes = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      fableRes.res as never,
      ctxFor(getModel(db, fable.id)!, {
        model: "fable-client",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    // The only key's Fable class is now cooling down until 7d_oi resets - from
    // the Fable request's view the whole (single-provider) chain is temporarily
    // rate-limited, so it answers 503 + Retry-After (the reset), not a hard 502.
    assert.equal(fableRes.state.statusCode, 503);
    const fableRetryAfter = Number(fableRes.state.headers["Retry-After"]);
    assert.ok(
      fableRetryAfter >= 55 && fableRetryAfter <= 60,
      `Retry-After ${fableRetryAfter} not ~60`,
    );

    const health = new KeyHealthStore(db);
    assert.equal(
      health.usableCount("cc-scope", healthKeys, "claude-fable-5"),
      0,
    );
    assert.equal(
      health.usableCount("cc-scope", healthKeys, "claude-opus-4-8"),
      1,
    );

    const opusRes = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      opusRes.res as never,
      ctxFor(getModel(db, opus.id)!, {
        model: "opus-client",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(opusRes.state.statusCode || 200, 200);
    assert.equal(opusHits, 1);
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("base + Fable both exhausted: base cools on the 5h clock, Fable on 7d_oi", async () => {
  // The reported bug: a 429 that maxes BOTH the base 5h window (resets ~15m) and
  // the Fable 7d_oi window (resets ~3d) must NOT lock the key out of base models
  // for 3d. Base cools to the 5h reset; a SEPARATE Fable cooldown holds 7d_oi.
  const fiveHourReset = Math.floor((Date.now() + 900_000) / 1000); // ~15m
  const fableReset = Math.floor((Date.now() + 3 * 86_400_000) / 1000); // ~3d
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(429, {
        "content-type": "application/json",
        // NOTE: no `retry-after` - the old code fell back to the representative
        // unified reset (7d_oi, 3d) here, which is exactly the bug.
        "anthropic-ratelimit-unified-status": "rate_limited",
        "anthropic-ratelimit-unified-reset": String(fableReset),
        "anthropic-ratelimit-unified-5h-status": "rejected",
        "anthropic-ratelimit-unified-5h-utilization": "1",
        "anthropic-ratelimit-unified-5h-reset": String(fiveHourReset),
        "anthropic-ratelimit-unified-7d-status": "allowed_warning",
        "anthropic-ratelimit-unified-7d-utilization": "0.77",
        "anthropic-ratelimit-unified-7d_oi-status": "rejected",
        "anthropic-ratelimit-unified-7d_oi-utilization": "1",
        "anthropic-ratelimit-unified-7d_oi-reset": String(fableReset),
      });
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-cc-dual-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "cc-dual",
      name: "cc-dual",
      baseUrl: `http://127.0.0.1:${port}`,
      catalogId: "claude-code",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const { crypto, healthKeys } = createClaudeCodeOAuthKeys(
      db,
      dir,
      "cc-dual",
      ["key-1"],
    );
    const opus = createModel(db, {
      alias: "opus-client",
      type: "anthropic",
      providers: [{ providerId: "cc-dual", upstreamModel: "claude-opus-4-8" }],
    });
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    // Drive an OPUS (base) request that trips the dual-exhaustion 429.
    const opusRes = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      opusRes.res as never,
      ctxFor(getModel(db, opus.id)!, {
        model: "opus-client",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    const health = new KeyHealthStore(db);
    // Base (Opus) is cooling only to the 5h reset - NOT the 3d 7d_oi reset.
    const opusReadyAt = health.nextReadyAt(
      "cc-dual",
      healthKeys,
      "claude-opus-4-8",
    )!;
    assert.ok(
      opusReadyAt !== null &&
        Math.abs(opusReadyAt - fiveHourReset * 1000) < 5_000,
      `Opus readyAt ${opusReadyAt} not ~5h reset ${fiveHourReset * 1000}`,
    );
    // Fable is cooling to the long 7d_oi reset (a separate, layered cooldown).
    const fableReadyAt = health.nextReadyAt(
      "cc-dual",
      healthKeys,
      "claude-fable-5",
    )!;
    assert.ok(
      fableReadyAt !== null &&
        Math.abs(fableReadyAt - fableReset * 1000) < 5_000,
      `Fable readyAt ${fableReadyAt} not ~3d reset ${fableReset * 1000}`,
    );
    // Concretely: Fable stays blocked far longer than base.
    assert.ok(
      fableReadyAt - opusReadyAt > 86_400_000,
      "Fable must stay cooled at least a day longer than base",
    );
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("forward() falls over to the next provider once every enabled key on the first is rate-limited", async () => {
  let aliveHit = false;
  const server = http.createServer((req, res) => {
    aliveHit = true;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "limited",
      name: "limited",
      baseUrl: "http://127.0.0.1:1",
      apiKeys: ["limited-1", "limited-2"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    createProvider(db, {
      id: "alive",
      name: "alive",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["good"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const h = new KeyHealthStore(db);
    h.markRateLimited("limited", credHash("limited-1"), 60_000, 429, "limited");
    h.markRateLimited("limited", credHash("limited-2"), 60_000, 429, "limited");
    const m = createModel(db, {
      alias: "test-model",
      providers: [
        { providerId: "limited", upstreamModel: "up-1" },
        { providerId: "alive", upstreamModel: "up-1" },
      ],
    });
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(getModel(db, m.id)!, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode || 200, 200);
    assert.ok(
      aliveHit,
      "the second provider must serve while first is cooling down",
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("forward() reuses the same key across repeat requests for a model (sticky) instead of round-robining every time", async () => {
  const seenKeys: string[] = [];
  const server = http.createServer((req, res) => {
    seenKeys.push(String(req.headers["authorization"]));
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k1", "k2", "k3"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
      retryIntervalMs: 1,
    });
    const m = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    for (let i = 0; i < 5; i++) {
      const { res } = mockRes();
      await engine.forward(
        { method: "POST", headers: {} } as never,
        res as never,
        ctxFor(model, {
          model: "test-model",
          messages: [{ role: "user", content: "hi" }],
        }),
      );
    }
    // Every request after the first proves the same key (sticky), instead of
    // round-robining k1/k2/k3 across requests.
    assert.equal(seenKeys.length, 5);
    assert.equal(
      new Set(seenKeys).size,
      1,
      `expected one key reused for every request, got: ${seenKeys.join(", ")}`,
    );
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("fully rate-limited chain answers 503 + Retry-After (soonest key recovery)", async () => {
  const db = openDatabase(":memory:");
  try {
    const model = seededModel(db); // provider "p", key "k1"
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const keyHealth = (engine as unknown as { keyHealth: KeyHealthStore })
      .keyHealth;
    // The provider's only key is cooling down → no usable key. No network call
    // happens (the pre-attempt guard fires), so this is deterministic.
    keyHealth.markRateLimited("p", hashKey("k1"), 60_000);
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode, 503);
    const retryAfter = Number(state.headers["Retry-After"]);
    // ceil(60s) - allow a little slop for test execution time.
    assert.ok(
      retryAfter >= 55 && retryAfter <= 60,
      `Retry-After ${retryAfter} not ~60`,
    );
    const body = state.body as { error?: { type?: string } };
    assert.equal(body.error?.type, "rate_limited");
    // The final log row carries the 503 and is flagged as a transient throttle
    // (marker-tagged error) with a future retry epoch - not a hard error.
    const row = listRequestLogs(db)[0]!;
    assert.equal(row.status, 503);
    assert.equal(row.throttled, true);
    assert.ok(
      row.retryAt && row.retryAt > Date.now(),
      "retryAt is in the future",
    );
  } finally {
    closeDatabase(db);
  }
});

test("chain exhausted by auth-failed (not rate-limited) keys still answers 502", async () => {
  const db = openDatabase(":memory:");
  try {
    const model = seededModel(db);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const keyHealth = (engine as unknown as { keyHealth: KeyHealthStore })
      .keyHealth;
    // Dead key (no recovery time) → not a transient rate-limit → plain 502.
    keyHealth.markAuthFailed("p", hashKey("k1"), 401, "bad key");
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    assert.equal(state.statusCode, 502);
    assert.equal(state.headers["Retry-After"], undefined);
  } finally {
    closeDatabase(db);
  }
});

test("debug capture logs the upstream-converted body, not the raw client body", async () => {
  // A Messages-shaped client request routed to an OpenAI (Chat) provider: the
  // debug_request must reflect what the provider actually received (Chat shape:
  // system folded into a leading system message, upstream model id stamped),
  // not the client's original Messages shape (top-level `system`).
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          usage: { prompt_tokens: 3, completion_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "up",
      name: "up",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["k-secret"],
      catalogId: "openai",
      authScheme: "bearer",
      retryAttempts: 1,
    });
    const created = createModel(db, {
      alias: "test-model",
      providers: [{ providerId: "up", upstreamModel: "up-1" }],
    });
    const model = getModel(db, created.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res } = mockRes();
    // debug on, and a Messages client body (top-level system + user turn).
    const ctx: ForwardContext = {
      ...ctxFor(
        model,
        {
          model: "test-model",
          system: "you are helpful",
          messages: [{ role: "user", content: "hi" }],
        },
        "/v1/messages",
      ),
      debug: true,
    };
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctx,
    );

    const logId = listRequestLogs(db)[0]!.id;
    const detail = getRequestLogDetail(db, logId)!;
    const captured = JSON.parse(detail.request!) as {
      model?: string;
      system?: unknown;
      messages?: Array<{ role?: string }>;
    };
    // Converted Chat shape: upstream model id stamped, `system` folded into a
    // leading system message (so no top-level system), NOT the raw Messages body.
    assert.equal(captured.model, "up-1");
    assert.equal(captured.system, undefined);
    assert.equal(captured.messages?.[0]?.role, "system");
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Codex managed account reaches the backend with the pinned CLI identity", async () => {
  // The fake upstream records what a REAL forwarded request looks like: path,
  // bearer, chatgpt-account-id, originator/version/user-agent, and the
  // store:false + instructions body normalization.
  const captured: {
    path?: string;
    auth?: string;
    accountId?: string;
    originator?: string;
    version?: string;
    userAgent?: string;
    body?: Record<string, unknown>;
  } = {};
  let upstreamResponses = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      captured.path = req.url;
      captured.auth = req.headers["authorization"] as string;
      captured.accountId = req.headers["chatgpt-account-id"] as string;
      captured.originator = req.headers["originator"] as string;
      captured.version = req.headers["version"] as string;
      captured.userAgent = req.headers["user-agent"] as string;
      try {
        captured.body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        captured.body = undefined;
      }
      upstreamResponses++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "resp-1",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "hi there" }],
            },
          ],
          usage: { input_tokens: 3, output_tokens: 5 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-codex-"));
  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "codex-up",
      name: "OpenAI Codex",
      baseUrl: `http://127.0.0.1:${port}`,
      basePath: "/backend-api/codex",
      modelsPath: "/models",
      endpoints: [WireKind.Responses, WireKind.Chat],
      authScheme: "bearer",
      catalogId: "openai-codex",
      retryAttempts: 1,
    });
    // A synthetic stored OAuth credential - exactly one row, encrypted.
    const crypto = new ProviderAuthCrypto(db, dir);
    const oauth = createProviderOAuth(db, crypto, "codex-up", {
      integrationId: "codex",
      secrets: { accessToken: "synthetic-codex-bearer" },
      expiresAt: Date.now() + 60 * 60_000,
      account: { accountId: "acct-e2e", email: "e2e@example.com" },
    });
    void oauth;
    const m = createModel(db, {
      alias: "codex-model",
      providers: [{ providerId: "codex-up", upstreamModel: "gpt-5-codex" }],
    });
    const model = getModel(db, m.id)!;

    // Real credential service so resolveManaged decrypts + serves the token
    // and its account metadata (integration lookup hits the real registry).
    const providerCredentials = new RealProviderCredentialService(db, crypto);
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
      providerCredentials,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "codex-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    assert.equal(state.statusCode || 200, 200);
    assert.equal(upstreamResponses, 1);
    assert.equal(captured.path, "/backend-api/codex/responses");
    assert.equal(captured.auth, "Bearer synthetic-codex-bearer");
    assert.equal(captured.accountId, "acct-e2e");
    assert.equal(captured.originator, CODEX_ORIGINATOR);
    assert.equal(captured.version, CODEX_CLIENT_VERSION);
    assert.equal(captured.userAgent, codexUserAgent());
    assert.equal(captured.body?.store, false);
    assert.equal(typeof captured.body?.instructions, "string");
  } finally {
    closeDatabase(db);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("headerless Codex Responses SSE converts to Chat stream and captures usage/debug", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const frames = [
        {
          type: "response.created",
          response: {
            id: "resp_headerless_stream",
            model: "gpt-5-codex",
            created_at: 100,
          },
        },
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: "headerless stream",
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "function_call",
            output_index: 1,
            name: "search",
            arguments: '{"q":"x"}',
          },
        },
        {
          type: "response.completed",
          response: {
            id: "resp_headerless_stream",
            object: "response",
            status: "completed",
            model: "gpt-5-codex",
            output: [
              {
                type: "function_call",
                output_index: 1,
                name: "search",
                arguments: '{"q":"x"}',
              },
            ],
            usage: { input_tokens: 11, output_tokens: 4 },
          },
        },
      ];
      res.writeHead(200);
      const [terminal, ...preceding] = frames.slice().reverse();
      res.end(
        `${preceding
          .reverse()
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join("")}data: ${JSON.stringify(terminal)}`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    const { engine, model } = codexEngineForServer(db, port);
    const { res, state } = streamRes();
    const finished = new Promise<void>((resolve) =>
      res.once("finish", resolve),
    );
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      {
        ...ctxFor(model, {
          model: "codex-model",
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        }),
        isStream: true,
        debug: true,
      },
    );
    await finished;

    assert.equal(state.statusCode, 200);
    assert.equal(state.headers["content-type"], "text/event-stream");
    assert.match(state.text, /"content":"headerless stream"/);
    assert.match(state.text, /data: \[DONE\]/);
    const logs = listRequestLogs(db);
    assert.equal(logs.length, 1);
    const log = logs[0]!;
    assert.equal(log.inputTokens, 11);
    assert.equal(log.outputTokens, 4);
    const detail = getRequestLogDetail(db, log.id)!;
    assert.deepEqual(JSON.parse(detail.response!), {
      text: "headerless stream",
      toolCalls: [{ name: "search", arguments: '{"q":"x"}' }],
      stopReason: "tool_calls",
    });
  } finally {
    closeDatabase(db);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("headerless Codex Responses SSE buffers and converts for a non-stream Chat client", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const frames = [
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: "headerless buffered",
        },
        {
          type: "response.completed",
          response: {
            id: "resp_headerless_buffered",
            object: "response",
            status: "completed",
            model: "gpt-5-codex",
            output: [],
            usage: { input_tokens: 7, output_tokens: 3 },
          },
        },
      ];
      res.writeHead(200);
      res.end(
        frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    const { engine, model } = codexEngineForServer(db, port);
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "codex-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    assert.equal(state.statusCode, 200);
    assert.equal(state.headers["content-type"], "application/json");
    const body = state.body as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    assert.equal(body.choices?.[0]?.message?.content, "headerless buffered");
    assert.equal(body.usage?.prompt_tokens, 7);
    assert.equal(body.usage?.completion_tokens, 3);
    assert.equal(listRequestLogs(db)[0]?.inputTokens, 7);
    assert.equal(listRequestLogs(db)[0]?.outputTokens, 3);
  } finally {
    closeDatabase(db);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// --- OpenCode Zen free-tier refusal accounting -----------------------------

// A Zen free-tier refusal (`403 FreeTierError`) refuses the REQUEST, not the
// credential: the anonymous `public` key is still fine. It must therefore be
// forwarded to the client verbatim, without spending a retry and without
// feeding key health (markAuthFailed / disableDeadKey) - otherwise a single
// unattributable request would disable the provider's only key.
test("a Zen free-tier refusal is forwarded verbatim and never poisons the key", async () => {
  const FREE_TIER_BODY = JSON.stringify({
    type: "error",
    error: {
      type: "FreeTierError",
      message:
        "Error from provider (Console): OpenCode's free tier can only be used from within OpenCode",
    },
  });
  let attempts = 0;
  let seenBody: Record<string, unknown> | undefined;
  const server = http.createServer((req, res) => {
    attempts++;
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      try {
        seenBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        seenBody = undefined;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(FREE_TIER_BODY);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  const db = openDatabase(":memory:");
  try {
    createProvider(db, {
      id: "zen",
      name: "zen",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeys: ["public"],
      catalogId: "opencode",
      authScheme: "bearer",
      // More than one attempt, so a spurious retry would show up as attempts>1.
      retryAttempts: 3,
    });
    const m = createModel(db, {
      alias: "zen-free",
      providers: [{ providerId: "zen", upstreamModel: "mimo-v2.5-free" }],
    });
    const model = getModel(db, m.id)!;
    const engine = new ForwardingEngine(
      db,
      quietLogger(),
      new ThinkingConverter(),
      0,
    );
    const { res, state } = mockRes();
    await engine.forward(
      { method: "POST", headers: {} } as never,
      res as never,
      ctxFor(model, {
        model: "zen-free",
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    // The upstream verdict reaches the client verbatim.
    assert.equal(state.statusCode, 403);
    assert.equal(JSON.stringify(state.body), FREE_TIER_BODY);
    // No retry: an identical retry gets an identical verdict.
    assert.equal(attempts, 1);
    // The anonymous key survives with no health penalty recorded.
    const keys = listProviderKeys(db, "zen");
    assert.equal(keys.length, 1);
    assert.equal(keys[0].enabled, true);
    const health = db
      .prepare(
        "SELECT COUNT(*) AS n FROM provider_key_health WHERE provider_id = 'zen'",
      )
      .get() as { n: number };
    assert.equal(health.n, 0);
    // The outbound request still carried the whole free-tier contract.
    assert.equal(seenBody?.stream, true);
    assert.ok(Array.isArray(seenBody?.tools) && seenBody.tools.length > 0);
  } finally {
    closeDatabase(db);
    await new Promise<void>((r) => server.close(() => r()));
  }
});
