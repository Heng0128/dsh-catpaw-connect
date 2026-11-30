# host-guard-hard 批次简报（子智能体共享契约）

任务：把 DSH 宿主自带的 `@deepseek-ai/dsh-repeat-tool-reminder`（纯 advisory）升级为**双链硬 guard**：
1. **精确重复硬去重**：同一 agent 连续第 N 次（N = `hard.threshold`，默认 3）同名同参调用，宿主在执行前拒绝（工具体零执行），模型读到结构化拒绝文本 + 首次结果摘要；
2. **漂移连败硬拦截**：同一 agent 对同一工具连续真实失败（参数任意）达到 `hard.driftStreak`（默认 3）后，下一次调用被拒绝，拒绝文本附**该工具最近一次成功调用的参数 JSON**（可原样复制，治路径拼写漂移）；
3. 原 advisory 提醒层保留（阈值 3/5/8），但 guard 已拒绝的结果不再重复注入 advisory 提醒（避免双份噪音）；
4. 配置 fail-loud，沿用现有包风格。

产出文件布局（全部在本工作区，**不进 dsh-catpaw 插件包**——插件 `package.json` 的 `files` 白名单不含本目录，`npm pack` 不会带上）：

```
host-guard-hard/
  BRIEF.md                              ← 本文件（批次 0）
  core.mjs                              ← 批次 1A：纯逻辑（node 可直接 import、可测，零宿主依赖）
  core.test.mjs                         ← 批次 1C：node:test 套件（对 core.mjs）
  repeat-tool-reminder/src/chains.ts   ← 批次 1B：core.mjs 的 TS 孪生（宿主树可编译，语义必须与 core.mjs 一致）
  repeat-tool-reminder/src/index.ts    ← 批次 1B：cordis 插件胶合（apply/Config），drop-in 到 DSH 源码树
  MERGE.md                              ← 批次 1B：合并/构建/验证说明 + 配置参考
```

三个子智能体**并行**按同一份接口契约（下节）工作；纯逻辑语义以 `core.mjs` 为准，`chains.ts` 是它的逐函数 TS 镜像。

## 0. 语义裁决（串行验证者 2026-11-16 定案，覆盖下文一切矛盾表述）

1. **精确链 = 单槽相邻语义**（沿用现有包 `chains` 原语：每 agent 一个 `{lastKey, count}` 槽，相邻不同 key 重置为 1）。**不是** per-key 全局计数——per-key 会把 `read(X)→write(X)→read(X)→write(X)→read(X)` 的合法验证节奏在第 3 次 read 误杀；硬拒绝层宁可漏报不可误报。同工具不同参（offset 翻页型）两链都不管，属 dsh-catpaw 桥 1.12.0 提示词层（60 字签名 + 结果挂接 ⚠/⛔），分工写进 MERGE.md。
2. **救援串 = 深 key-sort 后 `JSON.stringify(args)` 原文的 head-400，不加外层引号**（模型看到的就是它能原样复制进标记块参数的形状；双编码 `"{\"cmd\":…}"` 已被 smoke 证伪）。
3. **guard 拒绝结果的 settle = 不改动任何状态**（摘要槽不覆写——`first result:` 标签必须诚实指向首次执行结果；drift 链不数拒绝；`skipAdvisory: true` 纯记账返回）。LRU cap 16 只管摘要槽的自然逐出。
4. `hard.enabled=false` 的 gate 在胶合层（index.ts）：不注册 guard、pre-execute 不推进（退化现状）；core 的 guardDecision 本身不看 enabled。
5. 拒绝文本 `${count}-th` 保持逐字（count=3 读作 "3-th"，不"修"成 3rd——契约钉死，MERGE.md 已注）。
6. **D1 裁决（批次 3 深检前定案）**：救援串 >400 截断时**加单字符 `…`（U+2026）标记**（core.mjs 原有行为胜出；chains.ts 已对齐；静默截断会让模型误信救援参数完整）。120 字符首结果摘要**不加**标记（两边一致，口径不变）。core.test.mjs 已加一条钉死截断标记的用例（47 → 48）。

## 1. 宿主契约（rc.3 源码已核，勿凭猜）

关键路径（asar 内，宿主 read 工具可读；如要看原文）：
- 现有 advisory 包源码：`...\app.asar\dsh\node_modules\@deepseek-ai\dsh-repeat-tool-reminder\src\index.ts`（234 行，`apply(ctx, config)`、`Config` schemastery schema、`chains: WeakMap<Agent, Chain>`、`ctx.on('tools/post-execute')` + `ctx.on('agent/pre-step')`、`createUserMessage` + `MessageSourceMap` 扩展）
- 工具管线：`...\dsh-tools\src\pipeline.ts` 的 `prepare()`（**顺序已核**）：
  `createExecution` → `ctx.waterfall('tools/pre-execute', exec, () => allow)` → `ask` 决议 → **`this.tools.checkGuards(exec)`（sync，guard 拒绝 → `post-result`，isError，content = `Error: ${reason}`，error.info = 拒绝 info；工具体不执行）** → `callerCancelled` → dispatch（`tools/execute` waterfall + 工具体）→ `complete()` → **guard 拒绝的结果同样走 `tools/post-execute` waterfall** → `tools/result` emit。
  推论：a) 链计数若要在 guard 读到前推进，必须放在 `tools/pre-execute` 监听器（async，先于 checkGuards）；b) guard 是**同步**的；c) post-execute 能观察到 guard 拒绝结果（可据 `result.error?.info?.code` 识别，避免 advisory 重复提醒）。
- 事件签名（`dsh-tools/src/events.ts`）：
  - `'tools/pre-execute'(this: Scoped<ToolsService>, exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision>`
  - `'tools/post-execute'(this: Scoped<ToolsService>, exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>): Promise<PostToolDecision>`
  - `'agent/pre-step'`：现有包用法 `({ agent, messages }, next)`；用户新消息（`message.source.kind === 'user'`）重置链。
- `ToolsService.guard(guard: ToolGuard): () => void`（`dsh-tools/src/index.ts` L384）：注册**单调拒绝**（「listener ordering cannot turn a denial back into permission」），在 pre-execute 策略与审批之后、dispatch 之前由 `checkGuards` 求值；返回 disposer（插件 dispose 时要调）。
- 类型（`dsh-tools/src/contracts.ts`）：
  - `ToolGuard = (execution: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined`（**同步**）
  - `ToolGuardDenial = { reason: string; info?: ToolErrorInfo }`；`ToolErrorInfo = { name: string; code: string; reason?: string }`
  - `ToolExecution extends ToolExecutionInput { rootCallId; token }`；`ToolExecutionInput` 有 `callId, name, arguments: unknown, agent?: Agent, signal` 等
  - `ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure`；failure 有 `error: { message: string; info?: ToolErrorInfo }`
  - `PreToolDecision = {kind:'allow'} | {kind:'deny'; reason; info?} | {kind:'cancel'} | {kind:'ask'; ...}`
- 审批/中止/unknown-tool 的结构化码（`dsh-tools/src/error-codes.ts`，`approvalDenial` 用 `ApprovalError` 名）：`APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE`；中止 `ABORTED` / `ABORTED_BEFORE_DISPATCH`；unknown tool 码 `UNKNOWN_TOOL`（`ToolNotFoundError`）。
- 现有包的链原语（沿用其语义）：`canonicalize(args)` = 深 key-sort 后 `JSON.stringify`；key = `JSON.stringify([name, canonical])`；**异调用重置**（相邻不同 key 计数回 1）；用户新轮 `chains.delete(agent)`。
- 现有包 Config（schemastery `z`，fail-loud 在 `apply` 内重校验）：`thresholds: [3,5,8]`、`include/exclude: string[]`（`*` 通配 → 锚定正则）、`argumentsPreviewChars: 500`（preview 截断，比较永远用全串）。

## 2. 接口契约（core.mjs ⇔ chains.ts ⇔ 测试 共用，勿改）

纯逻辑模块导出（`core.mjs` 为 ESM，无宿主依赖；`chains.ts` 逐函数等价镜像）：

```js
/** 硬层配置（validateHardConfig 的产物，全字段必有值）。 */
// { enabled: boolean, threshold: number /* >=2 */, driftStreak: number /* >=2 */ }

/** fail-loud：非对象/非布尔/非整数/<2 抛 Error（错误信息前缀 `repeat-tool-reminder: …`）。raw 为 undefined → 全默认。 */
export function validateHardConfig(raw) → { enabled, threshold, driftStreak }

/** 每个 RepeatGuardState 的构造参数（宿主胶合层从包 Config 编译好传入）：
 *  { include: RegExp[], exclude: RegExp[], thresholds: number[]（已排序的 advisory 阈值）,
 *    hard: {enabled,threshold,driftStreak}, argumentsPreviewChars: number } */
export class RepeatGuardState {
  constructor(opts)
  /** 用户新轮：清该 agent 的两条链与成功参数记忆。 */
  reset(agent)

  /** pre-execute 阶段：只推进该 agent 的精确链（本调用计为第 N 次；相邻异 key 重置为 1；
   *  untracked 工具透明——不计数也不重置，沿用现有包 include/exclude 语义），不改其他状态。 */
  advancePending(agent, name, argumentsValue)
  /** 纯读：该 key 当前精确链计数（未 tracked / 无记录 → 0）。advisory 层在 post-execute 用它拼文案。 */
  exactCountFor(agent, name, argumentsValue) → number

  /** 同步 guard 决策（在 advancePending 之后、dispatch 之前被宿主 checkGuards 调用；**纯读**）：
   *  精确链 count >= hard.threshold → 拒绝（码 TOOL_REPEAT_DENIED）；
   *  否则该工具 driftStreak >= hard.driftStreak → 拒绝（码 TOOL_DRIFT_DENIED，文本带成功参数救援）；
   *  否则 undefined。untracked 工具直接 undefined。精确优先于漂移（两者同时命中只出精确）。
   *  返回 { reason: string, code: 'TOOL_REPEAT_DENIED' | 'TOOL_DRIFT_DENIED' } | undefined */
  guardDecision(agent, name, argumentsValue)

  /** post-execute 阶段（宿主把 result 投影成最小形传入）：
   *  result: { isError: boolean, errorCode?: string, errorText?: string, contentText?: string, success: boolean }
   *  （errorCode = 结果的 `result.error?.info?.code`，可能是宿主任何稳定码；纯模块按下面的集合判定）
   *  - 被本 guard 拒绝（errorCode ∈ {TOOL_REPEAT_DENIED, TOOL_DRIFT_DENIED}）：drift 链不推进（拒绝不是
   *    真实失败），不覆盖最近成功参数；把该 key 的"最近结果摘要"更新为拒绝事实；
   *  - 真实成功（success === true）：记录该工具最近成功参数（JSON.stringify(canonical)，preview 上限 400 字符 head 截断）；
   *    drift 连败清零；记首次执行摘要（每 key 一次，120 字符 head，供精确拒绝文本引用）；
   *  - 真实失败（isError 且 errorCode ∉ 策略码集合 POLICY_CODES =
   *    {APPROVAL_REJECTED, APPROVAL_CANCELLED, APPROVAL_UNAVAILABLE, ABORTED, ABORTED_BEFORE_DISPATCH,
   *     UNKNOWN_TOOL, TOOL_REPEAT_DENIED, TOOL_DRIFT_DENIED}）：driftStreak[name] += 1；
   *  返回 { skipAdvisory: boolean }——仅当 errorCode ∈ 两个拒绝码之一为 true（胶合层据此不注入 advisory 提醒）。 */
  settleResult(agent, name, argumentsValue, result) → { skipAdvisory: boolean }
}
```

不变式（测试必须钉死）：
- `advancePending` 对 untracked 工具不改变任何状态；tracked 工具的相邻不同 key 把精确链重置为 1；
- `guardDecision` 是**纯读**（不改状态）；同一输入连续调用结果一致；
- 精确拒绝与漂移拒绝互斥且精确优先；
- `settleResult` 对 denialCode 结果不推进 drift、不覆盖最近成功参数；
- `reset(agent)` 后一切从零（两条链、成功参数记忆、摘要）；
- 模块对 agent 只用对象同一性（WeakMap 语义），不读 agent 字段；
- 计数无上限（精确链 count 可以一直涨——硬拒绝后模型继续发同调用也要持续拒绝），但内存只保留：每 agent 一个精确链槽 + 每工具一个 drift 计数 + 每工具一个成功参数槽 + 每 key 一个摘要槽（用 LRU cap 16，防无限 key 增长）。

## 3. 宿主胶合（index.ts，drop-in 替换现有包 src/index.ts）

- 保留现有 advisory 层**全部行为**（thresholds[3,5,8]、GENTLE/detailed 文案、MessageSourceMap、`ctx.on('agent/pre-step')` 重置——重置同时调 `state.reset(agent)`）。
- 新增：
  - `ctx.on('tools/pre-execute', async (exec, next) => { if (exec.agent && tracked) state.advancePending(exec.agent, exec.name, exec.arguments); return next(); })`
    ——只推进、不拒绝（拒绝走单调 guard，防监听器顺序反转）；`next()` 必调。
  - `state = new RepeatGuardState({...})`（`WeakMap` 不需要——state 内部按 agent 槽管理；胶合层持单一 state 实例，随 ctx dispose）；
  - `const disposeGuard = ctx.tools.guard((exec) => { if (!exec.agent) return undefined; const d = state.guardDecision(exec.agent, exec.name, exec.arguments); return d === undefined ? undefined : { reason: d.reason, info: { name: 'RepeatToolGuard', code: d.code } }; })`
    ——teardown：`ctx.effect(function*(){ yield () => { disposeGuard(); } }.bind(ctx), 'repeat-tool-reminder.guard()')`（具体 effect 写法以包内现有 cordis 用法为准，disposer 必须随插件卸载）。
  - post-execute 监听器在现有 `observe()` 之外加 `state.settleResult(exec.agent, exec.name, exec.arguments, { isError: result.isError, errorCode: result.error?.info?.code, errorText: result.error?.message, contentText: result.content?.[0]?.text, success: !result.isError })`；`skipAdvisory` 为真时不注入 advisory 提醒（精确链计数照旧在 pre 阶段推进）。advisory 注入时机与文案完全沿用现有 observer 语义（count 落在 thresholds 时：`count === thresholds[0]` → GENTLE 原文，否则 detailed 原文），count 取自 `state.exactCountFor(...)`。
- Config 扩展（schemastery，fail-loud 沿用 `validateThresholds` 风格）：
  ```
  hard?: { enabled?: boolean /*默认 true*/, threshold?: number /*默认 3*/, driftStreak?: number /*默认 3*/ }
  ```
  整块省略 = 全默认；部分键按各键默认。校验：enabled 非布尔 / threshold|driftStreak 非整数或 <2 → 抛 `repeat-tool-reminder: …`。
- `hard.enabled === false`：不注册 guard、pre-execute 不推进（退化为现状 advisory-only）。

## 4. 拒绝文本（英文，宿主产品语言；逐字模板，测试按前缀匹配）

精确（`TOOL_REPEAT_DENIED`，count = 本调用序号，summary = 该 key 首次执行摘要，无则省略括号）：
```
The harness stopped this call: it is the ${count}-th consecutive call of tool "${name}" with identical arguments${summary ? ` (first result: ${summary})` : ""}. Re-executing identical arguments produces the same result. Do not call "${name}" with these arguments again; change the arguments or approach, or report the blocker to the user.
```
漂移（`TOOL_DRIFT_DENIED`，streak = 已记录的连续真实失败数，rescue = 最近成功参数 preview，无则省略该句）：
```
The harness stopped this call: tool "${name}" has now failed ${streak} consecutive times with drifting arguments; further blind retries are suppressed.${rescue ? ` A previously successful call of "${name}" in this session used arguments: ${rescue}. Copy them verbatim (do not re-type paths).` : ""} If the failure is inherent, report the blocker to the user.
```

## 5. 验证配方（DSH Windows 沙箱）

- 沙箱里 `node x` 直接管道 stdout 会 EPERM；配方：`Start-Process -FilePath node -ArgumentList "<path>" -RedirectStandardOutput <o> -RedirectStandardError <e> -NoNewWindow -Wait` 再读文件。
- 纯逻辑验证：`node host-guard-hard\core.test.mjs`（TAP 输出，`# fail 0` 即过；跑 3 遍防偶发）。
- 语法：`node --check` 各 .mjs。
- TS 无法在本沙箱编译（无宿主源码树依赖）——由深审批次对照 §1 契约逐行核。

## 6. 与 dsh-catpaw 桥 1.12.0 的关系

宿主硬层拒绝后，被拒结果（`isError` + 英文 reason）会进 DSH transcript，catpaw 桥下一轮渲染：`toolErrorHint` 的三个正则（ARG_SHAPE / UNKNOWN_TOOL / ENUM）均不命中这些 reason（**深审批次要复核此断言**），故 reason 原样呈现、不叠加 schema 提示——两层（桥的执行前预防 + 宿主的执行中拒绝）互补不冲突。
