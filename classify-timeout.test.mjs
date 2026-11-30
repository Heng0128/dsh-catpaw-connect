import assert from "node:assert/strict";
import test from "node:test";
import {
  CatPawAdapter,
  FAILURE_CODES,
  SEMANTIC_FRAME_TYPES,
  TIMEOUT_KINDS,
  WATCHDOG_LAYERS,
  TIMEOUT_REPORT,
  classifyTimeout,
  classifyTransportFailure,
  errorFinish,
  failure,
  gateRetryableCode,
  isTransportStreamError,
} from "./lib/adapter.mjs";

/**
 * The timeout classifier is the whole point of the four-kind split: the CODE a
 * failed turn reports decides whether the HOST reruns the step, and a rerun
 * replays whatever the step already did. These fixtures pin the two halves of
 * that decision — which counters mean what, and which code each one reports —
 * so a later refactor cannot quietly move a side-effecting failure back into
 * the retry table.
 *
 * They were a probe script under `temp/` first; a probe that is not in the
 * suite stops guarding anything the day after it was written.
 */

test("classify: silence is zero bytes and zero semantic frames, whichever layer fired", () => {
  assert.equal(
    classifyTimeout({ sawAnyData: false, semanticFrames: 0, layer: WATCHDOG_LAYERS.firstByte }),
    TIMEOUT_KINDS.silence,
  );
  assert.equal(
    classifyTimeout({ sawAnyData: false, semanticFrames: 0, layer: WATCHDOG_LAYERS.byteIdle }),
    TIMEOUT_KINDS.silence,
  );
});

test("classify: stall is bytes without semantics (keep-alives only)", () => {
  assert.equal(
    classifyTimeout({ sawAnyData: true, semanticFrames: 0, layer: WATCHDOG_LAYERS.byteIdle }),
    TIMEOUT_KINDS.stall,
  );
  // The ping-only zombie: the socket kept delivering, the task never moved.
  // It is caught by the SEMANTIC layer and still reports `stall`, not silence.
  assert.equal(
    classifyTimeout({ sawAnyData: true, semanticFrames: 0, layer: WATCHDOG_LAYERS.semanticIdle }),
    TIMEOUT_KINDS.stall,
  );
});

test("classify: progress plus the hard cap is hardCap, progress plus a quiet window is interrupted", () => {
  assert.equal(
    classifyTimeout({ sawAnyData: true, semanticFrames: 7, layer: WATCHDOG_LAYERS.hardCap }),
    TIMEOUT_KINDS.hardCap,
  );
  assert.equal(
    classifyTimeout({ sawAnyData: true, semanticFrames: 7, layer: WATCHDOG_LAYERS.semanticIdle }),
    TIMEOUT_KINDS.interrupted,
  );
});

test("classify: the legacy totalPhase dialect still reads as the hard cap", () => {
  // Call sites outside this file were written against the two-timer world;
  // they must not mislabel a hard-cap death as an interrupted stream.
  assert.equal(classifyTimeout({ sawAnyData: true, semanticFrames: 2, totalPhase: true }), TIMEOUT_KINDS.hardCap);
  assert.equal(classifyTimeout({ sawAnyData: true, semanticFrames: 2, totalPhase: false }), TIMEOUT_KINDS.interrupted);
  // Silence keeps outranking the clock: nothing ever arrived, so the honest
  // record is `silence` no matter which timer was the one to fire.
  assert.equal(classifyTimeout({ sawAnyData: false, semanticFrames: 0, totalPhase: true }), TIMEOUT_KINDS.silence);
});

test("classify: semantic frames alone decide progress, even before any byte was seen", () => {
  // Contrived (a frame cannot be parsed without bytes) but it pins the
  // precedence: semantics outrank liveness, so the counters cannot drift into
  // a "bytes but no frames" reading of a turn that clearly did work.
  assert.equal(classifyTimeout({ sawAnyData: false, semanticFrames: 1, layer: WATCHDOG_LAYERS.semanticIdle }), TIMEOUT_KINDS.interrupted);
});

test("frames: lifecycle frames are excluded from progress, semantic frames are included", () => {
  const lifecycle = [
    "turn_start",
    "model_start",
    "agent_restart",
    "agent_stopping",
    "agent_stopped",
    "interaction_pending",
    "agent_error",
    "compact_failed",
    "retry",
  ];
  for (const type of lifecycle) {
    assert.equal(SEMANTIC_FRAME_TYPES.has(type), false, `${type} must not count as progress`);
  }
  for (const type of ["model_chunk", "tool_execution_start", "tool_execution_result", "turn_end", "agent_end"]) {
    assert.equal(SEMANTIC_FRAME_TYPES.has(type), true, `${type} must count as progress`);
  }
});

test("report: every kind reports STREAM_CLOSED — a timeout is never host-retryable", () => {
  for (const kind of Object.values(TIMEOUT_KINDS)) {
    assert.equal(TIMEOUT_REPORT[kind].code, FAILURE_CODES.streamClosed, `${kind} must not be retryable`);
  }
  assert.equal("budget" in TIMEOUT_KINDS, false, "the 600s budget kind must be gone");
});

test("report: the hard cap says 安全上限 and no kind mentions a budget", () => {
  const label = TIMEOUT_REPORT[TIMEOUT_KINDS.hardCap].label;
  assert.match(label, /安全上限/);
  for (const kind of Object.values(TIMEOUT_KINDS)) {
    assert.equal(/预算/.test(TIMEOUT_REPORT[kind].label), false, `${kind} still claims a budget`);
  }
});

test("report: every timeout kind has a code and a label", () => {
  for (const kind of Object.values(TIMEOUT_KINDS)) {
    assert.equal(typeof TIMEOUT_REPORT[kind]?.code, "string", `missing code for ${kind}`);
    assert.ok(TIMEOUT_REPORT[kind]?.label?.length > 0, `missing label for ${kind}`);
  }
});

test("failure carries the kind and the counters into the finish payload", () => {
  const error = failure("x", FAILURE_CODES.streamClosed, { kind: "silence", frames: 0, semanticFrames: 0, sawAnyData: false });
  assert.equal(error.code, "STREAM_CLOSED");
  assert.equal(error.kind, "silence");
  assert.equal(error.sawAnyData, false);
  const finish = errorFinish(error, FAILURE_CODES.streamClosed);
  assert.equal(finish.reason.failure.code, FAILURE_CODES.streamClosed);
  assert.equal(finish.reason.failure.message, "x");
});

test("failure without meta does not inject an empty kind", () => {
  const error = failure("y", FAILURE_CODES.permanent);
  assert.equal("kind" in error, false);
});

test("transport: a death with zero progress stays retryable TRANSPORT", () => {
  const verdict = classifyTransportFailure({ semanticFrames: 0 });
  assert.equal(verdict.code, FAILURE_CODES.transport);
  assert.equal(verdict.kind, "");
});

test("transport: a death after progress reports STREAM_CLOSED(interrupted) so the host cannot replay it", () => {
  const verdict = classifyTransportFailure({ semanticFrames: 3 });
  assert.equal(verdict.code, FAILURE_CODES.streamClosed);
  assert.equal(verdict.kind, TIMEOUT_KINDS.interrupted);
});

test("transport: a delivered host tool-call block is progress even with zero CLI frames", () => {
  // `excludeNativeTools` (the default) means the CLI executes nothing, so no
  // `tool_execution_*` frame ever arrives. Counting only `semanticFrames`
  // would then call a turn that already handed the host `rm -rf` retryable
  // TRANSPORT — the exact duplicated-side-effect case this table exists for.
  const verdict = classifyTransportFailure({ semanticFrames: 0, sideEffects: "possible" });
  assert.equal(verdict.code, FAILURE_CODES.streamClosed);
  assert.equal(verdict.kind, TIMEOUT_KINDS.interrupted);

  // `observed` (a CLI tool really reported a result) is just as fatal to a replay.
  const observed = classifyTransportFailure({ semanticFrames: 0, sideEffects: "observed" });
  assert.equal(observed.code, FAILURE_CODES.streamClosed);

  // The retryable branch must survive untouched when nothing ran.
  const clean = classifyTransportFailure({ semanticFrames: 0, sideEffects: "none" });
  assert.equal(clean.code, FAILURE_CODES.transport);
  assert.equal(clean.kind, "");
});

test("retry table: neither TIMEOUT nor STREAM_CLOSED may be retried", () => {
  // `providerRetryPolicy` reads no settings, so a bare prototype instance is
  // enough to read the list the host will register.
  const policy = Object.create(CatPawAdapter.prototype).providerRetryPolicy();
  assert.equal(policy.retryableCodes.includes(FAILURE_CODES.timeout), false);
  assert.equal(policy.retryableCodes.includes(FAILURE_CODES.streamClosed), false);
  // TRANSPORT is still here ON PURPOSE: emission-time selection narrows it to
  // "died before any progress", which is the only case a rerun is harmless.
  assert.equal(policy.retryableCodes.includes(FAILURE_CODES.transport), true);
});

test("transport shapes: raw socket deaths are recognised, known codes are left alone", () => {
  const wrapped = new TypeError("fetch failed");
  wrapped.cause = { code: "ECONNRESET" };
  assert.equal(isTransportStreamError(wrapped), true);
  assert.equal(isTransportStreamError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })), true);
  // A code the adapter already decided must not be reinterpreted as transport,
  // or the STREAM_CLOSED verdict above would be overwritten on the way out.
  assert.equal(isTransportStreamError(failure("x", FAILURE_CODES.streamClosed, { kind: "silence" })), false);
  assert.equal(isTransportStreamError(new Error("a plain model error")), false);
});

test("gate: a retryable code is downgraded once a tool was delivered", () => {
  const delivered = { semanticFrames: 0, sideEffects: SIDE_EFFECT_STATES.possible, partialChars: 0 };
  const clean = { semanticFrames: 0, sideEffects: SIDE_EFFECT_STATES.none, partialChars: 0 };

  // The point of the gate: it reads the LEDGER, so a code added to the retry
  // table tomorrow is covered today. Iterating the table is the assertion.
  for (const code of RETRYABLE_CODES) {
    assert.deepEqual(gateRetryableCode(code, delivered), {
      code: FAILURE_CODES.streamClosed,
      blockedFrom: code,
      blockedBy: "side-effects",
    });
    assert.deepEqual(gateRetryableCode(code, clean), { code, blockedFrom: "", blockedBy: "" });
  }

  // Codes the host never retries keep their identity: the doctor line and the
  // message still have to say what actually broke.
  assert.deepEqual(gateRetryableCode(FAILURE_CODES.permanent, delivered), {
    code: FAILURE_CODES.permanent,
    blockedFrom: "",
    blockedBy: "",
  });
  assert.deepEqual(gateRetryableCode(FAILURE_CODES.timeout, delivered), {
    code: FAILURE_CODES.timeout,
    blockedFrom: "",
    blockedBy: "",
  });

  // `observed` is exactly as delivered as `possible` — the bridge sees a tool
  // that ran, not a guess — and both must block a replay.
  assert.equal(
    gateRetryableCode("TRANSPORT", { sideEffects: SIDE_EFFECT_STATES.observed }).code,
    FAILURE_CODES.streamClosed,
  );

  // No ledger at all means an attempt that recorded nothing; nothing is
  // invented, so the code passes through unchanged.
  assert.deepEqual(gateRetryableCode("SERVER", undefined), { code: "SERVER", blockedFrom: "", blockedBy: "" });

  // The host normalises codes, so a lowercase one must not slip past the table.
  assert.equal(gateRetryableCode("server", delivered).code, FAILURE_CODES.streamClosed);
});

test("gate: the blocked code is the one the host already refuses to retry", () => {
  // The gate must not invent a new code: it borrows STREAM_CLOSED so the host
  // contract ("keep the partial answer, never replay") holds unchanged.
  const policy = Object.create(CatPawAdapter.prototype).providerRetryPolicy();
  const blocked = gateRetryableCode(FAILURE_CODES.transport, { sideEffects: "possible" }).code;
  assert.equal(blocked, FAILURE_CODES.streamClosed);
  assert.equal(policy.retryableCodes.includes(blocked), false);
});

import { RETRYABLE_CODES, SIDE_EFFECT_STATES } from "./lib/recovery.mjs";

test("gate: half an answer on screen also forbids a replay (Step B)", () => {
  // No tool ran, so the old rule called this attempt retryable and the host
  // replayed the whole round — the user watched their half-written answer get
  // replaced. Text published is exactly as much a reason not to replay as a
  // tool handed over.
  const shown = { semanticFrames: 1, sideEffects: SIDE_EFFECT_STATES.none, partialChars: 42 };

  for (const code of RETRYABLE_CODES) {
    assert.deepEqual(gateRetryableCode(code, shown), {
      code: FAILURE_CODES.streamClosed,
      blockedFrom: code,
      blockedBy: "visible-output",
    });
  }

  // The classifier reads the same predicate, so the two cannot disagree about
  // whether this attempt may be re-run.
  assert.equal(classifyTransportFailure({ semanticFrames: 0, partialChars: 42 }).code, FAILURE_CODES.streamClosed);
  assert.equal(classifyTransportFailure({ semanticFrames: 0, partialChars: 0 }).code, FAILURE_CODES.transport);

  // A tool always outranks text in the report: "it ran" is the more serious of
  // the two facts and the one that explains a duplicated command.
  assert.equal(
    gateRetryableCode("TRANSPORT", { sideEffects: SIDE_EFFECT_STATES.possible, partialChars: 9 }).blockedBy,
    "side-effects",
  );
});
