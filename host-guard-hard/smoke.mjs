// ============================================================================
// host-guard-hard / smoke.mjs — 批次 1A 冒烟演示（可运行；无断言失败即通过）
//
// 三个场景（BRIEF 任务书）：
//   a) 同一 read 连续 5 次同参（threshold=3）→ 前 2 次放行，第 3/4/5 次被
//      TOOL_REPEAT_DENIED，拒绝文本含首结果摘要；
//   b) 同一工具 3 次真实失败（参数逐次漂移）→ 第 4 次被 TOOL_DRIFT_DENIED，
//      拒绝文本含最近成功参数救援（Copy them verbatim）；
//   c) 用户 reset 后循环重来（两条链与成功参数记忆全清，从头计起）。
//
// 跑法（DSH Windows 沙箱配方，BRIEF §5：直接管道 stdio 调 node 会 EPERM）：
//   Start-Process -FilePath node -ArgumentList "<本文件路径>" `
//     -RedirectStandardOutput o.txt -RedirectStandardError e.txt -NoNewWindow -Wait
// 全过则末行打印 PASS 且退出码 0；任一断言失败 node 以非零码退出、e.txt 有堆栈。
// ============================================================================

import assert from 'node:assert/strict';
import { RepeatGuardState, POLICY_CODES, validateHardConfig } from './core.mjs';

const agent = { id: 'smoke-agent' }; // 对象同一性键（换个对象 = 另一个 agent）
const state = new RepeatGuardState({
  include: [],
  exclude: [],
  thresholds: [3, 5, 8],
  hard: validateHardConfig(undefined), // { enabled: true, threshold: 3, driftStreak: 3 }
  argumentsPreviewChars: 500,
});

const lines = [];
function say(msg = '') {
  lines.push(msg);
  console.log(msg);
}

/** pre-execute + 同步 guard 决策（宿主管线：advancePending → checkGuards）。 */
function attempt(name, args, seq) {
  state.advancePending(agent, name, args);
  const decision = state.guardDecision(agent, name, args);
  say(
    `#${seq} ${decision ? `DENY ${decision.code}` : 'ALLOW  ·(…)'}  tool=${name} args=${JSON.stringify(args)} exactCount=${state.exactCountFor(agent, name, args)}`,
  );
  if (decision) say(`     reason: ${decision.reason}`);
  return { name, args, decision };
}

/** post-execute 结算（宿主把 result 投影成最小形后调 settleResult）。 */
function observe(attempted, result, seq) {
  const settled = state.settleResult(agent, attempted.name, attempted.args, result);
  say(
    `#${seq} settle tool=${attempted.name} → skipAdvisory=${settled.skipAdvisory}` +
      (settled.skipAdvisory ? '（advisory 层不重复注入提醒）' : ''),
  );
  return settled;
}

const ok = (text) => ({ isError: false, success: true, contentText: text });
const realFail = (text) => ({ isError: true, success: false, errorText: text });
const denialOf = (decision, code) => ({ isError: true, success: false, errorCode: code, errorText: decision.reason });

say('=== host-guard-hard smoke（core.mjs，BRIEF §2/§4）===');
say(`POLICY_CODES（真实失败判定排除集）：${[...POLICY_CODES].join(', ')}`);

// ---------------------------------------------------------------------------
say('');
say('--- 场景 a：同一 read 连续 5 次同参（threshold=3）---');
const readArgs = { path: 'src/main.js' };
const okA = ok('read OK: 3 lines of main.js');

const a1 = attempt('read', readArgs, 1);
assert.equal(a1.decision, undefined, '#1 应放行（count=1 < 3）');
observe(a1, okA, 1);

const a2 = attempt('read', readArgs, 2);
assert.equal(a2.decision, undefined, '#2 应放行（count=2 < 3）');
observe(a2, okA, 2); // 第 2 次成功不得覆盖首次摘要

const a3 = attempt('read', readArgs, 3);
assert.equal(a3.decision?.code, 'TOOL_REPEAT_DENIED', '#3 应被精确重复硬去重');
assert.ok(a3.decision.reason.includes('3-th consecutive call'), '#3 文本带序号 3');
assert.ok(a3.decision.reason.includes('(first result: read OK: 3 lines of main.js)'), '#3 文本含首结果摘要');
assert.deepEqual(observe(a3, denialOf(a3.decision, 'TOOL_REPEAT_DENIED'), 3), { skipAdvisory: true }, '#3 拒绝结果 skipAdvisory=true');

const a4 = attempt('read', readArgs, 4);
assert.equal(a4.decision?.code, 'TOOL_REPEAT_DENIED', '#4 持续拒绝（计数无上限）');
assert.ok(a4.decision.reason.includes('4-th consecutive call'), '#4 文本带序号 4');
observe(a4, denialOf(a4.decision, 'TOOL_REPEAT_DENIED'), 4);

const a5 = attempt('read', readArgs, 5);
assert.equal(a5.decision?.code, 'TOOL_REPEAT_DENIED', '#5 持续拒绝');
assert.ok(a5.decision.reason.includes('5-th consecutive call'), '#5 文本带序号 5');
assert.ok(a5.decision.reason.includes('(first result:'), '#5 摘要槽（§0.3：拒绝结算不覆写，仍是首次摘要）仍在引用');
observe(a5, denialOf(a5.decision, 'TOOL_REPEAT_DENIED'), 5);

// ---------------------------------------------------------------------------
say('');
say('--- 场景 b：同一工具 3 次真实失败（参数逐次漂移）→ 第 4 次 TOOL_DRIFT_DENIED ---');
const b0 = attempt('bash', { command: 'cat /tmp/app.log' }, 6);
assert.equal(b0.decision, undefined, '首次调用应放行');
observe(b0, ok('total 12'), 6); // 最近成功参数 → 救援串

const b1 = attempt('bash', { command: 'cat /tmp/app.loq' }, 7); // 拼写漂移 1
assert.equal(b1.decision, undefined, 'drift=1 < 3 放行');
observe(b1, realFail('cat: /tmp/app.loq: No such file or directory'), 7);

const b2 = attempt('bash', { command: 'cat /tmp/ap.log' }, 8); // 拼写漂移 2
assert.equal(b2.decision, undefined, 'drift=2 < 3 放行');
observe(b2, realFail('cat: /tmp/ap.log: No such file or directory'), 8);

const b3 = attempt('bash', { command: 'cat /tmp/alog' }, 9); // 拼写漂移 3
assert.equal(b3.decision, undefined, 'drift=3 但拒绝发生在"下一次调用"（guard 在 dispatch 前）');
observe(b3, realFail('cat: /tmp/alog: No such file or directory'), 9);

const b4 = attempt('bash', { command: 'cat /tmp/aloq' }, 10);
assert.equal(b4.decision?.code, 'TOOL_DRIFT_DENIED', '#10 漂移连败硬拦截');
assert.ok(b4.decision.reason.includes('failed 3 consecutive times'), '文本带 streak=3');
assert.ok(b4.decision.reason.includes('{"command":"cat /tmp/app.log"}'), '文本含最近成功参数救援（§0.2 裸 JSON、无外层引号，原样可复制）');
assert.ok(!b4.decision.reason.includes('"{"command":"cat /tmp/app.log"}"'), '救援串不是双编码形式（外层引号已被 §0.2 证伪）');
assert.ok(b4.decision.reason.includes('Copy them verbatim (do not re-type paths).'), '救援句逐字在场');
observe(b4, denialOf(b4.decision, 'TOOL_DRIFT_DENIED'), 10);

// ---------------------------------------------------------------------------
say('');
say('--- 场景 c：用户 reset 后循环重来（两条链 + 成功参数记忆 + 摘要全清）---');
state.reset(agent);
assert.equal(state.exactCountFor(agent, 'read', readArgs), 0, 'reset 后精确链清零');

const c1 = attempt('read', readArgs, 11);
assert.equal(c1.decision, undefined, 'reset 后第 1 次同参调用重新放行');
observe(c1, ok('main.js re-read'), 11);

const c2 = attempt('read', readArgs, 12);
assert.equal(c2.decision, undefined, 'reset 后第 2 次放行');
observe(c2, ok('main.js re-read'), 12);

const c3 = attempt('read', readArgs, 13);
assert.equal(c3.decision?.code, 'TOOL_REPEAT_DENIED', 'reset 后第 3 次再次被拒');
assert.ok(c3.decision.reason.includes('(first result: main.js re-read)'), '摘要记忆是 reset 后的新值（非场景 a 旧摘要）');
observe(c3, denialOf(c3.decision, 'TOOL_REPEAT_DENIED'), 13);

// drift 链同样从头计：3 次失败后第 4 次才拦，且成功参数记忆已清 → 无救援句
const c4 = attempt('bash', { command: 'cat /tmp/app.log' }, 14);
assert.equal(c4.decision, undefined, 'reset 后 drift 从头计（=1）');
observe(c4, realFail('cat: /tmp/app.log: No such file or directory'), 14);
const c5 = attempt('bash', { command: 'cat /tmp/app.loq' }, 15);
observe(c5, realFail('ENOENT'), 15);
const c6 = attempt('bash', { command: 'cat /tmp/ap.log' }, 16);
observe(c6, realFail('ENOENT'), 16);
const c7 = attempt('bash', { command: 'cat /tmp/alog' }, 17);
assert.equal(c7.decision?.code, 'TOOL_DRIFT_DENIED', 'reset 后第 3 次失败的下一次调用被拦');
assert.ok(!c7.decision.reason.includes('Copy them verbatim'), '成功参数记忆已清 → 无救援句');
assert.ok(!c7.decision.reason.includes('previously successful'), '（同上，救援句整句缺席）');
observe(c7, denialOf(c7.decision, 'TOOL_DRIFT_DENIED'), 17);

say('');
say('PASS：三场景断言全部成立（决策序列如上）');
