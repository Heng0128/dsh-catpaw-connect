#!/usr/bin/env node
/**
 * 对照实验：maxTurns 对 CLI 内部循环的影响，并验证跨 agent.start 是否重置。
 * 用法: node scripts/_exp_maxturns.mjs [maxTurns|cfg:N] [xml|marker]
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homedir } from "node:os";

const arg = process.argv[2] ?? "";
const style = process.argv[3] ?? "xml";
const CLI =
  process.argv[4] ||
  "C:/Users/snowb/Desktop/work/dsh-catpaw-main/packages/cli-win32-x64/bin/catpaw-cli.exe";

const AUTH = JSON.parse(readFileSync(join(homedir(), ".meituan-catpaw", "auth.json"), "utf8"));
const token = AUTH?.auth?.accessToken;
if (!token) {
  console.error("no accessToken");
  process.exit(1);
}

const SEED_EXCLUDE = [
  "bash", "powershell", "read_file", "write", "edit", "grep", "glob_file_search",
  "list_dir", "multi_edit", "string_replace", "delete_file", "read_lints", "fetch_rules",
  "web_fetch", "web_search", "docs_search", "fetch_docs", "km_search", "todo_write",
  "get_goal", "create_goal", "update_goal", "task_stop",
];

const config = {
  baseURL: "https://ai.catpaw.meituan.com",
  cookie: `X-Passport-Token=${token}`,
  authTokens: { "x-passport-token": token },
  source: "CatX",
  mode: "CATX_APP",
  excludeTools: SEED_EXCLUDE,
};
let cfgMaxTurns = null;
if (arg.startsWith("cfg:")) cfgMaxTurns = Number(arg.slice(4));
else if (arg !== "") config.maxTurns = Number(arg);

const DIR = mkdtempSync(join(tmpdir(), "catpaw-maxturns-"));
let proc = null;
let url = null;

function startCli() {
  const env = { ...process.env, CATPAW_CONFIG_CONTENT: JSON.stringify(config) };
  return new Promise((resolve, reject) => {
    proc = spawn(CLI, ["server", "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"], env });
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error("CLI did not start in 60s")); }
    }, 60000);
    proc.stdout.on("data", (buf) => {
      const m = String(buf).match(/https?:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !settled) { settled = true; clearTimeout(timer); url = `http://127.0.0.1:${m[1]}`; resolve(url); }
    });
    proc.stderr.on("data", () => {});
    proc.on("error", (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
  });
}

async function rpc(method, params, { stream = false, timeoutMs = 60000 } = {}) {
  const body = { jsonrpc: "2.0", method, params, id: randomUUID() };
  if (stream) body.stream = true;
  const res = await fetch(`${url}/api`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!stream) return res.json().catch(async () => ({ raw: (await res.text()).slice(0, 300) }));
  return res;
}

const toolsJson = JSON.stringify([
  {
    name: "dsh_pwsh",
    description: "在 PowerShell 中执行一条命令并返回输出",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "要执行的 PowerShell 命令" } },
      required: ["command"],
    },
  },
]);
const example = [
  "本会话只提供 <tools> 里的工具，由宿主程序执行。",
  "需要调用工具时，严格输出下面这种 XML 形式，前后不要有任何额外文字：",
  "",
  "```longcat_tool_call",
  '<invoke name="dsh_pwsh">',
  '<parameter name="command">Get-Location</parameter>',
  "</invoke>",
  "```",
].join("\n");
const prompt = `<tools>\n${toolsJson}\n</tools>\n\n${example}\n\n任务：执行 Get-Location。`;

async function runTurn(label, extra) {
  const t0 = Date.now();
  const res = await rpc(
    "agent.start",
    {
      model: 107,
      content: [{ type: "text", text: prompt }],
      directory: DIR,
      permissionMode: "dontAsk",
      ...extra,
    },
    { stream: true, timeoutMs: 300000 },
  );
  if (!res.ok) {
    console.log(`[${label}] HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return null;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rounds = 0, validationErrors = 0, execStarts = 0, conversationId = null, reason = null;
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
      const ev = frame?.event && typeof frame.event === "object" ? frame.event : frame;
      const data = ev?.data && typeof ev.data === "object" && !Array.isArray(ev.data) ? ev.data : ev;
      if (typeof data?.conversationId === "string" && data.conversationId) conversationId = data.conversationId;
      if (ev?.type === "model_start") rounds += 1;
      if (ev?.type === "tool_validation_error") validationErrors += 1;
      if (ev?.type === "tool_execution_start") execStarts += 1;
      if (ev?.type === "agent_end") reason = data?.reason ?? null;
      if (!ev?.type && frame?.result?.status) reason = `result:${frame.result.status}`;
    }
  }
  console.log(
    `[${label}] ${Date.now() - t0}ms rounds=${rounds} validationErrors=${validationErrors} execStarts=${execStarts} reason=${reason} conversationId=${conversationId}`,
  );
  return conversationId;
}

console.log(`== arg=${arg || "(default)"} style=${style} ==`);
await startCli();
try {
  if (cfgMaxTurns !== null) {
    const r = await rpc("server.configure", { config: { maxTurns: cfgMaxTurns } }, { timeoutMs: 10000 });
    console.log("configure:", JSON.stringify(r).slice(0, 120));
  }
  const cid = await runTurn("turn1", {});
  if (cid) await runTurn("turn2(same conv)", { conversationId: cid });
} finally {
  try { proc?.kill(); } catch {
    // intentional: the process may already be gone; the probe is done either way
  }
}
