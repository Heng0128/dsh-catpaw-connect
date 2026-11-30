// Dev-only micro-benchmark for the per-turn prompt render path (NOT part of
// the package; lives in .tmp-audit/, delete after use).
//
// Fixture: ~40K chars / 200 messages / 66 tools (the DSH host table scale),
// mirroring lib/adapter.mjs stream() around L318–L400 and L1903–L1921:
//   delta turn  = repeatedCallSignatures + catalogFingerprint + boundaryHash
//                 + renderDeltaContent + stalledToolStreak(telemetry)
//   fresh turn  = repeatedCallSignatures + catalogFingerprint + renderPrompt
//                 + stalledToolStreak(telemetry)
// Reproduce:  node .tmp-audit/bench-turn-prompt.mjs
// (same style as scripts/bench-gate.mjs: performance.now(), warm run, median)
import {
  renderPrompt,
  renderDeltaContent,
  catalogFingerprint,
  repeatedCallSignatures,
  callSignatureCounts,
  stalledToolStreak,
  renderToolSection,
  compactSchema,
  toolErrorHint,
} from "../lib/prompt.mjs";
import { boundaryHash } from "../lib/conversation.mjs";
import { aliasTool, resolveToolName } from "../lib/tool-protocol.mjs";

// ---------------------------------------------------------------- fixture --
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 13)) >>> 0) / 4294967296;
  };
}

const NAMES = [
  "bash", "read", "write", "edit", "glob", "grep", "web_fetch", "web_search",
  "todo_write", "subagent", "subagent_fork", "team_task_create", "team_task_get",
  "team_task_list", "team_task_update", "send_message", "list_agents", "wait_agent",
  "schedule_create", "schedule_list", "schedule_edit", "schedule_view",
  "audio_asset", "catpaw_auth_status", "catpaw_config", "catpaw_doctor", "catpaw_login",
];

function flatParams() {
  return {
    type: "object",
    properties: {
      command: { type: "string" },
      description: { type: "string" },
      workdir: { type: "string" },
      timeoutMs: { type: "number" },
    },
    required: ["command", "description"],
  };
}
function deepParams() {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            content: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
          required: ["content", "status"],
        },
      },
      options: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            value: { type: "string" },
          },
          required: ["label"],
        },
      },
      quiet: { type: "boolean" },
    },
    required: ["todos"],
  };
}
function mediumParams() {
  return {
    type: "object",
    properties: {
      path: { type: "string" },
      limit: { type: "number" },
      offset: { type: "number" },
      mode: { type: "string", enum: ["read", "append", "replace"] },
      nested: {
        type: "object",
        properties: {
          key: { type: "string" },
          values: { type: "array", items: { type: "string" } },
        },
      },
    },
    required: ["path"],
  };
}

function buildTools(count = 66) {
  const tools = [];
  for (let i = 0; i < count; i += 1) {
    const name = i < NAMES.length ? NAMES[i] : `tool_${i}`;
    const parameters = i % 3 === 0 ? deepParams() : i % 3 === 1 ? flatParams() : mediumParams();
    tools.push({
      name,
      description:
        i < NAMES.length
          ? `${name} — a representative host tool with ${i % 3} archetype schema (fixture).`
          : `synthetic tool ${i} (fixture).`,
      parameters,
    });
  }
  return tools;
}

const tools = buildTools(66);
const ALPHABET = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳未申酉戌亥".split("");
function cjk(n, rand, prefix = "") {
  let s = prefix;
  while (s.length < n) s += ALPHABET[Math.floor(rand() * ALPHABET.length)];
  return s.slice(0, n);
}

function buildMessages(count = 200) {
  const rand = mulberry32(7);
  const messages = [];
  let callSeq = 0;
  const repeatedArgs = JSON.stringify({ file_path: "C:\\repo\\src\\main.ts", offset: 1, limit: 40 });
  let repeatedHits = 0;
  for (let i = 0; i < count; i += 1) {
    const mod = i % 7;
    if (mod === 0) {
      messages.push({ role: "user", content: [{ type: "text", text: cjk(120 + Math.floor(rand() * 120), rand, "用户指令：") }] });
    } else if (mod === 1 || mod === 2) {
      // one or two tool calls; every 20th assistant message replays the same
      // signature so repeatedCallSignatures has ≥3 hits.
      const calls = [];
      const n = rand() < 0.4 ? 2 : 1;
      for (let k = 0; k < n; k += 1) {
        const isRepeated = i % 20 === 4;
        const tool = isRepeated ? "read" : tools[(i * 3 + k) % tools.length].name;
        const args = isRepeated ? repeatedArgs : JSON.stringify({ command: cjk(60 + Math.floor(rand() * 140), rand, "cmd ")});
        calls.push({ type: "tool-call", id: `call-${callSeq++}`, name: tool, arguments: args });
        if (isRepeated) repeatedHits += 1;
      }
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: cjk(40 + Math.floor(rand() * 60), rand, "思考：") }, ...calls],
      });
    } else {
      const isError = i % 13 === 0;
      messages.push({
        role: "tool",
        toolCallId: `call-${Math.max(0, callSeq - 1)}`,
        isError,
        content: [{ type: "text", text: isError ? `Error: invalid arguments: "todos[0].subject" is not a declared property of read` : cjk(200 + Math.floor(rand() * 300), rand, "结果：") }],
      });
    }
  }
  // Tail: a drift streak — 3 consecutive failed `read` results on the same
  // file with degrading paths, plus one earlier SUCCESS on the right spelling
  // so stalledToolStreak finds a rescue.
  messages.splice(count - 6, 6);
  messages.push({ role: "assistant", content: [{ type: "tool-call", id: "s-a", name: "read", arguments: JSON.stringify({ file_path: "Csh\\repo\\src\\main.ts" }) }] });
  messages.push({ role: "tool", toolCallId: "s-a", isError: true, content: [{ type: "text", text: "ENOENT: no such file or directory, open 'Csh\\repo\\src\\main.ts'" }] });
  messages.push({ role: "assistant", content: [{ type: "tool-call", id: "s-b", name: "read", arguments: JSON.stringify({ file_path: "C:\\repo\\src\\main.tsx" }) }] });
  messages.push({ role: "tool", toolCallId: "s-b", isError: true, content: [{ type: "text", text: "ENOENT: no such file or directory, open 'C:\\repo\\src\\main.tsx'" }] });
  messages.push({ role: "assistant", content: [{ type: "tool-call", id: "s-c", name: "read", arguments: JSON.stringify({ file_path: "C:\\Users\\snowb\\repo\\src\\ma.ts" }) }] });
  messages.push({ role: "tool", toolCallId: "s-c", isError: true, content: [{ type: "text", text: "Error: invalid arguments: \"todos[0].subject\" is not a declared property of read" }] });
  messages.splice(30, 0, { role: "assistant", content: [{ type: "tool-call", id: "s-0", name: "read", arguments: JSON.stringify({ file_path: "C:\\Users\\snowb\\repo\\src\\ma.ts" }) }] });
  messages.splice(31, 0, { role: "tool", toolCallId: "s-0", isError: false, content: [{ type: "text", text: cjk(240, mulberry32(9), "OK 读取成功：") }] });
  return messages;
}

const messages = buildMessages(200);
const settings = { systemPrompt: "transcript", messageChars: 20000, toolResultChars: 4000, maxPromptChars: 120000 };
const options = { system: cjk(1500, mulberry32(3), "system："), tools, messages };
const SENT = 188; // delta boundary: 12-message suffix
const entry = { sentCount: SENT, boundaryHash: boundaryHash(messages, SENT), catalogHash: catalogFingerprint(options, settings) };

// call-id table, built the way prompt.mjs builds it (needed for toolErrorHint)
const callIdToName = new Map();
for (const m of messages) {
  if (m?.role !== "assistant") continue;
  for (const b of Array.isArray(m.content) ? m.content : []) {
    if (b?.type === "tool-call" && typeof b.id === "string" && typeof b.name === "string") callIdToName.set(b.id, b.name);
  }
}
const aliases = new Map();
for (const t of tools) aliases.set(aliasTool(t.name), t.name);

// ------------------------------------------------------------------ timing --
const transcriptChars = JSON.stringify(messages).length;
console.log(`fixture: messages=${messages.length} tools=${tools.length} transcript≈${transcriptChars} chars (json) · suffix=${messages.length - SENT}`);

function median(fn) {
  const runs = [];
  for (let r = 0; r < 5; r += 1) {
    const t0 = performance.now();
    fn();
    runs.push(performance.now() - t0);
  }
  runs.sort((a, b) => a - b);
  return runs[2]; // median of 5
}

function report(name, ms, note = "") {
  console.log(`  ${name.padEnd(34)} ${ms.toFixed(3).padStart(9)} ms${note ? `  ${note}` : ""}`);
  return ms;
}

// A single deep tool's compactSchema, for the per-tool cost of the tool section
const deepTool = tools.find((t) => t.name === "subagent") ?? tools[0]; // i%3===0 → deepParams

console.log("\n[per-turn pieces — 40K transcript / 200 msgs / 66 tools]");
const tSig = report("repeatedCallSignatures (full scan)", median(() => repeatedCallSignatures(messages)));
const tSig2 = report("callSignatureCounts (full scan)", median(() => callSignatureCounts(messages)));
const tStreak = report("stalledToolStreak (full scan)", median(() => stalledToolStreak(messages)));
const tFp = report("catalogFingerprint (tools render+sha256)", median(() => catalogFingerprint(options, settings)));
const tBh = report("boundaryHash (prefix JSON+sha256)", median(() => boundaryHash(messages, SENT)));
const tTsec = report("renderToolSection (66× compactSchema)", median(() => renderToolSection(tools)));
const tCmp = report("compactSchema ×1 (deep tool)", median(() => compactSchema(deepTool.parameters)));
const errMsg = messages.find((m) => m?.role === "tool" && m.isError && /invalid arguments/.test((m.content?.[0]?.text) ?? ""));
const tHint = report("toolErrorHint ×1 (ARG_SHAPE)", median(() => toolErrorHint(errMsg, tools, callIdToName)));

// Levenshtein path: one UNRESOLVED name runs the full normalize + distance
// sweep over all 66 available names (×2 passes). 500 calls ≈ a busy turn.
const tLev = report(
  "resolveToolName unresolved ×500",
  median(() => {
    for (let i = 0; i < 500; i += 1) resolveToolName(`dsh_read_fil${i % 7}`, aliases, () => {});
  }),
);
// and the common case: a dsh_-aliased name (short-circuits at line 278)
const tLevFast = report(
  "resolveToolName dsh_-aliased ×500",
  median(() => {
    for (let i = 0; i < 500; i += 1) resolveToolName("dsh_read", aliases, () => {});
  }),
);

// composited turns, in the order stream() does them
const tDelta = report(
  "COMPOSITE delta turn",
  median(() => {
    const rep = repeatedCallSignatures(messages);
    const fp = catalogFingerprint(options, settings);
    const bh = boundaryHash(messages, SENT);
    const body = renderDeltaContent(options, settings, entry, { catalogChanged: fp !== entry.catalogHash, repeated: rep });
    const streak = stalledToolStreak(messages); // telemetry L1920
    return { rep, fp, bh, body, streak };
  }),
);
const tFresh = report(
  "COMPOSITE fresh turn",
  median(() => {
    const rep = repeatedCallSignatures(messages);
    const fp = catalogFingerprint(options, settings);
    const body = renderPrompt(options, settings, { signals: [] });
    const streak = stalledToolStreak(messages); // telemetry L1920
    return { rep, fp, body, streak };
  }),
);

console.log(`\nrenderPrompt output ≈ ${(renderPrompt(options, settings, { signals: [] }) || "").length} chars`);
console.log(`renderDeltaContent output ≈ ${(renderDeltaContent(options, settings, entry, { catalogChanged: false, repeated: repeatedCallSignatures(messages) }) || "").length} chars`);
console.log("done");
