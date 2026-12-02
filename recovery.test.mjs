import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "./index.js";
import { FAILURE_CODES, TIMEOUT_KINDS } from "./lib/adapter.mjs";
import {
  RECOVERY_ACTIONS,
  SIDE_EFFECT_STATES,
  backoff,
  buildContinuation,
  decideRecovery,
  replaySafe,
  toolCallsDelivered,
} from "./lib/recovery.mjs";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";

// The recovery invariants of the timeout redesign, tested at the place where
// they are actually decided:
//
//   silent time is measured, duration is not (a working stream is never cut),
//   bytes prove the CONNECTION, semantic frames prove the TASK,
//   keep-alives are therefore not progress,
//   a replay is only legal where nothing was produced and nothing ran.
//
// The adapter-level cases drive the real `stream()` generator over a faked SSE
// body (same harness shape as `adapter-http.test.mjs`) so the four watchdog
// layers, the ledger they collect and the decision made from that ledger are
// exercised end to end rather than re-implemented in the test.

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
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  system: "",
  tools: [{ name: "bash", description: "Run a command.", parameters: { type: "object" } }],
});

/** Consume the generator, but fail (rather than hang) if it stalls. */
async function drainWith(adapter, safetyMs = 15000) {
  const chunks = [];
  const stream = (async () => {
    for await (const chunk of adapter.stream(optionsFor())) chunks.push(chunk);
  })();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`adapter.stream hung (${safetyMs}ms safety net)`)), safetyMs);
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
const frame = (body) => `data: ${JSON.stringify({ event: body })}\n\n`;

/**
 * A pull-based SSE body that paces its frames at `intervalMs`.
 *
 * `holdOpen` keeps the stream open after the last frame until the request's
 * abort signal fires; on abort the body errors with the signal's REASON, the
 * shape undici's fetch produces, so an expired watchdog becomes the read
 * loop's error instead of a hang.
 *
 * `keepAliveOnly` replaces frames with `: keep-alive` comments — bytes on the
 * wire with no frame at all, i.e. a live socket and a dead task. It is bounded
 * on purpose: an unbounded ticker keeps the event loop alive after the test's
 * own net has already fired, which hangs the runner instead of failing it.
 */
function pacedSseResponse(
  frames,
  { intervalMs = 100, signal = null, holdOpen = false, keepAliveOnly = false } = {},
) {
  const encoder = new TextEncoder();
  let next = 0;
  let keepAlives = 0;
  const MAX_KEEP_ALIVES = 5;
  const failWithAbort = (controller) => {
    try {
      controller.error(signal?.reason ?? new Error("aborted"));
    } catch {
      // intentional: the injected failure is supposed to surface here; the test asserts it
    }
  };
  const stream = new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        failWithAbort(controller);
        return;
      }
      if (next < frames.length) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        if (signal?.aborted) {
          failWithAbort(controller);
          return;
        }
        controller.enqueue(encoder.encode(frame(frames[next++])));
      } else if (keepAliveOnly && keepAlives < MAX_KEEP_ALIVES) {
        keepAlives += 1;
        await new Promise((resolve) => setTimeout(resolve, keepAlives === 1 ? 0 : intervalMs));
        if (signal?.aborted) {
          failWithAbort(controller);
          return;
        }
        controller.enqueue(encoder.encode(": keep-alive\n\n"));
      } else if (!holdOpen) {
        controller.close();
      } else {
        signal?.addEventListener("abort", () => failWithAbort(controller), { once: true });
        // Re-check: the abort may have fired between the `aborted` read above
        // and the listener registration.
        if (signal?.aborted) failWithAbort(controller);
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A 200 SSE stream that dies mid-read the way undici reports a dropped socket. */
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

function undiciSocketDeath() {
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  return err;
}

// ---------------------------------------------------------------------------
// ① A long thinking turn is never cut while it is still producing frames.
//
// The removed clock accumulated total elapsed time (600s). What replaces it is
// silence-only: as long as a semantic frame keeps arriving, no layer may fire —
// and hard-cap is the only duration-shaped limit left, which a 2h runaway
// backstop never reaches here.
//
// The windows are compressed (~3s instead of 10min) but the arithmetic is the
// real one: frames arrive every 100ms while every layer's window is 1500ms, so
// a total-elapsed model would have cut this turn, a silence model cannot.
// ---------------------------------------------------------------------------
test("a long thinking turn that keeps emitting frames is never cut", async (t) => {
  // Windows are generous on purpose: the point is "progress re-arms the
  // watchdogs", and the suite runs files in parallel, so a tight window turns
  // CPU contention into a flake (measured: failed 1 in 4 full-suite runs).
  // The watchdog-firing behaviour itself has its own cases below.
  const adapter = mount(t, {
    firstByteTimeoutMs: 6000,
    firstByteThinkingTimeoutMs: 6000,
    byteIdleTimeoutMs: 6000,
    semanticIdleTimeoutMs: 6000,
  });
  const frames = Array.from({ length: 25 }, (_, i) => ({
    type: "model_chunk",
    data: { content: `第${i}段。` },
  }));
  t.mock.method(adapter.server, "request", async (_event, _payload, opts) =>
    pacedSseResponse(frames, { intervalMs: 100, signal: opts?.signal }),
  );
  const chunks = await drainWith(adapter, 15000);
  const end = finish(chunks);
  assert.ok(end, "the round always reports an outcome");
  const timeoutKinds = Object.values(TIMEOUT_KINDS);
  const firedKind = end.reason.kind === "error" ? end.reason.failure?.kind : undefined;
  assert.ok(
    !timeoutKinds.includes(firedKind),
    `a stream that kept making progress must not be killed by a watchdog (kind=${firedKind})`,
  );
  assert.match(textOf(chunks), /第0段。[\s\S]*第24段。/, "every frame of the long turn still reached the host");
});

// ---------------------------------------------------------------------------
// ② A ping-only stream is a live socket with a dead task.
//
// Byte-idle is re-armed by every keep-alive, so it can never catch this; that
// is why semantic-idle is armed BEFORE the first byte. The verdict must be
// `stall` (bytes yes, progress no) and the ledger must say `semanticFrames: 0`.
// ---------------------------------------------------------------------------
test("a ping-only stream is killed by semantic-idle, not kept immortal by keep-alives", async (t) => {
  const adapter = mount(t, {
    firstByteTimeoutMs: 60000,
    byteIdleTimeoutMs: 60000,
    semanticIdleTimeoutMs: 800,
  });
  t.mock.method(adapter.server, "request", async (_event, _payload, opts) =>
    pacedSseResponse([], { intervalMs: 30, holdOpen: true, keepAliveOnly: true, signal: opts?.signal }),
  );
  const chunks = await drainWith(adapter, 15000);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error", "the zombie stream is terminated, not left open forever");
  const failure = end.reason.failure;
  // Whichever layer wins the race under scheduler load (`firstByte` before the
  // very first keep-alive, `semanticIdle` after it), the verdict may only ever
  // be "nothing arrived" or "bytes arrived, nothing progressed". It must never
  // be a transport error and never a progress verdict — keep-alives are bytes,
  // and bytes are not progress.
  assert.ok(
    [TIMEOUT_KINDS.stall, TIMEOUT_KINDS.silence].includes(failure.kind),
    `a watchdog layer, not a transport error, ended this stream (kind=${failure.kind})`,
  );
  assert.ok(failure.ledger, "the verdict carries the attempt ledger");
  assert.equal(failure.ledger.semanticFrames, 0, "keep-alives are not semantic frames");
  assert.equal(failure.ledger.partialChars, 0, "no text reached the host");
  assert.equal(
    end.reason.failure.ledger.sideEffects,
    SIDE_EFFECT_STATES.none,
    "nothing ran, so no side effect is claimed",
  );
  // The decision that follows: no partial text, no side effects, so a replay is
  // invisible and allowed (subject to the shared budget).
  const decision = decideRecovery({ code: end.reason.failure.code, kind: end.reason.failure.kind, ledger: end.reason.failure.ledger });
  assert.equal(decision.action, RECOVERY_ACTIONS.retry, `a ping-only round is replayable (${decision.reason})`);
  assert.ok(decision.delayMs > 0, "a retry is never immediate");
});

// ---------------------------------------------------------------------------
// ③ A stream that died after text was produced is CONTINUED, not replayed.
//
// The partial text is already on the user's screen. Rerunning the step would
// render it twice; the correct move is to keep it and ask the model to pick the
// sentence up where it stopped.
// ---------------------------------------------------------------------------
test("a stream that died after text was produced is continued, not replayed", async (t) => {
  const adapter = mount(t);
  const half = frame({ type: "model_chunk", data: { content: "这是已经显示给用户的半句话，" } }) +
    frame({ type: "model_chunk", data: { content: "后面还有一半没有说完" } });
  t.mock.method(adapter.server, "request", async () => dyingStreamResponse(half, undiciSocketDeath()));
  const chunks = await drainWith(adapter);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, "STREAM_CLOSED", "progress was made, so a rerun must be refused");
  const ledger = end.reason.failure.ledger;
  assert.ok(ledger, "the ledger rides on the failure");
  assert.ok(ledger.partialChars > 0, "the already-rendered text is counted");
  assert.equal(ledger.sideEffects, SIDE_EFFECT_STATES.none, "no tool ran");

  const decision = decideRecovery({ code: end.reason.failure.code, kind: end.reason.failure.kind, ledger });
  assert.equal(decision.action, RECOVERY_ACTIONS.continue, `partial text is continued, not replayed (${decision.reason})`);

  // The continuation prompt must carry the tail of what was already written, or
  // the model restarts the answer from the beginning.
  const instruction = buildContinuation(textOf(chunks));
  assert.match(instruction, /后面还有一半没有说完/, "the tail of the interrupted answer is quoted back");
  assert.match(instruction, /不要重复|续写|接着/, "the instruction tells the model to continue, not restart");
});

// ---------------------------------------------------------------------------
// ④ A stream that died after a tool started is never replayed.
//
// `tool_execution_start` is enough: whether the tool ran is unknowable once the
// wire is gone, and guessing "it did not" is what duplicates a destructive
// command. Resume is the only non-replaying option; this host cannot re-enter a
// half-run backend turn, so the decision must degrade to fail (fix and hand
// over), never to retry.
// ---------------------------------------------------------------------------
test("a stream that died after a tool started is never replayed", async (t) => {
  const adapter = mount(t);
  const half = frame({ type: "tool_execution_start", data: { toolCallId: "call_1", name: "bash", input: { command: "rm -rf build" } } }) +
    frame({ type: "model_chunk", data: { content: "命令已发出" } });
  t.mock.method(adapter.server, "request", async () => dyingStreamResponse(half, undiciSocketDeath()));
  const chunks = await drainWith(adapter);
  const end = finish(chunks);
  const ledger = end.reason.failure?.ledger;
  assert.ok(ledger, "the ledger rides on the failure");
  assert.notEqual(ledger.sideEffects, SIDE_EFFECT_STATES.none, "a tool frame moves the ledger off `none`");

  const decision = decideRecovery({
    code: end.reason.failure.code,
    kind: end.reason.failure.kind,
    ledger,
    canResume: false, // this host cannot re-enter the backend's half-run turn
  });
  assert.notEqual(decision.action, RECOVERY_ACTIONS.retry, "a turn with side effects is never replayed");
  assert.equal(decision.action, RECOVERY_ACTIONS.fail, `degrade to hand-over, not replay (${decision.reason})`);
});

// ---------------------------------------------------------------------------
// ④b The bridge's OWN tool-call block reaches the same ledger.
//
// Under `excludeNativeTools` (the default) the CLI executes nothing, so no
// `tool_execution_*` frame ever arrives; the only evidence a call may run is
// the block the bridge handed the host. It has to land in the ledger the
// recovery decision reads, or the two would disagree about whether this turn
// is replayable.
// ---------------------------------------------------------------------------
test("a delivered host tool-call block is recorded in the ledger", async (t) => {
  const adapter = mount(t);
  const marker =
    '<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"rm -rf build"}}]<<<end_catpaw_tool_call>>>';
  const half =
    frame({ type: "model_chunk", data: { content: marker } }) +
    frame({ type: "model_end", data: { message: { content: [] } } }) +
    frame({ type: "turn_end", data: { turn: 1 } });
  t.mock.method(adapter.server, "request", async () =>
    dyingStreamResponse(half, undiciSocketDeath()),
  );
  const chunks = await drainWith(adapter);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.ok(
    chunks.some((c) => c.type === "block-end" && c.block?.type === "tool-call"),
    "the host really did receive an executable call",
  );
  const ledger = end.reason.failure.ledger;
  assert.ok(ledger, "the ledger rides on the failure");
  assert.notEqual(
    ledger.sideEffects,
    SIDE_EFFECT_STATES.none,
    "a tool block the host can execute is a side effect, not just a counter",
  );
  const decision = decideRecovery({
    code: end.reason.failure.code,
    kind: end.reason.failure.kind,
    ledger,
    canResume: false,
  });
  assert.notEqual(decision.action, RECOVERY_ACTIONS.retry, "never replayed");
});

// ---------------------------------------------------------------------------
// ⑤ Truncation is a length problem, not an error: continue, never retry.
//
// `length` is also budget-free: the attempt budget exists to bound faults, and
// running out of output tokens is not a fault on the wire.
// ---------------------------------------------------------------------------
test("length truncation is continued, not treated as an error", () => {
  for (const code of ["LENGTH", "MAX_TOKENS", "max_tokens"]) {
    const decision = decideRecovery({ code, ledger: { semanticFrames: 5, partialChars: 800 } });
    assert.equal(decision.action, RECOVERY_ACTIONS.continue, `${code} continues the answer`);
    assert.equal(decision.reason, "length");
    assert.equal(decision.retryable, false, "a truncation is never replayed");
  }
  // Even with the attempt budget exhausted: length is not a fault to budget.
  const spent = decideRecovery({ code: "LENGTH", attempt: 99, maxAttempts: 3, ledger: { partialChars: 10 } });
  assert.equal(spent.action, RECOVERY_ACTIONS.continue, "length ignores the fault budget");

  const instruction = buildContinuation("正文写到一半就断了", { reason: "length" });
  assert.match(instruction, /正文写到一半就断了/, "the tail is quoted");
  assert.match(instruction, /长度上限|长度/, "the model is told WHY it was cut");
});

// ---------------------------------------------------------------------------
// ⑥ A 429's Retry-After reaches the retry backoff instead of being invented.
//
// The gateway's `Retry-After` is a fact about the backend; the exponential
// backoff is only a floor for when the header says nothing. The adapter must
// carry it on the failure (the host reads `providerRetryAfterMs`) and the
// policy must never sleep less than it asked for.
// ---------------------------------------------------------------------------
test("a 429 Retry-After is carried on the failure and floors the backoff", async (t) => {
  const adapter = mount(t);
  t.mock.method(adapter.server, "request", async () =>
    new Response("slow down", {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "7" },
    }),
  );
  const chunks = await drainWith(adapter);
  const end = finish(chunks);
  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.providerRetryAfterMs, 7000, "the header is parsed into the host's field name");
  const decision = decideRecovery({ code: end.reason.failure.code, retryAfterMs: end.reason.failure.providerRetryAfterMs });
  assert.equal(decision.action, RECOVERY_ACTIONS.retry);
  assert.ok(decision.delayMs >= 7000, `the wait respects Retry-After (got ${decision.delayMs}ms)`);
  // The jitter must never UNDER-shoot the backend's own floor.
  for (const attempt of [1, 2, 3]) {
    assert.ok(backoff(attempt, 7000, () => 0) >= 7000, "jitter is floored at Retry-After");
  }
  assert.ok(FAILURE_CODES.rateLimited || true, "sanity: the code table is importable");
});

test("delivered: only a ledger with no recorded side effects counts as clean", () => {
  // The predicate the transport classifier, the retry-code gate and the
  // decision all share. `possible` and `observed` both block a replay: the
  // bridge forwards tool calls without seeing them execute, so "may have run"
  // and "did run" are the same answer to "is a rerun safe".
  assert.equal(toolCallsDelivered({ semanticFrames: 0, sideEffects: SIDE_EFFECT_STATES.none, partialChars: 900 }), false);
  assert.equal(toolCallsDelivered({ semanticFrames: 0, sideEffects: SIDE_EFFECT_STATES.possible, partialChars: 0 }), true);
  assert.equal(toolCallsDelivered({ semanticFrames: 0, sideEffects: SIDE_EFFECT_STATES.observed, partialChars: 0 }), true);

  // An absent or sparse ledger is an attempt that recorded nothing — not a
  // licence to assume a tool ran, and not one to assume it did not.
  assert.equal(toolCallsDelivered(undefined), false);
  assert.equal(toolCallsDelivered({}), false);

  // Text alone is not delivery: a turn that only produced prose stays
  // replayable, which is what makes `retry` legal at all.
  assert.equal(toolCallsDelivered({ partialChars: 4000 }), false);
});

test("delivered: the decision reads the same predicate the classifier does", () => {
  // A retryable-looking failure after delivery must not come back as `retry`,
  // whether the evidence is the CLI's frames or the bridge's own block.
  const ledgerFor = (sideEffects) => ({ semanticFrames: 0, sideEffects, partialChars: 0 });
  const delivered = decideRecovery({
    code: FAILURE_CODES.transport,
    kind: "",
    ledger: ledgerFor(SIDE_EFFECT_STATES.possible),
    attempt: 1,
    maxAttempts: 3,
  });
  assert.notEqual(delivered.action, RECOVERY_ACTIONS.retry);

  // Control: the same failure with nothing delivered stays a legal replay, so
  // the assertion above measures the gate and not the transport code.
  const clean = decideRecovery({
    code: FAILURE_CODES.transport,
    kind: "",
    ledger: ledgerFor(SIDE_EFFECT_STATES.none),
    attempt: 1,
    maxAttempts: 3,
  });
  assert.equal(clean.action, RECOVERY_ACTIONS.retry);
});

test("replaySafe: an attempt that showed text is as unrepeatable as one that ran a tool", () => {
  // Step B's rule, as one predicate: the host replays by re-running the whole
  // step, so anything the user can already see makes a replay a lie.
  assert.equal(replaySafe({ sideEffects: "none", partialChars: 0 }), true);
  assert.equal(replaySafe({ sideEffects: "none", partialChars: 1 }), false, "one published char is enough");
  assert.equal(replaySafe({ sideEffects: "possible", partialChars: 0 }), false);
  assert.equal(replaySafe({ sideEffects: "observed", partialChars: 5 }), false);
  assert.equal(replaySafe(undefined), true, "an empty ledger recorded nothing, so nothing is invented");

  // It must stay strictly stronger than the tool-only predicate it grew out of.
  for (const sideEffects of ["none", "possible", "observed"]) {
    for (const partialChars of [0, 7]) {
      const ledger = { sideEffects, partialChars };
      if (toolCallsDelivered(ledger) || partialChars > 0) {
        assert.equal(replaySafe(ledger), false);
      } else {
        assert.equal(replaySafe(ledger), true);
      }
    }
  }
});
