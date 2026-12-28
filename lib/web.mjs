/**
 * DSH Web / Desktop HTTP backend and dual-channel UI script injection for ZeroMem.
 *
 * Dual-channel injection (works on both `dsh web` and official Electron DSH Desktop):
 *   1. `registerDesktopIndexInject(root)` — registered synchronously at top of `apply(root)` via
 *      `webserver/index-inject` using an inline script that appends `<script src="/dsh-zeromem/panel.js">`
 *      with silent `onerror` so hot-disabling NEVER rejects Desktop boot.
 *   2. `ctx.webServer.tapIndex(...)` — injects `<script defer src="/dsh-zeromem/panel.js">` in `dsh web`.
 *
 * Security fence (2-layer fail-closed, compatible across DSH 0.1.x–0.2.2-rc.5 and 0.2.3+):
 *   1. Local loopback/bind-host/trusted-host check + `Sec-Fetch-Site: cross-site` block + same-origin check.
 *   2. Dual-generation host auth:
 *      - DSH >= 0.2.3-alpha.1 (`webserver/authorize`): accepts the live admitted `peer` passed as 3rd handler arg.
 *      - DSH <= 0.2.2-rc.5: delegates to `connection.requestRejection(req)` when present (fail-closed on throw).
 *      - Fallback when `requestRejection` is absent and no `peer` was passed: delegates to `connection.admit(req)`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PANEL_JS_PATH = path.join(PACKAGE_ROOT, "assets", "panel.js");
const PKG_JSON_PATH = path.join(PACKAGE_ROOT, "package.json");

const JSON_HEADERS = Object.freeze({
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
});

const DESKTOP_LOADER_INLINE =
  '(function(){try{if(window.__DSH_ZEROMEM_LOADED__)return;' +
  'var d=document.body||document.head||document.documentElement;if(!d)return;' +
  'var s=document.createElement("script");s.src="/dsh-zeromem/panel.js";' +
  's.onerror=function(){};d.appendChild(s);}catch(e){}})()';

let cachedPkgVersion = "0.1.0";
try {
  const pkg = JSON.parse(fs.readFileSync(PKG_JSON_PATH, "utf8"));
  if (pkg?.version) cachedPkgVersion = String(pkg.version);
} catch {
  // ignore
}

function isLoopbackHostname(rawHost) {
  const host = String(rawHost || "").trim().toLowerCase();
  if (!host) return false;
  let hn = host;
  if (hn.startsWith("[")) {
    const end = hn.indexOf("]");
    hn = end !== -1 ? hn.slice(1, end) : hn;
  } else {
    const colon = hn.lastIndexOf(":");
    if (colon !== -1 && hn.indexOf(":") === colon) {
      hn = hn.slice(0, colon);
    }
  }
  if (hn === "localhost" || hn.endsWith(".localhost") || hn === "::1") return true;
  const parts = hn.split(".");
  if (parts.length === 4 && parts[0] === "127") {
    return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
  }
  return false;
}

function extractAuthority(headerVal) {
  const raw = String(headerVal || "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).host.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function extractHostname(rawHost) {
  const host = String(rawHost || "").trim().toLowerCase();
  if (!host) return "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end !== -1 ? host.slice(1, end) : host;
  }
  const colon = host.lastIndexOf(":");
  if (colon !== -1 && host.indexOf(":") === colon) {
    return host.slice(0, colon);
  }
  return host;
}

function isWildcardBindHost(rawHost) {
  const hn = extractHostname(rawHost).split("%")[0];
  return hn === "0.0.0.0" || hn === "::" || hn === "::ffff:0.0.0.0";
}

function extractPeerAdmissionRejection(result) {
  if (result === undefined || result === null || result === false) return null;
  if (typeof result === "number") return { status: result, message: "Rejected by host gate" };
  if (typeof result === "object") {
    if ("rejection" in result && result.rejection !== undefined && result.rejection !== null && result.rejection !== false) {
      const rej = result.rejection;
      if (typeof rej === "number") return { status: rej, message: "Rejected by host gate" };
      if (typeof rej === "object" && typeof rej.status === "number") {
        return { status: rej.status, message: String(rej.message || "Rejected by host gate") };
      }
      return { status: 403, message: "Rejected by host gate" };
    }
    if (typeof result.status === "number" && result.status >= 400) {
      return { status: result.status, message: String(result.message || "Rejected by host gate") };
    }
    if ("peer" in result) {
      if (!result.peer || typeof result.peer !== "object" || result.peer.disposed === true) {
        return { status: 401, message: "Rejected by host gate" };
      }
      return null;
    }
  }
  return { status: 403, message: "Rejected by host gate" };
}

export function createRequestGuard(ctx) {
  const envTrusted = String(process.env.DSH_ZEROMEM_TRUSTED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  function trustedAuthorities() {
    const set = new Set(envTrusted);
    try {
      const conn = typeof ctx?.get === "function" ? ctx.get("connection") : ctx?.connection;
      if (Array.isArray(conn?.trustedHosts)) {
        for (const h of conn.trustedHosts) {
          if (typeof h === "string" && h.trim()) set.add(h.trim().toLowerCase());
        }
      }
      const ws = typeof ctx?.get === "function" ? ctx.get("webServer") || ctx?.webServer : ctx?.webServer;
      if (typeof ws?.host === "string" && ws.host.trim() && !isWildcardBindHost(ws.host)) {
        const bindHn = extractHostname(ws.host).split("%")[0];
        if (bindHn) set.add(bindHn);
      }
    } catch {
      // ignore
    }
    return set;
  }

  return function rejectIfUnauthorized(req, res, peer = undefined) {
    const deny = (status, msg) => {
      res.writeHead(status, JSON_HEADERS);
      res.end(JSON.stringify({ ok: false, error: msg }));
      return true;
    };

    const headers = req?.headers || {};
    const hostHeader = String(headers.host || "").trim().toLowerCase();
    const hostName = extractHostname(hostHeader);
    const trusted = trustedAuthorities();
    const hostAllowed =
      isLoopbackHostname(hostHeader) ||
      trusted.has(hostHeader) ||
      (hostName !== "" && trusted.has(hostName));

    if (!hostAllowed) {
      return deny(403, "Forbidden host authority");
    }

    const fetchSite = String(headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (fetchSite === "cross-site") {
      return deny(403, "Cross-site request blocked");
    }

    const originHeader = String(headers.origin || "").trim();
    if (originHeader) {
      const originAuth = extractAuthority(originHeader);
      const isAppScheme = originHeader.startsWith("dsh-app://") || originHeader === "null";
      if (!isAppScheme && originAuth && hostHeader && originAuth !== hostHeader) {
        return deny(403, "Origin mismatch");
      }
    }

    // Layer 2a: DSH >= 0.2.3-alpha.1 passes the admitted Peer as 3rd handler arg after `webserver/authorize`.
    if (peer !== undefined && peer !== null) {
      if (typeof peer !== "object" || peer.disposed === true) {
        return deny(401, "Invalid or disposed host peer");
      }
      return false;
    }

    // Layer 2b: DSH <= 0.2.2-rc.5 (`connection.requestRejection`) or DSH >= 0.2.3 fallback (`connection.admit`).
    try {
      const conn = typeof ctx?.get === "function" ? ctx.get("connection") : ctx?.connection;
      if (conn && typeof conn.requestRejection === "function") {
        const rejection = conn.requestRejection(req);
        if (rejection !== undefined && rejection !== null && rejection !== false) {
          if (typeof rejection === "number") return deny(rejection, "Rejected by host gate");
          if (typeof rejection === "object" && typeof rejection.status === "number") {
            return deny(rejection.status, String(rejection.message || "Rejected by host gate"));
          }
          return deny(403, "Rejected by host gate");
        }
      } else if (conn && typeof conn.admit === "function") {
        const admission = conn.admit(req);
        const rej = extractPeerAdmissionRejection(admission);
        if (rej) return deny(rej.status, rej.message);
      }
    } catch {
      return deny(403, "Host request gate error");
    }

    return false;
  };
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(payload));
}

function parseQuery(reqUrl) {
  try {
    return new URL(String(reqUrl || "/"), "http://127.0.0.1").searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function loadPanelJs() {
  try {
    return fs.readFileSync(PANEL_JS_PATH, "utf8");
  } catch {
    return "/* ZeroMem panel asset missing */";
  }
}

/**
 * Must be called synchronously inside `apply(root)` before any `root.inject(...)`
 * so official DSH Desktop collects the inline loader during initial boot.
 */
export function registerDesktopIndexInject(root) {
  if (!root || typeof root.on !== "function") return () => {};
  return root.on("webserver/index-inject", (table) => {
    try {
      if (!Array.isArray(table)) return;
      for (const row of table) {
        if (!row) continue;
        if (row.kind === "script-src" && row.src === "/dsh-zeromem/panel.js") return;
        if (row.kind === "script" && typeof row.text === "string" && row.text.includes("/dsh-zeromem/panel.js")) {
          return;
        }
      }
      table.push({ kind: "script", placement: "body", text: DESKTOP_LOADER_INLINE });
    } catch {
      // fail-open
    }
  });
}

export function mountWebServer(ctx, engine) {
  const disposers = [];
  if (!ctx?.webServer || typeof ctx.webServer.register !== "function") return () => {};

  const reject = createRequestGuard(ctx);
  const addRoute = (routePath, handler, { auth = "required" } = {}) => {
    const dispose = ctx.webServer.register({
      kind: "exact",
      path: routePath,
      auth,
      handler: async (req, res, peer) => {
        if (reject(req, res, peer)) return;
        try {
          await handler(req, res, peer);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err).slice(0, 300) });
        }
      },
    });
    if (typeof dispose === "function") disposers.push(dispose);
  };

  const PANEL_ETAG = '"zm-c9f48efabf95bb82"';

  addRoute("/dsh-zeromem/panel.js", async (_req, res) => {
    const js = loadPanelJs();
    res.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      ETag: PANEL_ETAG,
    });
    res.end(js);
  });

  addRoute("/dsh-zeromem/api/status", async (req, res) => {
    const qs = parseQuery(req.url);
    const skipProbe = qs.get("quick") === "1";
    const stats = engine.stats();
    const config = engine.getPublicConfig();
    const providerStatus = skipProbe
      ? { ok: true, provider: config.provider, state: "unchecked", model: config.provider === "ollama" ? config.ollamaModel : config.apiModel, message: "" }
      : await engine.probeProvider();
    sendJson(res, 200, {
      ok: true,
      version: cachedPkgVersion,
      stats,
      config,
      provider_status: providerStatus,
      activity: typeof engine.getActivitySnapshot === "function" ? engine.getActivitySnapshot() : { busy: false, count: 0, phase: "idle", label: "", since: 0 },
      setup: typeof engine.getLocalSetupState === "function" ? engine.getLocalSetupState() : { active: false, status: "idle" },
      runtime: engine.runtimeMetrics,
    });
  });

  addRoute("/dsh-zeromem/api/local-setup", async (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET") {
      const probe = await engine.probeProvider({ provider: "ollama" });
      sendJson(res, 200, {
        ok: true,
        probe,
        setup: engine.getLocalSetupState(),
        recommended_models: engine.getRecommendedLocalModels(),
        install_guide: engine.getOllamaInstallGuide(),
      });
      return;
    }
    if (method === "POST") {
      const body = await readJsonBody(req);
      const action = String(body?.action || "").trim();
      if (action === "start-ollama") {
        const result = await engine.startLocalOllama();
        const probe = result.ok ? await engine.probeProvider({ provider: "ollama" }) : null;
        sendJson(res, result.ok ? 200 : 400, { ok: Boolean(result.ok), result, probe, setup: engine.getLocalSetupState() });
        return;
      }
      if (action === "pull-model") {
        const model = String(body?.model || "").trim();
        const result = engine.startLocalModelPull(model);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (action === "cancel") {
        const result = engine.cancelLocalModelPull();
        sendJson(res, 200, { ok: true, ...result, setup: engine.getLocalSetupState() });
        return;
      }
      sendJson(res, 400, { ok: false, error: "Unsupported setup action" });
      return;
    }
    sendJson(res, 405, { ok: false, error: "GET or POST required" });
  });

  const sseClients = new Set();
  addRoute("/dsh-zeromem/api/events", async (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const writeEvent = (eventName, payload) => {
      try {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const unsub =
      typeof engine.onActivity === "function"
        ? engine.onActivity((payload) => writeEvent("activity", payload))
        : () => {};

    const hb = setInterval(() => {
      try {
        res.write(": keepalive\n\n");
      } catch {
        cleanup();
      }
    }, 25_000);
    if (typeof hb.unref === "function") hb.unref();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(hb);
      unsub();
      sseClients.delete(cleanup);
      try {
        res.end();
      } catch {
        // ignore
      }
    };
    sseClients.add(cleanup);
    if (typeof req.on === "function") {
      req.on("close", cleanup);
      req.on("aborted", cleanup);
    }
    if (typeof res.on === "function") {
      res.on("close", cleanup);
    }

    writeEvent("activity", {
      activity: typeof engine.getActivitySnapshot === "function" ? engine.getActivitySnapshot() : { busy: false, count: 0, phase: "idle", label: "", since: 0 },
      setup: typeof engine.getLocalSetupState === "function" ? engine.getLocalSetupState() : { active: false, status: "idle" },
      runtime: engine.runtimeMetrics ? { ...engine.runtimeMetrics } : null,
      stats_dirty: false,
    });
  });
  disposers.push(() => {
    for (const c of [...sseClients]) c();
  });

  addRoute("/dsh-zeromem/api/background", async (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET") {
      const bg = engine.readBackground();
      if (!bg) {
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": bg.contentType,
        "Content-Length": String(bg.buffer.length),
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(bg.buffer);
      return;
    }
    if (method === "POST") {
      const body = await readJsonBody(req, 8.5 * 1024 * 1024);
      const dataUrl = String(body?.dataUrl || "").trim();
      const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
      if (!m) {
        sendJson(res, 400, { ok: false, error: "无效的图片数据格式" });
        return;
      }
      const buf = Buffer.from(m[1].replace(/\s+/g, ""), "base64");
      try {
        const updated = engine.saveBackground(buf);
        sendJson(res, 200, { ok: true, config: updated });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message || err) });
      }
      return;
    }
    if (method === "DELETE") {
      const updated = engine.clearBackground();
      sendJson(res, 200, { ok: true, config: updated });
      return;
    }
    sendJson(res, 405, { ok: false, error: "GET, POST or DELETE required" });
  });

  addRoute("/dsh-zeromem/api/memories", async (req, res) => {
    const qs = parseQuery(req.url);
    const q = qs.get("q") || "";
    const ns = qs.get("ns") || null;
    const limit = Math.max(1, Math.min(Number(qs.get("limit") || 50) || 50, 100));
    const occurredFrom = qs.get("occurred_from") || null;
    const occurredTo = qs.get("occurred_to") || null;
    const rawIncSup = qs.get("include_superseded");
    const includeSuperseded =
      rawIncSup === null ? true : !["0", "false", "no", "off"].includes(rawIncSup.trim().toLowerCase());
    const t0 = Date.now();
    try {
      // Always disable adaptive pruning in the human workbench browse view so users see complete matches
      const items = engine.recall(q, {
        ns,
        limit,
        adaptive: false,
        occurredFrom,
        occurredTo,
        includeSuperseded,
      });
      sendJson(res, 200, {
        ok: true,
        count: items.length,
        elapsed_ms: Date.now() - t0,
        items,
      });
    } catch (err) {
      const msg = String(err?.message || err);
      const status = msg.startsWith("invalid-occurred-") ? 400 : 500;
      sendJson(res, status, { ok: false, error: msg.slice(0, 240) });
    }
  });

  addRoute("/dsh-zeromem/api/export.md", async (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "GET required" });
      return;
    }
    const qs = parseQuery(req.url);
    const ns = qs.get("ns") || null;
    const occurredFrom = qs.get("occurred_from") || null;
    const occurredTo = qs.get("occurred_to") || null;
    const rawIncSup = qs.get("include_superseded");
    const includeSuperseded =
      rawIncSup === null ? true : !["0", "false", "no", "off"].includes(rawIncSup.trim().toLowerCase());
    const includeEvicted = ["1", "true", "yes"].includes(String(qs.get("include_evicted") || "").toLowerCase());
    const frontmatter = !["0", "false", "no"].includes(String(qs.get("frontmatter") || "1").toLowerCase());
    const rawFold = qs.get("fold_verbatim");
    const foldVerbatim =
      rawFold === null ? true : !["0", "false", "no", "off"].includes(rawFold.trim().toLowerCase());
    const asDownload = ["1", "true"].includes(String(qs.get("download") || "").toLowerCase());

    try {
      const exp = engine.exportMarkdown({
        ns,
        occurredFrom,
        occurredTo,
        includeSuperseded,
        includeEvicted,
        frontmatter,
        foldVerbatim,
      });
      const stamp = new Date().toISOString().slice(0, 10);
      const safeNs = ns ? `-${String(ns).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 32)}` : "";
      const filename = `zeromem-export${safeNs}-${stamp}.md`;
      const headers = {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      if (asDownload) {
        headers["Content-Disposition"] = `attachment; filename="${filename}"`;
      }
      res.writeHead(200, headers);
      res.end(exp.markdown || "");
    } catch (err) {
      const msg = String(err?.message || err);
      const status = msg.startsWith("invalid-occurred-") ? 400 : 500;
      sendJson(res, status, { ok: false, error: msg.slice(0, 240) });
    }
  });

  addRoute("/dsh-zeromem/api/backup", async (req, res) => {
    const method = String(req.method || "POST").toUpperCase();
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const writeSha256 = body?.sha256 !== undefined ? Boolean(body.sha256) : true;
    const verify = body?.verify !== undefined ? Boolean(body.verify) : true;
    // Always write into the fixed local <db_dir>/backups/ folder (never accept arbitrary client paths)
    const receipt = await engine.backup(null, { writeSha256, verify });
    sendJson(res, 200, { ok: true, receipt });
  });

  addRoute("/dsh-zeromem/api/document", async (req, res) => {
    const qs = parseQuery(req.url);
    const docId = String(qs.get("doc_id") || "").trim();
    if (!docId) {
      sendJson(res, 400, { ok: false, error: "doc_id is required" });
      return;
    }
    const doc = engine.getDocument(docId);
    if (!doc) {
      sendJson(res, 404, { ok: false, error: "document not found" });
      return;
    }
    sendJson(res, 200, { ok: true, document: doc });
  });

  addRoute("/dsh-zeromem/api/remember", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const content = String(body?.content || "").trim();
    if (!content) {
      sendJson(res, 400, { ok: false, error: "请输入要记录的内容" });
      return;
    }
    const result = await engine.remember(content, {
      ns: body?.namespace ? String(body.namespace).trim() : null,
      sourceId: body?.source_id ? String(body.source_id).trim() : "dsh-web-workbench",
      verify: body?.verify !== undefined ? Boolean(body.verify) : null,
    });
    sendJson(res, 200, { ok: true, result });
  });

  addRoute("/dsh-zeromem/api/evict", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const result = engine.softEvict({
      factIds: body?.fact_id !== undefined && body?.fact_id !== null ? [Number(body.fact_id)] : Array.isArray(body?.fact_ids) ? body.fact_ids : [],
      docIds: body?.doc_id ? [String(body.doc_id)] : Array.isArray(body?.doc_ids) ? body.doc_ids : [],
      expired: Boolean(body?.expired),
      namespace: body?.namespace ? String(body.namespace).trim() : null,
      reason: body?.reason ? String(body.reason) : "web-workbench",
      force: Boolean(body?.force),
    });
    sendJson(res, 200, { ok: true, result });
  });

  addRoute("/dsh-zeromem/api/evicted", async (req, res) => {
    const qs = parseQuery(req.url);
    const limit = Math.max(1, Math.min(Number(qs.get("limit") || 50) || 50, 200));
    const batches = engine.listEvictedBatches(limit);
    sendJson(res, 200, { ok: true, batches });
  });

  addRoute("/dsh-zeromem/api/restore", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const batchId = String(body?.batch_id || "").trim();
    if (!batchId) {
      sendJson(res, 400, { ok: false, error: "batch_id is required" });
      return;
    }
    const result = engine.restoreEvicted(batchId);
    sendJson(res, 200, { ok: true, result });
  });

  addRoute("/dsh-zeromem/api/fact/update", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const factId = Number(body?.fact_id);
    const text = String(body?.text || "").trim();
    if (!Number.isInteger(factId) || factId <= 0) {
      sendJson(res, 400, { ok: false, error: "valid fact_id is required" });
      return;
    }
    if (!text) {
      sendJson(res, 400, { ok: false, error: "text is required" });
      return;
    }
    try {
      const result = engine.updateFactText({
        factId,
        text,
        namespace: body?.namespace ? String(body.namespace).trim() : null,
        reason: body?.reason ? String(body.reason).trim() : "web-edit",
      });
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const msg = String(err?.message || err);
      const status = msg.startsWith("fact-not-found:") ? 404 : 400;
      sendJson(res, status, { ok: false, error: msg.slice(0, 240) });
    }
  });

  addRoute("/dsh-zeromem/api/fact/revisions", async (req, res) => {
    if (String(req.method || "GET").toUpperCase() !== "GET") {
      sendJson(res, 405, { ok: false, error: "GET required" });
      return;
    }
    const qs = parseQuery(req.url);
    const factId = Number(qs.get("fact_id"));
    if (!Number.isInteger(factId) || factId <= 0) {
      sendJson(res, 400, { ok: false, error: "valid fact_id is required" });
      return;
    }
    const limit = Math.max(1, Math.min(Number(qs.get("limit") || 20) || 20, 100));
    const revisions = engine.listFactRevisions(factId, { limit });
    sendJson(res, 200, { ok: true, fact_id: factId, revisions });
  });

  addRoute("/dsh-zeromem/api/fact/rollback", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const factId = Number(body?.fact_id);
    if (!Number.isInteger(factId) || factId <= 0) {
      sendJson(res, 400, { ok: false, error: "valid fact_id is required" });
      return;
    }
    try {
      const result = engine.rollbackFactRevision({
        factId,
        revisionId:
          body?.revision_id !== undefined && body?.revision_id !== null
            ? Number(body.revision_id)
            : null,
        namespace: body?.namespace ? String(body.namespace).trim() : null,
        reason: body?.reason ? String(body.reason).trim() : "web-rollback",
      });
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const msg = String(err?.message || err);
      const status = msg.startsWith("fact-not-found:") || msg.startsWith("revision-not-found:") ? 404 : 400;
      sendJson(res, status, { ok: false, error: msg.slice(0, 240) });
    }
  });

  addRoute("/dsh-zeromem/api/config", async (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method === "GET") {
      sendJson(res, 200, { ok: true, config: engine.getPublicConfig() });
      return;
    }
    if (method === "POST") {
      const body = await readJsonBody(req);
      const updated = engine.updateConfig(body || {});
      sendJson(res, 200, { ok: true, config: updated });
      return;
    }
    sendJson(res, 405, { ok: false, error: "GET or POST required" });
  });

  addRoute("/dsh-zeromem/api/test-provider", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const probe = await engine.probeProvider(body || {}, { liveChat: Boolean(body?.liveChat) });
    sendJson(res, 200, { ok: true, probe });
  });

  addRoute("/dsh-zeromem/api/update/check", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "GET") {
      sendJson(res, 405, { ok: false, error: "GET required" });
      return;
    }
    const qs = parseQuery(req.url);
    const force = ["1", "true", "yes"].includes(String(qs.get("force") || "").toLowerCase());
    const update = await engine.checkPluginUpdate({ force });
    sendJson(res, 200, { ok: true, update });
  });

  addRoute("/dsh-zeromem/api/update/snooze", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const version = String(body?.version || "").trim();
    if (!version) {
      sendJson(res, 400, { ok: false, error: "version is required" });
      return;
    }
    const hours = body?.hours !== undefined ? Number(body.hours) : 24;
    const result = engine.snoozePluginUpdate(version, { hours });
    sendJson(res, 200, { ok: true, result });
  });

  addRoute("/dsh-zeromem/api/update/apply", async (req, res) => {
    if (String(req.method || "").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const version = String(body?.version || "").trim();
    const result = await engine.applyPluginUpdate(version);
    sendJson(res, 200, { ok: Boolean(result.ok), result });
  });

  if (typeof ctx.webServer.tapIndex === "function") {
    const disposeTap = ctx.webServer.tapIndex((html) => {
      if (typeof html !== "string" || html.includes("/dsh-zeromem/panel.js")) return html;
      const tag = '<script defer src="/dsh-zeromem/panel.js"></script>';
      return html.includes("</body>") ? html.replace("</body>", `${tag}</body>`) : `${html}${tag}`;
    });
    if (typeof disposeTap === "function") disposers.push(disposeTap);
  }

  return () => {
    for (const d of disposers) {
      try {
        d();
      } catch {
        // ignore
      }
    }
  };
}
