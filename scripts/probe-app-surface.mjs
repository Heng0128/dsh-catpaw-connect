#!/usr/bin/env node
/**
 * scripts/probe-app-surface.mjs — 对 App 内置 agent server 的「HTTP 面」做只读、非破坏探测。
 *
 * 背景：姊妹项目 DSH-Catpaw2API 2026-11-11/12（beta.57 时代）探针摸出的事实，
 * 记录在 PROTOCOL.md「HTTP 面（App agent server）」节（标注「姊妹项目探针 2026-11，
 * 待本仓真机确认」）。本脚本是本仓的真机确认，跑通后把已确认项改成实测口径。
 *
 * 原则：**只读探测 + 一次最小免费轮次**（LongCat-2.5，model 107，prompt "hi"），
 * 不写任何 admin 配置：
 *   - `PATCH /api/admin/config` **不执行**——写操作会污染用户 App 配置。姊妹项目实测的
 *     8 键白名单（model / verbose / mode / timeout / maxTurns / enableSubagent /
 *     enableTodos / baseURL）与「PATCH 无删键语义、白名单外键存着不生效且可能污染」的
 *     行为只记录在 PROTOCOL.md，待人工确认。
 *   - 目录头行为用一个最小 agent.start 确认（带 `x-catpaw-directory` 头、**不带**
 *     params.directory），然后读回 `agent.getDirectories`（若该 RPC 可用）或
 *     `~/.meituan-catpaw/<uid>/projects/` 会话库快照差，区分「头单独生效 / 头被忽略仍落默认」。
 *   - 顺带记录 SSE 信封实际形态（双历史形态之一）——PROTOCOL.md「事件目录与桥处置」节
 *     已记载 lib/adapter.mjs 对两形态的兼容（~1833–1840 行），本脚本输出实测到的形态。
 *
 * 用法：
 *   node scripts/probe-app-surface.mjs                  # 自动发现：扫 127.0.0.1 的 6983..6990，
 *                                                       # 找 GET / 响应体含 "CatPaw Agent Server" 的端口
 *   node scripts/probe-app-surface.mjs http://127.0.0.1:6985
 *   自动发现失败时，拉一个我们自己的 CLI（spawn `catpaw-cli server --host 127.0.0.1`，
 *   注入最小 CATPAW_CONFIG_CONTENT——照 lib/server.mjs 的 spawnCli 与 launchSignature 只取
 *   必需字段）探它。CLI 路径：CATPAW_CLI 环境变量，或按平台取妙手 App 内构建（win32 用 PE
 *   构建、darwin 用 Mach-O 构建；同 lib/config.mjs 的解析惯例）。
 *
 * 输出：每步 PASS/FAIL/SKIP + 一句话理由；最后打印总结。只输出路径，不输出 token/账号。
 * 退出码：0 = 无 FAIL 步（SKIP 不算失败）；1 = 有 FAIL 或目标不可达。
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, readdirSync, existsSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { NATIVE_TOOLS } from "../lib/config.mjs";

const ARG = process.argv[2]; // 可选 baseUrl

// 不输出任何凭据；只取路径 / 状态码 / 事件名。
function readAuth() {
  const p = join(homedir(), ".meituan-catpaw", "auth.json");
  if (!existsSync(p)) return null;
  try {
    const data = JSON.parse(readFileSync(p, "utf8"));
    const token = data?.auth?.accessToken;
    if (typeof token !== "string" || token.length === 0) return null;
    return { token, uid: String(data.account?.uid ?? data.account?.entId ?? "") };
  } catch {
    return null;
  }
}

function cliCandidates() {
  const out = [];
  if (process.env.CATPAW_CLI) out.push(process.env.CATPAW_CLI);
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    out.push(join(local, "CatPaw", "resources", "app.asar.unpacked", "node_modules", "@catpaw", "agent-sdk", "bin", "catpaw-cli.exe"));
  } else if (process.platform === "darwin") {
    out.push("/Applications/妙手.app/Contents/Resources/app.asar.unpacked/node_modules/@catpaw/agent-sdk/bin/catpaw-cli");
  }
  return out.filter((c) => c && existsSync(c));
}

const BANNER = "CatPaw Agent Server";

async function discoverAppServer() {
  for (let port = 6983; port <= 6990; port += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) });
      const body = await res.text();
      if (body.includes(BANNER)) return `http://127.0.0.1:${port}`;
    } catch {
      // intentional: probe step failed; the report continues
      /* 端口没开，继续 */
    }
  }
  return null;
}

// 23 名原生工具种子并集（lib/config.mjs 的 NATIVE_TOOLS，1.8.0 起两平台实测并集，
// 含 beta.57 漏网鱼 powershell / docs_search / fetch_docs / km_search）：excludeTools
// 对未知名字宽容，并集在任何平台都安全；对齐「dontAsk 下不留无审批 shell 可见」纪律。
const EXCLUDE_ALL = NATIVE_TOOLS;

let proc = null;
function startOurCli(auth) {
  const cli = cliCandidates()[0];
  if (!cli) throw new Error("找不到可运行的 catpaw-cli（设 CATPAW_CLI 或先装/登录妙手）");
  // 最小 CATPAW_CONFIG_CONTENT（lib/server.mjs 的 config 字段取必需者）+ 全排原生工具（安全）
  const config = {
    baseURL: "https://ai.catpaw.meituan.com",
    cookie: `X-Passport-Token=${auth.token}`,
    authTokens: { "x-passport-token": auth.token },
    source: "CatX",
    mode: "CATX_APP",
    excludeTools: EXCLUDE_ALL,
  };
  const env = { ...process.env, CATPAW_CONFIG_CONTENT: JSON.stringify(config) };
  return new Promise((resolve, reject) => {
    proc = spawn(cli, ["server", "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"], env });
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error("CLI did not start in 60s")); } }, 60000);
    proc.stdout.on("data", (buf) => {
      const match = String(buf).match(/https?:\/\/127\.0\.0\.1:(\d+)/);
      if (match && !settled) { settled = true; clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
    });
    proc.on("error", (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
  });
}

function stopOurCli() {
  if (proc) { try { proc.kill(); } catch {
    // intentional: the child may already be gone, so a failed kill is harmless
  } proc = null; }
}

function rpc(url, method, params, { stream = false, timeoutMs = 60000, headers = {} } = {}) {
  const body = { jsonrpc: "2.0", method, params, id: randomUUID() };
  if (stream) body.stream = true;
  return fetch(`${url}/api`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  }).then(async (response) => {
    if (!stream) {
      try { return await response.json(); } catch { return { raw: (await response.text()).slice(0, 500) }; }
    }
    return response;
  });
}

/** 流一次 agent.start 到结束；同时数信封形态（PROTOCOL.md「事件目录」节的双历史形态）。 */
async function runTurn(url, params, label, extraHeaders = {}) {
  const response = await rpc(url, "agent.start", params, { stream: true, timeoutMs: 90000, headers: extraHeaders });
  if (!response.ok) throw new Error(`agent.start HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let conversationId = null;
  let text = "";
  let reason = "stream-closed";
  const env = { nestedFrame: 0, flatFrame: 0, fieldsInData: 0, fieldsOnEvent: 0 };
  const events = new Set();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      let frame;
      try { frame = JSON.parse(t.slice(5).trim()); } catch { continue; }
      // 与 lib/adapter.mjs ~1833–1840 相同的兼容：event 在 frame.event（对象）上或 frame 本身；
      // 业务字段在 event.data（非数组对象）上或 event 本身。
      const event = frame?.event && typeof frame.event === "object" ? frame.event : frame;
      if (frame?.event && typeof frame.event === "object") env.nestedFrame += 1;
      else if (event?.type) env.flatFrame += 1;
      const data = event?.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : event;
      if (event?.data && typeof event.data === "object" && !Array.isArray(event.data)) env.fieldsInData += 1;
      else if (event?.type) env.fieldsOnEvent += 1;
      if (typeof data?.conversationId === "string" && data.conversationId) conversationId = data.conversationId;
      if (event?.type) events.add(event.type);
      if (event?.type === "model_chunk" && typeof data.content === "string") text += data.content;
      if (event?.type === "agent_end") { reason = `agent_end(${data.reason})`; break; }
      if (event?.type === "agent_error") { reason = `agent_error: ${JSON.stringify(data?.error ?? event).slice(0, 150)}`; break; }
      if (!event?.type && frame?.result?.status) { reason = `result.status=${frame.result.status}`; break; }
    }
  }
  await reader.cancel().catch(() => {});
  console.log(`    [${label}] conversationId=${conversationId} reason=${reason} text="${text.trim().slice(0, 120)}"`);
  console.log(`    [${label}] 信封：嵌套帧(frame.event) ×${env.nestedFrame} 扁平帧 ×${env.flatFrame}；业务字段在 event.data ×${env.fieldsInData}、直接在 event ×${env.fieldsOnEvent}`);
  return { conversationId, reason, envelope: env };
}

/** 会话库一级目录（projects/<编码cwd>）快照，用于差集判断工作目录落在哪。 */
function listProjectDirs(uid) {
  const root = join(homedir(), ".meituan-catpaw");
  if (!existsSync(root)) return [];
  let bases;
  if (uid) bases = [uid];
  else {
    try { bases = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
  }
  const out = [];
  for (const b of bases) {
    const p = join(root, b, "projects");
    if (!existsSync(p)) continue;
    for (const sub of readdirSync(p)) out.push(`${b}/${sub}`);
  }
  return out;
}

const results = [];
function verdict(status, name, detail = "") {
  results.push({ status, name });
  console.log(`${status.padEnd(5)} ${name}${detail ? ` — ${detail}` : ""}`);
}

console.log("== 目标发现 ==");
let url = ARG || null;
let sourceLabel = "";
if (ARG) {
  sourceLabel = "用户传入 baseUrl";
} else if ((url = await discoverAppServer())) {
  sourceLabel = `App 内置 agent server（自动发现 ${url}）`;
}
if (!url) {
  const auth = readAuth();
  if (!auth) {
    console.log("SKIP  目标发现 — 6983..6990 无 App agent server，且本机无可用妙手登录态，无法拉自己的 CLI");
    console.log("\n== 总结 ==\n0 步可执行：先打开并登录妙手（让 App 内置 server 起来），或 node scripts/probe-app-surface.mjs <baseUrl>");
    process.exit(1);
  }
  try {
    url = await startOurCli(auth);
    sourceLabel = `自拉 CLI（${url}，CATPAW_CONFIG_CONTENT 最小注入）`;
  } catch (error) {
    console.log(`FAIL  自拉 CLI — ${String(error?.message ?? error)}`);
    process.exit(1);
  }
}
console.log(`目标：${url}（${sourceLabel}）`);

// 1) ping（既有惯例）
try {
  const res = await fetch(`${url}/ping`, { signal: AbortSignal.timeout(5000) });
  const body = (await res.text()).slice(0, 80);
  verdict(res.ok && body.includes("pong") ? "PASS" : "FAIL", "GET /ping", `HTTP ${res.status} → ${body}`);
} catch (error) {
  verdict("FAIL", "GET /ping", String(error?.message ?? error));
  stopOurCli();
  process.exit(1);
}

// 2) 横幅（App 内置 server 才有；自拉 CLI 不适用）
try {
  const res = await fetch(`${url}/`, { signal: AbortSignal.timeout(5000) });
  const body = await res.text();
  if (url === ARG || sourceLabel.startsWith("自拉 CLI")) {
    verdict("SKIP", "GET / 横幅", `自拉 CLI / 用户指定目标，"${BANNER}" 横幅仅对 App 内置 server 有意义`);
  } else {
    verdict(body.includes(BANNER) ? "PASS" : "FAIL", "GET / 横幅", body.includes(BANNER) ? "响应体含 \"CatPaw Agent Server\"" : `未含横幅：${body.slice(0, 80)}`);
  }
} catch (error) {
  verdict("SKIP", "GET / 横幅", String(error?.message ?? error));
}

// 3) GET /api/config 形状确认（只读）；PATCH 写面**不执行**（见脚本头注释）
try {
  const res = await fetch(`${url}/api/config`, { signal: AbortSignal.timeout(5000) });
  const body = (await res.text()).slice(0, 200);
  if (res.status === 404) {
    verdict("PASS", "GET /api/config", `HTTP 404 ${body} — 无活跃 agent，正常态（非配置失败）`);
  } else if (res.ok) {
    verdict("PASS", "GET /api/config", `HTTP ${res.status}，有活跃 agent：${body}`);
  } else {
    verdict("FAIL", "GET /api/config", `HTTP ${res.status} ${body} — 既非 2xx 也非「无活跃 agent」404`);
  }
} catch (error) {
  verdict("FAIL", "GET /api/config", String(error?.message ?? error));
}
verdict("SKIP", "PATCH /api/admin/config", "只读探测不执行写操作（会污染用户 App 配置）；姊妹项目 8 键白名单与污染行为记录在 PROTOCOL.md，待人工确认");

// 4) 目录头行为：一次最小 agent.start（带 x-catpaw-directory 头，不带 params.directory）
const auth = readAuth();
const scratch = mkdtempSync(join(tmpdir(), "catpaw-app-probe-"));
const scratchBase = scratch.toLowerCase();
const before = new Set(listProjectDirs(auth?.uid || ""));
let turn = null;
try {
  turn = await runTurn(
    url,
    {
      content: [{ type: "text", text: "hi" }],
      permissionMode: "dontAsk",
      config: { model: 107 }, // LongCat-2.5 免费档
    },
    "目录头探测轮（x-catpaw-directory → scratch，无 params.directory）",
    { "x-catpaw-directory": encodeURIComponent(scratch) },
  );
  verdict("PASS", "最小 agent.start（目录头）", turn.reason.startsWith("agent_end") ? `完成：${turn.reason}` : `流已结束：${turn.reason}`);
} catch (error) {
  verdict("FAIL", "最小 agent.start（目录头）", String(error?.message ?? error));
}

// 读回工作目录：先试 agent.getDirectories（PROTOCOL.md RPC 表有列，形状未定），不行就看会话库差集
let gdHit = false;
let gdText = "不可用";
if (turn) {
  // 参数校验实测报「[conversationId] Invalid input: expected string, received undefined」——conversationId 是必参；
  // 其余形状未定，依次试。
  const gdAttempts = [];
  if (turn.conversationId) gdAttempts.push({ conversationId: turn.conversationId });
  gdAttempts.push({ workspacePath: scratch }, {});
  for (const params of gdAttempts) {
    try {
      const payload = await rpc(url, "agent.getDirectories", params, { timeoutMs: 15000 });
      const result = payload?.result ?? payload;
      const raw = JSON.stringify(result ?? payload);
      gdText = raw.slice(0, 400);
      // 路径在 JSON 串里反斜杠被转义（"C:\\Users\\…"），按 JSON 转义形态匹配，再按小写原文兜底
      const escaped = JSON.stringify(scratch).slice(1, -1);
      if (raw.includes(escaped) || raw.toLowerCase().includes(scratchBase) || raw.includes(encodeURIComponent(scratch))) { gdHit = true; break; }
      if (!payload?.error && result !== undefined && !Array.isArray(result)) break; // 拿到结果但没命中，不再换参重试
    } catch {
      // intentional: probe step failed; the report continues
      /* RPC 不存在或失败，换下一组参数 */
    }
  }
  const newDirs = listProjectDirs(auth?.uid || "").filter((d) => !before.has(d));
  // 条目形如 `<uid>/<编码目录>`：uid 是账号标识，头注释承诺「不输出 token/账号」，
  // 展示时剥掉首段（uid），只留编码目录名；匹配逻辑仍用原始 newDirs 不变。
  const newDirsShown = newDirs.map((d) => d.replace(/^[^/]+\//, ""));
  if (gdHit) {
    verdict("PASS", "x-catpaw-directory 头单独生效（未传 params.directory）", `getDirectories({conversationId}) 的 primaryDirectory/currentDirectory 落在 scratch：${gdText}`);
  } else if (newDirs.some((d) => d.toLowerCase().includes(scratchBase) || d.toLowerCase().includes(scratchBase.replace(/[^a-z0-9]/g, "")))) {
    verdict("PASS", "x-catpaw-directory 头单独生效（启发式）", `会话库新增目录名含 scratch 后缀：${newDirsShown.join(", ").slice(0, 200)}（getDirectories：${gdText}）`);
  } else if (newDirs.length > 0) {
    verdict("FAIL", "x-catpaw-directory 头被忽略，仍落默认", `新增会话库目录不含 scratch 后缀（${newDirsShown.join(", ").slice(0, 200)}），getDirectories：${gdText}`);
  } else {
    verdict("SKIP", "工作目录判定", `getDirectories 未含 scratch（${gdText}），会话库一级目录亦无变化——判定不出（编码未知或仅内存会话），待人工确认`);
  }
} else {
  verdict("SKIP", "工作目录判定", "agent.start 未成功，无法判定");
}

stopOurCli();

// 6) scratch 清理：目录判定之后 temp 目录不再使用，删掉；本轮回留在
//    ~/.meituan-catpaw/<uid>/projects/ 下的会话库条目（与 warmup 稳定会话同类）
//    是无害残留，不动。
try { rmSync(scratch, { recursive: true, force: true }); } catch {
  // intentional: leftover scratch files are harmless when the delete fails
}

// 5) 信封形态（PROTOCOL.md 已记载 adapter 双形态兼容，这里记录实测到的形态）
if (turn) {
  const e = turn.envelope;
  const shape = e.nestedFrame > 0 && e.flatFrame === 0 ? "新形态（frame.event 嵌套）"
    : e.flatFrame > 0 && e.nestedFrame === 0 ? "旧形态（字段在 frame 上）"
    : e.nestedFrame > 0 && e.flatFrame > 0 ? "两种形态混流" : "未观测到带 type 帧";
  console.log(`\n信封实测：${shape}（嵌套 ×${e.nestedFrame} / 扁平 ×${e.flatFrame}；业务字段在 event.data ×${e.fieldsInData} / 直接在 event ×${e.fieldsOnEvent}）——lib/adapter.mjs ~1833–1840 已按双形态兼容`);
}

// 总结
const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
for (const r of results) counts[r.status] += 1;
console.log("\n== 总结 ==");
console.log(`目标：${url}（${sourceLabel}）；${counts.PASS} PASS / ${counts.FAIL} FAIL / ${counts.SKIP} SKIP`);
console.log("未覆盖：PATCH /api/admin/config 写面（脚本刻意不写）；image_url 信封在 App 内置 server 是否仍收（姊妹项目未试，本探针只用 text 块，待确认）");
process.exit(counts.FAIL > 0 ? 1 : 0);
