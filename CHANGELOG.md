# Changelog

All notable changes to `@imliulian/dsh-zeromem` will be documented in this file.

## [0.2.6] - 2026-12-28

### Fixed & Hardened (GitHub Issue #2 — Full 7-Point Fix)
- **Message-ID Cursor Persistence (`lib/hooks.mjs`)**:
  - Replaced in-memory message-count cursors with atomic persisted session cursors (`ingest-cursors.json` beside plugin config, temp-file + rename, fail-open) tracking `lastId`, the last 5 `recentIds`, and `lastTailSha`.
  - Eliminates full/tail re-extraction after DSH restarts or context compaction, cleanly handling missing/empty/corrupt cursor files, missing IDs, and unwritable paths.
- **Prefix-Cache-Friendly Tail Injection & Byte-Stable Rendering (`lib/hooks.mjs`)**:
  - Locked `preStep` auto-recall injection strictly to the end of `decision.messages` with duplicate-injection guard.
  - Made `formatRecallInjection` deterministically sort hits and evidence segments (without mutating caller arrays) while preserving `occurred_start`, `替代 #N`, sorted `已被 #M 替代`, and `until_expiry` labels so identical hit sets render byte-for-byte identically across turns.
- **Strict Same-Namespace Auto-Recall, Directory Exclusion & Injection Cap (`lib/hooks.mjs`, `lib/strip.mjs`, `lib/config.mjs`)**:
  - Changed `autoRecallCrossNamespace` default to `false` (empty when the active namespace has no matches, eliminating cross-workspace bleed between coding and roleplay/other sessions).
  - Added `excludeCwds` (`ZEROMEM_EXCLUDE_CWDS`, supporting folder names, path prefixes, globs, and `/regex/flags`, excluding both auto-recall and auto-remember) and `recallMaxChars` (`ZEROMEM_RECALL_MAX_CHARS`, default `2400`) hard character cap.
- **Dual-Threshold Windowing & Fragmented Chatter Skip (`lib/contracts.mjs`, `lib/memory.mjs`, `lib/config.mjs`)**:
  - Added segment-count cap `maxWindowSegments` (default `40`, `ZEROMEM_MAX_WINDOW_SEGMENTS`) to `windowSegments` alongside token budgets so 100+ short turns are never packed into one 4B window.
  - Added `isFragmentedChatterWindow` (`skipChatterWindows: true`, `chatterMinAvgChars: 15`): ultra-short pure-ack/chatter windows without technical anchors still archive raw segments while skipping LLM extraction (`skipped_chatter_windows`).
- **Three-Layer Host/Plugin Injection Stripping & Synthetic Assistant Guard (`lib/strip.mjs`, `lib/hooks.mjs`, `lib/config.mjs`)**:
  - Filters event-level synthetic messages tagged with `plugin:*` / `system` / `ephemeral` / `injected`.
  - Added built-in `DEFAULT_STRIP_RULES` (ZeroMem/SelfAmber blocks, XML system/plugin context tags, host background notices, channel `chatId` headers, `[状态·...]` blocks) plus user-extensible `stripRules` (literals, `/regex/flags`, or structured `strip`/`drop` rules, fail-open on bad regexes) and `looksLikeInjectedAssistantTurn` (`filterInjectedAssistant: true`) to prevent assistant-labelled plugin status/writing-prompt blocks from polluting memory.
- **In-Place Fact Errata Side Table & Pre-Strip Raw-Hash Dedup (`lib/store.mjs`, `lib/memory.mjs`, `lib/tools.mjs`, `lib/web.mjs`, `bin/dsh-zeromem.mjs`, `assets/panel.js`)**:
  - Added lazy independent side tables `fact_revisions` and `document_raw_hashes` (100% SQLite v1 schema parity with Python `zeromem` — core tables, `APP_FORMAT_ID`, `schema_version = 1`, and `SCHEMA_SIG` remain completely untouched).
  - Implemented `updateFactText` (preserving `fact_id`, `doc_id`, `evidence_ids`, and `fact_supersessions` lineage while atomically rebuilding `facts_fts` and recording history), `listFactRevisions`, and `rollbackFactRevision`, exposed via native tool `zeromem_update_fact`, CLI (`edit` / `revisions` / `rollback`), Web API (`/dsh-zeromem/api/fact/{update,revisions,rollback}`), and inline diff editing/rollback in the workbench.
  - Added pre-strip `raw_sha256` dedup lookup so updating `stripRules` never causes historical documents to re-ingest as duplicates.
- **Observable `pass_fallback`, Larger Admission Budget, Truncated-JSON Salvage & Strict Mode (`lib/contracts.mjs`, `lib/memory.mjs`, `lib/store.mjs`, `lib/tools.mjs`, `bin/dsh-zeromem.mjs`, `assets/panel.js`)**:
  - Raised default admission `admitNumPredict` from `768` to `1536` (`ZEROMEM_ADMIT_NUM_PREDICT`) and added `salvageTruncatedVerdicts` to recover complete verdict slots from truncated admission JSON.
  - Exposed explicit `pass_fallback` counts and badges across `remember()`, `stats()`, CLI, native tools, and workbench cards, and added optional `strictAdmission` (`ZEROMEM_STRICT_ADMISSION`) to hold unverified items instead of silently admitting on admission failure.

## [0.2.5] - 2026-12-24

### Upgraded
- **Default Specialist Model Upgraded to `ZeroMem-Core-4B` (`lib/llm.mjs`, `assets/panel.js`, `README*.md`)**:
  - Updated `HF_REPO_ID` and one-click Ollama pull recommendations to **`IMLIULIAN/zeromem-core-4b`** (`:Q8_0` recommended and `:Q4_K_M` imatrix compact), 100% compatible with the V2 dual-task JSON protocol.
  - Updated `PREFERRED_LOCAL_MODELS` and `isV2ModelName` to prefer `zeromem-core:4b*` while preserving automatic fallback and zero-friction compatibility with existing `Qwen3.5-4B-Memory-V2` installations.
  - Verified parity with Python ZeroMem v0.2.3 on the 52k-char `L3-FIX` benchmark (`100.0%` Chinese same-language facts, `-75.8%` indexed text reduction, `5.00%` full-DB combined error rate, `0` secret leaks).

## [0.2.4] - 2026-12-01

### Added
- **Auto-Loop Observability Strip & Live SSE Runtime Updates (`assets/panel.js`, `lib/hooks.mjs`, `lib/memory.mjs`, `lib/web.mjs`)**:
  - Extended `runtimeMetrics` with `lastRecallAt`, `lastRecallHits`, `lastAutoRememberFacts`, and `lastAutoRememberError` (auto-cleared on subsequent successful extraction), streamed live to the workbench over `/dsh-zeromem/api/events` SSE `activity` events via `notifyRuntimeUpdate()`.
  - Added a compact frosted-glass observability strip beneath the Memories metadata row showing live **召回 N** (`zmAutoRecallChip`) and **沉淀 N** (`zmAutoRememberChip`) status pills (click to open Settings; hover tooltips report last trigger time, hit/fact counts, and where DSH renders collapsed `plugin:zeromem` context injections).
  - Surfaces an unobtrusive amber **沉淀受阻** warning badge with a dismissible 1-line error note and quick **去设置** shortcut whenever background fail-open extraction fails (e.g., Ollama offline or unconfigured API), automatically clearing once extraction succeeds.

### Fixed
- **Preserve Host/Sibling `agent/pre-step` Decision Fields (`lib/hooks.mjs`)**:
  - Updated `preStep` to return `{ ...decision, kind: "enter", messages: [...] }` so upstream/sibling fields on `decision` (such as `startsRequestSeries`) are never dropped when injecting recalled memory context.
- **Settings `autoUpdateCheck` Checkbox Hydration (`lib/config.mjs`)**:
  - Included `autoUpdateCheck` in `publicConfig()` so the Settings toggle accurately reflects persisted user preference on reload.
- **Regression Coverage (`tests/dsh_plugin.test.mjs`)**:
  - Added regression tests covering `startsRequestSeries` preservation, `autoUpdateCheck` persistence/hydration, observability UI elements, and fail-open auto-remember error tracking / recovery SSE updates.

## [0.2.3] - 2026-12-01

### Added
- **Opt-In Auto-Update Prompt & Scheme 1 Upgrade (`lib/updater.mjs`, `lib/config.mjs`, `lib/web.mjs`, `assets/panel.js`)**:
  - Added silent 12h-throttled npm `latest` stable version checking (strict `X.Y.Z` validation, zero user telemetry, fails silently offline; controllable via Settings toggle `autoUpdateCheck` or `ZEROMEM_NO_UPDATE_CHECK=1`) and authenticated routes `/dsh-zeromem/api/update/{check,snooze,apply}`.
  - Added a non-intrusive floating frosted-glass update prompt card (**立即更新** / **下次再说** with 24h snooze persisted beside plugin config) plus a manual **查更新** button in Settings.
  - Upgrade-resilient Scheme 1 execution: automatically runs `dsh plugin --profile <name> update @imliulian/dsh-zeromem` on non-desktop CLI/Web profiles (with `minimumReleaseAgeExclude` hint detection); on DSH Desktop (`desktop` profile) or local `link:` dev repos, never touches pnpm hardlinks and instead guides users to **设置 → 插件 → 更新** with a 1-click copyable update command.

### Improved & Fixed
- **Hardened Extraction Contract (`lib/contracts.mjs`)**:
  - Strengthened `FACT_EXTRACTION_SYSTEM` (now synchronized with Python `zeromem` v0.2.2) to require non-empty grounded `entities` (`1-6` named projects, tools, organizations, people, products, or technical terms explicitly present in the source), forbid unstated external acronym expansions, preserve bare counts/metrics without guessing unstated units, and preserve multi-point capabilities/use cases.
  - Extended `isEvidenceVerbatimInFact` with trailing sentence-punctuation tolerance.
- **Pure Native SFT Admission Alignment (`lib/contracts.mjs`)**:
  - Restored `FACT_ADMISSION_SYSTEM` to the exact 1,480-character pure native SFT English contract shared with Python `zeromem` v0.2.2, preventing prompt-distribution drift on local 4B admission models.
- **Verbatim Evidence Folding & Byte-Identical Web Read-Only Export (`lib/portability.mjs`, `lib/memory.mjs`, `lib/web.mjs`, `bin/dsh-zeromem.mjs`)**:
  - `exportMarkdown`, `GET /dsh-zeromem/api/export.md`, and `dsh-zeromem export --md` now default to `foldVerbatim: true`, folding duplicate verbatim `原文证据` blocks into `*（与上方事实正文一致）*` while preserving segment ID / speaker role traceability; pass `?fold_verbatim=0`, `--no-fold-verbatim`, or `{ foldVerbatim: false }` to expand full quotes.
  - Fixed `ZeroMemEngine.exportMarkdown()` so existing SQLite databases are passed directly to read-only `exportMarkdown()` without triggering a read-write `getStore()` open, keeping the source database byte-identical even via the Web API.

## [0.2.2] - 2026-11-30

### Fixed & Hardened
- **Upgrade-Resilient DSH Compatibility Manifest (`package.json`, `tests/dsh_plugin.test.mjs`)**:
  - Declared broad non-upper-bounded `engines.dsh: ">=0.1.0-0"` so both `dsh-app-boot` (`evaluatePluginCompatibility`) and third-party plugin markets (`dshmarket` `deriveHostCompatibility`) classify `@imliulian/dsh-zeromem` as explicitly `compatible` across DSH `0.1.0-rc.8` through `0.2.2-rc.5`, `0.2.3-alpha.x`, and `1.0.0+` without locking to any `@deepseek-ai/*` peer or runtime package.
  - Added automated manifest contract tests enforcing broad `engines.dsh`, zero third-party runtime dependencies, zero `@deepseek-ai/*` lockstep dependencies/peers, zero install lifecycle build scripts (`pnpm >= 10` safe), valid `cordis.patch.yml`, normalized `bin` path, and `AGPL-3.0-only` / `IMLIULIAN` invariants.
- **Dual-Generation DSH WebServer Auth Compatibility (`lib/web.mjs`)**:
  - Explicitly declared `auth: "required"` on registered routes (ignored safely on DSH `<= 0.2.2-rc.5`, honored natively by `webserver/authorize` on DSH `>= 0.2.3-alpha.1`).
  - Updated `createRequestGuard` and route handlers to accept the admitted `peer` passed as the 3rd handler argument on DSH `>= 0.2.3-alpha.1` (failing closed on disposed/invalid peers), retain `connection.requestRejection(req)` on DSH `<= 0.2.2-rc.5`, and automatically fall back to `connection.admit(req)` when `requestRejection` is removed and no `peer` argument is supplied.
  - Added concrete non-wildcard `webServer.host` bind address authority alignment alongside loopback and `trustedHosts`.
- **Fixed `rememberMinTurns` Threshold Logic in `agent/turn-stopping` (GitHub Issue #1, `lib/hooks.mjs`)**:
  - Replaced `delta.length < cfg.rememberMinTurns * 2 && delta.length < 2` (which always degenerated to `< 2`, causing `rememberMinTurns > 1` to be ignored) with `delta.length < Math.max(2, (Number(cfg.rememberMinTurns) || 1) * 2)` and added unit tests covering multi-turn accumulation, cursor advancement, subagent skipping, and single-turn boundaries.
- **Documentation (`README.zh.md`, `README.md`)**:
  - Documented `--profile desktop` installation prerequisites (initialize once and fully quit Desktop before running CLI), upgrading existing installs vs `already-installed`, DSH Node.js requirements, and pnpm `minimumReleaseAge` cooldown troubleshooting (`minimumReleaseAgeExclude`).

## [0.2.1] - 2026-11-27

### Fixed & Improved
- **Pure Native Pre-Write Admission + Gated Standalone Supersession (`lib/contracts.mjs`, `lib/memory.mjs`)**:
  - Restored `_admitWindow` to the 100% pure native 3-field `FACT_ADMISSION_SYSTEM` prompt (removing out-of-distribution `prior_facts` and 4-field JSON Schema pollution during admission that caused admission drift and noisy supersession edges in v0.2.0).
  - Extracted supersession linking into a lightweight gated standalone pass (`FACT_SUPERSESSION_SYSTEM` + `buildSupersessionSchema`, `num_predict = 128`) that triggers only on admitted & guarded facts containing explicit state-change/migration cues (`hasSupersessionCue`) and passing size-independent token-overlap and boilerplate-echo filters (`FACT_ADMISSION_SUPERSEDE_ADDENDUM` kept as a compatibility export).
- **No-Op Revision Isolation (`isNoopRevision`)**:
  - Intercepts `decision === "revise"` outputs that return empty strings or materially unchanged copies of the candidate (ignoring whitespace, casing, and trailing `| Involving:` suffixes) and routes them into `hold` isolation rather than storing stale/leaked facts.
- **Recall Evidence Deduplication & Verbatim Folding (`deduplicateRecallEvidence`, `isEvidenceVerbatimInFact`, `lib/hooks.mjs`, `lib/tools.mjs`)**:
  - Deduplicates shared `(doc_id, seg_id)` evidence segments across recall hits and folds segments already contained verbatim inside the fact text into compact segment references in both `formatRecallInjection` (`agent/pre-step` auto-injection) and `zeromem_recall` tool output—while preserving full lossless `hit.evidence` on underlying engine/store APIs.
- **Full Python Parity & 52k-Char Ablation Verification**:
  - Keeps `schema_version = 1`, `SCHEMA_SIG = 42e7ab99494de6a6b4e88eb2`, `APP_FORMAT_ID = 0x494D4C4C`, and all 5 native DSH tool names unchanged (100% cross-runtime interoperable with Python `zeromem` v0.2.1).
  - Verified on the controlled 52k-char (71 docs × 12 Qs) ablation benchmark (`L3 v0.2.0 -> L3-FIX v0.2.1`): deterministic rule defect rate `1.07% -> 0.00%`, prior template leaks `4/6 -> 0/0`, full-DB combined error rate `8.31% -> 6.79%`, supersession false positives `-83.3%` (`12 -> 3` with core TP `sig_05 -> sig_02` lifting Top-1 hit rate `90% -> 100%`), context characters `-17.0%` (`12/12` questions reduced), and single-step cloud input tokens `-13.9%`.

## [0.2.0] - 2026-11-26

### Added
- **Timeline Evolution & Supersession Lineage (`fact_supersessions`)**: Full feature and SQLite schema parity with Python [ZeroMem](https://github.com/IMLIULIAN/zeromem) (`schema_version = 1`, `SCHEMA_SIG = 42e7ab99494de6a6b4e88eb2`, `APP_FORMAT_ID = 0x494D4C4C` unchanged). Before admission, same-namespace active facts are recalled via `<1ms` FTS5 as `prior_facts` with Ollama JSON Schema constraints (`supersedes_fact_id`) to link replacements without breaking existing records.
- **Event Time Interval Filtering (`occurred_from` / `occurred_to` / `include_superseded`)**: Supports `YYYY`, `YYYY-MM`, and `YYYY-MM-DD` bounds with fail-closed validation across `SQLiteMemoryStore.search()`, `ZeroMemEngine.recall()`, `zeromem_recall` tool, `/dsh-zeromem/api/memories`, and the CLI; active facts automatically rank ahead of superseded history; `guardFact` adds conservative single-date grounding backfill without leaking record dates or `until:` tags.
- **Read-Only Markdown Export (`exportMarkdown` / `dsh-zeromem export --md` / `GET /dsh-zeromem/api/export.md`)**: 100% read-only SQLite access (`readOnly: true` + `PRAGMA query_only = ON`), zero LLM calls, supporting stdout, single file (`-o`), or per-namespace Obsidian/Git directory (`--dir` with `INDEX.md`), preserving YAML frontmatter, bound original evidence quotes, supersession badges, and `until:` expiry labels.
- **SQLite Online Safe Backup (`backupDatabase` / `dsh-zeromem backup` / `POST /dsh-zeromem/api/backup`)**: Powered by Node's built-in `node:sqlite` Online Backup API (`backup()`), safely snapshots live WAL databases, flattens snapshots to `journal_mode = DELETE` (zero `-wal`/`-shm` sidecars for OneDrive/BaiduSyncdisk/iCloud), verifies `PRAGMA integrity_check == ok`, and optionally writes `.sha256` checksum files.
- **Lossless Soft-Eviction & Restore Lineage Parity**: `softEvict` / `restoreEvicted` now snapshot and restore `fact_supersessions` edges with canonical JSON SHA-256 parity across Python and Node runtimes.
- **Zero-Dependency CLI & Workbench Controls**: Added `dsh-zeromem` CLI (`search` / `export` / `backup` / `stats`) and compact icon controls in the embedded Shadow DOM workbench for timeline date filtering, one-click Markdown export download, and one-click online snapshot backup.

## [0.1.0] - 2026-11-23

### Added
- **Local Single-File SQLite Memory Engine (`node:sqlite` + FTS5)**: Zero third-party runtime dependencies and zero native C++ build scripts; dual-track CJK 2-gram + English full-text search over extracted facts and bound original evidence segments; full schema parity (`schema_version = 1`) with Python [ZeroMem](https://github.com/IMLIULIAN/zeromem).
- **Evidence-Grounded Extraction & Pre-Write Admission Pipeline**: Short-window chunking, Chinese-priority structured extraction, optional 1-round source-grounded admission verification, deterministic rule guard, and pre-send/pre-store `[REDACTED]` credential masking.
- **Memory Governance**: Strict `until:YYYY-MM-DD` calendar expiry demotion, adaptive `2–8` relative-score gating, and lossless soft-eviction into `evicted_records` with canonical SHA-256 tamper-checked atomic restore.
- **Dual LLM Backend (Local Ollama ↔ OpenAI-Compatible API)**: Loopback proxy-bypass Ollama integration with automatic detection, silent local startup, and confirmed background pulling of `Qwen3.5-4B-Memory-V2` (`Q8_0` / `Q4_K_M`), plus live-switchable DeepSeek / OpenAI / SiliconFlow / OpenRouter / persistent Custom API support.
- **Native DeepSeek Harness Integration**: 5 lossless-JSON native tools (`zeromem_recall`, `zeromem_remember`, `zeromem_stats`, `zeromem_evict`, `zeromem_restore`) and fail-open `agent/pre-step` / `agent/turn-stopping` hooks with anti-loop markers.
- **Embedded Web & Desktop Workbench (Bonus)**: Shadow DOM floating pill and slide-over management drawer protected by loopback + same-origin security fences, supporting live search, evidence inspection, recycle bin restore, local/API switching, light/dark frosted glass styling, and custom wallpaper upload.
