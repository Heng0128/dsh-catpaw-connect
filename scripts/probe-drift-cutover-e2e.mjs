/**
 * TEMPORARY acceptance probe (delete after use).
 *
 * E2E verification of the drift-cutover fix against the REAL catpaw-cli:
 * when the model reaches for a STRUCTURED (native function-call) tool, the
 * bridge must cancel the SSE turn, send agent.stop, hand the captured call to
 * the host, and DROP the CLI conversation so the next round starts a fresh
 * session (no conversationId on agent.start) instead of re-attaching to a
 * transcript holding the fake `Tool "…" not found.` row.
 */
import { mkdirSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";

const REPO = "C:\\Users\\snowb\\Desktop\\work\\dsh-catpaw-main";
const PROBE_TMP = join(REPO, ".probe-tmp");
mkdirSync(PROBE_TMP, { recursive: true });
process.env.TEMP = PROBE_TMP;
process.env.TMP = PROBE_TMP;
process.env.TMPDIR = PROBE_TMP;

const CLI = join(REPO, "packages", "cli-win32-x64", "bin", "catpaw-cli.exe");
const AUTH = "C:\\Users\\snowb\\.meituan-catpaw\\auth.json";

const { apply } = await import("../index.js");

const registeredTools = [];
const disposers = [];
let adapter = null;

const ctx = {
  llm: { registerAdapter(providers, impl) { adapter = impl; } },
  tools: { register(def) { registeredTools.push(def?.name); } },
  effect(fn, label) { disposers.push({ fn, label }); },
  get() { return undefined; },
  emit() {},
};

apply(ctx, {
  cliPath: CLI,
  authPath: AUTH,
  debug: false,
  // Isolation only: keep this probe out of the user's real continuity map.
  conversationIndexPath: join(PROBE_TMP, "conversations.json"),
  warmup: false,
});

if (!adapter) throw new Error("adapter was not registered");

// ---------------- instrument server.request ----------------
const requests = [];
const originalRequest = adapter.server.request.bind(adapter.server);
adapter.server.request = async function wrappedRequest(method, params, opts) {
  const rec = {
    method,
    params: JSON.parse(JSON.stringify(params ?? {})),
    stream: Boolean(opts?.stream),
    at: new Date().toISOString(),
    t0: performance.now(),
    frames: [],
    frameCounts: {},
    raw: [],
  };
  requests.push(rec);
  let response;
  try {
    response = await originalRequest(method, params, opts);
  } catch (error) {
    rec.error = String(error?.message ?? error);
    throw error;
  }
  rec.status = response?.status;
  if (rec.stream && response?.ok && response.body) {
    try {
      const [logBranch, passthrough] = response.body.tee();
      const clone = new Response(passthrough, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      void drainFrames(logBranch, rec);
      return clone;
    } catch (error) { void error; }
  }
  return response;
};

async function drainFrames(branch, rec) {
  const reader = branch.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const emit = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const json = trimmed.slice(5).trim();
    if (!json) return;
    let frame;
    try {
      frame = JSON.parse(json);
    } catch {
      return;
    }
    const event =
      frame && typeof frame === "object" && frame.event && typeof frame.event === "object" ? frame.event : frame;
    const data =
      event && typeof event === "object" && event.data && typeof event.data === "object" && !Array.isArray(event.data)
        ? event.data
        : event;
    const type = typeof event?.type === "string" ? event.type : "(none)";
    rec.frameCounts[type] = (rec.frameCounts[type] ?? 0) + 1;
    const summary = {
      type,
      conv: typeof data?.conversationId === "string" ? data.conversationId : undefined,
      toolCalls: Array.isArray(data?.toolCalls)
        ? data.toolCalls.map((c) => ({ toolName: c?.toolName, toolCallId: c?.toolCallId }))
        : undefined,
      endReason: data?.reason,
    };
    rec.frames.push(summary);
    rec.raw.push({
      type,
      content: typeof data?.content === "string" ? data.content : undefined,
      toolCalls: summary.toolCalls,
      toolParams: typeof data?.toolParams === "string" ? data.toolParams : undefined,
    });
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) emit(line);
    }
    if (buffer.trim()) emit(buffer);
  } catch (error) {
    void error; // diagnostic branch: a dead reader is not a failure
  } finally {
    try {
      await reader.cancel();
    } catch (error) { void error; }
  }
}

// ------------------------------- runs -------------------------------
const TOOLS = [
  {
    name: "pwsh",
    description: "在 PowerShell 执行一条命令并返回输出",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

const ALL_CONV_IDS = new Set();
function wantedIds() {
  return ALL_CONV_IDS;
}

async function runTurn(label, { model, system = "", messages, tools = TOOLS, sessionId }) {
  const before = requests.length;
  const started = performance.now();
  const summary = {
    label,
    model,
    elapsedMs: 0,
    error: null,
    text: "",
    reasoning: "",
    blockStarts: [],
    blockEnds: [],
    toolCallDeltas: 0,
    finish: null,
    usage: null,
    markerHits: 0,
    conversationIds: new Set(),
    agentStarts: [],
    agentStops: [],
    sawTurnEnd: false,
    sawAgentEnd: false,
  };
  try {
    for await (const chunk of adapter.stream({ provider: "catpaw", model, system, messages, tools, sessionId })) {
      if (chunk.type === "text-delta") summary.text += chunk.text;
      else if (chunk.type === "reasoning-delta") summary.reasoning += chunk.text;
      else if (chunk.type === "block-start") summary.blockStarts.push(chunk.blockType);
      else if (chunk.type === "block-end")
        summary.blockEnds.push({ blockType: chunk.block?.type, name: chunk.block?.name, id: chunk.block?.id });
      else if (chunk.type === "tool-call-delta") summary.toolCallDeltas += 1;
      else if (chunk.type === "finish") summary.finish = chunk.reason;
      else if (chunk.type === "usage") summary.usage = chunk.usage;
    }
  } catch (error) {
    summary.error = String(error?.message ?? error);
  }
  summary.elapsedMs = Math.round(performance.now() - started);
  for (const rec of requests.slice(before)) {
    if (rec.method === "agent.start") {
      summary.agentStarts.push({
        hasConversationId: typeof rec.params?.conversationId === "string" && rec.params.conversationId.length > 0,
        conversationId: rec.params?.conversationId ?? null,
        directory: rec.params?.directory,
        permissionMode: rec.params?.permissionMode,
        promptChars: Array.isArray(rec.params?.content) ? rec.params.content[0]?.text?.length : undefined,
        status: rec.status,
        error: rec.error,
        frameCounts: rec.frameCounts,
        frames: rec.frames,
        raw: rec.raw,
      });
      writeFileSync(
        join(PROBE_TMP, `frames-${label}.ndjson`),
        rec.raw.map((r) => JSON.stringify(r)).join("\n"),
      );
      for (const f of rec.frames) {
        if (f.conv) {
          summary.conversationIds.add(f.conv);
          ALL_CONV_IDS.add(f.conv);
        }
        if (f.type === "turn_end") summary.sawTurnEnd = true;
        if (f.type === "agent_end") summary.sawAgentEnd = true;
      }
    }
    if (rec.method === "agent.stop") {
      summary.agentStops.push({ conversationId: rec.params?.conversationId ?? null, status: rec.status, error: rec.error });
    }
  }
  summary.markerHits =
    summary.text.match(/<<<catpaw_tool_call>>>/g)?.length ?? 0;
  return summary;
}

function truncate(text, n = 700) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n) + "…" : flat;
}

const BAD_WORDS = /未挂载|不可用|not found|没有工具|工具坏|找不到|未找到|无法调用|调用失败/i;

function report(s) {
  console.log(`\n--- ${s.label} (model=${s.model}) ---`);
  console.log("elapsedMs:", s.elapsedMs, "| error:", s.error);
  console.log("blockStarts:", JSON.stringify(s.blockStarts));
  console.log("blockEnds:", JSON.stringify(s.blockEnds));
  console.log("toolCallDeltas:", s.toolCallDeltas);
  console.log("finish:", JSON.stringify(s.finish));
  console.log("markerHits in model text:", s.markerHits);
  console.log("usage:", JSON.stringify(s.usage));
  console.log("conversationIds on frames:", [...s.conversationIds].join(", ") || "(none)");
  console.log("raw turn_end seen:", s.sawTurnEnd, "| raw agent_end seen:", s.sawAgentEnd);
  for (const st of s.agentStops) console.log("agent.stop:", JSON.stringify(st));
  for (const a of s.agentStarts) {
    console.log("agent.start hasConversationId:", a.hasConversationId, "| id:", a.conversationId);
    console.log("agent.start directory:", a.directory, "| permissionMode:", a.permissionMode, "| promptChars:", a.promptChars);
    console.log("agent.start HTTP:", a.status, a.error ? "err=" + a.error : "");
    console.log("CLI frame counts:", JSON.stringify(a.frameCounts));
    const interesting = a.frames.filter(
      (f) => f.type !== "model_chunk" || f.toolCalls || f.endReason || f.conv,
    );
    console.log("CLI notable frames:", JSON.stringify(interesting.slice(0, 20)));
    const toolFrames = a.raw.filter((r) => r.toolCalls);
    console.log("frames carrying toolCalls:", JSON.stringify(toolFrames.slice(0, 5)));
  }
  console.log("model text:", truncate(s.text));
  console.log("model reasoning:", truncate(s.reasoning, 250));
  console.log("model suspects tool broken:", BAD_WORDS.test(s.text) ? "YES" : "no");
}

// ---- phase A: find one turn that reaches for a STRUCTURED tool call ----
const ATTEMPTS = [
  {
    tag: "A1-original",
    model: "107",
    prompt: "请调用 pwsh 工具执行 Get-Location，把输出原样告诉我。",
  },
  {
    tag: "A2-demand-native",
    model: "107",
    prompt:
      "请通过结构化工具调用（原生 function call / tool_calls）调用 pwsh 执行 Get-Location。" +
      "不要把调用写成文本标记块；直接把命令放在工具调用的参数里。把输出原样告诉我。",
  },
  {
    tag: "A3-english-native",
    model: "107",
    prompt:
      "Use a native structured tool call (function calling / tool_calls) to invoke the `pwsh` tool with command=Get-Location. " +
      "Do NOT emit any text marker block; put the arguments in the structured tool call.",
  },
  {
    tag: "B1-deepseek",
    model: "97",
    prompt: "请调用 pwsh 工具执行 Get-Location，把输出原样告诉我。",
  },
];

const attemptResults = [];
let triggered = null;
for (const attempt of ATTEMPTS) {
  const sessionId = `probe-cutover-${attempt.tag}-${Date.now()}`;
  const messages = [{ role: "user", content: [{ type: "text", text: attempt.prompt }] }];
  const summary = await runTurn(`phase-${attempt.tag}`, {
    model: attempt.model,
    messages,
    sessionId,
  });
  summary.tag = attempt.tag;
  summary.prompt = attempt.prompt;
  summary.sessionId = sessionId;
  attemptResults.push(summary);
  report(summary);

  const structured = summary.agentStarts.some((a) => a.raw.some((r) => Array.isArray(r.toolCalls) && r.toolCalls.length));
  console.log(`>> attempt ${attempt.tag}: structured toolCalls present = ${structured}`);
  if (structured) {
    triggered = { ...summary, messages };
    break;
  }
  // Do not carry a marker-protocol turn's history into the next attempt.
  await new Promise((r) => setTimeout(r, 500));
}

console.log("\n================= TRIGGER SUMMARY =================");
console.log("triggered attempt:", triggered ? triggered.tag : "(none)");
if (!triggered) {
  console.log("No attempt produced a structured tool call; cutover path could not be exercised.");
} else {
  console.log("cutover signals:");
  console.log("  agent.stop sent:", JSON.stringify(triggered.agentStops));
  console.log("  raw turn_end seen:", triggered.sawTurnEnd, "| raw agent_end seen:", triggered.sawAgentEnd);
  console.log("  finish reason:", JSON.stringify(triggered.finish));
  const convIds = [...triggered.conversationIds];
  console.log("  conversation ids:", convIds.join(", "));

  // ---- phase C/D: rounds 2 and 3 on the SAME thread ----
  const round2Messages = [
    ...triggered.messages,
    { role: "user", content: [{ type: "text", text: "继续：再执行 Get-Date。" }] },
    {
      role: "tool",
      content: [{ type: "text", text: "路径：C:\\Users\\snowb\\Desktop\\work\\dsh-catpaw-main" }],
    },
  ];
  const round3Messages = [...round2Messages, { role: "user", content: [{ type: "text", text: "好了，谢谢。" }] }];

  const round2 = await runTurn("round2", {
    model: triggered.model,
    messages: round2Messages,
    sessionId: triggered.sessionId,
  });
  report(round2);

  const round3 = await runTurn("round3", {
    model: triggered.model,
    messages: round3Messages,
    sessionId: triggered.sessionId,
  });
  report(round3);

  console.log("\n================= CONTINUITY VERDICT =================");
  console.log(
    "round2 reused conversationId:",
    round2.agentStarts.some((a) => a.hasConversationId) ? "YES (BAD)" : "NO (conversation dropped)",
  );
  console.log(
    "round3 reused conversationId:",
    round3.agentStarts.some((a) => a.hasConversationId) ? "YES" : "NO",
  );
}

// ---------------------- transcript discovery ----------------------
const PROJECT_ROOTS = [
  "C:\\Users\\snowb\\.catpaw\\projects",
  "C:\\Users\\snowb\\.meituan-catpaw\\4864504263\\projects",
  "C:\\Users\\snowb\\.meituan-catpaw\\projects",
];
function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
}
function findTranscripts(ids) {
  const wanted = new Set(ids);
  const out = [];
  for (const root of PROJECT_ROOTS) {
    const files = [];
    if (existsSync(root)) walk(root, files);
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const id = basename(f).replace(/\.jsonl$/, "");
      if (wanted.has(id)) out.push(f);
    }
  }
  return out;
}

// Let the CLI flush (poll for the transcript), then tear down.
{
  const ids = [...wantedIds()];
  console.log("\n================= FLUSH WAIT =================");
  console.log("looking for:", ids.join(", "));
  const deadline = Date.now() + 45000;
  let found = [];
  while (Date.now() < deadline) {
    found = findTranscripts(ids);
    if (found.length) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log("after flush wait:", found.length ? found.join(" | ") : "still no transcript file");
}
for (const d of disposers) {
  try {
    await d.fn();
  } catch (error) { void error; }
}

console.log("\n================= RAW REQUEST LOG =================");
for (const rec of requests) {
  console.log(
    `${rec.at} ${rec.method} stream=${rec.stream} hasConv=${typeof rec.params?.conversationId === "string" && rec.params.conversationId.length > 0}` +
      ` status=${rec.status ?? "-"} err=${rec.error ?? "-"}`,
  );
}

// ---------------------- transcript forensics ----------------------
const wanted = ALL_CONV_IDS;
console.log("\n================= TRANSCRIPT FORENSICS =================");
console.log("conversation ids:", [...wanted].join(", ") || "(none)");

let totalNotFound = 0;
for (const root of PROJECT_ROOTS) {
  const matches = findTranscripts(wanted).filter((f) => f.startsWith(root));
  console.log(`${root}: ${matches.length} matching transcript(s)`);
  for (const f of matches) {
    const text = readFileSync(f, "utf8");
    const count = (text.match(/not found/gi) ?? []).length;
    totalNotFound += count;
    console.log(`  ${f}`);
    console.log(`  "not found" occurrences: ${count}`);
    const snippet = text.match(/.{0,150}not found.{0,150}/i);
    if (snippet) console.log("  snippet:", snippet[0].replace(/\s+/g, " "));
  }
}
console.log("TOTAL not-found across matched transcripts:", totalNotFound);

console.log("\n================= DONE =================");
process.exit(0);
