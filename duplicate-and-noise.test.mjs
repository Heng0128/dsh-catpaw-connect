import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "./index.js";
import { isPlausibleToolName } from "./lib/tool-protocol.mjs";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";

/**
 * Regression fixtures cut straight out of session-ecfe4726 (the SKIN project,
 * 2026-11-19) — the session that produced the three root causes. Each test is
 * one real malformation, replayed at the wire level, asserting what the host
 * is allowed to RUN: every case below either ran a tool twice, or executed a
 * "tool" whose name was a sentence.
 */

function mount(t, events) {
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

async function run(adapter, tools) {
  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
    system: "",
    tools,
  })) chunks.push(chunk);
  return chunks;
}

const callEnds = (chunks) => chunks.filter((c) => c.type === "block-end" && c.block?.type === "tool-call");

/**
 * Minimal rc.5 BlockAssembler semantics for tool calls. In particular, an open
 * tool-call partial is executable: `block-end` is authoritative when present,
 * but its absence does not remove the call from `blocks()`.
 */
function executableCalls(chunks) {
  const partials = new Map();
  const order = [];
  const ensure = (index, blockType) => {
    let partial = partials.get(index);
    if (!partial) {
      partial = { blockType, text: "", toolCallArguments: "" };
      partials.set(index, partial);
      order.push(index);
    }
    return partial;
  };
  for (const chunk of chunks) {
    if (chunk.type === "block-start") {
      ensure(chunk.index, chunk.blockType);
    } else if (chunk.type === "tool-call-delta") {
      const partial = ensure(chunk.index, "tool-call");
      if (partial.block) continue;
      partial.toolCallId = chunk.id;
      if (chunk.name) partial.toolCallName = chunk.name;
      partial.toolCallArguments += chunk.argumentsDelta;
    } else if (chunk.type === "block-end") {
      const partial = ensure(chunk.index, chunk.block.type);
      if (!partial.block) partial.block = chunk.block;
    }
  }
  return order.map((index, position) => {
    const partial = partials.get(index);
    return partial.block ?? {
      type: "tool-call",
      id: partial.toolCallId ?? `call-${position}`,
      name: partial.toolCallName ?? "",
      arguments: partial.toolCallArguments,
    };
  }).filter((block) => block.type === "tool-call");
}

const GREP = [
  { name: "grep", description: "Search.", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
];

// turn 6 step 4: ONE response advertised the same call NINE times, each under
// its own call id with identical arguments. The host ran all nine (nine
// auto-review passes, nine "pending native tool schema" failures).
test("turn 6 step 4: nine same-args deliveries of one call run once", async (t) => {
  const args = '{"explanation":"确认主题映射的 tags/分类字段来源。","query":"mapCodeDrobe tags categories"}';
  const frames = Array.from({ length: 9 }, (_, i) => ({ index: i, toolCallId: `call_dup${i}`, toolName: "dsh_grep", toolParams: args }));
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: frames } },
    { type: "model_end", data: { toolCalls: frames.map((f) => ({ toolCallId: f.toolCallId, toolName: f.toolName, toolParams: f.toolParams })) } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter, GREP));
  assert.equal(ends.length, 1, `host would run ${ends.length} copies of one call`);
});

test("rc.5 assembly runs a duplicate once while distinct same-name calls stay executable", async (t) => {
  const todo = '{"pattern":"TODO"}';
  const other = '{"pattern":"OTHER"}';
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "call_a", toolName: "dsh_grep", toolParams: todo },
    ] } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 1, toolCallId: "call_b", toolName: "dsh_grep", toolParams: '{"pattern":' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 1, toolParams: '"TODO"}' },
      { index: 2, toolCallId: "call_c", toolName: "dsh_grep", toolParams: other },
    ] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "call_a", toolName: "dsh_grep", toolParams: todo },
      { toolCallId: "call_b", toolName: "dsh_grep", toolParams: todo },
      { toolCallId: "call_c", toolName: "dsh_grep", toolParams: other },
      { toolCallId: "call_b_echo", toolName: "dsh_grep", toolParams: todo },
    ] } },
    // A late frame must not reopen either the suppressed id or a closed id.
    { type: "model_chunk", data: { toolCalls: [
      { index: 1, toolCallId: "call_b", toolName: "dsh_grep", toolParams: '{"pattern":"LATE"}' },
      { index: 0, toolCallId: "call_a", toolName: "dsh_grep", toolParams: '{"pattern":"LATE"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, GREP);
  const calls = executableCalls(chunks);
  assert.deepEqual(calls.map((call) => call.id), ["call_a", "call_c"], "open partials are executable too");
  assert.deepEqual(calls.map((call) => JSON.parse(call.arguments).pattern), ["TODO", "OTHER"]);
  const deltaIds = chunks.filter((chunk) => chunk.type === "tool-call-delta").map((chunk) => chunk.id);
  assert.ok(!deltaIds.includes("call_b"), "the ambiguous duplicate emitted no tool-call-delta");
  assert.ok(!deltaIds.includes("call_b_echo"), "the authoritative duplicate emitted no tool-call-delta");
});

test("a duplicate whose name arrives after its arguments is held before host emission", async (t) => {
  const args = '{"pattern":"TODO"}';
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "call_first", toolName: "dsh_grep", toolParams: args },
      { index: 1, toolCallId: "call_late", toolParams: '{"pattern":' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 1, toolName: "dsh_grep", toolParams: '"TODO"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, GREP);
  assert.deepEqual(executableCalls(chunks).map((call) => call.id), ["call_first"]);
  assert.ok(!chunks.some((chunk) => chunk.type === "tool-call-delta" && chunk.id === "call_late"));
});

test("live marker delivery suppresses a repeated same-name call before the host can run it", async (t) => {
  const call = { name: "dsh_grep", arguments: { pattern: "TODO" } };
  const content = `<<<catpaw_tool_call>>>${JSON.stringify([call, call])}<<<end_catpaw_tool_call>>>`;
  const adapter = mount(t, [
    { type: "model_chunk", data: { content } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const calls = executableCalls(await run(adapter, GREP));
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].arguments), { pattern: "TODO" });
});

test("live marker delivery keeps distinct same-name calls executable", async (t) => {
  const content = `<<<catpaw_tool_call>>>${JSON.stringify([
    { name: "dsh_grep", arguments: { pattern: "TODO" } },
    { name: "dsh_grep", arguments: { pattern: "OTHER" } },
  ])}<<<end_catpaw_tool_call>>>`;
  const adapter = mount(t, [
    { type: "model_chunk", data: { content } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const calls = executableCalls(await run(adapter, GREP));
  assert.deepEqual(calls.map((call) => JSON.parse(call.arguments).pattern), ["TODO", "OTHER"]);
});

test("a truncated marker with already-valid arguments runs once at settle", async (t) => {
  const content = '<<<catpaw_tool_call>>>[{"name":"grep","arguments":{"pattern":"TODO"}';
  const adapter = mount(t, [
    { type: "model_chunk", data: { content } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const calls = executableCalls(await run(adapter, GREP));
  assert.equal(calls.length, 1, "the settled live card is not emitted again by the end pass");
  assert.deepEqual(JSON.parse(calls[0].arguments), { pattern: "TODO" });
});

test("a repaired marker fingerprint ignores argument key order", async (t) => {
  const content = '<<<catpaw_tool_call>>>[{"name":"grep","arguments":{"path":"src","pattern":"TODO","unfinished":';
  const adapter = mount(t, [
    { type: "model_chunk", data: { content } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const calls = executableCalls(await run(adapter, GREP));
  assert.equal(calls.length, 1, "the repaired live card and canonical end parse are one call");
  assert.deepEqual(JSON.parse(calls[0].arguments), { path: "src", pattern: "TODO" });
});

test("a marker card followed by repeated structured deliveries runs once", async (t) => {
  const args = '{"pattern":"TODO"}';
  const content = `<<<catpaw_tool_call>>>${JSON.stringify([
    { name: "grep", arguments: { pattern: "TODO" } },
  ])}<<<end_catpaw_tool_call>>>`;
  const frames = [
    { index: 0, toolCallId: "call_a", toolName: "grep", toolParams: args },
    { index: 1, toolCallId: "call_b", toolName: "grep", toolParams: args },
  ];
  const adapter = mount(t, [
    { type: "model_chunk", data: { content } },
    { type: "model_chunk", data: { toolCalls: frames } },
    { type: "model_end", data: { toolCalls: frames.map(({ index, ...frame }) => frame) } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const calls = executableCalls(await run(adapter, GREP));
  assert.equal(calls.length, 1, "the folded structured echo cannot open a second executable card");
  assert.deepEqual(JSON.parse(calls[0].arguments), { pattern: "TODO" });
});

test("end-pass DSML delivery suppresses duplicate calls within one parsed list", async (t) => {
  const invoke = '<｜｜DSML｜｜ invoke name="dsh_grep"><｜｜DSML｜｜ parameter name="pattern">TODO</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>';
  const content = `<｜｜DSML｜｜ calls>${invoke}${invoke}</｜｜DSML｜｜ calls>`;
  const adapter = mount(t, [
    { type: "model_chunk", data: { content } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const calls = executableCalls(await run(adapter, GREP));
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].arguments), { pattern: "TODO" });
});

test("a later duplicate waits until the incomplete first same-name call can be compared", async (t) => {
  const args = '{"pattern":"TODO"}';
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "call_first", toolName: "dsh_grep", toolParams: '{"pattern":' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 1, toolCallId: "call_later", toolName: "dsh_grep", toolParams: args },
    ] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: '"TODO"}' }] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "call_first", toolName: "dsh_grep", toolParams: args },
      { toolCallId: "call_later", toolName: "dsh_grep", toolParams: args },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, GREP);
  assert.deepEqual(executableCalls(chunks).map((call) => call.id), ["call_first"]);
  assert.ok(!chunks.some((chunk) => chunk.type === "tool-call-delta" && chunk.id === "call_later"));
});

test("a complete duplicate is suppressed against a truncated first call's repaired arguments", async (t) => {
  const args = '{"pattern":"TODO"}';
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "call_first", toolName: "dsh_grep", toolParams: '{"pattern":"TODO"' },
      { index: 1, toolCallId: "call_later", toolName: "dsh_grep", toolParams: args },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, GREP);
  const calls = executableCalls(chunks);
  assert.deepEqual(calls.map((call) => call.id), ["call_first"]);
  assert.deepEqual(JSON.parse(calls[0].arguments), { pattern: "TODO" }, "the first call keeps the existing truncation repair");
  assert.ok(!chunks.some((chunk) => chunk.type === "tool-call-delta" && chunk.id === "call_later"));
});

test("held distinct same-name calls flush in arrival order, not readiness order", async (t) => {
  const read = { name: "read", description: "Read.", parameters: { type: "object", properties: { file_path: { type: "string" } } } };
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "g0", toolName: "dsh_grep", toolParams: '{"pattern":"G0"}' },
      { index: 1, toolCallId: "r0", toolName: "dsh_read", toolParams: '{"file_path":"0"}' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 2, toolCallId: "g1", toolName: "dsh_grep", toolParams: '{"pattern":' },
      { index: 3, toolCallId: "r1", toolName: "dsh_read", toolParams: '{"file_path":"1"}' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 2, toolParams: '"G1"}' }] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "g0", toolName: "dsh_grep", toolParams: '{"pattern":"G0"}' },
      { toolCallId: "r0", toolName: "dsh_read", toolParams: '{"file_path":"0"}' },
      { toolCallId: "g1", toolName: "dsh_grep", toolParams: '{"pattern":"G1"}' },
      { toolCallId: "r1", toolName: "dsh_read", toolParams: '{"file_path":"1"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, [GREP[0], read]);
  assert.deepEqual(executableCalls(chunks).map((call) => call.id), ["g0", "r0", "g1", "r1"]);
});

// The same duplication when the chunk frames never arrive (model_end is the
// only delivery) — the fingerprint window must cover that path too.
test("model_end-only: duplicate deliveries under different ids run once", async (t) => {
  const args = '{"pattern":"TODO"}';
  const adapter = mount(t, [
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "call_a", toolName: "grep", toolParams: args },
      { toolCallId: "call_b", toolName: "grep", toolParams: args },
      { toolCallId: "call_c", toolName: "grep", toolParams: '{"pattern":"TODO","path":"src"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter, GREP));
  assert.equal(ends.length, 2, "two distinct argument sets, two calls");
  assert.deepEqual(ends.map((e) => JSON.parse(e.block.arguments).pattern), ["TODO", "TODO"]);
});

// turn 6 step 7: the model leaked its own prose into the NAME slot. The host
// answered "auto-review: the pending native tool schema is missing or
// ambiguous" and the turn was lost.
test("turn 6 step 7: prose in the name slot never becomes a call", async (t) => {
  const leaked = "bash`...`</longcat_arg_value>`，这是错误的。系统要求 <<<catpaw_tool_call>>> 标记块。我需要停止这种输出。";
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call_junk", toolName: leaked, toolParams: '{"command":"true"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call_junk", toolName: leaked, toolParams: '{"command":"true"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter, [{ name: "pwsh", description: "Run.", parameters: { type: "object", properties: { command: { type: "string" } } } }]));
  assert.deepEqual(ends.map((e) => e.block.name), []);
});

test("isPlausibleToolName accepts host/MCP spellings, rejects prose", () => {
  for (const name of ["read", "dsh_read", "todo_write", "pwsh", "mcp.tool:run", "a-b_c"]) {
    assert.equal(isPlausibleToolName(name), true, name);
  }
  for (const name of ["", "bash x", "bash`x`", "<tool>", "读文件", "a".repeat(65)]) {
    assert.equal(isPlausibleToolName(name), false, name);
  }
});

// The two counters are only useful if they leave the adapter: a silent
// suppression looks identical to a channel that never dropped anything.
test("telemetry: suppressed duplicates reach the doctor detail line", async (t) => {
  const args = '{"pattern":"TODO"}';
  const frames = Array.from({ length: 3 }, (_, i) => ({ index: i, toolCallId: `call_t${i}`, toolName: "grep", toolParams: args }));
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: frames } },
    { type: "model_end", data: { toolCalls: frames.map((f) => ({ toolCallId: f.toolCallId, toolName: f.toolName, toolParams: f.toolParams })) } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  await run(adapter, GREP);
  const detail = String(adapter.server.lastCall?.detail ?? "");
  assert.match(detail, /重复调用已抑制 ×[1-9]\d*/, detail);
});

test("telemetry: dropped malformed names reach the doctor detail line", async (t) => {
  const adapter = mount(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call_j2", toolName: "好的，我来查看", toolParams: "{}" }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  await run(adapter, GREP);
  const detail = String(adapter.server.lastCall?.detail ?? "");
  assert.match(detail, /非法工具名已丢弃 ×[1-9]\d*/, detail);
});
