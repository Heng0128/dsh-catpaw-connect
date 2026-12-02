import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { readSettings } from "./lib/config.mjs";
import { TOOL_NAME_ALIASES, parseToolCalls, resolveToolName } from "./lib/tool-protocol.mjs";

/**
 * The configuration table in both READMEs is a promise to the user. This test
 * is the other half of that promise: if a default changes in code, the tables
 * are wrong until someone updates them, and this fails first.
 */
const defaults = readSettings({});

test("the package entry preserves its public exports from the owning modules", async () => {
  const entry = await import("./index.js");
  const exportsByModule = {
    config: ["readSettings"],
    models: ["reasoningFor", "modelParamsFor", "isModelFree", "rateLabel", "modelLabel", "modelBadge", "freeFirst", "visibleModels", "catalogueDiff"],
    catalog: ["mergedModel", "liveCatalogSource", "withLiveCatalog"],
    adapter: ["usagePayload", "FAILURE_CODES", "errorFinish", "failure"],
    "tool-protocol": ["resolveToolName", "parseLongcatCalls", "parseDsmlCalls", "parseBracketCalls", "parseToolCalls", "callSig"],
    prompt: [
      "clipText",
      "compactSchema",
      "renderToolSection",
      "renderBlocks",
      "renderMessage",
      "toolErrorHint",
      "repeatedCallSignatures",
      "renderPrompt",
      "renderReminder",
      "renderContextSections",
      "catalogFingerprint",
      "renderDeltaContent",
    ],
    conversation: ["ConversationIndex", "conversationKey", "boundaryHash", "planContinuity", "CONTINUATION_NOTE", "RECOVERY_NOTES"],
  };
  assert.deepEqual(Object.keys(entry).sort(), ["apply", "inject", "name", "Config", ...Object.values(exportsByModule).flat()].sort());
  for (const [module, names] of Object.entries(exportsByModule)) {
    const implementation = await import(`./lib/${module}.mjs`);
    for (const name of names) assert.equal(entry[name], implementation[name], name);
  }
});

test("the documented watchdog windows", () => {
  // Silence thresholds, not duration caps: first-byte (thinking turns — and any
  // request whose thinking state is UNKNOWN — get the longer one), byte-idle,
  // semantic-idle (the zombie-stream guard) and the 6h runaway backstop. The
  // windows are wide on purpose: a false kill is worse than a late verdict.
  assert.equal(defaults.firstByteTimeoutMs, 300000);
  assert.equal(defaults.firstByteThinkingTimeoutMs, 900000);
  assert.equal(defaults.byteIdleTimeoutMs, 600000);
  assert.equal(defaults.semanticIdleTimeoutMs, 1800000);
  assert.equal(defaults.hardCapTimeoutMs, 21600000);
  // The 600s total wall is gone; the deprecated names now report the layers.
  assert.equal(defaults.timeoutMs, defaults.hardCapTimeoutMs);
  assert.equal(defaults.idleTimeoutMs, defaults.byteIdleTimeoutMs);
  assert.equal(defaults.maxPromptChars, 120000);
  assert.equal(defaults.toolResultChars, 4000);
  assert.equal(defaults.messageChars, 20000);
});

test("watchdog windows accept only positive safe integers", () => {
  // These four windows must stay positive: 0 would mean "fire on the first
  // tick", which is never what a caller means by 0.
  const fallbacks = {
    firstByteTimeoutMs: 300000,
    firstByteThinkingTimeoutMs: 900000,
    byteIdleTimeoutMs: 600000,
    maxPromptChars: 120000,
    toolResultChars: 4000,
    messageChars: 20000,
  };
  const invalid = [0, -1, -Infinity, Infinity, 1.5, "10", "0", true, false, NaN, Number.MAX_SAFE_INTEGER + 1];
  for (const [field, fallback] of Object.entries(fallbacks)) {
    for (const value of invalid) {
      assert.equal(readSettings({ [field]: value })[field], fallback, `${field} rejects ${String(value)}`);
    }
    assert.equal(readSettings({ [field]: 1 })[field], 1, `${field} accepts a positive integer`);
  }
});

test("the two switchable windows treat 0 as OFF", () => {
  // semanticIdleMs and hardCapMs are the only layers an operator can switch
  // off: a backend may legitimately answer with heartbeats only, and an
  // operator may not want a process-level ceiling at all.
  const switchable = {
    semanticIdleTimeoutMs: 1800000,
    hardCapTimeoutMs: 21600000,
  };
  for (const [field, fallback] of Object.entries(switchable)) {
    assert.equal(readSettings({ [field]: 0 })[field], 0, `${field} accepts 0 = off`);
    for (const value of [-1, -Infinity, Infinity, 1.5, true, false, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(readSettings({ [field]: value })[field], fallback, `${field} rejects ${String(value)}`);
    }
    assert.equal(readSettings({ [field]: 1 })[field], 1, `${field} still accepts a positive integer`);
  }
  // The grouped form is the one the adapter reads; 0 must survive it too.
  const grouped = readSettings({ timeout: { semanticIdleMs: 0, hardCapMs: 0 } });
  assert.equal(grouped.semanticIdleTimeoutMs, 0);
  assert.equal(grouped.hardCapTimeoutMs, 0);
});

test("the pre-2.x names still resolve onto the new layers", () => {
  // An operator config that only knows `timeoutMs` / `idleTimeoutMs` keeps
  // working: the old idle maps to byte-idle, and an EXPLICIT old total maps to
  // the hard cap. Its old default (600000) does not — that default was the wall
  // this change removes, so leaving it unset must yield the 6h backstop.
  const legacy = readSettings({ idleTimeoutMs: 45000, timeoutMs: 900000 });
  assert.equal(legacy.byteIdleTimeoutMs, 45000);
  assert.equal(legacy.hardCapTimeoutMs, 900000);
  assert.equal(legacy.idleTimeoutMs, 45000);
  assert.equal(legacy.timeoutMs, 900000);
  // New names win over the deprecated ones.
  const both = readSettings({ byteIdleTimeoutMs: 7000, idleTimeoutMs: 45000, hardCapTimeoutMs: 1000, timeoutMs: 900000 });
  assert.equal(both.byteIdleTimeoutMs, 7000);
  assert.equal(both.hardCapTimeoutMs, 1000);
});

test("warmup defaults on and only an explicit false disables it", () => {
  assert.equal(defaults.warmup, true);
  assert.equal(readSettings({ warmup: false }).warmup, false);
  for (const value of [undefined, null, 0, "false", "true", {}, []]) {
    assert.equal(readSettings({ warmup: value }).warmup, true, `warmup stays on for ${String(value)}`);
  }
});

test("the documented modes", () => {
  assert.equal(defaults.permissionMode, "dontAsk");
  assert.equal(defaults.systemPrompt, "transcript");
  assert.equal(defaults.debug, false);
  assert.equal(defaults.directory, "");
});

test("the documented endpoints and credential path", () => {
  assert.equal(defaults.baseURL, "https://ai.catpaw.meituan.com");
  assert.equal(defaults.gateway, "https://catx.nocode.cn");
  // [\\/]: the same path is backslashed on Windows.
  assert.match(defaults.authPath, /meituan-catpaw[\\/]auth\.json$/);
});

test("the 23-tool seed hides every known native tool by default", () => {
  assert.equal(defaults.excludeNativeTools.length, 23);
  for (const name of [
    "bash", "read_file", "write", "grep", "web_fetch", "todo_write",
    "powershell", "docs_search", "fetch_docs", "km_search",
  ]) {
    assert.ok(defaults.excludeNativeTools.includes(name), `${name} should be excluded`);
  }
  // The default intent is "exclude everything the build offers", so the bridge
  // is allowed to patch the live remainder in; an explicit array is the
  // user's own list and the bridge must not auto-extend it.
  assert.equal(defaults.excludeAllNative, true);
  assert.equal(readSettings({ excludeNativeTools: ["bash"] }).excludeAllNative, false);
  assert.equal(readSettings({ excludeNativeTools: false }).excludeAllNative, false);
  assert.equal(readSettings({ excludeNativeTools: false }).excludeNativeTools.length, 0);
});

test("conversation continuity is on by default, keyed next to the credential", () => {
  assert.equal(defaults.conversationContinuity, true);
  assert.equal(readSettings({ conversationContinuity: false }).conversationContinuity, false);
  // The mapping lives under the account's own data root (the authPath's
  // directory), so a custom credential path gets its own map.
  assert.match(defaults.conversationIndexPath, /dsh-bridge[\\/]conversations\.json$/);
  assert.match(defaults.conversationIndexPath, /meituan-catpaw[\\/]/, "defaults sit under 妙手's data folder");
});

test("the catalogue matches the eleven models the list documents", () => {
  assert.equal(defaults.models.length, 11);
  assert.deepEqual(
    defaults.models.map((model) => model.id),
    ["107", "98", "91", "89", "97", "64", "10002518", "70", "10002533", "83", "0"],
  );
  for (const model of defaults.models) {
    assert.ok(Number(model.contextWindow) > 0, `${model.id} needs a context window`);
    assert.ok(Number(model.maxTokens) > 0, `${model.id} needs a max token count`);
    assert.ok(Array.isArray(model.params), `${model.id} needs a params list`);
  }
});

test("the visibility clock defaults to 10s and honours an explicit 0", () => {
  // Step C: this is a LOCAL tick (debug log + doctor), not a channel. 0 has to
  // survive as 0 — the classic `value || fallback` bug would read "off" as
  // "unset" and quietly tick every 10s for an operator who asked for silence.
  assert.equal(readSettings({}).visibility.progressIntervalMs, 10000);
  assert.equal(readSettings({ visibility: { progressIntervalMs: 0 } }).visibility.progressIntervalMs, 0);
  assert.equal(readSettings({ visibility: { progressIntervalMs: 2500 } }).visibility.progressIntervalMs, 2500);
  assert.equal(readSettings({ visibility: { progressIntervalMs: -5 } }).visibility.progressIntervalMs, 10000);
  assert.equal(readSettings({}).visibilityProgressIntervalMs, 10000, "the flat mirror keeps older readers working");
});

test("a bad permission mode falls back instead of being passed through", () => {
  assert.equal(readSettings({ permissionMode: "yolo" }).permissionMode, "dontAsk");
  assert.equal(readSettings({ systemPrompt: "everything" }).systemPrompt, "transcript");
});

test("an explicit empty exclusion list keeps the built-in tools", () => {
  assert.deepEqual(readSettings({ excludeNativeTools: false }).excludeNativeTools, []);
  assert.deepEqual(readSettings({ excludeNativeTools: ["bash"] }).excludeNativeTools, ["bash"]);
});

test("the native surface defaults to the full exclusion; a whitelist is separate", () => {
  // unset: no whitelist, so the excludeNativeTools path stays in charge
  assert.deepEqual(readSettings({}).exposedNativeTools, []);
  // the whitelist normalizes like a promise: trimmed, deduped, strings only
  assert.deepEqual(readSettings({ exposedNativeTools: ["read_file", " grep ", "read_file", 7] }).exposedNativeTools, [
    "read_file",
    "grep",
  ]);
  assert.deepEqual(readSettings({ exposedNativeTools: "read_file" }).exposedNativeTools, []);
});

test("the picker hides the points tier by default, and the row ships the switch", () => {
  assert.equal(defaults.hidePaidModels, true);
  assert.deepEqual(defaults.enabledModelIds, []);
  const row = readFileSync(new URL("./cordis.patch.yml", import.meta.url), "utf8");
  assert.match(row, /hidePaidModels:\s*true/, "the shipped row documents the visibility switch");
});

test("the shipped row does not redeclare the catalogue", async () => {
  const { readFileSync } = await import("node:fs");
  const row = readFileSync(new URL("./cordis.patch.yml", import.meta.url), "utf8");
  // Two copies of the model table is how an edit to one of them does nothing:
  // the row would win over DEFAULT_MODELS forever after installation.
  assert.doesNotMatch(row, /^\s+models:/m, "keep the catalogue in lib/models.mjs only");
});

test("the shipped catalogue carries sane cost data on every row", () => {
  for (const model of defaults.models) {
    assert.ok(
      model.rate === null || (typeof model.rate === "number" && Number.isFinite(model.rate) && model.rate >= 0),
      `${model.id} needs a rate that is a number or null`,
    );
  }
  assert.equal(
    defaults.models.find((model) => model.id === "0").rate,
    null,
    "Auto has no known rate, so it is not the free tier",
  );
});

test("the free tier of the shipped catalogue is exactly LongCat-2.5", () => {
  const free = defaults.models.filter((model) => model.rate === 0);
  assert.deepEqual(free.map((model) => model.id), ["107"], "LongCat-2.5 was re-keyed 10002544 → 107 upstream; the old ID now lives in `aliases`");
  assert.ok(free.every((model) => model.marketing === "限时免费"), "free rows carry the marketing badge");
});

test("the default CLI resolves to an existing, host-native build when one is installed", async () => {
  const { REPO_CLI, STANDALONE_CLI, APP_CLI, classifyCliBinary } = await import("./lib/config.mjs");
  const resolved = readSettings({}).cliPath;
  assert.ok(resolved && existsSync(resolved), "one of the default candidates must exist");
  const candidates = [REPO_CLI, STANDALONE_CLI, APP_CLI].filter((candidate) => existsSync(candidate));
  const nativePresent = candidates.some((candidate) => {
    const info = classifyCliBinary(candidate);
    return info === null || !info.foreign;
  });
  const info = classifyCliBinary(resolved);
  if (nativePresent) {
    assert.equal(info?.foreign, false, "a native build (e.g. 妙手's own) must win over the foreign packaged copy");
  } else {
    assert.equal(resolved, candidates[0], "without a native candidate, fall back to the first existing one");
  }
});

test("candidate selection prefers a host-native build over a foreign one", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pickCliCandidate } = await import("./lib/config.mjs");

  const dir = mkdtempSync(join(tmpdir(), "cli-pick-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (name, bytes) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  const macho = make("darwin-cli", Buffer.from("cffaedfe0c000001", "hex"));
  const pe = make("windows-cli", Buffer.concat([Buffer.from("MZ", "latin1"), Buffer.alloc(4)]));
  const elf = make("linux-cli", Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  const shim = make("wrapper.sh", Buffer.from("#!/bin/sh\n"));

  const native = process.platform === "win32" ? pe : process.platform === "darwin" ? macho : elf;
  // the native build wins even when a foreign one is listed first
  assert.equal(pickCliCandidate([macho, pe, elf, shim]), native === shim ? shim : native, "native beats foreign");
  // no native candidate: keep the order of the foreign list — the fail-fast
  // diagnostic names it, and hiding it behind a later foreign one buys nothing
  const foreigns = [macho, pe, elf].filter((candidate) => candidate !== native);
  assert.equal(pickCliCandidate(foreigns), foreigns[0], "all-foreign lists keep their order");
  if (process.platform === "win32") {
    // On Windows an unknown-format `.sh` is NOT spawnable (CreateProcess only
    // accepts .exe/.cmd/.bat), so it no longer beats a foreign binary — the
    // all-foreign order stands.
    assert.equal(pickCliCandidate(foreigns.concat(shim)), foreigns[0]);
    // but a `.cmd` shim is a native Windows format and still wins
    const cmd = make("wrapper.cmd", Buffer.from("@echo off\r\n", "latin1"));
    assert.equal(pickCliCandidate(foreigns.concat(cmd)), cmd, "a .cmd shim is spawnable on Windows");
  } else {
    // On POSIX the spawn itself is the decider: a `.sh` wrapper is spawnable
    // and beats a foreign binary
    assert.equal(pickCliCandidate(foreigns.concat(shim)), shim);
  }
  assert.equal(pickCliCandidate([]), "");
  assert.equal(pickCliCandidate([join(dir, "does-not-exist")]), "");
});

test("an unknown-format CLI candidate is foreign on Windows, spawnable on POSIX", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pickCliCandidate } = await import("./lib/config.mjs");

  const dir = mkdtempSync(join(tmpdir(), "cli-unknown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (name, bytes) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
  // The reported shape: a POSIX shell script sitting in `~/.catpaw-dsh/bin/`
  // (no native magic bytes, no Windows extension) next to 妙手's own PE build.
  const posixScript = make("catpaw-cli", Buffer.from("#!/bin/sh\n"));
  const pe = make("catpaw-cli.exe", Buffer.concat([Buffer.from("MZ", "latin1"), Buffer.alloc(4)]));

  if (process.platform === "win32") {
    assert.equal(
      pickCliCandidate([posixScript, pe]),
      pe,
      "an unknown-format .sh must not shadow the native Windows build (the spawn would die ENOENT/EINVAL)",
    );
    // `.cmd` / `.bat` shims keep their spawnable semantics
    const shim = make("shim.cmd", Buffer.from("@echo off\r\n", "latin1"));
    assert.equal(pickCliCandidate([posixScript, shim, pe]), shim, "a .cmd shim still beats the PE in candidate order");
  } else {
    // POSIX keeps the old semantics: unknown format is spawnable, and a
    // `.sh` script ahead of a foreign (or even native-looking) binary wins.
    assert.equal(pickCliCandidate([posixScript, pe]), posixScript);
    const elf = make("catpaw", Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    if (process.platform === "linux") assert.equal(pickCliCandidate([posixScript, elf]), posixScript);
    if (process.platform === "darwin") assert.equal(pickCliCandidate([posixScript, pe]), posixScript);
  }
});

test("the documented resolution order holds", async (t) => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "cli-order-"));
  // On Windows the fixture must be a `.cmd` shim: an unknown-format `.sh`
  // script is foreign there and can never win, so "explicit always wins"
  // only holds with a platform-valid shim.
  const own = process.platform === "win32" ? join(dir, "my-cli.cmd") : join(dir, "my-cli");
  writeFileSync(own, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
  const packaged = readSettings({}).cliPath;

  t.after(() => {
    delete process.env.CATPAW_CLI;
  });

  // an explicit setting always wins
  assert.equal(readSettings({ cliPath: own }).cliPath, own);

  // the environment beats the packaged copy
  process.env.CATPAW_CLI = own;
  assert.equal(readSettings({}).cliPath, own);

  // a path that does not exist is skipped rather than trusted
  process.env.CATPAW_CLI = join(dir, "missing");
  assert.equal(readSettings({}).cliPath, packaged);
});

test("the packaged copy of catpaw-cli is a Windows PE build", async (t) => {
  if (process.platform !== "win32" || process.arch !== "x64") {
    t.skip("this repository only maintains the win32-x64 sub-package");
    return;
  }
  const { REPO_CLI, classifyCliBinary } = await import("./lib/config.mjs");
  const info = classifyCliBinary(REPO_CLI);
  assert.equal(info?.platform, "win32", "the packaged build is the Windows PE binary");
  assert.match(info.format, /PE/, "it should be recognized as PE");
});

test("a CLI binary built for another platform is identified by its magic bytes", async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { classifyCliBinary } = await import("./lib/config.mjs");

  const dir = mkdtempSync(join(tmpdir(), "cli-magic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = (name, bytes) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };

  // A macOS build is exactly this shape: a Mach-O 64-bit executable
  const macho = make("darwin-cli", Buffer.from("cffaedfe0c00000100000002", "hex"));
  const pe = make("windows-cli", Buffer.concat([Buffer.from("MZ", "latin1"), Buffer.alloc(6)]));
  const elf = make("linux-cli", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
  const wrapper = make("wrapper.cmd", Buffer.from("@echo off\r\n", "latin1"));

  // `foreign` is relative to the host this test runs on, so each expectation
  // is a comparison against process.platform rather than a hard-coded value
  const isForeign = (platform) => platform !== process.platform;

  const darwinInfo = classifyCliBinary(macho);
  assert.equal(darwinInfo.platform, "darwin");
  assert.equal(darwinInfo.foreign, isForeign("darwin"), "Mach-O only runs on macOS");
  assert.match(darwinInfo.format, /Mach-O/);

  const winInfo = classifyCliBinary(pe);
  assert.equal(winInfo.platform, "win32");
  assert.equal(winInfo.foreign, isForeign("win32"), "PE only runs on Windows");

  const linuxInfo = classifyCliBinary(elf);
  assert.equal(linuxInfo.platform, "linux");
  assert.equal(linuxInfo.foreign, isForeign("linux"), "ELF only runs on Linux");

  // A wrapper script (or an unreadable path) is an unknown format and never
  // blocks the spawn — the spawn itself is the decider there
  assert.equal(classifyCliBinary(wrapper), null);
  assert.equal(classifyCliBinary(join(dir, "does-not-exist")), null);
});

test("the documented reasoning rows exist for every model but Auto", async () => {
  const { reasoningFor } = await import("./lib/models.mjs");
  const models = readSettings({}).models;
  const rows = models.map((model) => [String(model.id), reasoningFor(model)]);
  const withoutRow = rows.filter(([, row]) => !row).map(([id]) => id);
  assert.deepEqual(withoutRow, ["0"], "only Auto has no reasoning row");

  const efforts = Object.fromEntries(rows.map(([id, row]) => [id, row ? row.efforts.map((effort) => effort.id) : []]));
  // These groupings are what README's model table promises. The ladders follow
  // each model's own parameter definitions: MiniMax has five effort tiers,
  // DeepSeek-V4-Pro only two (no low), the thinking-only models one switch.
  for (const id of ["107", "70"]) assert.deepEqual(efforts[id], ["off", "high"], id);
  for (const id of ["98", "91", "89"]) assert.deepEqual(efforts[id], ["low", "high", "max"], id);
  assert.deepEqual(efforts["10002518"], ["low", "medium", "high", "xhigh", "max"], "10002518");
  assert.deepEqual(efforts["97"], ["off", "low", "high", "max"], "97");
  assert.deepEqual(efforts["64"], ["off", "high", "max"], "64");
  for (const id of ["10002533", "83"]) assert.deepEqual(efforts[id], ["off", "low", "high", "max"], id);
});

test("the catalogue carries each model's own context window, not one shared 1M", () => {
  const byId = Object.fromEntries(readSettings({}).models.map((model) => [String(model.id), model]));
  for (const id of ["98", "91", "89"]) assert.equal(byId[id].contextWindow, 800000, `GLM-5.3's whole family caps at 800K`);
  assert.equal(byId["97"].contextWindow, 600000, "DeepSeek-V4.1-Flash caps at 600K");
  assert.equal(byId["64"].contextWindow, 700000, "DeepSeek-V4-Pro caps at 700K");
  assert.equal(byId["107"].contextWindow, 1024000, "LongCat-2.5 (re-keyed 10002544 → 107) keeps 1M");
});

test("every shipped row carries parameter definitions the ladders are built from", () => {
  for (const model of readSettings({}).models) {
    if (model.id === "0") continue;
    assert.ok(Array.isArray(model.paramDefs) && model.paramDefs.length > 0, `${model.id} needs paramDefs`);
  }
});

test("the static catalogue pins supportImage on the vision-capable models", () => {
  // 2026-11 live model-types: 7 of 11 rows carry supportImage: true.
  // The flag is mirrored here because the upstream re-keyed LongCat-2.5
  // (10002544 → 107) and the live merge can no longer find it by the old ID;
  // without the static flag the DSH host would treat the model as text-only.
  const VISION_IDS = new Set(["107", "98", "91", "97", "70", "10002533", "83"]);
  for (const model of readSettings({}).models) {
    if (model.id === "0") continue; // Auto has no vision
    if (VISION_IDS.has(model.id)) {
      assert.equal(model.supportImage, true, `${model.id} should pin supportImage: true`);
    } else {
      assert.ok(!("supportImage" in model) || model.supportImage === false, `${model.id}: text-only`);
    }
  }
});

// ---------------------------------------------------------------------------
// Tool-name aliasing (A1) + the OpenAI `function`-wrapped call shape (T3).
// `toolAliases` stands in for this turn's tool table: a `dsh_` alias on the
// left, the host tool name it maps to on the right.
// ---------------------------------------------------------------------------
const toolAliases = new Map([
  ["dsh_bash", "bash"],
  ["dsh_read", "read"],
  ["dsh_glob", "glob"],
]);

test("toolNameAliases defaults to an empty list (the built-in table stays in charge)", () => {
  assert.deepEqual(readSettings({}).toolNameAliases, []);
  // A non-array or a pair that fails validation falls back to [] rather than
  // throwing: `from` must be a non-empty string (lowercased), `to` a
  // non-empty string kept verbatim.
  assert.deepEqual(readSettings({ toolNameAliases: "nope" }).toolNameAliases, []);
  assert.deepEqual(readSettings({ toolNameAliases: [["read_file", 5]] }).toolNameAliases, []);
  assert.deepEqual(readSettings({ toolNameAliases: [[1, "x"]] }).toolNameAliases, []);
  assert.deepEqual(
    readSettings({ toolNameAliases: [["My_Tool", "bash"], ["read_file", "glob"], ["", "noop"]] }).toolNameAliases,
    [["my_tool", "bash"], ["read_file", "glob"]],
    "`from` is lowercased, `to` kept verbatim, empty `from` dropped",
  );
});

test("a user alias pair wins over the built-in table and still needs its target this turn", () => {
  // my_new_tool -> bash: a name the host offers this turn, so it remaps
  assert.equal(resolveToolName("my_new_tool", toolAliases, undefined, new Map([["my_new_tool", "bash"]])), "bash");
  // -> ghost_tool: the target is absent this turn, so the remap is a no-op and
  // the name falls through (no fuzzy rescue either) and stays as written
  assert.equal(
    resolveToolName("my_new_tool", toolAliases, undefined, new Map([["my_new_tool", "ghost_tool"]])),
    "my_new_tool",
  );
  // user pair overrides a built-in entry for the same key: read_file is
  // built-in -> read, but the user points it at glob, which is offered
  assert.equal(resolveToolName("read_file", toolAliases, undefined, new Map([["read_file", "glob"]])), "glob");
});

test("parseToolCalls applies user alias pairs end to end and fires onResolve", () => {
  const events = [];
  const calls = parseToolCalls(
    '[{"name":"my_new_tool","arguments":{"command":"ls"}}]',
    toolAliases,
    (from, to) => events.push([from, to]),
    new Map([["my_new_tool", "bash"]]),
  );
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }]);
  assert.deepEqual(events, [["my_new_tool", "bash"]]);
});

test("an OpenAI-style function-wrapped call is read off its function object", () => {
  // name/arguments nested under `function`, arguments arriving as a JSON
  // string (the OpenAI shape)
  const calls = parseToolCalls('{"function":{"name":"dsh_bash","arguments":"{\\"command\\":\\"ls\\"}"}}', toolAliases);
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }]);
});

test("the function-wrapped shape also parses in the array form", () => {
  const calls = parseToolCalls('[{"function":{"name":"dsh_read","arguments":{"file_path":"/a"}}}]', toolAliases);
  assert.deepEqual(calls, [{ name: "read", arguments: { file_path: "/a" } }]);
});

test("an item with no name key and no function object yields no call", () => {
  assert.deepEqual(parseToolCalls('[{"id":1}]', toolAliases), []);
});

test("an `input`-keyed bare call reads its arguments, not an empty object", () => {
  // The raw-call verdict confirms `input` as an args container; parseToolCalls
  // must actually read it, or the rescued call would execute with `{}`.
  assert.deepEqual(parseToolCalls('{"name":"dsh_bash","input":{"command":"ls"}}', toolAliases), [
    { name: "bash", arguments: { command: "ls" } },
  ]);
});

// ---------------------------------------------------------------------------
// C1 compatibility hardening: the expanded alias table and its multi-target
// platform-split entries.
// ---------------------------------------------------------------------------
test("the built-in alias table carries Tier-1 (47) + Tier-2 (35) + root-cause-3 (6) (size + spot check)", () => {
  // 31 original entries + 16 Tier-1 additions (11 multi-target shell entries
  // incl. the `bash` gap, `cmd`, and the five single-target planning/web/
  // file/hand-off priors) + 35 Tier-2 entries (1.11.0: subagent / web /
  // job / cwd / image / interaction / goal / code-search families, plus the
  // bare-`task` rescue). Tier-2 keys are LOWERCASE: resolveToolName
  // lowercases the incoming name before the lookup, so a capitalized key
  // could never hit.
  // 1.15.2 (root cause 3) adds 6 more: `codebase_search` / `semantic_code_search`
  // / `search_codebase` → grep, `agent` / `agent_task` → subagent,
  // `file_search` → glob. Each was a name NO layer could reach (normalized
  // Levenshtein distance 3–4, past the exact cap of 2), so a live session
  // handed them to the host verbatim and every call failed with "pending
  // native tool schema is missing or ambiguous".
  assert.equal(TOOL_NAME_ALIASES.size, 88, "Tier-1 (47) + Tier-2 (35) + root-cause-3 (6)");
  for (const [from, to] of [
    ["terminal", ["bash", "pwsh"]],
    ["command", ["bash", "pwsh"]],
    ["bash", ["bash", "pwsh"]],
    ["cmd", "pwsh"],
    ["str_replace_editor", "edit"],
    ["search_web", "web_search"],
    ["write_todos", "todo_write"],
    ["list_directory", "glob"],
    ["ripgrep", "grep"],
    ["present_file", "present"],
    ["file_read", "read"],
    ["file_write", "write"],
    // 1.11.0 Tier-2 representatives across the new families
    ["bashoutput", "job_output"],
    ["killshell", "job_kill"],
    ["set_goal", "update_goal"],
    ["get_cwd", "working_directory"],
    ["read_image_file", "read_image"],
    ["spawn_subagent", "subagent"],
    ["task", ["subagent", "team_task_create"]],
    // 1.15.2 root-cause-3 representatives: the coding priors the fuzzy cap (2)
    // could never reach
    ["codebase_search", "grep"],
    ["agent", "subagent"],
    ["file_search", "glob"],
  ]) {
    assert.deepEqual(TOOL_NAME_ALIASES.get(from), to, `${from} → ${JSON.stringify(to)}`);
  }
  // negative discipline: these names are NOT in the table (lowercase key
  // convention: the guard checks the key the resolver actually looks up).
  // NOTE: `task` was here in the 1.11.0 draft but is now a RESCUE entry
  // (`task` → [subagent, team_task_create]), so it moved OUT of this list.
  for (const absent of [
    "search", "ls", "rg", "http_post", "http_put", "http_delete", "fetch", "http_request", "find",
    "cron", "python", "screenshot", "download_file", "request_url", "clarify", "remind",
    "browser", "notebook_edit",
  ]) {
    assert.equal(TOOL_NAME_ALIASES.has(absent), false, `${absent} stays out`);
  }
});

test("`set_goal` resolves to `update_goal`, not the fuzzy layer's `get_goal`", () => {
  // The standing mislabel 1.11.0 repairs: `set_goal` normalizes to `setgoal`,
  // Levenshtein-1 from `getgoal`, so with no table entry the fuzzy layer
  // uniquely hijacked a WRITE intent onto the read tool. The table entry
  // now outranks the fuzzy pass — a write lands on the write tool.
  const goals = new Map([
    ["dsh_get_goal", "get_goal"],
    ["dsh_create_goal", "create_goal"],
    ["dsh_update_goal", "update_goal"],
  ]);
  assert.equal(resolveToolName("set_goal", goals), "update_goal");
  // the target-absent gate still holds: when only `get_goal` is offered the
  // table entry's target is a no-op for the round and the fuzzy layer takes
  // charge — `setgoal` is a unique Levenshtein-1 hit on `getgoal`, so the
  // pre-1.11.0 behaviour (write intent onto the read tool) is what this host
  // shape gets; the table entry only fires where `update_goal` actually is
  assert.equal(resolveToolName("set_goal", new Map([["dsh_get_goal", "get_goal"]])), "get_goal");
});

test("`task` lands on the delegation target when offered, blocking the `bash` fuzzy hijack", () => {
  // The 1.11.0 rescue entry: with `subagent` offered (nearly every preset),
  // the bare name is pulled up into the table layer BEFORE the fuzzy pass can
  // hijack it onto `bash` (Levenshtein-2). First offered target wins, so a
  // team preset offering both lands on `subagent` (delegation is the
  // dominant prior); a team-board-only preset lands on the board.
  const both = new Map([
    ["dsh_subagent", "subagent"],
    ["dsh_team_task_create", "team_task_create"],
    ["dsh_bash", "bash"],
  ]);
  assert.equal(resolveToolName("task", both), "subagent", "the first offered target wins");
  const boardOnly = new Map([
    ["dsh_team_task_create", "team_task_create"],
    ["dsh_bash", "bash"],
  ]);
  assert.equal(resolveToolName("task", boardOnly), "team_task_create");
  // the documented RESIDUAL corner: neither target offered → the entry is a
  // round-wide no-op, the fuzzy pass stays in charge, and `task` is hijacked
  // onto `bash`. Pinned here so a future table change cannot silently move
  // this behaviour without notice.
  const noTargets = new Map([["dsh_bash", "bash"]]);
  assert.equal(resolveToolName("task", noTargets), "bash", "residual fuzzy hijack with no rescue target offered");
});

test("a user pair whose target is absent falls back to the built-in multi-target entry", () => {
  // `toolNameAliases: [["terminal","bash"]]` on a pwsh-only host: the user
  // target is absent this turn, so the built-in ["bash","pwsh"] entry takes
  // over and picks `pwsh` — the user's intent is not lost, just redirected
  const pwshOnly = new Map([["dsh_pwsh", "pwsh"]]);
  assert.equal(
    resolveToolName("terminal", pwshOnly, undefined, new Map([["terminal", "bash"]])),
    "pwsh",
    "absent user target falls back to the built-in multi-target entry",
  );
  // when the user target IS offered this turn it still wins over the
  // built-in list order
  const dual = new Map([["dsh_bash", "bash"], ["dsh_pwsh", "pwsh"]]);
  assert.equal(
    resolveToolName("terminal", dual, undefined, new Map([["terminal", "bash"]])),
    "bash",
    "the user target, when present, beats the built-in order",
  );
});
