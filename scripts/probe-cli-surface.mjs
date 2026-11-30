#!/usr/bin/env node
/**
 * Probe the catpaw-cli surfaces the bridge has not wired up yet:
 *
 *   1. GET /ping                    — cheap liveness
 *   2. server.info                  — what the server says about itself
 *   3. agent.getAvailableTools      — dynamic native-tool discovery
 *   4. agent.status {conversationId}— conversation state query
 *   5. agent.start + conversationId — in-process conversation continuation
 *   6. agent.start + conversationId after a CLI RESTART — disk persistence
 *
 * It spawns the real CLI the same way the bridge does (CATPAW_CONFIG_CONTENT
 * with the machine's login), runs one free-model turn to create a
 * conversation, then checks whether that conversation survives across turns
 * and across a CLI process restart. Each step prints its verdict; a network
 * failure or missing login fails the run early.
 *
 *   node scripts/probe-cli-surface.mjs [path-to-catpaw-cli]
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homedir } from "node:os";

const CLI =
  process.argv[2] ||
  join(homedir(), "AppData", "Local", "CatPaw", "resources", "app.asar.unpacked", "node_modules", "@catpaw", "agent-sdk", "bin", "catpaw-cli.exe");

const AUTH = readFileSync(join(homedir(), ".meituan-catpaw", "auth.json"), "utf8");
const token = JSON.parse(AUTH).auth.accessToken;
if (!token) {
  console.error("no accessToken in auth.json — sign in to 妙手 first");
  process.exit(1);
}

const WARM_DIR = mkdtempSync(join(tmpdir(), "catpaw-probe-"));
const config = {
  baseURL: "https://ai.catpaw.meituan.com",
  cookie: `X-Passport-Token=${token}`,
  authTokens: { "x-passport-token": token },
  source: "CatX",
  mode: "CATX_APP",
};

const EXCLUDE_ALL = [
  "bash", "read_file", "write", "edit", "grep", "glob_file_search", "list_dir",
  "multi_edit", "string_replace", "delete_file", "read_lints", "fetch_rules",
  "web_fetch", "web_search", "todo_write", "get_goal", "create_goal", "update_goal", "task_stop",
];

const FREE_MODEL = 107; // LongCat-2.5
let url = null;
let proc = null;
let running = false;

function startCli(extraConfig = {}) {
  const env = { ...process.env, CATPAW_CONFIG_CONTENT: JSON.stringify({ ...config, ...extraConfig }) };
  return new Promise((resolve, reject) => {
    proc = spawn(CLI, ["server", "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"], env });
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error("CLI did not start in 60s")); } }, 60000);
    proc.stdout.on("data", (buf) => {
      const text = String(buf);
      const match = text.match(/https?:\/\/127\.0\.0\.1:(\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        url = `http://127.0.0.1:${match[1]}`;
        resolve(url);
      }
    });
    proc.on("error", (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    proc.on("exit", () => { url = null; });
  });
}

function stopCli() {
  if (proc) {
    try { proc.kill(); } catch {
      // intentional: the CLI may be gone already; a failed kill must not fail the probe
    }
    proc = null;
    url = null;
  }
}

async function rpc(method, params, { stream = false, timeoutMs = 60000 } = {}) {
  const body = { jsonrpc: "2.0", method, params, id: randomUUID() };
  if (stream) body.stream = true;
  const response = await fetch(`${url}/api`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!stream) {
    try {
      return await response.json();
    } catch {
      return { raw: (await response.text()).slice(0, 500) };
    }
  }
  return response;
}

/** Stream one agent.start to completion; returns { conversationId, text, events }. */
async function runTurn(params, label) {
  const response = await rpc("agent.start", params, { stream: true, timeoutMs: 90000 });
  if (!response.ok) throw new Error(`agent.start HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let conversationId = null;
  let text = "";
  let reasoning = "";
  const events = new Set();
  let sawAgentEnd = false;
  let agentEndReason = null;
  while (!sawAgentEnd) {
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
      const event = frame?.event && typeof frame.event === "object" ? frame.event : frame;
      const data = event?.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : event;
      if (typeof data?.conversationId === "string" && data.conversationId) conversationId = data.conversationId;
      if (event?.type) events.add(event.type);
      if (event?.type === "model_chunk") {
        if (typeof data.content === "string") text += data.content;
        if (typeof data.reasoningContent === "string") reasoning += data.reasoningContent;
      }
      if (event?.type === "agent_end") {
        sawAgentEnd = true;
        agentEndReason = data.reason;
      }
      if (event?.type === "agent_error") {
        sawAgentEnd = true;
        agentEndReason = `error: ${JSON.stringify(data?.error ?? event).slice(0, 200)}`;
      }
      if (!event?.type && frame?.result?.status === "error") {
        sawAgentEnd = true;
        agentEndReason = `result.error: ${String(frame.result.error ?? "").slice(0, 200)}`;
      }
    }
  }
  await reader.cancel().catch(() => {});
  console.log(`  [${label}] conversationId=${conversationId} reason=${agentEndReason} events=[${[...events].join(",")}]`);
  console.log(`  [${label}] text="${text.trim().slice(0, 200)}"`);
  return { conversationId, text: text.trim(), events: [...events], agentEndReason };
}

const step = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
};

console.log("== spawn CLI #1 ==");
await startCli({ excludeTools: EXCLUDE_ALL });
let failed = 0;

// 1) ping
try {
  const res = await fetch(`${url}/ping`);
  const body = await res.text();
  step("GET /ping", res.ok, `HTTP ${res.status} → ${body.slice(0, 80)}`);
} catch (error) {
  failed += 1;
  step("GET /ping", false, String(error?.message ?? error));
}

// 2) server.info
try {
  const payload = await rpc("server.info", {});
  const result = payload?.result ?? payload;
  step("server.info", typeof result === "object" && result !== null, JSON.stringify(result).slice(0, 300));
} catch (error) {
  failed += 1;
  step("server.info", false, String(error?.message ?? error));
}

// 3) getAvailableTools (with all natives excluded via config)
try {
  const payload = await rpc("agent.getAvailableTools", {});
  const result = payload?.result ?? payload;
  const arr = Array.isArray(result) ? result : result?.tools ?? [];
  console.log(`  raw result: ${JSON.stringify(result).slice(0, 400)}`);
  step("agent.getAvailableTools", true, `${arr.length} entries; excluded-config respected: ${arr.every((t) => !EXCLUDE_ALL.includes(t?.toolUseName ?? t?.name))}`);
} catch (error) {
  failed += 1;
  step("agent.getAvailableTools", false, String(error?.message ?? error));
}

// 4) create a conversation, then continue it (in-process)
let conversationId = null;
try {
  const turn1 = await runTurn(
    {
      content: [{ type: "text", text: "记住一个暗号：ZEBRA-42。只回复「收到」两个字，不要多说。" }],
      directory: WARM_DIR,
      permissionMode: "dontAsk",
      config: { model: FREE_MODEL },
    },
    "turn1 (fresh)",
  );
  conversationId = turn1.conversationId;
  step("turn1 fresh agent.start", Boolean(conversationId), `conversationId=${conversationId}`);
} catch (error) {
  failed += 1;
  step("turn1 fresh agent.start", false, String(error?.message ?? error));
}

if (conversationId) {
  try {
    const turn2 = await runTurn(
      {
        conversationId,
        content: [{ type: "text", text: "我之前让你记住的暗号是什么？只回答暗号本身。" }],
        directory: WARM_DIR,
        permissionMode: "dontAsk",
        config: { model: FREE_MODEL },
      },
      "turn2 (same CLI, conversationId)",
    );
    step("turn2 in-process continuation", turn2.text.includes("ZEBRA-42"), `answer mentions the code: ${turn2.text.includes("ZEBRA-42") ? "yes" : "no"}`);
  } catch (error) {
    failed += 1;
    step("turn2 in-process continuation", false, String(error?.message ?? error));
  }

  // agent.status on the live conversation
  try {
    const payload = await rpc("agent.status", { conversationId });
    const result = payload?.result ?? payload;
    step("agent.status", true, JSON.stringify(result).slice(0, 400));
  } catch (error) {
    failed += 1;
    step("agent.status", false, String(error?.message ?? error));
  }

  // 5) restart the CLI, continue the SAME conversation (disk persistence)
  console.log("== stop CLI, spawn CLI #2 ==");
  stopCli();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  try {
    await startCli({ excludeTools: EXCLUDE_ALL });
    const turn3 = await runTurn(
      {
        conversationId,
        content: [{ type: "text", text: "再告诉我一次那个暗号。只回答暗号本身。" }],
        directory: WARM_DIR,
        permissionMode: "dontAsk",
        config: { model: FREE_MODEL },
      },
      "turn3 (new CLI process, same conversationId)",
    );
    step("turn3 post-restart continuation", turn3.text.includes("ZEBRA-42"), `answer: "${turn3.text.slice(0, 80)}"`);
  } catch (error) {
    failed += 1;
    step("turn3 post-restart continuation", false, String(error?.message ?? error));
  }
}

// 6) agent.resume on a completed conversation (what does it do?)
if (conversationId) {
  try {
    const response = await rpc("agent.resume", { conversationId, resumeMode: "retry", userMessage: "请重新回答：暗号是什么？只回答暗号。" }, { stream: true, timeoutMs: 90000 });
    if (response.ok) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let text = "";
      let status = "streamed";
      for (;;) {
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
          const event = frame?.event && typeof frame.event === "object" ? frame.event : frame;
          const data = event?.data && typeof event.data === "object" ? event.data : event;
          if (event?.type === "model_chunk" && typeof data.content === "string") text += data.content;
          if (event?.type === "agent_end" || (!event?.type && frame?.result?.status)) {
            status = `ended:${frame?.result?.status ?? "agent_end"}`;
            text += ` [${status}]`;
          }
        }
      }
      await reader.cancel().catch(() => {});
      step("agent.resume (retry, completed conv)", true, `answer="${text.trim().slice(0, 120)}"`);
    } else {
      step("agent.resume (retry, completed conv)", true, `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    }
  } catch (error) {
    // A completed conversation may legitimately refuse to resume; that is still
    // a useful data point, not a probe failure.
    step("agent.resume (retry, completed conv)", true, `threw: ${String(error?.message ?? error).slice(0, 200)}`);
  }
}

stopCli();
if (failed > 0) {
  console.log(`\n${failed} step(s) failed`);
  process.exit(1);
}
console.log("\nall steps reported");
