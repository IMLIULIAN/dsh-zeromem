import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { apply } from "../lib/index.mjs";
import {
  PACKAGE_NAME,
  applyPluginUpdate,
  checkForPluginUpdate,
  detectDshUpdateMode,
  isNewerVersion,
  parseStableSemver,
  snoozePluginUpdate,
} from "../lib/updater.mjs";

function makeTempDir(prefix = "zeromem_upd_") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("SemVer parsing, 12h check cache, 24h snooze, and autoCheck opt-out", async () => {
  assert.deepEqual(parseStableSemver("v0.2.4"), [0, 2, 4]);
  assert.equal(parseStableSemver("0.2.4-rc.1"), null);
  assert.equal(parseStableSemver("0.2.4; rm -rf /"), null);
  assert.equal(isNewerVersion("0.2.4", "0.2.3"), true);
  assert.equal(isNewerVersion("0.10.0", "0.2.9"), true);
  assert.equal(isNewerVersion("0.2.3", "0.2.3"), false);

  const dir = makeTempDir();
  try {
    const statePath = path.join(dir, "dsh-update-state.json");
    const fakePkg = path.join(dir, "profiles", "web", "node_modules", "@imliulian", "dsh-zeromem");
    fs.mkdirSync(fakePkg, { recursive: true });
    let fetchCount = 0;
    const fetcher = async () => {
      fetchCount += 1;
      return { version: "0.3.0" };
    };

    const r1 = await checkForPluginUpdate({
      currentVersion: "0.2.3",
      statePath,
      pkgDir: fakePkg,
      argv: ["node", "app.js"],
      env: {},
      runnerSpec: { exec: "node", prefixArgs: ["dsh.mjs"], kind: "node-entry" },
      now: 1_000_000,
      fetcher,
    });
    assert.equal(r1.status, "update_available");
    assert.equal(r1.update_available, true);
    assert.equal(r1.should_prompt, true);
    assert.equal(r1.mode, "cli-auto");
    assert.equal(r1.profile, "web");
    assert.equal(r1.can_auto_update, true);
    assert.equal(fetchCount, 1);

    // Within 12h uses cache
    const r2 = await checkForPluginUpdate({
      currentVersion: "0.2.3",
      statePath,
      pkgDir: fakePkg,
      argv: ["node", "app.js"],
      env: {},
      runnerSpec: { exec: "node", prefixArgs: ["dsh.mjs"], kind: "node-entry" },
      now: 2_000_000,
      fetcher,
    });
    assert.equal(r2.from_cache, true);
    assert.equal(fetchCount, 1);

    // Snooze ("下次再说") suppresses prompt for 24h
    snoozePluginUpdate("0.3.0", { statePath, hours: 24, now: 2_000_000 });
    const r3 = await checkForPluginUpdate({
      currentVersion: "0.2.3",
      statePath,
      pkgDir: fakePkg,
      argv: ["node", "app.js"],
      env: {},
      runnerSpec: { exec: "node", prefixArgs: ["dsh.mjs"], kind: "node-entry" },
      now: 3_000_000,
      fetcher,
    });
    assert.equal(r3.snoozed, true);
    assert.equal(r3.should_prompt, false);

    // force=true bypasses snooze & cache
    const rForce = await checkForPluginUpdate({
      currentVersion: "0.2.3",
      force: true,
      statePath,
      pkgDir: fakePkg,
      argv: ["node", "app.js"],
      env: {},
      runnerSpec: { exec: "node", prefixArgs: ["dsh.mjs"], kind: "node-entry" },
      now: 3_000_000,
      fetcher,
    });
    assert.equal(rForce.should_prompt, true);
    assert.equal(fetchCount, 2);

    // autoCheck=false or env opt-out disables background check
    const rOff = await checkForPluginUpdate({
      currentVersion: "0.2.3",
      autoCheck: false,
      statePath,
      pkgDir: fakePkg,
      now: 99_000_000,
      fetcher,
    });
    assert.equal(rOff.status, "disabled");
    assert.equal(rOff.should_prompt, false);

    const rEnvOff = await checkForPluginUpdate({
      currentVersion: "0.2.3",
      autoCheck: true,
      env: { ZEROMEM_NO_UPDATE_CHECK: "1" },
      statePath,
      pkgDir: fakePkg,
      now: 99_000_000,
      fetcher,
    });
    assert.equal(rEnvOff.status, "disabled");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Scheme 1 DSH update modes: desktop-managed, dev-link, and cli-auto execution", async () => {
  const dir = makeTempDir();
  try {
    const statePath = path.join(dir, "state.json");

    // 1) Desktop profile -> guided Settings -> Plugins -> Update (never touches pnpm hardlinks)
    const desktopPkg = path.join(dir, "profiles", "desktop", "node_modules", "@imliulian", "dsh-zeromem");
    fs.mkdirSync(desktopPkg, { recursive: true });
    const dMode = detectDshUpdateMode({ pkgDir: desktopPkg, argv: [], env: {} });
    assert.equal(dMode.mode, "desktop-managed");
    assert.equal(dMode.can_auto_update, false);
    const dApply = await applyPluginUpdate({
      targetVersion: "0.3.0",
      statePath,
      pkgDir: desktopPkg,
      argv: [],
      env: {},
    });
    assert.equal(dApply.ok, false);
    assert.equal(dApply.manual_required, true);
    assert.equal(dApply.mode, "desktop-managed");
    assert.ok(dApply.guidance.includes("设置 → 插件"));

    // 2) Local git checkout (link:) -> dev-link safe skip
    const devPkg = path.join(dir, "dev-repo");
    fs.mkdirSync(path.join(devPkg, ".git"), { recursive: true });
    const devMode = detectDshUpdateMode({ pkgDir: devPkg, argv: [], env: {} });
    assert.equal(devMode.mode, "dev-link");
    assert.equal(devMode.can_auto_update, false);

    // 3) Non-desktop CLI/Web profile -> invokes `dsh plugin --profile web update @imliulian/dsh-zeromem`
    const webPkg = path.join(dir, "profiles", "web", "node_modules", "@imliulian", "dsh-zeromem");
    fs.mkdirSync(webPkg, { recursive: true });
    const calls = [];
    const okRes = await applyPluginUpdate({
      targetVersion: "0.3.0",
      statePath,
      pkgDir: webPkg,
      argv: [],
      env: {},
      runnerSpec: { exec: "/usr/bin/node", prefixArgs: ["/opt/dsh/cli.mjs"], kind: "node-entry" },
      runner: async (exec, args) => {
        calls.push({ exec, args });
        return { code: 0, stdout: "updated", stderr: "" };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.restart_required, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      exec: "/usr/bin/node",
      args: ["/opt/dsh/cli.mjs", "plugin", "--profile", "web", "update", PACKAGE_NAME],
    });

    // 4) Reject malformed target version
    const badVer = await applyPluginUpdate({ targetVersion: "0.3.0 && calc", statePath, pkgDir: webPkg });
    assert.equal(badVer.ok, false);
    assert.ok(badVer.error.includes("invalid-version"));

    // 5) Detects pnpm minimumReleaseAge cooldown failure hint
    const coolRes = await applyPluginUpdate({
      targetVersion: "0.3.0",
      statePath,
      pkgDir: webPkg,
      argv: [],
      env: {},
      runnerSpec: { exec: "/usr/bin/node", prefixArgs: ["/opt/dsh/cli.mjs"], kind: "node-entry" },
      runner: async () => ({
        code: 1,
        stdout: "",
        stderr: "ERR_PNPM_NO_MATCHING_VERSION blocked by minimumReleaseAge",
      }),
    });
    assert.equal(coolRes.ok, false);
    assert.ok(coolRes.guidance.includes("minimumReleaseAgeExclude"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Web routes /api/update/* require auth and persist snooze & autoUpdateCheck config", async () => {
  const dir = makeTempDir();
  const prevCfg = process.env.ZEROMEM_DSH_CONFIG;
  process.env.ZEROMEM_DSH_CONFIG = path.join(dir, "dsh-zeromem.json");
  try {
    const routes = new Map();
    let authed = false;
    const root = {
      on() {
        return () => {};
      },
      effect() {},
      inject(deps, cb) {
        if (!deps.includes("webServer")) return;
        cb({
          on() {
            return () => {};
          },
          effect() {},
          get(k) {
            if (k === "connection") {
              return {
                trustedHosts: [],
                requestRejection: () => (authed ? null : { status: 401, message: "unauthorized" }),
              };
            }
            return undefined;
          },
          webServer: {
            register(r) {
              routes.set(r.path, r);
              return () => routes.delete(r.path);
            },
            tapIndex() {
              return () => {};
            },
          },
        });
      },
    };

    apply(root, { dbPath: path.join(dir, "u.db"), autoUpdateCheck: false });
    assert.ok(routes.has("/dsh-zeromem/api/update/check"));
    assert.ok(routes.has("/dsh-zeromem/api/update/snooze"));
    assert.ok(routes.has("/dsh-zeromem/api/update/apply"));
    assert.equal(routes.get("/dsh-zeromem/api/update/apply").auth, "required");

    async function invoke(routePath, { method = "GET", body = null } = {}) {
      const base = routePath.split("?")[0];
      const req = new EventEmitter();
      req.method = method;
      req.url = routePath;
      req.headers = { host: "127.0.0.1:8787" };
      let statusCode = 0;
      const chunks = [];
      const res = {
        writeHead(c) {
          statusCode = c;
        },
        write(ch) {
          if (ch) chunks.push(Buffer.from(ch));
        },
        end(ch) {
          if (ch) chunks.push(Buffer.from(ch));
        },
      };
      const done = routes.get(base).handler(req, res);
      if (body !== null) req.emit("data", Buffer.from(JSON.stringify(body), "utf8"));
      req.emit("end");
      await done;
      return { statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
    }

    // Unauthenticated rejected 401
    const unauth = await invoke("/dsh-zeromem/api/update/check");
    assert.equal(unauth.statusCode, 401);

    // Authenticated with autoUpdateCheck=false returns disabled without network call
    authed = true;
    const chk = await invoke("/dsh-zeromem/api/update/check");
    assert.equal(chk.statusCode, 200);
    assert.equal(chk.json.update.status, "disabled");

    // Snooze persists cleanly
    const snz = await invoke("/dsh-zeromem/api/update/snooze", {
      method: "POST",
      body: { version: "0.3.0", hours: 24 },
    });
    assert.equal(snz.statusCode, 200);
    assert.equal(snz.json.result.snoozed_version, "0.3.0");
  } finally {
    if (prevCfg === undefined) delete process.env.ZEROMEM_DSH_CONFIG;
    else process.env.ZEROMEM_DSH_CONFIG = prevCfg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
