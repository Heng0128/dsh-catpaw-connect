#!/usr/bin/env node
/**
 * Probe the catpaw gateway/CLI error shapes for CONTEXT OVERFLOW (dev-only,
 * not packaged). Answers the question the bridge's failure classifier needs:
 * when the upstream context limit is truly exceeded, what does the wire say,
 * so the bridge can map it to the host's `CONTEXT_WINDOW_EXCEEDED` code and
 * let the host's overflow recovery (compact + retry) work for CatPaw.
 *
 * Three probes, all on the free model (LongCat-2.5, rate 0):
 *
 *   A. control        — context=204800, tiny prompt: the plumbing itself works
 *   B. context       — context=204800, ~950KB ASCII prompt (> 204800 tokens,
 *                      but the round body stays under the gateway's 1 MiB cap):
 *                      capture HTTP status, every SSE event type, the error
 *                      payloads (agent_error / model_error / result.error)
 *                      and the agent_end reason verbatim
 *   C. body-cap      — ~1.3MB ASCII prompt (body over 1 MiB): re-verify the
 *                      413 shape (status + body text)
 *
 * Usage: node scripts/probe-context-overflow.mjs [path-to-catpaw-cli]
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Two modes:
//   node scripts/probe-context-overflow.mjs            — spawn the App's CLI
//   node scripts/probe-context-overflow.mjs http://127.0.0.1:50320
//                                                        — target a RUNNING
//                                                          server (the bridge's
//                                                          own CLI or the App's).
//                                                          Use this when a second
//                                                          CLI instance fights
//                                                          the running one over
//                                                          the shared
//                                                          .catpaw\logs /
//                                                          catpaw-conversation-executions
//                                                          state (EPERM on the
//                                                          mutex open is that
//                                                          interference, not an
//                                                          overflow error).
const TARGET = process.argv[2] ?? "";
const CLI =
  !TARGET.startsWith("http")
    ? (TARGET ||
        join(homedir(), "AppData", "Local", "CatPaw", "resources", "app.asar.unpacked", "node_modules", "@catpaw", "agent-sdk", "bin", "catpaw-cli.exe"))
    : null;

const AUTH = readFileSync(join(homedir(), ".meituan-catpaw", "auth.json"), "utf8");
const token = JSON.parse(AUTH).auth.accessToken;
if (!token) {
  console.error("no accessToken in auth.json — sign in to 妙手 first");
  process.exit(1);
}

const WARM_DIR = mkdtempSync(join(tmpdir(), "catpaw-overflow-"));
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

const FREE_MODEL = 107; // LongCat-2.5, rate 0
const CONTEXT_MIN = "204800"; // the smallest context enum value every model offers

let url = null;
let proc = null;

function startCli(extraConfig = {}) {
  const env = { ...process.env, CATPAW_CONFIG_CONTENT: JSON.stringify({ ...config, ...extraConfig }) };
  return new Promise((resolve, reject) => {
    proc = spawn(CLI, ["server", "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"], env });
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error("CLI did not start in 60s")); } }, 60000);
    proc.stdout.on("data", (buf) => {
      const match = String(buf).match(/https?:\/\/127\.0\.0\.1:(\d+)/);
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

/** ~chars of repeated English sentences, roughly 4 chars per BPE token. */
function asciiText(chars) {
  const unit = "the quick brown fox jumps over the lazy dog. ";
  const full = unit.repeat(Math.floor(chars / unit.length));
  return full.slice(0, chars);
}

/**
 * Stream one agent.start to completion and return EVERYTHING that matters for
 * error classification: HTTP status, the SSE event-type sequence, the first
 * model chunks seen, and the verbatim error payloads.
 */
async function runTurn(params, label, { timeoutMs = 240000 } = {}) {
  const body = JSON.stringify({ jsonrpc: "2.0", method: "agent.start", params, id: randomUUID(), stream: true });
  const bytes = Buffer.byteLength(body, "utf8");
  const response = await fetch(`${url}/api`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const out = { label, requestBytes: bytes, httpStatus: response.status, eventSequence: [], errorPayloads: [], agentEndReason: null, textChars: 0 };
  if (!response.ok || !response.body) {
    out.errorPayloads.push({ http: response.status, body: (await response.text().catch(() => "")) .slice(0, 400) });
    console.log(`== ${label} ==`);
    console.log(`  request bytes: ${bytes}  →  HTTP ${response.status}`);
    for (const p of out.errorPayloads) console.log(`  body: ${p.body}`);
    return out;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const seenTypes = [];
  let terminated = false;
  while (!terminated) {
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
      const type = event?.type;
      if (type) seenTypes.push(type);
      if (type === "model_chunk") out.textChars += (typeof data?.content === "string" ? data.content.length : 0);
      if (type === "agent_error" || type === "model_error") {
        out.errorPayloads.push({ type, payload: JSON.stringify(data ?? event).slice(0, 600) });
        terminated = true;
      }
      if (type === "agent_end") {
        out.agentEndReason = data?.reason ?? null;
        terminated = true;
      }
      if (!type && frame?.result?.status) {
        out.agentEndReason = `result.status=${frame.result.status}${frame.result.error ? ` error=${String(frame.result.error).slice(0, 300)}` : ""}`;
        terminated = true;
      }
    }
  }
  await reader.cancel().catch(() => {});
  // Compact the sequence (a long run of model_chunks is one entry).
  const seq = [];
  for (const type of seenTypes) {
    if (seq.at(-1) === type) seq.push(`${type}×2`);
    else seq.push(type);
  }
  out.eventSequence = seq.join(" → ").slice(0, 500);
  console.log(`== ${label} ==`);
  console.log(`  request bytes: ${bytes}  →  HTTP ${response.status} (stream)`);
  console.log(`  events: ${out.eventSequence}`);
  console.log(`  model text chars: ${out.textChars}`);
  if (out.agentEndReason) console.log(`  agent_end: ${out.agentEndReason}`);
  for (const p of out.errorPayloads) console.log(`  error[${p.type ?? "http"}]: ${p.payload ?? p.body}`);
  return out;
}

if (TARGET.startsWith("http")) {
  url = TARGET;
  console.log(`== targeting running server ${url} (no spawn) ==`);
} else {
  console.log("== spawn CLI ==");
  await startCli({ excludeTools: EXCLUDE_ALL });
}
try {
  // A. control: same context param, tiny prompt — proves the plumbing.
  await runTurn(
    {
      content: [{ type: "text", text: "只回复「收到」两个字。" }],
      directory: WARM_DIR,
      permissionMode: "dontAsk",
      config: { model: FREE_MODEL },
      dynamicContext: { requestContext: { modelParams: { context: CONTEXT_MIN, thinking: { enabled: false } } } },
    },
    "A control (context=204800, tiny prompt)",
  );

  // B. backend context overflow: ~950KB of ASCII (≈ 230K+ tokens) under the
  //    1 MiB body cap → past the smallest selectable context window.
  await runTurn(
    {
      content: [{ type: "text", text: `${asciiText(950_000)}\n\n(End of reference material. Reply with the single word: done.)` }],
      directory: WARM_DIR,
      permissionMode: "dontAsk",
      config: { model: FREE_MODEL },
      dynamicContext: { requestContext: { modelParams: { context: CONTEXT_MIN, thinking: { enabled: false } } } },
    },
    "B context overflow (context=204800, ~950KB prompt)",
  );

  // B2. CJK overflow attempt: ~300K CJK characters (≈ 300K+ tokens) against
  //      context=204800, ~900KB UTF-8 body (under the 1 MiB cap). If the
  //      backend still completes, truncation is its universal overflow
  //      behaviour and no provider-confirmed overflow error exists to map.
  const cjkUnit = "上下文压缩探针段落：宿主会话在长任务里反复改写历史，桥接以增量续接守住基线。";
  const cjkText = cjkUnit.repeat(Math.floor(300_000 / cjkUnit.length)).slice(0, 300_000);
  await runTurn(
    {
      content: [{ type: "text", text: `${cjkText}\n\n（参考资料结束。只回复两个字：完成。）` }],
      directory: WARM_DIR,
      permissionMode: "dontAsk",
      config: { model: FREE_MODEL },
      dynamicContext: { requestContext: { modelParams: { context: CONTEXT_MIN, thinking: { enabled: false } } } },
    },
    "B2 context overflow CJK (context=204800, ~300K CJK chars)",
  );

  // C. gateway body cap: ~1.3MB prompt → 413 expected.
  await runTurn(
    {
      content: [{ type: "text", text: asciiText(1_300_000) }],
      directory: WARM_DIR,
      permissionMode: "dontAsk",
      config: { model: FREE_MODEL },
      dynamicContext: { requestContext: { modelParams: { context: CONTEXT_MIN, thinking: { enabled: false } } } },
    },
    "C body cap (~1.3MB prompt, 413 expected)",
    { timeoutMs: 60000 },
  );
} finally {
  stopCli();
}
console.log("\nprobe finished — map the shapes above into lib/adapter/failure.mjs");
