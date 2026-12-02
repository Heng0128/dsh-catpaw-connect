import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "./index.js";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";

/**
 * Session `session-ecfe4726` exposed two ways a tool call could vanish with no
 * error at all, plus one way it could run twice:
 *
 * 1. The model wrote a call as `[ {...} ] <<<end_catpaw_tool_call>>>` — the
 *    closing marker only, never the opening one (13 closing markers, 0 opening
 *    markers in that transcript). The scanner only knows a body after it sees
 *    the OPEN marker, so the span was neither parsed nor printed: the call
 *    simply did not happen, and the next step reported on its absence.
 * 2. A call-shaped block that parsed to nothing was dropped silently, so
 *    "the call failed" and "the call was never delivered" looked identical.
 * 3. One message could carry BOTH a structured native call and a text marker
 *    block; the text path was skipped whenever the native path had already
 *    spoken, so the extra calls in the text were executed zero times — while
 *    the same call written twice would run twice (the duplicate direction is
 *    pinned in native-toolcall.test.mjs).
 *
 * These fixtures replay those shapes against the wire and assert the HOST's
 * view: how many runnable tool-call blocks come out, and what the doctor line
 * says about the ones that could not be delivered.
 */

const OPEN = "<<<catpaw_tool_call>>>";
const CLOSE = "<<<end_catpaw_tool_call>>>";

const tools = [
  { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } },
  { name: "glob", description: "List files.", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
  { name: "read", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } } } },
];

function mountStream(t, events) {
  let adapter = null;
  const disposers = [];
  const ctx = {
    llm: { registerAdapter: (_providers, instance) => (adapter = instance) },
    tools: { register: () => {} },
    effect: (factory) => disposers.push(factory()),
    get: () => undefined,
  };
  apply(ctx, { cliPath: FAKE_CLI, authPath: FAKE_AUTH, debug: false });
  t.after(() => disposers.forEach((fn) => fn?.()));
  t.mock.method(adapter.server, "request", async () => new Response(
    events.map((event) => `data: ${JSON.stringify({ event })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  ));
  return adapter;
}

async function run(adapter) {
  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
    system: "",
    tools,
  })) {
    chunks.push(chunk);
  }
  return chunks;
}

const textOf = (chunks) => chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
const finishOf = (chunks) => chunks.find((c) => c.type === "finish");
const callEnds = (chunks) => chunks.filter((c) => c.type === "block-end" && c.block?.type === "tool-call");
const names = (chunks) => callEnds(chunks).map((c) => c.block.name);

test("an orphan closing marker still runs the call it closes", async (t) => {
  // Split across frames the way the wire delivers it: the JSON body arrives
  // first, the closing marker on the next chunk. Nothing opens a gate block
  // (no opening marker exists), so without the repair the call simply did not
  // happen.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: `我先查一下。\n[{"name":"dsh_glob","arguments":{"pattern":"**/*.mjs"}}]` } },
    { type: "model_chunk", data: { content: CLOSE } },
    { type: "model_end", data: { message: `我先查一下。\n[{"name":"dsh_glob","arguments":{"pattern":"**/*.mjs"}}]${CLOSE}` } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);

  // The call reached the host exactly once, with the arguments the model wrote.
  assert.equal(callEnds(chunks).length, 1);
  assert.deepEqual(names(chunks), ["glob"]);
  assert.deepEqual(JSON.parse(callEnds(chunks)[0].block.arguments), { pattern: "**/*.mjs" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });

  // The scaffolding is not prose: neither the marker nor the JSON is printed.
  const text = textOf(chunks);
  assert.ok(!text.includes("catpaw_tool_call"), `marker leaked into prose: ${JSON.stringify(text)}`);
  assert.ok(!text.includes('"pattern"'), `arguments leaked into prose: ${JSON.stringify(text)}`);
  assert.ok(text.includes("我先查一下。"));

  // And the repair is visible on the doctor line (silent and "nothing was
  // there" are the same log line otherwise). Either salvage path counts: the
  // bare-JSON rescue claims the span first when it balances in time, the
  // orphan repair takes it when it does not.
  assert.match(adapter.server.lastCall.detail, /(残缺标记块已回收|裸 JSON 调用已挽回) ×1/);
});

test("an orphan block that names no tool is reported, not silently dropped", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: `[{"pattern":"*.mjs"}]${CLOSE}` } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);

  assert.equal(callEnds(chunks).length, 0);
  const text = textOf(chunks);
  // The JSON stays on screen (the model has to see what it wrote to fix it)…
  assert.ok(text.includes('"pattern"'), `unparsable block was dropped: ${JSON.stringify(text)}`);
  // …and the failure is spoken, not swallowed.
  assert.match(text, /缺少开头标记/);
  assert.match(adapter.server.lastCall.detail, /残缺标记块未解析 ×1/);
});

test("a native call and an orphan block of the SAME call run once", async (t) => {
  const args = '{"pattern":"**/*.mjs"}';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_glob", toolParams: args }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call-1", toolName: "dsh_glob", toolParams: args }] } },
    { type: "model_chunk", data: { content: `[{"name":"dsh_glob","arguments":${args}}]${CLOSE}` } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);

  assert.equal(callEnds(chunks).length, 1);
  assert.deepEqual(names(chunks), ["glob"]);
  // The cutover ends the turn at `model_end`, so the echoing text block that
  // used to arrive afterwards is never rendered — there is nothing left to
  // de-duplicate, and the doctor reports the cutover instead.
  assert.match(adapter.server.lastCall.detail, /漂移截断/);
});

test("a native call and a text-block call in one message BOTH run", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_glob", toolParams: '{"pattern":"**/*.mjs"}' }] } },
    { type: "model_chunk", data: { content: `${OPEN}[{"name":"dsh_read","arguments":{"path":"C:/x.mjs"}}]${CLOSE}` } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call-1", toolName: "dsh_glob", toolParams: '{"pattern":"**/*.mjs"}' }] } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);

  // The text block is a DIFFERENT call: skipping it (the pre-1.15.3 behaviour
  // whenever the native path had already spoken) silently lost it.
  assert.equal(callEnds(chunks).length, 2);
  assert.deepEqual(names(chunks).sort(), ["glob", "read"]);
  const read = callEnds(chunks).find((c) => c.block.name === "read");
  assert.deepEqual(JSON.parse(read.block.arguments), { path: "C:/x.mjs" });
});

test("a structured call arriving AFTER its text-marker card does not run twice", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: `${OPEN}[{"name":"dsh_glob","arguments":{"pattern":"**/*.mjs"}}]${CLOSE}` } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_glob", toolParams: '{"pattern":"**/*.mjs"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call-1", toolName: "dsh_glob", toolParams: '{"pattern":"**/*.mjs"}' }] } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);

  assert.equal(callEnds(chunks).length, 1);
  assert.deepEqual(names(chunks), ["glob"]);
});
