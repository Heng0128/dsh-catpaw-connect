import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { apply } from "./index.js";
import { freeFirst, inputModalitiesFor, isModelFree, modelBadge, modelLabel, rateLabel, reasoningFor, visibleModels } from "./lib/models.mjs";
import { readSettings } from "./lib/config.mjs";
import {
  liveCatalog,
  liveCatalogSource,
  loadPersistedCatalog,
  mergedModel,
  persistCatalog,
  refreshLiveCatalog,
  replaceLiveCatalog,
  withLiveCatalog,
} from "./lib/catalog.mjs";
import { normalizeModelType } from "./login.mjs";

// fileURLToPath, not `.pathname`: this repository lives under a path with CJK
// characters, which URL-encodes into something the filesystem cannot find.
const FAKE_CLI = fileURLToPath(new URL("./fixtures/fake-cli.mjs", import.meta.url));

/**
 * A mount that never touches the network: the auth file is pointed at a path
 * that does not exist, so the live-catalog refresh has no token to spend.
 */
function mount(overrides = {}, { editor, fiber } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-visibility-"));
  const authPath = join(dir, "no-credential.json");
  let adapter = null;
  const tools = [];
  const disposers = [];
  const ctx = {
    llm: { registerAdapter: (_providers, instance) => (adapter = instance) },
    tools: { register: (tool) => tools.push(tool) },
    effect: (factory) => disposers.push(factory()),
    get: (name) => (name === "configEditor" ? editor : undefined),
    ...(fiber ? { fiber } : {}),
  };
  const config = { cliPath: FAKE_CLI, authPath, debug: false, ...overrides };
  apply(ctx, config);
  return {
    adapter,
    tools,
    settings: readSettings(config),
    dispose: () => disposers.forEach((fn) => fn?.()),
  };
}

// --- the cost columns the model-types endpoint speaks ----------------------

test("rate multipliers arrive as strings and normalize to numbers", () => {
  const row = normalizeModelType({
    modelTypeId: 89,
    modelTypeName: "glm-5.3",
    parameterDefinitions: [{ id: "context" }, { id: "effort" }],
    extendedInfo: { rateMultiplier: "0.59" },
  });
  assert.deepEqual(row, {
    id: "89",
    name: "glm-5.3",
    params: ["context", "effort"],
    paramDefs: [
      { id: "context", type: "" },
      { id: "effort", type: "" },
    ],
    rate: 0.59,
    marketing: null,
  });
});

test("full parameter definitions normalize into paramDefs and a context cap", () => {
  const row = normalizeModelType({
    modelTypeId: 64,
    modelTypeName: "deepseek-v4-pro",
    parameterDefinitions: [
      {
        id: "context",
        type: "ENUM",
        defaultValue: "204800",
        values: [
          { value: "204800", displayName: "200K" },
          { value: "700000", displayName: "1M" },
        ],
      },
      {
        id: "thinking",
        type: "BOOLEAN",
        defaultValue: "true",
        values: [
          { value: "true", displayName: "开启", increasesCost: true },
          { value: "false", displayName: "关闭" },
        ],
      },
      {
        id: "effort",
        type: "ENUM",
        defaultValue: "high",
        values: [
          { value: "high", displayName: "均衡" },
          { value: "max", displayName: "极致" },
        ],
      },
    ],
  });
  assert.deepEqual(row.paramDefs, [
    {
      id: "context",
      type: "ENUM",
      defaultValue: "204800",
      values: [
        { value: "204800", displayName: "200K" },
        { value: "700000", displayName: "1M" },
      ],
    },
    {
      id: "thinking",
      type: "BOOLEAN",
      defaultValue: "true",
      values: [
        { value: "true", displayName: "开启", increasesCost: true },
        { value: "false", displayName: "关闭" },
      ],
    },
    {
      id: "effort",
      type: "ENUM",
      defaultValue: "high",
      values: [
        { value: "high", displayName: "均衡" },
        { value: "max", displayName: "极致" },
      ],
    },
  ]);
  assert.equal(row.contextMax, 700000, "the context cap is the largest value the backend accepts");
});

test("a zero rate plus marketing copy is the free tier", () => {
  const row = normalizeModelType({
    modelTypeId: 107,
    modelTypeName: "LongCat-2.5",
    extendedInfo: { rateMultiplier: "0.00", marketingCopy: "限时免费" },
  });
  assert.equal(row.rate, 0);
  assert.equal(row.marketing, "限时免费");
});

test("an absent or empty extendedInfo leaves rate and marketing null", () => {
  const bare = normalizeModelType({ modelTypeId: 0, modelTypeName: "auto", parameterDefinitions: [] });
  assert.equal(bare.rate, null);
  assert.equal(bare.marketing, null);
  const empty = normalizeModelType({
    modelTypeId: 64,
    modelTypeName: "deepseek-v4-pro",
    extendedInfo: { marketingCopy: "" },
  });
  assert.equal(empty.rate, null);
  assert.equal(empty.marketing, null);
});

// --- the visibility helpers themselves -------------------------------------

test("free means an explicit zero rate; unknown never counts as free", () => {
  assert.equal(isModelFree({ rate: 0 }), true);
  assert.equal(isModelFree({ rate: 0.06 }), false);
  assert.equal(isModelFree({ rate: null }), false, "Auto's unknown consumption is not a free pass");
  assert.equal(isModelFree({}), false);
});

test("the badge reads 免费 for the free tier and N× for a multiplier", () => {
  assert.equal(rateLabel({ rate: 0 }), "免费");
  assert.equal(rateLabel({ rate: 0.59 }), "0.59×");
  assert.equal(rateLabel({ rate: 0.06 }), "0.06×");
  assert.equal(rateLabel({ rate: 1 }), "1×");
  assert.equal(rateLabel({ rate: null }), null);
  assert.equal(rateLabel({}), null);
});

test("the marketing copy wins over the computed badge in the picker name", () => {
  assert.equal(modelLabel({ name: "LongCat-2.5", rate: 0, marketing: "限时免费" }), "LongCat-2.5 · 限时免费");
  assert.equal(modelLabel({ name: "GLM-5.3", rate: 0.59 }), "GLM-5.3 · 0.59×");
  assert.equal(modelLabel({ name: "Auto", rate: null }), "Auto");
});

test("the picker chip: free tier is a success tone, points a neutral one, unknown has none", () => {
  // The chip is the host's LlmModelBadge: a localized text object (the host
  // requires the English entry and garbles a bare string) plus a tone.
  const free = modelBadge({ name: "LongCat-2.5", rate: 0, marketing: "限时免费" });
  assert.deepEqual(free, { text: { en: "Free (limited time)", zh: "限时免费" }, tone: "success" });
  assert.deepEqual(modelBadge({ name: "LongCat-2.5", rate: 0 }).text, { en: "Free (limited time)", zh: "限时免费" });
  assert.deepEqual(modelBadge({ name: "GLM-5.3", rate: 0.59 }), {
    text: { en: "0.59× points", zh: "积分 0.59×" },
    tone: "neutral",
  });
  assert.equal(modelBadge({ name: "Auto", rate: null }), null, "an unknown cost advertises no chip");
  assert.equal(modelBadge({}), null);
});

test("freeFirst keeps catalogue order inside both groups", () => {
  const sorted = freeFirst([{ id: "1", rate: 0.5 }, { id: "2", rate: 0 }, { id: "4", rate: 0.3 }, { id: "3", rate: 0 }]);
  assert.deepEqual(sorted.map((model) => model.id), ["2", "3", "1", "4"]);
});

test("hidePaid keeps only the free tier, and an empty free tier falls back to all", () => {
  const withFree = [{ id: "1", rate: 0.5 }, { id: "2", rate: 0 }, { id: "3", rate: null }];
  assert.deepEqual(visibleModels(withFree, { hidePaid: true }).map((model) => model.id), ["2"]);
  const noFree = [{ id: "1", rate: 0.5 }, { id: "3", rate: null }];
  assert.deepEqual(
    visibleModels(noFree, { hidePaid: true }).map((model) => model.id),
    ["1", "3"],
    "a catalogue with no free tier must not leave the picker empty",
  );
});

test("a whitelist narrows after the free filter and an empty pick keeps the list", () => {
  const models = [{ id: "1", rate: 0.5 }, { id: "2", rate: 0 }, { id: "3", rate: 0 }];
  assert.deepEqual(visibleModels(models, { hidePaid: true, enabledModelIds: ["3"] }).map((model) => model.id), ["3"]);
  assert.deepEqual(
    visibleModels(models, { hidePaid: false, enabledModelIds: ["9"] }).map((model) => model.id),
    ["2", "3", "1"],
    "ids that match nothing fall back to the unfiltered list",
  );
  assert.deepEqual(
    visibleModels(models, { enabledModelIds: [] }).map((model) => model.id),
    ["2", "3", "1"],
    "an empty whitelist means all, still free first",
  );
});

// --- live cost data laid over the static table -----------------------------

test("a live rate overrides the static one; an upstream omission does not", () => {
  const restore = withLiveCatalog([{ id: "89", rate: 0, marketing: "限时免费" }, { id: "0", rate: null }]);
  try {
    const glm = mergedModel({ id: "89", name: "GLM-5.3", rate: 0.59 });
    assert.equal(glm.rate, 0);
    assert.equal(glm.marketing, "限时免费");
    const auto = mergedModel({ id: "0", name: "Auto", rate: null });
    assert.equal(auto.rate, null, "the live null must not clobber a concrete static rate");
    assert.equal(mergedModel({ id: "83", name: "Kimi-K3", rate: 0.94 }).rate, 0.94, "an absent live row leaves the entry as-is");
  } finally {
    restore();
  }
});

test("live parameter definitions and context caps override the static table", () => {
  const restore = withLiveCatalog([
    {
      id: "64",
      rate: 0.48,
      paramDefs: [
        { id: "effort", type: "ENUM", defaultValue: "high", values: [{ value: "high" }, { value: "max" }] },
      ],
      contextMax: 700000,
    },
  ]);
  try {
    const pro = mergedModel({ id: "64", name: "DeepSeek-V4-Pro", contextWindow: 1024000, paramDefs: [] });
    assert.equal(pro.contextWindow, 700000, "the live cap wins");
    assert.equal(pro.paramDefs.length, 1, "the live definitions win");
    assert.equal(mergedModel({ id: "83", name: "Kimi-K3", contextWindow: 1024000 }).contextWindow, 1024000, "an absent live row keeps the static window");
  } finally {
    restore();
  }
});

// --- the persisted live catalogue (cold-start hydration) ---------------------
// The last successful fetch is mirrored to <auth dir>/dsh-bridge/live-catalog-<digest>.json;
// a cold cache hydrates only the matching profile, so per-model effort tiers and
// context caps survive a process restart without crossing endpoints.

function profileIdentity(settings) {
  const absolute = resolve(String(settings.authPath ?? "").trim());
  return JSON.stringify([
    process.platform === "win32" ? absolute.toLowerCase() : absolute,
    String(settings.baseURL ?? "").trim().replace(/\/+$/, ""),
  ]);
}

function catalogFileFor(settings) {
  const digest = createHash("sha256").update(profileIdentity(settings)).digest("hex");
  return join(dirname(settings.authPath), "dsh-bridge", `live-catalog-${digest}.json`);
}

/** The drifted two-tier Kimi-K3 row a live fetch would have produced. */
const PERSISTED_ROW = {
  id: "83",
  name: "Kimi-K3",
  contextWindow: 1024000,
  paramDefs: [
    {
      id: "effort",
      type: "ENUM",
      defaultValue: "high",
      values: [
        { value: "high", displayName: "中" },
        { value: "max", displayName: "高" },
      ],
    },
  ],
  contextMax: 512000,
  supportImage: true,
};

test("persist → load round-trips: a disk hit hydrates tiers and caps into the merge", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-catalog-"));
  const settings = { authPath: join(dir, "auth.json") };
  persistCatalog(settings, [PERSISTED_ROW]);
  const catalog = loadPersistedCatalog(settings);
  assert.equal(liveCatalogSource(settings), "disk", "a disk hit is its own source, not live");
  const persisted = JSON.parse(readFileSync(catalogFileFor(settings), "utf8"));
  assert.equal(persisted.identity, profileIdentity(settings), "the payload names its normalized profile");
  assert.equal(catalog.at, persisted.at, "the persisted timestamp, not now: the TTL check still fires a live refresh");
  const kimi = mergedModel({ id: "83", name: "Kimi-K3", contextWindow: 1024000 }, settings);
  assert.equal(kimi.contextWindow, 512000, "the persisted context cap survives the cold start");
  assert.equal(kimi.paramDefs.length, 1, "the persisted definitions survive the cold start");
  assert.deepEqual(
    reasoningFor(kimi).efforts.map((effort) => effort.id),
    ["high", "max"],
    "the drifted two-tier ladder, not the generic three",
  );
  assert.equal(kimi.supportImage, true, "the persisted vision flag survives the cold start");
  assert.deepEqual(inputModalitiesFor(kimi), ["text", "image"], "a persisted VLM row stays a vision route");
});

test("one auth directory persists and hydrates separate catalogues per baseURL", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-catalog-"));
  const authPath = join(dir, "auth.json");
  const first = { authPath, baseURL: " https://catalog-one.example/v1/// " };
  const second = { authPath, baseURL: "https://catalog-two.example/v1/" };
  persistCatalog(first, [{ ...PERSISTED_ROW, contextMax: 410000, rate: 0.2 }]);
  persistCatalog(second, [{ ...PERSISTED_ROW, id: "89", name: "GLM-5.3", contextMax: 820000, rate: 0.8 }]);

  const firstFile = catalogFileFor(first);
  const secondFile = catalogFileFor(second);
  assert.notEqual(firstFile, secondFile, "different endpoints must not share a persisted file");
  assert.deepEqual(
    readdirSync(dirname(firstFile)).sort(),
    [basename(firstFile), basename(secondFile)].sort(),
    "the shared auth directory contains one file per endpoint",
  );
  const firstPayload = JSON.parse(readFileSync(firstFile, "utf8"));
  const secondPayload = JSON.parse(readFileSync(secondFile, "utf8"));
  assert.equal(firstPayload.identity, profileIdentity(first));
  assert.equal(secondPayload.identity, profileIdentity(second));
  assert.equal(JSON.parse(firstPayload.identity)[1], "https://catalog-one.example/v1", "the endpoint is normalized before hashing");

  const firstCatalog = loadPersistedCatalog(first);
  const firstMerged = mergedModel({ id: "83", contextWindow: 1024000, rate: 1 }, first);
  assert.equal(firstMerged.contextWindow, 410000, "the first endpoint hydrates its own context cap");
  assert.equal(firstMerged.rate, 0.2, "the first endpoint hydrates its own rate");
  const crossFromFirst = mergedModel({ id: "89", contextWindow: 1024000, rate: 1 }, first);
  assert.equal(crossFromFirst.contextWindow, 1024000, "the second endpoint's context cap cannot cross profiles");
  assert.equal(crossFromFirst.rate, 1, "the second endpoint's rate cannot cross profiles");

  const secondCatalog = loadPersistedCatalog(second);
  assert.notStrictEqual(firstCatalog, secondCatalog, "each endpoint has its own in-memory bucket");
  const secondMerged = mergedModel({ id: "89", contextWindow: 1024000, rate: 1 }, second);
  assert.equal(secondMerged.contextWindow, 820000, "the second endpoint hydrates its own context cap");
  assert.equal(secondMerged.rate, 0.8, "the second endpoint hydrates its own rate");
  const crossFromSecond = mergedModel({ id: "83", contextWindow: 1024000, rate: 1 }, second);
  assert.equal(crossFromSecond.contextWindow, 1024000, "the first endpoint's context cap cannot cross profiles");
  assert.equal(crossFromSecond.rate, 1, "the first endpoint's rate cannot cross profiles");
  assert.equal(mergedModel({ id: "83", contextWindow: 1024000, rate: 1 }, first).contextWindow, 410000, "hydrating the second profile leaves the first intact");
});

test("a persisted identity mismatch leaves an existing cache untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-catalog-"));
  const settings = { authPath: join(dir, "auth.json"), baseURL: "https://catalog-one.example/v1" };
  const other = { ...settings, baseURL: "https://catalog-two.example/v1" };
  persistCatalog(settings, [PERSISTED_ROW]);
  const catalog = loadPersistedCatalog(settings);
  const originalMap = catalog.map;
  const originalAt = catalog.at;
  const file = catalogFileFor(settings);
  const foreignModels = [{ ...PERSISTED_ROW, contextMax: 1, rate: 0 }];

  writeFileSync(file, JSON.stringify({ identity: profileIdentity(other), at: originalAt + 1, models: foreignModels }));
  assert.strictEqual(loadPersistedCatalog(settings), catalog);
  assert.strictEqual(catalog.map, originalMap, "a foreign payload must not replace the merge map");
  assert.equal(catalog.source, "disk");
  assert.equal(catalog.at, originalAt, "a foreign payload must not change the TTL timestamp");
  assert.equal(mergedModel({ id: "83" }, settings).contextWindow, PERSISTED_ROW.contextMax);

  writeFileSync(file, JSON.stringify({ at: originalAt + 1, models: foreignModels }));
  loadPersistedCatalog(settings);
  assert.strictEqual(catalog.map, originalMap, "a payload without an identity must not replace the merge map");
  assert.equal(catalog.at, originalAt);
});

test("a refresh hydrates from disk before the auth gate; a missing credential still stops it", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-catalog-"));
  const authless = { authPath: join(dir, "no-credential.json"), baseURL: "http://127.0.0.1:0" };
  persistCatalog(authless, [PERSISTED_ROW]);
  refreshLiveCatalog(() => authless); // early-returns on the missing credential
  assert.equal(mergedModel({ id: "83" }, authless).contextWindow, 512000, "the disk row hydrated before the auth gate");
  assert.equal(liveCatalogSource(authless), "disk");
});

test("a corrupt persisted file is a no-op: the cache stays exactly as found", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-catalog-"));
  const settings = { authPath: join(dir, "auth.json") };
  const file = catalogFileFor(settings);
  const catalog = loadPersistedCatalog(settings);
  const frozenAt = catalog.at;
  mkdirSync(join(dir, "dsh-bridge"), { recursive: true });
  writeFileSync(file, JSON.stringify({ at: 1, models: "nope" }));
  loadPersistedCatalog(settings);
  assert.equal(catalog.map.size, 0, "a malformed file must not hydrate anything");
  assert.equal(catalog.at, frozenAt, "a no-op leaves the cache untouched");
  writeFileSync(file, JSON.stringify({ at: 1, models: [{ id: 83 }] }));
  loadPersistedCatalog(settings);
  assert.equal(catalog.map.size, 0, "a non-string id is malformed: every row must carry one");
});

// --- settings defaults -------------------------------------------------------

test("hidePaidModels is on unless explicitly off", () => {
  assert.equal(readSettings({}).hidePaidModels, true);
  assert.equal(readSettings({ hidePaidModels: true }).hidePaidModels, true);
  assert.equal(readSettings({ hidePaidModels: false }).hidePaidModels, false);
  assert.equal(readSettings({ hidePaidModels: "yes" }).hidePaidModels, true, "anything but an explicit false stays on");
});

test("enabledModelIds normalizes to unique trimmed strings; empty means all", () => {
  assert.deepEqual(readSettings({}).enabledModelIds, []);
  assert.deepEqual(readSettings({ enabledModelIds: [99, "89", " 83 ", ""] }).enabledModelIds, ["99", "89", "83"]);
  assert.deepEqual(readSettings({ enabledModelIds: false }).enabledModelIds, []);
});

// --- what the picker actually gets ------------------------------------------

test("by default the picker sees only the free tier, with a cost chip", async (t) => {
  const { adapter, dispose } = mount({});
  t.after(dispose);
  const models = await adapter.listModels("catpaw");
  assert.deepEqual(models.map((model) => model.id), ["107"]);
  assert.equal(models[0].name, "LongCat-2.5");
  assert.deepEqual(models[0].badge, { text: { en: "Free (limited time)", zh: "限时免费" }, tone: "success" });
});

test("hidePaidModels: false restores the catalogue, still free-first", async (t) => {
  const { adapter, dispose } = mount({ hidePaidModels: false });
  t.after(dispose);
  const models = await adapter.listModels("catpaw");
  assert.equal(models.length, 11);
  assert.deepEqual(models.slice(0, 1).map((model) => model.id), ["107"]);
  assert.equal(models.find((model) => model.id === "89").name, "GLM-5.3");
  assert.deepEqual(models.find((model) => model.id === "89").badge, { text: { en: "0.59× points", zh: "积分 0.59×" }, tone: "neutral" });
  assert.equal(models.find((model) => model.id === "0").name, "Auto", "no cost data means no badge");
  assert.equal(models.find((model) => model.id === "0").badge, undefined);
});

test("enabledModelIds whitelists on top of the free filter", async (t) => {
  // The whitelist uses the CANONICAL id `107` (1.10.1 re-keyed LongCat-2.5 from
  // the retired `10002544`; that name now lives in the row's `aliases` and the
  // retired-name resolution path is covered by the alias tests in
  // `models.test.mjs`). `107` is the free row, so it stays first even inside
  // the whitelist; with the free filter on (the default) the paid `89` drops.
  const { adapter, dispose } = mount({ hidePaidModels: false, enabledModelIds: ["89", "107"] });
  t.after(dispose);
  const models = await adapter.listModels("catpaw");
  assert.deepEqual(models.map((model) => model.id), ["107", "89"], "free stays first even inside a whitelist");
  // with the free filter on, a paid id the user picked can no longer appear —
  // the free tier narrows the list first, exactly like the reference plugins.
  const { adapter: adapter2, dispose: dispose2 } = mount({ enabledModelIds: ["89", "107"] });
  t.after(dispose2);
  const narrowed = await adapter2.listModels("catpaw");
  assert.deepEqual(narrowed.map((model) => model.id), ["107"]);
});

test("a hidden model still resolves, with the plain name", async (t) => {
  const { adapter, dispose } = mount({});
  t.after(dispose);
  const glm = await adapter.resolveModel("catpaw", "89");
  assert.equal(glm.name, "GLM-5.3");
  assert.equal(glm.badge, undefined, "exact-route resolution strips the catalog badge");
  assert.ok(glm.reasoning, "visibility is a picker rule, not a routing rule");
  const unknown = await adapter.resolveModel("catpaw", "nope");
  assert.equal(unknown.name, "CatPaw nope");
});

// --- the catpaw_config tool --------------------------------------------------

const configTool = (tools) => tools.find((tool) => tool.name === "catpaw_config");

test("the adapter and config tool share one live catalogue across modules", async (t) => {
  const { adapter, tools, settings, dispose } = mount({});
  t.after(dispose);
  replaceLiveCatalog(settings, [
    { id: "107", rate: 1 }, // the re-keyed LongCat row goes paid live → hidden by the free filter
    { id: "77", rate: 1 }, // a live row with no static counterpart: it must not leak into the picker
    { id: "89", rate: 0, marketing: "测试免费", contextMax: 123456 },
  ]);
  assert.deepEqual((await adapter.listModels("catpaw")).map((model) => model.id), ["89"]);
  assert.equal((await adapter.resolveModel("catpaw", "89")).context.contextWindow, 123456);
  assert.equal((await configTool(tools).execute({})).shownCount, 1);
  replaceLiveCatalog(settings, []);
  assert.deepEqual((await adapter.listModels("catpaw")).map((model) => model.id), ["107"]);
  assert.equal((await configTool(tools).execute({})).shownCount, 1);
});

test("catpaw_config reads the effective visibility without writing", async (t) => {
  const { tools, dispose } = mount({});
  t.after(dispose);
  const out = await configTool(tools).execute({});
  assert.equal(out.hidePaidModels, true);
  assert.deepEqual(out.enabledModelIds, []);
  assert.equal(out.shownCount, 1);
  assert.equal(out.changed, false);
  assert.equal(out.persisted, false);
});

test("catpaw_config without a config editor says so instead of lying", async (t) => {
  const { tools, dispose } = mount({});
  t.after(dispose);
  const out = await configTool(tools).execute({ hidePaidModels: false });
  assert.equal(out.persisted, false);
  assert.match(out.message, /配置编辑器|config/);
});

test("catpaw_config persists visibility through the host config editor", async (t) => {
  const written = [];
  const { tools, dispose } = mount({}, {
    fiber: { entry: { id: "dsh-catpaw" } },
    editor: {
      edit: async (entry, change) => {
        written.push([entry.id, change({ permissionMode: "dontAsk" })]);
      },
    },
  });
  t.after(dispose);
  const out = await configTool(tools).execute({ hidePaidModels: false, enabledModelIds: ["89"] });
  assert.equal(out.persisted, true);
  assert.equal(out.changed, true);
  assert.deepEqual(out.enabledModelIds, ["89"]);
  assert.equal(written.length, 1);
  assert.equal(written[0][0], "dsh-catpaw");
  assert.deepEqual(written[0][1], { permissionMode: "dontAsk", hidePaidModels: false, enabledModelIds: ["89"] });
});

test("catpaw_config reports a failed write without claiming success", async (t) => {
  const { tools, dispose } = mount({}, {
    fiber: { entry: { id: "dsh-catpaw" } },
    editor: {
      edit: async () => {
        throw new Error("locked");
      },
    },
  });
  t.after(dispose);
  const out = await configTool(tools).execute({ hidePaidModels: false });
  assert.equal(out.persisted, false);
  assert.match(out.message, /locked/);
});
