/**
 * Zero-dependency opt-in auto-updater for @imliulian/dsh-zeromem (Scheme 1 — upgrade-resilient):
 * - Checks npm registry latest stable version (`X.Y.Z`), throttled to once per 12h.
 * - Never blocks DSH startup, never uploads user data, fails silently when offline.
 * - Respects user snooze ("下次再说", 24h), config toggle (`autoUpdateCheck`), and `ZEROMEM_NO_UPDATE_CHECK=1`.
 * - Scheme 1 execution safety (never corrupts pnpm hardlinks or Desktop profile locks):
 *   - Non-desktop DSH CLI/Web profiles with resolvable `dsh` CLI: runs `dsh plugin --profile <name> update @imliulian/dsh-zeromem`.
 *   - DSH Desktop (`desktop` profile): displays update prompt with one-click guidance to DSH Settings -> Plugins -> Update + copyable command.
 *   - Local `link:` git dev checkouts or unresolvable CLI: provides safe manual command without mutating files.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@imliulian/dsh-zeromem";
export const NPM_LATEST_URL = "https://registry.npmjs.org/@imliulian%2Fdsh-zeromem/latest";
export const RELEASE_TAG_URL_BASE = "https://github.com/IMLIULIAN/dsh-zeromem/releases/tag/v";

export const CHECK_INTERVAL_MS = 12 * 3600 * 1000;
export const SNOOZE_DURATION_MS = 24 * 3600 * 1000;

const STABLE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const SAFE_PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PROFILE_PATH_RE = /[\\/]profiles[\\/]([^\\/]+)[\\/]/i;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PKG_DIR = path.resolve(__dirname, "..");

export function parseStableSemver(raw) {
  const m = STABLE_SEMVER_RE.exec(String(raw || "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function normalizeStableVersion(raw) {
  const parsed = parseStableSemver(raw);
  return parsed ? `${parsed[0]}.${parsed[1]}.${parsed[2]}` : "";
}

export function isNewerVersion(latest, current) {
  const a = parseStableSemver(latest);
  const b = parseStableSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function readCurrentPluginVersion(pkgDir = DEFAULT_PKG_DIR) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    return normalizeStableVersion(raw?.version) || String(raw?.version || "0.0.0");
  } catch {
    return "0.0.0";
  }
}

export function isEnvUpdateCheckDisabled(env = process.env) {
  const raw = String(env?.ZEROMEM_NO_UPDATE_CHECK || "").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(raw);
}

export function defaultUpdateStatePath(configPath = "") {
  if (configPath) {
    return path.join(path.dirname(configPath), "dsh-update-state.json");
  }
  return path.join(DEFAULT_PKG_DIR, ".dsh-update-state.json");
}

export function loadUpdateState(statePath) {
  const base = {
    lastCheckedAt: 0,
    latestVersion: "",
    releaseUrl: "",
    snoozedVersion: "",
    snoozeUntil: 0,
  };
  if (!statePath || !fs.existsSync(statePath)) return base;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { ...base, ...parsed };
    }
  } catch {
    // ignore corrupt state
  }
  return base;
}

export function saveUpdateState(statePath, state) {
  if (!statePath) return;
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(statePath)}.tmp.${process.pid}.${Date.now()}`);
  const text = `${JSON.stringify(state, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, statePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function snoozePluginUpdate(version, { statePath, hours = 24, now = Date.now() } = {}) {
  const clean = normalizeStableVersion(version) || String(version || "").trim();
  const state = loadUpdateState(statePath);
  state.snoozedVersion = clean;
  state.snoozeUntil = Number(now) + Math.max(1, Number(hours) || 24) * 3600 * 1000;
  saveUpdateState(statePath, state);
  return {
    ok: true,
    snoozed_version: state.snoozedVersion,
    snooze_until: state.snoozeUntil,
  };
}

function extractProfileFromArgv(argv = []) {
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || "");
    if ((a === "--profile" || a === "-p") && argv[i + 1]) {
      const val = String(argv[i + 1]).trim();
      if (SAFE_PROFILE_RE.test(val)) return val;
    } else if (a.startsWith("--profile=")) {
      const val = a.slice("--profile=".length).trim();
      if (SAFE_PROFILE_RE.test(val)) return val;
    }
  }
  return "";
}

function resolveDshRunner({ argv = process.argv, env = process.env, platform = process.platform } = {}) {
  // 1) Prefer the running JS entrypoint if the current Node process was launched via DSH CLI
  const entry = String(argv?.[1] || "").trim();
  if (entry && /\.(?:[cm]?js)$/i.test(entry) && /dsh/i.test(entry) && fs.existsSync(entry)) {
    return {
      exec: process.execPath,
      prefixArgs: [entry],
      kind: "node-entry",
    };
  }

  // 2) Search PATH for a standalone `dsh` binary (POSIX) or `dsh.cmd` (Windows)
  const rawPath = String(env?.PATH || env?.Path || "");
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  const candidates = platform === "win32" ? ["dsh.exe", "dsh.cmd"] : ["dsh"];
  for (const d of dirs) {
    for (const name of candidates) {
      const full = path.join(d, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          if (platform === "win32" && name.toLowerCase().endsWith(".cmd")) {
            return {
              exec: env?.ComSpec || "cmd.exe",
              prefixArgs: ["/d", "/s", "/c", full],
              kind: "win-cmd",
            };
          }
          return {
            exec: full,
            prefixArgs: [],
            kind: "bin",
          };
        }
      } catch {
        // ignore inaccessible PATH entries
      }
    }
  }
  return null;
}

export function detectDshUpdateMode({
  pkgDir = DEFAULT_PKG_DIR,
  argv = process.argv,
  env = process.env,
  platform = process.platform,
  runnerSpec = undefined,
} = {}) {
  const resolvedPkg = path.resolve(pkgDir);

  // Local git checkout (`link:`) must never be overwritten by `dsh plugin update`
  if (fs.existsSync(path.join(resolvedPkg, ".git"))) {
    return {
      mode: "dev-link",
      profile: "",
      can_auto_update: false,
      runnerSpec: null,
      command: "git pull --ff-only",
      guidance: "当前处于本地开发链接模式（link:），请在源码仓库中手动更新。",
    };
  }

  let profile = "";
  const envProf = String(env?.DSH_PROFILE || "").trim();
  if (SAFE_PROFILE_RE.test(envProf)) {
    profile = envProf;
  } else {
    profile = extractProfileFromArgv(argv);
  }
  if (!profile) {
    const m = PROFILE_PATH_RE.exec(resolvedPkg);
    if (m && SAFE_PROFILE_RE.test(m[1])) {
      profile = m[1];
    }
  }

  // Scheme 1: DSH Desktop (`desktop` profile) uses guided Settings -> Plugins -> Update
  if (profile.toLowerCase() === "desktop") {
    return {
      mode: "desktop-managed",
      profile,
      can_auto_update: false,
      runnerSpec: null,
      command: `dsh plugin --profile desktop update ${PACKAGE_NAME}`,
      guidance:
        "DSH 桌面端请在「设置 → 插件」中找到零忆点击「更新」（或彻底退出桌面端后使用桌面端自带 CLI 执行下方命令）。",
    };
  }

  if (profile) {
    const spec = runnerSpec !== undefined ? runnerSpec : resolveDshRunner({ argv, env, platform });
    const cmd = `dsh plugin --profile ${profile} update ${PACKAGE_NAME}`;
    if (spec) {
      return {
        mode: "cli-auto",
        profile,
        can_auto_update: true,
        runnerSpec: spec,
        command: cmd,
        guidance: "",
      };
    }
    return {
      mode: "manual-guided",
      profile,
      can_auto_update: false,
      runnerSpec: null,
      command: cmd,
      guidance: "未定位到可调用的 dsh CLI，请复制下方命令在终端执行更新。",
    };
  }

  return {
    mode: "manual-guided",
    profile: "",
    can_auto_update: false,
    runnerSpec: null,
    command: `dsh plugin update ${PACKAGE_NAME}`,
    guidance: "请前往 DSH「设置 → 插件」点击更新，或在终端运行下方命令。",
  };
}

async function defaultFetchNpmLatest(timeoutMs = 5_000) {
  const res = await fetch(NPM_LATEST_URL, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(Math.max(1_000, Number(timeoutMs) || 5_000)),
  });
  if (!res.ok) {
    throw new Error(`npm registry HTTP ${res.status}`);
  }
  return await res.json();
}

export async function checkForPluginUpdate({
  currentVersion = "",
  autoCheck = true,
  force = false,
  statePath = "",
  pkgDir = DEFAULT_PKG_DIR,
  argv = process.argv,
  env = process.env,
  platform = process.platform,
  runnerSpec = undefined,
  timeoutMs = 5_000,
  now = Date.now(),
  fetcher = null,
} = {}) {
  const cur = normalizeStableVersion(currentVersion || readCurrentPluginVersion(pkgDir)) || "0.0.0";
  const envInfo = detectDshUpdateMode({ pkgDir, argv, env, platform, runnerSpec });
  const effectiveAuto = Boolean(autoCheck) && !isEnvUpdateCheckDisabled(env);
  const state = loadUpdateState(statePath);

  if (!force && !effectiveAuto) {
    return {
      status: "disabled",
      current_version: cur,
      latest_version: String(state.latestVersion || ""),
      update_available: false,
      should_prompt: false,
      snoozed: false,
      auto_check: false,
      mode: envInfo.mode,
      profile: envInfo.profile,
      can_auto_update: envInfo.can_auto_update,
      command: envInfo.command,
      guidance: envInfo.guidance,
      release_url: state.releaseUrl || "",
      from_cache: true,
    };
  }

  const cachedLatest = normalizeStableVersion(state.latestVersion);
  const useCache = !force && Boolean(cachedLatest) && now - Number(state.lastCheckedAt || 0) < CHECK_INTERVAL_MS;

  let latest = cachedLatest;
  let releaseUrl = String(state.releaseUrl || "");
  let fromCache = useCache;

  if (!useCache) {
    const fetchFn = fetcher || defaultFetchNpmLatest;
    try {
      const data = await fetchFn(timeoutMs);
      latest = normalizeStableVersion(data?.version);
      if (!latest) {
        throw new Error(`Invalid version from registry: ${String(data?.version || "")}`);
      }
      releaseUrl = `${RELEASE_TAG_URL_BASE}${latest}`;
      state.lastCheckedAt = Number(now);
      state.latestVersion = latest;
      state.releaseUrl = releaseUrl;
      saveUpdateState(statePath, state);
      fromCache = false;
    } catch (err) {
      return {
        status: "offline",
        current_version: cur,
        latest_version: cachedLatest,
        update_available: false,
        should_prompt: false,
        snoozed: false,
        auto_check: effectiveAuto,
        mode: envInfo.mode,
        profile: envInfo.profile,
        can_auto_update: envInfo.can_auto_update,
        command: envInfo.command,
        guidance: envInfo.guidance,
        release_url: releaseUrl,
        from_cache: false,
        error: String(err?.message || err).slice(0, 180),
      };
    }
  }

  const updateAvailable = isNewerVersion(latest, cur);
  const snoozedVer = normalizeStableVersion(state.snoozedVersion);
  const isSnoozed = updateAvailable && snoozedVer === latest && now < Number(state.snoozeUntil || 0);
  const shouldPrompt = updateAvailable && (Boolean(force) || !isSnoozed);

  return {
    status: updateAvailable ? "update_available" : "up_to_date",
    current_version: cur,
    latest_version: latest,
    update_available: updateAvailable,
    should_prompt: shouldPrompt,
    snoozed: isSnoozed,
    auto_check: effectiveAuto,
    mode: envInfo.mode,
    profile: envInfo.profile,
    can_auto_update: envInfo.can_auto_update,
    command: envInfo.command,
    guidance: envInfo.guidance,
    release_url: releaseUrl || (latest ? `${RELEASE_TAG_URL_BASE}${latest}` : ""),
    from_cache: fromCache,
  };
}

function runExecFile(execPath, args, timeoutMs = 180_000) {
  return new Promise((resolve) => {
    execFile(
      execPath,
      args,
      {
        timeout: Math.max(5_000, Number(timeoutMs) || 180_000),
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({
          code,
          stdout: String(stdout || ""),
          stderr: String(stderr || err?.message || ""),
        });
      }
    );
  });
}

export async function applyPluginUpdate({
  targetVersion = "",
  statePath = "",
  pkgDir = DEFAULT_PKG_DIR,
  argv = process.argv,
  env = process.env,
  platform = process.platform,
  runnerSpec = undefined,
  runner = null,
  timeoutMs = 180_000,
} = {}) {
  const cleanVer = targetVersion ? normalizeStableVersion(targetVersion) : "";
  if (targetVersion && !cleanVer) {
    return {
      ok: false,
      manual_required: false,
      mode: "unknown",
      profile: "",
      target_version: String(targetVersion),
      restart_required: false,
      message: "无效的目标版本号",
      error: `invalid-version: ${targetVersion}`,
    };
  }

  const envInfo = detectDshUpdateMode({ pkgDir, argv, env, platform, runnerSpec });
  if (!envInfo.can_auto_update || !envInfo.runnerSpec) {
    return {
      ok: false,
      manual_required: true,
      mode: envInfo.mode,
      profile: envInfo.profile,
      target_version: cleanVer,
      restart_required: false,
      command: envInfo.command,
      guidance: envInfo.guidance,
      message: envInfo.guidance,
    };
  }

  const execArgs = [
    ...envInfo.runnerSpec.prefixArgs,
    "plugin",
    "--profile",
    envInfo.profile,
    "update",
    PACKAGE_NAME,
  ];
  const runFn = runner || runExecFile;
  const res = await runFn(envInfo.runnerSpec.exec, execArgs, timeoutMs);
  const combined = `${res.stdout}\n${res.stderr}`;

  if (res.code !== 0) {
    const cooldownHint = /minimumReleaseAge|minimum-release-age/i.test(combined)
      ? "（检测到 pnpm 发布冷却期拦截，请在 profile 的 pnpm-workspace.yaml 中将 @imliulian/dsh-zeromem 加入 minimumReleaseAgeExclude）"
      : "";
    return {
      ok: false,
      manual_required: true,
      mode: envInfo.mode,
      profile: envInfo.profile,
      target_version: cleanVer,
      restart_required: false,
      command: envInfo.command,
      guidance: `自动更新未成功${cooldownHint}，可复制命令在终端重试。`,
      message: `自动更新未成功${cooldownHint}`,
      error: (res.stderr || res.stdout).trim().slice(0, 240),
    };
  }

  const state = loadUpdateState(statePath);
  state.snoozedVersion = "";
  state.snoozeUntil = 0;
  saveUpdateState(statePath, state);

  return {
    ok: true,
    manual_required: false,
    mode: envInfo.mode,
    profile: envInfo.profile,
    target_version: cleanVer,
    restart_required: true,
    command: envInfo.command,
    message: cleanVer
      ? `已更新至 @imliulian/dsh-zeromem@${cleanVer}，重启 DSH 后生效。`
      : "已完成插件更新，重启 DSH 后生效。",
  };
}
