import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "./index.js";
import { FAILURE_CODES } from "./lib/adapter.mjs";
import * as promptModule from "./lib/prompt.mjs";
import { callSignatureCounts, repeatedCallSignatures, renderPrompt } from "./lib/prompt.mjs";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";

// The HTTP edge cases of the bridge's `stream()` generator, faked at the server
// layer so the catpaw-cli is never spawned. `authPath: ""` keeps `acquire()` a
// no-op (no credential means `refreshIfStale` returns early), and the request /
// acquire mocks stand in for the real HTTP layer.

function mount(t) {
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
  return adapter;
}

const optionsFor = () => ({
  provider: "catpaw",
  model: "107",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  system: "",
  tools: [{ name: "bash", description: "Run a command.", parameters: { type: "object" } }],
});

/** Consume the generator, but fail (rather than hang) if it stalls. */
async function drain(adapter) {
  const chunks = [];
  const stream = (async () => {
    for await (const chunk of adapter.stream(optionsFor())) chunks.push(chunk);
  })();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("adapter.stream hung (5s watchdog)")), 5000);
  });
  try {
    await Promise.race([stream, timeout]);
  } finally {
    clearTimeout(timer);
  }
  return chunks;
}

const finish = (chunks) => chunks.find((c) => c.type === "finish");
const textOf = (chunks) => chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");

/** `drain` with a caller's options and a longer watchdog (the timer tests need >5s of budget). */
async function drainWith(adapter, options, watchdogMs = 5000) {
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

/** A mount whose settings may override the idle/total timer budgets. */
function mountIdle(t, settingsExtra = {}) {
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

/**
 * A pull-based SSE body that paces its frames at `intervalMs`. With
 * `holdOpen` the stream stays open after the last frame until the abort
 * signal fires; on abort it errors with the signal's REASON — the shape
 * undici's fetch has, so an expired watchdog becomes the read loop's error.
 *
 * Two shapes exist to separate the byte-level counters:
 * `keepAliveOnly` sends `: keep-alive` comments forever (bytes, no frames),
 * `closeAfterHeaders` closes cleanly on the first pull, so the only thing the
 * reader ever sees is `done: true` with an empty value (neither bytes nor
 * frames).
 */
function pacedSseResponse(
  frames,
  { intervalMs = 100, signal = null, holdOpen = false, keepAliveOnly = false, closeAfterHeaders = false } = {},
) {
  const encoder = new TextEncoder();
  let next = 0;
  let keepAlives = 0;
  const MAX_KEEP_ALIVES = 5;
  if (closeAfterHeaders) {
    return new Response(
      new ReadableStream({
        pull(controller) {
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  }
  const failWithAbort = (controller) => {
    try {
      controller.error(signal?.reason ?? new Error("aborted"));
    } catch {
      // intentional: the helper is expected to throw here; the test asserts on it
    }
  };
  // Registered up front, not inside one branch: a body that keeps writing
  // comments can be aborted between two comments, and a listener attached only
  // in the "hold open" branch would never see the (already dispatched) event —
  // the read would then hang until the test watchdog instead of failing.
  const stream = new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        failWithAbort(controller);
        return;
      }
      if (next < frames.length) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ event: frames[next++] })}\n\n`));
      } else if (keepAliveOnly && keepAlives < MAX_KEEP_ALIVES) {
        // Bounded on purpose: an unbounded ticker keeps the event loop alive
        // after the test's watchdog has already fired, which hangs the runner
        // instead of failing it.
        keepAlives += 1;
        // The first comment lands immediately (bytes ARE on the wire), the rest
        // are spaced well past the idle budget.
        await new Promise((resolve) => setTimeout(resolve, keepAlives === 1 ? 0 : intervalMs));
        controller.enqueue(encoder.encode(": keep-alive\n\n"));
      } else if (!holdOpen) {
        controller.close();
      } else {
        signal?.addEventListener("abort", () => failWithAbort(controller), { once: true });
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("a 200 with a null body is a transport error, not a crash or a hang", async (t) => {
  const adapter = mount(t);
  assert.equal(new Response(null).body, null, "sanity: a null-body Response has no body");
  t.mock.method(adapter.server, "request", async () =>
    new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  const chunks = await drain(adapter);
  const end = finish(chunks);
  assert.ok(end, "a finish chunk was emitted");
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "TRANSPORT");
  assert.equal(chunks.filter((c) => c.type === "text-delta").length, 0, "no text was produced");
  assert.equal(chunks.filter((c) => c.type === "usage").length, 0, "no usage was produced");
});

test("a throwing acquire() is a transport error, not a raw throw", async (t) => {
  const adapter = mount(t);
  t.mock.method(adapter.server, "request", async () => new Response("unused", { status: 200 }));
  t.mock.method(adapter.server, "acquire", async () => {
    throw new Error("acquire failed");
  });
  const chunks = await drain(adapter);
  const end = finish(chunks);
  assert.ok(end, "a finish chunk was emitted");
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "TRANSPORT");
});

test("a failed acquire does not release another caller's in-flight slot", async (t) => {
  const adapter = mount(t);
  adapter.server.inflight = 1;
  let releases = 0;
  let requests = 0;
  t.mock.method(adapter.server, "end", () => { releases += 1; });
  t.mock.method(adapter.server, "request", async () => {
    requests += 1;
    return new Response("unused", { status: 200 });
  });
  t.mock.method(adapter.server, "acquire", async () => {
    throw new Error("acquire failed");
  });
  const chunks = await drain(adapter);
  assert.equal(finish(chunks).reason.failure.code, "TRANSPORT");
  assert.equal(releases, 0, "cleanup must not call end() without a successful acquire");
  assert.equal(adapter.server.inflight, 1, "the other caller keeps its slot");
  assert.equal(requests, 0, "a failed acquire sends no agent.start");
});

// C1: the host hands `maxTokens` down from its own agent options, so refusing
// the round made those profiles unusable. The unmapped controls are dropped
// and the round runs; only a control with no mapping is *reported*, never
// fatal.
for (const [control, value] of [["maxTokens", 128], ["temperature", 0], ["stop", ["END"]]]) {
  test(`an unmapped ${control} no longer fails the round: acquire and request still run`, async (t) => {
    const adapter = mount(t);
    let acquires = 0;
    let requests = 0;
    t.mock.method(adapter.server, "acquire", async () => {
      acquires += 1;
    });
    t.mock.method(adapter.server, "request", async () => {
      requests += 1;
      return new Response("unused", { status: 200 });
    });
    const chunks = await drainWith(adapter, { ...optionsFor(), [control]: value });
    const end = finish(chunks);
    assert.ok(end, "the round still finishes");
    assert.equal(acquires, 1, "the credential step runs instead of being short-circuited");
    assert.equal(requests, 1, "agent.start is sent with the control left off the wire");
    if (end.reason.kind === "error") {
      assert.notEqual(
        end.reason.failure.code,
        FAILURE_CODES.unsupportedControls,
        `${control} is not a fatal request-control failure`,
      );
      assert.doesNotMatch(end.reason.failure.message, new RegExp(control));
    }
  });
}

/**
 * A 200 SSE stream that dies mid-read the way undici reports a dropped socket.
 * The first read delivers `frames`; the second read errors the stream (the
 * socket reset). A `pull`-based body is used rather than `start` +
 * `enqueue` + `error`, because erroring synchronously in `start` makes even
 * the first `reader.read()` reject — skipping the frames that a real half
 * stream would have delivered.
 */
function dyingStreamResponse(frames, err) {
  const encoder = new TextEncoder();
  let sent = false;
  const stream = new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode(frames));
      } else {
        controller.error(err);
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** The undici shape for a socket that resets mid-stream. */
function undiciSocketDeath() {
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  return err;
}

test("a mid-stream socket death after progress finishes as STREAM_CLOSED, not a retry", async (t) => {
  const adapter = mount(t);
  const half = `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: "只说到一半。" } } })}\n\n`;
  t.mock.method(adapter.server, "request", async () => dyingStreamResponse(half, undiciSocketDeath()));
  const chunks = await drain(adapter);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  // The chunk above is a semantic frame, so the turn HAD progressed: a retry
  // would replay it. The code is chosen at emission time from the counters,
  // which is why this cannot be a plain TRANSPORT.
  assert.equal(end.reason.failure.code, "STREAM_CLOSED", "progress was made, so the host must not rerun the step");
  // Only the CODE is reclassified: the message and the cause must stay the
  // transport's own words, or the doctor would blame a timeout for a socket
  // fault that really happened.
  assert.match(end.reason.failure.message, /fetch failed|ECONNRESET|other side closed|terminated|socket hang up/i);
  assert.ok(chunks.some((c) => c.type === "text-delta"), "the partial text that arrived is still published");
});

test("a mid-stream socket death before any progress stays a retryable TRANSPORT", async (t) => {
  // Same death, no semantic frame: nothing happened on the wire, so a rerun
  // replays nothing. This is the half of the split that keeps TRANSPORT in
  // the retry table.
  const adapter = mount(t);
  t.mock.method(adapter.server, "request", async () => dyingStreamResponse("", undiciSocketDeath()));
  const chunks = await drain(adapter);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "TRANSPORT", "zero progress is still retryable");
  assert.ok(!end.reason.failure.kind, "no timeout kind belongs to a plain transport fault");
});

test("a backend agent_error is not masked by the socket death that followed", async (t) => {
  const adapter = mount(t);
  const frames =
    `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: "部分回答" } } })}\n\n` +
    `data: ${JSON.stringify({ event: { type: "agent_error", data: { error: "登录态可能已失效" } } })}\n\n`;
  t.mock.method(adapter.server, "request", async () => dyingStreamResponse(frames, undiciSocketDeath()));
  const chunks = await drain(adapter);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "STREAM_CLOSED", "the model_chunk above already made progress");
  assert.match(end.reason.failure.message, /fetch failed/, "the transport error is still named");
  assert.match(end.reason.failure.message, /登录态可能已失效/, "the backend's own agent_error survives, not masked");
});

test("a 401 gateway response finishes as the host's AUTH code", async (t) => {
  const adapter = mount(t);
  t.mock.method(adapter.server, "request", async () =>
    new Response("unauthorized", { status: 401, headers: { "content-type": "application/json" } }),
  );
  const chunks = await drain(adapter);
  assert.equal(finish(chunks).reason.failure.code, "AUTH", "a 401 is the host's AUTH code, not a generic failure");
});

test("a 403 gateway response finishes as the host's ACCOUNT_TOKEN_INVALID code", async (t) => {
  const adapter = mount(t);
  t.mock.method(adapter.server, "request", async () =>
    new Response("forbidden", { status: 403, headers: { "content-type": "application/json" } }),
  );
  const chunks = await drain(adapter);
  assert.equal(finish(chunks).reason.failure.code, "ACCOUNT_TOKEN_INVALID", "a 403 is the host's ACCOUNT_TOKEN_INVALID code");
});

/* ---------------------------------------------------------------- *
 * H2: the lazy idle-watchdog re-arm — behaviour pins at the server
 * layer (the timer itself is a closure; what is observable is WHEN it
 * fires and with what code).
 * ---------------------------------------------------------------- */

test("the lazy idle watchdog does not trip on a continuous sub-1s frame stream", async (t) => {
  // Frames every 100ms, idle budget 2s. The watchdog re-arms at 1-second
  // granularity (the first arm plus ~1s/2s…), so a healthy stream always
  // keeps its timer ≥ the idle budget ahead of the last progress frame.
  // A first-arm-only implementation would have fired at 2s mid-stream.
  const adapter = mountIdle(t, { idleTimeoutMs: 2000, timeoutMs: 30000 });
  const frames = [];
  for (let i = 0; i < 26; i += 1) frames.push({ type: "model_chunk", data: { content: "x" } });
  frames.push({ type: "agent_end", data: { reason: "completed" } });
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse(frames, { intervalMs: 100, signal: opts.signal }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "stop", "no TIMEOUT on a healthy sub-1s frame stream (no early idle trip)");
  assert.ok(chunks.some((c) => c.type === "text-delta"), "the streamed text was published");
});

test("a real gap longer than the idle budget trips the watchdog as an interrupted stream", async (t) => {
  // Three frames (≈0.1s spacing, all inside one lazy re-arm window) then
  // silence: the armed timer (anchored on the LAST ACTUAL re-arm) fires
  // after the idle budget, at most ~1s earlier than the old per-frame
  // semantics — never later.
  //
  // The idle phase means the total budget is unspent, so this is NOT `budget`;
  // and three model_chunks mean the stream delivered work, so this is NOT
  // `silence`. The self-contradictory "idle expiry labelled silence" record is
  // what the four-kind split exists to remove: it reports STREAM_CLOSED as
  // `interrupted`, which is unretryable because those chunks really happened.
  const adapter = mountIdle(t, { idleTimeoutMs: 1000, timeoutMs: 30000 });
  const frames = [0, 1, 2].map((i) => ({ type: "model_chunk", data: { content: `x${i}` } }));
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse(frames, { intervalMs: 100, signal: opts.signal, holdOpen: true }),
  );
  const startedAt = Date.now();
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const elapsedMs = Date.now() - startedAt;
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "STREAM_CLOSED", "progress was already published, so no host retry");
  // The KIND is not on the wire: the host only reads `code` (its failure table
  // is a closed enum), so the distinction travels in the doctor-facing message
  // and telemetry. What must hold end-to-end is that an idle expiry after real
  // work is NOT reported as a budget or a silent stream.
  assert.match(end.reason.failure.message, /断流/, "the reason names a stream that went quiet after working");
  assert.doesNotMatch(end.reason.failure.message, /预算耗尽|未收到任何数据/);
  assert.ok(elapsedMs >= 800, `fired on the idle budget, not earlier (${elapsedMs}ms)`);
  assert.ok(elapsedMs < 5000, `fired on the idle timer, long before the 30s total budget (${elapsedMs}ms)`);
});

test("keep-alives without a single frame are a stall, reported as retryable TRANSPORT", async (t) => {
  // Bytes arrived, so the socket was alive — but not one semantic frame, so the
  // backend produced nothing. `stall`, not `silence` (which is zero bytes).
  // Nothing ever reached the host, so nothing could be replayed by a rerun:
  // the watchdog reports the retryable TRANSPORT code, not STREAM_CLOSED.
  // The keep-alive interval must EXCEED the idle budget, or every comment would
  // re-arm the watchdog and the stream would look healthy forever — which is
  // exactly why a keep-alive-only stream can only be caught when the CLI's
  // heartbeat period is shorter than the budget it is meant to hold open.
  const adapter = mountIdle(t, { idleTimeoutMs: 800, timeoutMs: 30000 });
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([], { intervalMs: 1500, signal: opts.signal, holdOpen: true, keepAliveOnly: true }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "TRANSPORT");
  assert.match(end.reason.failure.message, /仅心跳/, "bytes but no semantics");
});

test("a truly silent stream is silence: zero bytes, zero frames", async (t) => {
  // The fourth corner: the socket stays open and never writes. This is the
  // only shape that may report `silence`, and the only one where a resume
  // could not possibly replay anything.
  //
  // Silence is the FIRST-BYTE layer's job: byte-idle is armed by the first
  // byte and so can never see a stream that never wrote, and semantic-idle
  // would blur "nothing arrived" into "nothing progressed". Both default to
  // minutes, and a thinking turn reads its OWN first-byte window (a reasoning
  // model legitimately takes longer to emit a first token), so this case pins
  // both first-byte keys instead of the old single-idle key.
  const adapter = mountIdle(t, { firstByteTimeoutMs: 800, firstByteThinkingTimeoutMs: 800 });
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([], { intervalMs: 100, signal: opts.signal, holdOpen: true }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  // Zero bytes, zero frames, zero side effects: a rerun cannot replay
  // anything, so this is retryable rather than terminal.
  assert.equal(end.reason.failure.code, "TRANSPORT");
  assert.match(end.reason.failure.message, /未收到任何数据/, "no bytes at all");
});

test("headers then an immediate clean close is an empty response, never a stall", async (t) => {
  // The regression the byte guard exists for: `reader.read()` returning
  // `done: true` with an empty value is a CLOSE, not data. Counting it as data
  // would let a backend that accepts then drops be recorded as `stall` ("it
  // was alive, it just said nothing") on any path that still classifies — and
  // the counters would then lie about a turn that produced zero bytes.
  //
  // Observable outcome: this is a clean short turn, so it reports the retryable
  // EMPTY_RESPONSE and never enters the timeout classifier at all.
  const adapter = mountIdle(t, { idleTimeoutMs: 800, timeoutMs: 30000 });
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([], { intervalMs: 100, signal: opts.signal, closeAfterHeaders: true }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "EMPTY_RESPONSE", "an empty done-read is a short turn, not a stall");
  assert.ok(!end.reason.failure.kind, "no timeout kind is attached to a turn that was never watched");
});

/* ---------------------------------------------------------------- *
 * A1: the result-echo prefilter — the regex's literal opening is
 * `<|DSML|>` (plain ASCII pipe U+007C, NOT the fullwidth ｜ of the
 * DSML_OPEN marker), so the prefilter is a `<|` includes check.
 * ---------------------------------------------------------------- */

test("A1: a tool-result echo is still stripped and counted; other `<|` prose passes through", async (t) => {
  const adapter = mount(t);
  const echo = `<|DSML|>[{ "tool_call_id": "call-1", "is_error": false }]`;
  const frames =
    `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: "工具结果：" } } })}\n\n` +
    `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: echo } } })}\n\n` +
    `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: " <x|y" } } })}\n\n` +
    `data: ${JSON.stringify({ event: { type: "agent_end", data: { reason: "completed" } } })}\n\n`;
  t.mock.method(adapter.server, "request", async () =>
    new Response(frames, { headers: { "content-type": "text/event-stream" } }),
  );
  const chunks = await drain(adapter);
  const text = textOf(chunks);
  assert.ok(!text.includes("tool_call_id"), "the echo itself never prints");
  assert.ok(text.includes("工具结果："), "the prose before the echo is untouched");
  assert.ok(text.includes("x|y"), "the ` <x|y` piece carries no `<|` substring at all, so it takes the includes-false branch (the echo regex is skipped entirely) and passes through verbatim");
  assert.match(adapter.server.lastCall.detail, /工具结果回声已过滤 ×1/, "the stripped-echo count is unchanged");
  assert.equal(finish(chunks).reason.kind, "stop");
});

test("A1: a `<|` piece the echo regex does NOT match passes through uncounted (includes-true, no hit)", async (t) => {
  // The branch the sibling test above leaves open: a piece that DOES carry a
  // `<|` prefix (so the prefilter actually RUNS the echo regex) but is not the
  // `[{"tool_call_id":…}]` result re-shape, so the regex misses. The piece
  // must pass through verbatim and NOT increment the stripped-echo counter —
  // the same count semantics the old always-replace implementation had.
  const adapter = mount(t);
  const piece = "<|DSML|> 散文"; // contains `<|`, but is not the echo form
  const frames =
    `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: piece } } })}\n\n` +
    `data: ${JSON.stringify({ event: { type: "agent_end", data: { reason: "completed" } } })}\n\n`;
  t.mock.method(adapter.server, "request", async () =>
    new Response(frames, { headers: { "content-type": "text/event-stream" } }),
  );
  const chunks = await drain(adapter);
  const text = textOf(chunks);
  assert.ok(text.includes(piece), "the non-echo `<|` piece passes through verbatim (the regex missed, so it is not stripped)");
  assert.doesNotMatch(adapter.server.lastCall.detail, /工具结果回声已过滤/, "the stripped-echo count is 0 (no echo was actually stripped)");
  assert.equal(finish(chunks).reason.kind, "stop");
});

/* ---------------------------------------------------------------- *
 * H4: the precomputed transcript-scan threading — the prompt the
 * adapter renders (with `precomputed` wired in) must stay
 * byte-identical to the renderer's own self-computation.
 * ---------------------------------------------------------------- */

test("H4: the rendered prompt is byte-identical with and without the precomputed scan", async (t) => {
  const adapter = mount(t);
  const repeated = ["r1", "r2", "r3"].map((id) => [
    {
      role: "assistant",
      content: [{ type: "tool-call", id, name: "read", arguments: JSON.stringify({ file_path: "/tmp/main.js" }) }],
    },
    { role: "tool", toolCallId: id, content: [{ type: "text", text: "ok" }] },
  ]);
  const options = {
    provider: "catpaw",
    model: "107",
    messages: [
      { role: "user", content: [{ type: "text", text: "读 /tmp/main.js" }] },
      ...repeated.flat(),
      { role: "user", content: [{ type: "text", text: "再读一次" }] },
    ],
    system: "",
    tools: [{ name: "read", description: "Read a file.", parameters: { type: "object" } }],
  };
  let captured = null;
  t.mock.method(adapter.server, "request", async (_method, params, _opts) => {
    captured = params.content[0].text;
    return new Response(
      `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: "好的。" } } })}\n\n` +
        `data: ${JSON.stringify({ event: { type: "agent_end", data: { reason: "completed" } } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const chunks = await drainWith(adapter, options);
  const settings = adapter.getSettings();
  const independent = renderPrompt(options, settings, { signals: [] });
  assert.ok(captured !== null, "the prompt was captured from the agent.start payload");
  assert.equal(captured, independent, "the adapter's prompt (precomputed wired in) is byte-identical to the self-computing renderer");
  assert.match(independent, /以下调用本会话已同名同参执行过多次：.*×3/, "the reminder names the ×3 signature");
  assert.match(adapter.server.lastCall.detail, /重复调用 ×3/, "the doctor line reads the one entry scan, not a re-scan");
  // Defensive I-C export check: while `repeatedFromSigCounts` is absent the
  // adapter's fallback IS the standalone wrapper (same value by
  // construction); once I-C lands, its one-pass list must equal the
  // wrapper byte for byte on the same snapshot.
  if (typeof promptModule.repeatedFromSigCounts === "function") {
    assert.deepEqual(
      promptModule.repeatedFromSigCounts(callSignatureCounts(options.messages)),
      repeatedCallSignatures(options.messages),
      "I-C's repeatedFromSigCounts equals the standalone wrapper",
    );
  }
  assert.equal(finish(chunks).reason.kind, "stop");
});

// ---------------------------------------------------------------------------
// First-byte window selection, stage reporting, and the switchable layers.
//
// The long first-byte window is the DEFAULT; the short one has to be earned by
// evidence that thinking is off. That inversion is the whole point: an unknown
// thinking state used to be read as "not thinking", handing a deep-CoT request
// the short window and killing it mid-thought.
// ---------------------------------------------------------------------------

/** Windows wide enough that only the layer under test can fire. */
const wideWindows = (overrides = {}) => ({
  firstByteTimeoutMs: 20000,
  firstByteThinkingTimeoutMs: 20000,
  byteIdleTimeoutMs: 20000,
  semanticIdleTimeoutMs: 0,
  hardCapTimeoutMs: 0,
  ...overrides,
});

/** A body that hands over headers and then says nothing at all. */
const silentBody = (t, adapter) =>
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([], { intervalMs: 100, signal: opts.signal, holdOpen: true }),
  );

const frameAt = (i) => ({ type: "model_chunk", data: { content: `x${i}` } });

test('effort "off" is the only state pushed onto the short first-byte window', async (t) => {
  const adapter = mountIdle(t, wideWindows({ firstByteTimeoutMs: 400 }));
  silentBody(t, adapter);
  const chunks = await drainWith(adapter, { ...optionsFor(), reasoningEffort: "off" }, 10000);
  const failure = finish(chunks).reason.failure;
  assert.equal(failure.stage, "connect", "nothing had arrived yet");
  assert.equal(failure.stageCode, "TIMEOUT_FIRST_BYTE");
  assert.equal(failure.windowMs, 400, "the short window is the one that fired");
  assert.match(failure.message, /未收到任何数据/);
});

test("a thinking turn waits on the long first-byte window", async (t) => {
  // Model 107 HAS a thinking parameter, and no effort means the model's own
  // default (thinking on), so this must land on thinkingFirstByteMs.
  const adapter = mountIdle(t, wideWindows({ firstByteTimeoutMs: 300, firstByteThinkingTimeoutMs: 700 }));
  silentBody(t, adapter);
  const startedAt = Date.now();
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const elapsedMs = Date.now() - startedAt;
  const failure = finish(chunks).reason.failure;
  assert.equal(failure.stage, "connect");
  assert.equal(failure.stageCode, "TIMEOUT_THINKING_FIRST_BYTE");
  assert.equal(failure.windowMs, 700);
  assert.ok(elapsedMs >= 600, "did NOT fire on the short window");
});

test("an unknown thinking state falls back to the long first-byte window", async (t) => {
  // "0" (Auto) declares no params at all, so `modelParams` has no `thinking`
  // key — the state is unknown, and unknown must not be read as "off".
  const adapter = mountIdle(t, wideWindows({ firstByteTimeoutMs: 300, firstByteThinkingTimeoutMs: 700 }));
  silentBody(t, adapter);
  const chunks = await drainWith(adapter, { ...optionsFor(), model: "0" }, 10000);
  const failure = finish(chunks).reason.failure;
  assert.equal(failure.stageCode, "TIMEOUT_THINKING_FIRST_BYTE");
  assert.equal(failure.windowMs, 700);
});

test("keep-alives are caught by the semantic layer, never by the byte layer", async (t) => {
  const adapter = mountIdle(t, wideWindows({ byteIdleTimeoutMs: 20000, semanticIdleTimeoutMs: 700 }));
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([], { intervalMs: 200, signal: opts.signal, holdOpen: true, keepAliveOnly: true }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const failure = finish(chunks).reason.failure;
  assert.equal(failure.stageCode, "TIMEOUT_SEMANTIC_IDLE");
  assert.equal(failure.stage, "idle", "bytes had arrived, then it went quiet");
  assert.equal(failure.windowMs, 700);
  assert.match(failure.message, /仅心跳/);
  assert.ok(failure.receivedBytes > 0, "bytes DID arrive — this is not silence");
  assert.ok(failure.heartbeatFrames > 0, "the keep-alives were counted as heartbeat frames");
  assert.equal(failure.frames, 0, "not one typed frame arrived");
});

test("semanticIdleMs = 0 switches the semantic layer off", async (t) => {
  // Same keep-alive-only body, but with the semantic layer disabled: the ONLY
  // thing left that can fire is byte-idle, once the pings stop.
  const adapter = mountIdle(t, wideWindows({ byteIdleTimeoutMs: 900, semanticIdleTimeoutMs: 0 }));
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([], { intervalMs: 100, signal: opts.signal, holdOpen: true, keepAliveOnly: true }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const failure = finish(chunks).reason.failure;
  assert.equal(failure.stageCode, "TIMEOUT_BYTE_IDLE", "semantic-idle never fired");
  assert.equal(failure.windowMs, 900);
  assert.ok(failure.receivedBytes > 0);
});

test("hardCapMs = 0 means no process-level ceiling at all", async (t) => {
  const adapter = mountIdle(t, wideWindows({ hardCapTimeoutMs: 0, byteIdleTimeoutMs: 20000 }));
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([frameAt(0), frameAt(1), { type: "agent_end", data: { reason: "completed" } }], {
      intervalMs: 200,
      signal: opts.signal,
    }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "stop", "a 600ms turn is nowhere near a 0ms cap");
  assert.equal(chunks.filter((c) => c.type === "text-delta").length, 2);
});

test("a timeout report carries the stage, the window and the traffic counters", async (t) => {
  const adapter = mountIdle(t, wideWindows({ byteIdleTimeoutMs: 700 }));
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse([frameAt(0), frameAt(1)], { intervalMs: 100, signal: opts.signal, holdOpen: true }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const failure = finish(chunks).reason.failure;
  assert.equal(failure.stage, "idle");
  assert.equal(failure.stageCode, "TIMEOUT_BYTE_IDLE");
  assert.equal(failure.windowMs, 700, "the armed window is reported, not the default");
  assert.equal(failure.sawAnyData, true);
  assert.ok(failure.receivedBytes > 0, "receivedBytes counts real chunks");
  assert.equal(typeof failure.lastByteElapsedMs, "number");
  assert.equal(typeof failure.lastSemanticElapsedMs, "number");
  assert.ok(failure.semanticFrames >= 2, "the model_chunks were counted as semantic frames");
});

test("the hard cap reports its own stage, not the silence of the layer before it", async (t) => {
  // Step B: `stage` used to have two values, so a runaway turn and a merely
  // quiet one both read as "the backend went silent" — the wrong fix applied to
  // the wrong problem. `hard` is now its own answer, and it wins even though no
  // byte ever arrived (the ceiling is a fact about the turn, not the socket).
  const adapter = mountIdle(t, wideWindows({ hardCapTimeoutMs: 400 }));
  silentBody(t, adapter);
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const failure = finish(chunks).reason.failure;
  assert.equal(failure.stage, "hard");
  assert.equal(failure.stageCode, "TIMEOUT_HARD_CAP");
  assert.equal(failure.sawAnyData, false, "the ceiling fired on a silent stream");
});

test("the local progress tick stays OUT of the transcript (Step C)", async (t) => {
  // The point of C is a clock, not a channel: the protocol has no status frame,
  // and the only in-body shape (a blockquote) is replayed to the model on the
  // next turn. So the tick may show up in the debug log and must NEVER show up
  // as a text-delta — that is the whole contract this test pins.
  const adapter = mountIdle(t, { debug: true, visibility: { progressIntervalMs: 50 } });
  const logged = t.mock.method(console, "error");
  const frames = [0, 1, 2].map((i) => ({ type: "model_chunk", data: { content: `x${i}` } }));
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse(frames, { intervalMs: 70, signal: opts.signal }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const lines = logged.mock.calls.map((call) => call.arguments.map(String).join(" "));
  const ticks = lines.filter((line) => line.includes("[visibility] tick="));
  assert.ok(ticks.length >= 1, "the tick ran while the turn was in flight");
  assert.match(ticks[0], /elapsed=\d+ms/);
  assert.match(ticks[0], /lastEventAgo=\d+ms|lastEventAgo=none/);
  assert.doesNotMatch(textOf(chunks), /visibility/, "no clock leaked into the answer text");
  assert.equal(finish(chunks)?.reason.kind, "stop");
});

test("visibility.progressIntervalMs=0 turns the clock off without touching the turn", async (t) => {
  const adapter = mountIdle(t, { debug: true, visibility: { progressIntervalMs: 0 } });
  const logged = t.mock.method(console, "error");
  const frames = [0, 1].map((i) => ({ type: "model_chunk", data: { content: `y${i}` } }));
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    pacedSseResponse(frames, { intervalMs: 40, signal: opts.signal }),
  );
  const chunks = await drainWith(adapter, optionsFor(), 10000);
  const lines = logged.mock.calls.map((call) => call.arguments.map(String).join(" "));
  assert.equal(lines.filter((line) => line.includes("[visibility]")).length, 0, "0 disables the tick");
  assert.equal(finish(chunks)?.reason.kind, "stop");
});
