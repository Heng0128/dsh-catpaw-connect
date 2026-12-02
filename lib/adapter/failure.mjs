/**
 * Failure taxonomy, timeout classification, retry arithmetic and usage mapping
 * for the CatPaw adapter.
 *
 * Split out of `adapter.mjs`, which had grown past 3800 lines. Everything here
 * answers a question about a failed or partial round and can be read without
 * knowing how a turn is driven. `adapter.mjs` imports it back and re-exports it
 * with `export *`, so every existing import site keeps working unchanged.
 */
import { freezeLedger, replaySafe, RETRYABLE_CODES, SIDE_EFFECT_STATES } from "../recovery.mjs";
/**
 * Map one CatPaw round's token stats onto the harness `usage` chunk shape, so
 * the GUI's per-turn stat readout (input/output/cache tokens, points cost)
 * works for plugin providers too. Optional keys the backend did not report are
 * left out; the host-required input/output sides are independently zeroed. A
 * payload with nothing usable is `undefined`.
 */
export function usagePayload(usageStats, creditCost) {
  if (!usageStats || typeof usageStats !== "object") return undefined;
  const number = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const out = {
    inputTokens: number(usageStats.promptTokens),
    outputTokens: number(usageStats.completionTokens),
    totalTokens: number(usageStats.totalTokens),
    cacheReadTokens: number(usageStats.cacheReadTokens),
    cacheWriteTokens: number(usageStats.cacheWriteTokens),
  };
  const cost = Number(creditCost);
  if (creditCost !== null && creditCost !== undefined && Number.isFinite(cost)) {
    out.creditCost = cost;
  }
  const filled = Object.fromEntries(Object.entries(out).filter(([, value]) => value !== undefined));
  if (Object.keys(filled).length === 0) return undefined;
  // The host's TokenUsage requires both sides. Fill each missing side
  // independently so a one-sided backend report still satisfies the contract.
  if (filled.inputTokens === undefined) filled.inputTokens = 0;
  if (filled.outputTokens === undefined) filled.outputTokens = 0;
  return filled;
}

/**
 * Failure codes the harness's retry policy understands. Every value is a
 * member of the host's `LLM_FAILURE_CODES` (dsh-llm `error.ts`) and, more
 * importantly, every value here is one the host does NOT mark
 * `retryChoice`: the bridge only reaches these codes when repeating the same
 * request cannot help (a rejected request, a dead credential, a malformed
 * tool call). Transient faults report `TIMEOUT` / `TRANSPORT` /
 * `RATE_LIMIT`, which the host's retry policy does recognise.
 *
 * `unsupportedControls` keeps its key for the ignored-control path; its value
 * is `INVALID_REQUEST` rather than `UNSUPPORTED_OPTION` on purpose — the
 * latter is a retry choice on the host side and would make the loop repeat a
 * request that can never succeed.
 */
export const FAILURE_CODES = {
  timeout: "TIMEOUT",
  // The shared "we gave up on this stream" code for the timeout family (see
  // `TIMEOUT_KINDS`): `stall`, `silence` and `interrupted` all report it, and
  // none of them may appear in `retryableCodes` — a host-level retry re-sends
  // the whole turn, and the turn may already have produced side effects (tool
  // calls). Per-kind behaviour (probe, resume, one bounded retry) belongs
  // INSIDE the plugin, before the failure is reported: that is where the
  // stream's own evidence is still in hand, and that is where step 4 puts
  // silence's single plugin-level retry.
  //
  // Why `silence` does not simply report `TRANSPORT` (which IS retryable): the
  // honest reason is that the probe is not built yet. At the instant silence
  // fires we cannot tell "backend alive, reply lost" from "backend dead, turn
  // half-run", so an automatic retry would risk replaying a turn whose tool
  // side effects already happened. Once the probe lands, silence can move to
  // TRANSPORT with NO host-schema change: the code is chosen per instance at
  // emission time, so TRANSPORT stays retryable for genuine network faults —
  // narrow it to "a connection that died before any progress" and report
  // STREAM_CLOSED instead when progress exists. Do not record the wrong reason
  // ("using TRANSPORT would drag silence out of the list"): it is false, the
  // code is per-instance, not per-list.
  streamClosed: "STREAM_CLOSED",
  // The backend spent its own retry budget (step ⑤). It shares the host-visible
  // VALUE with the timeout family — a replay re-sends a turn that may already
  // have run tools, so the host must not retry on its own — but it is a
  // separate KEY on purpose: the doctor, the tests and the recovery policy all
  // have to be able to tell "the backend kept restarting without progress"
  // apart from "the stream went silent". Whether a replay is allowed is still
  // decided by the ledger (sideEffects === "none"), never by this code.
  backendExhausted: "STREAM_CLOSED",
  transport: "TRANSPORT",
  rateLimit: "RATE_LIMIT",
  server: "SERVER",
  empty: "EMPTY_RESPONSE",
  unsupportedControls: "INVALID_REQUEST",
  permanent: "PI_AI_ERROR",
};

/**
 * The four shapes a timeout can take, as seen by the plugin's own counters.
 *
 * There is no "budget" kind any more: the old wall-clock budget (600s) killed
 * turns that were demonstrably working, and a killed-but-working turn is
 * exactly the case that had to be replayed to be useful. The only remaining
 * clock of that shape is the hard cap — six hours by default (`hardCapMs`,
 * `0` disables it), never extended — which is
 * a runaway backstop, not a budget. All four kinds report `STREAM_CLOSED`, so
 * none of them can be replayed by the host on its own; the recovery decision
 * (lib/recovery.mjs) reads the LEDGER, not the code.
 */
export const TIMEOUT_KINDS = {
  hardCap: "hardCap",
  stall: "stall",
  silence: "silence",
  interrupted: "interrupted",
};

/**
 * Layers of the watchdog, in the order they are meant to fire.
 *
 * `firstByte`     — nothing at all has arrived yet (a dead gateway answers
 *                   with silence, not with a reset). Disarmed by the first
 *                   byte, whatever it carries. `thinking` mode gets a longer
 *                   one: the first token of a reasoning model legitimately
 *                   takes minutes to appear.
 * `byteIdle`      — the socket went quiet. ANY frame re-arms it, keep-alives
 *                   included: bytes prove the CONNECTION is alive, and that is
 *                   all this layer claims to know.
 * `semanticIdle`  — no frame that proves the TASK progressed. Armed from the
 *                   start, so a stream that emits nothing but keep-alives can
 *                   no longer pass for a healthy one (the ping-only zombie).
 * `hardCap`       — a runaway backstop only: six hours by default
 *                   (`hardCapMs`, `0` disables it), armed once and never
 *                   re-armed. A ceiling, never a budget.
 */
export const WATCHDOG_LAYERS = {
  firstByte: "firstByte",
  byteIdle: "byteIdle",
  semanticIdle: "semanticIdle",
  hardCap: "hardCap",
};

/**
 * Frames that prove the backend DID work, as opposed to merely being alive.
 * Deliberately a PROPER SUBSET of the frames the loop understands: `turn_start`
 * / `model_start` / `agent_restart` / `agent_stopping` prove the socket is
 * open, not that anything was produced. Counting them as progress would label
 * a turn that hung right after `turn_start` (plus ten minutes of keep-alives)
 * as `budget` — "it made progress, the budget ran out" — and step 5 would then
 * try to RESUME a turn that never did anything. `interaction_pending` is out
 * for a different reason: waiting for approval is a legal pause, neither
 * progress nor a fault.
 *
 * Tool frames count even when they FAIL: a tool that ran and errored still had
 * side effects, so the turn must not be replayed — which is exactly what this
 * count decides. Keep-alives are never counted here; they are a byte-level
 * signal (see `sawAnyData`).
 */
export const SEMANTIC_FRAME_TYPES = new Set([
  "model_chunk",
  "model_end",
  "tool_execution_start",
  "tool_execution_progress",
  "tool_execution_result",
  "tool_execution_error",
  "tool_validation_start",
  "tool_validation_success",
  "tool_validation_error",
  "turn_end",
  "agent_end",
  "compact_end",
]);

/**
 * Classify a timeout from the plugin's counters.
 *
 * `layer` says WHICH watchdog fired (see `WATCHDOG_LAYERS`); the legacy
 * `totalPhase` boolean is still accepted and read as "the hard cap fired",
 * because every call site outside this file still speaks that dialect.
 *
 * The precedence has not changed and must not: SEMANTICS OUTRANK BYTES. A
 * stream that produced seven real frames and then went quiet is `interrupted`
 * — the work really happened — and calling it `silence` (just because no byte
 * arrived during the last window) was the self-contradictory record the
 * four-kind split exists to remove. `interrupted` is also the category that
 * forbids a replay: whatever those frames produced is already in the turn.
 */
export function classifyTimeout({ sawAnyData, semanticFrames, layer, totalPhase }) {
  const atHardCap = layer ? layer === WATCHDOG_LAYERS.hardCap : totalPhase === true;
  if (semanticFrames > 0) return atHardCap ? TIMEOUT_KINDS.hardCap : TIMEOUT_KINDS.interrupted;
  if (!sawAnyData) return TIMEOUT_KINDS.silence;
  return atHardCap ? TIMEOUT_KINDS.hardCap : TIMEOUT_KINDS.stall;
}

/**
 * The code each timeout kind reports, plus the message the doctor shows.
 *
 * All four report `STREAM_CLOSED`: a timeout is not something the host may
 * retry on its own (a retry replays the step, and the step may have run a
 * tool). What decides between replay and continuation is the ledger the
 * failure carries — see `lib/recovery.mjs`.
 *
 * The word "预算" is gone on purpose. There is no budget any more, so no
 * failure may claim one was exhausted; the only clock-shaped verdict left is
 * the hard cap, and it says "安全上限".
 */
export const TIMEOUT_REPORT = {
  [TIMEOUT_KINDS.hardCap]: { code: FAILURE_CODES.streamClosed, label: "CatPaw 本轮已达到安全上限（硬上限 hardCapMs，默认 6 小时），已中止；已生成内容已保留" },
  [TIMEOUT_KINDS.stall]: { code: FAILURE_CODES.streamClosed, label: "CatPaw 后端无实质进展（仅心跳/生命周期帧）" },
  [TIMEOUT_KINDS.silence]: { code: FAILURE_CODES.streamClosed, label: "CatPaw 响应静默超时（未收到任何数据）" },
  [TIMEOUT_KINDS.interrupted]: { code: FAILURE_CODES.streamClosed, label: "CatPaw 断流（有进展后静默）" },
};

const KNOWN_FAILURE_CODES = new Set(Object.values(FAILURE_CODES));

/**
 * What the backend's own retry budget reports when it runs out (step ⑤).
 *
 * The wording is deliberately NOT reuseable with the timeout family: the hard
 * cap says "安全上限", the four timeout kinds never mention 预算 at all, and the
 * removed 600s wall was called "预算耗尽". This line names its own subject —
 * 后端重试 — so a user reading the doctor can tell three different aborts
 * apart. It also states that the partial answer survived, because the whole
 * point of the phase-1 work was that no abort path is allowed to eat it.
 */
export const BACKEND_EXHAUSTED_REPORT = {
  code: FAILURE_CODES.backendExhausted,
  label: "CatPaw 后端重试预算耗尽（无进展自动重启已达上限），已中止；已生成内容已保留",
};

/** The status kind a `backend-retry` note carries (config `retry.*`). */
export const BACKEND_RETRY_STATUS = { kind: "backend-retry" };

/** `retry.maxBackendRetries` default — mirrors the host's own attempt budget. */
export const DEFAULT_MAX_BACKEND_RETRIES = 3;

/**
 * Step ⑥: the repeat count at which the doctor MAY call a run loop-shaped.
 *
 * The number comes from the guard's own escalation point (`repeatedCallHint`
 * switches from a note to a stop order at five) so the two never disagree. On
 * its own it proves nothing — a long turn that re-reads the same two files is
 * not a loop — which is why the verdict also requires a stalled tool streak.
 */
export const LOOP_REPEAT_REPORT_THRESHOLD = 5;

/**
 * Upper bound for a honoured `Retry-After`. A gateway that answers `86400` is
 * not asking us to sleep a day; it is failing, and the hard cap is the right
 * frame for that. Anything above this is treated as "come back later" at the
 * plugin's own backoff ceiling instead of pinning a turn for hours.
 */
export const RETRY_AFTER_MAX_MS = 5 * 60 * 1000;

/**
 * Parse an HTTP `Retry-After` header into milliseconds.
 *
 * Both RFC 9110 forms are accepted: delta-seconds (`120`) and an HTTP-date
 * (`Wed, 21 Oct 2015 07:28:00 GMT`). Anything unparseable, zero or negative
 * yields `0`, which callers read as "no hint" — an invented wait is worse than
 * the exponential backoff it would replace.
 */
export function parseRetryAfterMs(value, now = Date.now()) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.length === 0) return 0;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, RETRY_AFTER_MAX_MS) : 0;
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return 0;
  const delta = at - now;
  return delta > 0 ? Math.min(delta, RETRY_AFTER_MAX_MS) : 0;
}

/**
 * The finish event for a failed attempt.
 *
 * `extra` merges into `failure` — that is how the attempt ledger reaches the
 * host (`{ ledger: { semanticFrames, sideEffects, partialChars } }`) and how a
 * 429's `Retry-After` reaches the host's backoff (`{ retryAfterMs }`). It is
 * merged rather than overwritten so a caller can add facts without restating
 * the message or the code.
 */
export function errorFinish(error, code = FAILURE_CODES.permanent, extra = undefined) {
  const knownCode = typeof error?.code === "string" && KNOWN_FAILURE_CODES.has(error.code) ? error.code : code;
  return {
    type: "finish",
    reason: {
      kind: "error",
      failure: {
        message: error?.message ? String(error.message) : String(error),
        // Node errors carry their own `code` (EACCES, ECONNREFUSED); only a
        // value the retry policy knows about may override the caller's code.
        code: knownCode,
        ...(extra && typeof extra === "object" ? extra : {}),
      },
    },
  };
}

/**
 * An Error carrying the failure code its finish should report.
 *
 * `meta` rides along as plain properties (e.g. `{ kind }` for a timeout). The
 * timeout kind travels WITH the failure rather than in a shared mutable
 * variable: `finishError` reads the error it is given, so a later timer, a
 * retry path or an unrelated field write cannot rewrite what the doctor says
 * about this particular round.
 */
export function failure(message, code, meta) {
  return Object.assign(new Error(message), { code }, meta);
}

/**
 * Attach the attempt ledger to a failure so it survives the trip to the host.
 *
 * Both places matter: the finish payload is what the host's recovery decision
 * reads, and the error object is what in-process callers and tests hold. A
 * frozen error (or a non-object) is passed through untouched — a refused write
 * here must never turn a recoverable failure into a thrown TypeError.
 */
export function withLedger(error, ledger) {
  const snapshot = freezeLedger(ledger);
  if (!error || typeof error !== "object") return error;
  try {
    error.ledger = snapshot;
  } catch {
    // intentional: a frozen error rejects the ledger write; the original error propagates
    // Frozen error object: the finish payload still carries the ledger.
  }
  return error;
}

/**
 * The host's `normalizeModelInfo` hard-requires `contextWindow` to be a positive
 * integer; a fractional or non-numeric value fails the whole provider's model
 * group in the picker. Coerce anything that is not a positive integer to the
 * given default.
 */
export function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * A mid-stream socket death (the backend's connection dropped under us) reaches
 * the read loop as undici's `TypeError: fetch failed` (cause `ECONNRESET` or
 * "other side closed"). The stream already started, so this is a transport
 * fault the host may retry — not a permanent `PI_AI_ERROR`.
 */
export function isTransportStreamError(error) {
  if (!error || typeof error !== "object") return false;
  // A failure the retry policy already understands is not a raw socket death.
  if (typeof error.code === "string" && KNOWN_FAILURE_CODES.has(error.code)) return false;
  const message = String(error.message ?? "");
  // undici's canonical shape: `TypeError: fetch failed` whose cause is
  // `ECONNRESET` or "other side closed".
  if (error instanceof TypeError && message.includes("fetch failed")) return true;
  const cause = error.cause;
  if (cause && typeof cause === "object") {
    if (cause.code === "ECONNRESET") return true;
    if (typeof cause.message === "string" && cause.message.includes("other side closed")) return true;
  }
  // Some builds surface the socket error directly rather than wrapped in a
  // `fetch failed` TypeError; catch those shapes too.
  if (
    error.code === "ECONNRESET" ||
    message.includes("other side closed") ||
    message.includes("ECONNRESET") ||
    message.includes("socket hang up")
  ) {
    return true;
  }
  return false;
}

/**
 * Picks the code a mid-stream transport death reports, from the counters as
 * they stand at failure time — the same emission-time rule the watchdog uses,
 * and for the same reason: a host-level retry re-runs the WHOLE step.
 *
 * - `semanticFrames === 0`: nothing of substance ever reached the host, so a
 *   rerun replays nothing. Plain `TRANSPORT`, which stays retryable.
 * - `semanticFrames > 0`: a tool ran, or text was already shown. Rerunning
 *   would replay those side effects, so the turn reports `STREAM_CLOSED`
 *   (`interrupted`) — outside the retry table — and keeps the original
 *   socket error message as the cause.
 *
 * The counters are already maintained for the watchdog, so this decision needs
 * no `agent.status` probe: the probe answers "is the backend alive, retry or
 * wait", which only the silence branch asks.
 */
export function classifyTransportFailure({
  semanticFrames,
  sideEffects = SIDE_EFFECT_STATES.none,
  partialChars = 0,
}) {
  // Two independent pieces of evidence, and EITHER one forbids a replay:
  // `semanticFrames` counts what the CLI reported, `sideEffects` also counts
  // the tool-call block the bridge itself handed to the host. Under
  // `excludeNativeTools` (the default) only the second one ever appears — the
  // CLI runs nothing, so waiting for a `tool_execution_*` frame would let a
  // turn that emitted `rm -rf` be classified as retryable `TRANSPORT`.
  //
  // `replaySafe` widens the second question with Step B's rule — retry only
  // before anything was shown — so a turn that already printed half an answer
  // stops being `TRANSPORT` even when no tool ran.
  if (semanticFrames > 0 || !replaySafe({ sideEffects, partialChars })) {
    return { code: FAILURE_CODES.streamClosed, kind: TIMEOUT_KINDS.interrupted };
  }
  return { code: FAILURE_CODES.transport, kind: "" };
}

/**
 * The last gate before a failure reaches the host: may this CODE be retried,
 * given what this attempt already delivered?
 *
 * `RETRYABLE_CODES` is a static table, and that is exactly its blind spot. The
 * host retries a `TRANSPORT` / `SERVER` / `RATE_LIMIT` / `EMPTY_RESPONSE` by
 * re-running the WHOLE step — re-sending the prompt, re-deciding the tool
 * calls, re-executing them. That is correct for a turn that never reached the
 * outside world and catastrophic for one that already handed a tool call over:
 * the command runs twice. Which of the two a given failure is cannot be read
 * off the code, because the code describes the wire, not the work.
 *
 * So the ledger gets the last word. Every exit that names a code passes
 * through here, and a retryable code is downgraded to `STREAM_CLOSED` — the
 * family the host never retries on its own, whose partial output is kept —
 * the moment `replaySafe` is false. Downgrading rather than raising a
 * new code keeps the host contract untouched: `STREAM_CLOSED` already means
 * "this turn is not replayable, keep what it produced".
 *
 * `blockedFrom` is returned so the caller can put the fact on the doctor line
 * (and in the finish payload) instead of silently rewriting a code someone may
 * later search for.
 *
 * @param code - the code the exit intended to report.
 * @param ledger - the attempt ledger at failure time.
 * @param options.blocked - the code to report instead (defaults to STREAM_CLOSED).
 */
export function gateRetryableCode(code, ledger, { blocked = FAILURE_CODES.streamClosed, forceReplayable = false } = {}) {
  const normalized = String(code ?? "").toUpperCase();
  if (!RETRYABLE_CODES.includes(normalized)) return { code, blockedFrom: "", blockedBy: "" };
  // An explicit claim that nothing user-visible was produced. Only the bridge
  // can make it, and only where it can prove it (a round with zero text blocks
  // and zero tool calls): the ledger's partialChars counts thinking too, which
  // would otherwise downgrade a genuinely empty round to STREAM_CLOSED and the
  // host would never retry the step.
  if (forceReplayable) return { code: normalized, blockedFrom: "", blockedBy: "" };
  const snapshot = freezeLedger(ledger);
  // Which of the two questions failed matters for the doctor line: "a tool ran"
  // and "text was already shown" are different bugs to chase.
  if (snapshot.sideEffects !== SIDE_EFFECT_STATES.none) {
    return { code: blocked, blockedFrom: normalized, blockedBy: "side-effects" };
  }
  if (snapshot.partialChars > 0) {
    return { code: blocked, blockedFrom: normalized, blockedBy: "visible-output" };
  }
  return { code, blockedFrom: "", blockedBy: "" };
}
