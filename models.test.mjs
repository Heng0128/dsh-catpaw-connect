import assert from "node:assert/strict";
import test from "node:test";
import { CatPawAdapter, FAILURE_CODES, errorFinish, failure, positiveInt, usagePayload } from "./lib/adapter.mjs";
import { catalogueDiff, canonicalModelId, clampEffortToBudget, DEFAULT_MODELS, EFFORT_BUDGET_TOKENS, findModelEntry } from "./lib/models.mjs";
import { inputModalitiesFor, modelParamsFor, reasoningFor, visibleModels } from "./lib/models.mjs";
import { mergedModel, withLiveCatalog } from "./lib/catalog.mjs";
import { normalizeModelType } from "./login.mjs";

/** The four shapes the catalogue actually contains. */
const THINKING_ONLY = { id: "107", name: "LongCat-2.5", contextWindow: 1024000, params: ["context", "thinking"] };
const EFFORT_ONLY = { id: "89", name: "GLM-5.3", contextWindow: 1024000, params: ["context", "effort"] };
const BOTH = { id: "97", name: "DeepSeek-V4.1-Flash", contextWindow: 1024000, params: ["context", "thinking", "effort"] };
const NONE = { id: "0", name: "Auto", contextWindow: 1024000, params: [] };

/** Definitions-shaped rows: the way the shipped catalogue and live rows carry parameters. */
const ctxDef = (max) => ({
  id: "context",
  type: "ENUM",
  defaultValue: "204800",
  values: [{ value: "204800" }, { value: "512000" }, { value: String(max) }],
});
const thinkDef = () => ({
  id: "thinking",
  type: "BOOLEAN",
  defaultValue: "true",
  values: [{ value: "true" }, { value: "false" }],
});
const MINI_MAX = {
  id: "10002518",
  name: "MiniMax-M3.1-Flash",
  contextWindow: 1024000,
  params: ["context", "effort"],
  defaultEffort: "low",
  paramDefs: [
    ctxDef(1024000),
    {
      id: "effort",
      type: "ENUM",
      defaultValue: "low",
      values: [
        { value: "low", displayName: "低" },
        { value: "medium", displayName: "中" },
        { value: "high", displayName: "高" },
        { value: "xhigh", displayName: "超高" },
        { value: "max", displayName: "最强", increasesCost: true },
      ],
    },
  ],
};
const V4_PRO = {
  id: "64",
  name: "DeepSeek-V4-Pro",
  contextWindow: 700000,
  params: ["context", "thinking", "effort"],
  paramDefs: [
    ctxDef(700000),
    thinkDef(),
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
};

test("a definitions-backed model advertises its own effort ladder", () => {
  const reasoning = reasoningFor(MINI_MAX);
  assert.deepEqual(reasoning.efforts.map((effort) => effort.id), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(reasoning.defaultEffort, "low", "the ladder default comes from the definition, not the table");
  assert.equal(reasoning.efforts.find((effort) => effort.id === "max").description, "消耗更多积分");
});

test("a model whose effort enum has no low tier offers no low row", () => {
  const reasoning = reasoningFor(V4_PRO);
  assert.deepEqual(reasoning.efforts.map((effort) => effort.id), ["off", "high", "max"]);
  assert.equal(reasoning.defaultEffort, "high");
});

test("thinking-only definitions still mean Off plus one deep-thinking row", () => {
  const longcat = {
    id: "107",
    contextWindow: 1024000,
    paramDefs: [ctxDef(1024000), thinkDef()],
  };
  assert.deepEqual(reasoningFor(longcat).efforts.map((effort) => effort.id), ["off", "high"]);
  assert.equal(reasoningFor(longcat).defaultEffort, "high");
});

test("a thinking-only model advertises Off plus one deep-thinking row", () => {
  const reasoning = reasoningFor(THINKING_ONLY);
  assert.deepEqual(reasoning.efforts.map((effort) => effort.id), ["off", "high"]);
  assert.equal(reasoning.defaultEffort, "high");
});

test("an effort-only model advertises the three-step ladder", () => {
  const reasoning = reasoningFor(EFFORT_ONLY);
  assert.deepEqual(reasoning.efforts.map((effort) => effort.id), ["low", "high", "max"]);
  assert.equal(reasoning.defaultEffort, "high");
});

test("a model with both parameters offers Off and the ladder", () => {
  const reasoning = reasoningFor(BOTH);
  assert.deepEqual(reasoning.efforts.map((effort) => effort.id), ["off", "low", "high", "max"]);
});

test("a model without parameters has no reasoning row at all", () => {
  assert.equal(reasoningFor(NONE), undefined);
});

test("the catalogue's own default is honoured when it names a real row", () => {
  const minimax = { id: "10002518", name: "MiniMax-M3.1-Flash", params: ["context", "effort"], defaultEffort: "low" };
  assert.equal(reasoningFor(minimax).defaultEffort, "low");
});

test("a default the model cannot express falls back to its first row", () => {
  const odd = { id: "x", params: ["context", "thinking"], defaultEffort: "low" };
  assert.equal(reasoningFor(odd).defaultEffort, "off");
});

test("Off disables thinking and never sends effort=off", () => {
  assert.deepEqual(modelParamsFor(BOTH, "off"), {
    context: "1024000",
    thinking: { enabled: false },
    effort: "low",
  });
});

test("the higher tiers keep thinking on and pass the effort through", () => {
  assert.deepEqual(modelParamsFor(BOTH, "max"), {
    context: "1024000",
    thinking: { enabled: true },
    effort: "max",
  });
});

test("a thinking-only model sends no effort field", () => {
  assert.deepEqual(modelParamsFor(THINKING_ONLY, "high"), {
    context: "1024000",
    thinking: { enabled: true },
  });
});

test("an effort-only model sends no thinking field", () => {
  assert.deepEqual(modelParamsFor(EFFORT_ONLY, "low"), { context: "1024000", effort: "low" });
});

test("no parameters means no modelParams at all", () => {
  assert.deepEqual(modelParamsFor(NONE, "high"), {});
});

test("definitions-backed entries send the effort value verbatim, tiers included that the generic ladder never knew", () => {
  assert.deepEqual(modelParamsFor(MINI_MAX, "xhigh"), { context: "1024000", effort: "xhigh" });
  assert.deepEqual(modelParamsFor(MINI_MAX, "medium"), { context: "1024000", effort: "medium" });
  assert.deepEqual(modelParamsFor(MINI_MAX, undefined), { context: "1024000", effort: "low" }, "the catalogue defaultEffort wins when nothing is selected");
});

test("an off selection sends no effort, because effort only applies while thinking is on", () => {
  assert.deepEqual(modelParamsFor(V4_PRO, "off"), { context: "700000", thinking: { enabled: false } });
  assert.deepEqual(modelParamsFor(V4_PRO, "max"), { context: "700000", thinking: { enabled: true }, effort: "max" });
});

test("a stored effort outside the model's ladder falls back to its default instead of an invalid value", () => {
  assert.deepEqual(modelParamsFor(V4_PRO, "low"), { context: "700000", thinking: { enabled: true }, effort: "high" });
});

test("the context value follows the model's own window, not a shared 1M", () => {
  assert.equal(modelParamsFor(V4_PRO, "high").context, "700000");
  assert.equal(modelParamsFor({ ...MINI_MAX, contextWindow: 512000 }, "low").context, "512000");
});

test("usagePayload maps the backend's stats onto the harness usage shape", () => {
  assert.deepEqual(
    usagePayload(
      { promptTokens: 100, completionTokens: 50, totalTokens: 150, cacheReadTokens: 10, cacheWriteTokens: 0 },
      "0.06",
    ),
    {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
      creditCost: 0.06,
    },
  );
});

test("usagePayload fills each required token side independently and ignores unusable payloads", () => {
  assert.deepEqual(usagePayload({ promptTokens: 100 }, null), { inputTokens: 100, outputTokens: 0 });
  assert.deepEqual(usagePayload({ completionTokens: 50 }, null), { inputTokens: 0, outputTokens: 50 });
  assert.equal(usagePayload(null), undefined);
  assert.equal(usagePayload({}), undefined);
  assert.equal(usagePayload({ promptTokens: "oops" }), undefined);
});

test("context follows the catalogue's window", () => {
  assert.equal(modelParamsFor({ params: ["context"], contextWindow: 200000 }, "off").context, "200000");
  assert.equal(modelParamsFor({ params: ["context"] }, "off").context, "1024000");
});

test("a missing effort falls back to the catalogue default", () => {
  const minimax = { params: ["context", "effort"], defaultEffort: "low" };
  assert.deepEqual(modelParamsFor(minimax, undefined), { context: "1024000", effort: "low" });
});

// ---------------------------------------------------------------------------
// budgetTokens: a ceiling over the model's OWN ladder, never a request field.
//
// The catalogue's parameterDefinitions only ever carry context, thinking and
// effort — there is no token-budget parameter upstream, so sending one would be
// ignored at best. A budget therefore has to express itself as a tier choice,
// and the only safe direction is DOWN: a budget promises not to spend more, so
// an over-budget selection degrades instead of erroring.
// ---------------------------------------------------------------------------

test("no budget means no ceiling: the selection passes through untouched", () => {
  // This is the default path (budgetTokens is 0 unless the caller stated one).
  // It must stay byte-identical to the behaviour before the option existed, or
  // every model nobody set a budget on would be silently demoted.
  for (const budget of [undefined, null, 0, -1, NaN, ""]) {
    assert.deepEqual(
      modelParamsFor(V4_PRO, "max", { budgetTokens: budget }),
      { context: "700000", thinking: { enabled: true }, effort: "max" },
      `budget ${String(budget)} must not clamp anything`,
    );
  }
});

test("a budget clamps DOWN to the dearest tier it can still afford", () => {
  // MiniMax's five-tier ladder is the one that can show the whole walk:
  // max(65536) -> xhigh(32768) -> high(16384) -> medium(8192) -> low(2048).
  assert.equal(modelParamsFor(MINI_MAX, "max", { budgetTokens: 65536 }).effort, "max");
  assert.equal(modelParamsFor(MINI_MAX, "max", { budgetTokens: 32768 }).effort, "xhigh");
  assert.equal(modelParamsFor(MINI_MAX, "max", { budgetTokens: 16384 }).effort, "high");
  assert.equal(modelParamsFor(MINI_MAX, "max", { budgetTokens: 8192 }).effort, "medium");
  assert.equal(modelParamsFor(MINI_MAX, "max", { budgetTokens: 2048 }).effort, "low");
});

test("a budget never promotes: a cheap selection stays where it is", () => {
  assert.equal(modelParamsFor(MINI_MAX, "low", { budgetTokens: 65536 }).effort, "low");
  assert.equal(modelParamsFor(V4_PRO, "high", { budgetTokens: 65536 }).effort, "high");
});

test("a budget below every tier floors at the cheapest one instead of erroring", () => {
  assert.equal(modelParamsFor(MINI_MAX, "max", { budgetTokens: 1 }).effort, "low");
});

test("the clamp walks the MODEL's ladder, so a tier it does not offer cannot appear", () => {
  // DeepSeek-V4-Pro offers only [high, max]. medium is not on it, so a budget
  // that would have selected medium elsewhere has to land on high.
  const verdict = clampEffortToBudget(
    { id: "effort", type: "ENUM", defaultValue: "high", values: [{ value: "high" }, { value: "max" }] },
    "max",
    8000,
  );
  assert.equal(verdict, "high");
});

test("a tier with no published estimate is never downgraded on a guess", () => {
  // Upstream may add a tier this table has never seen. Downgrading on an
  // invented number would quietly weaken a model the user picked on purpose.
  const ladder = {
    id: "effort",
    type: "ENUM",
    defaultValue: "high",
    values: [{ value: "low" }, { value: "ultra" }],
  };
  assert.equal(clampEffortToBudget(ladder, "ultra", 100), "ultra");
});

test("a model with no effort parameter ignores the budget entirely", () => {
  // LongCat-2.5 only has thinking on/off. There is no tier to clamp, so the
  // budget must not invent one — and must not switch thinking off either.
  assert.deepEqual(modelParamsFor(THINKING_ONLY, "high", { budgetTokens: 1 }), {
    context: "1024000",
    thinking: { enabled: true },
  });
});

test("the tier table only carries tiers CatPaw actually offers", () => {
  assert.deepEqual(Object.keys(EFFORT_BUDGET_TOKENS).sort(), ["high", "low", "max", "medium", "xhigh"]);
  for (const [tier, tokens] of Object.entries(EFFORT_BUDGET_TOKENS)) {
    assert.ok(Number.isInteger(tokens) && tokens > 0, `${tier} carries a positive integer estimate`);
  }
});

test("a tagged error reports its own code, so the retry policy can act on it", () => {
  const finished = errorFinish(failure("idle", FAILURE_CODES.timeout));
  assert.equal(finished.reason.kind, "error");
  assert.equal(finished.reason.failure.code, "TIMEOUT");
  assert.equal(finished.reason.failure.message, "idle");
});

test("an untagged error is permanent, never retried", () => {
  // `PI_AI_ERROR` is the host's own permanent bucket (`LLM_FAILURE_CODES` in
  // dsh-llm `error.ts`); `CATPAW_ERROR` was a private code the host's retry
  // policy has never heard of.
  assert.equal(errorFinish(new Error("boom")).reason.failure.code, "PI_AI_ERROR");
  assert.equal(errorFinish(new Error("boom"), FAILURE_CODES.server).reason.failure.code, "SERVER");
});

test("every failure code stays inside the host's own vocabulary", () => {
  const codes = Object.values(FAILURE_CODES);
  for (const retired of ["CATPAW_ERROR", "UNSUPPORTED_REQUEST_CONTROLS"]) {
    assert.ok(!codes.includes(retired), `${retired} is not a host failure code`);
  }
  assert.equal(FAILURE_CODES.permanent, "PI_AI_ERROR", "the permanent bucket is the host's PI_AI_ERROR");
  assert.equal(
    FAILURE_CODES.unsupportedControls,
    "INVALID_REQUEST",
    "a request the bridge cannot honour is INVALID_REQUEST, never the retryable UNSUPPORTED_OPTION",
  );
});

test("catalogue drift reports both directions", async () => {
  const { catalogueDiff } = await import("./lib/models.mjs");
  const configured = [{ id: "107" }, { id: "89" }, { id: "0" }];
  const live = [{ id: "107" }, { id: "89" }, { id: "999" }];
  assert.deepEqual(catalogueDiff(configured, live), { missing: ["0"], added: ["999"] });
});

test("an unchanged catalogue reports no drift", async () => {
  const { catalogueDiff } = await import("./lib/models.mjs");
  const models = [{ id: "a" }, { id: "b" }];
  assert.deepEqual(catalogueDiff(models, [{ id: "b" }, { id: "a" }]), { missing: [], added: [] });
});

test("positiveInt only passes a positive integer through, everything else falls back", () => {
  assert.equal(positiveInt(500000, 1024000), 500000, "a positive integer is kept");
  assert.equal(positiveInt("500000", 1024000), 500000, "a numeric string is coerced and kept");
  assert.equal(positiveInt(10.5, 1024000), 1024000, "a fractional value falls back");
  assert.equal(positiveInt(0, 1024000), 1024000, "zero falls back");
  assert.equal(positiveInt(-5, 1024000), 1024000, "a negative falls back");
  assert.equal(positiveInt("abc", 1024000), 1024000, "a non-numeric falls back");
  assert.equal(positiveInt(undefined, 1024000), 1024000, "missing falls back");
});

test("resolveModel coerces contextWindow and never advertises an unsupported defaultMaxTokens", async () => {
  const makeAdapter = (models) => new CatPawAdapter({}, () => ({ models }), {});
  const fractional = await makeAdapter([{ id: "1", name: "F", contextWindow: 10.5, maxTokens: 1.5 }]).resolveModel("catpaw", "1");
  assert.equal(fractional.context.contextWindow, 1024000, "a fractional contextWindow falls back to the default");
  assert.ok(!Object.hasOwn(fractional, "defaultMaxTokens"), "the host must not inject an unsupported maxTokens control");
  const zeroNegative = await makeAdapter([{ id: "2", name: "Z", contextWindow: 0, maxTokens: -5 }]).resolveModel("catpaw", "2");
  assert.equal(zeroNegative.context.contextWindow, 1024000, "a non-positive contextWindow falls back to the default");
  assert.ok(!Object.hasOwn(zeroNegative, "defaultMaxTokens"));
  const valid = await makeAdapter([{ id: "3", name: "V", contextWindow: 500000, maxTokens: 4096 }]).resolveModel("catpaw", "3");
  assert.equal(valid.context.contextWindow, 500000, "a positive-integer contextWindow is kept");
  assert.ok(!Object.hasOwn(valid, "defaultMaxTokens"), "even a configured maxTokens is not advertised");
});

test("a live contextMax only overrides the static window when it is a positive integer", () => {
  const entry = () => ({ id: "107", contextWindow: 1024000 });
  const check = (contextMax, expected, label) => {
    const restore = withLiveCatalog([{ id: "107", contextMax }]);
    try {
      assert.equal(mergedModel(entry()).contextWindow, expected, label);
    } finally {
      restore();
    }
  };
  check(10.5, 1024000, "a fractional contextMax keeps the static value");
  check("800000", 1024000, "a string contextMax keeps the static value");
  check(0, 1024000, "a zero contextMax keeps the static value");
  check(-5, 1024000, "a negative contextMax keeps the static value");
  check(500000, 500000, "a positive-integer contextMax overrides the static value");
});

test("usagePayload zeroes the required token fields when the backend reports only totals", () => {
  const payload = usagePayload({ totalTokens: 150, cacheReadTokens: 10 }, null);
  assert.equal(payload.inputTokens, 0, "a missing inputTokens is zeroed, not left undefined");
  assert.equal(payload.outputTokens, 0, "a missing outputTokens is zeroed, not left undefined");
  assert.equal(payload.totalTokens, 150, "the reported total is kept");
  assert.equal(payload.cacheReadTokens, 10, "the reported cache stat is kept");
});

// --- the vision data path: supportImage -> inputModalities -------------------

test("inputModalitiesFor derives the route's input modalities from supportImage", () => {
  assert.deepEqual(inputModalitiesFor({ supportImage: true }), ["text", "image"]);
  assert.deepEqual(inputModalitiesFor({}), ["text"]);
  assert.deepEqual(inputModalitiesFor({ supportImage: false }), ["text"]);
  assert.deepEqual(inputModalitiesFor(undefined), ["text"]);
});

test("normalizeModelType keeps a boolean supportImage and omits it otherwise", () => {
  const on = normalizeModelType({ modelTypeId: 89, modelTypeName: "glm-5.3", supportImage: true });
  assert.equal(on.supportImage, true, "a source supportImage=true is preserved");
  const off = normalizeModelType({ modelTypeId: 89, modelTypeName: "glm-5.3", supportImage: false });
  assert.equal(off.supportImage, false, "a source supportImage=false is kept (falseness is meaningful)");
  assert.ok("supportImage" in off);
  const none = normalizeModelType({ modelTypeId: 89, modelTypeName: "glm-5.3" });
  assert.ok(!("supportImage" in none), "an absent source field stays absent, never fabricated");
  const junk = normalizeModelType({ modelTypeId: 89, modelTypeName: "glm-5.3", supportImage: "yes" });
  assert.ok(!("supportImage" in junk), "a non-boolean source value is not a flag");
});

test("mergedModel lays a live supportImage over the static entry", () => {
  const restore = withLiveCatalog([{ id: "89", supportImage: true }]);
  try {
    assert.equal(mergedModel({ id: "89", name: "GLM-5.3" }).supportImage, true, "the live true wins over an absent static field");
  } finally {
    restore();
  }
});

test("a live supportImage=false overrides a static true; a flagless live row keeps the static value", () => {
  const restore = withLiveCatalog([{ id: "89", supportImage: false }, { id: "91" }]);
  try {
    assert.equal(
      mergedModel({ id: "89", name: "GLM-5.3", supportImage: true }).supportImage,
      false,
      "the live false wins over the static true",
    );
    assert.equal(
      mergedModel({ id: "91", name: "GLM-5.3-Flash", supportImage: true }).supportImage,
      true,
      "a live row without a boolean flag leaves the static value alone",
    );
    assert.equal(
      mergedModel({ id: "83", name: "Kimi-K3", supportImage: true }).supportImage,
      true,
      "no live row at all -> the static entry is returned untouched",
    );
    assert.equal(
      mergedModel({ id: "91", name: "GLM-5.3-Flash" }).supportImage,
      undefined,
      "a flagless live row over a flagless static entry stays undefined",
    );
  } finally {
    restore();
  }
});

// --- model ID alias resolution (1.10.2) ------------------------------------

test("findModelEntry resolves a canonical ID directly", () => {
  const row = findModelEntry(DEFAULT_MODELS, "107");
  assert.equal(row.name, "LongCat-2.5");
  assert.deepEqual(row.aliases, ["10002544"]);
});

test("findModelEntry resolves a legacy alias to the canonical row", () => {
  const row = findModelEntry(DEFAULT_MODELS, "10002544");
  assert.equal(row.id, "107", "the alias resolves to the canonical row");
  assert.equal(row.name, "LongCat-2.5");
});

test("findModelEntry returns undefined for an unknown ID", () => {
  assert.equal(findModelEntry(DEFAULT_MODELS, "99999"), undefined);
});

test("canonicalModelId returns the canonical ID for an alias", () => {
  assert.equal(canonicalModelId(DEFAULT_MODELS, "10002544"), "107");
  assert.equal(canonicalModelId(DEFAULT_MODELS, "107"), "107");
  assert.equal(canonicalModelId(DEFAULT_MODELS, "98"), "98", "non-alias ID passes through");
  assert.equal(canonicalModelId(DEFAULT_MODELS, "unknown999"), "unknown999", "unknown ID unchanged");
});

test("visibleModels whitelist expanded by aliases: a saved old ID still picks the row", () => {
  const shown = visibleModels(DEFAULT_MODELS, { hidePaid: false, enabledModelIds: ["10002544", "89"] });
  const ids = shown.map((m) => m.id);
  assert.ok(ids.includes("107"), "the canonical LongCat row is picked via its alias");
  assert.ok(ids.includes("89"), "the explicit GLM-5.3 row is picked");
  assert.equal(shown.length, 2, "exactly two rows, no duplicates");
});

test("catalogueDiff suppresses the alias: configured 107 vs live 107 → no missing/added", () => {
  const configured = DEFAULT_MODELS;
  const live = [
    { id: "107" }, { id: "98" }, { id: "91" }, { id: "89" }, { id: "97" },
    { id: "64" }, { id: "10002518" }, { id: "70" }, { id: "10002533" }, { id: "83" }, { id: "0" },
  ];
  const diff = catalogueDiff(configured, live);
  assert.deepEqual(diff.missing, [], "no configured ID is missing from the live table");
  assert.deepEqual(diff.added, [], "no live ID is absent from the configured table");
});
