import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "./index.js";
import {
  BACKEND_EXHAUSTED_REPORT,
  BACKEND_RETRY_STATUS,
  DEFAULT_MAX_BACKEND_RETRIES,
  FAILURE_CODES,
  TIMEOUT_REPORT,
} from "./lib/adapter.mjs";
import { readSettings } from "./lib/config.mjs";
import { FAKE_AUTH, FAKE_CLI } from "./fixtures/test-env.mjs";

/**
 * Step ⑤ (backend retries are finite AND visible) plus the step ⑥ keys it reads.
 *
 * The invariant under test is narrow and easy to lose in a refactor: a backend
 * that restarts itself must be (a) SAID OUT LOUD while it happens, and (b)
 * capped by a budget of its own — one that cannot be confused with the host's
 * attempt budget, and whose exhaustion aborts WITHOUT discarding the text the
 * user already saw.
 */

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

async function drainWith(adapter, options = optionsFor(), watchdogMs = 8000) {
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

/** An SSE body that delivers every frame immediately, then closes. */
function framesResponse(frames) {
  const payload = frames
    .map((event) => `data: ${JSON.stringify({ event })}\n\n`)
    .join("");
  return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * A pull-based SSE body that delivers one frame per `intervalMs` and — the part
 * that matters here — ERRORS the read with the abort signal's reason, the shape
 * undici's fetch has. Without it an abort would only stop the next HTTP read,
 * while a body that already handed over every byte (one synchronous payload)
 * would keep the loop draining frames that were supposed to be dead. `holdOpen`
 * keeps the stream silent after the last frame instead of closing it, which is
 * how a "configured window fired" test separates the watchdog from EOF.
 */
function abortableBody(frames, { signal, intervalMs = 10, holdOpen = false } = {}) {
  const encoder = new TextEncoder();
  let next = 0;
  const fail = (controller) => {
    try {
      controller.error(signal?.reason ?? new Error("aborted"));
    } catch {
      // intentional: the stream is already errored here; the throw is expected
      /* already closed or errored */
    }
  };
  return new Response(
    new ReadableStream({
      start(controller) {
        signal?.addEventListener("abort", () => fail(controller), { once: true });
      },
      pull(controller) {
        return new Promise((resolve) => {
          setTimeout(() => {
            if (signal?.aborted) {
              fail(controller);
              resolve();
              return;
            }
            if (next < frames.length) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ event: frames[next] })}\n\n`));
              next += 1;
              resolve();
              return;
            }
            if (!holdOpen) {
              try {
                controller.close();
              } catch {
                // intentional: the stream is already closed here; the throw is expected
                /* already closed */
              }
            }
            resolve();
          }, intervalMs);
        });
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const finish = (chunks) => chunks.find((c) => c.type === "finish");
const textOf = (chunks) => chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");

const restart = () => ({ type: "agent_restart", data: { reason: "stalled" } });
const content = (text) => ({ type: "model_chunk", data: { content: text } });

test("⑤ a backend restart is visible in the answer, not just counted", async (t) => {
  const adapter = mount(t, { retry: { maxHostAttempts: 3, maxBackendRetries: 3 } });
  const frames = [content("第一段。"), restart(), content("第二段。"), { type: "agent_end", data: { reason: "completed" } }];
  t.mock.method(adapter.server, "request", async () => framesResponse(frames));

  const chunks = await drainWith(adapter);
  const text = textOf(chunks);
  const end = finish(chunks);

  assert.equal(end.reason.kind, "stop", "one restart inside the budget does not fail the round");
  assert.match(text, /后端本轮无实质进展，已自动重启（第 1\/3 次）/, "the wait is announced to the user");
  assert.match(text, /已生成内容保留/, "the note says the partial answer survives");
  assert.match(text, /第一段/, "the text produced before the restart is still published");
  assert.match(text, /第二段/, "the turn continues after the restart instead of replaying");
});

test("⑤ exhausting the backend budget aborts, keeps the text, and names ITSELF", async (t) => {
  const adapter = mount(t, { retry: { maxHostAttempts: 3, maxBackendRetries: 2 } });
  const frames = [
    content("草稿甲。"),
    restart(),
    content("草稿乙。"),
    restart(),
    content("草稿丙。"),
    restart(), // spent = 3 > maxBackendRetries = 2 → abort HERE, before anything else lands
  ];
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    abortableBody(frames, { signal: opts.signal }),
  );

  const chunks = await drainWith(adapter);
  const end = finish(chunks);
  const text = textOf(chunks);

  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, BACKEND_EXHAUSTED_REPORT.code);
  assert.equal(end.reason.failure.code, FAILURE_CODES.streamClosed);
  assert.match(end.reason.failure.message, /后端重试预算耗尽/);
  // The three reports must stay distinguishable: this abort is about the retry
  // budget, never the hard cap and never the total-duration wording that this
  // refactor deleted.
  assert.doesNotMatch(end.reason.failure.message, /安全上限/);
  assert.notEqual(end.reason.failure.message, TIMEOUT_REPORT.label, "must not reuse the hard-cap wording");
  // A timeout KIND would put it back in the timeout bucket; the dedicated kind
  // keeps it a retry verdict that merely shares the "nothing you did wrong" family.
  assert.equal(end.reason.failure.kind, "backendRetryExhausted");
  assert.equal(chunks.filter((c) => c.type === "text-delta").length > 0, true, "phase ① invariant: text is kept");
  assert.match(text, /草稿丙/, "everything produced before the abort stays visible");
  // The frozen ledger travels with the verdict so the HOST decides resume-vs-retry.
  assert.equal(end.reason.failure.sideEffects, "none", "no tool ran, so the replay domain is still empty");
  assert.ok(end.reason.failure.ledger, "the ledger rides on the failure");
});

test("⑤ the abort payload carries the budget DOWN, it does not decide host retries", async (t) => {
  const adapter = mount(t, { retry: { maxHostAttempts: 7, maxBackendRetries: 1 } });
  const frames = [content("甲。"), restart(), content("乙。"), restart(), content("丙。")];
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    abortableBody(frames, { signal: opts.signal }),
  );

  const chunks = await drainWith(adapter);
  const failure = finish(chunks).reason.failure;

  // Two budgets in two layers: the abort fires on the BACKEND count even though
  // the host is allowed seven attempts. If they were one multiplied pool, the
  // host's 7 would have kept this call alive far past the backend's 1.
  assert.equal(failure.maxBackendRetries, 1);
  assert.equal(failure.backendRetries, 2);
  assert.equal(failure.budget.maxHostAttempts, 7);
  assert.equal(failure.budget.maxBackendRetries, 1);
  assert.equal(failure.budget.backoff.baseMs, 1000);
  assert.equal(failure.budget.backoff.capMs, 30000);
  assert.equal(failure.budget.backoff.jitter, "full");
  assert.equal(BACKEND_RETRY_STATUS.kind, "backend-retry");
  assert.equal(DEFAULT_MAX_BACKEND_RETRIES, 3);
});

test("⑥ nested keys win over the flat ones they mirror", () => {
  const settings = readSettings({
    timeout: { byteIdleMs: 1234, hardCapMs: 4321 },
    byteIdleTimeoutMs: 9999,
    hardCapTimeoutMs: 8888,
    retry: { maxBackendRetries: 5, backoff: { jitter: "none" } },
    thinking: { budgetTokens: 4096 },
  });
  assert.equal(settings.timeout.byteIdleMs, 1234, "the grouped key is authoritative");
  assert.equal(settings.timeout.hardCapMs, 4321);
  assert.equal(settings.byteIdleTimeoutMs, 1234, "the flat mirror follows the grouped key");
  assert.equal(settings.hardCapTimeoutMs, 4321);
  assert.equal(settings.retry.maxBackendRetries, 5);
  assert.equal(settings.retry.maxHostAttempts, 3, "unspecified fields fall back to the documented default");
  assert.equal(settings.retry.backoff.jitter, "none");
  assert.equal(settings.thinking.budgetTokens, 4096);
  assert.deepEqual(settings.deprecations, [], "no warning when only new keys are used");
});

test("⑥ the original keys still resolve, and say so out loud exactly once", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const settings = readSettings({ timeoutMs: 900000, idleTimeoutMs: 5000 });

  // `timeoutMs` was the old 600s TOTAL wall; that wall is gone, so an explicit
  // value can only mean the hard cap. `idleTimeoutMs` was silence on the socket,
  // so it maps onto byteIdleMs.
  assert.equal(settings.timeout.hardCapMs, 900000);
  assert.equal(settings.timeout.byteIdleMs, 5000);
  assert.equal(settings.deprecations.length, 2, "one warning per deprecated key");
  assert.match(settings.deprecations.join("\n"), /timeoutMs.*timeout\.hardCapMs/s);
  assert.match(settings.deprecations.join("\n"), /idleTimeoutMs.*timeout\.byteIdleMs/s);
  const warned = warn.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  assert.match(warned, /已弃用/, "the deprecation reaches the log, not just a field");
  assert.match(warned, /timeout\.hardCapMs/);
});

test("⑥ the watchdog reads the four windows from the grouped keys", async (t) => {
  // 400ms byte-idle: a stream that delivers nothing must trip it long before any
  // default (60s) would, proving the adapter consumes `timeout.*` rather than a
  // hardcoded number. No semantic frame and no side effect ever happened here,
  // so the watchdog reports the retryable TRANSPORT code.
  const adapter = mount(t, {
    timeout: { firstByteMs: 400, byteIdleMs: 400, semanticIdleMs: 400, hardCapMs: 30000 },
  });
  t.mock.method(adapter.server, "request", async (_method, _params, opts) =>
    abortableBody([], { signal: opts.signal, holdOpen: true }),
  );
  const startedAt = Date.now();
  const chunks = await drainWith(adapter, optionsFor(), 8000);
  const elapsedMs = Date.now() - startedAt;
  const end = finish(chunks);

  assert.equal(end.reason.kind, "error");
  assert.equal(end.reason.failure.code, FAILURE_CODES.transport);
  assert.ok(elapsedMs < 5000, `fired on the configured window, not a default (${elapsedMs}ms)`);
});
