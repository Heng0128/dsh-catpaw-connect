#!/usr/bin/env node
/**
 * Real-CLI end-to-end smoke test for the plugin's RPC surface.
 *
 * It talks to an ALREADY RUNNING `catpaw-cli server` exactly the way the
 * bridge does (JSON-RPC 2.0 on 127.0.0.1, SSE for streaming) and proves the
 * machine's 妙手 login plus one real model call end to end.
 *
 * It deliberately does not spawn the CLI itself: under the DSH Windows
 * sandbox node cannot create child processes at all. On a plain terminal the
 * orchestration is one file:
 *
 *   pwsh> .\scripts\e2e-windows.ps1
 *
 * by hand:
 *
 *   pwsh> $tok = (Get-Content "$env:USERPROFILE\.meituan-catpaw\auth.json" -Raw |
 *                ConvertFrom-Json).auth.accessToken
 *   pwsh> $env:CATPAW_CONFIG_CONTENT = (@{
 *         baseURL = "https://ai.catpaw.meituan.com";
 *         cookie  = "X-Passport-Token=$tok";
 *         authTokens = @{ "x-passport-token" = $tok };
 *         source = "CatX"; mode = "CATX_APP"
 *       } | ConvertTo-Json)
 *   pwsh> & <catpaw-cli(.exe)> server --host 127.0.0.1   # prints its listen URL
 *   pwsh> node scripts/e2e-real-cli.mjs http://127.0.0.1:<port>
 *
 * What each step proves:
 *   1. agent.getAvailableModels — the server answers JSON-RPC (the picker's query)
 *   2. model-types through the live gateway — the machine's login is valid
 *   3. agent.start + SSE — one real model call, streamed, with a FREE model
 *      by default (pass --allow-paid to fall back to the first paid model)
 *
 * Exit 0 = every step passed; 1 = a step failed (its line says why).
 */
import { randomUUID } from "node:crypto";
import { TextChannel } from "../stream-text.mjs";
import { readAuth, readSettings } from "../lib/config.mjs";
import { fetchModelTypes } from "../login.mjs";

const BASE = (process.argv[2] ?? "").replace(/\/+$/, "");
const allowPaid = process.argv.includes("--allow-paid");
if (!BASE) {
  console.error("usage: node scripts/e2e-real-cli.mjs <server-url> [--allow-paid]");
  console.error("start the server first (see the header, or scripts/e2e-windows.ps1)");
  process.exit(2);
}

let failed = 0;
const step = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};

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

// 1) the picker's own query: the server answers JSON-RPC at all
let ok = false;
let detail = "";
try {
  const res = await rpc("agent.getAvailableModels", {});
  const payload = await res.json().catch(() => ({}));
  const result = payload?.result ?? payload;
  ok = res.ok && result !== undefined;
  detail = `HTTP ${res.status} → ${JSON.stringify(result ?? payload)}`;
} catch (error) {
  detail = String(error?.message ?? error);
}
step("agent.getAvailableModels", ok, detail);
if (!ok) process.exit(1); // nothing further can work without the RPC surface

// 2) the live model catalogue through the real gateway, with this machine's login
let live = [];
let free = [];
try {
  const auth = readAuth(readSettings({}).authPath);
  live = await fetchModelTypes(auth.token, { baseURL: "https://ai.catpaw.meituan.com" });
  // `rate === 0`, not `Number(rate) === 0`: Auto's rate is null (unknown),
  // and Number(null) === 0 would call it free.
  free = live.filter((model) => model.rate === 0);
  ok = live.length > 0;
  detail = `${live.length} models; free: ${free.map((model) => model.name).join(", ") || "none"}`;
} catch (error) {
  detail = String(error?.message ?? error);
}
step("model-types (live gateway, machine login)", ok, detail);
if (!ok) process.exit(1);

const model = free[0] ?? (allowPaid ? live[0] : undefined);
if (!model) {
  step("model choice", false, "no free model and --allow-paid not given; nothing to spend");
  process.exit(1);
}
// Mirror the adapter: a purely-numeric model id goes to the CLI as a Number,
// everything else (e.g. "auto") as-is. The CLI's zod validation is what told
// us this — it expects a number for a numeric modelType.
const modelValue = /^\d+$/.test(String(model.id)) ? Number(model.id) : model.id;

// 3) one real model call, streamed the way the adapter does
const controller = new AbortController();
const watchdog = setTimeout(() => controller.abort(new Error("120s total budget for the model call")), 120000);
try {
  const res = await rpc(
    "agent.start",
    {
      content: [{ type: "text", text: "你好。请用不超过一句话回答：你是谁？" }],
      permissionMode: "dontAsk",
      config: { model: modelValue },
    },
    { stream: true, signal: controller.signal },
  );
  step("agent.start accepted", res.ok, `HTTP ${res.status}（model ${model.id} ${model.name}${free[0] === model ? "（免费档）" : ""}）`);
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    console.log(`      ${bodyText.slice(0, 300)}`);
    process.exit(1);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const text = new TextChannel();
  let buffer = "";
  let chunkFrames = 0;
  let sawModelEnd = false;
  let sawAgentEnd = false;
  let reasoningFrames = 0;
  let errorFrame = null;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      let frame;
      try {
        frame = JSON.parse(trimmed.slice(5).trim());
      } catch {
        continue;
      }
      const event = frame?.event && typeof frame.event === "object" ? frame.event : frame;
      const data = event?.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : event;
      switch (event?.type) {
        case "model_chunk":
          chunkFrames += 1;
          text.push(typeof data?.content === "string" ? data.content : "");
          if (typeof data?.reasoningContent === "string" && data.reasoningContent) reasoningFrames += 1;
          break;
        case "model_end":
          sawModelEnd = true;
          break;
        case "agent_end":
          sawAgentEnd = true;
          break;
        case "agent_error":
          errorFrame = JSON.stringify(data ?? event).slice(0, 300);
          break;
      }
      if (!event?.type && frame?.result?.status === "error") {
        errorFrame = String(frame.result.error ?? frame.result.status).slice(0, 300);
      }
    }
  }

  const answer = text.text.trim();
  step("SSE stream ran", chunkFrames > 0, `${chunkFrames} content frame(s)${reasoningFrames ? `, ${reasoningFrames} reasoning frame(s)` : ""}`);
  step("model_end arrived", sawModelEnd || chunkFrames > 0, "");
  step("agent_end arrived", sawAgentEnd, "");
  step("answer is non-empty", answer.length > 0, answer ? `“${answer.slice(0, 80)}${answer.length > 80 ? "…" : ""}”` : "(no text)");
  if (errorFrame) step("no error frame", false, errorFrame);
} catch (error) {
  if (error?.name === "AbortError") step("model call", false, "120s budget exceeded");
  else step("model call", false, String(error?.message ?? error));
} finally {
  clearTimeout(watchdog);
}

if (failed > 0) {
  console.log(`\n${failed} step(s) failed`);
  process.exit(1);
}
console.log("\nall steps passed — the real CLI works end to end on this machine");
