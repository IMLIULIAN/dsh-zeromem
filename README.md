<p align="right">
  <a href="README.zh.md">简体中文</a> | <strong>English</strong>
</p>

# @imliulian/dsh-zeromem

> **ZeroMem (零忆) — Local, Evidence-Grounded Memory System for DeepSeek Harness (DSH)** · AGPL-3.0  
> Author: **IMLIULIAN (B站IM榴莲)** · ZeroZoneX

`@imliulian/dsh-zeromem` brings a **self-contained, single-file local memory engine** directly into DeepSeek Harness — no cloud vector database, no Python runtime, no native C++ compilation (`node-gyp` / `better-sqlite3`), and no MCP subprocess overhead.

---

## Why ZeroMem (Core Memory System)

1. **Pure Local Single-File Engine (`<1ms` Recall, Zero Native Builds)**
   - Built directly on Node's built-in `node:sqlite` (`Node >= 22.19` / `Node 24`) with **dual-track CJK 2-gram + English FTS5** indexing over both extracted facts and original evidence segments.
   - Zero third-party runtime dependencies and zero `postinstall` build scripts — installs cleanly under `pnpm >= 10`.
   - **100% Fail-Open**: even if Ollama or your cloud API is offline, DSH startup and chat are never blocked and local FTS5 search remains available.

2. **Evidence-Grounded Extraction + Pure Native Pre-Write Admission**
   - Uses a decoupled pipeline (**short-window chunking → structured extraction → pure native 3-field admission check with no-op `revise` isolation → deterministic guard**) tuned for the open-source 4B specialist model **[ZeroMem-Core-4B](https://huggingface.co/IMLIULIAN/zeromem-core-4b)** (100% drop-in compatible with **[Qwen3.5-4B-Memory-V2](https://huggingface.co/IMLIULIAN/qwen3.5-4b-memory-v2)**; runs 100% locally via Ollama at $0 cloud cost).
   - Every stored fact remains **hard-bound to original evidence segments** (`evidence_ids`), eliminating black-box drift and allowing instant verification against the source text. At injection/tool rendering time, shared `(doc_id, seg_id)` evidence segments are deduplicated and verbatim-contained segments are folded into compact references without altering lossless underlying `hit.evidence`.
   - **Automatic Pre-Send Credential Redaction**: common secrets (`sk-...`, `ghp_...`, `AKIA...`, `Bearer ...`, etc.) are masked to `[REDACTED]` *before* extraction or storage — including when using external APIs.

3. **Long-Horizon Memory Governance & Gated Timeline Evolution (Anti-Decay & Reversible)**
   - **Gated Standalone Timeline Supersession (`fact_supersessions`)**: Rather than polluting pre-write admission with out-of-distribution `prior_facts`, ZeroMem runs a lightweight standalone supersession pass (`num_predict=128`, JSON Schema constrained) *only* on admitted facts carrying explicit state-change/migration cues that pass token-overlap and boilerplate-echo filters—ranking active facts ahead of superseded history while keeping full auditability.
   - **Event Time Interval Filtering (`occurred_from` / `occurred_to`)**: Filter memories by `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` event windows (`occurred_from`, `occurred_to`, `include_superseded`) across the engine, `zeromem_recall` tool, Web workbench, and CLI.
   - **Time-Expiry Demotion (`until:YYYY-MM-DD`)**: expired temporary rules/plans are strictly calendar-validated and non-destructively demoted to the tail of search results instead of polluting active context.
   - **Adaptive `2–8` Relative-Score Gating**: dynamically trims low-relevance tail noise based on relative BM25 score ratio (`0.35`, toggleable).
   - **Lossless Soft-Eviction & SHA-256 Tamper-Checked Restore**: deleting a memory archives its facts, segments, supersession edges, and canonical SHA-256 fingerprint into the `evicted_records` side table; restoring verifies integrity before atomically rebuilding FTS5 indexes and lineage edges.

4. **Read-Only Markdown Export & SQLite Online Safe Backup (Obsidian / Cloud-Drive Friendly)**
   - **100% Read-Only Markdown Export** (`dsh-zeromem export --md` / `GET /dsh-zeromem/api/export.md` / `exportMarkdown()`): opens SQLite read-only (`PRAGMA query_only = ON`) with zero LLM calls, exporting to stdout, a single file (`-o`), or an Obsidian/Git per-namespace vault directory (`--dir` with `INDEX.md`) complete with YAML frontmatter, bound original evidence quotes (verbatim duplicates folded by default; pass `--no-fold-verbatim` / `?fold_verbatim=0` to expand), supersession links, and `until:` annotations.
   - **WAL-Safe Online Backup** (`dsh-zeromem backup` / `POST /dsh-zeromem/api/backup` / `backupDatabase()`): uses Node's built-in `node:sqlite` Online Backup API to snapshot live WAL databases without locking writers, flattens snapshots to `journal_mode = DELETE` (zero `-wal`/`-shm` sidecars for OneDrive/iCloud/BaiduSyncdisk), verifies `PRAGMA integrity_check == ok`, and optionally writes `.sha256` checksums.

5. **Flexible Dual Backend (Local Ollama ↔ OpenAI-Compatible API)**
   - **Local Ollama (Default)**: connects directly to `127.0.0.1:11434` (bypassing system proxy for loopback), auto-detects local Ollama / `ZeroMem-Core-4B` (with legacy `Qwen3.5-4B-Memory-V2` fallback), and supports one-click background model pulling (`Q8_0` / `imatrix Q4_K_M`) with confirmation.
   - **Cloud / Custom OpenAI-Compatible API**: switch live anytime without restarting DSH — built-in presets for DeepSeek, OpenAI, SiliconFlow, OpenRouter, plus persistent **Custom API** (Base URL + Model ID) for vLLM, LM Studio, or private gateways. API keys stay strictly local (`~/.zeromem/dsh-zeromem.json`, mode `0600`) and are never echoed to the browser.

6. **Native DSH Integration, CLI & Cross-Tool Interop**
   - **6 Native DSH Tools** (strict lossless JSON): `zeromem_recall` (with `occurred_from` / `occurred_to` / `include_superseded`), `zeromem_remember` (with `link_supersessions` & `pass_fallback` telemetry), `zeromem_update_fact` (in-place fact correction with `fact_revisions` audit trail), `zeromem_stats`, `zeromem_evict`, `zeromem_restore`.
   - **Automatic Session Lifecycle Hooks** (live-toggleable): `agent/pre-step` (`<1ms` strict same-namespace tail recall with byte-stable rendering, `recallMaxChars` cap, and `excludeCwds` filtering) and `agent/turn-stopping` (persisted message-ID cursors, three-layer host/plugin injection stripping with extensible `stripRules`, fragmented chatter window skipping, and non-blocking background extraction skipping subagents).
   - **Shared Database with Python ZeroMem**: reads and writes the exact same `~/.zeromem/memory.db` (`schema_version = 1`, `SCHEMA_SIG = 42e7ab99494de6a6b4e88eb2`, `APP_FORMAT_ID = 0x494D4C4C`, including `fact_supersessions` and `evicted_records`) as [IMLIULIAN/zeromem](https://github.com/IMLIULIAN/zeromem), sharing local memory seamlessly across DSH, Cursor, Claude Code, and Codex.

### Verified v0.2.5 / v0.2.1 Upgrade Highlights (52k-Char Controlled Ablation)
Sharing the exact same engine logic and database contract with Python ZeroMem, the controlled 52k-char (71 docs × 12 Qs) ablation benchmark (`deepseek-flash` live QA + full-DB rule ∪ judge audit, local write at ¥0) verified:
- **v0.2.5 Default `ZeroMem-Core-4B` Upgrade**: Chinese same-language fact ratio rose from `22.3% (82/368)` to **`100.0% (300/300)`**, shrinking indexed fact text by **`-75.8%`** (`114,185 -> 27,617` chars, `53.2%` of raw corpus); full-DB combined error rate fell from `6.79%` to **`5.00% (15/300)`** (`0` value/date errors, `0` secret leaks); `L3-FIX` context shrank `-25.2%` (`1,429.8` avg tok, `-95.5%` vs. full-context) and facts-only `L3-FIX-FO` hit `1,090.0` tok (`-96.6%`), maintaining `11/12` accuracy.
- **v0.2.1 Engine Fixes Baseline**: Deterministic rule defects `1.07% -> 0.00%`, prior template leaks `4/6 -> 0/0`, gated supersession false positives `-83.3%`, and recall evidence deduplication/folding across `12/12` questions. Full tables are available in [IMLIULIAN/zeromem](https://github.com/IMLIULIAN/zeromem).

---

## Installation & Upgrades

### Option 1: DSH Plugin Manager / Plugin Market (Recommended)
Open **Settings → Plugins** (or **Plugin Market**) in DeepSeek Harness, search for `@imliulian/dsh-zeromem` (or `dsh-zeromem`), and click **Install**. If an older version is already installed, use **Update** from the installed plugins list instead of re-installing (re-adding an already installed bundle triggers `already-installed`).

### Option 2: DSH CLI (Web & Desktop Profiles)
```bash
# 1. Install into the web profile
dsh plugin --profile web add @imliulian/dsh-zeromem

# 2. Install into the official Desktop profile
# Recommended: install directly from Desktop's Settings -> Plugins UI.
# For CLI usage, use the `dsh` binary shipped with Desktop (launch Desktop once to initialize,
# then fully quit it first; standalone npm `dsh` CLI refuses to mutate the desktop profile).
dsh plugin --profile desktop add @imliulian/dsh-zeromem

# 3. Upgrade an existing installation (web or desktop)
dsh plugin --profile web update @imliulian/dsh-zeromem
# Or explicitly pin latest:
dsh plugin --profile web add @imliulian/dsh-zeromem@latest
```

### Isolated Local Development / Testing
```bash
dsh plugin --profile zeromem-dev add link:/path/to/dsh-zeromem
```

### DSH Upgrade Compatibility & Troubleshooting
- **Upgrade-Resilient Packaging**: `@imliulian/dsh-zeromem` ships with **zero third-party runtime dependencies**, **zero lockstep `@deepseek-ai/*` dependencies or peerDependencies**, a broad `engines.dsh: ">=0.1.0-0"` declaration, and dual-generation WebServer auth support across DSH `0.1.x`, `0.2.2-rc.5`, and `0.2.3+`.
- **Node.js Runtime**: The plugin itself supports `Node >= 22.19.0 || >= 24.0.0`, while newer DSH CLI versions enforce their own minimum Node requirement (for example, DSH `0.2.2-rc.5` requires `Node >= 24.9.0`).
- **Newly Released Version Skipped / Downgraded (`minimumReleaseAge`)**: If your profile or global pnpm config enables a release cooldown such as `minimumReleaseAge: 10080` (7 days), pnpm may silently skip a freshly published release and install an older version. Add `@imliulian/dsh-zeromem` to `minimumReleaseAgeExclude` in your profile's `pnpm-workspace.yaml` and re-run install/update:
  ```yaml
  minimumReleaseAgeExclude:
    - "@imliulian/dsh-zeromem"
  ```

---

## Model Setup

### Option A: Local Ollama (Recommended, 100% Offline & Free)
Pull the companion specialist 4B model **`ZeroMem-Core-4B`** (existing `Qwen3.5-4B-Memory-V2` installs remain automatically detected):
```bash
# High precision (recommended, ~4.5 GB)
ollama pull hf.co/IMLIULIAN/zeromem-core-4b:Q8_0

# Lightweight (~2.7 GB, imatrix quantized)
ollama pull hf.co/IMLIULIAN/zeromem-core-4b:Q4_K_M
```
*(You can also trigger detection, silent startup, and versioned pull directly from the plugin's Settings tab.)*

### Option B: OpenAI-Compatible API (No Dedicated GPU Required)
Configure via `~/.zeromem/dsh-zeromem.json`, environment variables, or the Settings tab. Credentials are masked to `[REDACTED]` before requests leave your machine.

---

## Configuration & Environment Overrides

Default config path: `~/.zeromem/dsh-zeromem.json` (`0600` on POSIX). Supports `cordis.patch.yml` overrides under `config:` or environment variables:

| Variable | Purpose |
| :--- | :--- |
| `ZEROMEM_DB` | Custom SQLite database path (default `~/.zeromem/memory.db`) |
| `ZEROMEM_DSH_CONFIG` | Custom plugin config JSON path |
| `ZEROMEM_PROVIDER` | `ollama` (default) or `openai-compatible` |
| `ZEROMEM_OLLAMA_URL` / `ZEROMEM_MODEL` / `ZEROMEM_NUM_CTX` | Local Ollama endpoint, model tag, and context window |
| `ZEROMEM_API_BASE_URL` / `ZEROMEM_API_MODEL` / `ZEROMEM_API_KEY` | OpenAI-compatible endpoint, model ID, and key |
| `ZEROMEM_UNTIL=0` | Disable `until:` expiry demotion |
| `ZEROMEM_ADAPTIVE_LIMIT_DISABLED=1` | Fall back from adaptive `2–8` gating to fixed top-6 |
| `ZEROMEM_EXCLUDE_CWDS` | Comma-separated folder names / path prefixes / globs / `/regex/` to exclude from auto-recall & auto-remember |
| `ZEROMEM_RECALL_MAX_CHARS` | Max character cap for automatic `pre-step` injection (default `2400`) |
| `ZEROMEM_STRICT_ADMISSION=1` | Hold facts instead of `pass_fallback` when admission check fails or truncates |

---

## Bonus: Embedded Web & Desktop Management Workbench

As an optional convenience on top of the local memory engine, the plugin injects a lightweight Shadow DOM management panel in DSH Web and DSH Desktop (automatically skipped in headless profiles, protected by loopback + same-origin security fences):

- Browse and search local facts, filter by namespace or event date range (`occurred_from` / `occurred_to`), inspect supersession badges (`替代 #N` / `已被 #M 替代`), expand bound original evidence, and highlight `[REDACTED]` tokens.
- **Live Auto-Loop Observability Strip**: Displays real-time SSE-updated recall & extraction counter pills (`召回 N` / `沉淀 N`, with hover details for last trigger time, hit/fact counts, and DSH collapsed `plugin:zeromem` context location), plus a dismissible warning banner with a Settings shortcut whenever background fail-open extraction is blocked (auto-clears on recovery).
- One-click **Export Markdown** (read-only `.md` download) and **Online Backup** (WAL-flattened snapshot in `~/.zeromem/backups/` with `.sha256`).
- Manually write facts, soft-evict outdated entries (with recycle bin preview & SHA-256 restore), and clear expired `until:` records.
- Switch Local Ollama / Cloud API live, test connectivity, toggle light/dark frosted-glass styling or custom wallpaper, and get **opt-in update prompts** (12h-throttled check with **Update Now / Later** 24h snooze; auto-runs `dsh plugin update` on Web/CLI profiles and safely guides DSH Desktop users to Settings -> Plugins -> Update; toggleable in Settings or via `ZEROMEM_NO_UPDATE_CHECK=1`).

---

## CLI (`dsh-zeromem`)

```bash
# Search with event time range & hide superseded historical facts
npx @imliulian/dsh-zeromem search "database" --occurred-from 2026-01-01 --hide-superseded

# In-place fact errata editing, revision history & rollback (preserves evidence & supersession lineage)
npx @imliulian/dsh-zeromem edit 42 --text "Corrected fact text" --reason "fix typo"
npx @imliulian/dsh-zeromem revisions 42
npx @imliulian/dsh-zeromem rollback 42 --revision 1

# Read-only Markdown export (single file or Obsidian/Git per-namespace directory)
npx @imliulian/dsh-zeromem export --md -o ./zeromem.md
npx @imliulian/dsh-zeromem export --md --dir ./obsidian-vault/zeromem

# WAL-safe SQLite Online Backup (single file, journal_mode=DELETE, integrity_check=ok)
npx @imliulian/dsh-zeromem backup ./backups/ --sha256
```

---

## Testing

```bash
npm run check
npm test
```

## License, Attribution & Disambiguation
- **License**: **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)** — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Any redistributed modifications or network-accessible deployments derived from this plugin must remain open-source under AGPL-3.0 with original copyright notices preserved.
- **Author & Companion Projects**: **IMLIULIAN (B站IM榴莲)** · **ZeroZoneX** — [IMLIULIAN/zeromem](https://github.com/IMLIULIAN/zeromem) · [ZeroMem-Core-4B (Hugging Face, separately Apache-2.0)](https://huggingface.co/IMLIULIAN/zeromem-core-4b) (backward-compatible with [Qwen3.5-4B-Memory-V2](https://huggingface.co/IMLIULIAN/qwen3.5-4b-memory-v2))
- **Schema Lineage & Compatibility**: The fact schema conventions shared with ZeroMem (`bank`, `type: world | experience | observation`, `occurred_start` / `occurred_end` / `mentioned_at`, `where`, `entities`) are inspired by and conceptually compatible with [**Vectorize Hindsight**](https://github.com/vectorize-io/hindsight) (MIT License). This plugin's `node:sqlite` + dual-track FTS5 engine, pre-write admission guardrails, governance/restore layer, and DSH UI/hooks are independent implementations containing no Hindsight source code.
- **Name Disambiguation**: **ZeroMem (零忆)** / `@imliulian/dsh-zeromem` is an independent local memory system and is **not** affiliated with or derived from the academic paper *Zero-Mem: Zero-Token Memory Operations for LLM Agents* (Yilin Xiao et al., [arXiv:2607.29377](https://arxiv.org/abs/2607.29377), July 2026).
