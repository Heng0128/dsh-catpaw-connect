#!/usr/bin/env node
/**
 * 宿主侧工具调用真机验收（DSH 宿主 + dsh-catpaw 插件，端到端）
 *
 * 跑法：
 *   node scripts/acceptance-host-tools.mjs
 *   node scripts/acceptance-host-tools.mjs --keep          # 保留临时目录便于排查
 *   node scripts/acceptance-host-tools.mjs --timeout=240   # 单场景超时（秒）
 *   node scripts/acceptance-host-tools.mjs --verbose       # 打印每次调用的完整事件流
 *
 * 环境变量：
 *   DSH_CMD    dsh 可执行文件；默认 Windows 上取
 *              %LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd，
 *              其它平台取 PATH 里的 dsh
 *   DSH_PATCH  patch 覆盖层；默认 ./examples/headless-catpaw.yml
 *
 * 三个场景（逐项断言，任一失败即非 0 退出，并打印真实输出）：
 *   1. 纯文本回复   —— 退出码 0、正文含预期短词、且没有发生任何工具调用
 *   2. 单工具调用   —— 模型用 Shell 读一个临时文件，工具输出与最终正文都含该文件的随机内容
 *   3. 双工具并行   —— 同一条消息里发起两个 Shell 调用分别读两个临时文件，
 *                      两条调用都成功、各自读到对应文件、正文里 A 在 B 之前
 *
 * 为什么断言真值要随机、只写在文件里：实测发现只要答案能从提问本身推断出来，
 * 模型就会跳过工具调用直接作答，那样的轮次看起来"通过"却根本没验到链路。
 *
 * 断言口径：纯文本场景要求"零工具调用"（否则不算纯文本），单调用/双并行场景要求
 * "确实发生了指向目标文件的 shell 调用且拿到真值"，允许模型多发别的调用（实测它偶尔
 * 会先发一条试探命令，或改用内置 read 工具）——链路是否通看的是那次真调用，而不是调用总数。
 */

import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';

const argv = process.argv.slice(2);
const keepTemp = argv.includes('--keep');
const verbose = argv.includes('--verbose');
const timeoutArg = argv.find((a) => a.startsWith('--timeout='));
const timeoutSec = timeoutArg ? Number(timeoutArg.slice('--timeout='.length)) : 180;

const TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混的 I/O/0/1
function randomToken(len = 12) {
  let out = '';
  for (let i = 0; i < len; i++) out += TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)];
  return out;
}

function resolveDshCmd() {
  if (process.env.DSH_CMD) return process.env.DSH_CMD;
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(
      localAppData,
      'Programs',
      'DeepSeek Harness',
      'resources',
      'runtime',
      'cli',
      'bin',
      'dsh.cmd',
    );
  }
  return 'dsh';
}

const dshCmd = resolveDshCmd();
const patchPath = path.resolve(repoRoot, process.env.DSH_PATCH || 'examples/headless-catpaw.yml');

// ---------------------------------------------------------------- 结果记录

const scenarioResults = [];

function makeRecorder(scenario) {
  const checks = [];
  return {
    scenario,
    checks,
    check(name, ok, detail = '') {
      checks.push({ name, ok, detail });
      console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
      return ok;
    },
    get failed() {
      return checks.filter((c) => !c.ok);
    },
  };
}

function fail(message) {
  console.error(`\n验收失败：${message}`);
  process.exitCode = 1;
}

// ---------------------------------------------------------------- 调起宿主

/**
 * Windows 上用 cmd /c 而不是 PowerShell：PowerShell 会把 CLIXML / 进度流夹进输出，
 * 而且 `dsh` 在 PowerShell 里可能被解析成别名或函数，不是那个 .cmd。
 */
function buildInvocation(question) {
  if (isWin) {
    const inner = `"${dshCmd}" --patch "${patchPath}" --profile headless --json "${question}"`;
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${inner}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return {
    command: dshCmd,
    args: ['--patch', patchPath, '--profile', 'headless', '--json', question],
    options: {},
  };
}

function parseEvents(stdout) {
  const events = [];
  const stray = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('{')) {
      stray.push(trimmed);
      continue;
    }
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      stray.push(trimmed);
    }
  }
  return { events, stray };
}

function runHeadless(question, label) {
  const { command, args: cmdArgs, options } = buildInvocation(question);
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, cmdArgs, {
      cwd: repoRoot,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      if (isWin) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // intentional: the child may already have exited; the run continues
          /* ignore */
        }
      }
    }, timeoutSec * 1000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ label, question, exitCode: null, stdout, stderr: `${stderr}\n${error.message}`, timedOut, ms: Date.now() - started });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ label, question, exitCode: code, stdout, stderr, timedOut, ms: Date.now() - started });
    });
  });
}

function tail(text, limit = 4000) {
  const clean = String(text || '').replace(/\r/g, '');
  return clean.length <= limit ? clean : `…（前 ${clean.length - limit} 字符省略）\n${clean.slice(-limit)}`;
}

function dumpRun(run) {
  console.error(`\n----- 实际输出：${run.label} -----`);
  console.error(`退出码: ${run.exitCode}${run.timedOut ? '（超时被杀）' : ''}，耗时 ${run.ms}ms`);
  console.error(`提问: ${run.question}`);
  console.error('stdout:');
  console.error(tail(run.stdout));
  if (run.stderr.trim()) {
    console.error('stderr:');
    console.error(tail(run.stderr, 2000));
  }
  console.error('----- 输出结束 -----');
}

// ---------------------------------------------------------------- 事件读取小工具

const toolCallsOf = (events) => events.filter((e) => e && e.type === 'tool_call');
const toolResultsOf = (events) => events.filter((e) => e && e.type === 'tool_result');

function finalTextOf(events) {
  const finals = events.filter((e) => e && e.type === 'final' && typeof e.text === 'string');
  if (finals.length) return finals[finals.length - 1].text;
  return events
    .filter((e) => e && e.type === 'text' && typeof e.text === 'string')
    .map((e) => e.text)
    .join('\n');
}

function inputJsonOf(call) {
  try {
    return JSON.stringify(call.input ?? {});
  } catch {
    return String(call.input);
  }
}

/** 每次调用落在第几步：取该事件之前最后一个 step_start 的 step 号 */
function stepIndexMap(events) {
  const map = new Map();
  let current = null;
  for (const event of events) {
    if (event?.type === 'status' && event.phase === 'step_start') current = event.step;
    if (event?.type === 'tool_call') map.set(event.callId, current);
  }
  return map;
}

const firstIndex = (haystack, needle) => (needle ? haystack.indexOf(needle) : -1);

/** 宿主侧的 shell 类工具：Windows 是 pwsh，POSIX 是 bash / sh / shell */
const isShellTool = (name) => /^(pwsh|powershell|bash|sh|zsh|shell|exec_command)$/i.test(String(name || ''));

/** --verbose：把宿主吐出来的事件流整段打出来（长字段截断） */
function traceEvents(events) {
  if (!verbose) return;
  console.log(`  -- 事件流（${events.length} 条）`);
  for (const event of events) {
    const brief = { ...event };
    for (const key of ['text', 'result']) {
      if (typeof brief[key] === 'string' && brief[key].length > 160) brief[key] = `${brief[key].slice(0, 160)}…`;
    }
    console.log(`     ${JSON.stringify(brief)}`);
  }
}

// ---------------------------------------------------------------- 三个场景

async function scenarioPlainText() {
  const rec = makeRecorder('1. 纯文本回复');
  const expected = `链路${randomToken(4)}`; // 随机尾缀，避免命中历史/模板里的固定短语
  const question = `请只输出下面这串字符，不要任何解释、不要调用任何工具、不要加标点：${expected}`;
  const run = await runHeadless(question, '纯文本回复');
  const { events, stray } = parseEvents(run.stdout);
  traceEvents(events);
  const text = finalTextOf(events);
  const calls = toolCallsOf(events);

  rec.check('退出码为 0', run.exitCode === 0, `实际 ${run.exitCode}${run.timedOut ? '（超时）' : ''}`);
  rec.check('输出里有 final 事件', events.some((e) => e?.type === 'final'));
  rec.check(`正文含预期短词 ${expected}`, text.includes(expected), `正文: ${JSON.stringify(tail(text, 200))}`);
  rec.check('没有发生工具调用（纯文本轮次）', calls.length === 0, `实际 ${calls.length} 次`);
  if (stray.length) rec.check('stdout 全部是 JSON 事件', false, `混入 ${stray.length} 行非 JSON: ${stray[0].slice(0, 120)}`);
  if (rec.failed.length) dumpRun(run);
  return finish(rec, run);
}

async function scenarioSingleTool(probeDir) {
  const rec = makeRecorder('2. 单工具调用（Shell 读文件）');
  const token = randomToken();
  const file = path.join(probeDir, `probe-single-${randomToken(6)}.txt`);
  await fs.writeFile(file, `TOKEN=${token}\r\n`, 'utf8');

  const question =
    `请只用 shell 工具（pwsh / bash）执行命令读取文件 ${file}，然后把文件里 TOKEN= 后面的值原样复述出来。` +
    `不要用 read 之类内置文件读取工具，也不要先发试探性命令；必须真的执行命令拿到结果，不要猜测、不要凭上下文编造。`;
  const run = await runHeadless(question, '单工具调用');
  const { events } = parseEvents(run.stdout);
  traceEvents(events);
  const calls = toolCallsOf(events);
  const results = toolResultsOf(events);
  const text = finalTextOf(events);

  const shellCalls = calls.filter((c) => isShellTool(c.tool));
  const targetCall = shellCalls.find((c) => inputJsonOf(c).toLowerCase().includes(path.basename(file).toLowerCase()));
  const targetResult = targetCall ? results.find((r) => r.callId === targetCall.callId) : undefined;

  rec.check('退出码为 0', run.exitCode === 0, `实际 ${run.exitCode}${run.timedOut ? '（超时）' : ''}`);
  rec.check('发生了工具调用', calls.length >= 1, `实际 ${calls.length} 次${calls.map((c) => `：${c.tool}`).join('')}`);
  rec.check('其中一次是 shell 调用且命令里引用了那个文件', Boolean(targetCall), `shell 调用 ${shellCalls.length} 次`);
  rec.check('该 shell 调用的结果是 completed', targetResult?.status === 'completed', String(targetResult?.status ?? '无结果'));
  rec.check('该 shell 调用的输出含文件里的随机真值', String(targetResult?.result ?? '').includes(token), `真值 ${token}`);
  rec.check('最终正文含该随机真值', text.includes(token));
  rec.check('提问里没有该真值（确保只能靠工具拿到）', !question.includes(token));
  if (rec.failed.length) dumpRun(run);
  return finish(rec, run);
}

async function scenarioParallelTools(probeDir) {
  const rec = makeRecorder('3. 双工具并行调用');
  const tokenA = randomToken();
  const tokenB = randomToken();
  const fileA = path.join(probeDir, `probe-pair-a-${randomToken(6)}.txt`);
  const fileB = path.join(probeDir, `probe-pair-b-${randomToken(6)}.txt`);
  await fs.writeFile(fileA, `TOKEN=${tokenA}\r\n`, 'utf8');
  await fs.writeFile(fileB, `TOKEN=${tokenB}\r\n`, 'utf8');

  const question =
    `请在同一条消息里同时发起两个 shell 工具调用（不要分两轮、不要先发试探命令）：` +
    `第一个用 Get-Content 读取 ${fileA}，第二个读取 ${fileB}。` +
    `只使用 shell 工具，不要用 read 之类内置文件读取工具。` +
    `拿到两个结果后，把两个 TOKEN= 之后的值各占一行输出，A 在前、B 在后；两条命令都必须真的执行，不要猜测。`;
  const run = await runHeadless(question, '双工具并行调用');
  const { events } = parseEvents(run.stdout);
  traceEvents(events);
  const calls = toolCallsOf(events);
  const results = toolResultsOf(events);
  const text = finalTextOf(events);
  const steps = stepIndexMap(events);

  const shellCalls = calls.filter((c) => isShellTool(c.tool));
  const callForFile = (file) => shellCalls.find((c) => inputJsonOf(c).toLowerCase().includes(path.basename(file).toLowerCase()));
  const callA = callForFile(fileA);
  const callB = callForFile(fileB);
  const resultForCall = (call) => (call ? results.find((r) => r.callId === call.callId) : undefined);
  const resultA = resultForCall(callA);
  const resultB = resultForCall(callB);

  const stepA = callA ? steps.get(callA.callId) : undefined;
  const stepB = callB ? steps.get(callB.callId) : undefined;
  const sameStep = stepA != null && stepA === stepB;
  const posA = firstIndex(text, tokenA);
  const posB = firstIndex(text, tokenB);

  rec.check('退出码为 0', run.exitCode === 0, `实际 ${run.exitCode}${run.timedOut ? '（超时）' : ''}`);
  rec.check('发起了两个 shell 调用', shellCalls.length >= 2, `实际 ${shellCalls.length} 次（全部 ${calls.length} 次：${calls.map((c) => c.tool).join(',')}）`);
  rec.check('两次调用分别指向两个不同文件', Boolean(callA) && Boolean(callB), `A=${Boolean(callA)} B=${Boolean(callB)}`);
  rec.check('两条调用都在同一步内发出（同一条消息的多调用块）', sameStep, `stepA=${stepA ?? '?'} stepB=${stepB ?? '?'}`);
  rec.check('两条工具结果都 completed', Boolean(resultA) && Boolean(resultB) && resultA.status === 'completed' && resultB.status === 'completed');
  rec.check('A 的结果含 A 文件真值', String(resultA?.result ?? '').includes(tokenA), `真值 ${tokenA}`);
  rec.check('B 的结果含 B 文件真值', String(resultB?.result ?? '').includes(tokenB), `真值 ${tokenB}`);
  rec.check('最终正文两个真值都在', posA >= 0 && posB >= 0, `A=${posA} B=${posB}`);
  rec.check('正文里 A 在 B 之前（顺序正确）', posA >= 0 && posB >= 0 && posA < posB, `A=${posA} B=${posB}`);
  rec.check('提问里没有这两个真值', !question.includes(tokenA) && !question.includes(tokenB));
  if (rec.failed.length) dumpRun(run);
  return finish(rec, run);
}

function finish(rec, run) {
  const entry = {
    scenario: rec.scenario,
    pass: rec.failed.length === 0,
    total: rec.checks.length,
    failed: rec.failed.length,
    ms: run.ms,
    exitCode: run.exitCode,
  };
  scenarioResults.push(entry);
  return entry;
}

// ---------------------------------------------------------------- main

async function main() {
  console.log('宿主侧工具调用真机验收（DSH + dsh-catpaw）');
  console.log(`  仓库:   ${repoRoot}`);
  console.log(`  dsh:    ${dshCmd}`);
  console.log(`  patch:  ${patchPath}`);
  console.log(`  平台:   ${process.platform}-${process.arch}  超时: ${timeoutSec}s\n`);

  for (const [label, target] of [
    ['dsh 可执行文件', dshCmd],
    ['patch 覆盖层', patchPath],
  ]) {
    try {
      await fs.access(target);
    } catch {
      fail(`${label}不存在：${target}\n  用 DSH_CMD / DSH_PATCH 指定，或先安装 DeepSeek Harness。`);
      return;
    }
  }

  const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-catpaw-acceptance-'));
  console.log(`临时目录: ${probeDir}\n`);

  try {
    const entries = [];
    entries.push(await scenarioPlainText());
    entries.push(await scenarioSingleTool(probeDir));
    entries.push(await scenarioParallelTools(probeDir));

    console.log('\n===== 汇总 =====');
    for (const e of entries) {
      console.log(`  ${e.pass ? 'PASS' : 'FAIL'}  ${e.scenario}  （${e.total - e.failed}/${e.total} 项，退出码 ${e.exitCode}，${e.ms}ms）`);
    }
    const failedScenarios = entries.filter((e) => !e.pass).length;
    const totalChecks = entries.reduce((sum, e) => sum + e.total, 0);
    const passedChecks = entries.reduce((sum, e) => sum + (e.total - e.failed), 0);
    console.log(`\n合计 ${passedChecks}/${totalChecks} 项断言通过，${entries.length - failedScenarios}/${entries.length} 个场景通过`);

    if (failedScenarios) {
      console.error(`\n结果：FAIL（${failedScenarios} 个场景未通过，见上方实际输出）`);
      process.exitCode = 1;
    } else {
      console.log('结果：PASS —— 宿主侧工具调用链路（纯文本 / 单调用 / 双并行）在真机环境全部通过');
      process.exitCode = 0;
    }
  } finally {
    if (keepTemp) {
      console.log(`\n临时目录已保留（--keep）：${probeDir}`);
    } else {
      await fs.rm(probeDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error('验收脚本自身出错：', error);
  process.exitCode = 1;
});
