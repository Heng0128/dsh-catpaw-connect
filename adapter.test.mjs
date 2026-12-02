import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { apply } from "./index.js";
import { contextTagOf, continuityTagOf } from "./lib/adapter.mjs";

// fileURLToPath, not `.pathname`: this repository lives under a path with CJK
// characters, which URL-encodes into something the filesystem cannot find — and
// a cliPath that does not exist silently falls through to the real binary.
//
// Windows cannot spawn a .mjs script directly (EFTYPE), so on win32 the
// adapter's spawn points at a .cmd shim that runs the same script through
// node; everything else is identical.
const FAKE_CLI =
  process.platform === "win32"
    ? fileURLToPath(new URL("./fixtures/fake-cli.cmd", import.meta.url))
    : fileURLToPath(new URL("./fixtures/fake-cli.mjs", import.meta.url));

/**
 * Whether the fixture CLI can actually be spawned in THIS environment.
 *
 * The adapter spawns the CLI and needs its stdout/err piped (it reads the
 * listen URL from stdout). Whether that works depends on the environment, not
 * the OS: a plain terminal (or CI, on any platform) can spawn with piped
 * stdio, but the DSH Windows sandbox blocks exactly that — any spawn that
 * captures the child's stdout/stderr dies with EPERM (inherit/ignore stdio
 * still work), so the 40 spawn-gated tests would fail. Probe once with a
 * trivial piped spawn of the running node binary and gate on it: plain
 * terminals and CI get the full run; a piped-spawn-blocked environment skips
 * explicitly instead of red. Probing node (rather than `cmd /c`) keeps the
 * same gate meaningful on a future POSIX sandbox, not just Windows.
 */
function cliSpawnable() {
  let probe;
  try {
    probe = spawnSync(process.execPath, ["-e", "process.exit(0)"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
    });
  } catch {
    return false;
  }
  return probe?.status === 0;
}
const SPAWNABLE_CLI = cliSpawnable();
function spawnGate(t) {
  if (!SPAWNABLE_CLI) {
    t.skip("the fixture CLI is not spawnable in this environment (Node's child_process is blocked, e.g. the DSH Windows sandbox); the ubuntu CI / a plain terminal covers these");
  }
}

/** A credential file the adapter will accept, and a temp dir for test artefacts. */
function fixtures() {
  // A checkout does not always carry the executable bit (this repository's
  // volume reports everything as 0755, so git records 0644). The adapter spawns
  // the path directly, so make it runnable before any test uses it.
  chmodSync(FAKE_CLI, 0o755);
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-test-"));
  const authPath = join(dir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({ auth: { accessToken: "test-token", loginType: "passport" }, account: { uid: "1" }, updatedAt: Date.now() }),
  );
  const logPath = join(dir, "requests.jsonl");
  // the child inherits the environment, so this is how it learns where to log
  process.env.FAKE_CLI_LOG = logPath;
  return { dir, authPath, logPath };
}

/**
 * Mount the plugin the way the harness does and hand back the provider adapter
 * it registered, plus the tools it added.
 */
function mount({ authPath, logPath }, overrides = {}) {
  let adapter = null;
  const tools = [];
  const disposers = [];
  const ctx = {
    llm: { registerAdapter: (_providers, instance) => (adapter = instance) },
    tools: { register: (tool) => tools.push(tool) },
    effect: (factory) => disposers.push(factory()),
    get: () => undefined,
  };
  apply(ctx, {
    cliPath: FAKE_CLI,
    authPath,
    debug: false,
    ...overrides,
  });
  return { adapter, tools, ctx, dispose: () => disposers.forEach((fn) => fn?.()) };
}

/** Run one model call and collect every chunk it yields. */
async function run(adapter, overrides = {}) {
  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
    system: "",
    // a realistic dev tool set, the way a real DSH session hands the bridge
    // its tools: the model's file writes can only leave through this list
    tools: [
      { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } },
      { name: "read", description: "Read a file.", parameters: { type: "object", properties: { file_path: { type: "string" } } } },
      { name: "write", description: "Write a file.", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } } } },
      { name: "edit", description: "Edit a file.", parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } } } },
      { name: "glob", description: "Find files by pattern.", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
      { name: "grep", description: "Search file contents.", parameters: { type: "object", properties: { pattern: { type: "string" } } } },
    ],
    ...overrides,
  })) {
    chunks.push(chunk);
  }
  return chunks;
}

const textOf = (chunks) =>
  chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text).join("");
const finishOf = (chunks) => chunks.find((chunk) => chunk.type === "finish");

/**
 * Assert the stream obeys the host BlockAssembler's invariants — the shape
 * `dsh-agnes-connect` streams through pi-ai and the host renders by:
 *
 * - every block takes a stable index at first appearance, in strictly
 *   ascending order, and no index is ever reused;
 * - a block's `block-end` follows its `block-start` (start < end), and no
 *   delta arrives for an index before its start or after its end;
 * - a `block-end` carries the block's full final content.
 *
 * Deliberately NOT asserted: that one block ends before the next opens. The
 * pi-ai shape interleaves — a call block may still be streaming while the
 * prose block of the same response is finalised, and a live marker call ends
 * before the response's prose blocks do. Blocks are created in TRUE
 * chronological stream order (each consecutive prose / reasoning segment and
 * each tool call is its own block, interleaved as they happen), and the host
 * BlockAssembler renders strictly by first-appearance index, taking a late
 * block-end for an earlier block — so the render order is the stream's own
 * creation order, not a fixed thinking → answer → call layout.
 */
function assertHostOrder(chunks, message = "block indices must stay stable") {
  const started = new Map(); // index -> position of its block-start
  const ended = new Map(); // index -> position of its block-end
  const startsInOrder = [];
  for (const [i, chunk] of chunks.entries()) {
    if (chunk.type === "block-start") {
      assert.ok(!started.has(chunk.index), `${message}: block ${chunk.index} started twice`);
      assert.ok(!ended.has(chunk.index), `${message}: block ${chunk.index} ended before it started`);
      assert.ok(startsInOrder.length === 0 || chunk.index > startsInOrder.at(-1),
        `${message}: starts must arrive in index order (${[...startsInOrder, chunk.index].join(", ")})`);
      started.set(chunk.index, i);
      startsInOrder.push(chunk.index);
    } else if (chunk.type === "block-end") {
      assert.ok(started.has(chunk.index), `${message}: block-end for unknown index ${chunk.index}`);
      assert.ok(!ended.has(chunk.index), `${message}: block ${chunk.index} ended twice`);
      assert.ok(i > started.get(chunk.index), `${message}: block ${chunk.index} closed before it opened`);
      assert.ok(chunk.block && typeof chunk.block === "object", `${message}: block-end carries no block content`);
      ended.set(chunk.index, i);
    } else if (chunk.type === "text-delta" || chunk.type === "reasoning-delta" || chunk.type === "tool-call-delta") {
      assert.ok(started.has(chunk.index), `${message}: delta for index ${chunk.index} before its block-start`);
      assert.ok(!ended.has(chunk.index), `${message}: delta for index ${chunk.index} after its block-end`);
    }
  }
  for (const [index] of started) {
    assert.ok(ended.has(index), `${message}: block ${index} was never closed`);
  }
  return [...started.keys()];
}

function mountStream(t, events, overrides = {}) {
  const { adapter, dispose } = mount({ authPath: "" }, overrides);
  t.after(dispose);
  // This is a no-spawn unit seam: acquire() now performs real CLI startup and
  // discovery, while request() below supplies the entire wire response.
  t.mock.method(adapter.server, "acquire", async () => {});
  t.mock.method(adapter.server, "request", async () => new Response(
    events.map((event) => `data: ${JSON.stringify({ event })}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  ));
  return adapter;
}

test("a completed text turn is not retried as an empty response", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "回答完成。" } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "回答完成。" }] } } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(textOf(chunks), "回答完成。");
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.equal(adapter.server.lastCall.outcome, "stop");
  assert.match(adapter.server.lastCall.detail, /5 字/);
});

test("a reasoning-only turn is retried by the host as an empty response", async (t) => {
  // Measured on a real session (2026-12-01): the backend sometimes ends a
  // generation early and leaves thinking with no text and no tool calls —
  // 4 times in 110 steps, and every one of them closed the turn as
  // `completed`, so the task appeared to stop halfway. Reasoning alone cannot
  // advance the task, so the round is reported as EMPTY_RESPONSE (retryable in
  // the host's default policy) instead of a clean stop.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { reasoningContent: "思考完成。" } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, { reasoningEffort: "high" });
  assert.equal(finishOf(chunks).reason.failure.code, "EMPTY_RESPONSE");
  assert.equal(adapter.server.lastCall.outcome, "error");
});

test("the model's half-written open marker still yields the call, not prose", async (t) => {
  // Live traffic, 2026-12-01: `<<<catpaw_tool_call>>` — one `>` short. It used
  // to print as body text (the "半括号" the user sees) and, with no structured
  // tool_use alongside, dropped the call entirely. The gate now pairs the
  // near-miss form; this pins both halves of that contract.
  const malformed =
    '执行：\n<<<catpaw_tool_call>>\n[{"name":"dsh_pwsh","arguments":{"command":"Get-Location"}}]<<<end_catpaw_tool_call>>>\n好了。';
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: malformed } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const shown = chunks.filter((c) => c.type === "text-delta").map((c) => c.text).join("");
  assert.ok(!/<<<|>>>|catpaw_tool_call/.test(shown), `no marker residue in the visible text: ${shown}`);
  const ends = chunks.filter((c) => c.type === "block-end" && c.block?.type === "tool-call");
  assert.equal(ends.length, 1, "the call inside the malformed block is executed");
  assert.deepEqual(JSON.parse(ends[0].block.arguments), { command: "Get-Location" });
});

test("a cut-over round that delivered nothing is retried, not silently ended", async (t) => {
  // Exact shape of session-b524cf69 step 24: the backend answered with thinking
  // only, and the marker text resurfaced as a bogus tool name
  // (`catpaw_tool_call>>>`) that the CLI validated and failed. The late cutover
  // stopped that churn, but it must not turn into a clean stop — the host then
  // closes the turn as `completed` and the task vanishes without a word.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { reasoningContent: "Edits applied. Now syntax-check…" } },
    { type: "tool_validation_error", data: { toolName: "catpaw_tool_call>>>" } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(finishOf(chunks).reason.failure.code, "EMPTY_RESPONSE");
  assert.equal(adapter.server.lastCall.outcome, "error");
});

test("an unfinished backend response is retried, not silently ended", async (t) => {
  // The CLI marks the terminal chunk with `finished:false` when the backend
  // ends a generation early; the round then has thinking but nothing usable.
  // It must stay retryable (EMPTY_RESPONSE), not be downgraded to
  // STREAM_CLOSED by the partial-output ledger, and the doctor must say so.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { reasoningContent: "想了一半。", finished: false } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(finishOf(chunks).reason.failure.code, "EMPTY_RESPONSE");
  assert.equal(adapter.server.lastCall.outcome, "error");
  assert.match(adapter.server.lastCall.detail, /后端未收尾/);
});

test("completed turns keep separate blocks and run-wide output counts", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "第一轮。" } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "model_chunk", data: { content: "第二轮。" } },
    { type: "turn_end", data: { turn: 2 } },
    { type: "turn_end", data: { turn: 3 } },
    { type: "agent_end", data: { reason: "completed", totalTurns: 3 } },
  ]);
  const chunks = await run(adapter);
  const ends = chunks.filter((chunk) => chunk.type === "block-end");
  assert.deepEqual(ends.map((chunk) => chunk.block.text), ["第一轮。", "第二轮。"]);
  assert.equal(new Set(ends.map((chunk) => chunk.index)).size, 2);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.match(adapter.server.lastCall.detail, /8 字/);
});

test("an actually empty completed turn still reports EMPTY_RESPONSE", async (t) => {
  const adapter = mountStream(t, [
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(finishOf(chunks).reason.failure.code, "EMPTY_RESPONSE");
});

test("non-string model_chunk content is named on the doctor line, not a silent EMPTY_RESPONSE", async (t) => {
  // A CLI generation drift can hand back content / reasoningContent that is not
  // a string. Coercing it to "" would make the whole round an EMPTY_RESPONSE
  // with no visible root cause, so the frames are counted and the doctor's
  // last-call line says so.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: 12345 } },
    { type: "model_chunk", data: { reasoningContent: { x: 1 } } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(finishOf(chunks).reason.failure.code, "EMPTY_RESPONSE", "no string content ever arrived");
  assert.match(adapter.server.lastCall.detail, /非字符串正文帧 ×2/, "the drifted frames are named on the doctor line");
  assert.match(adapter.server.lastCall.detail, /没有返回任何内容/);
});

test("an error after a completed text block is not swallowed", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "部分回答。" } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "error" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(finishOf(chunks).reason.kind, "error");
  assert.match(finishOf(chunks).reason.failure.message, /回答可能不完整/);
});

test("a transport failure before streaming produces a structured error finish", async (t) => {
  const adapter = mountStream(t, []);
  adapter.server.request.mock.mockImplementation(async () => { throw new Error("connection refused"); });
  const chunks = await run(adapter);
  // The failure also carries the attempt ledger now: even a pre-stream error
  // gets one, all-zero, so the host's recovery policy never has to special-case
  // "no ledger" as "unknown whether anything happened".
  assert.deepEqual(finishOf(chunks).reason, {
    kind: "error",
    failure: {
      message: "connection refused",
      code: "TRANSPORT",
      ledger: { semanticFrames: 0, sideEffects: "none", partialChars: 0 },
    },
  });
  assert.equal(adapter.server.inflight, 0);
});

test("an HTTP failure before streaming preserves its retryable code", async (t) => {
  const adapter = mountStream(t, []);
  adapter.server.request.mock.mockImplementation(async () => new Response("busy", { status: 503 }));
  const chunks = await run(adapter);
  assert.equal(finishOf(chunks).reason.failure.code, "SERVER");
  assert.match(finishOf(chunks).reason.failure.message, /HTTP 503/);
  assert.equal(adapter.server.inflight, 0);
});

test("the resolved retry policy produces JSON-safe host retry events", async (t) => {
  const adapter = mountStream(t, [{ type: "agent_end", data: { reason: "completed" } }]);
  const chunks = await run(adapter);
  const policy = adapter.providerRetryPolicy("catpaw");
  assert.equal(policy.initialDelayMs, 800);
  assert.equal(policy.maxDelayMs, 8000);
  assert.equal(policy.jitterRatio, 0.2);
  const failure = finishOf(chunks).reason.failure;
  assert.ok(policy.retryableCodes.includes(failure.code));
  for (let retry = 1; retry <= policy.maxRetries; retry += 1) {
    for (const random of [0, 0.5, 1]) {
      const exponential = Math.min(policy.initialDelayMs * 2 ** (retry - 1), policy.maxDelayMs);
      const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random;
      const delayMs = Math.min(exponential * jitter, policy.maxDelayMs);
      assert.ok(Number.isFinite(delayMs) && delayMs > 0);
      const event = { mode: policy.mode, retry, maxRetries: policy.maxRetries, delayMs, failure };
      assert.deepEqual(JSON.parse(JSON.stringify(event)), event);
    }
  }
});

for (const [format, payload] of [
  ["native", '<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"pwd"}}]<<<end_catpaw_tool_call>>>'],
  ["LongCat", '<longcat_tool_call>dsh_bash<longcat_arg_key>command</longcat_arg_key><longcat_arg_value>pwd</longcat_arg_value></longcat_tool_call>'],
  ["DSML", '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="dsh_bash"><｜｜DSML｜｜ parameter name="command" string="true">pwd</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>'],
  ["bracket", '[tool call: dsh_bash {"command":"pwd"}]'],
]) {
  test(`${format} tool streams cross module boundaries without spawning the CLI`, async (t) => {
    const adapter = mountStream(t, [
      { type: "model_chunk", data: { content: payload.slice(0, 7) } },
      { type: "model_chunk", data: { content: payload.slice(7) } },
      { type: "turn_end", data: { turn: 1 } },
      { type: "agent_end", data: { reason: "completed" } },
    ]);
    const chunks = await run(adapter);
    const calls = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].block.name, "bash");
    assert.deepEqual(JSON.parse(calls[0].block.arguments), { command: "pwd" });
    assert.equal(textOf(chunks), "");
    assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
    assert.equal(adapter.server.inflight, 0);
  });
}

test("chronological order happens to equal thinking, answer, then calls for this fixture (no live prose after a call)", async (t) => {
  const marker =
    "<<<catpaw_tool_call>>>[{\"name\":\"dsh_read\",\"arguments\":{\"file_path\":\"/a.js\"}},{\"name\":\"dsh_bash\",\"arguments\":{\"command\":\"ls\"}}]<<<end_catpaw_tool_call>>>";
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { reasoningContent: "先读，再列目录。" } },
    { type: "model_chunk", data: { content: "我来看两个文件。" } },
    { type: "model_chunk", data: { content: marker } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "我来看两个文件。" }] } } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter, {
    tools: [
      { name: "read", description: "Read a file.", parameters: { type: "object", properties: { file_path: { type: "string" } } } },
      { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } },
    ],
  });

  // Chronological order happens to equal thinking → answer → calls for THIS
  // fixture: nothing streams after the marker calls, so the stream's creation
  // order is exactly thinking, then the answer, then the two calls. (The
  // general rule is chronological — a call that splits a prose segment opens a
  // fresh block after it — but this fixture has no live prose after a call, so
  // the two coincide.) The live marker calls end as they balance, before the
  // response's prose blocks are finalised, the interleaved pi-ai shape the host
  // BlockAssembler renders strictly by first-appearance index.
  const starts = chunks.filter((chunk) => chunk.type === "block-start").map((chunk) => chunk.blockType);
  assert.deepEqual(starts, ["reasoning", "text", "tool-call", "tool-call"], starts.join(","));
  assert.deepEqual(assertHostOrder(chunks), [0, 1, 2, 3]);

  const endByIndex = new Map(
    chunks.filter((chunk) => chunk.type === "block-end").map((chunk) => [chunk.index, chunk.block]),
  );
  assert.equal(endByIndex.get(0).type, "reasoning");
  assert.equal(endByIndex.get(0).text, "先读，再列目录。");
  assert.equal(endByIndex.get(1).type, "text");
  assert.equal(endByIndex.get(1).text, "我来看两个文件。");
  assert.equal(endByIndex.get(2).type, "tool-call");
  assert.equal(endByIndex.get(2).name, "read");
  assert.deepEqual(JSON.parse(endByIndex.get(2).arguments), { file_path: "/a.js" });
  assert.equal(endByIndex.get(3).type, "tool-call");
  assert.equal(endByIndex.get(3).name, "bash");
  assert.deepEqual(JSON.parse(endByIndex.get(3).arguments), { command: "ls" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("each model response gets fresh, sequential blocks (no index reuse)", async (t) => {
  const marker = "<<<catpaw_tool_call>>>[{\"name\":\"dsh_bash\",\"arguments\":{\"command\":\"pwd\"}}]<<<end_catpaw_tool_call>>>";
  const adapter = mountStream(t, [
    { type: "model_start", data: { turn: 1 } },
    { type: "model_chunk", data: { reasoningContent: "第一段的思考。" } },
    { type: "model_chunk", data: { content: "第一段，先看。" } },
    { type: "model_chunk", data: { content: marker } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "第一段，先看。" }] } } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "model_start", data: { turn: 2 } },
    { type: "model_chunk", data: { reasoningContent: "第二段的思考。" } },
    { type: "model_chunk", data: { content: "第二段，继续。" } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: "第二段，继续。" }] } } },
    { type: "turn_end", data: { turn: 2 } },
    { type: "agent_end", data: { reason: "completed", totalTurns: 2 } },
  ]);
  const chunks = await run(adapter, {
    tools: [{ name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } }],
  });

  const starts = chunks.filter((chunk) => chunk.type === "block-start").map((chunk) => chunk.blockType);
  assert.deepEqual(
    starts,
    ["reasoning", "text", "tool-call", "reasoning", "text"],
    "response 2 opens fresh blocks after response 1, in order",
  );
  assert.deepEqual(assertHostOrder(chunks), [0, 1, 2, 3, 4], "the second response must not reuse the first's indices");
  // five distinct block indices: response 2 did not reuse response 1's blocks
  const indices = chunks.filter((chunk) => chunk.type === "block-start").map((chunk) => chunk.index);
  assert.equal(new Set(indices).size, 5, `expected 5 fresh block indices, got ${indices.join(",")}`);
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("a streamed answer arrives whole, as one text block plus a stop", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  const chunks = await run(adapter);

  assert.equal(textOf(chunks), "先说明一下，这是一段用于测试的连续文本，会被拆成很多帧送出去。");
  const [start] = chunks;
  assert.equal(start.type, "block-start");
  assert.equal(start.blockType, "text");
  const end = chunks.find((chunk) => chunk.type === "block-end");
  assert.equal(end.block.text, textOf(chunks));
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("a marker block split across frames becomes a real tool call", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "tool";
  const chunks = await run(adapter);

  assert.equal(textOf(chunks), "我来看一下。");
  const call = chunks.find((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call");
  assert.equal(call.block.name, "bash");
  assert.deepEqual(JSON.parse(call.block.arguments), { command: "cat /tmp/probe.txt" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("a multi-call native block reveals each call once, as it streams in", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "toolMulti";

  const chunks = await run(adapter, {
    tools: [
      { name: "read", description: "Read a file.", parameters: { type: "object", properties: { file_path: { type: "string" } } } },
      { name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } },
    ],
  });

  const callEnds = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call");
  assert.equal(callEnds.length, 2, `one block-end per call, no live-then-repeated burst: ${chunks.filter((c) => c.type === "block-end").map((c) => c.block?.type)}`);
  assert.equal(callEnds[0].block.name, "read");
  assert.deepEqual(JSON.parse(callEnds[0].block.arguments), { file_path: "/a.js" });
  assert.equal(callEnds[1].block.name, "bash");
  assert.deepEqual(JSON.parse(callEnds[1].block.arguments), { command: "ls" });

  // The pre-marker prose stays its own block; the calls arrive before the stream's
  // usage chunk (a burst at the very end would have pushed them after it).
  assert.equal(textOf(chunks), "我来看两个。");
  assert.ok(
    chunks.findIndex((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call") <
      chunks.findIndex((chunk) => chunk.type === "usage"),
    "the live tool call is revealed before the usage chunk",
  );
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("a marker pair quoted in prose keeps its markers and the trailing text", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "toolQuoted";
  const chunks = await run(adapter);

  // The stream pass swallows the quoted marker pair as a tool payload; the end
  // pass finds no call in it. The quoted text must come back whole — markers
  // verbatim and the prose after the closing marker — instead of the marker
  // strings and the tail being silently dropped.
  const expected = "模型输出：`<<<catpaw_tool_call>>>` + JSON 数组 + `<<<end_catpaw_tool_call>>>`，工具名带 dsh_ 前缀。";
  assert.equal(textOf(chunks), expected);
  // The held-back marker span is republished after the response's own blocks
  // were finalised (model_end), so the quote can sit in a second text block:
  // the invariant is the CONCATENATION of every text block-end, in order.
  const textEnds = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block?.type === "text");
  assert.equal(
    textEnds.map((chunk) => chunk.block.text).join(""),
    expected,
    "the quoted text survives across its text blocks",
  );
  assert.ok(
    !chunks.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"),
    "a quoted pair is not a tool call",
  );
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("a file write leaves through the DSH tool, unaliased to the real name", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "toolWrite";
  const chunks = await run(adapter);

  // Native tools are excluded, so the marker block is the model's only action
  // outlet: dsh_write must reach the harness as a real `write` call with its
  // arguments intact, where the harness's own approval policy decides.
  assert.equal(textOf(chunks), "我写个文件。");
  const call = chunks.find((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call");
  assert.equal(call.block.name, "write");
  assert.deepEqual(JSON.parse(call.block.arguments), { file_path: "/tmp/out.txt", content: "hello" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("a bare JSON call list the model forgot to wrap still executes", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "我来运行命令。" } },
    { type: "model_chunk", data: { content: '[{"na' } },
    { type: "model_chunk", data: { content: 'me":"dsh_ba' } },
    { type: "model_chunk", data: { content: 'sh","arguments":{"comm' } },
    { type: "model_chunk", data: { content: 'and":"ls -la"}' } },
    { type: "model_chunk", data: { content: '}]' } },
    {
      type: "model_end",
      data: {
        message: {
          content: [
            { type: "text", text: '我来运行命令。[{"name":"dsh_bash","arguments":{"command":"ls -la"}}]' },
          ],
        },
      },
    },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const calls = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call");
  assert.equal(calls.length, 1, "the forgotten-marker call is rescued, not lost");
  assert.equal(calls[0].block.name, "bash", "the dsh_ alias maps back to the host tool");
  assert.equal(calls[0].block.arguments, '{"command":"ls -la"}');
  assert.equal(textOf(chunks), "我来运行命令。", "the bare JSON never prints as prose");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
  assertHostOrder(chunks, "a rescued bare-JSON call stays in document order");
});

test("a bare JSON echo of a structured call prints nothing and executes once", async (t) => {
  const raw = '[{"name":"dsh_read","arguments":{"file_path":"/a.js"}}]';
  const adapter = mountStream(t, [
    {
      type: "model_chunk",
      data: {
        content: raw.slice(0, 12),
        toolCalls: [{ index: 0, toolCallId: "c-echo", toolName: "dsh_read", toolParams: '{"file_path":"/a.js"}' }],
      },
    },
    { type: "model_chunk", data: { content: raw.slice(12) } },
    {
      type: "model_end",
      data: {
        message: { content: [{ type: "text", text: raw }] },
        toolCalls: [{ index: 0, toolCallId: "c-echo", toolName: "dsh_read", toolParams: '{"file_path":"/a.js"}' }],
      },
    },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  const calls = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call");
  assert.equal(calls.length, 1, "the structured path streams the call; the echo adds no second");
  assert.equal(calls[0].block.name, "read");
  assert.equal(textOf(chunks), "", "the echoed bare JSON stays off screen");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("JSON data the model is showing, not a forgotten call, stays prose", async (t) => {
  const prose = "数据是 [1, 2, 3]，还有一条记录 [{\"id\":1,\"name\":\"x\"}] 结束。";
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: prose.slice(0, 10) } },
    { type: "model_chunk", data: { content: prose.slice(10, 24) } },
    { type: "model_chunk", data: { content: prose.slice(24) } },
    { type: "model_end", data: { message: { content: [{ type: "text", text: prose }] } } },
    { type: "turn_end", data: { turn: 1 } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.ok(
    !chunks.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"),
    "data JSON is not a call",
  );
  assert.equal(textOf(chunks), prose, "the data prints in full");
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("a duplicated closing sequence after the call list is dropped, calls still execute", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "toolMalformed";
  const chunks = await run(adapter);

  // The observed slip (`...}] }]`): the list is complete, so the call executes
  // and none of the raw marker text leaks into the answer.
  assert.equal(textOf(chunks), "我写个文件，只是收尾打重了。");
  const call = chunks.find((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call");
  assert.equal(call.block.name, "write");
  assert.deepEqual(JSON.parse(call.block.arguments), { file_path: "/tmp/out.txt", content: "hello" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

test("an unparseable call list says so in one line instead of dumping the raw block", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "toolBroken";
  const chunks = await run(adapter);

  // A block cut off mid-object parses to nothing: no call executes, no raw
  // marker text enters the transcript (it would be imitated back), just a
  // one-line note telling the model to re-emit a complete block.
  assert.ok(!chunks.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"));
  assert.match(textOf(chunks), /无法解析/);
  assert.doesNotMatch(textOf(chunks), /catpaw_tool_call/);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("run-level CLI telemetry (turns, compaction) lands in the doctor's last-call line", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, tools, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "rich";
  await run(adapter);

  // The answer itself shows none of this; the doctor's "上一次调用" line is
  // where the backend's own account of the run ends up.
  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  assert.match(report, /上一次调用: .*2 轮/);
  assert.match(report, /上下文被压缩/);
});

test("a permission-pending run says which tool was waiting", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "pending";
  const chunks = await run(adapter);

  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, "error");
  // the generic message is kept for the no-detail case, so this test also
  // proves the tool name made it through instead of the generic line
  assert.match(finish.reason.failure.message, /write 工具/);
  assert.match(finish.reason.failure.message, /permissionMode/);
});

test("LongCat's own XML also becomes a tool call", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "longcat";
  const chunks = await run(adapter);

  assert.equal(textOf(chunks), "我先确认一下。");
  const call = chunks.find((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call");
  assert.equal(call.block.name, "bash");
  assert.deepEqual(JSON.parse(call.block.arguments), { command: "ls" });
});

test("an empty turn is reported as an empty response, not a blank answer", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "empty";
  const chunks = await run(adapter);

  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, "error");
  assert.equal(finish.reason.failure.code, "EMPTY_RESPONSE");
});

test("a stalled stream with no semantic frame is retryable (TRANSPORT)", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx, { idleTimeoutMs: 400 });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "stalled";
  const chunks = await run(adapter);

  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, "error");
  // The fake keeps the socket open with `: keep-alive` comments only: bytes
  // arrived, no frame ever did, and nothing reached the host. Zero semantic
  // frames plus zero side effects means the turn can be rerun safely, so the
  // watchdog reports TRANSPORT (retryable) instead of STREAM_CLOSED.
  assert.equal(finish.reason.failure.code, "TRANSPORT");
  // The kind stays off the wire (the host reads `code` only); it lands in the
  // doctor line, which the next test asserts on.
  assert.match(finish.reason.failure.message, /仅心跳/);
});

test("a real mid-stream socket death from the CLI finishes as STREAM_CLOSED(interrupted)", async (t) => {
  // The server-layer fake in adapter-http.test.mjs covers this without a spawn;
  // this one drives the REAL socket path (the fake CLI destroys its own socket
  // mid-stream), so undici's error shape is the genuine one.
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "streamDeath";
  const chunks = await run(adapter);
  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, "error");
  // The fake sent one model_chunk before dropping the socket, so the step
  // already had side effects: retrying it would replay them.
  assert.equal(finish.reason.failure.code, "STREAM_CLOSED", "progress was made, so the host must not rerun the step");
  assert.match(
    finish.reason.failure.message,
    /fetch failed|ECONNRESET|other side closed|socket hang up|terminated/i,
    "the finish still names a transport/socket fault, not a permanent PI_AI_ERROR",
  );
});

test("host request controls (maxTokens/temperature/stop) are ignored, not fatal", async (t) => {
  // The host sets `maxTokens` from its own agent options; refusing the round
  // made every such profile unusable, so the unmapped controls are dropped.
  // This is the regression that says the round still streams and the controls
  // never reach `agent.start`.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "ok" } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  let started;
  adapter.server.request.mock.mockImplementation(async (method, params) => {
    if (method === "agent.start") started = params;
    return new Response(`data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: "ok" } } })}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const chunks = await run(adapter, { maxTokens: 4096, temperature: 0.3, stop: ["\n\n"] });

  const finish = finishOf(chunks);
  assert.deepEqual(finish.reason, { kind: "stop" }, "supplying maxTokens must not fail the round");
  assert.equal(textOf(chunks), "ok");
  assert.equal(
    chunks.some((chunk) => chunk.type === "finish" && chunk.reason?.failure?.code === "INVALID_REQUEST"),
    false,
    "no failure finish is produced for ignorable controls",
  );
  assert.ok(started, "agent.start still runs");
  for (const key of ["maxTokens", "temperature", "stop"]) {
    assert.ok(!Object.hasOwn(started, key), `${key} stays off the wire`);
    assert.ok(!Object.hasOwn(started.dynamicContext?.requestContext?.modelParams ?? {}, key));
  }
});

test("a model alias keeps context, thinking, and effort in the exact agent.start modelParams", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "ok" } },
    { type: "agent_end", data: { reason: "completed" } },
  ], {
    models: [{ id: "107", name: "Alias model", aliases: ["10002544"], contextWindow: 640000, params: ["context", "thinking", "effort"] }],
  });
  let started;
  adapter.server.request.mock.mockImplementation(async (method, params) => {
    if (method === "agent.start") started = params;
    return new Response(
      `data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: "ok" } } })}\n\n` +
        `data: ${JSON.stringify({ event: { type: "agent_end", data: { reason: "completed" } } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const chunks = await run(adapter, { model: "10002544", reasoningEffort: "max" });
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.deepEqual(started.config, { model: 107 }, "the wire id is canonical");
  assert.deepEqual(started.dynamicContext, {
    requestContext: {
      modelParams: {
        context: "640000",
        thinking: { enabled: true },
        effort: "max",
      },
    },
  });
  for (const key of ["maxTokens", "temperature", "stop"]) {
    assert.ok(!Object.hasOwn(started, key), `${key} is not silently placed on the unsupported wire surface`);
    assert.ok(!Object.hasOwn(started.dynamicContext.requestContext.modelParams, key));
  }
});

test("the spawned CLI receives the exclusion list and the token", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  await run(adapter);

  const requests = readFileSync(fx.logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const started = requests.find((request) => request.method === "agent.start");
  assert.ok(started, "the adapter should have called agent.start");
  assert.equal(started.params.config.model, 107);
  assert.equal(started.params.permissionMode, "dontAsk");
  // LongCat-2.5 with no explicit effort takes its catalogue default (deep
  // thinking on), and the context value is the model's own window
  assert.deepEqual(started.params.dynamicContext.requestContext.modelParams, {
    context: "1024000",
    thinking: { enabled: true },
  });
  // the prompt carries the tool protocol and the aliased tool name
  assert.match(started.params.content[0].text, /dsh_bash/);
  assert.match(started.params.content[0].text, /catpaw_tool_call/);
});

test("without exposedNativeTools the CLI launch carries the full exclusion list", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  await run(adapter);

  const requests = readFileSync(fx.logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const launch = requests.find((request) => request.event === "server-start");
  assert.ok(launch?.config, "the launch config is recorded with the server-start line");
  // the default surface is "all twenty-three excluded": the blacklist is there, no whitelist
  assert.equal(launch.config.excludeTools.length, 23);
  assert.ok(launch.config.excludeTools.includes("bash"));
  assert.ok(launch.config.excludeTools.includes("powershell"), "the Windows shell is in the seed");
  assert.equal(launch.config.includeTools, undefined);
});

test("exposedNativeTools ships a whitelist (includeTools) instead of the exclusion list", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx, { exposedNativeTools: ["read_file", "grep"] });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  await run(adapter);

  const requests = readFileSync(fx.logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const launch = requests.find((request) => request.event === "server-start");
  // the whitelist IS the surface: the exclusion list no longer rides along
  assert.deepEqual(launch.config.includeTools, ["read_file", "grep"]);
  assert.equal(launch.config.excludeTools, undefined);
});

test("token stats and the round's points cost ride on a usage chunk", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  const chunks = await run(adapter);

  const usage = chunks.find((chunk) => chunk.type === "usage");
  assert.deepEqual(usage?.usage, {
    inputTokens: 3130,
    outputTokens: 3862,
    totalTokens: 10960,
    cacheReadTokens: 3968,
    cacheWriteTokens: 0,
    creditCost: 0.06,
  });
  assert.ok(
    chunks.findIndex((chunk) => chunk.type === "usage") < chunks.findIndex((chunk) => chunk.type === "finish"),
    "the usage chunk lands before the finish",
  );
});

test("a run with reasoning reports the thinking chain in the doctor record", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, tools, dispose } = mount(fx, { gateway: "http://127.0.0.1:9", baseURL: "http://127.0.0.1:9" });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "reasoning";
  await run(adapter);

  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  // the doctor line may now carry a `会话 <id>（agent.status: …）` segment and
  // a `思考链未分离（…）` telemetry suffix; match the stable parts only
  assert.match(report, /上一次调用: .*模型 107 · stop · \d+ms/);
  assert.match(report, /思考链 18 字 · 积分 0\.06/);
});

test("the picker gets a plain name plus a cost chip, free in green and points in plain", async (t) => {
  const fx = fixtures();
  const { adapter, dispose } = mount(fx, { hidePaidModels: false });
  t.after(dispose);
  const models = await adapter.listModels("catpaw");

  assert.ok(models.length > 1, "the full catalogue is visible with hidePaidModels off");
  for (const model of models) {
    // the host validates these field-by-field; the plain name carries no cost suffix
    assert.equal(model.provider, "catpaw");
    assert.ok(model.name.length > 0 && !model.name.includes("·"), `the name stays plain: ${model.name}`);
  }
  const free = models.find((model) => model.id === "107");
  assert.ok(free, "LongCat-2.5 is in the catalogue");
  assert.deepEqual(free.badge, { text: { en: "Free (limited time)", zh: "限时免费" }, tone: "success" });
  const paid = models.find((model) => model.badge?.tone === "neutral");
  assert.ok(paid, "a points-costed model advertises the neutral chip");
  assert.match(paid.badge.text.zh, /^积分 [\d.]+×$/);
  assert.match(paid.badge.text.en, /^[\d.]+× points$/);
  const auto = models.find((model) => model.id === "0");
  assert.equal(auto?.badge, undefined, "an unknown cost has no chip");
});

test("tools are registered under the names the documentation promises", async (t) => {
  const fx = fixtures();
  const { tools, dispose } = mount(fx);
  t.after(dispose);
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "catpaw_auth_status",
    "catpaw_config",
    "catpaw_doctor",
    "catpaw_login",
  ]);
});

test("a run that ends badly is not reported as a normal stop", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  process.env.FAKE_END_REASON = "error";
  t.after(() => delete process.env.FAKE_END_REASON);
  const chunks = await run(adapter);

  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, "error");
  assert.match(finish.reason.failure.message, /提前结束/);
  assert.match(finish.reason.failure.message, /error/);
});

test("a completed run still stops cleanly", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  delete process.env.FAKE_END_REASON;
  const chunks = await run(adapter);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("a binary that lost its executable bit is repaired, not rejected", async (t) => {
  spawnGate(t);
  // POSIX semantics: chmod strips the exec bit and the adapter's EACCES retry
  // path repairs it. Windows has neither an exec bit nor EACCES for files —
  // and an extensionless copy is not spawnable at all there — so the test
  // only has a meaning on POSIX hosts.
  if (process.platform === "win32") {
    t.skip("exec-bit repair is POSIX-only; Windows spawn fails with ENOENT, not EACCES");
    return;
  }
  const fx = fixtures();
  const copy = join(fx.dir, "catpaw-cli");
  writeFileSync(copy, readFileSync(FAKE_CLI), { mode: 0o644 });
  chmodSync(copy, 0o644);
  const { adapter, dispose } = mount(fx, { cliPath: copy });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  const chunks = await run(adapter);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  // the plugin owns that file, so it fixes the bit instead of failing the call
  assert.ok((statSync(copy).mode & 0o111) !== 0, "the binary should be executable afterwards");
});

test("the last call is remembered for the doctor", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  // point the gateway at a closed port: the doctor's network probes should fail
  // instantly instead of waiting out their timeouts on a machine without the
  // vendor network
  const { adapter, tools, dispose } = mount(fx, { gateway: "http://127.0.0.1:9", baseURL: "http://127.0.0.1:9" });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  await run(adapter);

  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  // the line may carry a `会话 <id>（agent.status: …）` segment between the
  // duration and the detail, and a `思考链未分离（…）` telemetry suffix
  assert.match(
    report,
    /上一次调用: .*模型 107 · stop · \d+ms/);
  assert.match(
    report,
    /已开思考，模型未返回思考链 · 积分 0.06/);
});

test("a failed call leaves the failure in the doctor's report too", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, tools, dispose } = mount(fx, {
    idleTimeoutMs: 300,
    gateway: "http://127.0.0.1:9",
    baseURL: "http://127.0.0.1:9",
  });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "stalled";
  await run(adapter);

  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  // The line now names WHICH timeout shape fired, so the doctor stops calling
  // every watchdog expiry "空闲超时": this run only ever sent keep-alives.
  assert.match(report, /上一次调用: .*timeout · \d+ms — CatPaw 后端无实质进展（仅心跳\/生命周期帧）/);
  // The counters behind the verdict, PLUS the window that actually fired and
  // how long the stream had been quiet. Those two are what turn 『超时』 into
  // 『哪一个窗口、静默了多久』 — local numbers only, never written to the
  // transcript, so explaining a wait still costs zero tokens. `sinceSemantic`
  // is absent here on purpose: this stream never produced a semantic frame.
  assert.match(
    report,
    /\[kind=stall frames=0 semantic=0 side=none partial=0 bytes=yes win=\d+ sinceByte=\d+\]/,
    "the counters behind the verdict are on the line",
  );
});

test("a run stopped for a permission prompt says what to change", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  process.env.FAKE_END_REASON = "interaction_pending";
  t.after(() => delete process.env.FAKE_END_REASON);
  const chunks = await run(adapter);

  const finish = finishOf(chunks);
  assert.equal(finish.reason.kind, "error");
  assert.match(finish.reason.failure.message, /permissionMode/);
});

test("two calls can share one CLI process", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const scenarioFile = join(fx.dir, "scenario");
  process.env.FAKE_SCENARIO_FILE = scenarioFile;
  t.after(() => delete process.env.FAKE_SCENARIO_FILE);
  writeFileSync(scenarioFile, "text");

  const { adapter, dispose } = mount(fx);
  t.after(dispose);

  // This is the shape the harness produces on its own: the conversation and the
  // session-title call go out at the same time against the same server.
  const [first, second] = await Promise.all([run(adapter), run(adapter)]);
  assert.deepEqual(finishOf(first).reason, { kind: "stop" });
  assert.deepEqual(finishOf(second).reason, { kind: "stop" });
  assert.equal(textOf(first), textOf(second));

  const requests = readFileSync(fx.logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(requests.filter((request) => request.method === "agent.start").length, 2);
});

test("the working directory follows the documented precedence", async (t) => {
  const fx = fixtures();

  // A context whose session and working-directory services behave as the
  // harness's do, so the fallback chain can be checked without a running app.
  const session = { header: { cwd: "/from/session/header" } };
  const build = (workingGet, defaultDir) => {
    let adapter = null;
    apply(
      {
        llm: { registerAdapter: (_p, instance) => (adapter = instance) },
        tools: { register: () => {} },
        effect: () => () => {},
        get: (name) =>
          name === "sessions"
            ? { get: (id) => (id === "s-1" ? session : undefined) }
            : name === "workingDirectory"
              ? { get: workingGet, defaultDirectory: defaultDir }
              : undefined,
      },
      { cliPath: FAKE_CLI, authPath: fx.authPath },
    );
    return adapter;
  };

  const settings = { directory: "" };
  assert.equal(build(() => "/from/service", "/default").resolveDirectory({}, { directory: "/explicit" }).path, "/explicit");
  assert.equal(build(() => "/from/service", "/default").resolveDirectory({ sessionId: "s-1" }, settings).path, "/from/service");
  assert.equal(build(() => undefined, "/default").resolveDirectory({ sessionId: "s-1" }, settings).path, "/from/session/header");
  assert.equal(build(() => undefined, "/default").resolveDirectory({ sessionId: "unknown" }, settings).path, "/default");
  assert.equal(build(() => undefined, undefined).resolveDirectory({}, settings).path, process.cwd());
});

test("resolveDirectory tags where the answer came from", async (t) => {
  const fx = fixtures();

  // The same fake context as the precedence test above, so every source
  // branch is reachable without a running app.
  const session = { header: { cwd: "/from/session/header" } };
  const build = (workingGet, defaultDir) => {
    let adapter = null;
    apply(
      {
        llm: { registerAdapter: (_p, instance) => (adapter = instance) },
        tools: { register: () => {} },
        effect: () => () => {},
        get: (name) =>
          name === "sessions"
            ? { get: (id) => (id === "s-1" ? session : undefined) }
            : name === "workingDirectory"
              ? { get: workingGet, defaultDirectory: defaultDir }
              : undefined,
      },
      { cliPath: FAKE_CLI, authPath: fx.authPath },
    );
    return adapter;
  };

  const settings = { directory: "" };
  // The five source branches, one assertion each.
  assert.deepEqual(
    build(() => "/from/service", "/default").resolveDirectory({ sessionId: "s-1" }, settings),
    { path: "/from/service", source: "session" },
  );
  assert.deepEqual(
    build(() => undefined, "/default").resolveDirectory({ sessionId: "s-1" }, settings),
    { path: "/from/session/header", source: "header-cwd" },
  );
  assert.deepEqual(
    build(() => undefined, "/default").resolveDirectory({ sessionId: "unknown" }, settings),
    { path: "/default", source: "default" },
  );
  assert.deepEqual(
    build(() => undefined, undefined).resolveDirectory({}, settings),
    { path: process.cwd(), source: "process-cwd" },
  );
  // Precedence: the config override wins even when the session's own
  // directory would resolve — the tag says "config", not "session".
  assert.deepEqual(
    build(() => "/from/service", "/default").resolveDirectory({ sessionId: "s-1" }, { directory: "/explicit" }),
    { path: "/explicit", source: "config" },
  );
});

test("the model picker sees the eleven models with their reasoning rows", async (t) => {
  const fx = fixtures();
  const { adapter, dispose } = mount(fx, { hidePaidModels: false });
  t.after(dispose);

  const models = await adapter.listModels("catpaw");
  assert.equal(models.length, 11);
  // The name is the model's own display name; the cost chip is a separate
  // `badge` field the host selector draws beside it (success = free tier,
  // neutral = a points rate).
  assert.equal(models[0].id, "107");
  assert.equal(models[0].name, "LongCat-2.5");
  assert.deepEqual(models[0].badge, { text: { en: "Free (limited time)", zh: "限时免费" }, tone: "success" });
  assert.ok(!models[1].name.includes("·"), `a paid model's name stays plain: ${models[1].name}`);
  assert.equal(models[1].badge?.tone, "neutral", "the points rate is the neutral chip");
  assert.match(models[1].badge.text.zh, /^积分 [\d.]+×$/);

  const longcat = await adapter.resolveModel("catpaw", "107");
  assert.equal(longcat.name, "LongCat-2.5");
  assert.equal(longcat.badge, undefined, "exact-route resolution carries no badge");
  assert.equal(longcat.context.contextWindow, 1024000);
  assert.ok(!Object.hasOwn(longcat, "defaultMaxTokens"), "the host must not inject an unsupported maxTokens control");
  assert.deepEqual(longcat.reasoning.efforts.map((effort) => effort.id), ["off", "high"]);

  const auto = await adapter.resolveModel("catpaw", "0");
  assert.equal(auto.name, "Auto", "no cost data means no badge");
  assert.equal(auto.reasoning, undefined, "Auto has no reasoning row");
});

test("an unknown model id still resolves to something usable", async (t) => {
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  const model = await adapter.resolveModel("catpaw", "does-not-exist");
  assert.equal(model.name, "CatPaw does-not-exist");
  assert.equal(model.context.contextWindow, 1024000);
});

test("the provider introduces itself the way the picker expects", async (t) => {
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  assert.deepEqual(adapter.providerInfo("catpaw"), { id: "catpaw", name: "CatPaw (妙手)" });
  const policy = adapter.providerRetryPolicy("catpaw");
  assert.equal(policy.mode, "normal");
  // The retry table is what decides whether a side-effecting step is replayed,
  // so the whole timeout family and its STREAM_CLOSED sibling must stay out of
  // it and TRANSPORT must stay in (emission-time selection narrows it to
  // "died before any progress").
  assert.ok(!policy.retryableCodes.includes("TIMEOUT"), "a timeout may have run tools already");
  assert.ok(!policy.retryableCodes.includes("STREAM_CLOSED"), "stream-closed is a progress-carrying failure");
  assert.ok(policy.retryableCodes.includes("TRANSPORT"), "a zero-progress transport death is still retryable");
  assert.ok(!policy.retryableCodes.includes("PI_AI_ERROR"));
});

test("reasoning streams as its own block before the answer", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "reasoning";

  const chunks = await run(adapter);
  const starts = chunks.filter((chunk) => chunk.type === "block-start").map((chunk) => chunk.blockType);
  assert.deepEqual(starts, ["reasoning", "text"], "reasoning comes first, then the answer");

  const reasoning = chunks
    .filter((chunk) => chunk.type === "reasoning-delta")
    .map((chunk) => chunk.text)
    .join("");
  assert.equal(reasoning, "第一步，理解问题。第二步，给出结论。");

  const blocks = chunks.filter((chunk) => chunk.type === "block-end").map((chunk) => chunk.block);
  assert.deepEqual(blocks.map((block) => block.type), ["reasoning", "text"]);
  assert.equal(blocks[0].text, reasoning);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
});

test("a reasoning stream that opens with a bare newline does not hand the host a block that starts with one", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "reasoningNewline";

  const chunks = await run(adapter);
  const deltas = chunks.filter((chunk) => chunk.type === "reasoning-delta");
  assert.ok(deltas.length > 1, `expected several reasoning deltas, got ${deltas.length}`);
  assert.ok(!deltas[0].text.startsWith("\n"), "the first reasoning piece carries no leading newline");
  // The authoritative model_end carries the newline too; settling must not
  // re-append it, and the block the host closes is the trimmed one.
  const blocks = chunks.filter((chunk) => chunk.type === "block-end").map((chunk) => chunk.block);
  assert.equal(blocks[0].text, "第一步，理解问题。第二步，给出结论。");
  assert.ok(!blocks[0].text.startsWith("\n"));
});

test("the answer is streamed in pieces, not held until the end", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  const chunks = await run(adapter);
  const deltas = chunks.filter((chunk) => chunk.type === "text-delta");
  assert.ok(deltas.length > 3, `expected several deltas, got ${deltas.length}`);
  assert.ok(deltas[0].text.length < textOf(chunks).length, "the first piece must be a piece");
});

test("a call the user stopped is recorded as stopped, not as a failure", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, tools, dispose } = mount(fx, { gateway: "http://127.0.0.1:9", baseURL: "http://127.0.0.1:9" });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "stalled";

  const controller = new AbortController();
  const running = run(adapter, { signal: controller.signal });
  setTimeout(() => controller.abort(), 120);
  const chunks = await running;
  assert.equal(finishOf(chunks), undefined, "an aborted stream ends without a finish chunk");

  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  assert.match(report, /上一次调用: .*stopped · \d+ms/);
});

test("a new credential restarts the CLI between calls, without a DSH restart", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx, { gateway: "http://127.0.0.1:9", baseURL: "http://127.0.0.1:9" });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  await run(adapter);
  const firstPid = JSON.parse(readFileSync(fx.logPath, "utf8").trim().split("\n")[0]).pid;

  // a QR login rewrites auth.json under the running server
  writeFileSync(
    fx.authPath,
    JSON.stringify({ auth: { accessToken: "fresh-token", loginType: "passport" }, account: { uid: "1" }, updatedAt: Date.now() }),
  );

  const chunks = await run(adapter);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" }, "the call after a login still works");

  const starts = readFileSync(fx.logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.event === "server-start");
  assert.equal(starts.length, 2, "the CLI was restarted with the new credential");
  assert.notEqual(starts[1].pid, firstPid);
});

test("a cancel that closes the generator still leaves a record", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, tools, dispose } = mount(fx, { gateway: "http://127.0.0.1:9", baseURL: "http://127.0.0.1:9" });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  // what the harness does on stop: close the stream instead of waiting for it
  const controller = new AbortController();
  const stream = adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
    tools: [],
    signal: controller.signal,
  });
  await stream.next();
  controller.abort();
  await stream.return(undefined);

  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  assert.match(report, /上一次调用: .*stopped · \d+ms — 用户中止/);
  // exactly once: the relay and the loop must not both record the same stop
  assert.equal((report.match(/stopped/g) ?? []).length, 1, report);
});

test("the doctor still shows a failure that a later turn overwrote", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, tools, dispose } = mount(fx, { gateway: "http://127.0.0.1:9", baseURL: "http://127.0.0.1:9" });
  t.after(dispose);

  // 1) a call the user stops
  process.env.FAKE_SCENARIO = "text";
  const controller = new AbortController();
  const stream = adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text: "写一篇长文" }] }],
    tools: [],
    signal: controller.signal,
  });
  await stream.next();
  controller.abort();
  await stream.return(undefined);

  // 2) the turn that asks the doctor, which overwrites "last call"
  process.env.FAKE_SCENARIO = "text";
  await run(adapter);

  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  assert.match(report, /最近几次调用:[\s\S]*stopped/);
});

test("a call copied out of the old transcript still executes", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "bracket";

  // the alias table is built from the tools this call was given
  const chunks = await run(adapter, {
    tools: [{ name: "read", description: "Read a file.", parameters: { type: "object", properties: { file_path: { type: "string" } } } }],
  });
  const calls = chunks.filter((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call").map((chunk) => chunk.block);
  assert.equal(calls.length, 1, JSON.stringify(chunks.map((c) => c.type)));
  assert.equal(calls[0].name, "read", "the dsh_ alias maps back to the harness name");
  assert.deepEqual(JSON.parse(calls[0].arguments), { file_path: "/tmp/a.js", todos: [1, 2] });
  assert.equal(textOf(chunks), "我来读一下文件。", "the call is not shown as prose");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
});

/* ------------------------------------------------------------------ *
 * Conversation continuity: a second call for the same DSH session
 * sends only the NEW messages and reuses the CLI conversation, and the
 * guards fall back to a full re-render whenever the transcript moves.
 * ------------------------------------------------------------------ */

/** The agent.start requests the fake CLI logged, in order. */
function starts(fx) {
  return readFileSync(fx.logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((request) => request.method === "agent.start");
}

/** A continuity adapter whose credential-file identity is controlled by the test. */
function mountIdentityContinuity(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-account-"));
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { conversationId: "conversation-a", content: "first" } },
    { type: "agent_end", data: { reason: "completed" } },
  ], { conversationIndexPath: join(dir, "conversations.json") });
  let uid = "account-a";
  t.mock.method(adapter, "storeUid", () => uid);
  return {
    adapter,
    index: adapter.getConversationIndex(adapter.getSettings()),
    setUid(next) { uid = next; },
  };
}

async function seedIdentityContinuity(adapter, index) {
  const user = { role: "user", content: [{ type: "text", text: "ALPHA" }] };
  const chunks = await run(adapter, { sessionId: "identity-session", messages: [user] });
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  const [key] = index.entries.keys();
  const entry = index.get(key);
  assert.ok(key && entry, "the first call persisted a continuity mapping");
  return {
    key,
    entry,
    messages: [
      user,
      { role: "assistant", content: [{ type: "text", text: "first" }] },
      { role: "user", content: [{ type: "text", text: "OMEGA" }] },
    ],
  };
}

const identitySse = (events) =>
  events.map((event) => `data: ${JSON.stringify({ event })}\n\n`).join("");

/** Switch only when the adapter actually pulls from the response body. */
function responseSwitchingIdentity(setUid, events) {
  const body = new TextEncoder().encode(identitySse(events));
  let switched = false;
  return new Response(new ReadableStream({
    pull(controller) {
      if (!switched) {
        switched = true;
        setUid("account-b");
      }
      controller.enqueue(body);
      controller.close();
    },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
}

test("an account switch inside acquire blocks the old delta and leaves its key untouched", async (t) => {
  const { adapter, index, setUid } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  const set = t.mock.method(index, "set");
  const forget = t.mock.method(index, "forget");
  const acquire = adapter.server.acquire.bind(adapter.server);
  t.mock.method(adapter.server, "acquire", async (signal) => {
    setUid("account-b");
    return acquire(signal);
  });
  const requestsBefore = adapter.server.request.mock.calls.length;

  const chunks = await run(adapter, { sessionId: "identity-session", messages: seed.messages });
  const failure = finishOf(chunks).reason.failure;
  assert.equal(failure.code, "TRANSPORT", "the fail-closed guard is retryable");
  assert.match(failure.message, /账号已变更/);
  assert.equal(adapter.server.request.mock.calls.length, requestsBefore, "agent.start is never sent after the switch");
  assert.equal(set.mock.calls.length, 0, "no stale-key write");
  assert.equal(forget.mock.calls.length, 0, "no stale-key invalidation");
  assert.deepEqual(index.get(seed.key), seed.entry, "the old account mapping remains intact");
  assert.equal(index.entries.size, 1, "no mapping was added for the new account");
  assert.equal(adapter.server.inflight, 0, "the acquired slot is released");
});

test("an account switch during a clean stream skips stale-key persistence", async (t) => {
  const { adapter, index, setUid } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  const set = t.mock.method(index, "set");
  const forget = t.mock.method(index, "forget");
  let continuation;
  adapter.server.request.mock.mockImplementation(async (_method, params) => {
    continuation = params;
    return responseSwitchingIdentity(setUid, [
      { type: "model_chunk", data: { conversationId: "conversation-followup", content: "second" } },
      { type: "agent_end", data: { reason: "completed" } },
    ]);
  });

  const chunks = await run(adapter, { sessionId: "identity-session", messages: seed.messages });
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.equal(continuation.conversationId, seed.entry.conversationId, "the request began as a normal old-account delta");
  assert.equal(set.mock.calls.length, 0, "the clean finish does not write under the old key");
  assert.equal(forget.mock.calls.length, 0, "a clean finish does not invalidate either account");
  assert.deepEqual(index.get(seed.key), seed.entry, "the previous mapping is unchanged");
  assert.equal(index.entries.size, 1, "the returned conversation was not persisted under a stale or new key");
});

test("an account switch during a failed stream does not forget the old key", async (t) => {
  const { adapter, index, setUid } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  const set = t.mock.method(index, "set");
  const forget = t.mock.method(index, "forget");
  let continuation;
  adapter.server.request.mock.mockImplementation(async (_method, params) => {
    continuation = params;
    return responseSwitchingIdentity(setUid, [
      { type: "model_chunk", data: { conversationId: "conversation-followup", content: "partial" } },
      { type: "agent_error", data: { error: "test stream failure" } },
    ]);
  });

  const chunks = await run(adapter, { sessionId: "identity-session", messages: seed.messages });
  assert.equal(finishOf(chunks).reason.kind, "error");
  assert.equal(continuation.conversationId, seed.entry.conversationId);
  assert.equal(set.mock.calls.length, 0, "an error never persists the returned conversation");
  assert.equal(forget.mock.calls.length, 0, "error invalidation does not forget a key after the account changed");
  assert.deepEqual(index.get(seed.key), seed.entry);
});

test("a tool that already ran marks the conversation resume, never a replay", async (t) => {
  const { adapter, index } = mountIdentityContinuity(t);
  const sse = (events) => new Response(identitySse(events), { headers: { "content-type": "text/event-stream" } });
  const markerText = '<<<catpaw_tool_call>>>[{"name":"dsh_bash","arguments":{"command":"pwd"}}]<<<end_catpaw_tool_call>>>';
  const tools = [{ name: "bash", description: "Run a command.", parameters: { type: "object", properties: { command: { type: "string" } } } }];
  const user = { role: "user", content: [{ type: "text", text: "ALPHA" }] };
  let call = 0;
  let continuation;
  adapter.server.request.mock.mockImplementation(async (_method, params) => {
    continuation = params;
    call += 1;
    if (call === 1) {
      return sse([
        { type: "model_chunk", data: { conversationId: "conversation-a", content: "first" } },
        { type: "agent_end", data: { reason: "completed" } },
      ]);
    }
    return sse([
      { type: "model_start", data: { turn: 1 } },
      { type: "model_chunk", data: { conversationId: "conversation-tool", content: markerText } },
      { type: "model_end", data: { message: { content: [] } } },
      { type: "turn_end", data: { turn: 1 } },
      { type: "agent_error", data: { error: "the CLI died right after the tool ran" } },
    ]);
  });

  await run(adapter, { sessionId: "identity-session", messages: [user], tools });
  const [key] = index.entries.keys();
  const seedMessages = [user, { role: "assistant", content: [{ type: "text", text: "first" }] }, { role: "user", content: [{ type: "text", text: "OMEGA" }] }];
  const broken = await run(adapter, { sessionId: "identity-session", messages: seedMessages, tools });
  assert.equal(finishOf(broken).reason.kind, "error");

  // The tool-call block had already reached the host, which means the backend
  // executed it: that is exactly the evidence the marker must carry, because a
  // fresh turn would run it a second time.
  const marker = index.get(key);
  assert.equal(marker.ok, false);
  assert.equal(marker.sideEffects, "tool", "a delivered tool-call block counts as a side effect");
  assert.equal(marker.conversationId, "conversation-tool");

  adapter.server.request.mock.mockImplementation(async (_method, params) => {
    continuation = params;
    return sse([
      { type: "model_chunk", data: { conversationId: "conversation-healed", content: "done" } },
      { type: "agent_end", data: { reason: "completed" } },
    ]);
  });
  const next = [...seedMessages, { role: "user", content: [{ type: "text", text: "carry on" }] }];
  const healed = await run(adapter, { sessionId: "identity-session", messages: next, tools });
  assert.deepEqual(finishOf(healed).reason, { kind: "stop" });
  assert.equal(continuation.conversationId, "conversation-tool", "the conversation holding the tool result is reused");
  assert.match(JSON.stringify(continuation), /已经执行过工具调用/, "the model is told not to re-run the tool");
  assert.doesNotMatch(JSON.stringify(continuation), /ALPHA/, "the prefix holding the tool result is not re-sent");
});

test("an error mid-turn leaves the conversation resumable instead of discarding it", async (t) => {
  const { adapter, index } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  const sse = (events) => new Response(identitySse(events), { headers: { "content-type": "text/event-stream" } });
  let continuation;
  adapter.server.request.mock.mockImplementation(async (_method, params) => {
    continuation = params;
    return sse([
      { type: "model_chunk", data: { conversationId: "conversation-broken", content: "partial answer" } },
      { type: "agent_error", data: { error: "test stream failure" } },
    ]);
  });

  const failed = await run(adapter, { sessionId: "identity-session", messages: seed.messages });
  assert.equal(finishOf(failed).reason.kind, "error");
  assert.equal(continuation.conversationId, seed.entry.conversationId);

  // The mapping does not vanish: it becomes a dirty marker recording what the
  // backend already did, so the next call can decide instead of guessing.
  const marker = index.get(seed.key);
  assert.equal(marker.ok, false, "the mapping survives the failure as a dirty marker");
  assert.equal(marker.conversationId, "conversation-broken", "the marker records the live conversation");
  assert.equal(marker.backendSessionAlive, true);
  assert.equal(marker.sideEffects, "none", "no tool reached execution");
  assert.equal(marker.partialCommitted, true, "the streamed text was already handed to the backend");
  assert.equal(marker.dirtyCause, "error");

  // The next call continues that conversation and only carries the suffix plus
  // one line telling the model where the last attempt broke off.
  adapter.server.request.mock.mockImplementation(async (_method, params) => {
    continuation = params;
    return sse([
      { type: "model_chunk", data: { conversationId: "conversation-healed", content: "the rest" } },
      { type: "agent_end", data: { reason: "completed" } },
    ]);
  });
  const next = [
    ...seed.messages,
    { role: "assistant", content: [{ type: "text", text: "partial answer" }] },
    { role: "user", content: [{ type: "text", text: "please go on" }] },
  ];
  const healed = await run(adapter, { sessionId: "identity-session", messages: next });
  assert.deepEqual(finishOf(healed).reason, { kind: "stop" });
  assert.equal(continuation.conversationId, "conversation-broken", "the broken conversation is reused, not replaced");
  assert.match(JSON.stringify(continuation), /请从断点处继续完成/, "the model is told the previous answer was cut off");
  assert.doesNotMatch(JSON.stringify(continuation), /ALPHA/, "the prefix already in the conversation is not re-sent");

  const healedEntry = index.get(seed.key);
  assert.equal(healedEntry.ok, true, "a clean finish clears the dirty marker");
  assert.equal(healedEntry.conversationId, "conversation-healed");
});

test("an account switch during a stopped stream does not forget the old key", async (t) => {
  const { adapter, index, setUid } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  const set = t.mock.method(index, "set");
  const forget = t.mock.method(index, "forget");
  const stops = [];
  let continuation;
  let switched = false;
  adapter.server.request.mock.mockImplementation(async (method, params, opts) => {
    if (method === "agent.stop") {
      stops.push(params);
      return new Response(null, { status: 200 });
    }
    continuation = params;
    return new Response(new ReadableStream({
      start(controller) {
        const abort = () => controller.error(opts.signal.reason ?? new Error("aborted"));
        if (opts.signal.aborted) abort();
        else opts.signal.addEventListener("abort", abort, { once: true });
      },
      pull(controller) {
        if (switched) return;
        switched = true;
        setUid("account-b");
        controller.enqueue(new TextEncoder().encode(identitySse([
          { type: "model_chunk", data: { conversationId: "conversation-followup", content: "partial" } },
        ])));
      },
    }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
  });

  const controller = new AbortController();
  const stream = adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: seed.messages,
    system: "",
    tools: [],
    sessionId: "identity-session",
    signal: controller.signal,
  });
  const first = await stream.next();
  assert.equal(first.value.type, "block-start", "the old-account delta started streaming");
  assert.equal(continuation.conversationId, seed.entry.conversationId);
  controller.abort();
  await stream.return(undefined);

  assert.equal(set.mock.calls.length, 0, "a stopped stream never persists");
  assert.equal(forget.mock.calls.length, 0, "stop invalidation does not forget a key after the account changed");
  assert.deepEqual(index.get(seed.key), seed.entry);
  assert.deepEqual(stops, [{ conversationId: "conversation-followup" }], "the in-flight conversation is stopped");
  assert.equal(adapter.server.inflight, 0);
});

test("continuation cancellation before the first frame stops the known conversationId", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-cancel-"));
  const adapter = mountStream(t, [], { conversationIndexPath: join(dir, "conversations.json") });
  const user1 = { role: "user", content: [{ type: "text", text: "ALPHA" }] };
  const user2 = { role: "user", content: [{ type: "text", text: "OMEGA" }] };
  const assistant = { role: "assistant", content: [{ type: "text", text: "first" }] };
  const stops = [];
  let starts = 0;
  let continuation;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  adapter.server.request.mock.mockImplementation(async (method, params, opts) => {
    if (method === "agent.stop") {
      stops.push(params);
      return new Response(null, { status: 200 });
    }
    starts += 1;
    if (starts === 1) {
      return new Response(
        `data: ${JSON.stringify({ event: { type: "model_chunk", data: { conversationId: "conv-known", content: "first" } } })}\n\n` +
          `data: ${JSON.stringify({ event: { type: "agent_end", data: { reason: "completed" } } })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    continuation = params;
    markStarted();
    return new Response(new ReadableStream({
      start(controller) {
        const abort = () => controller.error(opts.signal.reason ?? new Error("aborted"));
        if (opts.signal.aborted) abort();
        else opts.signal.addEventListener("abort", abort, { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });

  await run(adapter, { sessionId: "cancel-session", messages: [user1] });
  const controller = new AbortController();
  const stream = adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [user1, assistant, user2],
    system: "",
    tools: [],
    sessionId: "cancel-session",
    signal: controller.signal,
  });
  const pending = stream.next();
  await started;
  assert.equal(continuation.conversationId, "conv-known", "the continuation id is known before any SSE frame");
  controller.abort();
  const result = await pending;
  assert.equal(result.done, true, "cancellation yields no finish chunk");
  assert.equal(result.value, undefined);
  assert.deepEqual(stops, [{ conversationId: "conv-known" }], "agent.stop uses the pre-frame fallback");
  assert.equal(adapter.server.inflight, 0);
});

test("a second call for the same session continues the CLI conversation with a delta", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  const user1 = { role: "user", content: [{ type: "text", text: "ALPHA" }] };
  const assistant = {
    role: "assistant",
    content: [
      { type: "text", text: "ans" },
      { type: "tool-call", id: "c1", name: "bash", arguments: '{"command":"ls"}' },
    ],
  };
  const tool = { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "BETA-RESULT" }] };
  const user2 = { role: "user", content: [{ type: "text", text: "OMEGA" }] };

  await run(adapter, { sessionId: "sess-1", messages: [user1] });
  const [first] = starts(fx);
  assert.equal(first.params.conversationId, undefined, "the first call opens a fresh conversation");

  await run(adapter, { sessionId: "sess-1", messages: [user1, assistant, tool, user2] });
  const [, second] = starts(fx);
  // It continues the same conversation...
  assert.equal(second.params.conversationId, first.result?.conversationId ?? "fake-conversation");
  const delta = second.params.content[0].text;
  // ...sending the tool result and the new user message...
  assert.match(delta, /BETA-RESULT/, "the new tool result is in the delta");
  assert.match(delta, /OMEGA/, "the new user message is in the delta");
  // ...but not the already-sent prefix, and not the assistant's own words.
  assert.doesNotMatch(delta, /ALPHA/, "the prefix message is not re-sent");
  assert.doesNotMatch(delta, /"ans"/, "the assistant's answer is not re-sent");
});

test("an edited prefix falls back to a fresh full render", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  await run(adapter, { sessionId: "sess-2", messages: [{ role: "user", content: [{ type: "text", text: "ORIG" }] }] });
  const [first] = starts(fx);

  // The user reworded the FIRST message: the stored prefix no longer matches.
  await run(adapter, {
    sessionId: "sess-2",
    messages: [
      { role: "user", content: [{ type: "text", text: "ORIG, but edited" }] },
      { role: "user", content: [{ type: "text", text: "NEXT" }] },
    ],
  });
  const [, second] = starts(fx);
  assert.equal(second.params.conversationId, undefined, "a diverged prefix opens a new conversation");
  assert.match(second.params.content[0].text, /ORIG, but edited/, "the edited message is in the fresh render");
  assert.match(second.params.content[0].text, /NEXT/, "the new message is in the fresh render");
  void first;
});

// ---------------------------------------------------------------------------
// Continuity telemetry: the doctor's 上一次调用 line names WHY a call went
// fresh (or rode a delta), so a lost delta baseline is visible, not silent.
// ---------------------------------------------------------------------------

test("continuityTagOf names every plan mode and fresh reason", () => {
  assert.equal(continuityTagOf({ mode: "delta" }, []), " · 增量续接");
  assert.equal(continuityTagOf({ mode: "resume" }, []), " · 续接（工具已执行）");
  assert.equal(continuityTagOf({ mode: "continue" }, []), " · 续写（正文已落）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "no-mapping" }, []), " · 全量（新会话）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "disabled" }, []), " · 全量（未开启）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "auxiliary" }, []), " · 全量（辅助请求）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "shorter" }, []), " · 全量（历史变短）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "edited" }, []), " · 全量（历史被改写）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "dirty" }, []), " · 全量（上轮中断）");
  // An unknown reason prints raw rather than silently becoming empty.
  assert.equal(continuityTagOf({ mode: "fresh", reason: "brand-new" }, []), " · 全量（brand-new）");
});

test("contextTagOf names this round's characters, budget, and what was omitted", () => {
  assert.equal(contextTagOf("abc", {}), " · 上下文 3 字");
  assert.equal(contextTagOf("abc", { budget: 100 }), " · 上下文 3/100 字");
  assert.equal(
    contextTagOf("abc", { budget: 100, omitted: 2, kinds: { tool: 1, assistant: 1 } }),
    " · 上下文 3/100 字 · 省略 2 条（模型消息 1、工具结果 1）",
  );
  // Clipping without dropping is reported as clipping, never as omission.
  assert.equal(contextTagOf("abc", { budget: 100, clipped: 4 }), " · 上下文 3/100 字 · 裁剪 4 条");
  // No telemetry at all: still names the character count, nothing invented.
  assert.equal(contextTagOf(undefined, undefined), " · 上下文 0 字");
});

test("continuityTagOf tags a host-rewritten prefix with 宿主压缩 only when a checkpoint is present", () => {
  const checkpoint = {
    role: "user",
    source: { kind: "compact-checkpoint", compactionId: "c-1" },
    content: [{ type: "text", text: "<compacted-summary>…</compacted-summary>" }],
  };
  const plain = { role: "user", content: [{ type: "text", text: "edited" }] };
  assert.equal(continuityTagOf({ mode: "fresh", reason: "edited" }, [checkpoint, plain]), " · 全量（历史被改写·宿主压缩）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "shorter" }, [checkpoint]), " · 全量（历史变短·宿主压缩）");
  // No checkpoint: a user edit or a pruner rewrite the bridge cannot attribute —
  // the tag stays plain so it never claims host compaction it did not see.
  assert.equal(continuityTagOf({ mode: "fresh", reason: "edited" }, [plain]), " · 全量（历史被改写）");
  assert.equal(continuityTagOf({ mode: "fresh", reason: "no-mapping" }, [checkpoint]), " · 全量（新会话）");
  // Non-user messages never count as checkpoints.
  assert.equal(continuityTagOf({ mode: "fresh", reason: "edited" }, [{ role: "tool", source: { kind: "compact-checkpoint" } }]), " · 全量（历史被改写）");
});

test("a fresh call names its plan reason on the doctor line", async (t) => {
  // No sessionId: there is no continuity index at all, so the plan is
  // fresh/no-mapping and the tag says 新会话.
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "回答。" } },
    { type: "agent_end", data: { reason: "completed" } },
  ]);
  const chunks = await run(adapter);
  assert.deepEqual(finishOf(chunks).reason, { kind: "stop" });
  assert.match(adapter.server.lastCall.detail, /全量（新会话）/);
  assert.match(adapter.server.lastCall.detail, /上下文 \d+\/120000 字/, "the round's spent characters are on the line too");
});

test("a host compaction checkpoint that rewrites the prefix is tagged 宿主压缩", async (t) => {
  const { adapter, index } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  // The host compacted the stored prefix: the first user message is replaced
  // by the checkpoint it wrote (a user message carrying the checkpoint
  // source), the retained tail follows.
  await run(adapter, {
    sessionId: "identity-session",
    messages: [
      {
        role: "user",
        source: { kind: "compact-checkpoint", compactionId: "c-1" },
        content: [{ type: "text", text: "<compacted-summary>ALPHA…</compacted-summary>" }],
      },
      seed.messages[2],
    ],
  });
  assert.match(adapter.server.lastCall.detail, /全量（历史被改写·宿主压缩）/, "the doctor line names the host rewrite");
  // The diverged mapping was forgotten — then the CLEAN finish of the fresh
  // call writes a new one for the same key (the compacted transcript now
  // anchors the next delta). The new entry covers the new prefix.
  assert.equal(index.get(seed.key)?.sentCount, 2, "the fresh call re-anchored the mapping on the compacted transcript");
});

test("an edited prefix without a checkpoint carries no 宿主压缩 tag", async (t) => {
  const { adapter, index } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  await run(adapter, {
    sessionId: "identity-session",
    messages: [
      { role: "user", content: [{ type: "text", text: "ALPHA, but edited" }] },
      seed.messages[2],
    ],
  });
  assert.match(adapter.server.lastCall.detail, /全量（历史被改写）/);
  assert.doesNotMatch(adapter.server.lastCall.detail, /宿主压缩/, "no checkpoint, no host-compaction claim");
});

test("a clean delta still records 增量续接 on the doctor line", async (t) => {
  const { adapter, index } = mountIdentityContinuity(t);
  const seed = await seedIdentityContinuity(adapter, index);
  await run(adapter, { sessionId: "identity-session", messages: seed.messages });
  assert.match(adapter.server.lastCall.detail, /增量续接/);
});

test("a failed fresh call carries the continuity tag on the doctor line too", async (t) => {
  const adapter = mountStream(t, [
    { type: "model_chunk", data: { content: "部分回答。" } },
    { type: "agent_error", data: { error: "后端崩了" } },
  ]);
  const chunks = await run(adapter);
  assert.equal(finishOf(chunks).reason.kind, "error");
  assert.equal(adapter.server.lastCall.outcome, "error");
  assert.match(adapter.server.lastCall.detail, /全量（新会话）/);
});

test("a different session id never reuses another session's conversation", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  await run(adapter, { sessionId: "sess-A", messages: [{ role: "user", content: [{ type: "text", text: "a" }] }] });
  await run(adapter, { sessionId: "sess-B", messages: [{ role: "user", content: [{ type: "text", text: "b" }] }] });
  const [first, second] = starts(fx);
  // The fake answers a fixed id when none is requested, so both are fresh;
  // the point is that the second call did not hand the first's id forward.
  assert.equal(second.params.conversationId, undefined);
  void first;
});

test("a disabled continuity setting never sends a delta", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx, { conversationContinuity: false });
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";

  await run(adapter, { sessionId: "sess-3", messages: [{ role: "user", content: [{ type: "text", text: "one" }] }] });
  await run(adapter, {
    sessionId: "sess-3",
    messages: [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
    ],
  });
  const [first, second] = starts(fx);
  assert.equal(second.params.conversationId, undefined, "with continuity off every call is fresh");
  void first;
});

test("discovery closes a live native tool the seed list never named", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  // The fake build offers one tool the bridge's 23-name seed does not know.
  process.env.FAKE_TOOLS = JSON.stringify(["bash", "powershell", "future_tool"]);
  t.after(() => delete process.env.FAKE_TOOLS);
  const { adapter, tools, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "text";
  await run(adapter);

  // The bridge patched the running CLI to exclude the newcomer...
  const configure = readFileSync(fx.logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((request) => request.method === "server.configure");
  assert.equal(configure.length, 1, "exactly one patch, not a loop");
  assert.ok(configure[0].params.config.excludeTools.includes("future_tool"), "the patch names the leak");

  // ...and the doctor reports the closed surface.
  const doctor = tools.find((tool) => tool.name === "catpaw_doctor");
  const { report } = await doctor.execute({});
  assert.match(report, /原生工具:.*模型可见 0 个/);
  assert.match(report, /future_tool/);
});

// ---------------------------------------------------------------------------
// C2 recency nudge: a round's structured signals (rescued bare-JSON calls)
// ride the doctor record into the NEXT round's prompt, fresh or delta.
// ---------------------------------------------------------------------------

test("a rescued bare-JSON round records a raw_json signal on the last call", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  const { adapter, dispose } = mount(fx);
  t.after(dispose);
  process.env.FAKE_SCENARIO = "toolRawJson";
  const chunks = await run(adapter);

  // The forgotten-marker call still executed, and nothing raw leaked to prose.
  const call = chunks.find((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call");
  assert.ok(call, "the bare-JSON call was rescued, not lost");
  assert.equal(call.block.name, "bash", "the dsh_ alias maps back to the host tool");
  assert.equal(textOf(chunks), "我来运行命令。", "the bare JSON never prints as prose");
  assert.deepEqual(finishOf(chunks).reason, { kind: "tool-calls" });
  // The signal is STRUCTURED on the doctor record (the next round's prompt
  // reads it, no parsing of a drifting detail string), and the detail line
  // still names the rescue for humans.
  assert.deepEqual(adapter.server.lastCall.signals, [{ id: "raw_json", count: 1 }]);
  assert.match(adapter.server.lastCall.detail, /裸 JSON 调用已挽回 ×1/);
});

test("the next delta re-announces a rescued bare-JSON slip", async (t) => {
  spawnGate(t);
  const fx = fixtures();
  // Two rounds against ONE server, so the second prompt is a delta of the
  // first conversation. The scenario file is what lets the fake flip what
  // the model "says" between the two agent.starts (the env is a spawn-time
  // snapshot; the file is re-read per request).
  const scenarioFile = join(fx.dir, "scenario");
  process.env.FAKE_SCENARIO_FILE = scenarioFile;
  t.after(() => delete process.env.FAKE_SCENARIO_FILE);
  writeFileSync(scenarioFile, "toolRawJson");
  const { adapter, dispose } = mount(fx);
  t.after(dispose);

  const user1 = { role: "user", content: [{ type: "text", text: "ALPHA" }] };
  const assistant = {
    role: "assistant",
    content: [
      { type: "text", text: "ans" },
      { type: "tool-call", id: "c1", name: "bash", arguments: '{"command":"ls"}' },
    ],
  };
  const tool = { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "BETA-RESULT" }] };
  const user2 = { role: "user", content: [{ type: "text", text: "OMEGA" }] };

  await run(adapter, { sessionId: "sess-rawjson", messages: [user1] });
  assert.deepEqual(adapter.server.lastCall.signals, [{ id: "raw_json", count: 1 }]);

  writeFileSync(scenarioFile, "text");
  await run(adapter, { sessionId: "sess-rawjson", messages: [user1, assistant, tool, user2] });
  const [first, second] = starts(fx);
  assert.equal(second.params.conversationId, first.result?.conversationId ?? "fake-conversation", "the second call continues the conversation");
  const delta = second.params.content[0].text;
  assert.match(delta, /OMEGA/, "the new user message is in the delta");
  assert.match(delta, /上一轮工具调用以裸 JSON 出现/, "the bare-JSON nudge is re-announced in the delta");
  assert.doesNotMatch(delta, /ALPHA/, "the prefix message is not re-sent");
});
