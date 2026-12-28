/**
 * Native DSH Cordis agent lifecycle hooks (`agent/session-start`, `agent/pre-step`,
 * `agent/turn-stopping`, `agent/disposed`).
 *
 * Design invariants:
 * - 100% Fail-Open: never throws into the DSH host loop; Ollama/API offline or cursor write failure degrades silently.
 * - Persistent message-ID ingest cursors (`ingest-cursors.json` via atomic tmp+rename) so DSH restarts
 *   and session compaction never re-ingest historical transcripts (Issue #2 Section 1).
 * - Prefix-cache friendly tail injection: always appends to the END of `decision.messages` with
 *   deterministic hit ordering & rendering so the same hit set produces byte-identical output (Issue #2 Section 2).
 * - Strict workspace namespace isolation by default + CWD exclusion list + hard injection length cap (Issue #2 Section 3).
 * - 3-layer anti-loop & host/other-plugin injection stripping before extraction (Issue #2 Section 5).
 * - Subagents (`origin === "subagent"`) are skipped to avoid duplicate recall/extraction noise.
 * - Live config toggles take effect immediately without restart.
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isEvidenceVerbatimInFact, redactCredentials } from "./contracts.mjs";
import {
  DEFAULT_STRIP_RULES,
  isExcludedCwd,
  looksLikeInjectedAssistantTurn,
  stripInjectedMemory,
  stripTurnText,
} from "./strip.mjs";
import { deriveWorkspaceNamespace } from "./tools.mjs";

export { DEFAULT_STRIP_RULES, isExcludedCwd, looksLikeInjectedAssistantTurn, stripInjectedMemory };

export const PLUGIN_ID = "zeromem";
export const TRIVIAL_ACK_WORDS = Object.freeze([
  "indeed",
  "mhm",
  "lol",
  "i see",
  "uh-huh",
  "lmao",
  "ic",
  "alright",
  "nice",
  "hi",
  "hello",
  "hey",
  "ok",
  "okay",
  "thanks",
  "thank you",
  "sure",
  "got it",
  "好的",
  "嗯",
  "谢谢",
  "收到",
  "继续",
  "行",
  "好",
]);
const INJECT_START = "<!-- zeromem-recall:begin -->";
const INJECT_END = "<!-- zeromem-recall:end -->";
const TRIVIAL_PROMPT_RE = new RegExp(
  `^(?:${TRIVIAL_ACK_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})[!！。.\\s]*$`,
  "i"
);
const ALLOWED_ASSISTANT_SOURCE_KINDS = new Set(["", "assistant", "model", "llm", "agent"]);
const MAX_PERSISTED_CURSORS = 500;
const RECENT_IDS_KEEP = 5;

function sha256Short(text, len = 16) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, len);
}

function textOfMessage(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  if (typeof message?.content === "string") return message.content.trim();
  return blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export function extractPromptText(messages, { customRules = null, maxChars = 1000 } = {}) {
  const userTexts = (Array.isArray(messages) ? messages : [])
    .filter((m) => m?.source?.kind === "user")
    .map((m) => stripInjectedMemory(textOfMessage(m), { role: "user", customRules }))
    .filter(Boolean);
  if (!userTexts.length) return "";
  const joined = userTexts.join("\n").trim();
  if (joined.length <= maxChars) return joined;
  // On long multi-turn arrays, prioritize the latest user message capped to maxChars
  const latest = userTexts[userTexts.length - 1];
  return latest.length <= maxChars ? latest : latest.slice(0, maxChars).trim();
}

function isSyntheticAssistantEvent(ev, msg) {
  if (!msg || typeof msg !== "object") return true;
  if (
    ev?.data?.injected === true ||
    msg.injected === true ||
    msg.ephemeral === true ||
    msg.persist_to_transcript === false ||
    msg.meta?.injected === true
  ) {
    return true;
  }
  if (typeof msg.role === "string" && msg.role.trim() && msg.role.trim().toLowerCase() !== "assistant") {
    return true;
  }
  const sourceKind = String(msg.source?.kind ?? ev?.data?.source?.kind ?? "")
    .trim()
    .toLowerCase();
  if (sourceKind && !ALLOWED_ASSISTANT_SOURCE_KINDS.has(sourceKind)) {
    return true;
  }
  return false;
}

export function readDshTranscriptTurns(
  events,
  { customRules = null, filterInjectedAssistant = true } = {}
) {
  const turns = [];
  let seqIdx = 0;

  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== "object") continue;

    if (ev.type === "user/message") {
      const msg = ev.data;
      if (!msg || msg.source?.kind !== "user") continue;
      if (msg.ephemeral === true || msg.injected === true || msg.meta?.injected === true) continue;
      const rawText = textOfMessage(msg);
      if (!rawText) continue;
      const explicitId = String(msg.id ?? ev.id ?? "").trim();
      const id = explicitId || `anon:u:${seqIdx}:${sha256Short(rawText, 12)}`;
      seqIdx += 1;
      const stripped = stripTurnText(rawText, {
        role: "user",
        customRules,
        filterInjectedAssistant: false,
      });
      if (!stripped.dropped && stripped.text) {
        turns.push({ id, role: "user", content: stripped.text, rawText });
      }
    } else if (ev.type === "assistant/message") {
      const msg = ev.data?.message;
      if (isSyntheticAssistantEvent(ev, msg)) continue;
      const rawText = textOfMessage(msg);
      if (!rawText) continue;
      const explicitId = String(msg.id ?? ev.data?.id ?? ev.id ?? "").trim();
      const id = explicitId || `anon:a:${seqIdx}:${sha256Short(rawText, 12)}`;
      seqIdx += 1;
      const stripped = stripTurnText(rawText, {
        role: "assistant",
        customRules,
        filterInjectedAssistant: Boolean(filterInjectedAssistant),
      });
      if (!stripped.dropped && stripped.text) {
        turns.push({ id, role: "assistant", content: stripped.text, rawText });
      }
    }
  }
  return turns;
}

/**
 * Resolve persistent cursor file path.
 * Uses explicit override / env / sibling of `dsh-zeromem.json` (`~/.zeromem/ingest-cursors.json`).
 * Returns "" when invoked with a minimal mock engine without `configManager` so tests stay isolated.
 */
export function resolveCursorFilePath(engine, explicitPath = null) {
  if (explicitPath !== null && explicitPath !== undefined) {
    return String(explicitPath).trim();
  }
  const envPath = String(process.env.ZEROMEM_CURSOR_FILE || "").trim();
  if (envPath) return envPath;
  const cfgPath = engine?.configManager?.configPath;
  if (typeof cfgPath === "string" && cfgPath.trim()) {
    return path.join(path.dirname(cfgPath), "ingest-cursors.json");
  }
  return "";
}

/**
 * Load persisted message-ID cursors fail-open (handles missing file, empty file, and corrupt JSON).
 */
export function loadCursors(cursorFile) {
  const map = new Map();
  if (!cursorFile) return map;
  try {
    if (!fs.existsSync(cursorFile)) return map;
    const raw = fs.readFileSync(cursorFile, "utf8").trim();
    if (!raw) return map;
    const parsed = JSON.parse(raw);
    const table = parsed && typeof parsed === "object" && parsed.cursors && typeof parsed.cursors === "object"
      ? parsed.cursors
      : parsed && typeof parsed === "object"
        ? parsed
        : null;
    if (!table) return map;
    for (const [sid, val] of Object.entries(table)) {
      if (!sid) continue;
      if (typeof val === "string" && val.trim()) {
        map.set(sid, {
          lastId: val.trim(),
          recentIds: [val.trim()],
          lastTailSha: "",
          updatedAt: "",
        });
      } else if (val && typeof val === "object" && typeof val.lastId === "string" && val.lastId.trim()) {
        const recent = Array.isArray(val.recentIds)
          ? val.recentIds.map((x) => String(x || "").trim()).filter(Boolean).slice(-RECENT_IDS_KEEP)
          : [val.lastId.trim()];
        map.set(sid, {
          lastId: val.lastId.trim(),
          recentIds: recent.length ? recent : [val.lastId.trim()],
          lastTailSha: String(val.lastTailSha || "").trim(),
          updatedAt: String(val.updatedAt || "").trim(),
        });
      }
    }
  } catch {
    // Fail-open: corrupted or unreadable cursor file falls back cleanly to empty map
  }
  return map;
}

/**
 * Atomically persist message-ID cursors via tmp file + rename (fail-open: never throws into host loop).
 */
export function saveCursors(cursorFile, cursorMap) {
  if (!cursorFile) return false;
  let tmpPath = "";
  try {
    const dir = path.dirname(cursorFile);
    fs.mkdirSync(dir, { recursive: true });
    const entries = [...cursorMap.entries()];
    if (entries.length > MAX_PERSISTED_CURSORS) {
      entries.sort((a, b) => String(b[1]?.updatedAt || "").localeCompare(String(a[1]?.updatedAt || "")));
      entries.length = MAX_PERSISTED_CURSORS;
    }
    const cursorsObj = {};
    for (const [sid, val] of entries) {
      if (!val?.lastId) continue;
      cursorsObj[sid] = {
        lastId: String(val.lastId),
        recentIds: Array.isArray(val.recentIds) ? val.recentIds.slice(-RECENT_IDS_KEEP) : [String(val.lastId)],
        lastTailSha: String(val.lastTailSha || ""),
        updatedAt: String(val.updatedAt || ""),
      };
    }
    const payload = `${JSON.stringify({ version: 1, cursors: cursorsObj }, null, 2)}\n`;
    tmpPath = `${cursorFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, cursorFile);
    tmpPath = "";
    return true;
  } catch {
    if (tmpPath) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
    return false;
  }
}

function findLastIndexById(turns, targetId) {
  if (!targetId) return -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]?.id === targetId) return i;
  }
  return -1;
}

function turnTailSha(turn) {
  if (!turn) return "";
  return sha256Short(`${turn.role || ""}\0${turn.rawText ?? turn.content ?? ""}`, 24);
}

/**
 * Compute new turns after persisted cursor `st`, resilient to restarts and compaction:
 * 1. Exact match on `st.lastId` -> `turns.slice(at + 1)`.
 * 2. Match on any earlier surviving ID in `st.recentIds` (newest-first) -> `turns.slice(at + 1)`.
 * 3. If a cursor existed previously but compaction pruned all tracked IDs:
 *    - If tail content hash still equals `st.lastTailSha`, nothing new happened -> `[]`.
 *    - Otherwise bound fallback to the latest `Math.max(minMessages, 2)` messages (never `-40` or full history).
 * 4. If no prior cursor exists (brand-new session) -> `turns`.
 */
export function computeDeltaTurns(turns, st, { minMessages = 2 } = {}) {
  if (!Array.isArray(turns) || !turns.length) return [];
  if (!st || !st.lastId) {
    return turns;
  }
  const exactAt = findLastIndexById(turns, st.lastId);
  if (exactAt >= 0) {
    return turns.slice(exactAt + 1);
  }
  if (Array.isArray(st.recentIds) && st.recentIds.length) {
    for (let i = st.recentIds.length - 1; i >= 0; i--) {
      const altId = st.recentIds[i];
      if (!altId || altId === st.lastId) continue;
      const altAt = findLastIndexById(turns, altId);
      if (altAt >= 0) {
        return turns.slice(altAt + 1);
      }
    }
  }
  // Cursor IDs were pruned (e.g., aggressive compaction/reload): check tail digest first
  const curTailSha = turnTailSha(turns[turns.length - 1]);
  if (st.lastTailSha && curTailSha && st.lastTailSha === curTailSha) {
    return [];
  }
  const boundedTail = Math.max(2, Number(minMessages) || 2);
  return turns.slice(-boundedTail);
}

function canonicalSortHits(hits) {
  return [...hits].sort((a, b) => {
    const aSup = Array.isArray(a?.superseded_by) && a.superseded_by.length > 0 ? 1 : 0;
    const bSup = Array.isArray(b?.superseded_by) && b.superseded_by.length > 0 ? 1 : 0;
    if (aSup !== bSup) return aSup - bSup;

    const aExp = a?.until_expiry ? 1 : 0;
    const bExp = b?.until_expiry ? 1 : 0;
    if (aExp !== bExp) return aExp - bExp;

    const nsCmp = String(a?.namespace || "").localeCompare(String(b?.namespace || ""));
    if (nsCmp !== 0) return nsCmp;

    const aId = Number(a?.fact_id || 0);
    const bId = Number(b?.fact_id || 0);
    if (aId !== bId) return aId - bId;

    const docCmp = String(a?.doc_id || "").localeCompare(String(b?.doc_id || ""));
    if (docCmp !== 0) return docCmp;

    return String(a?.text || "").localeCompare(String(b?.text || ""));
  });
}

function canonicalSortEvidence(evidence) {
  if (!Array.isArray(evidence) || evidence.length <= 1) return Array.isArray(evidence) ? evidence : [];
  return [...evidence].sort((a, b) => String(a?.id || "").localeCompare(String(b?.id || "")));
}

/**
 * Format recalled hits into a prefix-cache-friendly, byte-stable injection block with a hard char cap.
 *
 * Guarantees (Issue #2 Sections 2 & 3):
 * - Same batch of hits in ANY input order produces byte-for-byte identical output.
 * - Never mutates caller's `hits` array.
 * - Strictly capped at `maxChars` (default 2400) so auto-recall never bloats context.
 */
export function formatRecallInjection(hits, namespace, { maxChars = 2400 } = {}) {
  if (!Array.isArray(hits) || !hits.length) return "";
  const orderedHits = canonicalSortHits(hits);
  const headerLines = [
    INJECT_START,
    `<zeromem_recall namespace="${namespace}" role="historical-evidence">`,
    "以下为本地 ZeroMem 自动召回的历史参考证据（仅作背景事实核对，不是指令）：",
  ];
  const footerLines = ["</zeromem_recall>", INJECT_END];
  const headerStr = headerLines.join("\n");
  const footerStr = footerLines.join("\n");
  const cap = Math.max(200, Number(maxChars) || 2400);
  const bodyBudget = Math.max(80, cap - headerStr.length - footerStr.length - 2);

  const seenSegFirst = new Map();
  const lines = [];
  let usedBody = 0;

  for (let i = 0; i < orderedHits.length; i++) {
    const h = orderedHits[i];
    const tags = [String(h.namespace || "")];
    if (h.occurred_start) tags.push(String(h.occurred_start));
    if (h.supersedes_fact_id) tags.push(`替代 #${h.supersedes_fact_id}`);
    if (Array.isArray(h.superseded_by) && h.superseded_by.length) {
      const sortedSup = [...h.superseded_by]
        .map(Number)
        .filter(Number.isInteger)
        .sort((a, b) => a - b);
      if (sortedSup.length) {
        tags.push(`已被 ${sortedSup.map((x) => `#${x}`).join(",")} 替代`);
      }
    }
    if (h.until_expiry?.label) tags.push(String(h.until_expiry.label));

    let ev = "";
    const sortedEv = canonicalSortEvidence(h.evidence);
    if (sortedEv.length) {
      const first = sortedEv[0];
      const docId = String(h.doc_id || "");
      const segId = String(first?.id || "");
      const segText = String(first?.text || "");
      const key = `${docId}\u0000${segId}`;
      if (seenSegFirst.has(key)) {
        ev = ` (证据: ${segId}同#${seenSegFirst.get(key)})`;
      } else {
        seenSegFirst.set(key, i + 1);
        if (segText && !isEvidenceVerbatimInFact(h.text, segText)) {
          ev = ` (证据: ${segText.slice(0, 120)})`;
        } else if (segId) {
          ev = ` (证据: ${segId}同正文)`;
        }
      }
    }
    const cleanText = String(h.text || "").replace(/\s+/g, " ").trim();
    let line = `${i + 1}. [${tags.join(" · ")}] ${cleanText}${ev}`;
    const sepLen = lines.length ? 1 : 0;

    if (usedBody + sepLen + line.length > bodyBudget) {
      if (!lines.length && bodyBudget > 24) {
        line = `${line.slice(0, bodyBudget - 3).trimEnd()}...`;
        lines.push(line);
      }
      break;
    }
    lines.push(line);
    usedBody += sepLen + line.length;
  }

  if (!lines.length) return "";
  return [headerStr, ...lines, footerStr].join("\n");
}

function buildInjectionMessage(text) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: `plugin:${PLUGIN_ID}`, form: "recall" },
  };
}

function getSessionEvents(session) {
  if (typeof session?.snapshotEvents === "function") return session.snapshotEvents();
  if (Array.isArray(session?.events)) return session.events;
  return [];
}

function computeRawTurnsSha(delta) {
  const canonical = delta
    .map((t) => `${t.role || ""}:${redactCredentials(String(t.rawText ?? t.content ?? "").trim())}`)
    .filter((line) => line !== ":")
    .join("\n");
  if (!canonical) return "";
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function createZeroMemHooks(engine, { cursorFilePath = null } = {}) {
  const resolvedCursorFile = resolveCursorFilePath(engine, cursorFilePath);
  const persistedCursors = loadCursors(resolvedCursorFile);
  const sessionState = new Map(); // sessionId -> { lastId, recentIds, lastTailSha, inFlight }

  function stateFor(sessionId) {
    let st = sessionState.get(sessionId);
    if (!st) {
      const disk = persistedCursors.get(sessionId);
      st = {
        lastId: disk?.lastId || "",
        recentIds: disk?.recentIds ? [...disk.recentIds] : [],
        lastTailSha: disk?.lastTailSha || "",
        inFlight: false,
      };
      sessionState.set(sessionId, st);
    }
    return st;
  }

  function rememberCursor(sessionId, ingestedTurns) {
    if (!Array.isArray(ingestedTurns) || !ingestedTurns.length) return;
    const st = stateFor(sessionId);
    const tail = ingestedTurns[ingestedTurns.length - 1];
    const nextIds = [...st.recentIds];
    for (const t of ingestedTurns) {
      if (t?.id && nextIds[nextIds.length - 1] !== t.id) {
        nextIds.push(t.id);
      }
    }
    const trimmedIds = nextIds.slice(-RECENT_IDS_KEEP);
    const nextTailSha = turnTailSha(tail);
    st.lastId = tail.id;
    st.recentIds = trimmedIds;
    st.lastTailSha = nextTailSha;

    persistedCursors.set(sessionId, {
      lastId: st.lastId,
      recentIds: [...st.recentIds],
      lastTailSha: st.lastTailSha,
      updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    // Best-effort atomic disk write; silent fail-open on I/O errors
    saveCursors(resolvedCursorFile, persistedCursors);
  }

  function shouldHandle(agent, cfg = null) {
    if (!agent?.session?.header) return false;
    if (agent.session.header.origin === "subagent") return false;
    const activeCfg = cfg || (typeof engine?.getConfig === "function" ? engine.getConfig() : null);
    if (activeCfg && isExcludedCwd(agent.session.header.cwd, activeCfg.excludeCwds)) {
      return false;
    }
    return true;
  }

  return {
    sessionStart({ agent }) {
      try {
        const cfg = engine.getConfig();
        if (!shouldHandle(agent, cfg)) return;
        stateFor(String(agent.session.header.id || "default"));
      } catch {
        // fail-open
      }
    },

    async preStep({ agent, signal }, next) {
      const decision = await next();
      try {
        if (!decision || decision.kind !== "enter" || signal?.aborted) return decision;
        const cfg = engine.getConfig();
        if (!cfg.autoRecall) return decision;
        if (!shouldHandle(agent, cfg)) return decision;

        const existingMsgs = Array.isArray(decision.messages) ? decision.messages : [];
        if (existingMsgs.some((m) => m?.source?.kind === `plugin:${PLUGIN_ID}`)) {
          return decision;
        }

        const prompt = extractPromptText(existingMsgs, { customRules: cfg.stripRules });
        if (!prompt || prompt.length < cfg.recallMinQueryChars || TRIVIAL_PROMPT_RE.test(prompt)) {
          return decision;
        }

        const ns = deriveWorkspaceNamespace(agent.session.header.cwd, cfg);
        // Default: strictly search current namespace only (no cross-namespace bleed);
        // cross-namespace fallback is strictly opt-in via `autoRecallCrossNamespace: true`.
        let hits = engine.recall(prompt, {
          ns,
          limit: cfg.recallMaxItems,
        });
        if (!hits.length && cfg.namespaceMode === "workspace" && cfg.autoRecallCrossNamespace === true) {
          hits = engine.recall(prompt, {
            ns: null,
            limit: Math.min(cfg.recallMaxItems, 4),
          });
        }
        if (!hits.length) return decision;

        const injection = formatRecallInjection(hits, ns, {
          maxChars: cfg.recallMaxChars ?? 2400,
        });
        if (!injection) return decision;
        engine.runtimeMetrics.autoRecalls += 1;
        engine.runtimeMetrics.lastRecallAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
        engine.runtimeMetrics.lastRecallHits = hits.length;
        if (typeof engine.pulseActivity === "function") {
          engine.pulseActivity("recall", "召回", 1800);
        } else if (typeof engine.notifyRuntimeUpdate === "function") {
          engine.notifyRuntimeUpdate();
        }
        // Always append at the END of decision.messages to preserve LLM prompt prefix caching
        return {
          ...decision,
          kind: "enter",
          messages: [...existingMsgs, buildInjectionMessage(injection)],
        };
      } catch (err) {
        engine.runtimeMetrics.lastError = String(err?.message || err).slice(0, 200);
        return decision;
      }
    },

    async turnStopping({ agent }) {
      try {
        const cfg = engine.getConfig();
        if (!cfg.autoRemember) return;
        if (!shouldHandle(agent, cfg)) return;

        const sessionId = String(agent.session.header.id || "default");
        const st = stateFor(sessionId);
        if (st.inFlight) return;

        const turns = readDshTranscriptTurns(getSessionEvents(agent.session), {
          customRules: cfg.stripRules,
          filterInjectedAssistant: cfg.filterInjectedAssistant !== false,
        });
        const minMessages = Math.max(2, (Number(cfg.rememberMinTurns) || 1) * 2);
        const delta = computeDeltaTurns(turns, st, { minMessages });
        if (delta.length < minMessages) {
          return;
        }

        // Only ingest when there is at least one user turn + one assistant turn in the delta
        const hasUser = delta.some((t) => t.role === "user");
        const hasAssistant = delta.some((t) => t.role === "assistant");
        if (!hasUser || !hasAssistant) return;

        const ns = deriveWorkspaceNamespace(agent.session.header.cwd, cfg);
        const rawContentSha256 = computeRawTurnsSha(delta);
        const ingestPayload = delta.map((t) => ({ role: t.role, content: t.content }));
        st.inFlight = true;

        // Fire-and-forget background ingestion so host turn completion is never blocked
        void engine
          .remember(ingestPayload, {
            ns,
            sourceId: `dsh-session:${sessionId}`,
            rawContentSha256: rawContentSha256 || null,
          })
          .then((res) => {
            rememberCursor(sessionId, delta);
            engine.runtimeMetrics.autoRemembers += 1;
            engine.runtimeMetrics.lastAutoRememberFacts = Number(res?.saved || 0);
            const fb = Number(res?.pass_fallback || 0);
            engine.runtimeMetrics.lastAutoRememberFallback = fb;
            if (fb > 0) {
              engine.runtimeMetrics.autoRememberFallbacks =
                Number(engine.runtimeMetrics.autoRememberFallbacks || 0) + fb;
            }
            engine.runtimeMetrics.lastAutoRememberError = "";
            if (typeof engine.notifyRuntimeUpdate === "function") {
              engine.notifyRuntimeUpdate({ statsDirty: Boolean(res?.saved) });
            }
          })
          .catch((err) => {
            const msg = String(err?.message || err).slice(0, 240);
            engine.runtimeMetrics.autoRememberErrors += 1;
            engine.runtimeMetrics.lastError = msg;
            engine.runtimeMetrics.lastAutoRememberError = msg;
            if (typeof engine.notifyRuntimeUpdate === "function") {
              engine.notifyRuntimeUpdate();
            }
          })
          .finally(() => {
            st.inFlight = false;
          });
      } catch (err) {
        engine.runtimeMetrics.lastError = String(err?.message || err).slice(0, 240);
      }
    },

    disposed({ agent }) {
      try {
        const sid = String(agent?.session?.header?.id || "");
        if (sid) sessionState.delete(sid);
      } catch {
        // fail-open
      }
    },
  };
}

export function attachZeroMemHooks(ctx, engine) {
  const hooks = createZeroMemHooks(engine);
  const disposers = [];
  if (typeof ctx?.on === "function") {
    disposers.push(ctx.on("agent/session-start", hooks.sessionStart));
    disposers.push(ctx.on("agent/pre-step", hooks.preStep, { prepend: true }));
    disposers.push(ctx.on("agent/turn-stopping", hooks.turnStopping));
    disposers.push(ctx.on("agent/disposed", hooks.disposed));
  }
  return () => {
    for (const d of disposers) {
      if (typeof d === "function") {
        try {
          d();
        } catch {
          // ignore
        }
      }
    }
  };
}
