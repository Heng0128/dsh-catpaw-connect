import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "./index.js";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";

/**
 * Drift cutover: the CLI's own agent loop cannot execute anything (its tool
 * registry is empty unless the user opts into `exposedNativeTools`), so a
 * STRUCTURED call it resolves from the model's output is guaranteed to fail —
 * and that failure is written into its conversation as
 * `Tool "…" not found. Available tools: .`, which the next round reads back as
 * "the tool is broken". These tests pin the bridge's answer: end the turn once
 * such a call exists (at `model_end`, when its arguments are final), hand the
 * captured calls to the host complete, and drop the poisoned CLI conversation.
 *
 * The streams here are PACED (one frame per chunk, with a delay): a single-chunk
 * body would let the whole event list drain before any cancellation matters,
 * which is exactly how this class of fault survived so long.
 */

const SESSION_ID = "session-drift-cutover";

function mount(t, settingsExtra = {}) {
  let adapter = null;
  const disposers = [];
  const ctx = {
    llm: { registerAdapter: (_providers, instance) => (adapter = instance) },
    tools: { register: () => {} },
    effect: (factory) => disposers.push(factory()),
    get: () => undefined,
  };
  apply(ctx, { cliPath: FAKE_CLI, authPath: FAKE_AUTH, debug: false, ...settingsExtra });
  t.after(() => disposers.forEach((fn) => fn?.()));
  return adapter;
}

const optionsFor = () => ({
  provider: "catpaw",
  model: "107",
  sessionId: SESSION_ID,
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  system: "",
  tools: [{ name: "bash", description: "Run a command.", parameters: { type: "object" } }],
});

/** One SSE frame per chunk, paced, so a mid-stream cancellation is observable. */
function paced(frames, intervalMs = 4, groupSize = 1) {
  const encoder = new TextEncoder();
  let next = 0;
  return new Response(
    new ReadableStream({
      async pull(controller) {
        if (next < frames.length) {
          await new Promise((resolve) => setTimeout(resolve, intervalMs));
          const group = frames.slice(next, next + groupSize);
          next += groupSize;
          controller.enqueue(
            encoder.encode(group.map((frame) => `data: ${JSON.stringify({ event: frame })}\n\n`).join("")),
          );
        } else {
          controller.close();
        }
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function drain(adapter, options = optionsFor(), watchdogMs = 5000) {
  const chunks = [];
  const stream = (async () => {
    for await (const chunk of adapter.stream(options)) chunks.push(chunk);
  })();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`adapter.stream hung (${watchdogMs}ms watchdog)`)), watchdogMs);
  });
  try {
    await Promise.race([stream, timeout]);
  } finally {
    clearTimeout(timer);
  }
  return chunks;
}

const finishOf = (chunks) => chunks.find((c) => c.type === "finish");
const textOf = (chunks) => chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
const callEnds = (chunks) => chunks.filter((c) => c.type === "block-end" && c.block?.type === "tool-call");

/** Mount + record every JSON-RPC request; serve `frames` for each agent.start. */
function recordRequests(t, adapter, frames, settingsExtra = {}) {
  const requests = [];
  const list = Array.isArray(frames[0]) ? frames : [frames];
  let call = 0;
  t.mock.method(adapter.server, "request", async (method, params) => {
    requests.push({ method, params });
    if (method === "agent.start") return paced(list[Math.min(call++, list.length - 1)]);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: params?.id ?? null, result: { ok: true } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    },
    );
  });
  return requests;
}

const startFrames = () => [
  { type: "model_start", data: { response: 0 } },
  { type: "model_chunk", data: { conversationId: "conv-1", content: "我来执行。" } },
];

test("a foreign structured call cuts the turn at model_end, complete and runnable", async (t) => {
  const adapter = mount(t);
  const frames = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: {
        toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"Get-Location"}' }],
      },
    },
    { type: "model_end", data: {} },
    // Everything after model_end would only arrive because the CLI kept going;
    // none of it may be rendered.
    { type: "model_chunk", data: { content: "这行不该出现。" } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = recordRequests(t, adapter, frames);
  const chunks = await drain(adapter);

  assert.equal(textOf(chunks), "我来执行。", "text before the call survives; text after the cutover does not");
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1, "the captured call is handed to the host");
  assert.equal(ends[0].block.name, "bash");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "Get-Location" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
  assert.ok(
    requests.some((r) => r.method === "agent.stop"),
    "the backend is stopped explicitly (dropping the socket alone leaves it running)",
  );
});

test("P0 regression: arguments streamed in pieces still reach the host whole", async (t) => {
  const adapter = mount(t);
  const frames = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_write", toolParams: '{"path":"a.txt","content":"he' }] },
    },
    // The tail of the same call arrives in the NEXT chunk.
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolParams: 'llo"}' }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_write", toolParams: '{"path":"a.txt","content":"hello"}' }] } },
    { type: "model_chunk", data: { content: "这行不该出现。" } },
  ];
  recordRequests(t, adapter, frames);
  const chunks = await drain(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.deepEqual(
    JSON.parse(ends[0].block.arguments),
    { path: "a.txt", content: "hello" },
    "no half-written argument string may become executable",
  );
});

test("the relay shell is not drift: it keeps its own unwrapping path", async (t) => {
  const adapter = mount(t);
  const frames = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: {
        toolCalls: [
          {
            index: 0,
            toolCallId: "relay-1",
            toolName: "CallMcpTool",
            toolParams: '{"server":"x","toolName":"pwsh","arguments":{"command":"pwd"}}',
          },
        ],
      },
    },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = recordRequests(t, adapter, frames);
  const chunks = await drain(adapter);
  assert.ok(!requests.some((r) => r.method === "agent.stop"), "relay shells must not trigger the cutover");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("an allow-listed native name is not drift, and continuity survives", async (t) => {
  const adapter = mount(t, { exposedNativeTools: ["powershell"] });
  const nativeRound = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "powershell", toolParams: '{"command":"pwd"}' }] },
    },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = recordRequests(t, adapter, [nativeRound, nativeRound]);
  await drain(adapter);
  await drain(adapter);
  const starts = requests.filter((r) => r.method === "agent.start");
  assert.equal(starts.length, 2);
  assert.ok(starts[1].params.conversationId, "a clean round keeps its conversation and is continued");
});

test("marker-block calls are the contract: they never cut the turn short", async (t) => {
  const adapter = mount(t);
  const frames = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: {
        content:
          '执行：\n<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"pwd"}}]<<<end_catpaw_tool_call>>>',
      },
    },
    { type: "model_end", data: {} },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = recordRequests(t, adapter, frames);
  const chunks = await drain(adapter);
  assert.equal(callEnds(chunks).length, 1);
  assert.ok(!requests.some((r) => r.method === "agent.stop"));
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("the late backstop (validation error) still cuts over", async (t) => {
  const adapter = mount(t);
  const frames = [
    ...startFrames(),
    { type: "model_chunk", data: { content: "我试一下。" } },
    { type: "tool_validation_error", data: { toolName: "dsh_skill" } },
    { type: "model_chunk", data: { content: "这行也不该出现。" } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = recordRequests(t, adapter, frames);
  const chunks = await drain(adapter);
  assert.ok(!textOf(chunks).includes("这行也不该出现"));
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.ok(requests.some((r) => r.method === "agent.stop"));
});

test("a cut-over round is never continued: the mapping goes, the next round renders fresh", async (t) => {
  const adapter = mount(t);
  const cleanRound = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: {
        content:
          '执行：\n<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"pwd"}}]<<<end_catpaw_tool_call>>>',
      },
    },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const driftRound = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: { toolCalls: [{ index: 0, toolCallId: "c9", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] },
    },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const cleanAgain = [
    { type: "model_start", data: { response: 0 } },
    { type: "model_chunk", data: { content: "好了。" } },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = recordRequests(t, adapter, [cleanRound, driftRound, cleanAgain]);
  await drain(adapter);
  await drain(adapter);
  await drain(adapter);
  const starts = requests.filter((r) => r.method === "agent.start");
  assert.equal(starts.length, 3);
  assert.equal(starts[0].params.conversationId, undefined, "first round opens a conversation");
  assert.ok(starts[1].params.conversationId, "round 2 continues the round-1 conversation (mapping intact)");
  assert.equal(
    starts[2].params.conversationId,
    undefined,
    "the poisoned conversation is forgotten, so round 3 must not resume it",
  );
});

test("a rewritten argument string is replaced by the authoritative one", async (t) => {
  // The model streamed one command, then `model_end` carried a different one.
  // Keeping the streamed prefix would execute a stale command; the block must
  // carry what the backend finally said.
  const adapter = mount(t);
  const frames = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_pwsh", toolParams: '{"command":"old"}' }] },
    },
    {
      type: "model_end",
      data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_pwsh", toolParams: '{"command":"new"}' }] },
    },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  recordRequests(t, adapter, frames);
  const chunks = await drain(adapter);
  const ends = callEnds(chunks);
  assert.equal(ends.length, 1);
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "new" });
});

test("arguments that never balanced are dropped, not repaired into something runnable", async (t) => {
  const adapter = mount(t);
  const broken = '{"command":"rm -rf /tmp/important';
  const frames = [
    ...startFrames(),
    { type: "model_chunk", data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_pwsh", toolParams: broken }] } },
    { type: "model_end", data: { toolCalls: [{ toolCallId: "c1", toolName: "dsh_pwsh", toolParams: broken }] } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  recordRequests(t, adapter, frames);
  const chunks = await drain(adapter);
  assert.equal(callEnds(chunks).length, 0, "a half-written command must never reach the host");
  // The slot is restated as a text note rather than left as an open tool-call:
  // the host's assembler would otherwise build an executable call out of the
  // deltas alone (first block-end per index wins).
  const textBlocks = chunks.filter((c) => c.type === "block-end" && c.block?.type === "text");
  assert.ok(
    textBlocks.some((end) => String(end.block.text).includes("参数没有写完")),
    "the dropped call leaves a readable note instead of an executable fragment",
  );
});

test("frames bundled into the same TCP chunk after the cutover are dropped too", async (t) => {
  const adapter = mount(t);
  const requests = [];
  t.mock.method(adapter.server, "request", async (method, params) => {
    requests.push({ method, params });
    if (method === "agent.start") {
      return paced(
        [
          ...startFrames(),
          {
            type: "model_chunk",
            data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] },
          },
          { type: "model_end", data: {} },
          { type: "model_chunk", data: { content: "同一 chunk 的后续帧不该出现。" } },
          { type: "agent_end", data: { reason: "completed" } },
        ],
        20,
        3,
      );
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: params?.id ?? null, result: { ok: true } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const chunks = await drain(adapter);
  assert.ok(!textOf(chunks).includes("同一 chunk"), "the remainder of a bundled chunk must not be rendered");
  assert.equal(callEnds(chunks).length, 1);
});

test("a runaway response is cut at the volume cap", async (t) => {
  // Measured on this host: one turn streamed 141 MB (others up to ~450 MB) until
  // the connection died; silence watchdogs never fire while bytes flood in.
  const options = { ...optionsFor(), sessionId: "session-volume-cap" };
  const adapter = mount(t, { timeout: { maxResponseBytes: 400 } });
  const requests = [];
  let call = 0;
  t.mock.method(adapter.server, "request", async (method, params) => {
    requests.push({ method, params });
    if (method === "agent.start") {
      const frames =
        call++ === 0
          ? [{ type: "model_start", data: { response: 0 } },
             { type: "model_chunk", data: { conversationId: "conv-big", content: "x".repeat(5000) } },
             { type: "agent_end", data: { reason: "completed" } }]
          : [{ type: "model_chunk", data: { content: "好了。" } },
             { type: "agent_end", data: { reason: "completed" } }];
      return paced(frames, 5, 1);
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: params?.id ?? null, result: { ok: true } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const first = await drain(adapter, options);
  const failure = finishOf(first)?.reason?.failure;
  assert.equal(failure?.code, "STREAM_CLOSED");
  assert.match(failure?.message ?? "", /数据量超过上限/, "the abort names its cause");

  await drain(adapter, options);
  const starts = requests.filter((r) => r.method === "agent.start");
  assert.equal(starts[1].params.conversationId, undefined, "the flooded conversation is dropped");
});

test("an empty round drops its conversation so the host retry starts clean", async (t) => {
  // Measured on a real step: three in-place retries each reproduced the same
  // "thinking only" output, because the CLI history carried the dangling
  // attempt and the model continued that thought. The retry must land in a
  // fresh conversation.
  const adapter = mount(t);
  const emptyRound = [
    { type: "model_start", data: { response: 0 } },
    { type: "model_chunk", data: { conversationId: "conv-1", reasoningContent: "再检查一遍语法。" } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const cleanRound = [
    { type: "model_start", data: { response: 0 } },
    { type: "model_chunk", data: { content: "好了。" } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = [];
  let call = 0;
  t.mock.method(adapter.server, "request", async (method, params) => {
    requests.push({ method, params });
    if (method === "agent.start") return paced(call++ === 0 ? emptyRound : cleanRound);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: params?.id ?? null, result: { ok: true } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const options = { ...optionsFor(), sessionId: "session-empty-round-quarantine" };
  const first = await drain(adapter, options);
  const finished = finishOf(first);
  assert.equal(
    finished?.reason?.failure?.code,
    "EMPTY_RESPONSE",
    `the empty round is reported as retryable, got ${JSON.stringify(finished)?.slice(0, 200)}`,
  );
  await drain(adapter, options);
  const starts = requests.filter((r) => r.method === "agent.start");
  assert.equal(starts.length, 2);
  assert.ok(starts[0].params.conversationId === undefined, "round 1 opens a conversation");
  assert.equal(
    starts[1].params.conversationId,
    undefined,
    "the retry must not resume the conversation that produced the dangling attempt",
  );
});

test("unpaired marker fragments quarantine the conversation so the loop dies", async (t) => {
  // Measured loop: one stray fragment lands in prose, the backend replays it as
  // an example on every later turn, the model copies the broken shape, fails,
  // retries, and an occasional slip becomes chronic. Quarantining means the
  // next round opens a fresh CLI conversation whose history has no fragment.
  const adapter = mount(t);
  const dirtyRound = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: { content: "我试一下。\n<<<end_catpaw_tool_call>>>" },
    },
    {
      type: "model_end",
      data: {
        message: { content: [{ type: "text", text: "我试一下。\n<<<end_catpaw_tool_call>>>" }] },
      },
    },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const cleanRound = [
    { type: "model_start", data: { response: 0 } },
    { type: "model_chunk", data: { content: "好了。" } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = [];
  let call = 0;
  t.mock.method(adapter.server, "request", async (method, params) => {
    requests.push({ method, params });
    if (method === "agent.start") return paced(call++ === 0 ? dirtyRound : cleanRound);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: params?.id ?? null, result: { ok: true } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  await drain(adapter);
  assert.match(adapter.server.lastCall.detail, /协议残片 ×1/, "the dirty round is flagged");
  await drain(adapter);
  const starts = requests.filter((r) => r.method === "agent.start");
  assert.equal(starts[1].params.conversationId, undefined, "the poisoned conversation is dropped");
});

test("the next round is told why the previous one ended early", async (t) => {
  const adapter = mount(t);
  const driftRound = [
    ...startFrames(),
    {
      type: "model_chunk",
      data: { toolCalls: [{ index: 0, toolCallId: "c1", toolName: "dsh_bash", toolParams: '{"command":"pwd"}' }] },
    },
    { type: "model_end", data: {} },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const cleanFrames = [
    { type: "model_start", data: { response: 0 } },
    { type: "model_chunk", data: { content: "好了。" } },
    { type: "agent_end", data: { reason: "completed" } },
  ];
  const requests = recordRequests(t, adapter, [driftRound, cleanFrames]);
  await drain(adapter);
  await drain(adapter);
  const second = requests.filter((r) => r.method === "agent.start")[1];
  assert.ok(
    JSON.stringify(second.params).includes("原生调用语法"),
    "the correction is restated in the next round's prompt",
  );
});
