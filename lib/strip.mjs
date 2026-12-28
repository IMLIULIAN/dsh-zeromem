/**
 * Extensible injection-stripping rule table, assistant-injection heuristics, and CWD exclusion matcher.
 *
 * Addresses Issue #2 Sections 3 & 5:
 * - Prevents ZeroMem from ingesting host/other-plugin injected status blocks, writing prompts,
 *   background notices, or channel headers as factual memories (especially under `role: "assistant"`).
 * - Supports user-configured `stripRules` (literals, `/regex/flags`, or structured rule objects)
 *   compiled fail-open so invalid user patterns never break the host loop.
 * - Matches `excludeCwds` across Windows and POSIX paths cleanly (folder names, prefixes, globs, or regex).
 */

export const DEFAULT_STRIP_RULES = Object.freeze([
  Object.freeze({
    id: "zeromem_recall_block",
    pattern: "<!--\\s*zeromem-recall:begin\\s*-->[\\s\\S]*?<!--\\s*zeromem-recall:end\\s*-->",
    flags: "g",
    mode: "strip",
    role: "all",
    description: "ZeroMem auto-recall injection block",
  }),
  Object.freeze({
    id: "ledger_context_ref_block",
    pattern: "<!--\\s*ledger-context-ref:begin\\s*-->[\\s\\S]*?<!--\\s*ledger-context-ref:end\\s*-->",
    flags: "gi",
    mode: "strip",
    role: "all",
    description: "Ledger / SelfAmber ephemeral context reference block",
  }),
  Object.freeze({
    id: "system_xml_context_blocks",
    pattern:
      "<(?:system-reminder|system_reminder|system-context|injected-context|plugin-context|memory-context|event-directory-evidence)\\b[^>]*>[\\s\\S]*?<\\/(?:system-reminder|system_reminder|system-context|injected-context|plugin-context|memory-context|event-directory-evidence)>",
    flags: "gi",
    mode: "strip",
    role: "all",
    description: "XML-wrapped system/plugin context blocks",
  }),
  Object.freeze({
    id: "host_background_notice",
    pattern:
      "[（(]\\s*(?:上面|以上)是(?:系统|宿主|背景|插件)给的(?:背景|提示|信息|说明)[^）)\\n]{0,120}[）)]\\s*",
    flags: "g",
    mode: "strip",
    role: "all",
    description: "Host background disclaimer line",
  }),
  Object.freeze({
    id: "channel_source_header",
    pattern: "^[ \\t]*【[^】\\n]{1,40}「[^」\\n]{1,60}」[，,]\\s*chatId\\s+[^\\s】\\n]+】\\s*\\n?",
    flags: "gm",
    mode: "strip",
    role: "all",
    description: "Messaging channel origin header",
  }),
  Object.freeze({
    id: "plugin_status_block",
    pattern:
      "^[ \\t]*[（(][^）)\\n]{4,180}(?:只读|状态|系统|背景|勿回|不要回|不用回|提示)[^）)\\n]*[）)]\\s*\\n[ \\t]*\\[状态(?:[·•:\\s][^\\]]{1,40})?\\][^\\n]*\\n?",
    flags: "gm",
    mode: "strip",
    role: "all",
    description: "Plugin read-only notice followed by [状态·...] key-value line",
  }),
  Object.freeze({
    id: "plugin_status_kv_line",
    pattern: "^[ \\t]*\\[状态[·•:][^\\]]{1,40}\\]\\s*[^\\n]*[｜|][^\\n]*\\n?",
    flags: "gm",
    mode: "strip",
    role: "all",
    description: "Standalone [状态·...] pipe-delimited status line",
  }),
  Object.freeze({
    id: "handoff_envelope",
    pattern: "<!--\\s*handoff-key:[^>]+-->[\\s\\S]*?(?:接班指令\\s*[:：][^\\n]*|$)",
    flags: "gi",
    mode: "strip",
    role: "all",
    description: "Automatic session handoff envelope",
  }),
]);

const MAX_CUSTOM_RULES = 64;
const MAX_RULE_PATTERN_CHARS = 400;
const ALLOWED_FLAGS_RE = /^[gimsuy]*$/;

const ASSISTANT_PAREN_HEAD_RE =
  /^[ \t]*[（(]([^）)\n]{4,200})[）)](?:\s*\n([\s\S]*))?$/;
const SYSTEM_TONE_CUES_RE =
  /(?:系统给的|宿主|只读(?:状态|说明|背景|参考)|不是对方说的话|不用回(?:它|复)?|不要回(?:复|应)?|请勿提及|自动注入|供参考|状态栏|以下为系统|背景说明|system\s+(?:note|context|background)|read-only\s+(?:state|status|context)|do\s+not\s+reply|injected\s+by)/i;
const STRUCTURED_META_BODY_RE =
  /^(?:[ \t]*\[[^\]\n]{2,40}\][^\n]*(?:\n|$)){1,8}$/;
const WRITING_HINT_HEAD_RE =
  /^(?:(?:回复时请|写作要求|写法提示|回复规范|输出规范|扮演要求|系统提示|注意[:：]|请严格遵守|请保持|不要在回复中|严禁在回复中|\[(?:写作提示|写法提示|系统提示|System\s*Note|Style\s*Hint)\]))/i;
const TRAILING_BRACKET_NOTE_RE = /\[[^\]\n]{4,180}\][。！!.）)]*\s*$/;
const META_PROMPT_CUES_RE =
  /(?:第一人称|第二人称|第三人称|人设|提示词|系统指令|不要提及|不要透露|不要打破|字数控制|口吻|语气保持|按以下规则|严禁输出|必须使用|OOC|roleplay|prompt)/i;

function escapeRegexLiteral(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseRegexLiteral(raw) {
  const s = String(raw || "").trim();
  if (!s.startsWith("/") || s.length < 2) return null;
  const lastSlash = s.lastIndexOf("/");
  if (lastSlash <= 0) return null;
  const body = s.slice(1, lastSlash);
  const flags = s.slice(lastSlash + 1);
  if (!body || body.length > MAX_RULE_PATTERN_CHARS || !ALLOWED_FLAGS_RE.test(flags)) return null;
  return { pattern: body, flags: flags.includes("g") ? flags : `${flags}g` };
}

function compileSingleRule(raw, idx) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_RULE_PATTERN_CHARS) return null;
    const asRe = parseRegexLiteral(trimmed);
    try {
      const regex = asRe
        ? new RegExp(asRe.pattern, asRe.flags)
        : new RegExp(escapeRegexLiteral(trimmed), "g");
      return {
        id: `custom_${idx}`,
        regex,
        mode: "strip",
        role: "all",
      };
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object") return null;
  if (raw.enabled === false) return null;
  const rawPattern = String(raw.pattern || "").trim();
  if (!rawPattern || rawPattern.length > MAX_RULE_PATTERN_CHARS) return null;
  const mode = String(raw.mode || "strip").trim().toLowerCase() === "drop" ? "drop" : "strip";
  const rawRole = String(raw.role || "all").trim().toLowerCase();
  const role = rawRole === "user" || rawRole === "assistant" ? rawRole : "all";
  let flags = String(raw.flags ?? "g").trim();
  if (!ALLOWED_FLAGS_RE.test(flags)) flags = "g";
  if (mode === "strip" && !flags.includes("g")) flags += "g";
  try {
    const regex = new RegExp(rawPattern, flags);
    return {
      id: String(raw.id || `rule_${idx}`).trim().slice(0, 64) || `rule_${idx}`,
      regex,
      mode,
      role,
    };
  } catch {
    return null;
  }
}

const COMPILED_DEFAULT_RULES = Object.freeze(
  DEFAULT_STRIP_RULES.map((r, i) => compileSingleRule(r, i)).filter(Boolean)
);

/**
 * Compile built-in + optional user strip rules (fail-open on malformed regexes).
 */
export function compileStripRules(customRules = []) {
  if (!Array.isArray(customRules) || !customRules.length) {
    return COMPILED_DEFAULT_RULES;
  }
  const out = [...COMPILED_DEFAULT_RULES];
  const capped = customRules.slice(0, MAX_CUSTOM_RULES);
  for (let i = 0; i < capped.length; i++) {
    const compiled = compileSingleRule(capped[i], i);
    if (compiled) out.push(compiled);
  }
  return out;
}

/**
 * High-precision heuristic detecting host/other-plugin synthetic injections disguised as `role: "assistant"`.
 */
export function looksLikeInjectedAssistantTurn(text) {
  const s = String(text || "").trim();
  if (!s) return false;

  // Pattern A: Leading parenthesized system/read-only notice (alone or followed solely by [...] status lines)
  const parenMatch = ASSISTANT_PAREN_HEAD_RE.exec(s);
  if (parenMatch) {
    const headInside = parenMatch[1] || "";
    const rest = (parenMatch[2] || "").trim();
    if (SYSTEM_TONE_CUES_RE.test(headInside)) {
      if (!rest || STRUCTURED_META_BODY_RE.test(rest)) {
        return true;
      }
    }
  }

  // Pattern B: Imperative writing-hint / prompt-rule block ending with [supplementary note] or containing meta-prompt cues
  if (s.length <= 1200 && WRITING_HINT_HEAD_RE.test(s)) {
    if (TRAILING_BRACKET_NOTE_RE.test(s) || META_PROMPT_CUES_RE.test(s)) {
      return true;
    }
  }

  // Pattern C: Pure bracketed system/status directive (e.g., "[状态·第一人称] 体力 80｜心情 平静")
  if (s.length <= 400 && /^\[(?:状态|系统|背景|提示|写法|写作|状态栏|System|Status|Context)[^\]]{0,40}\]/.test(s)) {
    if (/[｜|]/.test(s) || SYSTEM_TONE_CUES_RE.test(s) || META_PROMPT_CUES_RE.test(s)) {
      return true;
    }
  }

  return false;
}

/**
 * Strip injected memory/host/plugin blocks from one turn and optionally drop synthetic assistant injections.
 */
export function stripTurnText(
  text,
  { role = "all", customRules = null, filterInjectedAssistant = false } = {}
) {
  let out = String(text || "");
  if (!out.trim()) return { text: "", dropped: false, matchedRules: [] };

  const rules = Array.isArray(customRules) && customRules.length
    ? compileStripRules(customRules)
    : COMPILED_DEFAULT_RULES;
  const normRole = String(role || "all").trim().toLowerCase();
  const matchedRules = [];

  // Check heuristic before stripping if assistant turn is purely a plugin prompt/status block
  if (filterInjectedAssistant && normRole === "assistant" && looksLikeInjectedAssistantTurn(out)) {
    return { text: "", dropped: true, matchedRules: ["heuristic:assistant_injection"] };
  }

  for (const rule of rules) {
    if (rule.role !== "all" && normRole !== "all" && rule.role !== normRole) continue;
    rule.regex.lastIndex = 0;
    if (rule.mode === "drop") {
      if (rule.regex.test(out)) {
        matchedRules.push(rule.id);
        return { text: "", dropped: true, matchedRules };
      }
    } else {
      const next = out.replace(rule.regex, "");
      if (next !== out) {
        matchedRules.push(rule.id);
        out = next;
      }
    }
  }

  out = out.trim();
  if (filterInjectedAssistant && normRole === "assistant" && out && looksLikeInjectedAssistantTurn(out)) {
    matchedRules.push("heuristic:assistant_injection");
    return { text: "", dropped: true, matchedRules };
  }

  return { text: out, dropped: false, matchedRules };
}

/**
 * Backward-compatible helper stripping ZeroMem & known host/plugin injection blocks.
 */
export function stripInjectedMemory(text, options = {}) {
  return stripTurnText(text, options).text;
}

/**
 * Normalize a config patch list of `stripRules` into safe validated strings or rule objects.
 */
export function sanitizeStripRules(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (out.length >= MAX_CUSTOM_RULES) break;
    if (typeof item === "string") {
      const s = item.trim();
      if (s && s.length <= MAX_RULE_PATTERN_CHARS) out.push(s);
    } else if (item && typeof item === "object") {
      const pattern = String(item.pattern || "").trim();
      if (!pattern || pattern.length > MAX_RULE_PATTERN_CHARS) continue;
      const mode = String(item.mode || "strip").trim().toLowerCase() === "drop" ? "drop" : "strip";
      const rawRole = String(item.role || "all").trim().toLowerCase();
      const role = rawRole === "user" || rawRole === "assistant" ? rawRole : "all";
      const flags = ALLOWED_FLAGS_RE.test(String(item.flags ?? "g").trim())
        ? String(item.flags ?? "g").trim()
        : "g";
      const entry = {
        pattern,
        flags,
        mode,
        role,
      };
      if (item.id && String(item.id).trim()) entry.id = String(item.id).trim().slice(0, 64);
      if (item.enabled === false) entry.enabled = false;
      out.push(entry);
    }
  }
  return out;
}

/**
 * Normalize `excludeCwds` list (folder names, absolute/relative path prefixes, globs, or `/regex/flags`).
 */
export function sanitizeExcludeCwds(raw) {
  if (typeof raw === "string") {
    raw = raw.split(/[\r\n,]+/);
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= 64) break;
    const s = String(item || "").trim();
    if (!s || s.length > 260) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function normalizePathForMatch(p) {
  return String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
}

/**
 * Check whether a session `cwd` matches any user-configured `excludeCwds` entry.
 *
 * Supported entry formats:
 * - Bare folder name (e.g., `"tavern"`, `"sillytavern"`): matches that exact path segment (case-insensitive).
 * - Path prefix (e.g., `"D:/RP/tavern"`, `"/tmp/scratch"`): matches that directory or any subdirectory.
 * - Glob wildcard (e.g., `"*tavern*"`): wildcard match against normalized path or basename.
 * - Regex literal (e.g., `"/[\\\\/](?:tavern|sillytavern)[\\\\/]?$/i"`): safely evaluated fail-open.
 */
export function isExcludedCwd(cwd, excludeCwds) {
  const normCwd = normalizePathForMatch(cwd);
  if (!normCwd || !Array.isArray(excludeCwds) || !excludeCwds.length) return false;
  const lowCwd = normCwd.toLowerCase();
  const segments = lowCwd.split("/").filter(Boolean);

  for (const rawEntry of excludeCwds) {
    const entry = String(rawEntry || "").trim();
    if (!entry || entry.length > 260) continue;

    // 1. Regex literal: /pattern/flags
    const asRe = parseRegexLiteral(entry);
    if (asRe) {
      try {
        const re = new RegExp(asRe.pattern, asRe.flags.replace(/g/g, ""));
        if (re.test(String(cwd)) || re.test(normCwd)) return true;
      } catch {
        // fail-open
      }
      continue;
    }

    const normEntry = normalizePathForMatch(entry).toLowerCase();
    if (!normEntry) continue;

    // 2. Glob pattern containing `*`
    if (normEntry.includes("*")) {
      const globBody = normEntry.split("*").map(escapeRegexLiteral).join(".*");
      try {
        const globRe = new RegExp(`^${globBody}$`, "i");
        if (globRe.test(lowCwd) || segments.some((seg) => globRe.test(seg))) return true;
      } catch {
        // fail-open
      }
      continue;
    }

    // 3. Explicit path containing `/` or Windows drive `:`
    if (normEntry.includes("/") || normEntry.includes(":")) {
      if (lowCwd === normEntry || lowCwd.startsWith(`${normEntry}/`)) return true;
      continue;
    }

    // 4. Bare directory name -> exact path segment match (case-insensitive)
    if (segments.includes(normEntry)) return true;
  }

  return false;
}
