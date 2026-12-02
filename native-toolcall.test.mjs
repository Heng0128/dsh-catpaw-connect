import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "./index.js";
import { RAW_CALL_CAP } from "./stream-text.mjs";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";
import { CatPawServer } from "./lib/server.mjs";

/**
 * The structured native tool-call path: the CLI resolves the model's tool_use
 * blocks into `model_chunk.toolCalls` (incremental) and `model_end.toolCalls`
 * (full). The bridge must stream those as OpenAI-style tool-call-delta blocks
 * the moment the first arguments characters arrive — not wait for a text
 * marker block to balance.
 *
 * Fixtures follow the wire exactly: `model_chunk` entries carry `index` (which
 * numbers the calls of ONE model response and restarts at 0 on the next
 * `model_start`), while `model_end` entries are the raw `tool_use` blocks —
 * `toolCallId` but no `index`. Getting that difference wrong is what used to
 * make `model_end` open a second block per call.
 */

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

async function run(adapter, tools = [
  { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } },
]) {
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
const callDeltas = (chunks) => chunks.filter((c) => c.type === "tool-call-delta");

test("structured model_chunk.toolCalls stream as tool-call-delta blocks live", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "我来看一下。" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: '"cat /tmp/x"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"cat /tmp/x"}' }] } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(textOf(chunks), "我来看一下。");
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "cat /tmp/x" });
  // The arguments were streamed incrementally, not dumped at the end.
  const deltas = callDeltas(chunks);
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].argumentsDelta, '{"command":');
  assert.equal(deltas[1].argumentsDelta, '"cat /tmp/x"}');
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("structured calls suppress the text-marker fallback (no duplicate calls)", async (t) => {
  // Real CLI ordering: the structured call arrives in its own model_chunk;
  // the model may also echo the protocol in prose later. Once the structured
  // form is seen, the text-marker path must not parse the echo into a second
  // call.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "model_chunk", data: { content: '\n<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"pwd"}}]<<<end_catpaw_tool_call>>>' } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("multiple structured calls each get their own block, in order", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"a"}' },
      { index: 1, toolCallId: "c2", toolName: "dsh_bash", toolParams: '{"command":"b"}' },
    ] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"a"}' },
      { toolCallId: "c2", toolName: "dsh_bash", toolParams: '{"command":"b"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 2);
  assert.deepEqual(ends.map((e) => JSON.parse(e.block.arguments).command), ["a", "b"]);
});

test("model_end re-advertising a call must not open a second block with the same id", async (t) => {
  // The host keys tool results by call id and the session log rejects an
  // assistant message that advertises the same id twice — that is exactly what
  // made every longcat session unreadable after a restart ("assistant/message
  // repeats advertised tool call"). `model_end.toolCalls` carries the raw
  // tool_use blocks (toolCallId, no index), so each one has to land on the
  // state the chunk frames already opened instead of opening a fresh block.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: '"a"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"a"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.id, "c1");
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "a" });
});

test("a call cut off mid-arguments is closed with what it had", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pw' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash");
  assert.equal(ends[0].block.arguments, '{"command":"pw');
});

test("a foreign structured call ends the turn before a later response can run", async (t) => {
  // The CLI numbers each response's calls from 0 and emits `model_start` before
  // each one. Once one of its responses carries a structured call it cannot
  // execute, the cutover ends the turn at that `model_end`, so the loop never
  // reaches a second response — which is the whole point: the earlier design
  // kept draining it, and every extra response was another chance for the CLI
  // to record a failure and re-prompt the model.
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_pwsh", toolParams: '{"command":"a"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_pwsh", toolParams: '{"command":"a"}' }] } },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c2", toolName: "dsh_pwsh", toolParams: '{"command":"b"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c2", toolName: "dsh_pwsh", toolParams: '{"command":"b"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "only the first response is delivered");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "a" });
  assert.ok(
    !JSON.stringify(chunks).includes("command\":\"b"),
    "the cut-over second response must not leak into the host",
  );
});

test("a structured call with no arguments still opens and closes its block", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: "" }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: "" }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash");
});

test("a text tail the frames never sent lands in the original text block, not after the calls", async (t) => {
  // The authoritative model_end message carries two characters no frame
  // streamed. Under the old one-open-block design the tail closed the open
  // call block (its end went out with PARTIAL arguments, which the
  // authoritative pass could no longer reach, so a second call block with
  // only the tail followed it) and opened a fresh text block after the call
  // card. The stable-index design routes the tail back to the text block
  // that started before the call — the host renders by first-appearance
  // index, so the answer keeps its place ahead of the tool.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "我来看一下。" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":' }] } },
    { type: "model_end", data: {
      message: { content: [{ type: "text", text: "我来看一下。\n补充说明。" }] },
      toolCalls: [{ toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }],
    } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  // one text block: the settled tail carries the text block's own index
  const textDeltas = chunks.filter((c) => c.type === "text-delta");
  assert.deepEqual(textDeltas.map((c) => c.index), [0, 0], "the tail must not open a new text block");
  assert.equal(textOf(chunks), "我来看一下。\n补充说明。");
  // the tail arrives after the call delta (interleaved, the pi-ai shape),
  // yet the block-ends still come out in index order: text first, then call
  const callDeltaPos = chunks.findIndex((c) => c.type === "tool-call-delta");
  assert.ok(chunks.indexOf(textDeltas[1]) > callDeltaPos, "the settled tail streams after the call delta");
  const ends = chunks.filter((c) => c.type === "block-end");
  assert.equal(ends.length, 2, JSON.stringify(chunks.map((c) => c.type)));
  assert.equal(ends[0].index, 0);
  assert.equal(ends[0].block.type, "text");
  assert.equal(ends[0].block.text, "我来看一下。\n补充说明。");
  assert.equal(ends[1].index, 1);
  assert.equal(ends[1].block.type, "tool-call");
  assert.equal(ends[1].block.id, "call-1");
  assert.deepEqual(JSON.parse(ends[1].block.arguments), { command: "pwd" }, "the call's end carries its FULL arguments");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("each response settles against its own span, even without model_start", async (t) => {
  // The CLI signals a new model response with model_start, but a response
  // that restarts mid-run (agent_restart) may not. The settle span must
  // therefore advance on model_end too: response 2's authoritative text is
  // compared against response 2's channel span, not the whole turn's text.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "第一段" } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "第一段。" }] } } },
    { type: "model_chunk", data: { content: "第二段" } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "第二段。" }] } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(textOf(chunks), "第一段。第二段。", "response 2's tail must not be lost to response 1's span");
  const textEnds = chunks.filter((c) => c.type === "block-end" && c.block?.type === "text");
  assert.equal(textEnds.length, 2);
  assert.deepEqual(textEnds.map((c) => c.block.text), ["第一段。", "第二段。"]);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("a reasoning tail settles into the block that started before the answer", async (t) => {
  // The fake CLI's `reasoning` scenario shape: the authoritative model_end
  // message carries reasoning (and text) that the frames only partially
  // streamed. Under the old one-open-block design the text frame had closed
  // the reasoning block, so the settled reasoning tail opened a FRESH
  // reasoning block after the answer — thinking rendered below its own
  // answer. The stable-index design routes the tail back to the reasoning
  // block that started first.
  // (The settle contract: the authoritative message must EXTEND what the
  // frames streamed — a rewritten text is kept as-shown, not re-appended —
  // so both tails here are pure extensions of their streamed prefixes.)
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { reasoningContent: "先想，" } },
    { type: "model_chunk", data: { content: "再答。" } },
    { type: "model_end", data: { message: { content: [
      { type: "reasoning", text: "先想，后答。" },
      { type: "text", text: "再答。成了。" },
    ] } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const starts = chunks.filter((c) => c.type === "block-start").map((c) => c.blockType);
  assert.deepEqual(starts, ["reasoning", "text"], "no fresh reasoning block after the answer");
  const endByIndex = new Map(
    chunks.filter((c) => c.type === "block-end").map((c) => [c.index, c.block]),
  );
  assert.equal(endByIndex.get(0).type, "reasoning");
  assert.equal(endByIndex.get(0).text, "先想，后答。");
  assert.equal(endByIndex.get(1).type, "text");
  assert.equal(endByIndex.get(1).text, "再答。成了。");
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("prose after a partial call does not freeze the call's card or split it", async (t) => {
  // A call delta arrives with a partial argument string, then prose
  // streams, then model_end advertises the full arguments. The old design
  // closed the call block the moment the prose opened (its end went out
  // with partial arguments and it was marked done), so the authoritative
  // tail reopened a SECOND call block that carried only the tail. The call
  // must stay one block, closed at the response's end with the full string.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":' }] } },
    { type: "model_chunk", data: { content: "好的，我来执行。" } },
    { type: "model_end", data: {
      message: { content: [{ type: "text", text: "好的，我来执行。" }] },
      toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }],
    } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, JSON.stringify(chunks.map((c) => c.type)));
  assert.equal(ends[0].block.id, "c1");
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "pwd" });
  // document order: the call streamed first, so its block precedes the
  // prose block's in the host's index order
  const allEnds = chunks.filter((c) => c.type === "block-end");
  assert.deepEqual(
    allEnds.map((c) => c.block.type),
    ["tool-call", "text"],
    "the response's block-ends come out in index order at its finalisation",
  );
  assert.equal(allEnds[1].block.text, "好的，我来执行。");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("live text after a structured call opens a fresh text block in chronological order", async (t) => {
  // THE new chronological invariant: prose that streams AFTER a call block is
  // its OWN text block, created at the moment it actually occurs — not folded
  // back into the first text block. Its index sits strictly after the call's
  // index, and the block-ends come out in first-appearance (creation) order.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "我来看一下。" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "model_chunk", data: { content: "再检查一下。" } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  // Two DISTINCT text blocks: the first opened before the call, the second
  // after it. The second text delta's index is strictly greater than the
  // call's index — it is not a re-open of the first block.
  const textDeltas = chunks.filter((c) => c.type === "text-delta");
  assert.deepEqual(textDeltas.map((c) => c.index), [0, 2], "the two text segments land on two different block indices");
  assert.equal(textOf(chunks), "我来看一下。再检查一下。");
  const callDelta = callDeltas(chunks)[0];
  assert.equal(callDelta.index, 1, "the call block sits between the two text blocks");
  assert.ok(textDeltas[1].index > callDelta.index, "live text after the call opens a FRESH text block, not a re-open of the first");
  // The host renders strictly in first-appearance index order, so both the
  // block-starts and the block-ends come out [text, call, text].
  const starts = chunks.filter((c) => c.type === "block-start");
  assert.deepEqual(starts.map((c) => c.index), [0, 1, 2]);
  assert.deepEqual(starts.map((c) => c.blockType), ["text", "tool-call", "text"]);
  const ends = chunks.filter((c) => c.type === "block-end");
  assert.deepEqual(ends.map((c) => c.index), [0, 1, 2], "block-ends emit in first-appearance index order");
  assert.deepEqual(ends.map((c) => c.block.type), ["text", "tool-call", "text"]);
  // Each text end carries only its OWN segment, not the whole turn's text.
  assert.equal(ends[0].block.text, "我来看一下。");
  assert.equal(ends[2].block.text, "再检查一下。");
  assert.equal(ends[1].block.id, "call-1");
  assert.deepEqual(JSON.parse(ends[1].block.arguments), { command: "pwd" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("contiguous live text with no call between stays a single text block", async (t) => {
  // Only a FOREIGN block (a call) splits a prose segment. Two text chunks
  // with nothing between them reuse the first block, so the whole segment is
  // one block carrying both pieces.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "第一段，" } },
    { type: "model_chunk", data: { content: "第二段。" } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const textDeltas = chunks.filter((c) => c.type === "text-delta");
  assert.deepEqual(textDeltas.map((c) => c.index), [0, 0], "no foreign block → the second chunk reuses the first block");
  assert.equal(textOf(chunks), "第一段，第二段。");
  const textEnds = chunks.filter((c) => c.type === "block-end" && c.block?.type === "text");
  assert.equal(textEnds.length, 1, "two contiguous chunks collapse into ONE text block");
  assert.equal(textEnds[0].index, 0);
  assert.equal(textEnds[0].block.text, "第一段，第二段。");
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("live reasoning after a structured call opens a fresh reasoning block", async (t) => {
  // Reasoning is chronological live too: a reasoning piece that streams AFTER a
  // call block opens a NEW reasoning block (index after the call), not folded
  // back into the first reasoning block. Pins that reasoning — not just text —
  // obeys the same live-routing rule.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { reasoningContent: "先想。" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "model_chunk", data: { reasoningContent: "再想。" } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call-1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const reasoningDeltas = chunks.filter((c) => c.type === "reasoning-delta");
  assert.deepEqual(reasoningDeltas.map((c) => c.index), [0, 2], "the two reasoning segments land on two different block indices");
  const callDelta = callDeltas(chunks)[0];
  assert.equal(callDelta.index, 1, "the call block sits between the two reasoning blocks");
  assert.ok(reasoningDeltas[1].index > callDelta.index, "live reasoning after the call opens a FRESH reasoning block");
  const starts = chunks.filter((c) => c.type === "block-start");
  assert.deepEqual(starts.map((c) => c.blockType), ["reasoning", "tool-call", "reasoning"]);
  const ends = chunks.filter((c) => c.type === "block-end");
  assert.deepEqual(ends.map((c) => c.index), [0, 1, 2]);
  assert.deepEqual(ends.map((c) => c.block.type), ["reasoning", "tool-call", "reasoning"]);
  assert.equal(ends[0].block.text, "先想。");
  assert.equal(ends[2].block.text, "再想。");
  assert.equal(ends[1].block.id, "call-1");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("a whitespace-only reasoning opener still starts its block in place (no out-of-order backfill)", async (t) => {
  // F1 regression: LongCat opens reasoning streams with a bare "\n" first
  // piece. That piece opens a FRESH reasoning block, so its slot must be
  // claimed at routing time — the block-start has to emit BEFORE the later
  // text block's start. The pre-fix code returned (after trimming the
  // whitespace to "") before starting the block, so finishResponseBlocks
  // backfilled block-start[0] AFTER block-start[1], putting the thinking row
  // below the answer in the host's settled first-appearance order. This
  // fixture pins that block-starts arrive in chronological index order.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { reasoningContent: "\n" } },
    { type: "model_chunk", data: { content: "回答。" } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "回答。" }] } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const starts = chunks.filter((c) => c.type === "block-start");
  assert.deepEqual(starts.map((c) => c.index), [0, 1], "the reasoning block must open before the text block, not backfill after it");
  assert.deepEqual(starts.map((c) => c.blockType), ["reasoning", "text"]);
  const ends = chunks.filter((c) => c.type === "block-end");
  assert.deepEqual(ends.map((c) => c.index), [0, 1]);
  assert.equal(ends[0].block.type, "reasoning");
  assert.equal(ends[1].block.type, "text");
  assert.equal(ends[1].block.text, "回答。");
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("F3: a raw-rescued call re-delivered as structured toolCalls folds onto the same card", async (t) => {
  // F3 dedup pin: the model writes the call as BARE JSON (no marker block), so
  // the bridge's raw-rescue path opens ONE local card. A later frame
  // re-delivering that SAME logical call as structured `toolCalls` must fold
  // onto the card instead of opening a second one — two cards would make the
  // host execute the tool twice (silent double execution). The dedup matches
  // on resolved name + argument equality-or-prefix and folds only on a UNIQUE
  // match; here the single rescued `bash` card is that unique match.
  const adapter = mountStream(t, [
    // 1) bare JSON, no toolCalls → raw-rescue path emits one `bash` card
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"pwd"}}]' } },
    // 2) the SAME logical call, now arriving structured
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    // 3) authoritative full list — same call again, must not re-open it
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "the structured re-delivery must not open a second card");
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "pwd" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("F3 conservative: a native call matching no local card still opens its own card (no over-suppression)", async (t) => {
  // The dedup must fold ONLY a unique same-name + argument match. A
  // structured call whose resolved name matches no rescued card takes the
  // native path unchanged and opens its own card — over-suppressing it would
  // silently drop a real, different tool call. Here the rescue yields a
  // `bash` card; `dsh_read` strips its alias to `read`, which no card carries
  // (name equality is the first gate, so the arguments never even compare) —
  // 0 candidates → no fold → the second card is emitted on its own.
  const adapter = mountStream(t, [
    // 1) bare JSON → rescues a `bash` card
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"pwd"}}]' } },
    // 2) a DIFFERENT tool, structured: `dsh_read` → `read`; not in the rescued
    //    set and the native path is not filtered against this turn's tool
    //    list, so its card opens on its own
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c2", toolName: "dsh_read", toolParams: '{"path":"/tmp/x"}' }] } },
    // 3) authoritative full list of the `read` call — no second card either
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c2", toolName: "dsh_read", toolParams: '{"path":"/tmp/x"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 2, "one card from the rescue, one from the native path — the foreign call must not be suppressed");
  assert.deepEqual(ends.map((e) => e.block.name), ["bash", "read"]);
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "pwd" });
  assert.deepEqual(JSON.parse(ends[1].block.arguments), { path: "/tmp/x" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("F3: whitespace-formatted structured args still fold onto the compact rescued card", async (t) => {
  // F3 gap 1: a locally-emitted card stores COMPACT JSON.stringify args, but
  // the model's structured toolParams can be whitespace-formatted
  // ({"command": "pwd"}). A raw byte prefix test would see the two as
  // unrelated and open a second card → the tool runs twice. The dedup
  // compares args with whitespace stripped, so the whitespace variant still
  // folds onto the single compact card.
  const adapter = mountStream(t, [
    // 1) bare JSON → rescues a `bash` card with compact args {"command":"pwd"}
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"pwd"}}]' } },
    // 2) the SAME call, structured, with a space after the colon — raw bytes
    //    that do NOT prefix-match the compact card args
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command": "pwd"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command": "pwd"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "the whitespace-formatted re-delivery must fold onto the compact card, not open a second one");
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("two structured calls interleaved with prose keep true stream order", async (t) => {
  // The exact shape the docs keep quoting: [text0][call1][text1][call2]. Two
  // live calls with prose before and between them; every segment is its OWN
  // block, in the order it actually occurred (this is what 1.8.2 chronological
  // routing promises — pinned here, since no earlier fixture interleaved two
  // calls with two prose segments).
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "先看。" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"a"}' }] } },
    { type: "model_chunk", data: { content: "再看。" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 1, toolCallId: "c2", toolName: "dsh_bash", toolParams: '{"command":"b"}' }] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"a"}' },
      { toolCallId: "c2", toolName: "dsh_bash", toolParams: '{"command":"b"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const starts = chunks.filter((c) => c.type === "block-start");
  assert.deepEqual(starts.map((c) => c.blockType), ["text", "tool-call", "text", "tool-call"], "true stream order, not a text-first pin");
  const ends = chunks.filter((c) => c.type === "block-end");
  assert.deepEqual(ends.map((c) => c.index), [0, 1, 2, 3]);
  assert.deepEqual(ends.map((c) => c.block.type), ["text", "tool-call", "text", "tool-call"]);
  assert.equal(ends[0].block.text, "先看。");
  assert.equal(ends[2].block.text, "再看。");
  assert.deepEqual(JSON.parse(ends[1].block.arguments), { command: "a" });
  assert.deepEqual(JSON.parse(ends[3].block.arguments), { command: "b" });
  assert.equal(finishOf(chunks).reason.kind, "tool-calls");
});

test("a duplicate model_end for the same response does not re-print the text", async (t) => {
  // A second `model_end` carrying the SAME authoritative message for a
  // response whose settle mark has already advanced would, without the guard,
  // re-feed the whole message — and because the channel accumulates across
  // responses, that is not the exact-frame repeat TextChannel dedups, so the
  // text would print twice. The guard skips a settle whose span is empty and
  // whose message the channel already ends with.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "第一段" } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "第一段" }] } } },
    { type: "model_chunk", data: { content: "第二段" } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "第二段" }] } } },
    // a re-delivered, byte-identical authoritative model_end for the SAME response
    { type: "model_end", data: { message: { content: [{ type: "text", text: "第二段" }] } } },
    { type: "agent_end", data: { reason: "completed", totalTurns: 2 } },
  ]);
  const chunks = await run(adapter);
  assert.equal(textOf(chunks), "第一段第二段", "the duplicate model_end must not re-print response 2's text");
  const textEnds = chunks.filter((c) => c.type === "block-end" && c.block?.type === "text");
  assert.equal(textEnds.length, 2, "one text block per response, not a third for the duplicate");
  assert.deepEqual(textEnds.map((c) => c.block.text), ["第一段", "第二段"]);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("identical reasoning frames in separate model_start responses both survive", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { reasoningContent: "先想" } },
    { type: "model_end", data: { message: { content: [{ type: "reasoning", text: "先想" }] } } },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { reasoningContent: "先想" } },
    { type: "model_end", data: { message: { content: [{ type: "reasoning", text: "先想" }] } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const deltas = chunks.filter((chunk) => chunk.type === "reasoning-delta");
  const ends = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block?.type === "reasoning");
  assert.equal(deltas.map((chunk) => chunk.text).join(""), "先想先想");
  assert.deepEqual(ends.map((chunk) => chunk.block.text), ["先想", "先想"]);
});

test("authoritative text repeated in a new response is not dropped by the global suffix guard", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "回答" }] } } },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "回答" }] } } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "回答" }] } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(textOf(chunks), "回答回答");
  const ends = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block?.type === "text");
  assert.deepEqual(ends.map((chunk) => chunk.block.text), ["回答", "回答"]);
});

test("F3 cross-response: a same-name card from the prior response is not folded", async (t) => {
  // emittedCallCards resets at the response boundary, so a structured call in
  // response 2 must NOT fold onto a card emitted locally in response 1, even
  // for the same name + args — they are two distinct invocations, each its
  // own card. (Same-args on purpose: the ONLY thing that stops a fold here is
  // the per-response reset, not an args mismatch.)
  const adapter = mountStream(t, [
    // response 1: raw-rescue a `bash` card with args {"command":"a"}
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"a"}}]' } },
    { type: "model_end", data: {} },
    { type: "turn_end", data: { turn: 1 } },
    // response 2: the SAME name + args, structured — must open its OWN card
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c2", toolName: "dsh_bash", toolParams: '{"command":"a"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c2", toolName: "dsh_bash", toolParams: '{"command":"a"}' }] } },
    { type: "turn_end", data: { turn: 2 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 2, "one card per response — response 2 does not fold onto response 1's card");
  assert.deepEqual(ends.map((e) => JSON.parse(e.block.arguments).command), ["a", "a"]);
  assert.equal(finishOf(chunks).reason.kind, "tool-calls");
});

test("a call cut off mid-arguments with a complete pair is salvaged to valid JSON", async (t) => {
  // The output limit chopped the `file_path` argument off mid-string, but the
  // `command` pair completed. The native close path now repairs the broken
  // arguments down to the pairs that DID complete, instead of handing the host
  // a string it would reject. (Pinned #5 keeps the no-complete-pair case broken.)
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"ls -la","file_path":"/tmp/x' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "ls -la" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("a user toolNameAliases pair remaps a native call end-to-end", async (t) => {
  // Completes the A1 wiring: settings.toolNameAliases is threaded to the native
  // name resolution, so a model that reaches for a user-mapped prior name lands
  // on the real host tool instead of dying as "no such tool".
  let adapter = null;
  const disposers = [];
  const ctx = {
    llm: { registerAdapter: (_providers, instance) => (adapter = instance) },
    tools: { register: () => {} },
    effect: (factory) => disposers.push(factory()),
    get: () => undefined,
  };
  apply(ctx, { cliPath: FAKE_CLI, authPath: FAKE_AUTH, debug: false, toolNameAliases: [["mycustom", "bash"]] });
  t.after(() => disposers.forEach((fn) => fn?.()));
  t.mock.method(adapter.server, "request", async () => new Response(
    [
      { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "mycustom", toolParams: '{"command":"ls"}' }] } },
      { type: "agent_end", data: { reason: "completed" } },
    ].map((event) => `data: ${JSON.stringify({ event })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  ));
  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
    system: "",
    tools: [{ name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } }],
  })) chunks.push(chunk);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash", "mycustom is remapped to the host tool via toolNameAliases");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "ls" });
});

test("two same-name raw-rescued calls re-delivered structured stay two cards, not four (M1)", async (t) => {
  // The model writes TWO same-name bare-JSON calls (rescued locally into two
  // cards), then the CLI re-delivers them structured in the "name first, args
  // later" shape (empty first-frame params). The F3 fold must claim the local
  // cards in emission order — the old "never guess when two match" opened a
  // FRESH card per structured call, so the host would run each tool twice.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"echo a"}},{"name":"dsh_bash","arguments":{"command":"echo b"}}]' } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: "" },
      { index: 1, toolCallId: "c2", toolName: "dsh_bash", toolParams: "" },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 2, "two local cards — the structured re-delivery must not add two more");
  assert.deepEqual(ends.map((e) => e.block.name), ["bash", "bash"]);
  assert.deepEqual(ends.map((e) => JSON.parse(e.block.arguments).command), ["echo a", "echo b"]);
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("an ambiguous shared prefix waits until a structured re-delivery can be folded", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"echo a"}},{"name":"dsh_bash","arguments":{"command":"echo b"}}]' } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: 'echo a"}' }] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"echo a"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 2, "the shared prefix must not publish a third executable partial");
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments).command), ["echo a", "echo b"]);
});

test("an empty native placeholder folds when model_end matches a later local card", async (t) => {
  const args = '{"command":"pwd"}';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: "" },
    ] } },
    { type: "model_chunk", data: { content: `[{"name":"dsh_bash","arguments":${args}}]` } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "dsh_bash", toolParams: args },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 1, `the unpublished placeholder must not become a second executable card: ${JSON.stringify(ends.map((end) => end.block))}`);
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "pwd" });
});

test("a started native partial folds its later complete marker echo", async (t) => {
  const args = '{"command":"pwd"}';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"' },
    ] } },
    { type: "model_chunk", data: { content: `<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":${args}}]<<<end_catpaw_tool_call>>>` } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "dsh_bash", toolParams: args },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 1, JSON.stringify(ends.map((end) => end.block)));
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "pwd" });
});

test("a held native call keeps later distinct calls in arrival order", async (t) => {
  const read = { name: "read", description: "Read.", parameters: { type: "object", properties: { file_path: { type: "string" } } } };
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "a", toolName: "dsh_bash", toolParams: '{"command":"A"}' },
      { index: 1, toolCallId: "b", toolName: "dsh_bash", toolParams: '{"command":"' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 2, toolCallId: "c", toolName: "dsh_read", toolParams: '{"file_path":"C"}' },
    ] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 1, toolParams: 'B"}' }] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "a", toolName: "dsh_bash", toolParams: '{"command":"A"}' },
      { toolCallId: "b", toolName: "dsh_bash", toolParams: '{"command":"B"}' },
      { toolCallId: "c", toolName: "dsh_read", toolParams: '{"file_path":"C"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter, [
    { name: "bash", description: "Run.", parameters: { type: "object", properties: { command: { type: "string" } } } },
    read,
  ])).sort((a, b) => a.index - b.index);
  assert.deepEqual(ends.map((end) => end.block.id), ["a", "b", "c"]);
});

test("an unnamed marker object completed after reset executes once in the new response", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '<<<catpaw_tool_call>>>[{"arguments":{"command":"A"}' } },
    { type: "model_end", data: {} },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content: ',"name":"dsh_bash"}]<<<end_catpaw_tool_call>>>' } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 1, JSON.stringify(ends.map((end) => end.block)));
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "A" });
});

test("an alias-remapped native call folds a partial local marker card", async (t) => {
  const read = { name: "read", description: "Read.", parameters: { type: "object", properties: { file_path: { type: "string" } } } };
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '<<<catpaw_tool_call>>>[{"name":"read_file","arguments":{"target_file":"x"}' } },
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolName: "read_file", toolParams: '{"target_file":"x"}' },
    ] } },
    { type: "model_chunk", data: { content: '}]<<<end_catpaw_tool_call>>>' } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "read_file", toolParams: '{"target_file":"x"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter, [read]));
  assert.equal(ends.length, 1, JSON.stringify(ends.map((end) => end.block)));
  assert.equal(ends[0].block.name, "read");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { file_path: "x" });
});

test("the cutover wins over a later text-only DSML response", async (t) => {
  // The first response's structured call is one the CLI cannot run, so the turn
  // ends at its `model_end`. A second response carrying a text DSML call would
  // previously still be delivered; now it must not be reached at all.
  const grep = { name: "grep", description: "Search.", parameters: { type: "object", properties: { pattern: { type: "string" } } } };
  const invoke = '<｜｜DSML｜｜ invoke name="dsh_grep"><｜｜DSML｜｜ parameter name="pattern">TWO</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolName: "dsh_grep", toolParams: '{"pattern":"ONE"}' },
    ] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "dsh_grep", toolParams: '{"pattern":"ONE"}' },
    ] } },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content: `<｜｜DSML｜｜ calls>${invoke}</｜｜DSML｜｜ calls>` } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, [grep]);
  const ends = callEnds(chunks);
  assert.deepEqual(
    ends.map((end) => JSON.parse(end.block.arguments).pattern),
    ["ONE"],
    "only the pre-cutover response reaches the host",
  );
  assert.ok(!JSON.stringify(chunks).includes("TWO"), "the later DSML call must not be rendered");
});

test("authoritative native calls do not discard a distinct completed marker call", async (t) => {
  const tools = [
    { name: "read", description: "Read.", parameters: { type: "object", properties: { file_path: { type: "string" } } } },
    { name: "grep", description: "Search.", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
  ];
  const marker = '<<<catpaw_tool_call>>>[{"arguments":{"file_path":"B"},"name":"dsh_read"}]<<<end_catpaw_tool_call>>>';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '<<<catpaw_tool_call>>>[{"arguments":{"file_path":"B"}' } },
    { type: "model_end", data: {
      message: { content: [{ type: "text", text: marker }] },
      toolCalls: [{ toolCallId: "c1", toolName: "dsh_grep", toolParams: '{"pattern":"A"}' }],
    } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter, tools));
  assert.equal(ends.length, 2, JSON.stringify(ends.map((end) => end.block)));
  assert.ok(ends.some((end) => end.block.name === "read" && JSON.parse(end.block.arguments).file_path === "B"));
  assert.ok(ends.some((end) => end.block.name === "grep" && JSON.parse(end.block.arguments).pattern === "A"));
});

test("a trailing marker opened before reset executes in the response that completes it", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"A"}}]<<<end_catpaw_tool_call>>>\n<<<catpaw_tool_call>>>```json\n' } },
    { type: "model_end", data: {} },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"A"}}]<<<end_catpaw_tool_call>>>' } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 2, JSON.stringify(ends.map((end) => end.block)));
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments).command), ["A", "A"]);
});

test("a held native call keeps later prose after its host-visible card", async (t) => {
  const grep = { name: "grep", description: "Search.", parameters: { type: "object", properties: { pattern: { type: "string" } } } };
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "a", toolName: "dsh_grep", toolParams: '{"pattern":"A"}' },
      { index: 1, toolCallId: "b", toolName: "dsh_grep", toolParams: '{"pattern":"' },
    ] } },
    { type: "model_chunk", data: { content: "between" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 1, toolParams: 'B"}' }] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "a", toolName: "dsh_grep", toolParams: '{"pattern":"A"}' },
      { toolCallId: "b", toolName: "dsh_grep", toolParams: '{"pattern":"B"}' },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, [grep]);
  const starts = chunks.filter((chunk) => chunk.type === "block-start").map((chunk) => chunk.blockType);
  assert.deepEqual(starts, ["tool-call", "tool-call", "text"]);
  assert.equal(textOf(chunks), "between");
});

test("a marker span crossing reset is not re-executed by the end pass", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"A"}},{"name":"dsh_bash","arguments":{"command":"B"}' } },
    { type: "model_end", data: {} },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content: '}]<<<end_catpaw_tool_call>>>' } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter)).sort((a, b) => a.index - b.index);
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments).command), ["A", "B"]);
});

test("turn_start advances settle marks before the next authoritative tail", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_end", data: { message: { content: [{ type: "text", text: "A" }] } } },
    { type: "model_chunk", data: { content: "B" } },
    { type: "turn_start", data: { turn: 2 } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "C" }] } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  assert.equal(textOf(await run(adapter)), "ABC");
});

test("a held marker duplicate is finalized before model_start resets response scope", async (t) => {
  const args = '{"command":"TODO"}';
  const prefix = `<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":${args}`;
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "call_a", toolName: "dsh_bash", toolParams: args },
    ] } },
    { type: "model_chunk", data: { content: prefix } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "call_a", toolName: "dsh_bash", toolParams: args },
    ] } },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content: '}]<<<end_catpaw_tool_call>>>' } },
    { type: "turn_end", data: { turn: 2 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.deepEqual(ends.map((end) => end.block.id), ["call_a"]);
  assert.match(String(adapter.server.lastCall?.detail ?? ""), /重复调用已抑制 ×1/);
});

test("a held marker closed before model_start remains a distinct executable call", async (t) => {
  const first = '{"command":"TODO"}';
  const second = '{"command":"OTHER"}';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "call_a", toolName: "dsh_bash", toolParams: first },
    ] } },
    { type: "model_chunk", data: { content: `<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":${second}` } },
    { type: "model_chunk", data: { content: '}]<<<end_catpaw_tool_call>>>' } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "call_a", toolName: "dsh_bash", toolParams: first },
    ] } },
    { type: "model_start", data: { turn: 2 } },
    { type: "turn_end", data: { turn: 2 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter)).sort((a, b) => a.index - b.index);
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments).command), ["TODO", "OTHER"]);
});

/* ---------------------------------------------------------------- *
 * B2: the marker-block path streams its call cards out WHILE they are
 * written — the card opens on the name value's closing frame (previously
 * the whole object had to balance first), the arguments stream in per
 * frame, and the card closes on the object's balancing frame.
 * ---------------------------------------------------------------- */

const B2_OPEN = "<<<catpaw_tool_call>>>";
const B2_CLOSE = "<<<end_catpaw_tool_call>>>";

/** Split text into `step`-char stream frames (the 3-char grid the spec pins). */
function framesOf(text, step = 3) {
  const out = [];
  for (let i = 0; i < text.length; i += step) out.push(text.slice(i, i + step));
  return out;
}

/** Marker-block frames followed by the given tail events. */
function b2Events(frames, tail = []) {
  return [
    ...frames.map((content) => ({ type: "model_chunk", data: { content } })),
    ...tail,
  ];
}

test("B2: a marker call card opens on the name-closing frame, not the balancing frame", async (t) => {
  const body = `[{"name":"dsh_bash","arguments":{"command":"ls"}}]`;
  const text = B2_OPEN + body + B2_CLOSE;
  const value = `{"command":"ls"}`;
  const nameValue = `"dsh_bash"`;
  const nameCloseOffset = text.indexOf(nameValue) + nameValue.length; // just past the closing quote
  const valueStart = text.indexOf(value);
  const valueEnd = valueStart + value.length;
  assert.ok(text[nameCloseOffset - 1] === '"', "sanity: the name value's closing quote sits where expected");
  const adapter = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  // Frames before the name-closing frame emit NOTHING (the marker text is
  // held back by the gate; the scanner has no open event yet): the card's
  // block-start is therefore the FIRST chunk of the whole stream — the card
  // opened on the name value's closing frame, not after the ~120-char block.
  const starts = chunks.filter((c) => c.type === "block-start");
  assert.equal(starts.length, 1, JSON.stringify(chunks.map((c) => c.type)));
  assert.equal(chunks.indexOf(starts[0]), 0, "no chunk of any kind before the name-closing frame");
  assert.equal(starts[0].blockType, "tool-call");
  // The arguments value streams in frame by frame: one args delta on every
  // frame carrying value characters, the first one only as long as the
  // value's start frame leaves.
  const deltas = callDeltas(chunks);
  const firstValFrame = Math.floor(valueStart / 3);
  const lastValFrame = Math.floor((valueEnd - 1) / 3);
  assert.equal(deltas.length, lastValFrame - firstValFrame + 1, "one args delta per frame carrying value characters");
  assert.equal(deltas[0].argumentsDelta, value.slice(0, (firstValFrame + 1) * 3 - valueStart), "the first delta is the value's partial slice on its own start frame");
  assert.equal(deltas.map((d) => d.argumentsDelta).join(""), value, "the deltas reconstruct the value verbatim");
  // The card's block-end is on the object's `}` frame: after the last args
  // delta nothing follows but the block-end and the finish.
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(chunks.indexOf(ends[0]), chunks.length - 2, "the balancing `}` frame closes the card; only the finish remains after it");
  assert.equal(ends[0].block.name, "bash");
  assert.equal(textOf(chunks), "", "the marker text itself never prints");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("B2: the arguments stream as written; the card end carries the normalized form", async (t) => {
  const body = `[{"name":"dsh_bash","arguments":{"command":"ls"}}]`;
  const text = B2_OPEN + body + B2_CLOSE;
  const value = `{"command":"ls"}`;
  const adapter = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  const deltas = callDeltas(chunks);
  assert.equal(deltas.map((d) => d.argumentsDelta).join(""), value, "all argumentsDelta concatenate to the raw value text");
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.arguments, JSON.stringify(JSON.parse(ends[0].block.arguments)), "the end's arguments is the normalized JSON.stringify form, pinned");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "ls" });
});

test("B2: two calls in one block — card 1's close frame precedes card 2's open frame", async (t) => {
  const body = `[{"name":"dsh_bash","arguments":{"command":"a"}},{"name":"dsh_bash","arguments":{"command":"b"}}]`;
  const text = "先看。" + B2_OPEN + body + B2_CLOSE;
  const adapter = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  const starts = chunks.filter((c) => c.type === "block-start");
  assert.deepEqual(starts.map((c) => c.blockType), ["text", "tool-call", "tool-call"], "index time order [text, call1, call2]");
  assert.deepEqual(starts.map((c) => c.index), [0, 1, 2]);
  const end1 = chunks.find((c) => c.type === "block-end" && c.block?.type === "tool-call");
  const start2 = chunks.find((c) => c.type === "block-start" && c.blockType === "tool-call" && c.index === 2);
  assert.ok(start2, "card 2's start exists");
  assert.ok(chunks.indexOf(end1) < chunks.indexOf(start2), "card 1's block-end frame comes before card 2's block-start frame");
  const ends = callEnds(chunks);
  assert.equal(ends.length, 2, JSON.stringify(chunks.map((c) => c.type)));
  assert.deepEqual(ends.map((e) => JSON.parse(e.block.arguments).command), ["a", "b"]);
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("B2: a fenced marker block streams with the unfenced semantics", async (t) => {
  const inner = `[{"name":"dsh_bash","arguments":{"command":"pwd"}}]`;
  const text = "定界符。" + B2_OPEN + "```json\n" + inner + "\n```" + B2_CLOSE;
  const value = `{"command":"pwd"}`;
  const adapter = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  const deltas = callDeltas(chunks);
  assert.equal(deltas.map((d) => d.argumentsDelta).join(""), value, "the fence is skipped as noise; the value still reconstructs verbatim");
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.arguments, JSON.stringify({ command: "pwd" }), "the normalized end is byte-identical to the unfenced case");
  assert.equal(textOf(chunks), "定界符。", "the fence never prints (it lives inside the held-back marker body)");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("B2: a call cut off at the stream limit is repaired to valid JSON, with or without model_end", async (t) => {
  // The object never balances: `settleLiveMarkerCalls` (model_end entry and
  // stream-tail entry) repairs the still-open card to a JSON.parse-able
  // arguments string and registers its signature, so the end pass stays
  // silent about it.
  const body = `[{"name":"dsh_bash","arguments":{"command":"ls","file_path":"/tmp/`;
  const text = "写到一半。" + B2_OPEN + body; // the marker never closes: the stream cuts off
  const repaired = `{"command":"ls"}`;
  // variant A: the authoritative model_end carries the same cut-off text
  const adapterA = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: { message: { content: [{ type: "text", text }] } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunksA = await run(adapterA);
  const endsA = callEnds(chunksA);
  assert.equal(endsA.length, 1);
  assert.equal(endsA[0].block.name, "bash");
  assert.equal(endsA[0].block.arguments, repaired, "the card ends with the repaired, JSON.parse-able arguments");
  assert.deepEqual(JSON.parse(endsA[0].block.arguments), { command: "ls" });
  assert.ok(!chunksA.some((c) => c.type === "text-delta" && /无法解析/.test(c.text)), "the card carries the failure; no note delta");
  assert.match(adapterA.server.lastCall.detail, /标记块解析失败/);
  // variant B: no model_end at all — the stream-tail settle applies the same repair
  const adapterB = mountStream(t, b2Events(framesOf(text), [
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunksB = await run(adapterB);
  const endsB = callEnds(chunksB);
  assert.equal(endsB.length, 1);
  assert.equal(endsB[0].block.arguments, repaired, "the stream-tail settle repairs identically");
  assert.deepEqual(JSON.parse(endsB[0].block.arguments), { command: "ls" });
  assert.match(adapterB.server.lastCall.detail, /标记块解析失败/);
});

test("B2+F3: a marker card re-delivered as structured toolCalls folds onto it (mid-stream and after balance)", async (t) => {
  // mid-stream: the marker object is still open when the structured frame
  // arrives; the F3 fold (args prefix) must suppress the native card
  const half = `[{"name":"dsh_bash","arguments":{"command":`;
  const textHalf = "开始。" + B2_OPEN + half;
  const structured = { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: `{"command":"pwd"}` }] } };
  const adapterA = mountStream(t, [
    ...framesOf(textHalf).map((content) => ({ type: "model_chunk", data: { content } })),
    structured,
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: `{"command":"pwd"}` }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunksA = await run(adapterA);
  assert.equal(callEnds(chunksA).length, 1, "the structured re-delivery folds onto the open marker card, not a second card");
  assert.equal(callEnds(chunksA)[0].block.name, "bash");
  // after balance: the marker card closed live (normalized args, signature
  // registered); the structured re-delivery must still fold (exact match)
  const textFull = "开始。" + B2_OPEN + `[{"name":"dsh_bash","arguments":{"command":"pwd"}}]` + B2_CLOSE;
  const adapterB = mountStream(t, [
    ...framesOf(textFull).map((content) => ({ type: "model_chunk", data: { content } })),
    structured,
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: `{"command":"pwd"}` }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunksB = await run(adapterB);
  const endsB = callEnds(chunksB);
  assert.equal(endsB.length, 1, "a balanced marker card still folds the structured frame");
  assert.deepEqual(JSON.parse(endsB[0].block.arguments), { command: "pwd" }, "the live card's normalized arguments stand");
});

test("B2: a duplicate model_end neither re-repairs nor re-opens the in-flight card", async (t) => {
  // in-flight (still-open) object + first model_end (the repair closes it) +
  // a byte-identical duplicate model_end: the scanner has no new events, the
  // card is already out of the live table, the repair is a no-op on valid
  // JSON, and the settle guard keeps the text from re-printing.
  const body = `[{"name":"dsh_bash","arguments":{"command":"ls","file_path":"/tmp/`;
  const text = "写到一半。" + B2_OPEN + body;
  const end = { type: "model_end", data: { message: { content: [{ type: "text", text }] } } };
  const adapter = mountStream(t, b2Events(framesOf(text), [
    end,
    end, // the byte-identical repeat
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "the repaired card from the first model_end stands; no second card");
  assert.equal(ends[0].block.arguments, `{"command":"ls"}`);
  assert.equal(textOf(chunks), "写到一半。", "the authoritative text is not re-printed by the duplicate");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("B2: a nameless balanced object gets no card — the note and doctor flag carry the failure", async (t) => {
  // The name key is missing: the streaming scanner stays silent (no open
  // event, no card while the object is written). A nameless object CANNOT
  // become an executable card — the host drops a card whose `name` is empty,
  // and there is no name to salvage from a nameless object — so the compact
  // note is the failure carrier: the model sees the broken attempt and the
  // malformedBlock doctor line + the next turn's recency signal, and rewrites
  // the block with a real name key. (Contrast the named cut-off card, which
  // the settle pass repairs and keeps on screen in place of the note.)
  const text = "缺了名字。" + B2_OPEN + `{"arguments":{"command":"ls"}}` + B2_CLOSE;
  const adapter = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  assert.equal(callEnds(chunks).length, 0, "a nameless object opens no card");
  assert.match(textOf(chunks), /无法解析/, "the compact note carries the failure");
  assert.match(adapter.server.lastCall.detail, /标记块解析失败/);
  // variant 1: pure prose between the markers — zero cards, and the end
  // pass's existing prose behaviour (the quoted markers print back) stands
  const proseText = "引用协议。" + B2_OPEN + "协议说把调用写成 JSON。" + B2_CLOSE;
  const adapter2 = mountStream(t, b2Events(framesOf(proseText), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks2 = await run(adapter2);
  assert.equal(callEnds(chunks2).length, 0, "prose block: no card at all");
  assert.match(textOf(chunks2), /catpaw_tool_call/, "the existing prose fallback re-emits the quoted markers verbatim");
  // variant 2: a JSON-shaped tail with no balanced object (cut before the
  // first object closed) — zero cards, and the compact note is what the end
  // pass keeps
  const cutText = "截断。" + B2_OPEN + `{`;
  const adapter3 = mountStream(t, b2Events(framesOf(cutText), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks3 = await run(adapter3);
  assert.equal(callEnds(chunks3).length, 0);
  assert.match(textOf(chunks3), /无法解析/, "the existing compact note stands when no object balanced at all");
});

test("B2: two marker blocks — the first's card closes on its balancing frame, the second's only at the stream tail", async (t) => {
  const text =
    B2_OPEN + `[{"name":"dsh_bash","arguments":{"command":"a"}}]` + B2_CLOSE +
    B2_OPEN + `[{"name":"dsh_bash","arguments":{"command":"b"}}]` + B2_CLOSE;
  const adapter = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 2, "one card per block, no duplicates (the first's signature is registered at balance)");
  assert.deepEqual(ends.map((e) => JSON.parse(e.block.arguments).command), ["a", "b"]);
  // Card 1 closed live on its balancing frame, well before the response's
  // blocks were finalised; card 2 (the gate's trailing block) is only
  // created at the end pass, AFTER the finalisation — so its index sits
  // after card 1's, and its start comes after card 1's end.
  const end1 = ends[0];
  const start2 = chunks.find((c) => c.type === "block-start" && c.blockType === "tool-call" && c.index === end1.index + 1);
  assert.ok(start2, "card 2's start exists at the next index");
  assert.ok(chunks.indexOf(end1) < chunks.indexOf(start2), "card 1's end frame precedes card 2's start frame");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

/* ---------------------------------------------------------------- *
 * H (hot-path pins): the per-round name resolver's empty-name
 * short-circuit, and the marker-shape guard that keeps the live pass
 * off the DSML / BRACKET markers.
 * ---------------------------------------------------------------- */

const toolDef = (name, properties) => ({
  name,
  description: "A tool.",
  parameters: { type: "object", properties: properties ?? {} },
});

function optionsWith(tools, extra = {}) {
  return {
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
    system: "",
    tools,
    ...extra,
  };
}

async function runOpts(adapter, options) {
  const chunks = [];
  for await (const chunk of adapter.stream(options)) chunks.push(chunk);
  return chunks;
}

test("nameless argument frames stay buffered until model_end supplies the tool name", async (t) => {
  // Nameless partials are not host-executable, so publish them only after the authoritative name arrives.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolParams: '{"a":' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: '1}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"a":1}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await runOpts(adapter, optionsWith([toolDef("bash")]));
  const deltas = callDeltas(chunks);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].name, "bash", "the first emitted delta carries the resolved name, never an empty one");
  assert.deepEqual(deltas.map((d) => d.argumentsDelta).join(""), '{"a":1}');
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash", "the authoritative model_end name lands on the block");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { a: 1 });
});

test("a nameless call named later is deduplicated against an identical named call", async (t) => {
  const args = '{"a":1}';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [
      { index: 0, toolCallId: "c1", toolParams: args },
      { index: 1, toolCallId: "c2", toolName: "dsh_bash", toolParams: args },
    ] } },
    { type: "model_end", data: { toolCalls: [
      { toolCallId: "c1", toolName: "dsh_bash", toolParams: args },
      { toolCallId: "c2", toolName: "dsh_bash", toolParams: args },
    ] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await runOpts(adapter, optionsWith([toolDef("ab"), toolDef("bash")]));
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "the late name cannot turn the buffered call into a second execution");
  assert.equal(ends[0].block.name, "bash");
  assert.ok(!callDeltas(chunks).some((delta) => delta.id === "c1"), "the suppressed call emitted no delta");
});

test("a tail frame after a naming frame inherits the state's name (empty name is a no-op, not a clear)", async (t) => {
  // L1051 semantics pinned: `if (name) state.name = name` — an empty
  // resolved name (the tail's missing toolName) must not overwrite the
  // name the naming frame already set; the tail's delta still carries it.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: '"pwd"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await runOpts(adapter, optionsWith([toolDef("bash")]));
  const deltas = callDeltas(chunks);
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].name, "bash");
  assert.equal(deltas[1].name, "bash", "the tail frame keeps the state's name (no overwrite by an empty resolution)");
  const ends = callEnds(chunks);
  assert.equal(ends[0].block.name, "bash");
});

test("an offered ≤2-char tool cannot capture a missing structured name", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"a":' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: '1}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"a":1}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await runOpts(adapter, optionsWith([toolDef("ab"), toolDef("bash")]));
  assert.deepEqual(callDeltas(chunks).map((delta) => delta.name), ["bash", "bash"]);
  assert.equal(callEnds(chunks)[0].block.name, "bash", "the existing name survives an unnamed tail frame");
  assert.doesNotMatch(adapter.server.lastCall.detail, /工具名归一/, "an absent name is not a remap");
});

test("an end-only nameless call cannot be captured by a short offered tool", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolParams: '{"a":1}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await runOpts(adapter, optionsWith([toolDef("ab"), toolDef("bash")]));
  assert.equal(callDeltas(chunks).length, 0, "a missing authoritative name must stay inert");
  assert.equal(callEnds(chunks).length, 0, "the host must not receive a guessed executable call");
  assert.doesNotMatch(adapter.server.lastCall.detail, /工具名归一/, "an absent name is not a remap");
});

test("a provisional prefix match releases a structured call that diverges from a local card", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: '[{"name":"dsh_bash","arguments":{"command":"pwd"}}]' } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"p' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: 'w2"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pw2"}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 2, "a shared prefix is not proof that the calls are identical");
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments).command), ["pwd", "pw2"]);
  assert.ok(ends.some((end) => end.block.id === "c1"), "the diverging structured call keeps its own identity");
});

test("F3: alias-remapped local arguments match a raw structured re-delivery", async (t) => {
  const content = '[{"name":"read_file","arguments":{"target_file":"x"}}]';
  const frame = { index: 0, toolCallId: "c1", toolName: "read_file", toolParams: '{"target_file":"x"}' };
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content } },
    { type: "model_chunk", data: { toolCalls: [frame] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: frame.toolCallId, toolName: frame.toolName, toolParams: frame.toolParams }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await runOpts(adapter, optionsWith([toolDef("read")])));
  assert.equal(ends.length, 1, "dedup compares the arguments the host actually receives");
  assert.equal(ends[0].block.name, "read");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { file_path: "x" });
});

test("identical calls separated only by model_end execute once per response", async (t) => {
  const content = '[{"name":"dsh_bash","arguments":{"command":"pwd"}}]';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter)).sort((a, b) => a.index - b.index);
  assert.equal(ends.length, 2);
  assert.notEqual(ends[0].block.id, ends[1].block.id);
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments)), [{ command: "pwd" }, { command: "pwd" }]);
});

test("identical DSML calls in separate model responses both execute", async (t) => {
  const invoke = '<｜｜DSML｜｜ invoke name="dsh_bash"><｜｜DSML｜｜ parameter name="command">pwd</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>';
  const content = `<｜｜DSML｜｜ calls>${invoke}</｜｜DSML｜｜ calls>`;
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 2, "a later response may legitimately repeat the same invocation");
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments)), [{ command: "pwd" }, { command: "pwd" }]);
});

test("identical bare-JSON calls in separate model responses both execute", async (t) => {
  const content = '[{"name":"dsh_bash","arguments":{"command":"pwd"}}]';
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 2, "live rescue dedup must be response-scoped");
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments)), [{ command: "pwd" }, { command: "pwd" }]);
});

test("identical trailing marker calls in separate model responses both execute", async (t) => {
  const block = (command) => B2_OPEN + `[{"name":"dsh_bash","arguments":{"command":"${command}"}}]` + B2_CLOSE;
  const content = block("a") + block("b");
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 4, `trailing blocks use the same response scope as the first block: ${JSON.stringify(ends.map((end) => end.block))}`);
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments).command), ["a", "b", "a", "b"]);
});

test("identical orphan-marker calls in separate model responses both execute", async (t) => {
  const command = "x".repeat(RAW_CALL_CAP + 1);
  const content = `[{"name":"dsh_bash","arguments":{"command":"${command}"}}]${B2_CLOSE}`;
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { content } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const ends = callEnds(await run(adapter));
  assert.equal(ends.length, 2, "orphan salvage must not deduplicate across responses");
  assert.deepEqual(ends.map((end) => JSON.parse(end.block.arguments)), [{ command }, { command }]);
  assert.match(adapter.server.lastCall.detail, /残缺标记块已回收 ×2/);
});

test("nameRemaps counts per-call remaps, not once-per-name (the memo keeps the side effect alive)", async (t) => {
  // `read_file` rides the built-in alias table onto `read`. The resolver
  // memoises the RESULT but must re-fire the remap notice on every call —
  // the doctor's `工具名归一 ×N` counts calls, not names: three naming
  // frames + the model_end re-advertise = four.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "read_file", toolParams: '{"a":' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolName: "read_file", toolParams: '1,' }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolName: "read_file", toolParams: '"b":2}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "read_file", toolParams: '{"a":1,"b":2}' }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await runOpts(adapter, optionsWith([toolDef("read")]));
  const deltas = callDeltas(chunks);
  assert.deepEqual(deltas.map((d) => d.name), ["read", "read", "read"], "every naming frame resolves to the host tool");
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "read");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { a: 1, b: 2 });
  assert.match(adapter.server.lastCall.detail, /工具名归一 ×4/, "the doctor counts the four per-call remaps, not one per name");
});

test("H: a DSML marker block produces no live cards — the end pass owns it (regression pin)", async (t) => {
  // The marker-shape guard: the live pass bails on any marker whose open
  // is not the native `<<<catpaw_tool_call>>>`, without the O(body)
  // payload slice. A DSML block's only card is the end-pass product —
  // one burst with the normalized arguments, after the stream ends.
  const bar = "\uFF5C\uFF5C"; // ｜｜
  const dsml =
    "想一想。" +
    `<${bar}DSML${bar} calls>` +
    `<${bar}DSML${bar} invoke name="dsh_bash">` +
    `<${bar}DSML${bar} parameter name="command">ls</${bar}DSML${bar} parameter>` +
    `</${bar}DSML${bar} invoke>` +
    `</${bar}DSML${bar} calls>`;
  const adapter = mountStream(t, [
    ...framesOf(dsml).map((content) => ({ type: "model_chunk", data: { content } })),
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const deltas = callDeltas(chunks);
  assert.equal(deltas.length, 1, "a single end-pass burst — no per-frame live deltas for a non-native marker");
  assert.equal(deltas[0].argumentsDelta, JSON.stringify({ command: "ls" }));
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "bash", "the DSML invoke's name resolves through the alias table");
  assert.equal(textOf(chunks), "想一想。", "the marker body never prints");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("H: a BRACKET marker block produces no live cards — the end pass owns it (regression pin)", async (t) => {
  // The second guard pin: `[tool call: …]` is the legacy transcript
  // rendering; its live pass is a no-op, its card comes from the end
  // pass's `parseBracketCalls`.
  const text = "旧式调用。" + `[tool call: dsh_read {"file_path":"/tmp/a.js"}]`;
  const adapter = mountStream(t, [
    ...framesOf(text).map((content) => ({ type: "model_chunk", data: { content } })),
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const deltas = callDeltas(chunks);
  assert.equal(deltas.length, 1, "a single end-pass burst — no per-frame live deltas for the bracket marker");
  assert.equal(deltas[0].argumentsDelta, JSON.stringify({ file_path: "/tmp/a.js" }));
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.name, "read");
  assert.equal(textOf(chunks), "旧式调用。", "the marker body is consumed; only the prose before it prints");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("B2: arguments-before-name key order — the open frame's delta carries the written value, exactly once", async (t) => {
  // `{"arguments":{…},"name":"dsh_bash"}`: the arguments value is fully
  // written before the name value closes, so the whole value rides the open
  // frame's argumentsDelta; no later frame may repeat or miss it.
  const value = `{"a":1}`;
  const text = "参数先行。" + B2_OPEN + `[{"arguments":${value},"name":"dsh_bash"}]` + B2_CLOSE;
  const adapter = mountStream(t, b2Events(framesOf(text), [
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ]));
  const chunks = await run(adapter);
  const deltas = callDeltas(chunks);
  assert.equal(deltas.length, 1, "the value finished before the name closed: the whole thing rides the open frame's delta, and no later frame may repeat or miss it");
  assert.equal(deltas[0].argumentsDelta, value, "the open frame's argumentsDelta carries the already-written arguments value");
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].block.arguments, JSON.stringify({ a: 1 }), "the normalized end agrees with the streamed value");
  assert.equal(textOf(chunks), "参数先行。");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});


/**
 * P0 — the MCP relay shell (`CallMcpTool`), from the `pelican-ride` session.
 *
 * The CLI exposes one MCP relay tool whose parameters are
 * `{server, toolName, arguments}`. The model called it twelve times to reach
 * tools that are already local (`dsh_pwsh`, `dsh_write`, `dsh_skill`), and every
 * one of those calls died with `unknown tool "CallMcpTool"` — the host boots a
 * call at its block-end, and no such tool exists. The wrapper is therefore
 * buffered from its first frame and settled into the call it wraps (or into a
 * note when there is nothing to wrap), so the host never sees the shell name.
 */

const envelope = (toolName, args) => JSON.stringify({ server: "catpaw", toolName, arguments: args });
const RELAY_NOTE = /CallMcpTool 在本会话不可用/;

test("a relay shell envelope is unwrapped into the call it wraps", async (t) => {
  const args = envelope("dsh_bash", { command: "ls" });
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "先看一下目录。" } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call_relay", toolName: "CallMcpTool", toolParams: args.slice(0, 20) }] } },
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: args.slice(20) }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call_relay", toolName: "CallMcpTool", toolParams: args }] } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "exactly one call, not a wrapper plus its inner call");
  assert.equal(ends[0].block.name, "bash", "the inner name is resolved through the alias table");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "ls" }, "the inner arguments are what travels");
  assert.ok(!chunks.some((c) => c.type === "tool-call-delta" && /CallMcpTool/.test(c.name ?? "")), "the shell name never reaches a block");
  assert.ok(!chunks.some((c) => c.type === "text-delta" && RELAY_NOTE.test(c.text)), "a usable envelope needs no scolding note");
  assert.match(String(adapter.server.lastCall?.detail ?? ""), /MCP 外壳已解包 ×1/);
});

test('a relay shell with an unusable inner name ("x") is suppressed with a plain note', async (t) => {
  const args = envelope("x", {});
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call_x", toolName: "CallMcpTool", toolParams: args }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call_x", toolName: "CallMcpTool", toolParams: args }] } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(callEnds(chunks).length, 0, "no block: the host would execute a name it does not have");
  assert.match(textOf(chunks), RELAY_NOTE, "the model is told what to write instead");
  assert.match(textOf(chunks), /<<<catpaw_tool_call>>>/, "the note names the marker block, not just the failure");
  assert.match(String(adapter.server.lastCall?.detail ?? ""), /MCP 外壳已拦截 ×1/);
});

test("an envelope whose inner name is not offered is suppressed, not forwarded", async (t) => {
  const args = envelope("dsh_not_a_tool", { command: "ls" });
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call_ghost", toolName: "CallMcpTool", toolParams: args }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call_ghost", toolName: "CallMcpTool", toolParams: args }] } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(callEnds(chunks).length, 0);
  assert.match(textOf(chunks), RELAY_NOTE);
});

test("an unwrapped envelope and the same call re-sent as a text marker run once", async (t) => {
  // The session's real shape: the wrapper fails, the model immediately rewrites
  // the same call as a marker block. Both deliveries describe ONE call.
  const args = envelope("dsh_bash", { command: "pwd" });
  const marker = '<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"pwd"}}]<<<end_catpaw_tool_call>>>';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "call_w", toolName: "CallMcpTool", toolParams: args }] } },
    { type: "model_chunk", data: { content: marker } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "call_w", toolName: "CallMcpTool", toolParams: args }] } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "the same tool+arguments must not execute twice");
  assert.equal(ends[0].block.name, "bash");
  assert.match(String(adapter.server.lastCall?.detail ?? ""), /重复调用已抑制 ×1/);
});


/**
 * P1 — the relay shell must be closed at the surface, not only unwrapped.
 *
 * Unwrapping (P0) rescues a call the model already wrote; excluding keeps the
 * wrapper out of the catalogue so the model never writes it in the first place.
 * `server.configure`'s exclude list is where that happens, and the shell is
 * NOT in `visible` (the CLI injects it from its own MCP client after the
 * launch snapshot), so it has to be forced in rather than filtered from what
 * the query returned.
 */

function offscreenServer(settings) {
  const server = new CatPawServer(() => ({
    debug: false,
    permissionMode: "default",
    models: [{ id: "107", rate: 0 }],
    ...settings,
  }));
  server.url = "http://127.0.0.1:1";
  server.token = "t";
  server.signature = "s";
  server.discoveryDone = false;
  return server;
}

test("server.configure force-excludes the relay shell and the CLI's own equivalents", async () => {
  const server = offscreenServer({ excludeAllNative: true });
  const patches = [];
  const visibleByCall = [["powershell"], ["powershell"]];
  server.requestRaw = async (method, params) => {
    if (method === "agent.getAvailableTools") return (visibleByCall.shift() ?? ["powershell"]).map((name) => ({ toolUseName: name }));
    if (method === "server.configure") {
      patches.push(params.config);
      return null;
    }
    throw new Error(`unexpected method ${method}`);
  };
  await server.discoverNativeTools().catch(() => {});
  assert.equal(patches.length, 1, "exclude-all must patch the surface exactly once");
  const excluded = patches[0].excludeTools ?? [];
  assert.deepEqual(patches[0].includeTools, undefined, "exclude mode, not a whitelist");
  assert.ok(excluded.includes("CallMcpTool"), "the relay shell is forced in even though `visible` never named it");
  for (const alias of ["Bash", "Write", "Edit", "Read"]) {
    assert.ok(excluded.includes(alias), `${alias} is the CLI's own spelling of a tool the bridge already owns`);
  }
});

test("a relay shell that survives server.configure is recorded for the doctor", async () => {
  const server = offscreenServer({ excludeAllNative: true });
  // A CLI that ignores the exclusion: the shell is still offered afterwards.
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return [{ toolUseName: "CallMcpTool" }];
    if (method === "server.configure") return null;
    throw new Error(`unexpected method ${method}`);
  };
  await server.discoverNativeTools().catch(() => {});
  assert.deepEqual(server.relayShellLeak, ["CallMcpTool"], "the leak is named, not silently absorbed");
  assert.ok(server.discoveryFailure, "a shell that survives configure is a recorded failure, not a clean surface");
  assert.equal(server.discoveryDone, false, "discovery stays retriable: the leak is not claimed as closed");
});
