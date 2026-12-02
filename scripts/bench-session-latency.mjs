#!/usr/bin/env node
// bench-session-latency.mjs — DSH 会话转录（zstd jsonl）性能测量
//
// 用法：
//   node scripts/bench-session-latency.mjs                  # 人类可读表格
//   node scripts/bench-session-latency.mjs --json           # 机器可读 JSON
//   node scripts/bench-session-latency.mjs --min-ms 50      # 过滤掉 < 50ms 的测量
//   node scripts/bench-session-latency.mjs --dir <path>     # 覆盖默认 sessions 根目录
//
// 指标定义：
//   模型回合耗时 = step/start.time → 该步首个 assistant/message 或 tool/call 的 time
//   宿主执行耗时 = tool/call.time → 与之 callId 配对的 tool/result.time
//
// provider / reasoningEffort 取该会话最后一个 model/selection；缺字段记为 "(none)"/"(unset)"。
// 解压优先用 Node 内置 zstd（逐帧），不可用时回退到 zstd 可执行文件管道，全程不落临时文件。

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import * as zlib from "node:zlib";
import process from "node:process";

const USAGE =
  "用法: node scripts/bench-session-latency.mjs [--json] [--min-ms N] [--dir <sessions 目录>]";

// ---------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
function argValue(flag) {
  const i = argv.indexOf(flag);
  if (i < 0) return null;
  const v = argv[i + 1];
  return v === undefined || v.startsWith("--") ? null : v;
}
function fail(msg, code = 2) {
  process.stderr.write("bench-session-latency: " + msg + "\n" + USAGE + "\n");
  process.exit(code);
}
const JSON_MODE = argv.includes("--json");
const DIR_ARG = argValue("--dir");
const MIN_MS = (() => {
  const v = argValue("--min-ms");
  if (v === null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) fail("--min-ms 需要非负数字，收到: " + v);
  return n;
})();
const HOME = process.env.USERPROFILE || process.env.HOME || "";
const ROOT = DIR_ARG
  ? path.resolve(DIR_ARG)
  : path.join(HOME, ".dsh", "sessions");

const log = JSON_MODE
  ? (s) => process.stderr.write(s + "\n")
  : (s) => console.log(s);

// ---------------------------------------------------------------- 解压
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decodeBuiltin(buf) {
  // 每个追加事件是独立 zstd 帧；Node 的 zstdDecompressSync 只解第一帧，故按 magic 切帧。
  const starts = [];
  let off = 0;
  for (;;) {
    const i = buf.indexOf(MAGIC, off);
    if (i < 0) break;
    starts.push(i);
    off = i + 4;
  }
  let text = "";
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try {
      text += zlib.zstdDecompressSync(buf.subarray(from, to)).toString("utf8");
    } catch {
      // intentional: 坏帧跳过
    }
  }
  return text;
}

function findZstdExe() {
  const candidates = [];
  if (process.env.DSH_ZSTD_EXE) candidates.push(process.env.DSH_ZSTD_EXE);
  candidates.push("zstd");
  if (HOME) candidates.push(path.join(HOME, "anaconda3", "Library", "bin", "zstd.exe"));
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ["--version"], { stdio: "ignore", timeout: 10000 });
      if (!r.error && r.status === 0) return c;
    } catch {
      // intentional: 继续下一个候选
    }
  }
  return null;
}

let ZSTD_EXE = null;
function decodeFile(file) {
  const buf = fs.readFileSync(file);
  if (typeof zlib.zstdDecompressSync === "function") {
    const text = decodeBuiltin(buf);
    if (text.length > 0) return text;
  }
  if (ZSTD_EXE === null) ZSTD_EXE = findZstdExe();
  if (!ZSTD_EXE) throw new Error("既无 Node 内置 zstd，也未找到 zstd 可执行文件");
  const r = spawnSync(ZSTD_EXE, ["-d", "-c", "-q", file], {
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 2 * 1024 * 1024 * 1024,
    timeout: 120000,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error("zstd 退出码 " + r.status);
  return r.stdout.toString("utf8");
}

// ---------------------------------------------------------------- 扫描
function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && e.name.endsWith(".zstd")) out.push(full);
  }
  return out;
}

function sniffType(line) {
  const k = line.indexOf('"type":"');
  if (k < 0) return "";
  const s = k + 8;
  const e = line.indexOf('"', s);
  return e < 0 ? "" : line.slice(s, e);
}

const WANTED = new Set([
  "model/selection",
  "step/start",
  "assistant/message",
  "tool/call",
  "tool/result",
  "turn/end",
]);

function resultCallId(d) {
  const m = d && d.message;
  if (!m) return typeof d?.callId === "string" ? d.callId : null;
  if (typeof m.toolCallId === "string") return m.toolCallId;
  if (m.source && typeof m.source.callId === "string") return m.source.callId;
  if (typeof m.id === "string") return m.id;
  return null;
}

// ---------------------------------------------------------------- 单会话解析
function processText(text) {
  const steps = [];
  const tools = [];
  const pending = new Map(); // "turn/step" -> {startMs, firstMs, toolName}
  const calls = new Map(); // callId -> {name, t, turn, step}
  let selection = null;
  let turns = 0;
  let parsed = 0;
  let bad = 0;
  let abandoned = 0;
  let stepsWithoutOutput = 0;
  let unmatchedResults = 0;

  let i = 0;
  while (i < text.length) {
    const nl = text.indexOf("\n", i);
    const line = (nl < 0 ? text.slice(i) : text.slice(i, nl)).trim();
    i = nl < 0 ? text.length : nl + 1;
    if (!line) continue;
    const type = sniffType(line);
    if (!WANTED.has(type)) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    parsed++;
    const d = ev.data || {};
    const time = typeof ev.time === "number" ? ev.time : null;

    switch (type) {
      case "model/selection":
        selection = {
          provider: typeof d.provider === "string" ? d.provider : "(none)",
          model: typeof d.model === "string" ? d.model : "",
          reasoningEffort:
            typeof d.reasoningEffort === "string" ? d.reasoningEffort : null,
        };
        break;
      case "turn/end":
        turns++;
        break;
      case "step/start": {
        if (typeof d.step !== "number" || time === null) {
          bad++;
          break;
        }
        const key = d.turn + "/" + d.step;
        if (pending.has(key)) abandoned++;
        pending.set(key, {
          turn: d.turn,
          step: d.step,
          startMs: time,
          firstMs: null,
          toolName: null,
        });
        break;
      }
      case "assistant/message": {
        if (typeof d.step !== "number" || time === null) break;
        const p = pending.get(d.turn + "/" + d.step);
        if (p && (p.firstMs === null || time < p.firstMs)) p.firstMs = time;
        break;
      }
      case "tool/call": {
        if (typeof d.callId !== "string" || time === null) break;
        const name = typeof d.name === "string" ? d.name : "?";
        calls.set(d.callId, { name, t: time, turn: d.turn, step: d.step });
        if (typeof d.step === "number") {
          const p = pending.get(d.turn + "/" + d.step);
          if (p) {
            if (p.firstMs === null || time < p.firstMs) p.firstMs = time;
            if (p.toolName === null) p.toolName = name;
          }
        }
        break;
      }
      case "tool/result": {
        if (time === null) break;
        const id = resultCallId(d);
        if (!id) {
          bad++;
          break;
        }
        const c = calls.get(id);
        if (!c) {
          unmatchedResults++;
          break;
        }
        calls.delete(id);
        tools.push({
          name: c.name,
          callMs: c.t,
          resultMs: time,
          latencyMs: time - c.t,
          turn: c.turn,
          step: c.step,
        });
        break;
      }
    }
  }

  for (const p of pending.values()) {
    if (p.firstMs !== null) {
      steps.push({
        turn: p.turn,
        step: p.step,
        startMs: p.startMs,
        firstMs: p.firstMs,
        latencyMs: p.firstMs - p.startMs,
        toolName: p.toolName,
      });
    } else {
      stepsWithoutOutput++;
    }
  }

  return {
    steps,
    tools,
    selection,
    turns,
    parsed,
    bad,
    abandoned,
    stepsWithoutOutput,
    unmatchedResults,
  };
}

// ---------------------------------------------------------------- 统计
function percentile(sorted, q) {
  if (sorted.length === 0) return null;
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function statsOf(values) {
  if (values.length === 0) {
    return { count: 0, min: null, p50: null, p95: null, max: null };
  }
  const s = [...values].sort((a, b) => a - b);
  return {
    count: s.length,
    min: s[0],
    p50: percentile(s, 0.5),
    p95: percentile(s, 0.95),
    max: s[s.length - 1],
  };
}

const fmtMs = (v) => (v === null || v === undefined ? "-" : v.toFixed(1));
const fmtInt = (v) => (v === 0 ? "0" : String(v));

function table(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i]).length))
  );
  const line = (cells) =>
    cells.map((c, i) => String(c).padEnd(widths[i])).join("  ").trimEnd();
  console.log(line(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(line(r));
}

// ---------------------------------------------------------------- 主流程
const startedAt = Date.now();
if (!fs.existsSync(ROOT)) {
  process.stderr.write(
    "bench-session-latency: sessions 目录不存在: " + ROOT + "\n"
  );
  process.exit(1);
}
const files = walk(ROOT).sort();
if (files.length === 0) {
  process.stderr.write(
    "bench-session-latency: 在 " + ROOT + " 下未找到任何 *.zstd 会话文件\n"
  );
  process.exit(1);
}

const allSteps = [];
const allTools = [];
const diag = {
  files: 0,
  failedFiles: 0,
  eventsParsed: 0,
  badLines: 0,
  abandonedStepStarts: 0,
  stepsWithoutOutput: 0,
  unmatchedToolResults: 0,
  negativeLatencies: 0,
};
const sessionMeta = [];

for (const file of files) {
  let text;
  try {
    text = decodeFile(file);
  } catch (err) {
    diag.failedFiles++;
    log("警告: 无法解压 " + file + " (" + err.message + ")");
    continue;
  }
  let rec;
  try {
    rec = processText(text);
  } catch (err) {
    diag.failedFiles++;
    log("警告: 解析失败 " + file + " (" + err.message + ")");
    continue;
  }
  diag.files++;
  diag.eventsParsed += rec.parsed;
  diag.badLines += rec.bad;
  diag.abandonedStepStarts += rec.abandoned;
  diag.stepsWithoutOutput += rec.stepsWithoutOutput;
  diag.unmatchedToolResults += rec.unmatchedResults;

  const rel = path.relative(ROOT, file).split(path.sep);
  const workspace = rel.length >= 2 ? rel[0] : "(root)";
  const session = rel.length >= 2 ? rel[rel.length - 2] : rel[0];
  const provider = rec.selection ? rec.selection.provider : "(none)";
  const effort =
    rec.selection && rec.selection.reasoningEffort
      ? rec.selection.reasoningEffort
      : "(unset)";

  for (const s of rec.steps) {
    if (s.latencyMs < 0) {
      diag.negativeLatencies++;
      continue;
    }
    allSteps.push({
      provider,
      effort,
      workspace,
      session,
      file,
      turn: s.turn,
      step: s.step,
      latencyMs: s.latencyMs,
      toolName: s.toolName,
    });
  }
  for (const t of rec.tools) {
    if (t.latencyMs < 0) {
      diag.negativeLatencies++;
      continue;
    }
    allTools.push({
      provider,
      effort,
      workspace,
      session,
      file,
      turn: t.turn,
      step: t.step,
      name: t.name,
      latencyMs: t.latencyMs,
    });
  }
  sessionMeta.push({
    file,
    workspace,
    session,
    provider,
    effort,
    model: rec.selection ? rec.selection.model : "",
    turns: rec.turns,
    steps: rec.steps.length,
    tools: rec.tools.length,
  });
}

const pass = (ms) => ms >= MIN_MS;
const stepVals = () => allSteps.filter((s) => pass(s.latencyMs)).map((s) => s.latencyMs);
const toolVals = () => allTools.filter((t) => pass(t.latencyMs)).map((t) => t.latencyMs);

const effortAvailable = sessionMeta.some((m) => m.effort !== "(unset)");

function groupStats(keyOf, arr) {
  const m = new Map();
  for (const x of arr) {
    const k = keyOf(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

const providerRows = [];
{
  const gs = groupStats((x) => x.provider, allSteps);
  const gt = groupStats((x) => x.provider, allTools);
  const keys = [...new Set([...gs.keys(), ...gt.keys()])].sort(
    (a, b) =>
      (gt.get(b)?.length || 0) + (gs.get(b)?.length || 0) -
      ((gt.get(a)?.length || 0) + (gs.get(a)?.length || 0)) || a.localeCompare(b)
  );
  for (const k of keys) {
    const ss = statsOf((gs.get(k) || []).filter((s) => pass(s.latencyMs)).map((s) => s.latencyMs));
    const ts = statsOf((gt.get(k) || []).filter((t) => pass(t.latencyMs)).map((t) => t.latencyMs));
    providerRows.push({ key: k, sessions: new Set((gs.get(k) || []).map((x) => x.session)).size, steps: ss, tools: ts });
  }
}

const effortRows = [];
{
  const gs = groupStats((x) => x.effort, allSteps);
  const gt = groupStats((x) => x.effort, allTools);
  const keys = [...new Set([...gs.keys(), ...gt.keys()])].sort();
  for (const k of keys) {
    const ss = statsOf((gs.get(k) || []).filter((s) => pass(s.latencyMs)).map((s) => s.latencyMs));
    const ts = statsOf((gt.get(k) || []).filter((t) => pass(t.latencyMs)).map((t) => t.latencyMs));
    effortRows.push({ key: k, steps: ss, tools: ts });
  }
}

const fastest = allSteps
  .filter((s) => pass(s.latencyMs))
  .sort((a, b) => a.latencyMs - b.latencyMs)
  .slice(0, 10)
  .map((s, i) => ({
    rank: i + 1,
    provider: s.provider,
    session: s.workspace + " / " + s.session,
    turn: s.turn,
    step: s.step,
    latencyMs: s.latencyMs,
    toolName: s.toolName === null ? "(无工具)" : s.toolName,
  }));

const under1s = allSteps.filter((s) => s.latencyMs < 1000);
const payload = {
  generatedAt: new Date().toISOString(),
  root: ROOT,
  options: { minMs: MIN_MS, json: JSON_MODE },
  summary: {
    sessionFiles: diag.files,
    failedFiles: diag.failedFiles,
    eventsParsed: diag.eventsParsed,
    badLines: diag.badLines,
    abandonedStepStarts: diag.abandonedStepStarts,
    stepsWithoutOutput: diag.stepsWithoutOutput,
    unmatchedToolResults: diag.unmatchedToolResults,
    negativeLatencies: diag.negativeLatencies,
    stepLatencyCount: stepVals().length,
    toolExecCount: toolVals().length,
    stepsUnder1s: under1s.length,
    elapsedMs: Date.now() - startedAt,
  },
  providers: providerRows.map((r) => ({
    provider: r.key,
    sessions: r.sessions,
    stepLatencyMs: r.steps,
    toolExecMs: r.tools,
  })),
  reasoningEffort: {
    available: effortAvailable,
    groups: effortRows.map((r) => ({
      reasoningEffort: r.key,
      stepLatencyMs: r.steps,
      toolExecMs: r.tools,
    })),
  },
  fastestSteps: fastest,
  sessions: sessionMeta,
};

if (JSON_MODE) {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
} else {
  console.log("DSH 会话延迟基准");
  console.log("根目录: " + ROOT);
  console.log("扫描会话文件: " + diag.files + " 个（解压失败 " + diag.failedFiles + " 个）");
  console.log(
    "解析事件: " + diag.eventsParsed + "；坏行跳过: " + diag.badLines +
      "；无输出步骤: " + diag.stepsWithoutOutput +
      "；未配对 tool/result: " + diag.unmatchedToolResults +
      "；负耗时: " + diag.negativeLatencies
  );
  if (MIN_MS > 0) console.log("已过滤 < " + MIN_MS + "ms 的测量");
  console.log("");

  console.log("== 每步模型回合耗时（step/start → 首个 assistant/message 或 tool/call，ms）==");
  table(
    ["provider", "会话数", "count", "min", "p50", "p95", "max"],
    providerRows.map((r) => [
      r.key,
      r.sessions,
      r.steps.count,
      fmtMs(r.steps.min),
      fmtMs(r.steps.p50),
      fmtMs(r.steps.p95),
      fmtMs(r.steps.max),
    ])
  );
  console.log("");

  console.log("== 每次工具宿主执行耗时（tool/call → tool/result，ms）==");
  table(
    ["provider", "count", "p50", "p95", "max"],
    providerRows.map((r) => [
      r.key,
      r.tools.count,
      fmtMs(r.tools.p50),
      fmtMs(r.tools.p95),
      fmtMs(r.tools.max),
    ])
  );
  console.log("");

  console.log("== 最快的 10 步 ==");
  table(
    ["#", "provider", "会话", "turn", "step", "耗时ms", "工具"],
    fastest.map((f) => [
      f.rank,
      f.provider,
      f.session,
      f.turn,
      f.step,
      fmtMs(f.latencyMs),
      f.toolName,
    ])
  );
  console.log("");

  console.log("== 按 reasoningEffort 分组（同口径）==");
  if (!effortAvailable) {
    console.log("所有会话的 model/selection 均未提供 reasoningEffort 字段，跳过该分组。");
  } else {
    table(
      ["reasoningEffort", "回合count", "回合p50", "回合p95", "工具count", "工具p50", "工具p95"],
      effortRows.map((r) => [
        r.key,
        r.steps.count,
        fmtMs(r.steps.p50),
        fmtMs(r.steps.p95),
        r.tools.count,
        fmtMs(r.tools.p50),
        fmtMs(r.tools.p95),
      ])
    );
  }
  console.log("");
  console.log(
    "<1s 的步骤: " + under1s.length + " / " + allSteps.length +
      "；耗时单位均为毫秒；总耗时 " + (payload.summary.elapsedMs / 1000).toFixed(1) + "s"
  );
}

if (diag.files === 0 || (stepVals().length === 0 && toolVals().length === 0)) {
  process.stderr.write(
    "bench-session-latency: 未得到任何可测量的步骤/工具耗时（检查目录与文件格式）\n"
  );
  process.exit(1);
}
