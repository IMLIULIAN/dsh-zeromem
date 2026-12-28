import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { ConfigManager } from "../lib/config.mjs";
import {
  isFragmentedChatterWindow,
  parseJsonObject,
  salvageTruncatedVerdicts,
  windowSegments,
} from "../lib/contracts.mjs";
import {
  computeDeltaTurns,
  createZeroMemHooks,
  formatRecallInjection,
  loadCursors,
  readDshTranscriptTurns,
  saveCursors,
} from "../lib/hooks.mjs";
import { apply, ZeroMemEngine } from "../lib/index.mjs";
import { APP_FORMAT_ID, SCHEMA_SIG, SQLiteMemoryStore, sha256Text } from "../lib/store.mjs";
import {
  isExcludedCwd,
  looksLikeInjectedAssistantTurn,
  stripInjectedMemory,
  stripTurnText,
} from "../lib/strip.mjs";

function makeTempDir(prefix = "zeromem_issue2_") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class ScriptedLlm {
  constructor(responses, model = "mock-core-4b") {
    this.responses = [...responses];
    this.model = model;
    this.calls = [];
  }

  async chatJson(systemPrompt, userPayload, opts = {}) {
    this.calls.push({
      systemPrompt,
      userPayload,
      numPredict: opts.numPredict,
      responseFormat: opts.responseFormat ?? null,
    });
    const content = this.responses.length ? this.responses.shift() : "{}";
    return {
      content,
      meta: { provider: "ollama", model: this.model, elapsed_ms: 4 },
    };
  }
}

function createMockCordisHost() {
  const events = new Map();
  const tools = new Map();
  const routes = new Map();

  const root = {
    on(eventName, fn) {
      if (!events.has(eventName)) events.set(eventName, []);
      events.get(eventName).push(fn);
      return () => {};
    },
    inject(_deps, cb) {
      cb({
        on: root.on,
        effect: () => {},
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
          tapIndex() {
            return () => {};
          },
        },
      });
    },
    effect() {},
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
    const chunks = [];
    const res = {
      writeHead(code, hdrs) {
        statusCode = code;
        resHeaders = hdrs || {};
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      },
    };
    const done = route.handler(req, res);
    if (body !== null && body !== undefined) {
      req.emit("data", Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8"));
    }
    req.emit("end");
    await done;
    const raw = Buffer.concat(chunks);
    return { statusCode, headers: resHeaders, body: raw.toString("utf8"), buffer: raw };
  }

  return { root, events, tools, routes, invokeRoute };
}

function makeIdPair(idx, userText = `用户第 ${idx} 轮问题：配置端口 ${8000 + idx}`, asstText = `助手第 ${idx} 轮答复：已确认 ${8000 + idx}`) {
  return [
    {
      type: "user/message",
      data: {
        id: `msg-u-${idx}`,
        source: { kind: "user" },
        content: [{ type: "text", text: userText }],
      },
    },
    {
      type: "assistant/message",
      data: {
        message: {
          id: `msg-a-${idx}`,
          content: [{ type: "text", text: asstText }],
        },
      },
    },
  ];
}

test("Issue #1: persistent message-ID cursors survive restarts, compaction, corrupt files, and write errors", async () => {
  const dir = makeTempDir("zeromem_cur_");
  try {
    const cursorFile = path.join(dir, "ingest-cursors.json");

    // Boundary 1: missing file -> empty map, no throw
    assert.equal(loadCursors(cursorFile).size, 0);

    // Boundary 2: empty file -> empty map, no throw
    fs.writeFileSync(cursorFile, "", "utf8");
    assert.equal(loadCursors(cursorFile).size, 0);

    // Boundary 3: corrupt JSON -> empty map, no throw
    fs.writeFileSync(cursorFile, "{corrupt json!!!", "utf8");
    assert.equal(loadCursors(cursorFile).size, 0);

    // Restart continuity: fresh hook instance resumes strictly after lastId
    const remembered = [];
    const makeMockEngine = () => ({
      getConfig: () => ({
        autoRecall: true,
        autoRemember: true,
        rememberMinTurns: 1,
        namespaceMode: "workspace",
        defaultNamespace: "default",
        excludeCwds: [],
        stripRules: [],
        filterInjectedAssistant: true,
      }),
      runtimeMetrics: {
        autoRecalls: 0,
        autoRemembers: 0,
        autoRememberErrors: 0,
        autoRememberFallbacks: 0,
        lastError: "",
        lastAutoRememberError: "",
        lastAutoRememberFallback: 0,
      },
      async remember(delta, opts) {
        remembered.push({ delta, opts });
        return { saved: 1, pass_fallback: 0 };
      },
    });

    const events = [...makeIdPair(1), ...makeIdPair(2)];
    const agent = {
      session: {
        header: { id: "sess-restart", cwd: "/tmp/proj-cursor", origin: "user" },
        snapshotEvents: () => events,
      },
    };

    const hooks1 = createZeroMemHooks(makeMockEngine(), { cursorFilePath: cursorFile });
    await hooks1.turnStopping({ agent });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(remembered.length, 1);
    assert.equal(remembered[0].delta.length, 4);
    assert.ok(fs.existsSync(cursorFile));

    const persisted = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
    assert.equal(persisted.cursors["sess-restart"].lastId, "msg-a-2");

    // Simulate DSH restart: brand-new hooks2 instance reading same cursorFile
    const hooks2 = createZeroMemHooks(makeMockEngine(), { cursorFilePath: cursorFile });
    // Same events -> 0 duplicate re-ingestion
    await hooks2.turnStopping({ agent });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(remembered.length, 1);

    // Boundary 4: Compaction/reload drops head turns [1], keeps [2] + new [3]
    const compactedEvents = [...makeIdPair(2), ...makeIdPair(3)];
    const compactedAgent = {
      session: {
        header: { id: "sess-restart", cwd: "/tmp/proj-cursor", origin: "user" },
        snapshotEvents: () => compactedEvents,
      },
    };
    await hooks2.turnStopping({ agent: compactedAgent });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(remembered.length, 2);
    assert.equal(remembered[1].delta.length, 2);
    assert.ok(remembered[1].delta[0].content.includes("第 3 轮"));

    // Boundary 5: All tracked cursor IDs pruned on a 100-message transcript -> bounded minimal tail (NOT -40, NOT 100)
    const hugeEvents = [];
    for (let i = 100; i < 150; i++) hugeEvents.push(...makeIdPair(i));
    const hugeTurns = readDshTranscriptTurns(hugeEvents);
    const deltaAfterFullPrune = computeDeltaTurns(
      hugeTurns,
      { lastId: "gone-id-999", recentIds: ["gone-id-998", "gone-id-999"], lastTailSha: "different-sha" },
      { minMessages: 2 }
    );
    assert.equal(deltaAfterFullPrune.length, 2);
    assert.equal(deltaAfterFullPrune[1].id, "msg-a-149");

    // If tail content hash still matches after IDs pruned -> 0 delta
    const unchangedDelta = computeDeltaTurns(
      readDshTranscriptTurns(compactedEvents),
      {
        lastId: "pruned-id",
        recentIds: ["pruned-id"],
        lastTailSha: JSON.parse(fs.readFileSync(cursorFile, "utf8")).cursors["sess-restart"].lastTailSha,
      },
      { minMessages: 2 }
    );
    assert.equal(unchangedDelta.length, 0);

    // Boundary 6: Write failure degrades silently without breaking main flow
    const unwritableDir = path.join(dir, "dir_as_file");
    fs.mkdirSync(unwritableDir);
    assert.equal(saveCursors(unwritableDir, new Map([["s", { lastId: "x" }]])), false);
    const hooks3 = createZeroMemHooks(makeMockEngine(), { cursorFilePath: unwritableDir });
    await hooks3.turnStopping({ agent: { session: { header: { id: "sess-wf", cwd: "/tmp/wf", origin: "user" }, snapshotEvents: () => makeIdPair(1) } } });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(remembered.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #2: tail injection preserved and formatRecallInjection is byte-identical across hit permutations", () => {
  const hitA = {
    fact_id: 12,
    doc_id: "doc-1",
    namespace: "project:alpha",
    text: "主库连接池上限扩至 400。",
    occurred_start: "2026-04-01",
    supersedes_fact_id: 5,
    evidence: [
      { id: "s1", text: "补充说明：观察一周。" },
      { id: "s0", text: "2026-04-01 主库连接池上限扩至 400。" },
    ],
  };
  const hitB = {
    fact_id: 5,
    doc_id: "doc-0",
    namespace: "project:alpha",
    text: "主库连接池上限 200。",
    occurred_start: "2026-01-01",
    superseded_by: [19, 12], // unsorted input
    evidence: [{ id: "s0", text: "主库连接池上限 200。" }],
  };
  const hitC = {
    fact_id: 21,
    doc_id: "doc-2",
    namespace: "project:alpha",
    text: "灰度限流临时放宽 until:2025-12-31。",
    until_expiry: { until: "2025-12-31", expired: true, expired_days: 90, label: "已过期（until 2025-12-31）" },
    evidence: [{ id: "s0", text: "灰度限流临时放宽 until:2025-12-31。" }],
  };

  const perm1 = [hitA, hitB, hitC];
  const perm2 = [hitC, hitB, hitA];
  const perm3 = [hitB, hitC, hitA];

  const out1 = formatRecallInjection(perm1, "project:alpha");
  const out2 = formatRecallInjection(perm2, "project:alpha");
  const out3 = formatRecallInjection(perm3, "project:alpha");

  assert.equal(out1, out2);
  assert.equal(out2, out3);
  // Active fact ranks ahead of expired and superseded facts; timeline tags retained & sorted
  assert.ok(out1.indexOf("主库连接池上限扩至 400") < out1.indexOf("灰度限流临时放宽"));
  assert.ok(out1.indexOf("灰度限流临时放宽") < out1.indexOf("主库连接池上限 200"));
  assert.ok(out1.includes("替代 #5"));
  assert.ok(out1.includes("已被 #12,#19 替代"));
  // Input array not mutated
  assert.equal(perm2[0].fact_id, 21);
});

test("Issue #3: strict same-namespace autoRecall default, excludeCwds filtering, and recallMaxChars hard cap", async () => {
  const dir = makeTempDir("zeromem_iso_");
  try {
    const dbPath = path.join(dir, "iso.db");
    const cfgMgr = new ConfigManager({
      configPath: path.join(dir, "cfg.json"),
      initialOverrides: {
        dbPath,
        excludeCwds: ["tavern", "D:\\RP\\SillyTavern", "*scratch*", "/[\\\\/]roleplay[\\\\/]?$/i"],
        recallMaxChars: 380,
      },
    });
    const engine = new ZeroMemEngine({ configManager: cfgMgr });
    engine.getStore().saveDocumentAndFacts({
      docId: "doc-code1",
      namespace: "project:coding-app",
      contentSha256: sha256Text("code-secret"),
      mentionedAt: "2026-12-01T00:00:00Z",
      createdAt: "2026-12-01T00:00:00Z",
      segments: [
        { id: "s0", path: ["note", "0"], role: null, text: "部署网关端口固定为 7788，并启用严格鉴权。" },
        { id: "s1", path: ["note", "1"], role: null, text: `超长备注说明：${"详".repeat(500)}` },
      ],
      facts: [
        { text: "coding-app 部署网关端口固定为 7788，启用严格鉴权。", type: "world", entities: ["coding-app", "7788"], evidence: ["s0"], action: "pass" },
        { text: `coding-app 部署网关扩展说明：${"详".repeat(400)}`, type: "world", entities: ["coding-app"], evidence: ["s1"], action: "pass" },
      ],
    });

    // CWD exclusion matcher covers folder names, Windows paths, globs, and regexes
    assert.equal(isExcludedCwd("C:\\Users\\me\\tavern", cfgMgr.get().excludeCwds), true);
    assert.equal(isExcludedCwd("D:/RP/SillyTavern/chats", cfgMgr.get().excludeCwds), true);
    assert.equal(isExcludedCwd("/tmp/my-scratch-dir", cfgMgr.get().excludeCwds), true);
    assert.equal(isExcludedCwd("/home/user/roleplay/", cfgMgr.get().excludeCwds), true);
    assert.equal(isExcludedCwd("/tmp/my-tavern-tool", cfgMgr.get().excludeCwds), false);
    assert.equal(isExcludedCwd("/tmp/coding-app", cfgMgr.get().excludeCwds), false);

    const hooks = createZeroMemHooks(engine);
    const makeDecision = (text) => async () => ({
      kind: "enter",
      messages: [{ role: "user", source: { kind: "user" }, content: [{ type: "text", text }] }],
    });

    // 1. Different namespace (NOT excluded, but empty namespace) -> NO cross-namespace bleed by default!
    const otherNsAgent = { session: { header: { id: "s-other", cwd: "/tmp/other-project", origin: "user" } } };
    const dOther = await hooks.preStep({ agent: otherNsAgent, signal: { aborted: false } }, makeDecision("部署网关端口是多少？"));
    assert.equal(dOther.messages.length, 1);

    // 2. Excluded directory -> skipped even if cross-namespace opt-in is enabled
    engine.updateConfig({ autoRecallCrossNamespace: true });
    const tavernAgent = { session: { header: { id: "s-tavern", cwd: "C:\\Games\\tavern", origin: "user" } } };
    const dTavern = await hooks.preStep({ agent: tavernAgent, signal: { aborted: false } }, makeDecision("部署网关端口是多少？"));
    assert.equal(dTavern.messages.length, 1);

    // 3. Opt-in cross-namespace works for non-excluded directory, and strictly obeys recallMaxChars cap & tail position
    const dCross = await hooks.preStep({ agent: otherNsAgent, signal: { aborted: false } }, makeDecision("部署网关端口是多少？"));
    assert.equal(dCross.messages.length, 2);
    assert.equal(dCross.messages[1].source.kind, "plugin:zeromem");
    const injText = dCross.messages[1].content[0].text;
    assert.ok(injText.length <= 380, `Expected <= 380 chars, got ${injText.length}`);
    assert.ok(injText.includes("<zeromem_recall") && injText.includes("</zeromem_recall>"));

    // 4. Already-injected decision.messages does not double-inject
    const dDup = await hooks.preStep({ agent: otherNsAgent, signal: { aborted: false } }, async () => dCross);
    assert.equal(dDup.messages.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #4: dual-threshold windowSegments and fragmented chatter windows skip LLM while keeping raw segments", async () => {
  // 120 short 8-char replies (< 1400 chars total!) must be split by maxWindowSegments=40
  const replies = ["嗯。", "好的。", "行啊。", "收到。", "可以。", "继续。"];
  const chatterSegs = Array.from({ length: 120 }, (_, i) => ({
    id: `s${i}`,
    path: ["messages", String(i)],
    role: i % 2 === 0 ? "user" : "assistant",
    text: replies[i % replies.length],
  }));
  const wins = windowSegments(chatterSegs, { maxWindowChars: 1400, maxWindowSegments: 40, overlap: 1 });
  assert.ok(wins.length >= 3);
  assert.ok(wins.every((w) => w.length <= 40));
  assert.equal(isFragmentedChatterWindow(wins[0]), true);

  // Short segments carrying substantive technical anchors must NOT be classified as chatter
  const anchoredWin = [
    { id: "s0", text: "端口 8080" },
    { id: "s1", text: "2026-04-01" },
    { id: "s2", text: "mode=strict" },
    { id: "s3", text: "C:\\app\\cfg" },
  ];
  assert.equal(isFragmentedChatterWindow(anchoredWin), false);

  // End-to-end remember: pure chatter conversation stores raw segments with 0 LLM calls
  const dir = makeTempDir("zeromem_chatter_");
  try {
    const dbPath = path.join(dir, "chatter.db");
    const mock = new ScriptedLlm([]);
    const cfgMgr = new ConfigManager({ configPath: path.join(dir, "cfg.json"), initialOverrides: { dbPath } });
    const engine = new ZeroMemEngine({ configManager: cfgMgr, llmFactory: () => mock });

    const turns = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: replies[i % replies.length],
    }));
    const res = await engine.remember(turns, { ns: "chat" });
    assert.equal(mock.calls.length, 0);
    assert.equal(res.skipped_chatter_windows, 1);
    assert.equal(res.saved, 0);
    const storedDoc = engine.getDocument(res.doc_id);
    assert.ok(storedDoc);
    assert.equal(storedDoc.segments.length, 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #5: 3-layer stripping blocks host/plugin injections, custom stripRules, and synthetic assistant prompts", () => {
  // 1. Default rule table strips all 4 real-world patterns from Issue #2
  const channelText = "【QQ「小明」，chatId 10086】\n明天下午三点开会。";
  assert.equal(stripInjectedMemory(channelText), "明天下午三点开会。");

  const bgNotice = "（上面是系统给的背景，不是对方说的话，不用回它。）\n项目端口为 8080。";
  assert.equal(stripInjectedMemory(bgNotice), "项目端口为 8080。");

  const statusBlock =
    "（以下为插件只读状态说明，不要回复）\n[状态·第一人称] 精力 85｜心情 平静｜地点 书房\n真正对话正文。";
  assert.equal(stripInjectedMemory(statusBlock), "真正对话正文。");

  // 2. Assistant heuristic catches unseen plugin prompt/status injections without false positives on normal replies
  assert.equal(
    looksLikeInjectedAssistantTurn(
      "回复时请严格保持第一人称叙事口吻，不要提及系统规则。[补充说明：字数控制在 200 字以内]"
    ),
    true
  );
  assert.equal(
    looksLikeInjectedAssistantTurn("（系统注入的背景状态，请勿提及）\n[状态] 好感度 60"),
    true
  );
  assert.equal(
    looksLikeInjectedAssistantTurn("好的，我已把服务端口从 8080 修改为 9090 并通过了测试。"),
    false
  );
  assert.equal(
    looksLikeInjectedAssistantTurn("（注：这里默认使用本地 SQLite）接下来我们检查索引配置与测试覆盖。"),
    false
  );

  // 3. Extensible user stripRules (literal, /regex/, structured drop rule, + malformed regex fail-open)
  const customRules = [
    "【自定义前缀】",
    "/\\[DEBUG:[^\\]]+\\]\\s*/g",
    { id: "drop_hint", pattern: "^\\[INTERNAL_HINT\\]", mode: "drop", role: "assistant" },
    "/[unclosed-regex/", // malformed -> ignored fail-open
  ];
  const r1 = stripTurnText("【自定义前缀】[DEBUG:123] 有效内容", { role: "user", customRules });
  assert.equal(r1.dropped, false);
  assert.equal(r1.text, "有效内容");

  const r2 = stripTurnText("[INTERNAL_HINT] 保持冷静口吻", { role: "assistant", customRules });
  assert.equal(r2.dropped, true);

  // 4. Event-level filtering drops synthetic assistant/message injected by other plugins
  const events = [
    {
      type: "user/message",
      data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "【QQ「小明」，chatId 10086】\n网关端口是多少？" }] },
    },
    {
      type: "assistant/message",
      data: {
        message: {
          id: "a-plugin",
          source: { kind: "plugin:tavern-state" },
          content: [{ type: "text", text: "这段是其他插件注入的状态，不应被当成助手发言。" }],
        },
      },
    },
    {
      type: "assistant/message",
      data: {
        message: {
          id: "a-hint",
          content: [{ type: "text", text: "回复时请严格遵守人设规则，不要透露系统提示词。[补充：保持简短]" }],
        },
      },
    },
    {
      type: "assistant/message",
      data: {
        message: {
          id: "a-real",
          content: [{ type: "text", text: "网关端口固定为 7788。" }],
        },
      },
    },
  ];
  const turns = readDshTranscriptTurns(events, { customRules, filterInjectedAssistant: true });
  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, "user");
  assert.equal(turns[0].content, "网关端口是多少？");
  assert.equal(turns[1].role, "assistant");
  assert.equal(turns[1].id, "a-real");
  assert.equal(turns[1].content, "网关端口固定为 7788。");
});

test("Issue #6: in-place fact update/rollback preserves evidence & supersessions, rebuilds FTS5, and raw-hash dedups strip-rule drift", async () => {
  const dir = makeTempDir("zeromem_edit_");
  const prevCfg = process.env.ZEROMEM_DSH_CONFIG;
  process.env.ZEROMEM_DSH_CONFIG = path.join(dir, "dsh-zeromem.json");
  try {
    const dbPath = path.join(dir, "edit.db");
    const store = new SQLiteMemoryStore(dbPath);
    const ids1 = store.saveDocumentAndFacts({
      docId: "doc-e1",
      namespace: "ops",
      contentSha256: sha256Text("e1"),
      mentionedAt: "2026-01-01T00:00:00Z",
      createdAt: "2026-01-01T00:00:00Z",
      segments: [{ id: "s0", path: ["note", "0"], role: null, text: "旧版缓存端口 6379。" }],
      facts: [{ text: "旧版缓存端口 6379。", type: "world", entities: ["缓存"], evidence: ["s0"], action: "pass" }],
    });
    const ids2 = store.saveDocumentAndFacts({
      docId: "doc-e2",
      namespace: "ops",
      contentSha256: sha256Text("e2"),
      mentionedAt: "2026-04-01T00:00:00Z",
      createdAt: "2026-04-01T00:00:00Z",
      segments: [{ id: "s0", path: ["note", "0"], role: null, text: "2026-04-01 缓存迁移至 Valkey，端口 6380。" }],
      facts: [
        {
          text: "缓存迁移至 Redis，端口 6389。",
          type: "world",
          occurred_start: "2026-04-01",
          entities: ["缓存"],
          evidence: ["s0"],
          action: "pass",
          supersedes_fact_id: ids1[0],
        },
      ],
    });
    const targetFid = ids2[0];

    // 1. In-place edit updates text, rebuilds FTS5, redacts secrets, preserves doc_id/evidence/supersessions
    const upd = store.updateFactText({
      factId: targetFid,
      text: "缓存迁移至 Valkey 哨兵集群模式，端口 6380（密钥 sk-1234567890abcdefghijklmnop）。",
      namespace: "ops",
      reason: "fix-typo",
    });
    assert.equal(upd.ok, true);
    assert.equal(upd.changed, true);
    assert.equal(upd.revision_id, 1);
    assert.ok(upd.new_text.includes("[REDACTED]"));
    assert.equal(upd.new_text.includes("sk-1234567890"), false);

    // Old wrong token disappears from FTS5; new token hits exact same fact_id with lineage intact
    assert.equal(store.search("6389", { namespace: "ops", adaptive: false }).length, 0);
    const valkeyHits = store.search("哨兵集群模式", { namespace: "ops", adaptive: false });
    assert.equal(valkeyHits.length, 1);
    assert.equal(valkeyHits[0].fact_id, targetFid);
    assert.equal(valkeyHits[0].doc_id, "doc-e2");
    assert.deepEqual(valkeyHits[0].evidence_ids, ["s0"]);
    assert.equal(valkeyHits[0].supersedes_fact_id, ids1[0]);
    assert.equal(valkeyHits[0].action, "revise");

    // No-op update returns changed=false without adding duplicate revision
    const noop = store.updateFactText({ factId: targetFid, text: upd.new_text, namespace: "ops" });
    assert.equal(noop.changed, false);
    assert.equal(store.listFactRevisions(targetFid).length, 1);

    // 2. Rollback restores original text & action, rebuilds FTS5 (fact_tokens & preserved evidence_tokens), appends audit entry
    const rb = store.rollbackFactRevision({ factId: targetFid, reason: "verify-rollback" });
    assert.equal(rb.ok, true);
    assert.equal(rb.new_text, "缓存迁移至 Redis，端口 6389。");
    assert.equal(store.search("6389", { namespace: "ops", adaptive: false }).length, 1);
    assert.equal(store.search("哨兵集群模式", { namespace: "ops", adaptive: false }).length, 0);
    // Bound evidence_tokens on s0 still remain searchable after FTS rebuild!
    assert.equal(store.search("Valkey 6380", { namespace: "ops", adaptive: false }).length, 1);
    assert.equal(store.listFactRevisions(targetFid).length, 2);

    // 3. CLI dry-run, edit, revisions, rollback
    const cliBin = path.resolve("bin/dsh-zeromem.mjs");
    const dryOut = execFileSync(
      process.execPath,
      [cliBin, "edit", String(targetFid), "--text", "缓存迁移至 Valkey 6380。", "--dry-run", "--db", dbPath],
      { encoding: "utf8" }
    );
    assert.ok(dryOut.includes("- 缓存迁移至 Redis，端口 6389。"));
    assert.ok(dryOut.includes("+ 缓存迁移至 Valkey 6380。"));
    assert.equal(store.getFact(targetFid).text, "缓存迁移至 Redis，端口 6389。");

    execFileSync(
      process.execPath,
      [cliBin, "edit", String(targetFid), "--text", "缓存迁移至 Valkey 6380。", "--reason", "cli-fix", "--db", dbPath],
      { encoding: "utf8" }
    );
    assert.equal(store.getFact(targetFid).text, "缓存迁移至 Valkey 6380。");

    const revJson = JSON.parse(
      execFileSync(process.execPath, [cliBin, "revisions", String(targetFid), "--db", dbPath, "--json"], {
        encoding: "utf8",
      })
    );
    assert.equal(revJson.length, 3);

    // 4. Native tool + Web API routes
    const host = createMockCordisHost();
    apply(host.root, { dbPath, ollamaUrl: "http://127.0.0.1:1" });
    assert.ok(host.tools.has("zeromem_update_fact"));

    const toolUpd = await host.tools.get("zeromem_update_fact").execute({
      fact_id: targetFid,
      text: "缓存正式切换为 Valkey 6380。",
      reason: "tool-fix",
    });
    assert.equal(toolUpd.ok, true);
    assert.equal(toolUpd.changed, true);

    const webRevs = await host.invokeRoute(`/dsh-zeromem/api/fact/revisions?fact_id=${targetFid}`);
    assert.equal(webRevs.statusCode, 200);
    assert.equal(JSON.parse(webRevs.body).revisions.length, 4);

    const webUpd = await host.invokeRoute("/dsh-zeromem/api/fact/update", {
      method: "POST",
      body: { fact_id: targetFid, text: "缓存通过 Web 修订为 Valkey 6380。", reason: "web-test" },
    });
    assert.equal(webUpd.statusCode, 200);
    assert.equal(JSON.parse(webUpd.body).result.changed, true);

    const webRb = await host.invokeRoute("/dsh-zeromem/api/fact/rollback", {
      method: "POST",
      body: { fact_id: targetFid, reason: "web-rb" },
    });
    assert.equal(webRb.statusCode, 200);
    assert.equal(store.getFact(targetFid).text, "缓存正式切换为 Valkey 6380。");

    // 5. Raw-hash deduplication prevents duplicate ingestion when stripRules change
    const rawTurnsSha = sha256Text("user:【新前缀】服务超时 15 秒\nassistant:好的，已记录超时 15 秒。");
    const mock = new ScriptedLlm([
      JSON.stringify({ facts: [{ text: "服务超时为 15 秒。", type: "world", entities: ["服务"], evidence: ["s0"] }] }),
      JSON.stringify({ 0: { decision: "pass", evidence: ["s0"], replacement: "" } }),
    ]);
    const cfgMgr = new ConfigManager({ configPath: path.join(dir, "cfg2.json"), initialOverrides: { dbPath } });
    const engine = new ZeroMemEngine({ configManager: cfgMgr, llmFactory: () => mock });

    const first = await engine.remember(
      [{ role: "user", content: "【新前缀】服务超时 15 秒" }, { role: "assistant", content: "好的，已记录超时 15 秒。" }],
      { ns: "drift-ns", rawContentSha256: rawTurnsSha }
    );
    assert.equal(first.deduplicated, false);
    assert.equal(first.saved, 1);

    // Strip rule changes -> post-strip content differs, but rawContentSha256 matches -> deduplicated!
    const second = await engine.remember(
      [{ role: "user", content: "服务超时 15 秒" }, { role: "assistant", content: "好的，已记录超时 15 秒。" }],
      { ns: "drift-ns", rawContentSha256: rawTurnsSha }
    );
    assert.equal(second.deduplicated, true);
    assert.equal(second.doc_id, first.doc_id);
    assert.equal(mock.calls.length, 2);

    // Soft-evicting doc clears raw hash; restoring brings it back cleanly
    const evDoc = engine.softEvict({ docIds: [first.doc_id], namespace: "drift-ns", reason: "test-ev", force: true });
    assert.equal(evDoc.moved_documents, 1);
    assert.equal(engine.getStore().hasDocumentByRawSha("drift-ns", rawTurnsSha), null);
    engine.restoreEvicted(evDoc.batch_id);
    assert.equal(engine.getStore().hasDocumentByRawSha("drift-ns", rawTurnsSha), first.doc_id);

    // SQLite v1 Python compatibility watermarks intact
    const rawDb = new DatabaseSync(dbPath);
    try {
      assert.equal(Number(rawDb.prepare("PRAGMA application_id").get().application_id), APP_FORMAT_ID);
      assert.equal(rawDb.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, "1");
      assert.equal(rawDb.prepare("SELECT value FROM meta WHERE key='schema_sig'").get().value, SCHEMA_SIG);
    } finally {
      rawDb.close();
    }
  } finally {
    if (prevCfg === undefined) delete process.env.ZEROMEM_DSH_CONFIG;
    else process.env.ZEROMEM_DSH_CONFIG = prevCfg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #7: admission numPredict=1536, truncated verdict salvage, pass_fallback metrics, and strictAdmission mode", async () => {
  // 1. Truncated admission JSON salvage rescues all complete verdicts before truncation
  const truncatedAdmit =
    '{"0":{"decision":"pass","evidence":["s0"],"replacement":""},' +
    '"1":{"decision":"revise","evidence":["s1"],"replacement":"网关端口固定为 8080。"},' +
    '"2":{"decision":"pass","evid';
  const salvaged = salvageTruncatedVerdicts(truncatedAdmit);
  assert.ok(salvaged);
  assert.equal(salvaged["0"].decision, "pass");
  assert.equal(salvaged["1"].decision, "revise");
  assert.equal(salvaged["2"], undefined);
  assert.deepEqual(parseJsonObject(truncatedAdmit), salvaged);

  const dir = makeTempDir("zeromem_fb_");
  try {
    const dbPath = path.join(dir, "fb.db");
    const extPayload = JSON.stringify({
      facts: [
        { text: "服务 A 端口为 7001。", type: "world", entities: ["服务 A"], evidence: ["s0"] },
        { text: "服务 B 端口为 7002。", type: "world", entities: ["服务 B"], evidence: ["s1"] },
        { text: "服务 C 端口为 7003。", type: "world", entities: ["服务 C"], evidence: ["s2"] },
      ],
    });

    // 2. Partial truncation in admission: slots 0 & 1 salvaged, slot 2 held, numPredict == 1536, 0 pass_fallback!
    const mockSalvage = new ScriptedLlm([
      extPayload,
      '{"0":{"decision":"pass","evidence":["s0"],"replacement":""},"1":{"decision":"revise","evidence":["s1"],"replacement":"服务 B 端口为 7009。"},"2":{"dec',
    ]);
    const cfgMgr = new ConfigManager({ configPath: path.join(dir, "cfg.json"), initialOverrides: { dbPath } });
    const engine = new ZeroMemEngine({ configManager: cfgMgr, llmFactory: () => mockSalvage });

    const rSalvage = await engine.remember(
      "服务 A 端口为 7001。\n\n服务 B 端口为 7009。\n\n服务 C 端口为 7003。",
      { ns: "salvage" }
    );
    assert.equal(mockSalvage.calls[1].numPredict, 1536);
    assert.equal(rSalvage.saved, 2);
    assert.equal(rSalvage.revised, 1);
    assert.equal(rSalvage.held, 1);
    assert.equal(rSalvage.pass_fallback, 0);

    // 3. Unparseable admission under default fail-open counts pass_fallback explicitly in result & stats
    const mockFallback = new ScriptedLlm([extPayload, "not-json-at-all"]);
    const engineFb = new ZeroMemEngine({ configManager: cfgMgr, llmFactory: () => mockFallback });
    const rFb = await engineFb.remember(
      "服务 A 端口为 7001。\n\n服务 B 端口为 7002。\n\n服务 C 端口为 7003。",
      { ns: "fallback-open" }
    );
    assert.equal(rFb.saved, 3);
    assert.equal(rFb.pass_fallback, 3);
    assert.equal(engineFb.stats("fallback-open").pass_fallback_facts, 3);
    assert.equal(engineFb.stats().pass_fallback_facts, 3);

    // 4. Unparseable admission under strictAdmission=true fails closed (0 saved, 3 held, 0 pass_fallback)
    engineFb.updateConfig({ strictAdmission: true });
    const mockStrict = new ScriptedLlm([extPayload, "still-not-json"]);
    const engineStrict = new ZeroMemEngine({ configManager: cfgMgr, llmFactory: () => mockStrict });
    const rStrict = await engineStrict.remember(
      "严格模式测试：服务 A 端口为 7001。\n\n服务 B 端口为 7002。\n\n服务 C 端口为 7003。",
      { ns: "fallback-strict" }
    );
    assert.equal(rStrict.saved, 0);
    assert.equal(rStrict.pass_fallback, 0);
    assert.equal(rStrict.held, 3);
    assert.equal(engineStrict.stats("fallback-strict").pass_fallback_facts, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
