import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MODELS } from "./models.mjs";

// 妙手 ships the agent CLI inside its own install: a compiled single-file
// binary on macOS, a `.exe` (Bun build, win32-x64) on Windows. The path is the
// current install's — 妙手's in-place updater renames the previous tree to a
// `.old-<ts>` sibling, so always follow the live one, never a `.old-*`.
export const APP_CLI =
  process.platform === "win32"
    ? join(
        homedir(),
        "AppData",
        "Local",
        "CatPaw",
        "resources",
        "app.asar.unpacked",
        "node_modules",
        "@catpaw",
        "agent-sdk",
        "bin",
        "catpaw-cli.exe",
      )
    : "/Applications/妙手.app/Contents/Resources/app.asar.unpacked/node_modules/@catpaw/agent-sdk/bin/catpaw-cli";
// catpaw-cli is a ~110 MB proprietary binary, so vendoring it in the plugin
// package made the tarball 99 % payload. It now ships in a per-platform
// sub-package — `@dsh-catpaw/cli-<platform>-<arch>` —
// that `optionalDependencies` + the manifest's `os`/`cpu` fields pick up only on
// the matching host. The main package carries source only.
//
// Scope note: this repository maintains exactly one sub-package, `win32-x64`,
// because that is the only target it is developed and verified on. darwin and
// linux are out of scope — no build is shipped for them and no acceptance run
// claims them; on those hosts resolution simply falls through to `~/.catpaw-dsh`
// and then to 妙手's own bundle, exactly as before the split.
const CLI_PACKAGE_SCOPE = "@dsh-catpaw/cli";
export const CLI_PACKAGE_TARGET = `${process.platform}-${process.arch}`;
// Windows launches binaries by extension: the PE sub-package ships
// `catpaw-cli.exe`, and CreateProcess will not run it under a bare name.
const CLI_BIN_NAME = process.platform === "win32" ? "catpaw-cli.exe" : "catpaw-cli";

// The in-repo copy of the maintained sub-package's binary, for hosts that run
// straight from a checkout and never installed the sub-package.
export const REPO_CLI = fileURLToPath(
  new URL(`../packages/cli-${CLI_PACKAGE_TARGET}/bin/${CLI_BIN_NAME}`, import.meta.url),
);

/**
 * Where a *packaged* copy of catpaw-cli can be, in both installation shapes:
 * the installed sub-package (`node_modules/@dsh-catpaw/cli-<platform>-<arch>`)
 * and the in-repo one (`packages/cli-<platform>-<arch>`). Missing paths are
 * filtered by `pickCliCandidate`, and a copy built for another platform loses
 * to a host-native one, so listing a path on every host is safe. Only
 * `win32-x64` exists in this repository; anywhere else both paths simply miss.
 */
export function packagedCliCandidates() {
  const candidates = [];
  try {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve(`${CLI_PACKAGE_SCOPE}-${CLI_PACKAGE_TARGET}/package.json`);
    candidates.push(join(dirname(manifest), "bin", CLI_BIN_NAME));
  } catch {
    // intentional: no CLI sub-package for this host; other paths are still tried
    // No sub-package for this host is the normal case outside win32-x64.
  }
  candidates.push(REPO_CLI);
  return [...new Set(candidates)];
}
export const STANDALONE_CLI = join(homedir(), ".catpaw-dsh", "bin", "catpaw-cli");
const DEFAULT_AUTH = join(homedir(), ".meituan-catpaw", "auth.json");
const DEFAULT_BASE_URL = "https://ai.catpaw.meituan.com";
const DEFAULT_GATEWAY = "https://catx.nocode.cn";

/**
 * Walk the candidates in order and pick the first that this host can actually
 * run: a binary built for `process.platform`, or — on POSIX — a script/shim
 * of unknown format (the spawn itself is the decider there). Only when every
 * existing candidate is a foreign one does the first win — so the
 * spawn/doctor fail-fast reports it instead of hiding behind a later, equally
 * foreign one.
 */
export function pickCliCandidate(candidates) {
  const existing = candidates.filter((candidate) => candidate && existsSync(candidate));
  if (existing.length === 0) return "";
  const spawnable = existing.find(spawnableCli);
  return spawnable ?? existing[0];
}

/**
 * Whether this host can actually run `candidate`. A known binary format is
 * spawnable only when it was built for `process.platform`. An unknown format
 * (a script or shim, or an unreadable file) is left to the spawn on POSIX —
 * but on Windows CreateProcess only accepts `.exe` / `.cmd` / `.bat`, so an
 * unknown-format candidate (say, a POSIX shell script in
 * `~/.catpaw-dsh/bin/`) is foreign: letting it win would shadow 妙手's own
 * PE build and die with an opaque ENOENT/EINVAL instead of the named
 * platform-mismatch diagnostic. Scripts and shims that ARE Windows formats
 * (`.cmd`/`.bat`) keep their existing spawnable semantics.
 */
function spawnableCli(candidate) {
  const info = classifyCliBinary(candidate);
  if (info !== null) return !info.foreign;
  if (process.platform === "win32") return /\.(exe|cmd|bat)$/i.test(candidate);
  return true;
}

/** Memo for {@link resolveCliPath} (key: explicit path + CATPAW_CLI). */
const cliPathMemo = new Map();
/** Memo for {@link readSettings}; keyed by config object identity. */
const SETTINGS_CACHE = new WeakMap();
let settingsCacheGen = 0;

/**
 * Pick the first CLI that exists: explicit config, `CATPAW_CLI`, the copy in a
 * packaged sub-package, the standalone copy, then the copy inside 妙手.
 * A host-native build wins over a foreign packaged copy. On win32-x64 the
 * sub-package is itself the PE build, so it wins over 妙手's own copy by
 * position; point `cliPath` (or `CATPAW_CLI`) at 妙手's build to follow the
 * app's upgrades instead of the pinned one.
 */
function resolveCliPath(configured) {
  // Memoised on the explicit value + env: the probe walks several candidates
  // with existsSync and reads package.json for the packaged ones, which was the
  // bulk of a readSettings call. Explicit values are few, so the map stays tiny.
  const key = `${String(configured ?? "")}\u0000${process.env.CATPAW_CLI ?? ""}`;
  const hit = cliPathMemo.get(key);
  if (hit !== undefined) return hit;
  const explicit = String(configured ?? "").trim();
  const resolved = pickCliCandidate([
    ...(explicit ? [explicit] : []),
    ...(process.env.CATPAW_CLI ? [process.env.CATPAW_CLI] : []),
    ...packagedCliCandidates(),
    STANDALONE_CLI,
    APP_CLI,
  ]);
  if (cliPathMemo.size > 8) cliPathMemo.clear();
  cliPathMemo.set(key, resolved);
  return resolved;
}

/**
 * Magic-byte signatures of the native executable formats catpaw-cli can be:
 * a Windows build is PE, macOS is Mach-O, Linux is ELF. The byte strings are
 * the on-disk prefix, per the format's own endianness.
 *
 * Only PE is a build this repository ships. The Mach-O / ELF entries are kept
 * for diagnostics: they let the error text say "this is a macOS binary" instead
 * of "unknown file" when a host points `cliPath` at some other platform's copy
 * of the 妙手 CLI.
 */
const BINARY_SIGNATURES = [
  ["cffaedfe", "darwin", "Mach-O 64-bit (macOS)"],
  ["feedfacf", "darwin", "Mach-O 64-bit (macOS)"],
  ["cefaedfe", "darwin", "Mach-O 32-bit (macOS)"],
  ["feedface", "darwin", "Mach-O 32-bit (macOS)"],
  ["cafebabe", "darwin", "Mach-O fat (macOS)"],
  ["bebafeca", "darwin", "Mach-O fat (macOS)"],
  ["4d5a", "win32", "PE (Windows)"],
  ["7f454c46", "linux", "ELF (Linux)"],
];

/**
 * Classify the resolved CLI by its magic bytes. This repository ships exactly
 * one build — the win32-x64 PE — and a hand-pointed `cliPath` may still be any
 * platform's build: reading the first eight bytes turns "the spawn died with an
 * opaque ENOENT/EPERM" into a named problem ("this binary is for macOS"), which
 * is the difference between "fixable in one line" and "what on earth is wrong".
 *
 * Wrapper scripts (a `.cmd`/`.bat`/shell shim that execs a platform binary)
 * carry no native magic and are never blocked: `null` means "unknown format,
 * let the spawn itself decide". Unreadable or tiny files return `null` too,
 * so a check failure can never mask the real error.
 *
 * @returns `null` for an unrecognized or unreadable file, otherwise
 * `{ format, platform, foreign }` — `foreign` is true when the binary's
 * platform differs from `process.platform`.
 */
export function classifyCliBinary(path) {
  let head;
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(8);
      const bytes = readSync(fd, buffer, 0, 8, 0);
      head = buffer.subarray(0, bytes).toString("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const [signature, platform, label] of BINARY_SIGNATURES) {
    if (head.startsWith(signature)) {
      return { format: label, platform, foreign: platform !== process.platform };
    }
  }
  return null;
}

/**
 * Tools CatPaw's own agent runtime hands the model. Under `dontAsk` every one of
 * them is auto-approved, and a model that calls one acts on the machine without
 * DSH's tools or approval — the single largest source of "the bridge looks dumb"
 * reports, and (for the shell) a bare-run write channel. The CLI config accepts
 * `excludeTools` by exact name (a `*` wildcard is ignored), so the list is
 * spelled out; excluding all of them leaves the model with no tool but ours.
 *
 * The list is a SEED, not the truth: the build's real surface is what
 * `agent.getAvailableTools` reports (it varies by build and platform — the
 * Windows build ships `powershell` where the macOS one ships `bash`). The
 * bridge discovers the live surface after the CLI starts and patches the
 * remainder in via `server.configure` (see `CatPawServer.discoverNativeTools`),
 * so a build that adds a tool beyond the seed is closed off without a release.
 *
 * Measured 2026-11-04 on catpaw-cli 1.2.0-beta.45 (the nineteen classic
 * names). 2026-11-12 on 1.2.0-beta.57 (Windows, 妙手 2026.1112.1409):
 * `agent.getAvailableTools` reports **twenty-one** — the three knowledge
 * tools (`docs_search` / `fetch_docs` / `km_search`) plus the platform shell
 * (`powershell` here, `bash` on macOS). All four survived the old nineteen-name
 * exclusion: with the bridge's default config the model had a live native
 * shell. The union of both measurements is the seed below (unknown names in
 * `excludeTools` are tolerated by the CLI, so the union is safe on every
 * platform).
 */

export const NATIVE_TOOLS = [
  "bash",
  "powershell",
  "read_file",
  "write",
  "edit",
  "grep",
  "glob_file_search",
  "list_dir",
  "multi_edit",
  "string_replace",
  "delete_file",
  "read_lints",
  "fetch_rules",
  "web_fetch",
  "web_search",
  "docs_search",
  "fetch_docs",
  "km_search",
  "todo_write",
  "get_goal",
  "create_goal",
  "update_goal",
  "task_stop",
];

/**
 * The native tools whose `isReadOnly()` flag the CLI itself reports true
 * (measured in the 2026-11 build): local read/search/lint, no mutation.
 * `web_fetch` / `web_search` are classified separately below — they do not
 * touch the machine, but they are network egress.
 */
export const READONLY_NATIVE_TOOLS = ["read_file", "glob_file_search", "list_dir", "grep", "read_lints", "fetch_rules"];
/**
 * Network egress. `docs_search` / `fetch_docs` / `km_search` are the build's
 * knowledge-base tools: they reach 妙手's own service (the 1.7.0-era network
 * list predates them, which is why a read-only whitelist that looked safe was
 * not — expose the three and the model has live retrieval out to the cloud).
 * The platform shell (`powershell` on Windows, `bash` elsewhere) is neither
 * readonly nor network: it is the mutating class.
 */
export const NETWORK_NATIVE_TOOLS = ["web_fetch", "web_search", "docs_search", "fetch_docs", "km_search"];

export const PERMISSION_MODES = new Set([
  "dontAsk",
  "acceptEdits",
  "default",
  "plan",
  "bypassPermissions",
  "unsafeBypassPermissions",
]);

/** Modes in which the model's own agent loop acts without asking anyone. */
export const NO_APPROVAL_MODES = new Set(["dontAsk", "bypassPermissions", "unsafeBypassPermissions"]);

export const SYSTEM_PROMPT_MODES = new Set(["none", "transcript"]);

const DEFAULT_MAX_PROMPT_CHARS = 120000;
const DEFAULT_TOOL_RESULT_CHARS = 4000;
const DEFAULT_MESSAGE_CHARS = 20000;

export function debugLog(enabled, ...args) {
  if (enabled) console.error("[dsh-catpaw]", ...args);
}

function readValue(value, fallback) {
  if (value && typeof value.get === "function") {
    try {
      value = value.get();
    } catch {
      value = undefined;
    }
  }
  return value === undefined || value === null ? fallback : value;
}

function readPositiveInteger(value, fallback) {
  const resolved = readValue(value, fallback);
  return typeof resolved === "number" && Number.isSafeInteger(resolved) && resolved > 0 ? resolved : fallback;
}

/**
 * A watchdog window. Same contract as {@link readPositiveInteger}, except that
 * `0` is a LEGAL value: it means "this layer is switched OFF".
 *
 * Only the two layers that can defensibly be off accept it — `semanticIdleMs`
 * (a backend that legitimately answers with heartbeats and nothing else) and
 * `hardCapMs` (an operator who does not want a process-level ceiling). The
 * first-byte and byte-idle windows must stay positive: `0` there would mean
 * "fire on the first tick", which is never what a caller means.
 */
function readTimeoutWindow(value, fallback, allowZero) {
  const resolved = readValue(value, fallback);
  if (typeof resolved !== "number" || !Number.isSafeInteger(resolved)) return fallback;
  if (resolved > 0) return resolved;
  return allowZero && resolved === 0 ? 0 : fallback;
}

/**
 * `excludeNativeTools`: `true` (default) hides CatPaw's built-in tools, an array
 * hides exactly those names, `false` leaves them visible.
 *
 * `excludeAllNative` keeps the INTENT apart from the value: `true`/unset means
 * "the user wants no native tools at all" — so the bridge may extend the
 * exclusion to whatever the live CLI actually offers (`discoverNativeTools`
 * patches the discovered remainder in). An explicit array (or `false`) is the
 * user's own list: it is handed over verbatim and never auto-extended, because
 * a name the user deliberately left out is a decision, not a gap.
 */
function readExclusions(value) {
  const excludeAllNative = value === true || value === undefined || value === null;
  if (value === false) return { list: [], excludeAllNative: false };
  if (Array.isArray(value)) {
    return {
      list: value.filter((name) => typeof name === "string" && name.length > 0),
      excludeAllNative: false,
    };
  }
  return { list: NATIVE_TOOLS, excludeAllNative: true };
}

/**
 * `exposedNativeTools`: a whitelist of native tool names to hand the CLI as
 * `includeTools`. Empty (the default) keeps the `excludeNativeTools` path;
 * a non-empty list is the whole native surface — everything not listed is
 * gone, so it replaces the exclusion list rather than combining with it.
 */
function readInclusions(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((name) => typeof name === "string" && name.trim().length > 0).map((name) => name.trim()))];
}

export function readSettings(config) {
  // Memoised on the config OBJECT, because the host hands the plugin one object
  // per mount: three calls per round (adapter + server ×2) otherwise each pay
  // the CLI path probe (existsSync / require.resolve over the packaged and app
  // candidates) — 559 µs a call on the measurement machine, ~1.7 ms per round,
  // which was nearly half of the adapter's entire per-round CPU budget.
  // A settings edit re-applies the plugin with a fresh object and recomputes.
  if (config && typeof config === "object") {
    const hit = SETTINGS_CACHE.get(config);
    if (hit !== undefined && hit.gen === settingsCacheGen) return hit.settings;
    const settings = buildSettings(config);
    SETTINGS_CACHE.set(config, { gen: settingsCacheGen, settings });
    return settings;
  }
  return buildSettings(config);
}

/** Drop every memo (tests and deliberate re-reads). */
export function clearSettingsCache() {
  settingsCacheGen += 1;
  cliPathMemo.clear();
}

function buildSettings(config) {
  const rawModels = readValue(config?.models, DEFAULT_MODELS);
  const models = Array.isArray(rawModels) && rawModels.length > 0 ? rawModels : DEFAULT_MODELS;
  const permission = readValue(config?.permissionMode, "dontAsk");
  const systemPrompt = readValue(config?.systemPrompt, "transcript");
  // Picker visibility, same semantics as the sibling plugins' `hidePaidModels`
  // switch: the field being absent means "hide the points models" (a first
  // install must not spend points it never looked at), and only an explicit
  // `false` restores the whole catalogue.
  const hidePaidModels = readValue(config?.hidePaidModels, true) !== false;
  // An optional whitelist of model ids the picker may show; `[]` / absent
  // means "all". Ids are the numeric modelTypes as strings ("107", "89"); a
  // retired id in a row's `aliases` (e.g. LongCat-2.5's old "10002544") also
  // resolves onto the re-keyed row, so saved selections keep working.
  const rawEnabled = readValue(config?.enabledModelIds, []);
  const enabledModelIds = Array.isArray(rawEnabled)
    ? [...new Set(rawEnabled.map((id) => String(id ?? "").trim()).filter((id) => id.length > 0))]
    : [];
  // Extensible tool-name aliases: user pairs `[[from, to], …]` where `from`
  // is lowercased to match the lookup key and `to` is the host tool name
  // verbatim. Absent or malformed values fall back to the empty list, so the
  // built-in alias table stays in charge by default.
  const rawAliases = readValue(config?.toolNameAliases, []);
  const toolNameAliases = Array.isArray(rawAliases)
    ? rawAliases
        .filter(
          (p) =>
            Array.isArray(p) &&
            p.length === 2 &&
            typeof p[0] === "string" &&
            typeof p[1] === "string" &&
            p[0].trim().length > 0 &&
            p[1].trim().length > 0,
        )
        .map((p) => [p[0].trim().toLowerCase(), p[1].trim()])
    : [];
  const exclusions = readExclusions(readValue(config?.excludeNativeTools, true));
  // Continuity is ON by default: the CLI keeps each conversation in its own
  // on-disk store, and a delta turn (new messages only) is what 妙手's own
  // app does — that is the difference between a DSH session that stays fast
  // and one that re-uploads its whole transcript every turn. A session whose
  // history was edited on the DSH side never sees a delta: the transcript
  // fingerprint guards that and falls back to a fresh full render.
  const conversationContinuity = readValue(config?.conversationContinuity, true) !== false;
  // 本地确定性快速通道默认开；环境变量可强制关闭（排查误触发时不必改配置）。
  const localFastPath =
    readValue(config?.localFastPath, true) !== false &&
    !/^(?:1|true|yes|on)$/i.test(String(process.env.CATPAW_DISABLE_LOCAL_FAST_PATH ?? "").trim());
  const warmup = readValue(config?.warmup, true) !== false;
  // ---- Grouped timeout / retry / thinking (step ⑥) -----------------------
  // Three nested blocks now own these knobs:
  //   timeout.{firstByteMs, thinkingFirstByteMs, byteIdleMs, semanticIdleMs, hardCapMs}
  //   retry.{maxHostAttempts, maxBackendRetries, backoff:{baseMs, capMs, jitter}}
  //   thinking.{budgetTokens}
  // Precedence per field is: nested new key > the flat key introduced with the
  // watchdog work (`firstByteTimeoutMs` / `byteIdleTimeoutMs` / ...) > the two
  // ORIGINAL pre-2.x keys (`timeoutMs` / `idleTimeoutMs`), which still resolve
  // but now warn. Nothing is renamed in place, so an old `catpaw.json` keeps
  // working and says so exactly once at load.
  const timeoutGroup = readValue(config?.timeout, {}) ?? {};
  const retryGroup = readValue(config?.retry, {}) ?? {};
  const thinkingGroup = readValue(config?.thinking, {}) ?? {};
  const deprecations = [];
  // A deprecated key is READ (never silently ignored) and reported with the
  // exact new name it now feeds, so the operator can paste the fix straight
  // into their config.
  const deprecatedInteger = (flatName, groupName, fallback, note) => {
    const raw = readValue(config?.[flatName], undefined);
    if (raw === undefined) return fallback;
    if (typeof raw !== "number" && typeof raw !== "string") return fallback;
    deprecations.push(`\`${flatName}\` 已弃用：请改用 \`${groupName}\`（当前按 \`${flatName}\` = ${raw} 生效）${note}`);
    return readPositiveInteger(raw, fallback);
  };
  const pickTimeout = (leaf, flatName, legacy, fallback, allowZero = false) => {
    const read = (value) =>
      allowZero ? readTimeoutWindow(value, fallback, true) : readPositiveInteger(value, fallback);
    const nested = readValue(timeoutGroup?.[leaf], undefined);
    if (nested !== undefined) return read(nested);
    const flat = readValue(config?.[flatName], undefined);
    if (flat !== undefined) return read(flat);
    return legacy === undefined ? fallback : deprecatedInteger(legacy[0], `timeout.${leaf}`, fallback, legacy[1]);
  };
  // Window defaults after the 2026-11 timeout revision. All five layers measure
  // SILENCE, never duration, so a wide window cannot slow a healthy turn down —
  // it only delays the verdict on a stream that has already stopped making
  // progress. The old numbers (120s / 300s / 60s / 300s) were tuned against a
  // warm local backend and misfire on queued, cold-starting or long-CoT
  // requests: the failure then looks like a plugin kill rather than a slow
  // answer. Widening them trades detection latency for a far smaller false
  // positive rate; the stage/metrics enrichment in the adapter is what keeps
  // the diagnostic value that the tighter windows used to provide.
  const timeout = {
    // Only used when the request is EXPLICITLY non-thinking (see adapter:
    // "not explicitly off means thinking"). Covers gateway queueing, cold start
    // and model warm-up.
    firstByteMs: pickTimeout("firstByteMs", "firstByteTimeoutMs", undefined, 300000),
    // Everything else waits here: deep thinking, warm-up, and — importantly —
    // requests whose thinking state is unknown or absent.
    thinkingFirstByteMs: pickTimeout("thinkingFirstByteMs", "firstByteThinkingTimeoutMs", undefined, 900000),
    // `idleTimeoutMs` was the pre-split byte-idle window (total silence on the
    // socket), so it maps onto byteIdleMs — not onto a total budget. This layer
    // answers one question only: is the connection actually dead?
    byteIdleMs: pickTimeout("byteIdleMs", "byteIdleTimeoutMs", ["idleTimeoutMs", "（原 600s 总墙已删除，此键唯一含义是字节静默）"], 600000),
    // The zombie-stream guard: heartbeats keep byte-idle alive forever, so this
    // layer is what notices a socket that is open but no longer working. 0 turns
    // it off for backends that legitimately answer with heartbeats only.
    semanticIdleMs: pickTimeout("semanticIdleMs", "semanticIdleTimeoutMs", undefined, 1800000, true),
    // `timeoutMs` was the old 600s TOTAL wall. The wall is gone; an explicit
    // value can only mean the hard cap, and its old DEFAULT is deliberately not
    // inherited — keeping 600s would quietly reinstate the removed wall.
    // 6h process-level backstop, 0 disables it.
    hardCapMs: pickTimeout("hardCapMs", "hardCapTimeoutMs", ["timeoutMs", "（原总时长墙已删除，此键现在只映射到硬上限 hardCapMs）"], 21600000, true),
    // 体量维度：前四层都只回答「有没有在动」，对失控生成完全无效——实测单个回合
    // 能灌进 100–450MB（连接最终被拖垮）。超过即中止该轮；0=关闭。
    maxResponseBytes: pickTimeout("maxResponseBytes", "maxResponseBytes", undefined, 33554432, true),
  };
  // Visibility is a LOCAL clock, not a channel: PROTOCOL.md still has no
  // status/meta chunk, and the only streaming shape left (a blockquote in the
  // body) is fed back to the model on the next turn, so a progress line written
  // there would poison the context it was meant to reassure. Until the host
  // grows a status channel, `progressIntervalMs` only paces what the plugin
  // records for itself: the debug log and the doctor line. 0 disables the tick.
  const visibilityGroup = readValue(config?.visibility, {}) ?? {};
  const visibility = {
    // 0 is a real answer here (stop ticking), not a missing value: the same
    // `readTimeoutWindow` the switchable watchdog layers use, so "off" means
    // off instead of falling back to the 10s default.
    progressIntervalMs: readTimeoutWindow(readValue(visibilityGroup?.progressIntervalMs, undefined), 10000, true),
  };
  const backoffGroup = readValue(retryGroup?.backoff, {}) ?? {};
  const jitterRaw = readValue(backoffGroup?.jitter, "full");
  const retry = {
    // Two INDEPENDENT budgets in two layers: the host may try this call N times,
    // and each of those attempts may itself survive M backend restarts. They add
    // (at most N x M backend restarts in the worst case) — they never multiply
    // into one shared pool, and neither layer may raise the other's number.
    maxHostAttempts: readPositiveInteger(readValue(retryGroup?.maxHostAttempts, undefined), 3),
    maxBackendRetries: readPositiveInteger(readValue(retryGroup?.maxBackendRetries, undefined), 3),
    backoff: {
      baseMs: readPositiveInteger(readValue(backoffGroup?.baseMs, undefined), 1000),
      capMs: readPositiveInteger(readValue(backoffGroup?.capMs, undefined), 30000),
      jitter: jitterRaw === "none" || jitterRaw === "equal" || jitterRaw === "full" ? jitterRaw : "full",
    },
  };
  // Was a budget actually ASKED for? The two cases must not collapse: a stated
  // budget is a ceiling the caller wants enforced, while the default is only a
  // reported number. Treating the default as a ceiling would silently demote
  // every `high` selection on ladders whose gap straddles 8192 — the same
  // 『一个游离的值污染所有请求』形状，正是全局预算被列为已知风险的原因。
  // So: explicit → clamp, absent → no ceiling, and the reported value stays
  // 8192 for backward compatibility with the doctor line.
  const budgetTokensRaw = readValue(thinkingGroup?.budgetTokens, undefined);
  const thinking = {
    // Depth is expressed in TOKENS, not seconds: a `length` stop is a normal
    // "thinking ran long" signal the adapter continues, never an error.
    budgetTokens: readPositiveInteger(budgetTokensRaw, 8192),
    // `false` means 『this is the documented default, do not enforce it』.
    // The adapter reads THIS flag, never the raw value, when deciding whether
    // a reasoning tier has to be clamped.
    budgetTokensExplicit:
      budgetTokensRaw !== undefined && budgetTokensRaw !== null && budgetTokensRaw !== "",
  };
  // One line per deprecated key, at load. A warning nobody can read is not a
  // warning, so it also lands on `settings.deprecations` for the doctor.
  // intentional: the console notice is the feature; it must reach the user
  for (const line of deprecations) console.warn(`[catpaw] ${line}`);
  return {
    cliPath: resolveCliPath(readValue(config?.cliPath, "")),
    authPath: String(readValue(config?.authPath, DEFAULT_AUTH)),
    baseURL: String(readValue(config?.baseURL, DEFAULT_BASE_URL)),
    gateway: String(readValue(config?.gateway, DEFAULT_GATEWAY)),
    permissionMode: PERMISSION_MODES.has(permission) ? permission : "dontAsk",
    excludeNativeTools: exclusions.list,
    excludeAllNative: exclusions.excludeAllNative,
    exposedNativeTools: readInclusions(config?.exposedNativeTools),
    conversationContinuity,
    localFastPath,
    warmup,
    conversationIndexPath: String(
      readValue(config?.conversationIndexPath, join(dirname(readValue(config?.authPath, DEFAULT_AUTH)), "dsh-bridge", "conversations.json")),
    ),
    systemPrompt: SYSTEM_PROMPT_MODES.has(systemPrompt) ? systemPrompt : "transcript",
    models,
    hidePaidModels,
    enabledModelIds,
    toolNameAliases,
    // Four-layer watchdog. Every window below is a SILENCE threshold, not a
    // duration cap: a stream that keeps producing progress is never cut, no
    // matter how long the turn runs (a deep-thinking round legitimately sits
    // silent-in-semantics for minutes).
    //   firstByte     - did the backend pick the turn up at all?
    //   byteIdle      - is the socket still delivering anything (keep-alives)?
    //   semanticIdle  - is the TASK progressing (a ping-only stream is not)?
    //   hardCap       - a runaway backstop, never re-armed, never a budget.
    // `timeoutMs` / `idleTimeoutMs` are the pre-2.x names and still work: the
    // old total wall (600s) maps onto the hard cap ONLY when the operator set
    // it explicitly, because its old default is the very wall this change
    // removes — silently keeping 600s would reinstate it for everyone.
    // The grouped blocks are the source of truth; the flat names stay as
    // read-only mirrors so the adapter's fallback path, `catpaw_doctor` rows
    // and any in-process caller written against the previous step keep working.
    timeout,
    visibility,
    retry,
    thinking,
    deprecations,
    firstByteTimeoutMs: timeout.firstByteMs,
    firstByteThinkingTimeoutMs: timeout.thinkingFirstByteMs,
    byteIdleTimeoutMs: timeout.byteIdleMs,
    semanticIdleTimeoutMs: timeout.semanticIdleMs,
    hardCapTimeoutMs: timeout.hardCapMs,
    visibilityProgressIntervalMs: visibility.progressIntervalMs,
    // Deprecated aliases, kept resolvable so older configs and tests that read
    // them do not break. `timeoutMs` now reports the hard cap (whatever it
    // resolved to above): nothing in the adapter reads a total budget anymore.
    get timeoutMs() {
      return this.hardCapTimeoutMs;
    },
    get idleTimeoutMs() {
      return this.byteIdleTimeoutMs;
    },
    maxPromptChars: readPositiveInteger(config?.maxPromptChars, DEFAULT_MAX_PROMPT_CHARS),
    toolResultChars: readPositiveInteger(config?.toolResultChars, DEFAULT_TOOL_RESULT_CHARS),
    messageChars: readPositiveInteger(config?.messageChars, DEFAULT_MESSAGE_CHARS),
    directory: String(readValue(config?.directory, "") || ""),
    debug: Boolean(readValue(config?.debug, false)),
  };
}

export function readAuth(authPath, { required = true } = {}) {
  if (!existsSync(authPath)) {
    if (!required) return null;
    throw new Error(
      `找不到妙手登录态：${authPath}。调用 catpaw_login 工具扫码登录，或先打开并登录妙手。`,
    );
  }
  let data;
  try {
    data = JSON.parse(readFileSync(authPath, "utf8"));
  } catch (error) {
    if (!required) return null;
    throw new Error(`妙手登录态无法解析：${authPath}（${error.message}）。调用 catpaw_login 重新登录。`);
  }
  const token = data?.auth?.accessToken;
  if (typeof token !== "string" || token.length === 0) {
    if (!required) return null;
    throw new Error(`妙手登录态里没有 accessToken：${authPath}。调用 catpaw_login 重新登录。`);
  }
  return {
    token,
    updatedAt: Number(data.updatedAt) || 0,
    account: data.account ?? {},
    loginType: data.auth?.loginType ?? "passport",
  };
}
