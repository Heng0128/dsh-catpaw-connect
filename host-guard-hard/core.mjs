// ============================================================================
// host-guard-hard / core.mjs — 批次 1A：双链硬 guard 的纯逻辑核心
//
// 契约：BRIEF.md §2（接口 + 不变式，逐条实现）与 §4（拒绝文本逐字模板）。
// ESM，零运行时依赖（node 22 内置即可）；不 import 任何宿主/包模块——
// 宿主胶合层（批次 1B 的 repeat-tool-reminder/src/*.ts）把宿主事件投影成本
// 模块的入参；本模块对 agent 只用对象同一性（WeakMap 语义），不读 agent 字段。
//
// 与现有 advisory 包（宿主树 @deepseek-ai/dsh-repeat-tool-reminder）对齐的三处
// 原语（BRIEF §1：沿用其语义）：
//   - canonicalize = 深 key-sort 后 JSON.stringify；链 key = JSON.stringify([name, canonical])
//   - tracked() 判定：include 空 = 全收；include 非空时只推进命中项；exclude 恒生效
//   - 相邻异 key 把精确链重置为 1（每 agent 一个精确链槽：lastKey + count）
// ============================================================================

/** 错误信息前缀（沿用现有包 fail-loud 风格：`repeat-tool-reminder: …`）。 */
const ERR_PREFIX = 'repeat-tool-reminder';

/**
 * 策略码集合（BRIEF §2 逐字）：errorCode 落在其中的失败**不是**"真实失败"——
 * 审批拒绝 / 中止 / unknown-tool 是策略性结果，两个 guard 拒绝码是本 guard 自己
 * 产生的；这类结果一律不得推进 drift 链、不覆盖最近成功参数。
 */
export const POLICY_CODES = new Set([
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'UNKNOWN_TOOL',
  'TOOL_REPEAT_DENIED',
  'TOOL_DRIFT_DENIED',
]);

/** 本 guard 的两个拒绝码（settleResult 的 skipAdvisory 判定；不对外导出，不扩面）。 */
const DENIAL_CODES = new Set(['TOOL_REPEAT_DENIED', 'TOOL_DRIFT_DENIED']);

/** 每 agent 摘要槽的 LRU 上限（BRIEF §2：每 key 一个摘要槽，LRU cap 16，防无限 key 增长）。 */
const SUMMARY_LRU_CAP = 16;
/** 救援串上限（§0.2 裁决：深 key-sort 后 JSON.stringify 原文的 head-400，超长加截断标记）。 */
const RESCUE_CHARS = 400;
/** 摘要 head 截断上限（BRIEF §2：120 字符）。 */
const SUMMARY_CHARS = 120;

/** 深 key-sort（镜像现有包 sortJsonValue：数组保序、对象键排序，JSON 值域无循环/undefined）。 */
function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortJsonValue(value[key]);
    return sorted;
  }
  return value;
}

/** 调用的规范参数串：深 key-sort 后 JSON.stringify（比较永远用全串，摘要/救援才截断）。 */
function canonicalize(argumentsValue) {
  return JSON.stringify(sortJsonValue(argumentsValue));
}

/** head 截断（无前缀、无省略号——BRIEF §2/§4 与 core.test.mjs 的口径）。 */
function head(text, cap) {
  return text.length > cap ? text.slice(0, cap) : text;
}

/**
 * 最近成功参数救援串（§0.2 裁决：深 key-sort 后 `JSON.stringify(args)` 原文的 head-400——
 * 模型看到的就是它能原样复制进标记块参数的形状；**不加外层引号**，双编码
 * `"{\"cmd\":…}"` 已被 smoke 证伪；长度 ≤ 400 无标记，超长在 400 字后加一个 `…`
 * 截断标记——标记为 3 批次 D1 裁决：静默截断会让模型以为救援参数完整，孪生
 * （chains.ts）已对齐同一行为并由 core.test.mjs 钉死）。
 * 参数为 undefined（无参调用）时没有可救援的 JSON → 返回 undefined，§4 漂移文本的
 * 救援句随之省略（"无则省略该句"）。
 */
function rescuePreview(argumentsValue) {
  const json = canonicalize(argumentsValue); // 深 key-sort → JSON.stringify（undefined 参数 → undefined）
  if (json === undefined) return undefined;
  return json.length > RESCUE_CHARS ? `${json.slice(0, RESCUE_CHARS)}…` : json;
}

/** §4 精确拒绝文本（逐字模板；summary 为假值时省略括号段）。 */
function exactDenialText(name, count, summary) {
  return `The harness stopped this call: it is the ${count}-th consecutive call of tool "${name}" with identical arguments${summary ? ` (first result: ${summary})` : ''}. Re-executing identical arguments produces the same result. Do not call "${name}" with these arguments again; change the arguments or approach, or report the blocker to the user.`;
}

/** §4 漂移拒绝文本（逐字模板；rescue 为假值时省略救援句）。 */
function driftDenialText(name, streak, rescue) {
  return `The harness stopped this call: tool "${name}" has now failed ${streak} consecutive times with drifting arguments; further blind retries are suppressed.${rescue ? ` A previously successful call of "${name}" in this session used arguments: ${rescue}. Copy them verbatim (do not re-type paths).` : ''} If the failure is inherent, report the blocker to the user.`;
}

/**
 * 硬层配置校验（BRIEF §2/§3，fail-loud，错误消息前缀 `repeat-tool-reminder: …`）。
 * raw 为 undefined（整块省略）→ 全默认；部分键按各键默认。
 * @param {{enabled?: boolean, threshold?: number, driftStreak?: number}|undefined} raw
 * @returns {{enabled: boolean, threshold: number, driftStreak: number}}
 */
export function validateHardConfig(raw) {
  if (raw === undefined) return { enabled: true, threshold: 3, driftStreak: 3 };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${ERR_PREFIX}: \`hard\` config must be an object (omit the whole block for defaults), got ${Array.isArray(raw) ? 'an array' : String(raw)}`);
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new Error(`${ERR_PREFIX}: invalid hard.enabled ${String(enabled)} — must be a boolean`);
  }
  const threshold = raw.threshold === undefined ? 3 : raw.threshold;
  if (!Number.isInteger(threshold) || threshold < 2) {
    throw new Error(`${ERR_PREFIX}: invalid hard.threshold ${String(threshold)} — must be an integer >= 2`);
  }
  const driftStreak = raw.driftStreak === undefined ? 3 : raw.driftStreak;
  if (!Number.isInteger(driftStreak) || driftStreak < 2) {
    throw new Error(`${ERR_PREFIX}: invalid hard.driftStreak ${String(driftStreak)} — must be an integer >= 2`);
  }
  return { enabled, threshold, driftStreak };
}

function checkPatternList(value, field, fallback) {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || !value.every((entry) => entry instanceof RegExp)) {
    throw new Error(`${ERR_PREFIX}: RepeatGuardState opts.${field} must be an array of RegExp (host compiles the wildcard patterns)`);
  }
  return value;
}

/**
 * 双链硬 guard 的状态机（BRIEF §2 接口逐条实现；chains.ts 是本类的逐函数 TS 镜像）。
 *
 * 内存预算（BRIEF §2 不变式）：每 agent 一个精确链槽（lastKey + count）+ 每工具
 * 一个 drift 计数 + 每工具一个成功参数槽 + 每 key 一个摘要槽（LRU cap 16）。
 * 计数无上限——硬拒绝后模型继续发同调用时 count 持续上涨、持续拒绝。
 */
export class RepeatGuardState {
  /** agent → 该 agent 的状态槽（WeakMap 语义：对象同一性键，agent 回收即槽回收）。 */
  #slots;

  /**
   * @param {{
   *   include?: RegExp[], exclude?: RegExp[], thresholds?: number[],
   *   hard?: {enabled?: boolean, threshold?: number, driftStreak?: number},
   *   argumentsPreviewChars?: number,
   * }} [opts] 宿主胶合层从包 Config 编译好传入；缺省键用现有包默认。
   */
  constructor(opts) {
    const o = opts ?? {};
    if (o === null || typeof o !== 'object' || Array.isArray(o)) {
      throw new Error(`${ERR_PREFIX}: RepeatGuardState opts must be an object`);
    }
    // include/exclude：镜像现有包 tracked() 语义（include 空 = 全收；exclude 恒生效）。
    this.include = checkPatternList(o.include, 'include', []);
    this.exclude = checkPatternList(o.exclude, 'exclude', []);
    // thresholds：已排序的 advisory 阈值（胶合层拼 advisory 文案用；本模块只存不判定）。
    this.thresholds = o.thresholds === undefined
      ? [3, 5, 8]
      : (
        Array.isArray(o.thresholds) && o.thresholds.every((entry) => typeof entry === 'number')
          ? o.thresholds
          : (() => {
            throw new Error(`${ERR_PREFIX}: RepeatGuardState opts.thresholds must be an array of numbers`);
          })()
      );
    this.hard = validateHardConfig(o.hard);
    this.argumentsPreviewChars = o.argumentsPreviewChars === undefined
      ? 500
      : (
        Number.isInteger(o.argumentsPreviewChars) && o.argumentsPreviewChars >= 1
          ? o.argumentsPreviewChars
          : (() => {
            throw new Error(`${ERR_PREFIX}: invalid argumentsPreviewChars ${String(o.argumentsPreviewChars)} — must be an integer >= 1`);
          })()
      );
    /** agent → 该 agent 的状态槽（WeakMap 语义：对象同一性键，agent 回收即槽回收）。 */
    this.#slots = new WeakMap();
  }

  /** 该工具是否 tracked（镜像现有包：include 空 = 全收；命中 exclude 即透明）。 */
  #tracked(name) {
    if (this.include.length > 0 && !this.include.some((pattern) => pattern.test(name))) return false;
    return !this.exclude.some((pattern) => pattern.test(name));
  }

  /** 取该 agent 的状态槽（非对象 agent 无槽——宿主恒传对象，防御性返回 undefined）。 */
  #slotOf(agent, create) {
    if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return undefined;
    let slot = this.#slots.get(agent);
    if (slot === undefined) {
      if (!create) return undefined;
      slot = {
        exactKey: null, // 最近一次推进的链 key（相邻异 key → 重置）
        exactCount: 0, // 该 key 的当前连续次数（本调用计为第 N 次后写入）
        drift: new Map(), // 工具名 → 连续真实失败数（参数任意；成功清零）
        successArgs: new Map(), // 工具名 → 最近成功参数救援串（§0.2 裸 JSON head-400，超长带截断标记）
        summaries: new Map(), // 链 key → 摘要条目 { text, first }；LRU 序（insertion order）
      };
      this.#slots.set(agent, slot);
    }
    return slot;
  }

  /** 摘要槽写入 + LRU 刷新（delete 再 set 移到队尾；超 cap 从队头逐出）。 */
  #setSummary(slot, key, entry) {
    const map = slot.summaries;
    map.delete(key);
    map.set(key, entry);
    while (map.size > SUMMARY_LRU_CAP) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  /** 用户新轮：清该 agent 的一切状态（精确链、drift 链、成功参数记忆、摘要）。 */
  reset(agent) {
    if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return;
    this.#slots.delete(agent);
  }

  /**
   * pre-execute 阶段：只推进该 agent 的精确链（本调用计为第 N 次；相邻异 key 重置为 1；
   * untracked 工具完全透明——不计数也不重置；不改 drift/成功参数/摘要任何其他状态）。
   */
  advancePending(agent, name, argumentsValue) {
    if (!this.#tracked(name)) return;
    const slot = this.#slotOf(agent, true);
    if (slot === undefined) return;
    const key = JSON.stringify([name, canonicalize(argumentsValue)]);
    if (slot.exactKey === key) {
      slot.exactCount += 1;
    } else {
      slot.exactKey = key;
      slot.exactCount = 1;
    }
  }

  /**
   * 纯读：该 key 当前精确链计数（未 tracked / 无记录 / 槽在别的 key 上 → 0）。
   * advisory 层在 post-execute 用它拼文案。
   */
  exactCountFor(agent, name, argumentsValue) {
    if (!this.#tracked(name)) return 0;
    const slot = this.#slotOf(agent, false);
    if (slot === undefined) return 0;
    const key = JSON.stringify([name, canonicalize(argumentsValue)]);
    return slot.exactKey === key ? slot.exactCount : 0;
  }

  /**
   * 同步 guard 决策（advancePending 之后、dispatch 之前被宿主 checkGuards 调用；**纯读**）。
   * 精确链 count >= hard.threshold → TOOL_REPEAT_DENIED（精确优先）；
   * 否则该工具 drift 计数 >= hard.driftStreak → TOOL_DRIFT_DENIED（文本带成功参数救援）；
   * 否则 undefined。untracked 工具直接 undefined。
   * @returns {{reason: string, code: 'TOOL_REPEAT_DENIED'|'TOOL_DRIFT_DENIED'}|undefined}
   */
  guardDecision(agent, name, argumentsValue) {
    if (!this.#tracked(name)) return undefined;
    const slot = this.#slotOf(agent, false);
    if (slot === undefined) return undefined;
    const key = JSON.stringify([name, canonicalize(argumentsValue)]);
    if (slot.exactKey === key && slot.exactCount >= this.hard.threshold) {
      return {
        reason: exactDenialText(name, slot.exactCount, slot.summaries.get(key)?.text),
        code: 'TOOL_REPEAT_DENIED',
      };
    }
    const streak = slot.drift.get(name) ?? 0;
    if (streak >= this.hard.driftStreak) {
      return {
        reason: driftDenialText(name, streak, slot.successArgs.get(name)),
        code: 'TOOL_DRIFT_DENIED',
      };
    }
    return undefined;
  }

  /**
   * post-execute 阶段（宿主把 result 投影成最小形传入）：
   * result: { isError: boolean, errorCode?: string, errorText?: string, contentText?: string, success: boolean }
   * - 被本 guard 拒绝（errorCode ∈ 两个拒绝码）：§0.3 裁决——settle 不改动任何状态：
   *   不建槽、不覆写摘要槽为拒绝事实（`first result:` 标签必须诚实指向首次执行结果）、
   *   不推进 drift 链（拒绝不是真实失败）、不动最近成功参数、不刷新 LRU；纯记账返回
   *   skipAdvisory = true；
   * - 真实成功（success === true）：记录该工具最近成功参数救援串（§0.2 裸 JSON head-400，
   *   覆盖写）；drift 连败清零；记首次执行摘要（每 key 一次——槽未被记过首次时，取
   *   contentText 的 120 字符 head，供精确拒绝文本引用）；skipAdvisory = false；
   * - 真实失败（isError 且 errorCode ∉ POLICY_CODES）：drift[name] += 1；skipAdvisory = false。
   * untracked 工具完全透明（不写任何状态），skipAdvisory 仍如实反映 errorCode。
   * @returns {{skipAdvisory: boolean}}
   */
  settleResult(agent, name, argumentsValue, result) {
    const r = result ?? {};
    const errorCode = typeof r.errorCode === 'string' ? r.errorCode : undefined;
    if (DENIAL_CODES.has(errorCode)) {
      // §0.3：guard 拒绝结果 → 不写任何状态（不建槽、摘要槽不覆写、drift 不动、
      // 成功参数不动、LRU 不刷新），只返回记账标志。
      return { skipAdvisory: true };
    }
    if (!this.#tracked(name)) return { skipAdvisory: false };
    const slot = this.#slotOf(agent, true);
    if (slot === undefined) return { skipAdvisory: false };
    const key = JSON.stringify([name, canonicalize(argumentsValue)]);

    if (r.success === true) {
      slot.successArgs.set(name, rescuePreview(argumentsValue)); // 最近成功参数（每次成功覆盖）
      slot.drift.delete(name); // 连败清零
      const entry = slot.summaries.get(key);
      if (typeof r.contentText === 'string' && r.contentText.length > 0 && (!entry || !entry.first)) {
        this.#setSummary(slot, key, { text: head(r.contentText, SUMMARY_CHARS), first: true });
      }
      return { skipAdvisory: false };
    }

    if (r.isError === true && !POLICY_CODES.has(errorCode)) {
      slot.drift.set(name, (slot.drift.get(name) ?? 0) + 1);
    }
    return { skipAdvisory: false };
  }
}
