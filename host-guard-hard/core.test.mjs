// host-guard-hard — 批次 1C 测试套件（core.mjs 的契约测试）
//
// 依据：host-guard-hard\BRIEF.md §0（语义裁决，覆盖下文一切矛盾表述）、§2（纯逻辑接口 + 不变式）、§4（拒绝文本逐字模板）。
// 本文件是接口契约的**独立所有者**：只按 BRIEF 写，不读 / 不等 / 不改并行批次的 core.mjs。
// 跑法（DSH Windows 沙箱配方，BRIEF §5）：
//   Start-Process -FilePath node -ArgumentList "<runner>" -RedirectStandardOutput o.txt -RedirectStandardError e.txt -NoNewWindow -Wait
// 断言口径（§0 裁决）：
//   - 精确/漂移基础文本逐字（assert.equal）；
//   - 救援句前缀式：startsWith JSON.stringify(deepSorted(args)).slice(0,400)——裸 JSON 原文、
//     **无外层引号**，不钉死截断后缀标记（§0-2）；
//   - 精确链 = 单槽相邻语义（§0-1）：相邻 tracked 不同 key 把槽重置为 1；
//     触发精确拒绝必须**连续**同 key 到 threshold（中间隔任何 tracked 不同 key 都重计）；
//   - 拒绝结果 settle = 状态零改动（§0-3）：摘要槽仍指向首次执行结果、drift 不推进、skipAdvisory=true。
// 结构说明：48 个用例全部**顶层注册**（组名作标题前缀）。Node v22.18 直接跑 node:test 文件时，
// 嵌套子测试会在父回调结束后被 cancelledByParent（环境缺陷，实测任何嵌套形态都复现），
// 顶层用例则全部如实执行；`node --test`（CI/真终端）下两种形态等价，标题不变语义不变。
// 测试标题里的 "BRIEF §…" 指 批次简报 的节号。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RepeatGuardState, validateHardConfig } from './core.mjs';

// ---------------------------------------------------------------------------
// 契约常量（BRIEF §2/§4 原样抄入，勿与 core.mjs 实现对齐——对不上就是实现错）
// ---------------------------------------------------------------------------

const ERR_PREFIX = 'repeat-tool-reminder:';
const DEFAULT_HARD = Object.freeze({ enabled: true, threshold: 3, driftStreak: 3 });

// POLICY_CODES：审批 / 中止 / unknown-tool / 两个 guard 拒绝码——真实失败判定排除集（BRIEF §2）。
const POLICY_CODES = new Set([
  'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE',
  'ABORTED', 'ABORTED_BEFORE_DISPATCH',
  'UNKNOWN_TOOL', 'TOOL_REPEAT_DENIED', 'TOOL_DRIFT_DENIED',
]);

const EXACT = (count, name, summary) =>
  `The harness stopped this call: it is the ${count}-th consecutive call of tool "${name}" with identical arguments${summary ? ` (first result: ${summary})` : ''}. Re-executing identical arguments produces the same result. Do not call "${name}" with these arguments again; change the arguments or approach, or report the blocker to the user.`;

const DRIFT = (streak, name, rescue) =>
  `The harness stopped this call: tool "${name}" has now failed ${streak} consecutive times with drifting arguments; further blind retries are suppressed.${rescue ? ` A previously successful call of "${name}" in this session used arguments: ${rescue}. Copy them verbatim (do not re-type paths).` : ''} If the failure is inherent, report the blocker to the user.`;

// §0-2：救援串 = 深 key-sort 后 JSON.stringify(args) 原文的 head-400，**不加外层引号**
// （模型看到的就是它能原样复制进标记块参数的形状）。测试侧独立实现（不 import core.mjs
// 内部原语）；断言一律前缀式——钉 head-400 原文，不钉截断后缀标记。
const deepSort = (value) => {
  if (Array.isArray(value)) return value.map(deepSort);
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = deepSort(value[key]);
    return sorted;
  }
  return value;
};
const rescuePrefixOf = (argumentsValue) => JSON.stringify(deepSort(argumentsValue)).slice(0, 400);
/** §4 漂移基础文本 + 救援句的头部前缀（rescue = 裸 JSON 原文 head-400，无外层引号）。 */
const DRIFT_PREFIX = (streak, name, args) =>
  `The harness stopped this call: tool "${name}" has now failed ${streak} consecutive times with drifting arguments; further blind retries are suppressed. A previously successful call of "${name}" in this session used arguments: ${rescuePrefixOf(args)}`;

// 默认 opts：tracked = 非 exclude 且命中 include（include 空 = 全收）。阈值/硬层缺省。
const defaultOpts = { include: [], exclude: [], thresholds: [3, 5, 8], hard: { ...DEFAULT_HARD }, argumentsPreviewChars: 500 };
const makeState = (overrides = {}) => new RepeatGuardState({ ...defaultOpts, ...overrides });

// 造参数：短参 / 长参（> 摘要 120、> 救援 400 上限，各测各的截断）。
const shortArgs = (tool, i) => ({ cmd: `${tool} ${i}` });
const padHead = (n, c = 'x') => 'x'.repeat(n);
const longPreviewArgs = (n = 450) => ({ p: padHead(n) });
const longSummaryArgs = (n = 160) => ({ s: padHead(n) });

const ok = { isError: false, success: true, contentText: 'ok' };
const realErr = (text = 'boom') => ({ isError: true, success: false, errorText: text });
const policyFail = (code, text = 'policy') => ({ isError: true, success: false, errorText: text, errorCode: code });

const denialOf = (d) => {
  assert.ok(d && typeof d.reason === 'string' && d.code, 'guardDecision 必须返回 {reason, code}');
  return d;
};

// state 内部结构的保守快照（BRIEF §2 不变式"精确链计数/摘要都不动"的可观测近似）：
//   exactCountFor = 计数投影；LRU 摘要槽 = 拒绝文本里 (first result: …) 段。
const snap = (state, a, tool, args) => ({
  exact: state.exactCountFor(a, tool, args),
  reason: state.guardDecision(a, tool, args)?.reason ?? null,
});

// ---------------------------------------------------------------------------
// BRIEF §2: validateHardConfig（19 例）
// ---------------------------------------------------------------------------

test('BRIEF §2: validateHardConfig · raw=undefined → 全默认 {enabled:true, threshold:3, driftStreak:3}', () => {
  assert.deepEqual(validateHardConfig(undefined), DEFAULT_HARD);
});

test('BRIEF §2: validateHardConfig · raw={} → 全默认', () => {
  assert.deepEqual(validateHardConfig({}), DEFAULT_HARD);
});

test('BRIEF §2: validateHardConfig · 全给合法值原样返回', () => {
  assert.deepEqual(validateHardConfig({ enabled: false, threshold: 5, driftStreak: 4 }),
    { enabled: false, threshold: 5, driftStreak: 4 });
});

test('BRIEF §2: validateHardConfig · 部分键：缺省键用默认', () => {
  assert.deepEqual(validateHardConfig({ enabled: false }), { enabled: false, threshold: 3, driftStreak: 3 });
  assert.deepEqual(validateHardConfig({ threshold: 10, driftStreak: 10 }), { enabled: true, threshold: 10, driftStreak: 10 });
});

const badHardConfigs = [
  ['非对象 null', null],
  ['非对象 number', 3],
  ['非对象 array', []],
  ['非对象 string', 'x'],
  ['enabled 非布尔 (1)', { enabled: 1 }],
  ['enabled 非布尔 ("true")', { enabled: 'true' }],
  ['enabled 非布尔 (null)', { enabled: null }],
  ['threshold 非整数 (3.5)', { threshold: 3.5 }],
  ['threshold 非整数 ("3")', { threshold: '3' }],
  ['threshold =1 (<2)', { threshold: 1 }],
  ['threshold =0 (<2)', { threshold: 0 }],
  ['threshold 负数 (<2)', { threshold: -2 }],
  ['driftStreak 非整数 (2.2)', { driftStreak: 2.2 }],
  ['driftStreak =1 (<2)', { driftStreak: 1 }],
  ['driftStreak 非整数 ("3")', { driftStreak: '3' }],
];
for (const [what, raw] of badHardConfigs) {
  test(`BRIEF §2: validateHardConfig · 非法形态 ${what} → 抛错且消息前缀 ${ERR_PREFIX}`, () => {
    assert.throws(() => validateHardConfig(raw), (err) =>
      err instanceof Error && err.message.startsWith(ERR_PREFIX));
  });
}

// ---------------------------------------------------------------------------
// BRIEF §2: 精确链 / untracked / include（默认状态，threshold=3；7 例）
// ---------------------------------------------------------------------------

const A = {}, B = {};

test('BRIEF §2: 精确链/untracked/include · 1→2 放行：同 key 第 1、2 次 advancePending 后 guardDecision = undefined', () => {
  const s = makeState();
  s.advancePending(A, 'read', shortArgs('read', 1));
  assert.equal(s.guardDecision(A, 'read', shortArgs('read', 1)), undefined);
  assert.equal(s.exactCountFor(A, 'read', shortArgs('read', 1)), 1);
  s.advancePending(A, 'read', shortArgs('read', 1));
  assert.equal(s.exactCountFor(A, 'read', shortArgs('read', 1)), 2);
  assert.equal(s.guardDecision(A, 'read', shortArgs('read', 1)), undefined);
});

test('BRIEF §2: 精确链/untracked/include · 第 3 次起 TOOL_REPEAT_DENIED（默认 threshold=3）', () => {
  const s = makeState();
  const args = shortArgs('grep', 1);
  s.advancePending(A, 'grep', args);
  s.advancePending(A, 'grep', args);
  assert.equal(s.guardDecision(A, 'grep', args), undefined, '第 2 次仍放行');
  s.advancePending(A, 'grep', args);
  const d = denialOf(s.guardDecision(A, 'grep', args));
  assert.equal(d.code, 'TOOL_REPEAT_DENIED');
  assert.ok(d.reason.includes('stopped this call'), '拒绝文本含宿主固定短语');
});

test('BRIEF §2: 精确链/untracked/include · 相邻异 key 重置槽（§0-1 单槽相邻语义）：不同 key 重置为 1，精确拒绝须连续同 key 到阈值', () => {
  const s = makeState();
  const args = shortArgs('read', 1);
  s.advancePending(A, 'read', args);                    // 1
  s.advancePending(A, 'read', args);                    // 2
  s.advancePending(A, 'read', shortArgs('read', 2));    // tracked 不同 key → 槽重置为 1（重计）
  s.advancePending(A, 'read', args);                    // 重计：1
  assert.equal(s.guardDecision(A, 'read', args), undefined, '重置后重计，第 1 次仍放行');
  s.advancePending(A, 'read', args);                    // 重计：2
  assert.equal(s.guardDecision(A, 'read', args), undefined, '重置后重计，第 2 次仍放行（隔了异 key 即断连续）');
  s.advancePending(A, 'read', args);                    // 连续同 key 到阈值：3
  assert.equal(denialOf(s.guardDecision(A, 'read', args)).code, 'TOOL_REPEAT_DENIED', '连续 3 次同 key advance → 精确拒绝');
});

test('BRIEF §2: 精确链/untracked/include · 相邻异 key 重置（同工具不同参数）', () => {
  const s = makeState();
  const a1 = shortArgs('read', 1);
  s.advancePending(A, 'read', a1);
  s.advancePending(A, 'read', a1);
  s.advancePending(A, 'read', shortArgs('read', 2)); // 异 key 重置
  assert.equal(s.guardDecision(A, 'read', a1), undefined, '重置后第 1 次放行');
});

test('BRIEF §2: 精确链/untracked/include · untracked（exclude 命中）完全透明：计数 / 摘要 / 其他工具漂移链都不动', () => {
  const s = makeState({ exclude: [/^bash$/] });
  const args = shortArgs('read', 1);
  s.advancePending(A, 'read', args);
  s.advancePending(A, 'read', args);
  const before = snap(s, A, 'read', args);
  s.advancePending(A, 'bash', shortArgs('bash', 1)); // untracked
  s.settleResult(A, 'bash', shortArgs('bash', 1), realErr('bash: not found'));
  const after = snap(s, A, 'read', args);
  assert.deepEqual(after, before, 'untracked 的 advance + settle 不得改动 read 链（计数与拒绝文本）');
  assert.equal(s.exactCountFor(A, 'bash', shortArgs('bash', 1)), 0);
  // 漂移链同样透明：untracked 工具堆 3 次真实失败也不产生漂移拒绝
  for (let i = 2; i <= 4; i++) {
    s.advancePending(A, 'bash', shortArgs('bash', i));
    s.settleResult(A, 'bash', shortArgs('bash', i), realErr());
  }
  assert.equal(s.guardDecision(A, 'bash', shortArgs('bash', 5)), undefined,
    'untracked 工具的失败不推进 drift 链');
  assert.deepEqual(snap(s, A, 'read', args), before, 'read 链在后续 bash 操作中仍不变');
});

test('BRIEF §2: 精确链/untracked/include · include 白名单语义：只推进命中 include 的工具，其余保持 0', () => {
  const s = makeState({ include: [/^read.*/] });
  s.advancePending(A, 'read_file', shortArgs('f', 1));
  s.advancePending(A, 'read_file', shortArgs('f', 1));
  s.advancePending(A, 'grep', shortArgs('g', 1)); // 不在 include
  assert.equal(s.exactCountFor(A, 'read_file', shortArgs('f', 1)), 2);
  assert.equal(s.exactCountFor(A, 'grep', shortArgs('g', 1)), 0);
});

test('BRIEF §2: 精确链/untracked/include · 异工具互不影响：精确链是单槽相邻语义（§0-1），各工具各自重计', () => {
  const s = makeState();
  const a1 = shortArgs('a', 1), a2 = shortArgs('b', 1);
  for (let i = 0; i < 3; i++) s.advancePending(A, 'toolA', a1); // toolA key 连续 3 次（单独看已够阈值）
  s.advancePending(A, 'toolB', a2); // tracked 不同 key → 槽重置为 1（不做 per-key 全局计数）
  assert.equal(s.guardDecision(A, 'toolA', a1), undefined, '隔了异 key 后 toolA 不在槽上 → 无精确拒绝（单槽相邻语义，非全局计数）');
  assert.equal(s.guardDecision(A, 'toolB', a2), undefined, 'toolB count=1，放行');
  // toolA 重计：连续 3 次同 key → 才被拒
  for (let i = 0; i < 3; i++) s.advancePending(A, 'toolA', a1);
  assert.equal(denialOf(s.guardDecision(A, 'toolA', a1)).code, 'TOOL_REPEAT_DENIED');
  // toolB 不受 toolA 链影响：各自连续 3 次才拒
  s.advancePending(A, 'toolB', a2); // 1
  s.advancePending(A, 'toolB', a2); // 2
  s.advancePending(A, 'toolB', a2); // 3
  assert.equal(denialOf(s.guardDecision(A, 'toolB', a2)).code, 'TOOL_REPEAT_DENIED');
});

// ---------------------------------------------------------------------------
// BRIEF §4: 精确拒绝文本（4 例）
// ---------------------------------------------------------------------------

test('BRIEF §4: 精确拒绝文本 · 有首次执行摘要：文本逐字（含 count 与 name 插值、括号段）', () => {
  const s = makeState();
  const args = shortArgs('read', 7);
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, ok); // 记首次摘要
  s.advancePending(A, 'read', args);
  s.advancePending(A, 'read', args); // 第 3 次
  assert.equal(s.guardDecision(A, 'read', args).reason, EXACT(3, 'read', 'ok'));
});

test('BRIEF §4: 精确拒绝文本 · 无摘要（从未 settle 成功）：省略括号段，逐字', () => {
  const s = makeState();
  const args = shortArgs('read', 7);
  s.advancePending(A, 'read', args);
  s.advancePending(A, 'read', args);
  s.advancePending(A, 'read', args); // 第 3 次
  assert.equal(s.guardDecision(A, 'read', args).reason, EXACT(3, 'read', null));
});

test('BRIEF §4: 精确拒绝文本 · count 随序号增长：第 4 次拒绝文本带 4', () => {
  const s = makeState();
  const args = shortArgs('read', 7);
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, ok);
  s.advancePending(A, 'read', args);
  s.advancePending(A, 'read', args);
  s.advancePending(A, 'read', args); // 第 4 次
  assert.equal(s.guardDecision(A, 'read', args).reason, EXACT(4, 'read', 'ok'));
});

test('BRIEF §4: 精确拒绝文本 · 拒绝文本逐字复核：整段字符串等于模板（count=3、带摘要）', () => {
  const s = makeState();
  const args = shortArgs('read', 7);
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, ok);
  s.advancePending(A, 'read', args);
  s.advancePending(A, 'read', args);
  assert.equal(
    s.guardDecision(A, 'read', args).reason,
    'The harness stopped this call: it is the 3-th consecutive call of tool "read" with identical arguments (first result: ok). Re-executing identical arguments produces the same result. Do not call "read" with these arguments again; change the arguments or approach, or report the blocker to the user.',
  );
});

// ---------------------------------------------------------------------------
// BRIEF §4: 漂移拒绝文本（4 例）
// ---------------------------------------------------------------------------

test('BRIEF §4: 漂移拒绝文本 · 无历史成功参数：省略救援句，streak=3 逐字', () => {
  const s = makeState();
  const args = shortArgs('read', 1);
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, realErr());
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, realErr());
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, realErr()); // driftStreak=3
  s.advancePending(A, 'read', shortArgs('read', 2)); // 漂移中换参，第 4 次调用被拦
  const d = denialOf(s.guardDecision(A, 'read', shortArgs('read', 2)));
  assert.equal(d.code, 'TOOL_DRIFT_DENIED');
  assert.equal(d.reason, DRIFT(3, 'read', null));
});

test('BRIEF §4: 漂移拒绝文本 · 有救援参数：附最近成功参数裸 JSON 原文（head-400 前缀、无外层引号，§0-2）', () => {
  const s = makeState();
  const big = longPreviewArgs(); // p = 450 个 x → 救援 = JSON 原文 head-400
  s.advancePending(A, 'read', big);
  s.settleResult(A, 'read', big, ok); // 记成功参数救援串
  const driftArgs = shortArgs('read', 9);
  for (let i = 0; i < 3; i++) {
    s.advancePending(A, 'read', driftArgs);
    s.settleResult(A, 'read', driftArgs, realErr());
  }
  s.advancePending(A, 'read', shortArgs('read', 10));
  const d = denialOf(s.guardDecision(A, 'read', shortArgs('read', 10)));
  assert.equal(d.code, 'TOOL_DRIFT_DENIED');
  assert.ok(d.reason.startsWith(DRIFT_PREFIX(3, 'read', big)),
    '救援句 = 裸 JSON 原文（无外层引号）head-400 前缀；不钉截断后缀标记（§0-2）');
});

test('BRIEF §4: 漂移拒绝文本 · 精确优先：双命中（count≥threshold 且 drift≥driftStreak）只出 TOOL_REPEAT_DENIED', () => {
  const s = makeState();
  const args = shortArgs('read', 1);
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, ok);
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, realErr());
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, realErr());
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, realErr()); // 此时精确 count=4（第 4 次 advance，「本调用计为第 N 次」）且 drift=3，双命中
  const d = denialOf(s.guardDecision(A, 'read', args));
  assert.equal(d.code, 'TOOL_REPEAT_DENIED', '精确优先于漂移');
  assert.equal(d.reason, EXACT(4, 'read', 'ok'), 'count=4（连续 4 次同 key advance）；摘要仍指首次执行结果');
});

test('BRIEF §4: 漂移拒绝文本 · guardDecision 纯读：同输入连调两次结果一致、不推进精确链、不动 drift', () => {
  const s = makeState();
  const args = shortArgs('read', 1);
  const b = shortArgs('read', 2);
  s.advancePending(A, 'read', args);
  s.settleResult(A, 'read', args, ok); // 记录成功参数 + 首次摘要
  s.advancePending(A, 'read', b);
  s.settleResult(A, 'read', b, realErr());
  s.advancePending(A, 'read', b);
  s.settleResult(A, 'read', b, realErr());
  s.advancePending(A, 'read', b);
  s.settleResult(A, 'read', b, realErr()); // 槽在 b key count=3；单槽语义下 exact(args)=0（args 已不在槽上）、drift(read)=3
  const r1 = s.guardDecision(A, 'read', args);
  const r2 = s.guardDecision(A, 'read', args);
  assert.deepEqual(r1, r2, '同输入连续两次 guardDecision 结果一致（纯读）');
  assert.equal(r1.code, 'TOOL_DRIFT_DENIED', 'args 精确未达阈值（槽在 b key 上），但工具级 drift=3 → 漂移拒绝');
  s.advancePending(A, 'read', args); // 不同 key → 重计为 1（§0-1 单槽相邻语义）
  assert.equal(s.exactCountFor(A, 'read', args), 1, '纯读：guardDecision 未推进精确链（异 key 重计为 1，不是 2）');
  s.advancePending(A, 'read', args); // 2
  s.advancePending(A, 'read', args); // 3
  const d = denialOf(s.guardDecision(A, 'read', args));
  assert.equal(d.code, 'TOOL_REPEAT_DENIED', '纯读：精确链未被虚推（连续 3 次同 key 才在 3 拒，而非 4）');
  assert.equal(d.reason, EXACT(3, 'read', 'ok'), '拒绝文本 count=3，摘要仍指首次执行结果');
  assert.equal(s.guardDecision(A, 'read', b).code, 'TOOL_DRIFT_DENIED', 'drift 链未被 guardDecision 改动');
});

// ---------------------------------------------------------------------------
// BRIEF §2: drift 链推进 / 排除 / 清零（4 例）
// ---------------------------------------------------------------------------

test('BRIEF §2: drift 链 · 真实失败（isError 且 errorCode ∉ POLICY_CODES）+1，streak 反映到拒绝文本', () => {
  const s = makeState();
  const a = shortArgs('read', 1);
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr('E1'));
  assert.equal(s.guardDecision(A, 'read', shortArgs('read', 2)), undefined, 'streak=1 不拒');
  s.advancePending(A, 'read', shortArgs('read', 2));
  s.settleResult(A, 'read', shortArgs('read', 2), realErr('E2'));
  s.advancePending(A, 'read', shortArgs('read', 3));
  s.settleResult(A, 'read', shortArgs('read', 3), realErr('E3')); // streak=3
  s.advancePending(A, 'read', shortArgs('read', 4));
  const d = denialOf(s.guardDecision(A, 'read', shortArgs('read', 4)));
  assert.equal(d.code, 'TOOL_DRIFT_DENIED');
  assert.equal(d.reason, DRIFT(3, 'read', null));
});

test('BRIEF §2: drift 链 · 审批/中止/unknown-tool/两个拒绝码一律不推进（POLICY_CODES 全表）', () => {
  for (const code of POLICY_CODES) {
    const s = makeState();
    const a = shortArgs('read', 1);
    s.advancePending(A, 'read', a);
    s.settleResult(A, 'read', a, policyFail(code, `denied: ${code}`));
    s.advancePending(A, 'read', a);
    s.settleResult(A, 'read', a, policyFail(code, `denied: ${code}`));
    s.advancePending(A, 'read', a);
    s.settleResult(A, 'read', a, policyFail(code, `denied: ${code}`));
    s.advancePending(A, 'read', shortArgs('read', 2));
    assert.equal(s.guardDecision(A, 'read', shortArgs('read', 2)), undefined,
      `streak 未推进（${code}）：第 4 次调用应放行`);
    assert.equal(s.exactCountFor(A, 'read', shortArgs('read', 2)), 1, `${code} 不得动精确链`);
  }
});

test('BRIEF §2: drift 链 · 成功清零：真实失败后一次成功即重置 drift', () => {
  const s = makeState();
  const a = shortArgs('read', 1);
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr());
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr()); // streak=2
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, ok); // 清零
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr()); // streak=1
  s.advancePending(A, 'read', shortArgs('read', 2));
  assert.equal(s.guardDecision(A, 'read', shortArgs('read', 2)), undefined, '清零后 streak=1 不拒');
});

test('BRIEF §2: drift 链 · driftStreak 达到阈值后 guardDecision 出 TOOL_DRIFT_DENIED（见 drift 文本组，重复最小复核）', () => {
  const s = makeState();
  const a = shortArgs('g', 1);
  for (let i = 0; i < 3; i++) {
    s.advancePending(A, 'g', a);
    s.settleResult(A, 'g', a, realErr());
  }
  s.advancePending(A, 'g', shortArgs('g', 2));
  assert.equal(denialOf(s.guardDecision(A, 'g', shortArgs('g', 2))).code, 'TOOL_DRIFT_DENIED');
});

// ---------------------------------------------------------------------------
// BRIEF §2: settleResult 语义（5 例）
// ---------------------------------------------------------------------------

test('BRIEF §2: settleResult · skipAdvisory 仅两个拒绝码为 true；拒绝 settle = 状态零改动（§0-3）', () => {
  const s = makeState();
  const a = shortArgs('read', 1);
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, ok);        // count 1，摘要 'ok'
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr()); // drift 1
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr()); // drift 2
  s.advancePending(A, 'read', a);           // 连续 4 次同 key advance → count 4
  s.settleResult(A, 'read', a, realErr());  // drift 3
  // --- 拒绝 settle：skipAdvisory=true 且状态零改动（§0-3）---
  const rRepeat = s.settleResult(A, 'read', a, policyFail('TOOL_REPEAT_DENIED', 'denied'));
  assert.equal(rRepeat.skipAdvisory, true, 'TOOL_REPEAT_DENIED → skipAdvisory');
  assert.equal(s.exactCountFor(A, 'read', a), 4, '拒绝 settle 不碰精确链（4 次连续同 key advance；settle 本身不推进）');
  assert.equal(s.guardDecision(A, 'read', a).reason, EXACT(4, 'read', 'ok'),
    '拒绝后摘要槽仍指向首次执行结果（拒绝事实不覆写，§0-3）');
  const rDrift = s.settleResult(A, 'read', a, policyFail('TOOL_DRIFT_DENIED', 'denied'));
  assert.equal(rDrift.skipAdvisory, true, 'TOOL_DRIFT_DENIED → skipAdvisory');
  // drift 不推进（仍 3）：异 key 断精确链，工具级 drift 暴露
  const b = shortArgs('read', 2);
  s.advancePending(A, 'read', b); // 不同 key → 重计为 1
  const bd = denialOf(s.guardDecision(A, 'read', b));
  assert.equal(bd.code, 'TOOL_DRIFT_DENIED', '暴露的 drift 链仍是 3（拒绝 settle 未推进它，§0-3）');
  assert.equal(bd.reason, DRIFT(3, 'read', JSON.stringify(deepSort(a))),
    '救援仍是首次成功参数：裸 JSON 原文无外层引号（§0-2；短参未截断，全等可钉）');
  // 策略 / 真实失败 settle 不受上述影响
  const rOther = s.settleResult(A, 'read', b, policyFail('APPROVAL_REJECTED', 'denied'));
  assert.equal(rOther.skipAdvisory, false, '审批拒绝仍走 advisory');
  const rReal = s.settleResult(A, 'read', b, realErr('boom'));
  assert.equal(rReal.skipAdvisory, false, '真实失败仍走 advisory');
});

test('BRIEF §2: settleResult · 最近成功参数只被 success 覆盖：拒绝 / 真实失败都不覆盖', () => {
  const s = makeState();
  const first = longPreviewArgs(450);
  s.advancePending(A, 'read', first);
  s.settleResult(A, 'read', first, ok); // 成功参数 = first
  const later = shortArgs('read', 42);
  s.advancePending(A, 'read', later);
  s.settleResult(A, 'read', later, realErr('x')); // 失败不覆盖
  s.settleResult(A, 'read', later, policyFail('TOOL_REPEAT_DENIED', 'denied')); // 拒绝不覆盖
  s.advancePending(A, 'read', shortArgs('read', 43));
  s.settleResult(A, 'read', shortArgs('read', 43), realErr('y'));
  s.advancePending(A, 'read', shortArgs('read', 44));
  s.settleResult(A, 'read', shortArgs('read', 44), realErr('z')); // streak=3
  s.advancePending(A, 'read', shortArgs('read', 45));
  const d = denialOf(s.guardDecision(A, 'read', shortArgs('read', 45)));
  assert.equal(d.code, 'TOOL_DRIFT_DENIED');
  assert.ok(d.reason.startsWith(DRIFT_PREFIX(3, 'read', first)),
    '救援必须仍是首次成功的参数（未失败/未拒绝覆盖）；裸 JSON 原文无外层引号（§0-2/§0-3）');
});

test('BRIEF §2: settleResult · 救援裸 JSON 原文 head-400 截断（450 个 x → 400 字符前缀、无外层引号，§0-2）', () => {
  const s = makeState();
  const big = longPreviewArgs(450);
  s.advancePending(A, 'read', big);
  s.settleResult(A, 'read', big, ok);
  const a = shortArgs('read', 9);
  for (let i = 0; i < 3; i++) { s.advancePending(A, 'read', a); s.settleResult(A, 'read', a, realErr()); }
  s.advancePending(A, 'read', shortArgs('read', 10));
  const d = denialOf(s.guardDecision(A, 'read', shortArgs('read', 10)));
  assert.equal(d.code, 'TOOL_DRIFT_DENIED');
  assert.ok(d.reason.startsWith(DRIFT_PREFIX(3, 'read', big)),
    '救援 = 裸 JSON 原文 head-400 前缀（无外层引号）；不钉截断后缀标记（§0-2）');
  assert.ok(d.reason.length < 2000, '拒绝文本量级正常（未带超长参数原文）');
});

test('BRIEF §0-D1: 救援截断（>400）加单个 … 标记（U+2026）；短救援不加标记——孪生一致，钉死两边', () => {
  const s = makeState();
  const big = longPreviewArgs(450); // canonical JSON 457 字符 > 400
  s.advancePending(A, 'read', big);
  s.settleResult(A, 'read', big, ok);
  const a = shortArgs('read', 9);
  for (let i = 0; i < 3; i++) { s.advancePending(A, 'read', a); s.settleResult(A, 'read', a, realErr()); }
  s.advancePending(A, 'read', shortArgs('read', 10));
  const d = denialOf(s.guardDecision(A, 'read', shortArgs('read', 10)));
  assert.equal(d.code, 'TOOL_DRIFT_DENIED');
  const marked = `${rescuePrefixOf(big)}…`;
  assert.ok(d.reason.includes(`used arguments: ${marked}. Copy`),
    '截断救援 = head-400 原文 + 单个 … 标记（总 401 字符）');
  // 负例：≤400 的短救援不加标记
  const s2 = makeState();
  const short = shortArgs('write', 1);
  s2.advancePending(B, 'write', short);
  s2.settleResult(B, 'write', short, ok);
  for (let i = 0; i < 3; i++) { s2.advancePending(B, 'write', shortArgs('write', 2)); s2.settleResult(B, 'write', shortArgs('write', 2), realErr()); }
  s2.advancePending(B, 'write', shortArgs('write', 3));
  const d2 = denialOf(s2.guardDecision(B, 'write', shortArgs('write', 3)));
  assert.equal(d2.code, 'TOOL_DRIFT_DENIED');
  assert.ok(d2.reason.includes(`used arguments: ${JSON.stringify(deepSort(short))}. Copy`),
    '短救援 = 完整 JSON 原文、无 … 标记');
});

test('BRIEF §2: settleResult · 摘要 120 字符 head 截断（160→120），逐字进精确拒绝文本', () => {
  const s = makeState();
  const a = longSummaryArgs(160); // s = 160 个 x，JSON 长度 > 120 → 摘要 = 前 120
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, { ...ok, contentText: 'x'.repeat(160) });
  s.advancePending(A, 'read', a);
  s.advancePending(A, 'read', a);
  s.advancePending(A, 'read', a); // 第 4 次
  const summary = 'x'.repeat(120);
  assert.equal(s.guardDecision(A, 'read', a).reason, EXACT(4, 'read', summary));
});

test('BRIEF §2: settleResult · 摘要每 key 只记首次：第 2 次成功不同摘要，拒绝文本仍引首次', () => {
  const s = makeState();
  const a = shortArgs('read', 1);
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, { ...ok, contentText: 'first' });
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, { ...ok, contentText: 'second' }); // 不得覆盖
  s.advancePending(A, 'read', a);
  s.advancePending(A, 'read', a);
  assert.equal(s.guardDecision(A, 'read', a).reason, EXACT(4, 'read', 'first'));
});

// ---------------------------------------------------------------------------
// BRIEF §2: LRU cap 16（1 例）
// ---------------------------------------------------------------------------

test('BRIEF §2: LRU cap 16（每 key 摘要槽，防无限 key 增长；§0-3 拒绝 settle 不写回摘要槽）', () => {
  const s = makeState();
  const argsOf = (i) => ({ i });
  const keys = Array.from({ length: 17 }, (_, i) => `tool${String(i + 1).padStart(2, '0')}`);
  // 17 个不同 key，各一次 advance + 一次 settle(success) → 17 个摘要槽，cap 16 → 逐出最早写入的（tool01）
  keys.forEach((k, i) => {
    s.advancePending(A, k, argsOf(i));
    s.settleResult(A, k, argsOf(i), { ...ok, contentText: `S${i}` });
  });
  // 被逐 key：连续 3 次同参调用 → 被拒，且拒绝文本不带摘要句（§0-1 单槽：被 17 个异 key 重置后重计）
  s.advancePending(A, keys[0], argsOf(0)); // tool01: 1
  s.advancePending(A, keys[0], argsOf(0)); // tool01: 2
  s.advancePending(A, keys[0], argsOf(0)); // tool01: 3 → 连续同 key 到阈值
  const r0 = denialOf(s.guardDecision(A, keys[0], argsOf(0)));
  assert.equal(r0.code, 'TOOL_REPEAT_DENIED');
  assert.equal(r0.reason, EXACT(3, keys[0], null), '最早的摘要槽被第 17 个逐出 → 拒绝文本不带摘要句');
  // §0-3：拒绝 settle = 状态零改动——settle 掉拒绝事实也不写回摘要槽（更不做 LRU 刷新）
  const dr = s.settleResult(A, keys[0], argsOf(0), policyFail('TOOL_REPEAT_DENIED', r0.reason));
  assert.equal(dr.skipAdvisory, true);
  assert.equal(s.guardDecision(A, keys[0], argsOf(0)).reason, EXACT(3, keys[0], null), '拒绝事实不写回摘要槽');
  // 对照：LRU 存活的 tool02 摘要照常引用（槽在 tool01 上 → 重计 3 次）
  s.advancePending(A, keys[1], argsOf(1)); // tool02: 1
  s.advancePending(A, keys[1], argsOf(1)); // tool02: 2
  s.advancePending(A, keys[1], argsOf(1)); // tool02: 3
  const r1 = denialOf(s.guardDecision(A, keys[1], argsOf(1)));
  assert.equal(r1.code, 'TOOL_REPEAT_DENIED');
  assert.equal(r1.reason, EXACT(3, keys[1], 'S1'), 'LRU 存活键的摘要照常引用');
});

// ---------------------------------------------------------------------------
// BRIEF §2: reset(agent) 语义（对象同一性键；2 例）
// ---------------------------------------------------------------------------

test('BRIEF §2: reset(agent) · 两条链 + 成功参数 + 摘要全清：reset 后精确/漂移从零开始', () => {
  const s = makeState();
  const a = shortArgs('read', 1);
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, ok); // 摘要 + 成功参数
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr());
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr());
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr()); // 此时 exact(a)=4 且 drift=3（reset 前）
  s.reset(A);
  assert.equal(s.exactCountFor(A, 'read', a), 0, '精确链清零');
  s.advancePending(A, 'read', a);
  s.settleResult(A, 'read', a, realErr());
  s.advancePending(A, 'read', a);
  assert.equal(s.guardDecision(A, 'read', a), undefined, 'drift 链清零（streak=1 不拒）');
  s.advancePending(A, 'read', a); // count=3 → 拒，但摘要已清
  assert.equal(s.guardDecision(A, 'read', a).reason, EXACT(3, 'read', null), '摘要记忆清零');
  // 成功参数记忆也清：再失败 3 次出漂移拒绝，不得附旧救援
  const b = shortArgs('read', 2);
  s.advancePending(A, 'read', b);
  s.settleResult(A, 'read', b, realErr());
  s.advancePending(A, 'read', b);
  s.settleResult(A, 'read', b, realErr());
  s.advancePending(A, 'read', b);
  s.settleResult(A, 'read', b, realErr());
  s.advancePending(A, 'read', shortArgs('read', 3));
  const dd = denialOf(s.guardDecision(A, 'read', shortArgs('read', 3)));
  assert.equal(dd.code, 'TOOL_DRIFT_DENIED');
  assert.equal(dd.reason, DRIFT(4, 'read', null), 'drift=4（reset 后累计 4 次真实失败）→ 无救援句（成功参数记忆已清）');
});

test('BRIEF §2: reset(agent) · 其他 agent 状态不受影响（对象同一性键）', () => {
  const s = makeState();
  const aA = shortArgs('read', 1), aB = shortArgs('read', 1);
  s.advancePending(A, 'read', aA);
  s.settleResult(A, 'read', aA, ok);
  s.advancePending(A, 'read', aA);
  s.settleResult(A, 'read', aA, realErr());
  s.advancePending(A, 'read', aA);
  s.settleResult(A, 'read', aA, realErr());
  s.advancePending(A, 'read', aA);
  s.settleResult(A, 'read', aA, realErr()); // A: exact(aA)=4, drift=3
  s.reset(A);
  assert.equal(s.exactCountFor(A, 'read', aA), 0);
  s.advancePending(B, 'read', aB);
  s.advancePending(B, 'read', aB);
  assert.equal(s.guardDecision(B, 'read', aB), undefined, 'B 不受 A 的 reset 影响');
  assert.equal(s.exactCountFor(B, 'read', aB), 2, 'B 的精确链独立累计');
});

// ---------------------------------------------------------------------------
// BRIEF §2: 计数无上限（1 例）
// ---------------------------------------------------------------------------

test('BRIEF §2: 计数无上限（advancePending ×10，guardDecision 拒绝文本 count 3..10 递增；advance 在决策前）', () => {
  const s = makeState();
  const a = shortArgs('read', 1);
  s.advancePending(A, 'read', a); // 第 1 次
  s.settleResult(A, 'read', a, ok); // 摘要 'ok'
  // guardDecision 是纯读：每 advance 一次（第 n 次）再决策，拒绝文本 count 随当前 count 走；
  // 硬拒绝不阻断计数——模型继续发同调用也要持续拒绝（§2 不变式「计数无上限」）
  for (let n = 2; n <= 10; n++) {
    s.advancePending(A, 'read', a); // 第 n 次（advance 在决策前）
    const decision = s.guardDecision(A, 'read', a);
    if (n < 3) {
      assert.equal(decision, undefined, `count=${n} < 阈值 3，仍放行`);
    } else {
      const d = denialOf(decision);
      assert.equal(d.code, 'TOOL_REPEAT_DENIED', `count=${n}`);
      assert.equal(d.reason, EXACT(n, 'read', 'ok'), `count=${n} 逐字（3..10 不跳号，摘要仍指首次执行结果）`);
    }
  }
  assert.equal(s.exactCountFor(A, 'read', a), 10, '计数无上限：精确链 count 持续增长');
});
