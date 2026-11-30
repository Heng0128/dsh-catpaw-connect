#!/usr/bin/env node
/**
 * bench-model-latency.mjs — 在 catpaw-cli 的 HTTP 边界实测一个模型（默认 LongCat-2.5）
 * 的三项性能数据，双时钟口径，尽量还原「真正的后端响应速度」：
 *
 *   1. 模型用时   totalMs = agent.start 发出 → agent_end 到达（本地时钟）
 *                beRoundMs = tsAgentEnd − tsAgentStart（帧戳口径，不含请求受理前导）
 *   2. 小 token 平均输出 TTFT = 首个**正文**内容帧 − 请求发出
 *      （本地时钟；另给帧戳口径 beTTFT = 首正文帧.timestamp − model_start.timestamp，
 *        全部用 CLI 帧自带的服务端时间戳，甩掉本地计时抖动）
 *   3. 输出速度   TPS = completionTokens / 解码窗口（首正文帧 → model_end）
 *      （帧戳口径 beTPS 为权威；本地时钟口径 tpsStream 供对照）
 *
 * ⚠ 安全：target CLI 若未按 excludeTools 启动，permissionMode=dontAsk 下模型吐出的
 * 原生工具调用会在其循环内无审批直接执行；请对插件拉起的 CLI（原生工具全排除）或
 * 自建 CATPAW_CONFIG_CONTENT 限定 includeTools=只读 的 CLI 跑本脚本。
 *
 * 为什么测在 CLI 边界：CLI 是本地薄转发（127.0.0.1），桥接到宿主/再到 GUI 的开销
 * 已单独审计（热路径 3–10µs/帧，每请求一次性 ~1–3ms）；响应速度主体在 CLI→云端段。
 * 帧自带 `timestamp`（服务端时钟，ms）：用帧戳相减得到的 TTFT/解码窗口不含本地任何抖动，
 * 是本机不持有云端凭据时能拿到的最忠实口径。
 *
 * 已知变量：agent 运行时注入的系统提示+工具描述 ≈ 34K tokens，由后端前缀缓存承接
 * （cacheReadTokens 每轮波动——14.7K↔33.8K 实测），TTFT 受缓存命中率支配。
 * 每轮都保留该字段；聚合另报「去首轮（非实测热态）」——批间静默只保 CLI 连接，
 * 后端前缀缓存是否命中仍取决于云端。
 *
 * 用法（server-url 是 catpaw_doctor「本地服务」行给出的地址，或自己拉起一个 CLI）：
 *   node scripts/bench-model-latency.mjs http://127.0.0.1:50065
 *   node scripts/bench-model-latency.mjs http://127.0.0.1:50065 --model 107 --rounds 5 --batches 2
 * 选项：
 *   --model <id>       模型 modelTypeId（缺省：线上表里第一个免费模型；线上表不可达再缺省 107；
 *                      无免费模型且未显式指定则拒绝运行，不静默烧积分）
 *   --rounds <n>       每批轮数（缺省 5）
 *   --batches <n>      批数，批间静默 3s（缺省 2）；批内串行（并行会搅乱后端排队）
 *   --prompt <text>    提示词。缺省输入仍很小（一句话），但要求数到 100，
 *                      让输出 ≥ ~200 tokens，TPS 才有统计意义（2 token 的输出不构成速度）
 *   --thinking <off|on> 缺省 off（「小 token 平均输出 TTFT」口径不含思考段）
 *   --timeout <ms>     单轮预算（缺省 120000）
 *   --json <path>      结果落 JSON（缺省 scripts/bench-results/<UTC时间戳>.json）
 *   --no-json          不落盘
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readAuth, readSettings } from "../lib/config.mjs";
import { fetchModelTypes } from "../login.mjs";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return dflt;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(`--${name} 需要一个值`);
    process.exit(2);
  }
  return v;
};
const flag = (name) => process.argv.includes(`--${name}`);

// 位置参数 = 第一个不以 -- 开头的参数（server-url）
const posIdx = process.argv.slice(2).findIndex((a) => !a.startsWith("--"));
const BASE = (posIdx >= 0 ? process.argv[2 + posIdx] : process.env.CATPAW_CLI_URL ?? "").replace(/\/+$/, "");
if (!BASE || !/^https?:\/\//.test(BASE)) {
  console.error("用法: node scripts/bench-model-latency.mjs <server-url> [选项]");
  console.error("server-url 取 catpaw_doctor「本地服务」行（如 http://127.0.0.1:50065），须以 http:// 或 https:// 开头；");
  console.error("没有运行中的服务时，先按 scripts/e2e-real-cli.mjs 头部说明自己拉起一个。");
  process.exit(2);
}

const num = (v, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
};

const MODEL = arg("model", "");
const ROUNDS = Math.max(1, num(arg("rounds", "5"), 5));
const BATCHES = Math.max(1, num(arg("batches", "2"), 2));
const PROMPT = arg("prompt", "从一数到一百，只输出数字，用空格分隔。");
const THINKING = arg("thinking", "off") === "on";
const TIMEOUT_MS = num(arg("timeout", "120000"), 120000);
const NO_JSON = flag("no-json");
const JSON_OUT = arg("json", "");
// 看门狗预算：给 fetch/undici 一点余量。注意 undici 超时时 error.name 可能不是
// "AbortError"（catch 两个分支文案不同但行为一致：都置 errorText，轮记为失败）
const BUDGET = TIMEOUT_MS + 5000;

const rpc = async (method, params, { stream = false, signal } = {}) => {
  const body = { jsonrpc: "2.0", method, params, id: randomUUID() };
  if (stream) body.stream = true;
  return fetch(`${BASE}/api`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stats = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const d1 = (x) => Math.round(x * 10) / 10; // 均值保留 1 位（TPS 用），ms 值不受影响
  return {
    n: xs.length,
    mean: d1(mean),
    median: d1(q(0.5)),
    p90: d1(q(0.9)),
    min: s[0],
    max: s[s.length - 1],
  };
};
const fmt = (s, unit = "ms") =>
  s ? `${s.mean}${unit} 中位${s.median} p90 ${s.p90} 区间${s.min}–${s.max} (n=${s.n})` : "（无样本）";

// ---- 单轮：在 CLI 边界测一次 agent.start（本地时钟 + 帧戳双口径）----
async function runRound(model, roundIndex) {
  const T0 = performance.now();
  const controller = new AbortController();
  const watchdog = setTimeout(() => controller.abort(new Error(`${BUDGET}ms 看门狗预算`)), BUDGET);
  let tFirstSse = null;
  let tFirstAny = null; // 本地时钟：首个含 content/reasoning 帧
  let tFirstText = null; // 本地时钟：首个正文帧（思考帧不算输出）
  let tLastText = null;
  let tModelEnd = null;
  let tAgentEnd = null;
  // 帧戳（服务端时钟，ms epoch）
  let tsAgentStart = null;
  let tsModelStart = null;
  let tsFirstText = null;
  let tsModelEnd = null;
  let tsAgentEnd = null;
  let usage = null;
  let roundDurationMs = null;
  let answer = "";
  let errorText = null;
  let contentFrames = 0;
  let reasoningFrames = 0;
  // 多轮 run 污染防护：agent 循环内一次模型调用 = 一轮，一轮可含多次 model_start/model_end
  let totalTurns = null;
  let modelStartCount = 0;
  let conversationId = null;

  try {
    const res = await rpc(
      "agent.start",
      {
        content: [{ type: "text", text: PROMPT }],
        directory: process.cwd(), // 会话库落在 ~/.meituan-catpaw 下，不进仓库
        permissionMode: "dontAsk",
        config: { model: model.value },
        // 与插件同形：thinking 显式声明；off 时不带 effort（后端只在思考开启时用）
        dynamicContext: { requestContext: { modelParams: { thinking: { enabled: THINKING } } } },
      },
      { stream: true, signal: controller.signal },
    );
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      return {
        ok: false,
        round: roundIndex,
        error: `HTTP ${res.status}: ${bodyText.slice(0, 200)}`,
        totalMs: Math.round(performance.now() - T0),
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const processLine = (line) => {
      const t = line.trim();
      if (!t.startsWith("data:")) return;
      let frame;
      try {
        frame = JSON.parse(t.slice(5).trim());
      } catch {
        return;
      }
      const now = performance.now();
      const event = frame?.event && typeof frame.event === "object" ? frame.event : frame;
      const data = event?.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : event;
      if (tFirstSse === null) tFirstSse = now;
      conversationId ??= data?.conversationId; // 各帧恒带（agent_start/model_start/…）
      switch (event?.type) {
        case "agent_start":
          tsAgentStart = typeof data?.timestamp === "number" ? data.timestamp : tsAgentStart;
          break;
        case "model_start":
          modelStartCount += 1; // 一轮多次 model_start = 多轮 run
          if (tsModelStart === null && typeof data?.timestamp === "number") tsModelStart = data.timestamp; // 首轮钉死
          break;
        case "model_chunk": {
          const content = typeof data?.content === "string" ? data.content : "";
          const reasoning = typeof data?.reasoningContent === "string" ? data.reasoningContent : "";
          const ts = typeof data?.timestamp === "number" ? data.timestamp : null;
          if (content || reasoning) {
            if (tFirstAny === null) tFirstAny = now;
            if (content) {
              if (tFirstText === null) tFirstText = now; // 本地时钟仍取首个正文帧
              tsFirstText ??= ts; // 首正文帧缺戳时，后续正文帧的戳可救回
              tLastText = now;
              contentFrames += 1;
              answer += content;
            }
            if (reasoning) reasoningFrames += 1;
          }
          break;
        }
        case "model_end":
          tModelEnd = now;
          tsModelEnd = typeof data?.timestamp === "number" ? data.timestamp : tsModelEnd;
          usage = data?.contextInfo?.usage ?? usage;
          break;
        case "agent_end":
          tAgentEnd = now;
          tsAgentEnd = typeof data?.timestamp === "number" ? data.timestamp : tsAgentEnd;
          usage = data?.contextInfo?.usage ?? usage;
          roundDurationMs = data?.roundDurationMs ?? null;
          totalTurns = data?.totalTurns ?? totalTurns;
          break;
        case "agent_error":
          errorText = JSON.stringify(data ?? event).slice(0, 300);
          break;
      }
      if (!event?.type && frame?.result?.status === "error") {
        errorText = String(frame.result.error ?? frame.result.status).slice(0, 300);
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
    }
    buffer += decoder.decode(); // 残尾 flush（正常流为空串，无副作用）
    if (buffer) processLine(buffer);
    if (tAgentEnd === null && errorText === null) errorText = "流结束未收到 agent_end";
  } catch (error) {
    if (error?.name === "AbortError") errorText = `单轮超时（${BUDGET}ms 看门狗）`;
    else errorText = String(error?.message ?? error); // undici 超时时 error.name 可能不是 "AbortError"，走这里
  } finally {
    clearTimeout(watchdog);
  }
  // 超时/失败的轮可能仍在云端跑：agent.stop 止血（fire-and-forget；正常完成不 stop）
  if ((errorText !== null || controller.signal.aborted) && conversationId) {
    rpc("agent.stop", { conversationId }).catch(() => {});
  }

  const completion = usage?.completionTokens ?? 0;
  const T_end = tAgentEnd ?? tModelEnd ?? tLastText ?? null;
  // 帧戳口径（CLI 边界钟；帧戳源为云端或 CLI，单流单调）：帧戳相减，无本地抖动
  const beTTFT = tsFirstText !== null && tsModelStart !== null ? tsFirstText - tsModelStart : null;
  const beDecodeMs = tsModelEnd !== null && tsFirstText !== null ? tsModelEnd - tsFirstText : null;
  const beTPS = completion > 0 && beDecodeMs !== null && beDecodeMs > 0 ? Math.round((completion / beDecodeMs) * 1000 * 10) / 10 : null;
  const beRoundMs = tsAgentEnd !== null && tsAgentStart !== null ? tsAgentEnd - tsAgentStart : null;
  // 本地时钟口径（含 请求→首SSE帧(含受理前导) + 本地计时抖动，供对照）
  // tpsStream 窗口=首正文→末正文，短于帧戳口径(首正文→model_end)，系统性偏乐观，仅对照
  const tpsStream =
    completion > 0 && tLastText !== null && tFirstText !== null && tLastText > tFirstText
      ? Math.round((completion / ((tLastText - tFirstText) / 1000)) * 10) / 10
      : null;

  return {
    ok: errorText === null && tAgentEnd !== null,
    round: roundIndex,
    turns: totalTurns ?? modelStartCount, // agent_end 自报轮数，缺失时按 model_start 帧数兜底
    conversationId,
    // 本地时钟（ms）
    totalMs: T_end !== null ? Math.round(T_end - T0) : null,
    localMs: tFirstSse !== null ? Math.round(tFirstSse - T0) : null, // 请求→首SSE帧(含受理前导)
    ttftMs: tFirstText !== null ? Math.round(tFirstText - T0) : null,
    ttftAnyMs: tFirstAny !== null ? Math.round(tFirstAny - T0) : null, // 首个含 content/reasoning 帧（thinking=on 时有意义）
    tpsStream,
    // 帧戳口径（ms）
    beTTFT,
    beDecodeMs,
    beTPS,
    beRoundMs,
    roundDurationMs, // 后端自报（秒级粒度）
    usage: usage
      ? {
          promptTokens: usage.promptTokens ?? null,
          completionTokens: completion,
          cacheReadTokens: usage.cacheReadTokens ?? null,
          cacheWriteTokens: usage.cacheWriteTokens ?? null,
        }
      : null,
    frames: { content: contentFrames, reasoning: reasoningFrames },
    answer: answer.slice(0, 60),
    error: errorText,
  };
}

// ---- 主流程 ----
const main = async () => {
  console.log(`基准目标: ${BASE}`);
  let ping;
  try {
    const started = performance.now();
    const p = await fetch(`${BASE}/ping`);
    ping = `HTTP ${p.status} / ${Math.round(performance.now() - started)}ms`;
  } catch (e) {
    console.error(`无法连接 ${BASE}（${String(e?.message ?? e)}）——服务没起？`);
    process.exit(1);
  }
  console.log(`ping ${BASE}: ${ping}`);

  // 模型：显式 --model，否则线上表第一个免费模型（与 e2e 同径；无免费模型则拒绝，不静默烧积分）
  let model;
  if (MODEL) {
    model = { id: MODEL, name: `model ${MODEL}（--model 显式指定）`, value: /^\d+$/.test(MODEL) ? Number(MODEL) : MODEL };
  } else {
    let free = [];
    try {
      const auth = readAuth(readSettings({}).authPath);
      const live = await fetchModelTypes(auth.token, { baseURL: "https://ai.catpaw.meituan.com" });
      // rate === 0（与 e2e 同径，Auto 的 rate 是 null）
      free = live.filter((m) => m.rate === 0);
      const pick = free[0];
      if (!pick) {
        // 对齐 e2e-real-cli 的 "nothing to spend"：不静默烧积分
        console.error("线上无免费模型且未指定 --model，拒绝静默烧积分");
        process.exit(1);
      }
      model = { id: pick.id, name: pick.name, value: /^\d+$/.test(String(pick.id)) ? Number(pick.id) : pick.id };
    } catch (e) {
      // 线上表不可达时退回默认 107（当前免费档）；要跑付费档请显式 --model
      model = { id: "107", name: "LongCat-2.5（默认）", value: 107 };
      console.log(`线上表不可达（${String(e?.message ?? e).slice(0, 60)}），用默认 107（当前免费档）`);
    }
  }
  console.log(
    `模型: ${model.id} ${model.name} · thinking=${THINKING ? "on" : "off"} · 每批 ${ROUNDS} 轮 × ${BATCHES} 批 · 提示词: ${JSON.stringify(PROMPT)}`,
  );

  const all = [];
  for (let b = 0; b < BATCHES; b++) {
    if (b > 0) {
      console.log(`\n— 批 ${b} 前静默 3s（避免费档限流、保 CLI 连接热态）—`);
      await sleep(3000);
    }
    console.log(`\n【批 ${b + 1}/${BATCHES}】`);
    for (let r = 0; r < ROUNDS; r++) {
      const row = await runRound(model, b * ROUNDS + r);
      all.push(row);
      const i = b * ROUNDS + r + 1;
      if (row.ok) {
        const u = row.usage
          ? `p=${row.usage.promptTokens} c=${row.usage.completionTokens} cacheR=${row.usage.cacheReadTokens}`
          : "usage?";
        console.log(
          `  R${i}  用时 ${row.totalMs}ms（帧戳 ${row.beRoundMs}ms）· TTFT 本地 ${row.ttftMs}ms / 帧戳 ${row.beTTFT}ms · ` +
            `TPS 帧戳 ${row.beTPS}（解码 ${row.beDecodeMs}ms）· ${u} · 请求→首SSE帧(含受理前导) ${row.localMs}ms` +
            (row.roundDurationMs !== null ? ` · 自报 ${row.roundDurationMs}ms` : "") +
            (row.answer ? ` · “${row.answer}”` : ""),
        );
      } else {
        console.log(`  R${i}  失败：${row.error}`);
      }
    }
  }

  const okRows = all.filter((r) => r.ok);
  // 多轮 run（turns>1）的帧戳跨多个模型轮，口径不纯：三指标聚合只用单轮行
  const single = okRows.filter((r) => (r.turns ?? 1) === 1);
  const multi = okRows.length - single.length;
  if (multi > 0) console.log(`⚠ ${multi} 轮为多轮 run，已从帧戳口径聚合中剔除（本地口径聚合同用单轮行）`);
  const by = (sel, exFirst = false) => (exFirst ? single.slice(1) : single).map(sel).filter((v) => v !== null);

  console.log(
    `\n════════ 汇总（成功 ${okRows.length}/${all.length} 轮${multi > 0 ? `，帧戳聚合仅单轮 n=${single.length}` : ""} · ` +
      `帧戳口径(CLI 边界钟)=帧戳相减，本地口径=客户端计时）════════`,
  );
  const line1 = [
    "【1 模型用时】本地 totalMs: 含首轮 " + fmt(stats(by((r) => r.totalMs))) + " · 去首轮(非实测热态) " + fmt(stats(by((r) => r.totalMs, true))),
    "             帧戳 beRoundMs: 含首轮 " + fmt(stats(by((r) => r.beRoundMs))) + " · 去首轮(非实测热态) " + fmt(stats(by((r) => r.beRoundMs, true))),
  ];
  const line2 = [
    "【2 小 token 平均输出 TTFT】本地 ttftMs: 含首轮 " + fmt(stats(by((r) => r.ttftMs))) + " · 去首轮(非实测热态) " + fmt(stats(by((r) => r.ttftMs, true))),
    "               帧戳 beTTFT: 含首轮 " + fmt(stats(by((r) => r.beTTFT))) + " · 去首轮(非实测热态) " + fmt(stats(by((r) => r.beTTFT, true))),
  ];
  const line3 = [
    "【3 输出速度 TPS】帧戳 beTPS: 含首轮 " +
      fmt(stats(by((r) => r.beTPS)), "tok/s") +
      " · 去首轮(非实测热态) " +
      fmt(stats(by((r) => r.beTPS, true)), "tok/s"),
    "           本地 tpsStream: " + fmt(stats(by((r) => r.tpsStream)), "tok/s") + "（窗口偏乐观，仅对照）",
  ];
  for (const l of line1) console.log(l);
  const cacheRows = single.filter((r) => r.usage?.cacheReadTokens != null);
  if (cacheRows.length > 0) {
    const cr = cacheRows.map((r) => r.usage.cacheReadTokens);
    console.log(`【缓存】cacheReadTokens: 均值 ${Math.round(cr.reduce((a, b) => a + b, 0) / cr.length)} · 区间 ${Math.min(...cr)}–${Math.max(...cr)}（TTFT 的主变量）`);
    // 缓存分档（本机实测满缓存 33792 / 部分缓存 14720–18560）
    const CACHE_FULL_MIN = 30000;
    const tier = (label, rows) => {
      const tt = stats(rows.map((r) => r.beTTFT).filter((v) => v !== null));
      const tp = stats(rows.map((r) => r.beTPS).filter((v) => v !== null));
      console.log(`【缓存分档 ${label}】n=${rows.length} · beTTFT ${tt ? `均值 ${tt.mean}ms 区间 ${tt.min}–${tt.max}` : "（无样本）"} · beTPS ${tp ? `均值 ${tp.mean} 区间 ${tp.min}–${tp.max}` : "（无样本）"}`);
    };
    tier("满缓存 ≥30000", cacheRows.filter((r) => r.usage.cacheReadTokens >= CACHE_FULL_MIN));
    tier("部分缓存 <30000", cacheRows.filter((r) => r.usage.cacheReadTokens < CACHE_FULL_MIN));
  }
  for (const l of line2) console.log(l);
  for (const l of line3) console.log(l);
  if (THINKING) {
    console.log("⚠ thinking=on：TTFT 含思考段等待、beTPS 分子(含思考 token)与分母(自首正文帧起)口径不齐，数值仅供参考");
  }
  console.log(
    "注：缺省提示词为计数序列、输出高度可预测（后端若有投机采样则 TPS 偏乐观）；TTFT 波动主因是云端排队/缓存命中（cacheReadTokens 逐轮可见）\n" +
      "中文 --prompt 请经 pwsh 7 或 UTF-8 终端传入；勿写入无 BOM 的 .bat/.ps1（按 CP936 读会乱码）",
  );

  if (!NO_JSON && okRows.length > 0) {
    const outPath = JSON_OUT || join(resolve(import.meta.dirname), "bench-results", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          server: BASE,
          model: { id: model.id, name: model.name },
          options: { rounds: ROUNDS, batches: BATCHES, prompt: PROMPT, thinking: THINKING, timeoutMs: TIMEOUT_MS },
          rounds: all,
        },
        null,
        2,
      ),
    );
    console.log(`\nJSON 已写: ${outPath}`);
  }

  if (okRows.length === 0) process.exit(1);
};

main();
