export const DEFAULT_CONTEXT_WINDOW = 1024000;

/* ------------------------------------------------------------------ *
 * Parameter definitions, mirrored from the same endpoint's
 * `parameterDefinitions`. Every model carries its own: context is an
 * ENUM whose accepted values differ per model (GLM-5.3 tops out at
 * 800000, DeepSeek-V4.1-Flash at 600000, DeepSeek-V4-Pro at 700000 —
 * the old table sent 1024000 to all of them), and the effort ladder is
 * the model's real one (MiniMax-M3.1-Flash offers five tiers,
 * DeepSeek-V4-Pro only two). The live cache in `refreshLiveCatalog`
 * overrides these whenever it can fetch fresh ones.
 * ------------------------------------------------------------------ */

/** The context ENUM most models share: 200K / 500K and the model's own 1M cap. */
const ctxDef = (max, label = "1M") => ({
  id: "context",
  type: "ENUM",
  defaultValue: "204800",
  values: [
    { value: "204800", displayName: "200K" },
    { value: "512000", displayName: "500K" },
    { value: String(max), displayName: label },
  ],
});

/** The 深度思考 BOOLEAN switch; `cost` mirrors the endpoint's increasesCost flag. */
const thinkDef = (cost = true) => ({
  id: "thinking",
  type: "BOOLEAN",
  defaultValue: "true",
  values: [
    { value: "true", displayName: "开启", ...(cost ? { increasesCost: true } : {}) },
    { value: "false", displayName: "关闭" },
  ],
});

/** A 思考等级 ENUM with the exact values one model accepts. */
const effortDef = (values, defaultValue) => ({
  id: "effort",
  type: "ENUM",
  defaultValue,
  values,
});

const EFFORT_GLM = [
  { value: "low", displayName: "精简" },
  { value: "high", displayName: "均衡" },
  { value: "max", displayName: "极致" },
];
/**
 * Per-tier thinking budget, in tokens — the only honest mapping CatPaw has.
 *
 * Every `parameterDefinitions` blob in the catalogue carries exactly three
 * ids: `context` (ENUM), `thinking` (BOOLEAN) and `effort` (ENUM). There is no
 * token-budget parameter, so `thinking.budgetTokens` has no field of its own on
 * the wire; inventing one would be ignored or rejected. What a budget CAN do
 * is pick a tier — so it is expressed as a CEILING over the model's own ladder
 * and never as a request field.
 *
 * These numbers are per-tier, not per-model, on purpose: the backend does not
 * publish what each tier actually spends, so a per-model table would claim a
 * measurement this plugin never took. A tier's label is a fact; its token cost
 * is an estimate — which is why the clamp below only ever moves DOWN, and why
 * it refuses to move on a tier it has no estimate for.
 */
export const EFFORT_BUDGET_TOKENS = Object.freeze({
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32768,
  max: 65536,
});

/**
 * The tier a token budget allows, on THIS model's ladder.
 *
 * A non-positive / non-finite budget means 『no ceiling』 and returns the
 * selection untouched — that is the default, because a budget nobody asked for
 * must never silently downgrade a model (the mirror of the #3610 failure mode,
 * where a stray value polluted every request).
 *
 * Otherwise the selected tier is walked DOWNWARDS until one fits. The lowest
 * tier is the floor: a budget below every tier selects the cheapest one
 * instead of erroring. Clamp down, never up — a budget is a promise not to
 * spend more, so an over-budget selection degrades rather than fails.
 */
export function clampEffortToBudget(effortDef, effort, budgetTokens) {
  const budget = Number(budgetTokens);
  if (!effortDef || !Number.isFinite(budget) || budget <= 0) return effort;
  const ladder = (Array.isArray(effortDef.values) ? effortDef.values : [])
    .map((value) => String(value?.value ?? ""))
    .filter((value) => value.length > 0);
  if (ladder.length === 0) return effort;
  let index = ladder.indexOf(String(effort ?? ""));
  if (index < 0 && typeof effortDef.defaultValue === "string") {
    index = ladder.indexOf(effortDef.defaultValue);
  }
  if (index < 0) index = 0;
  while (index > 0) {
    const cost = EFFORT_BUDGET_TOKENS[ladder[index]];
    // No estimate for this tier (upstream added one we do not know): stop here
    // rather than downgrade on a number we made up.
    if (!Number.isFinite(cost) || cost <= budget) break;
    index -= 1;
  }
  return ladder[index];
}

const EFFORT_MINIMAX = [
  { value: "low", displayName: "低" },
  { value: "medium", displayName: "中" },
  { value: "high", displayName: "高" },
  { value: "xhigh", displayName: "超高" },
  { value: "max", displayName: "最强", increasesCost: true },
];

/**
 * Model catalogue mirrored from 妙手's `POST /api/agent/maas/model-types`
 * (tenant=CatDesk, scene=CATX_APP, env=EXTERNAL). `params` lists the
 * per-model parameters the backend accepts; `defaultEffort` is the
 * reasoning effort 妙手 itself defaults to; `paramDefs` carries the
 * full parameter definitions the reasoning ladder and the `context`
 * value are built from (see the helpers above).
 *
 * `rate` is the points multiplier from the same endpoint's
 * `extendedInfo.rateMultiplier` (measured 2026-11-10, catpaw-cli 1.2.0-beta.57;
 * the live cache in `refreshLiveCatalog` overrides these whenever it can
 * fetch fresh ones): `0` is the free tier ("限时免费"), a positive number is
 * how much of a point one call consumes, and `null` means unknown (Auto).
 * The picker's visibility filter (see `visibleModels`) calls a model free
 * ONLY when the rate is explicitly 0. LongCat-2.0 (77) was retired upstream
 * on 2026-11 — the catalogue now has eleven rows.
 */
export const DEFAULT_MODELS = [
  {
    id: "107",
    name: "LongCat-2.5",
    contextWindow: 1024000,
    maxTokens: 32768,
    params: ["context", "thinking"],
    rate: 0,
    marketing: "限时免费",
    supportImage: true,
    aliases: ["10002544"],
    paramDefs: [ctxDef(1024000), thinkDef()],
  },
  {
    id: "98",
    name: "GLM-5.3-FlashX",
    contextWindow: 800000,
    maxTokens: 32768,
    params: ["context", "effort"],
    rate: 0.16,
    supportImage: true,
    paramDefs: [ctxDef(800000), effortDef(EFFORT_GLM, "high")],
  },
  {
    id: "91",
    name: "GLM-5.3-Flash",
    contextWindow: 800000,
    maxTokens: 32768,
    params: ["context", "effort"],
    rate: 0.06,
    supportImage: true,
    paramDefs: [ctxDef(800000), effortDef(EFFORT_GLM, "high")],
  },
  {
    id: "89",
    name: "GLM-5.3",
    contextWindow: 800000,
    maxTokens: 32768,
    params: ["context", "effort"],
    rate: 0.59,
    paramDefs: [ctxDef(800000), effortDef(EFFORT_GLM, "high")],
  },
  {
    id: "97",
    name: "DeepSeek-V4.1-Flash",
    contextWindow: 600000,
    maxTokens: 32768,
    params: ["context", "thinking", "effort"],
    rate: 0.06,
    supportImage: true,
    paramDefs: [ctxDef(600000), thinkDef(), effortDef(EFFORT_GLM, "high")],
  },
  {
    id: "64",
    name: "DeepSeek-V4-Pro",
    contextWindow: 700000,
    maxTokens: 32768,
    params: ["context", "thinking", "effort"],
    rate: 0.48,
    paramDefs: [
      ctxDef(700000),
      thinkDef(),
      effortDef([EFFORT_GLM[1], EFFORT_GLM[2]], "high"),
    ],
  },
  {
    id: "10002518",
    name: "MiniMax-M3.1-Flash",
    contextWindow: 1024000,
    maxTokens: 32768,
    params: ["context", "effort"],
    rate: 0.05,
    defaultEffort: "low",
    paramDefs: [ctxDef(1024000), effortDef(EFFORT_MINIMAX, "low")],
  },
  { id: "70", name: "MiniMax-M3", contextWindow: 1024000, maxTokens: 32768, params: ["context", "thinking"], rate: 0.22, supportImage: true, paramDefs: [ctxDef(1024000), thinkDef(false)] },
  {
    id: "10002533",
    name: "Kimi-K3.1-Pro",
    contextWindow: 1024000,
    maxTokens: 32768,
    params: ["context", "thinking", "effort"],
    rate: 0.61,
    supportImage: true,
    paramDefs: [ctxDef(1024000), thinkDef(), effortDef(EFFORT_GLM, "high")],
  },
  {
    id: "83",
    name: "Kimi-K3",
    contextWindow: 1024000,
    maxTokens: 32768,
    params: ["context", "thinking", "effort"],
    rate: 0.94,
    supportImage: true,
    paramDefs: [ctxDef(1024000), thinkDef(), effortDef(EFFORT_GLM, "high")],
  },
  { id: "0", name: "Auto", contextWindow: 1024000, maxTokens: 32768, params: [], rate: null },
];

const REASONING_EFFORTS = {
  off: { id: "off", name: "关闭思考", description: "不输出推理过程，响应更快" },
  low: { id: "low", name: "低", description: "精简推理，优先速度" },
  high: { id: "high", name: "中", description: "均衡推理，默认档位" },
  max: { id: "max", name: "高", description: "最大推理强度，适合难题" },
  thinking: { id: "high", name: "深度思考", description: "输出推理过程后再作答" },
};

/**
 * Build the harness `reasoning` metadata from a catalogue entry.
 *
 * An entry with `paramDefs` (every row of the shipped catalogue and every
 * live-merged one) gets its ladder from its own definitions: a thinking
 * BOOLEAN contributes the Off row plus a single Deep-thinking row, and an
 * effort ENUM contributes one row per value it actually accepts — so the
 * picker shows MiniMax's five tiers and DeepSeek-V4-Pro's two, not a
 * generic three. Entries without definitions (a hand-written row config)
 * fall back to the generic ladder built from the `params` list.
 */
export function reasoningFor(entry) {
  const defs = Array.isArray(entry?.paramDefs) ? entry.paramDefs : [];
  const thinkingDef = defs.find((def) => def.id === "thinking");
  const effortDef = defs.find((def) => def.id === "effort");
  if (thinkingDef || effortDef) {
    const efforts = [];
    if (thinkingDef) efforts.push(REASONING_EFFORTS.off);
    if (effortDef) {
      const values = (Array.isArray(effortDef.values) ? effortDef.values : []).filter(
        (value) => typeof value?.value === "string" && value.value.length > 0,
      );
      efforts.push(
        ...values.map((value) => ({
          id: value.value,
          name: value.displayName && value.displayName !== "" ? value.displayName : value.value,
          ...(value.increasesCost ? { description: "消耗更多积分" } : {}),
        })),
      );
    }
    // A thinking-only model's single "think" row; its id stays "high" so a
    // stored selection from before the defs landed keeps validating.
    if (!effortDef && thinkingDef) efforts.push(REASONING_EFFORTS.thinking);
    if (efforts.length === 0) return undefined;
    const fromDef = effortDef?.defaultValue;
    const fallback =
      typeof fromDef === "string" && efforts.some((effort) => effort.id === fromDef)
        ? fromDef
        : String(entry?.defaultEffort ?? "high");
    const defaultEffort = efforts.some((effort) => effort.id === fallback) ? fallback : efforts[0].id;
    return { efforts, defaultEffort };
  }
  const params = Array.isArray(entry?.params) ? entry.params : [];
  const hasThinking = params.includes("thinking");
  const hasEffort = params.includes("effort");
  if (!hasThinking && !hasEffort) return undefined;
  const efforts = [];
  if (hasThinking) efforts.push(REASONING_EFFORTS.off);
  if (hasEffort) {
    efforts.push(REASONING_EFFORTS.low, REASONING_EFFORTS.high, REASONING_EFFORTS.max);
  } else {
    efforts.push(REASONING_EFFORTS.thinking);
  }
  const fallback = String(entry?.defaultEffort ?? "high");
  const defaultEffort = efforts.some((effort) => effort.id === fallback) ? fallback : efforts[0].id;
  return { efforts, defaultEffort };
}

/**
 * Translate a harness reasoning effort into CatPaw `modelParams`.
 *
 * Definitions-backed entries send the selection through verbatim — the
 * ladder only ever offers values this model accepts — and send no `effort`
 * at all when thinking is off, since the backend applies effort only while
 * thinking is on. Entries without definitions keep the generic mapping.
 */
export function modelParamsFor(entry, effort, { budgetTokens = 0 } = {}) {
  const defs = Array.isArray(entry?.paramDefs) ? entry.paramDefs : [];
  const thinkingDef = defs.find((def) => def.id === "thinking");
  const effortDef = defs.find((def) => def.id === "effort");
  if (thinkingDef || effortDef) {
    const selected = String(effort ?? entry?.defaultEffort ?? "high");
    const modelParams = {};
    if (defs.some((def) => def.id === "context")) {
      const contextWindow = Number(entry?.contextWindow) || DEFAULT_CONTEXT_WINDOW;
      modelParams.context = String(contextWindow);
    }
    if (thinkingDef) modelParams.thinking = { enabled: selected !== "off" };
    if (effortDef && selected !== "off") {
      const valid = (Array.isArray(effortDef.values) ? effortDef.values : []).map((value) => String(value?.value ?? ""));
      const direct =
        valid.includes(selected) || valid.length === 0
          ? selected
          : typeof effortDef.defaultValue === "string"
            ? effortDef.defaultValue
            : selected;
      // A budget is a ceiling over the model's OWN ladder: an over-budget
      // selection degrades to the nearest cheaper tier. `budgetTokens = 0`
      // (the default, and the whole path for a model nobody set a budget on)
      // leaves the selection byte-identical to before this option existed.
      modelParams.effort = clampEffortToBudget(effortDef, direct, budgetTokens);
    }
    return modelParams;
  }
  const params = Array.isArray(entry?.params) ? entry.params : [];
  const selected = String(effort ?? entry?.defaultEffort ?? "high");
  const modelParams = {};
  if (params.includes("context")) {
    const contextWindow = Number(entry?.contextWindow) || DEFAULT_CONTEXT_WINDOW;
    modelParams.context = String(contextWindow);
  }
  if (params.includes("thinking")) modelParams.thinking = { enabled: selected !== "off" };
  if (params.includes("effort")) modelParams.effort = selected === "off" ? "low" : selected;
  return modelParams;
}

/* ------------------------------------------------------------------ *
 * Picker visibility: which models the user is even offered.
 *
 * Borrowed from the sibling plugins (dsh-connect-miaoshou / dsh-agnes-connect),
 * which both expose a `hidePaidModels` switch (default ON) so a first install
 * cannot spend points the user never looked at. The picker here is fed by
 * `listModels`, so the same rules live on that seam.
 * ------------------------------------------------------------------ */

/**
 * Free means the upstream says the multiplier is exactly 0 (the 限时免费
 * tier). `null` is "unknown" (Auto) and never counts as free; a positive
 * rate is a points cost.
 */
export function isModelFree(entry) {
  return entry?.rate === 0;
}

/** The cost badge for a catalogue entry: `"免费"`, `"0.59×"`, or null (no badge). */
export function rateLabel(entry) {
  const rate = entry?.rate;
  if (rate === 0) return "免费";
  if (typeof rate !== "number" || !Number.isFinite(rate)) return null;
  const text = rate.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `${text}×`;
}

/**
 * The name the picker shows: the model's own display name, then the badge —
 * the marketing copy wins over the computed rate, so 限时免费 reads better
 * than 免费.
 *
 * 1.8.1 起选择器改用宿主 `badge` 小块（`modelBadge`），名称只放模型自己的
 * 显示名；这个 helper 保留给 doctor 之类的纯文本场景。
 */
export function modelLabel(entry) {
  const name = String(entry?.name ?? "");
  const tag = entry?.marketing || rateLabel(entry);
  return tag ? `${name} · ${tag}` : name;
}

/**
 * The small chip the host picker renders beside a model name (`LlmModelBadge`):
 * the free tier as a benefit (tone `success`), a positive points rate as a
 * plain fact (tone `neutral`), no chip when the cost is unknown.
 *
 * `text` is always the localized object form. The host (0.2.2-rc.3) accepts a
 * bare string as-is, so the old "a bare string gets spread into a garbled
 * object" rationale is retired — but the object form (a literal English
 * entry is required) stays the stable minimum: pass objects, never literals.
 */
export function modelBadge(entry) {
  const rate = entry?.rate;
  if (rate === 0) {
    const text = entry?.marketing || "限时免费";
    return { text: { en: "Free (limited time)", zh: text }, tone: "success" };
  }
  const label = rateLabel(entry);
  if (label === null) return null;
  return { text: { en: `${label} points`, zh: `积分 ${label}` }, tone: "neutral" };
}

/** Free models first, everything else in catalogue order; stable. */
export function freeFirst(models) {
  const free = models.filter((model) => model.rate === 0);
  const rest = models.filter((model) => model.rate !== 0);
  return [...free, ...rest];
}

/**
 * The list the model picker is offered:
 *
 * 1. `hidePaid` narrows to the free tier (same semantics as the reference
 *     plugins: unset/true hides, only an explicit `false` restores all);
 * 2. a non-empty `enabledModelIds` whitelists;
 * 3. free-first ordering.
 *
 * Each filter keeps the previous list when it would empty the picker: an
 * empty group is dropped by the UI, so a whitelist of typos or a catalogue
 * where nobody claims the free tier must not leave the user without models.
 */
export function visibleModels(models, { hidePaid = false, enabledModelIds = [] } = {}) {
  let list = Array.isArray(models) ? models : [];
  if (hidePaid) {
    const free = list.filter(isModelFree);
    if (free.length > 0) list = free;
  }
  if (Array.isArray(enabledModelIds) && enabledModelIds.length > 0) {
    // A row matches when its canonical ID is whitelisted OR when a RETIRED ID
    // it carries in `aliases` is (a saved selection may still name `10002544`
    // for LongCat-2.5, which the live table re-keyed to `107`). Matching the
    // alias against the row — not expanding `wanted` with every row's aliases
    // (a no-op against the `row.id` filter below) — is what makes the retired
    // name resolve onto the re-keyed row.
    const wanted = new Set(enabledModelIds.map(String));
    const picked = list.filter(
      (model) =>
        wanted.has(String(model.id)) ||
        (Array.isArray(model?.aliases) && model.aliases.some((alias) => wanted.has(String(alias)))),
    );
    if (picked.length > 0) list = picked;
  }
  return freeFirst(list);
}

/**
 * Compare the configured catalogue with the one 妙手 currently offers, so a
 * stale row config is a one-line answer instead of a support thread.
 */
export function catalogueDiff(configured, live) {
  // Normalize configured IDs to their canonical form so a row that was
  // re-keyed upstream (e.g. LongCat-2.5: 10002544 → 107, with the old ID
  // kept as an alias) does not appear as "missing" from the live table.
  const configuredList = Array.isArray(configured) ? configured : [];
  const want = new Set(
    configuredList
      .map((model) => canonicalModelId(configuredList, String(model?.id ?? "")))
      .filter((id) => id.length > 0),
  );
  const have = new Set((Array.isArray(live) ? live : []).map((model) => String(model?.id ?? "")));
  return {
    missing: [...want].filter((id) => id.length > 0 && !have.has(id)),
    added: [...have].filter((id) => id.length > 0 && !want.has(id)),
  };
}

/**
 * The input modalities a model row advertises to the harness. The host strips
 * image blocks from a prompt unless the route declares `image` among its input
 * modalities, so this is what actually lets a VLM row receive images: a row
 * whose live/persisted `supportImage` is `true` gets text + image; anything
 * else (absent, `false`, or a static row that never learned the flag) is
 * text-only.
 */
export function inputModalitiesFor(model) {
  return model?.supportImage ? ["text", "image"] : ["text"];
}

/**
 * Find a model row by its canonical ID or any of its `aliases`. A row's
 * `aliases` array carries retired / legacy modelTypeIds that upstream
 * re-keyed (e.g. LongCat-2.5: `10002544` → `107`); both resolve to the
 * same row so that saved selections and `enabledModelIds` whitelists
 * keep working after an upstream re-key.
 *
 * Exact-ID match wins over alias match: a row whose own `id` equals the
 * lookup value is returned before any row that merely lists it in
 * `aliases`. This matters when a retired ID is reused for a *different*
 * model — the new row's own ID takes precedence over the old row's alias.
 */
export function findModelEntry(models, id) {
  if (!id) return undefined;
  const key = String(id);
  const list = Array.isArray(models) ? models : [];
  // Pass 1: exact ID match.
  for (const row of list) {
    if (String(row?.id) === key) return row;
  }
  // Pass 2: alias match (first row that lists the key in its aliases wins).
  for (const row of list) {
    if (Array.isArray(row?.aliases) && row.aliases.some((alias) => String(alias) === key)) return row;
  }
  return undefined;
}

/**
 * Resolve a model ID (possibly an alias) to the canonical ID of the row it
 * maps to. Returns the input unchanged when no row claims it — callers that
 * build wire values or conversation keys use this to send the ID the
 * backend actually knows while keeping the requested ID for continuity.
 */
export function canonicalModelId(models, id) {
  const row = findModelEntry(models, id);
  return row ? String(row.id) : String(id);
}
