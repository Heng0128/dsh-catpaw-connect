/**
 * Recovery policy for a turn that did NOT finish cleanly.
 *
 * The old answer to "may this be retried?" was a whitelist of failure codes
 * (`providerRetryPolicy.retryableCodes`). A code alone cannot answer that
 * question: `STREAM_CLOSED` covers both "the wire died before anything
 * happened" (a rerun is harmless) and "a shell tool already ran, and the
 * transcript must never be replayed" (a rerun duplicates side effects). The
 * whitelist therefore had to answer "no" to everything in between, which is
 * why a 12-minute thinking turn used to be killed and then thrown away.
 *
 * This module replaces the whitelist with a decision over three facts:
 *
 *   - the KIND of failure (transport / server / rate limit / silence / stall /
 *     interrupted / hard cap / length),
 *   - the SIDE-EFFECT STATE of the half-run turn (a ledger, see below),
 *   - the ATTEMPT BUDGET (one budget shared by the host and the backend, so a
 *     retry loop can never multiply into `host × backend` attempts).
 *
 * The four possible answers mirror the host's recovery loop:
 *
 *   retry     replay the request — only for a turn with no side effects AND no
 *             semantic progress, i.e. the domain where a replay is invisible.
 *   continue  keep what was produced and ask the model to pick the sentence up
 *             where it stopped (`buildContinuation`).
 *   resume    re-enter the backend's own half-run conversation; never re-send
 *             the transcript, so a tool that already ran cannot run twice.
 *   fail      give up, keep the partial text as history, and hand the turn to
 *             the user instead of silently repeating it.
 */

/** What should happen to the failed attempt. */
export const RECOVERY_ACTIONS = Object.freeze({
  retry: "retry",
  continue: "continue",
  resume: "resume",
  fail: "fail",
});

/**
 * Side-effect state of a half-run turn.
 *
 * The progression is monotonic — `none → possible → observed` — and nothing
 * ever moves it back. `possible` is set the moment a tool START frame is seen
 * (the call may have reached the machine), `observed` once any tool frame with
 * a RESULT arrives. A failure between the two cannot prove the tool did not
 * run, so the stricter reading wins: a replay is never allowed on a guess.
 */
export const SIDE_EFFECT_STATES = Object.freeze({
  none: "none",
  possible: "possible",
  observed: "observed",
});

/**
 * Frames that prove a tool may have reached execution. Deliberately includes
 * the START frame: whether the tool actually ran is not knowable when the wire
 * dies, and guessing "it did not" is what causes a duplicated `rm -rf`.
 */
export const SIDE_EFFECT_FRAME_TYPES = new Set([
  "tool_execution_start",
  "tool_execution_progress",
  "tool_execution_result",
  "tool_execution_error",
]);

/**
 * Failure codes whose cause is a dead/angry WIRE rather than a decision the
 * model made. Only these may be replayed, and only inside the no-progress
 * domain (`decideRecovery` checks the ledger as well).
 *
 * `TIMEOUT` is deliberately absent: a timeout is only ever replayable through
 * its KIND (`silence` / `stall`), because a timeout that fired after progress
 * is a `STREAM_CLOSED` — see `lib/adapter.mjs` `classifyTimeout`.
 */
export const RETRYABLE_CODES = Object.freeze([
  "RATE_LIMIT",
  "SERVER",
  "TRANSPORT",
  "EMPTY_RESPONSE",
]);

/** Backoff shape: exponential from the base, capped, then full jitter. */
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 30_000;
/** One budget for host + backend together. Three attempts is the old shape. */
export const RECOVERY_MAX_ATTEMPTS = 3;
/** How much of the interrupted tail the continuation instruction carries. */
export const CONTINUATION_TAIL_CHARS = 2000;

/** Failure kinds that mean "the answer was truncated", not "the turn broke". */
export const LENGTH_FAILURE_KINDS = new Set(["length", "max-tokens", "max_tokens", "max-output", "truncated"]);
export const LENGTH_FAILURE_CODES = new Set(["LENGTH", "MAX_TOKENS", "MAX_OUTPUT", "TRUNCATED"]);

/**
 * A fresh ledger for one attempt.
 *
 * `partialChars` is the amount of assistant text/reasoning already handed to
 * the host: it is what decides between `continue` (there is something to
 * continue from) and `retry` (nothing was shown, a replay costs nothing).
 */
export function createLedger() {
  return {
    semanticFrames: 0,
    sideEffects: SIDE_EFFECT_STATES.none,
    partialChars: 0,
  };
}

/** A parsed semantic frame. Liveness frames never reach here. */
export function noteSemanticFrame(ledger) {
  if (ledger) ledger.semanticFrames += 1;
}

/**
 * A tool frame. `possible` on the first one, `observed` once a result/error
 * arrives — never backwards, so a later keep-alive cannot launder a tool call
 * that already ran into a replayable turn.
 */
export function noteSideEffectFrame(ledger, type) {
  if (!ledger || !SIDE_EFFECT_FRAME_TYPES.has(type)) return;
  if (type === "tool_execution_result" || type === "tool_execution_error") {
    ledger.sideEffects = SIDE_EFFECT_STATES.observed;
    return;
  }
  if (ledger.sideEffects === SIDE_EFFECT_STATES.none) ledger.sideEffects = SIDE_EFFECT_STATES.possible;
}

/**
 * The bridge handed the HOST an executable tool-call block.
 *
 * This is the host-tool twin of `noteSideEffectFrame`, and it exists because
 * the two sources of evidence are not the same one: with `excludeNativeTools`
 * on (the default) the CLI executes nothing, so its `tool_execution_*` frames
 * never arrive. The only trace of a tool that may run is the block the bridge
 * itself emitted, and without this note the ledger still reads `none` while
 * the host is about to execute that call — which is exactly the state
 * `decideRecovery` reads as 『a replay is invisible』.
 *
 * `possible`, never `observed`: the host owns execution, so the bridge cannot
 * see whether the tool actually ran. `possible` already forbids a replay, and
 * guessing 『it did not run』 is what duplicates a destructive command.
 */
export function noteHostToolBlock(ledger) {
  if (!ledger) return;
  if (ledger.sideEffects === SIDE_EFFECT_STATES.none) {
    ledger.sideEffects = SIDE_EFFECT_STATES.possible;
  }
}

/** Assistant text (or reasoning) reached the host. */
export function notePartialChars(ledger, chars) {
  if (!ledger || !Number.isFinite(chars) || chars <= 0) return;
  ledger.partialChars += chars;
}

/** A copy that can ride along on a failure payload without aliasing the live one. */
export function freezeLedger(ledger) {
  const source = ledger ?? createLedger();
  return {
    semanticFrames: source.semanticFrames ?? 0,
    sideEffects: source.sideEffects ?? SIDE_EFFECT_STATES.none,
    partialChars: source.partialChars ?? 0,
  };
}

/**
 * Did this attempt hand anything with side effects to the outside world?
 *
 * The single predicate behind every "may this turn be replayed" question, so
 * the answer cannot drift between the three places that ask it: the transport
 * classifier (`lib/adapter/failure.mjs`), the retry-code gate (same file), and
 * the host-side recovery decision below.
 *
 * `possible` counts. The bridge cannot see whether the host actually executed a
 * tool call it forwarded, so "it might have run" is the only honest reading —
 * and guessing "it did not" is what turns one `rm -rf` into two.
 */
export function toolCallsDelivered(ledger) {
  return freezeLedger(ledger).sideEffects !== SIDE_EFFECT_STATES.none;
}

/**
 * Step B, "retry only before anything was shown": is this attempt still clean
 * enough to be re-run from the top?
 *
 * A replay re-sends the prompt and re-decides the whole round. Two things make
 * that a lie to the user: a tool call that already left the plugin (it would
 * run twice) and text already on screen (the visible answer would vanish and
 * come back different). Today's retry path only asked the first question, so a
 * turn that had printed half an answer could still be replayed from scratch.
 *
 * `partialChars` is what the ledger counts as published characters, so this
 * needs no extra plumbing from the caller.
 */
export function replaySafe(ledger) {
  const snapshot = freezeLedger(ledger);
  return snapshot.sideEffects === SIDE_EFFECT_STATES.none && snapshot.partialChars === 0;
}

/**
 * Exponential backoff with full jitter, floored by the server's `Retry-After`.
 *
 * Full jitter (`random() * window`) rather than `window/2 + random()*window/2`:
 * the point is to break up a thundering herd, and the host's retry loop starts
 * every attempt at nearly the same instant.
 *
 * @param attempt - 1-based attempt number that just failed.
 * @param retryAfterMs - the `Retry-After` the backend asked for, if any.
 * @param random - injectable for tests.
 */
export function backoff(attempt, retryAfterMs = 0, random = Math.random) {
  const step = Math.max(1, Number.isFinite(attempt) ? Math.floor(attempt) : 1);
  const window = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (step - 1));
  const jittered = Math.floor(random() * window);
  const asked = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.floor(retryAfterMs) : 0;
  return Math.max(jittered, asked);
}

/**
 * The instruction that turns a truncated answer into a continuation.
 *
 * It quotes the tail rather than re-sending the whole partial: the host
 * already holds the prefix as history (an interrupted `assistant/message`), so
 * repeating it would both double the tokens and invite the model to re-render
 * text the user has already read.
 *
 * @param text - everything the model produced before the break.
 * @param options.limit - how many trailing characters to quote.
 * @param options.reason - `length` for a truncated answer, `interrupted` else.
 */
export function buildContinuation(text, { limit = CONTINUATION_TAIL_CHARS, reason = "interrupted" } = {}) {
  const source = typeof text === "string" ? text : String(text ?? "");
  const tail = source.length > limit ? source.slice(-limit) : source;
  const head =
    reason === "length"
      ? "上一段回答因为达到单次输出长度上限而中断，不是出错。"
      : "上一段回答在生成途中被中断（网络/等待超时），不是内容有问题。";
  if (tail.length === 0) {
    return `${head}请从刚才中断的位置继续输出剩余内容，不要重新开头，也不要重复已经输出的部分。`;
  }
  return [
    head,
    "以下是中断前已经输出的最后一段内容（仅供你定位接续位置，不要重复它）：",
    "<<<",
    tail,
    ">>>",
    "请紧接这段内容之后继续输出，不要重复已经输出的文字，不要重新开头，也不要解释发生了什么。",
  ].join("\n");
}

/**
 * Decide what to do with a failed attempt.
 *
 * Order matters, and it is the whole safety argument of this module:
 *
 *   1. A truncated answer (`length`) is not a failure at all → `continue`.
 *   2. A turn that reached tool execution never gets replayed. `resume` if the
 *      backend can still be re-entered, otherwise `fail` — the user keeps the
 *      partial text and decides.
 *   3. A turn that showed text but ran nothing → `continue`.
 *   4. A turn with zero semantic progress → `retry`, because a replay is
 *      invisible: nothing was printed and nothing ran. Bytes that were only
 *      keep-alives (`stall`) fall here too; that is exactly the ping-only
 *      zombie case, which must not be mistaken for "the backend is working".
 *   5. Anything else (a permanent error, an abort, a budget that is spent) →
 *      `fail`.
 *
 * @param options.code - the failure code (`RATE_LIMIT`, `STREAM_CLOSED`, …).
 * @param options.kind - the timeout kind, when the failure carried one.
 * @param options.ledger - the attempt's ledger (see `createLedger`).
 * @param options.attempt - 1-based number of the attempt that just failed.
 * @param options.maxAttempts - the shared attempt budget.
 * @param options.retryAfterMs - the backend's `Retry-After`, if it sent one.
 * @param options.canResume - whether the backend can re-enter the half-run.
 * @param options.canContinue - whether a continuation is possible at all.
 */
export function decideRecovery({
  code = "",
  kind = "",
  ledger = undefined,
  attempt = 1,
  maxAttempts = RECOVERY_MAX_ATTEMPTS,
  retryAfterMs = 0,
  canResume = true,
  canContinue = true,
} = {}) {
  const normalizedCode = String(code ?? "").toUpperCase();
  const normalizedKind = String(kind ?? "");
  const snapshot = freezeLedger(ledger);
  const budgetSpent = !(attempt < maxAttempts);
  const base = { ledger: snapshot, attempt, maxAttempts, retryable: false, delayMs: 0 };

  // 1. Truncation is a length problem, not an error: continue, never retry.
  if (LENGTH_FAILURE_CODES.has(normalizedCode) || LENGTH_FAILURE_KINDS.has(normalizedKind)) {
    return { ...base, action: RECOVERY_ACTIONS.continue, reason: "length" };
  }
  // 2. An explicit stop is the user's decision, not a fault to recover from.
  if (normalizedCode === "ABORTED" || normalizedKind === "aborted") {
    return { ...base, action: RECOVERY_ACTIONS.fail, reason: "aborted" };
  }
  // 3. A tool reached execution: replaying the transcript would run it twice.
  if (toolCallsDelivered(snapshot)) {
    if (canResume && !budgetSpent) return { ...base, action: RECOVERY_ACTIONS.resume, reason: "side-effects" };
    return { ...base, action: RECOVERY_ACTIONS.fail, reason: "side-effects" };
  }
  const wireFailure =
    RETRYABLE_CODES.includes(normalizedCode) ||
    normalizedCode === "STREAM_CLOSED" ||
    normalizedCode === "TIMEOUT" ||
    normalizedKind.length > 0;
  // 4. A permanent/unknown failure with no wire signature: nothing to recover.
  if (!wireFailure) {
    return { ...base, action: RECOVERY_ACTIONS.fail, reason: "permanent" };
  }
  // 5. Text was already shown: continue from the tail instead of re-rendering.
  if (snapshot.partialChars > 0) {
    if (!canContinue) return { ...base, action: RECOVERY_ACTIONS.fail, reason: "no-continuation" };
    return { ...base, action: RECOVERY_ACTIONS.continue, reason: "partial" };
  }
  // 6. Nothing semantic happened: a replay is invisible, so it is allowed.
  if (snapshot.semanticFrames === 0) {
    if (budgetSpent) return { ...base, action: RECOVERY_ACTIONS.fail, reason: "budget" };
    return {
      ...base,
      action: RECOVERY_ACTIONS.retry,
      retryable: true,
      delayMs: backoff(attempt, retryAfterMs),
      reason: "no-progress",
    };
  }
  // 7. Work happened but produced no text (e.g. a lone `model_end`): resume.
  if (canResume && !budgetSpent) return { ...base, action: RECOVERY_ACTIONS.resume, reason: "no-partial" };
  return { ...base, action: RECOVERY_ACTIONS.fail, reason: "budget" };
}

/**
 * One line the user can read in place of silence. Waiting and retrying are
 * states, not internals: a turn that pauses for 20 seconds has to say so.
 */
export function describeRecovery(decision) {
  const action = decision?.action ?? RECOVERY_ACTIONS.fail;
  const attempt = decision?.attempt ?? 1;
  const maxAttempts = decision?.maxAttempts ?? RECOVERY_MAX_ATTEMPTS;
  const delaySeconds = Math.max(0, Math.round((decision?.delayMs ?? 0) / 100) / 10);
  switch (action) {
    case RECOVERY_ACTIONS.retry:
      return `本轮无任何输出、也没有工具执行，正在第 ${attempt}/${maxAttempts} 次重试（${delaySeconds}s 后，退避等待）。`;
    case RECOVERY_ACTIONS.continue:
      return "本轮已生成的内容已保留，正在从断点继续写（不会重复已输出的部分）。";
    case RECOVERY_ACTIONS.resume:
      return "本轮已有工具执行，正在续接原来的会话继续（不会重放已执行的操作）。";
    default:
      return "本轮已中止：已生成的内容已保留为历史，未自动重放。";
  }
}
