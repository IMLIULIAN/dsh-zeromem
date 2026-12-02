import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import plugin, { apply } from "../lib/index.mjs";
import { CONFIG_SCHEMA_REV } from "../lib/config.mjs";
import { TRIVIAL_ACK_WORDS, createZeroMemHooks, stripInjectedMemory } from "../lib/hooks.mjs";
import { sha256Text } from "../lib/store.mjs";
import { createRequestGuard, mountWebServer } from "../lib/web.mjs";

function createMockCordisHost() {
  const events = new Map();
  const tools = new Map();
  const routes = new Map();
  const indexTappers = [];
  const cleanups = [];

  const root = {
    on(eventName, fn) {
      if (!events.has(eventName)) events.set(eventName, []);
      events.get(eventName).push(fn);
      return () => {
        const arr = events.get(eventName) || [];
        const i = arr.indexOf(fn);
        if (i !== -1) arr.splice(i, 1);
      };
    },
    inject(deps, cb) {
      const subCtx = {
        on: root.on,
        effect: root.effect,
        get(key) {
          if (key === "connection") return { trustedHosts: [], requestRejection: () => null };
          return undefined;
        },
        tools: {
          register(spec) {
            tools.set(spec.name, spec);
            return () => tools.delete(spec.name);
          },
        },
        webServer: {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
          tapIndex(fn) {
            indexTappers.push(fn);
            return () => {
              const i = indexTappers.indexOf(fn);
              if (i !== -1) indexTappers.splice(i, 1);
            };
          },
        },
      };
      cb(subCtx);
    },
    effect(fn) {
      cleanups.push(fn);
    },
  };

  async function invokeRoute(routePath, { method = "GET", headers = {}, body = null } = {}) {
    const basePath = routePath.split("?")[0];
    const route = routes.get(basePath);
    assert.ok(route, `Route ${basePath} not registered`);
    const req = new EventEmitter();
    req.method = method;
    req.url = routePath;
    req.headers = { host: "127.0.0.1:8787", ...headers };

    let statusCode = 0;
    let resHeaders = {};
    const resChunks = [];
    const res = {
      writeHead(code, hdrs) {
        statusCode = code;
        resHeaders = hdrs || {};
      },
      write(chunk) {
        if (chunk) resChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      },
      end(chunk) {
        if (chunk) resChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      },
    };

    const done = route.handler(req, res);
    if (body !== null && body !== undefined) {
      req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8"));
    }
    req.emit("end");
    await done;
    const rawBuffer = Buffer.concat(resChunks);
    return { statusCode, headers: resHeaders, body: rawBuffer.toString("utf8"), buffer: rawBuffer };
  }

  return { root, events, tools, routes, indexTappers, invokeRoute };
}

test("Cordis plugin mounts tools, hooks, Desktop index-inject, Web routes, and security fence", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeromem_dsh_"));
  const prevCfgEnv = process.env.ZEROMEM_DSH_CONFIG;
  process.env.ZEROMEM_DSH_CONFIG = path.join(dir, "dsh-zeromem.json");

  try {
    assert.equal(plugin.name, "zeromem");
    const host = createMockCordisHost();
    apply(host.root, {
      dbPath: path.join(dir, "memory.db"),
      ollamaUrl: "http://127.0.0.1:1", // intentionally offline to verify fail-open
    });

    // 1. Desktop Electron structured inline injection registered synchronously
    const injectTable = [];
    for (const fn of host.events.get("webserver/index-inject") || []) fn(injectTable);
    assert.equal(injectTable.length, 1);
    assert.equal(injectTable[0].kind, "script");
    assert.ok(injectTable[0].text.includes("/dsh-zeromem/panel.js"));

    // 2. Web tapIndex injects script tag idempotently
    assert.equal(host.indexTappers.length, 1);
    const html1 = host.indexTappers[0]("<html><body><div id='app'></div></body></html>");
    assert.ok(html1.includes('<script defer src="/dsh-zeromem/panel.js"></script>'));
    assert.equal(host.indexTappers[0](html1), html1);

    // 3. All 5 native DSH tools registered with lossless JSON output
    for (const tName of ["zeromem_recall", "zeromem_remember", "zeromem_stats", "zeromem_evict", "zeromem_restore"]) {
      assert.ok(host.tools.has(tName), `Missing tool ${tName}`);
    }
    const statsRes = await host.tools.get("zeromem_stats").execute({});
    assert.equal(statsRes.ok, true);
    assert.equal(statsRes.facts, 0);
    // Strict lossless JSON check (no undefined values)
    assert.equal(JSON.stringify(statsRes).includes("undefined"), false);

    // Offline remember fails gracefully (never throws into host)
    const offlineRem = await host.tools.get("zeromem_remember").execute({ content: "test offline graceful" });
    assert.equal(offlineRem.ok, false);
    assert.ok(offlineRem.error.includes("写入失败"));

    // 4. Web route security fence rejects spoofed Host & cross-site requests
    const badHost = await host.invokeRoute("/dsh-zeromem/api/status?quick=1", {
      headers: { host: "evil.example.com" },
    });
    assert.equal(badHost.statusCode, 403);

    const crossSite = await host.invokeRoute("/dsh-zeromem/api/config", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
      body: { provider: "openai-compatible" },
    });
    assert.equal(crossSite.statusCode, 403);

    // 5. Legitimate Web API: panel.js, config switch Local <-> API, status, memories
    const panelRes = await host.invokeRoute("/dsh-zeromem/panel.js");
    assert.equal(panelRes.statusCode, 200);
    assert.ok(panelRes.body.includes("__DSH_ZEROMEM_LOADED__"));
    assert.ok(String(panelRes.headers.ETag || "").startsWith('"zm-'));

    const cfgPost = await host.invokeRoute("/dsh-zeromem/api/config", {
      method: "POST",
      body: {
        provider: "openai-compatible",
        apiBaseUrl: "https://api.deepseek.com/v1",
        apiModel: "deepseek-chat",
        customApiBaseUrl: "https://custom.gateway.example/v1",
        customApiModel: "my-custom-model",
        apiKey: "sk-my-api-secret-key-000111222",
        autoUpdateCheck: false,
      },
    });
    assert.equal(cfgPost.statusCode, 200);
    const cfgBody = JSON.parse(cfgPost.body);
    assert.equal(cfgBody.config.provider, "openai-compatible");
    assert.equal(cfgBody.config.apiKeySet, true);
    assert.equal(cfgBody.config.autoUpdateCheck, false);
    assert.equal(cfgBody.config.customApiBaseUrl, "https://custom.gateway.example/v1");
    assert.equal(cfgBody.config.customApiModel, "my-custom-model");
    assert.ok(cfgBody.config.presets.some((p) => p.id === "custom" && p.label === "自定义 API"));
    assert.equal(cfgPost.body.includes("sk-my-api-secret-key"), false);
    const persistedCfg = JSON.parse(fs.readFileSync(process.env.ZEROMEM_DSH_CONFIG, "utf8"));
    assert.equal(persistedCfg.configRev, CONFIG_SCHEMA_REV);
    assert.ok(TRIVIAL_ACK_WORDS.length >= 16);

    // 6. Seed a fact and verify pre-step auto-recall injection + anti-loop stripping
    const { SQLiteMemoryStore } = await import("../lib/store.mjs");
    const store = new SQLiteMemoryStore(path.join(dir, "memory.db"));
    store.saveDocumentAndFacts({
      docId: "doc-hook1",
      namespace: "project:demo-app",
      contentSha256: sha256Text("hook-seed"),
      mentionedAt: "2026-11-23T00:00:00Z",
      createdAt: "2026-11-23T00:00:00Z",
      segments: [{ id: "s0", path: ["note", "0"], role: null, text: "部署端口固定使用 7788。" }],
      facts: [
        {
          text: "demo-app 部署端口固定使用 7788。",
          type: "world",
          entities: ["demo-app", "7788"],
          evidence: ["s0"],
          action: "pass",
        },
      ],
    });

    const preStepHandlers = host.events.get("agent/pre-step") || [];
    assert.equal(preStepHandlers.length, 1);
    const fakeAgent = { session: { header: { id: "sess-1", cwd: "/tmp/demo-app", origin: "user" } } };
    const decision = await preStepHandlers[0](
      { agent: fakeAgent, signal: { aborted: false } },
      async () => ({
        kind: "enter",
        startsRequestSeries: true,
        messages: [
          {
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: "部署端口是多少？" }],
          },
        ],
      })
    );
    assert.equal(decision.messages.length, 2);
    assert.equal(decision.startsRequestSeries, true);
    assert.equal(decision.messages[1].source.kind, "plugin:zeromem");
    const injectedText = decision.messages[1].content[0].text;
    assert.ok(injectedText.includes("7788"));
    assert.equal(stripInjectedMemory(`hello\n${injectedText}\nworld`), "hello\n\nworld");

    // 7. Web memories & soft-evict -> recycle bin -> restore roundtrip
    const memList = JSON.parse((await host.invokeRoute("/dsh-zeromem/api/memories?q=7788")).body);
    assert.equal(memList.count, 1);
    const fid = memList.items[0].fact_id;

    const evRes = JSON.parse(
      (
        await host.invokeRoute("/dsh-zeromem/api/evict", {
          method: "POST",
          body: { fact_id: fid, reason: "test-web-evict", force: true },
        })
      ).body
    );
    assert.equal(evRes.result.moved_facts, 1);

    const recList = JSON.parse((await host.invokeRoute("/dsh-zeromem/api/evicted")).body);
    assert.equal(recList.batches.length, 1);

    const restRes = JSON.parse(
      (
        await host.invokeRoute("/dsh-zeromem/api/restore", {
          method: "POST",
          body: { batch_id: evRes.result.batch_id },
        })
      ).body
    );
    assert.equal(restRes.result.restored_facts, 1);

    // 8. Default light theme, frosted glass config, processing activity snapshot & background upload guard
    const statusPayload = JSON.parse((await host.invokeRoute("/dsh-zeromem/api/status?quick=1")).body);
    assert.equal(statusPayload.config.uiTheme, "light");
    assert.equal(statusPayload.config.uiGlassBlur, 30);
    assert.equal(statusPayload.config.uiGlassTint, 60);
    assert.equal(statusPayload.config.uiHasBackground, false);
    assert.equal(statusPayload.config.autoUpdateCheck, false);
    assert.equal(statusPayload.runtime.autoRecalls, 1);
    assert.equal(statusPayload.runtime.lastRecallHits, 1);
    assert.ok(statusPayload.runtime.lastRecallAt);
    assert.equal(typeof statusPayload.activity.busy, "boolean");
    assert.equal(statusPayload.setup.active, false);
    assert.ok(panelRes.body.includes("zmAutoRecallChip"));
    assert.ok(panelRes.body.includes("zmAutoRememberChip"));
    assert.ok(panelRes.body.includes("zmAutoErrChip"));
    assert.ok(panelRes.body.includes("renderRuntimeBar"));

    const setupGet = await host.invokeRoute("/dsh-zeromem/api/local-setup");
    assert.equal(setupGet.statusCode, 200);
    const setupJson = JSON.parse(setupGet.body);
    assert.equal(setupJson.ok, true);
    assert.ok(Array.isArray(setupJson.recommended_models) && setupJson.recommended_models.length >= 2);
    assert.ok(setupJson.install_guide?.downloadUrl?.startsWith("https://ollama.com/"));

    const bgEmpty = await host.invokeRoute("/dsh-zeromem/api/background");
    assert.equal(bgEmpty.statusCode, 204);

    // Reject SVG / non-image spoofing (XSS prevention)
    const svgSpoof = await host.invokeRoute("/dsh-zeromem/api/background", {
      method: "POST",
      body: {
        dataUrl: `data:image/png;base64,${Buffer.from("<svg onload=alert(1)></svg>", "utf8").toString("base64")}`,
      },
    });
    assert.equal(svgSpoof.statusCode, 400);

    // Upload valid 1x1 PNG -> verify persistence, nosniff header & cleanup
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64"
    );
    const bgPost = await host.invokeRoute("/dsh-zeromem/api/background", {
      method: "POST",
      body: { dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}` },
    });
    assert.equal(bgPost.statusCode, 200);
    const bgPostJson = JSON.parse(bgPost.body);
    assert.equal(bgPostJson.config.uiHasBackground, true);
    assert.ok(bgPostJson.config.uiBackgroundUrl.startsWith("/dsh-zeromem/api/background?v="));

    const bgGet = await host.invokeRoute("/dsh-zeromem/api/background");
    assert.equal(bgGet.statusCode, 200);
    assert.equal(bgGet.headers["Content-Type"], "image/png");
    assert.equal(bgGet.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(Buffer.compare(bgGet.buffer, pngBytes), 0);

    const bgDel = await host.invokeRoute("/dsh-zeromem/api/background", { method: "DELETE" });
    assert.equal(bgDel.statusCode, 200);
    assert.equal(JSON.parse(bgDel.body).config.uiHasBackground, false);
    assert.equal((await host.invokeRoute("/dsh-zeromem/api/background")).statusCode, 204);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.ZEROMEM_DSH_CONFIG;
    else process.env.ZEROMEM_DSH_CONFIG = prevCfgEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("anti-upgrade manifest contract: broad engines.dsh, zero runtime/DSH lockstep deps, valid bundle patch", () => {
  const pkgPath = path.resolve("package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

  // 1. Broad non-upper-bounded engines.dsh accepted by both dsh-app-boot and dshmarket
  assert.equal(typeof pkg.engines?.dsh, "string");
  assert.equal(pkg.engines.dsh, ">=0.1.0-0");
  assert.equal(/[<>]=?\s*\d|[\^~]/.test(pkg.engines.dsh.replace(/^>=/, "")), false);
  assert.ok(typeof pkg.engines?.node === "string" && pkg.engines.node.length > 0);

  // 2. Zero third-party runtime dependencies & zero @deepseek-ai/* lockstep dependencies/peers
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  assert.equal(Object.keys(pkg.optionalDependencies || {}).length, 0);
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"]) {
    const deps = pkg[field] || {};
    for (const depName of Object.keys(deps)) {
      assert.equal(
        depName.startsWith("@deepseek-ai/"),
        false,
        `Unexpected lockstep host dependency ${depName} in ${field}`
      );
    }
  }

  // 3. Zero install lifecycle scripts (pnpm >= 10 allowBuilds safe)
  for (const scriptName of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.equal(pkg.scripts?.[scriptName], undefined, `Unexpected install script ${scriptName}`);
  }

  // 4. Valid DSH bundle patch, normalized bin path (npm 11 clean), and license/attribution invariants
  assert.equal(pkg.dsh?.bundle?.patch, "./cordis.patch.yml");
  const patchText = fs.readFileSync(path.resolve("cordis.patch.yml"), "utf8");
  assert.ok(patchText.includes("id: zeromem"));
  assert.ok(patchText.includes('name: "@imliulian/dsh-zeromem"'));

  assert.equal(pkg.bin?.["dsh-zeromem"], "bin/dsh-zeromem.mjs");
  assert.equal(pkg.bin["dsh-zeromem"].startsWith("./"), false);
  assert.ok(fs.existsSync(path.resolve(pkg.bin["dsh-zeromem"])));

  assert.equal(pkg.license, "AGPL-3.0-only");
  assert.ok(String(pkg.author || "").includes("IMLIULIAN"));
});

test("dual-generation DSH WebServer auth compatibility (0.2.2-rc.5 requestRejection vs 0.2.3+ peer & admit)", async () => {
  function runGuard(guard, { host = "127.0.0.1:8787", headers = {}, peer = undefined } = {}) {
    const req = { headers: { host, ...headers } };
    let statusCode = 0;
    let body = "";
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        body = chunk ? String(chunk) : "";
      },
    };
    const rejected = guard(req, res, peer);
    return { rejected, statusCode, body };
  }

  // A. Route registration declares auth: "required" and forwards 3rd arg `peer`
  const registeredRoutes = new Map();
  const fakeEngine = {
    stats: () => ({ documents: 0, segments: 0, facts: 0, revised_facts: 0, supersessions: 0, evicted_records: 0, namespaces: [] }),
    getPublicConfig: () => ({ provider: "ollama", ollamaModel: "qwen3.5:4b-memory-v2" }),
    runtimeMetrics: {},
  };
  let admitCallCount = 0;
  const v023Ctx = {
    get(key) {
      if (key === "connection") {
        // DSH >= 0.2.3-alpha.1: requestRejection removed, admit(req) present
        return {
          trustedHosts: ["harness.internal:8443"],
          admit(req) {
            admitCallCount += 1;
            if (req.headers.cookie === "dsh-auth-v2=ok") {
              return { peer: { principal: { kind: "owner" }, disposed: false } };
            }
            return { rejection: 401 };
          },
        };
      }
      if (key === "webServer") return { host: "192.168.1.50" };
      return undefined;
    },
    webServer: {
      host: "192.168.1.50",
      register(route) {
        registeredRoutes.set(route.path, route);
        return () => registeredRoutes.delete(route.path);
      },
      tapIndex() {
        return () => {};
      },
    },
  };
  mountWebServer(v023Ctx, fakeEngine);
  const statusRoute = registeredRoutes.get("/dsh-zeromem/api/status");
  assert.ok(statusRoute);
  assert.equal(statusRoute.auth, "required");

  async function callRegistered(route, { headers = {}, peer = undefined } = {}) {
    const req = new EventEmitter();
    req.method = "GET";
    req.url = `${route.path}?quick=1`;
    req.headers = { host: "127.0.0.1:8787", ...headers };
    let statusCode = 0;
    const chunks = [];
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.from(String(chunk), "utf8"));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(String(chunk), "utf8"));
      },
    };
    await route.handler(req, res, peer);
    return { statusCode, body: Buffer.concat(chunks).toString("utf8") };
  }

  // A1. DSH >= 0.2.3-alpha.1 with admitted live peer passed as 3rd arg: passes without calling admit() again
  admitCallCount = 0;
  const withLivePeer = await callRegistered(statusRoute, {
    peer: { principal: { kind: "owner" }, disposed: false },
  });
  assert.equal(withLivePeer.statusCode, 200);
  assert.equal(admitCallCount, 0);

  // A2. Disposed peer fails closed (401)
  const withDisposedPeer = await callRegistered(statusRoute, {
    peer: { principal: { kind: "owner" }, disposed: true },
  });
  assert.equal(withDisposedPeer.statusCode, 401);

  // A3. Even with a live peer, spoofed Host / cross-site still blocked by Layer 1 (403)
  const spoofedWithPeer = await callRegistered(statusRoute, {
    headers: { host: "evil.example.com" },
    peer: { principal: { kind: "owner" }, disposed: false },
  });
  assert.equal(spoofedWithPeer.statusCode, 403);

  // A4. DSH >= 0.2.3-alpha.1 without requestRejection and no 3rd arg: falls back to conn.admit(req)
  const admitRejected = await callRegistered(statusRoute, { headers: {} });
  assert.equal(admitRejected.statusCode, 401);
  assert.equal(admitCallCount, 1);

  const admitAccepted = await callRegistered(statusRoute, {
    headers: { cookie: "dsh-auth-v2=ok" },
  });
  assert.equal(admitAccepted.statusCode, 200);
  assert.equal(admitCallCount, 2);

  // A5. Bind IP authority (webServer.host) and explicit trustedHosts accepted; wildcard bind never trusted
  const bindHostOk = await callRegistered(statusRoute, {
    headers: { host: "192.168.1.50:3080" },
    peer: { principal: { kind: "owner" } },
  });
  assert.equal(bindHostOk.statusCode, 200);

  const trustedHostOk = await callRegistered(statusRoute, {
    headers: { host: "harness.internal:8443" },
    peer: { principal: { kind: "owner" } },
  });
  assert.equal(trustedHostOk.statusCode, 200);

  // B. DSH <= 0.2.2-rc.5 mode (connection.requestRejection present)
  const legacyGuardNum = createRequestGuard({
    get: (k) => (k === "connection" ? { requestRejection: () => 401 } : undefined),
  });
  assert.equal(runGuard(legacyGuardNum).statusCode, 401);

  const legacyGuardObj = createRequestGuard({
    get: (k) => (k === "connection" ? { requestRejection: () => ({ status: 403, message: "denied" }) } : undefined),
  });
  assert.equal(runGuard(legacyGuardObj).statusCode, 403);

  const legacyGuardThrow = createRequestGuard({
    get: (k) =>
      k === "connection"
        ? {
            requestRejection() {
              throw new Error("boom");
            },
          }
        : undefined,
  });
  assert.equal(runGuard(legacyGuardThrow).statusCode, 403);

  const admitThrowGuard = createRequestGuard({
    get: (k) =>
      k === "connection"
        ? {
            admit() {
              throw new Error("admit boom");
            },
          }
        : undefined,
  });
  assert.equal(runGuard(admitThrowGuard).statusCode, 403);
});

test("agent/turn-stopping respects rememberMinTurns threshold (Issue #1 regression)", async () => {
  const rememberedBatches = [];
  const cfg = {
    autoRecall: true,
    autoRemember: true,
    rememberMinTurns: 3,
    namespaceMode: "workspace",
    defaultNamespace: "default",
  };
  const mockEngine = {
    getConfig: () => ({ ...cfg }),
    runtimeMetrics: { autoRecalls: 0, autoRemembers: 0, autoRememberErrors: 0, lastError: "" },
    async remember(delta, opts) {
      rememberedBatches.push({ delta, opts });
      return { saved: 1 };
    },
  };

  const hooks = createZeroMemHooks(mockEngine);
  const events = [];
  const makePair = (idx) => [
    {
      type: "user/message",
      data: {
        source: { kind: "user" },
        content: [{ type: "text", text: `<!-- zeromem-recall:begin -->old<!-- zeromem-recall:end -->\n用户第 ${idx} 轮问题` }],
      },
    },
    {
      type: "assistant/message",
      data: {
        message: { content: [{ type: "text", text: `助手第 ${idx} 轮答复` }] },
      },
    },
  ];
  const agent = {
    session: {
      header: { id: "sess-issue1", cwd: "/tmp/demo-issue1", origin: "user" },
      snapshotEvents: () => events,
    },
  };

  // Turn 1 (2 messages < 3 * 2 = 6): must NOT trigger remember
  events.push(...makePair(1));
  await hooks.turnStopping({ agent });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 0);

  // Turn 2 (4 messages < 6): must NOT trigger remember
  events.push(...makePair(2));
  await hooks.turnStopping({ agent });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 0);

  // Turn 3 (6 messages >= 6): triggers remember with all 6 stripped messages
  events.push(...makePair(3));
  await hooks.turnStopping({ agent });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 1);
  assert.equal(rememberedBatches[0].delta.length, 6);
  assert.equal(rememberedBatches[0].delta[0].content, "用户第 1 轮问题");
  assert.equal(rememberedBatches[0].opts.ns, "project:demo-issue1");
  assert.equal(mockEngine.runtimeMetrics.autoRemembers, 1);

  // Turn 4 (delta 2 messages < 6): must NOT trigger again yet
  events.push(...makePair(4));
  await hooks.turnStopping({ agent });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 1);

  // Turns 5 + 6 (delta 6 messages >= 6): triggers 2nd batch with only new turns 4..6
  events.push(...makePair(5), ...makePair(6));
  await hooks.turnStopping({ agent });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 2);
  assert.equal(rememberedBatches[1].delta.length, 6);
  assert.equal(rememberedBatches[1].delta[0].content, "用户第 4 轮问题");

  // Default rememberMinTurns = 1 triggers after 1 complete user+assistant turn, skips subagents & user-only turns
  cfg.rememberMinTurns = 1;
  const subAgent = {
    session: {
      header: { id: "sess-sub", cwd: "/tmp/demo-issue1", origin: "subagent" },
      snapshotEvents: () => makePair(1),
    },
  };
  await hooks.turnStopping({ agent: subAgent });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 2);

  const singleTurnEvents = [makePair(7)[0]]; // user-only, no assistant yet
  const agentSingle = {
    session: {
      header: { id: "sess-single", cwd: "/tmp/demo-issue1", origin: "user" },
      snapshotEvents: () => singleTurnEvents,
    },
  };
  await hooks.turnStopping({ agent: agentSingle });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 2);

  singleTurnEvents.push(makePair(7)[1]);
  await hooks.turnStopping({ agent: agentSingle });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rememberedBatches.length, 3);
  assert.equal(rememberedBatches[2].delta.length, 2);
});

test("runtime observability tracks auto-remember errors, clears on recovery, and emits SSE updates", async () => {
  let shouldFail = true;
  const runtimePushes = [];
  const cfg = {
    autoRecall: true,
    autoRemember: true,
    rememberMinTurns: 1,
    namespaceMode: "workspace",
    defaultNamespace: "default",
  };
  const mockEngine = {
    getConfig: () => ({ ...cfg }),
    runtimeMetrics: {
      autoRecalls: 0,
      autoRemembers: 0,
      autoRememberErrors: 0,
      lastError: "",
      lastAutoRememberError: "",
      lastRecallAt: "",
      lastRecallHits: 0,
      lastAutoRememberFacts: 0,
    },
    notifyRuntimeUpdate(extra = {}) {
      runtimePushes.push({ extra, snapshot: { ...this.runtimeMetrics } });
    },
    async remember() {
      if (shouldFail) throw new Error("Ollama offline (mock)");
      return { saved: 2 };
    },
  };

  const hooks = createZeroMemHooks(mockEngine);
  const events = [
    {
      type: "user/message",
      data: { source: { kind: "user" }, content: [{ type: "text", text: "记录：服务端口 9001" }] },
    },
    {
      type: "assistant/message",
      data: { message: { content: [{ type: "text", text: "好的，已了解端口 9001。" }] } },
    },
  ];
  const agent = {
    session: {
      header: { id: "sess-obs", cwd: "/tmp/obs-app", origin: "user" },
      snapshotEvents: () => events,
    },
  };

  await hooks.turnStopping({ agent });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mockEngine.runtimeMetrics.autoRememberErrors, 1);
  assert.equal(mockEngine.runtimeMetrics.lastAutoRememberError, "Ollama offline (mock)");
  assert.equal(runtimePushes.length, 1);
  assert.equal(runtimePushes[0].snapshot.lastAutoRememberError, "Ollama offline (mock)");

  // Subsequent successful turn clears lastAutoRememberError and pushes statsDirty
  shouldFail = false;
  await hooks.turnStopping({ agent });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mockEngine.runtimeMetrics.autoRemembers, 1);
  assert.equal(mockEngine.runtimeMetrics.lastAutoRememberFacts, 2);
  assert.equal(mockEngine.runtimeMetrics.lastAutoRememberError, "");
  assert.equal(runtimePushes.length, 2);
  assert.equal(runtimePushes[1].extra.statsDirty, true);
  assert.equal(runtimePushes[1].snapshot.lastAutoRememberError, "");
});
