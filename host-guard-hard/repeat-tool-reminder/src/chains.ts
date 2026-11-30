/**
 * Host-independent repeat-tool guard logic: the dual-chain (exact-repeat +
 * drift-failure) state machine behind the `repeat-tool-reminder` hard layer.
 *
 * This module is the TypeScript twin of `host-guard-hard/core.mjs` and is
 * compiled into the DSH source tree. It carries no runtime dependency on the
 * host; the plugin glue (`./index.ts`) compiles the package Config into
 * {@link RepeatGuardStateOpts} and wires the Cordis events around it.
 *
 * Semantics are pinned by the batch contract (§0 rulings — single-slot
 * adjacent exact chain, raw-JSON rescue without outer quotes, stateless
 * denial settlement — plus §2 of `host-guard-hard/BRIEF.md` and the
 * `core.test.mjs` suite); this file mirrors `core.mjs` function for
 * function and must stay equivalent to it.
 * @module chains
 */

/** Validated hard-layer config; every field is always populated by {@link validateHardConfig}. */
export interface HardConfig {
  /** Whether the hard (pre-dispatch denial) layer is active. */
  enabled: boolean
  /** 1-based ordinal at which an exact-repeat call is denied (integer >= 2, default 3). */
  threshold: number
  /** Consecutive genuine-failure streak at which a call is denied (integer >= 2, default 3). */
  driftStreak: number
}

/** The raw shape the package Config may supply for the `hard` block. */
export interface RawHardConfig {
  enabled?: boolean
  threshold?: number
  driftStreak?: number
}

/** A guard denial: the model-facing reason plus its stable machine code. */
export interface GuardDenial {
  reason: string
  code: 'TOOL_REPEAT_DENIED' | 'TOOL_DRIFT_DENIED'
}

/** The minimal result projection the host passes to {@link RepeatGuardState.settleResult}. */
export interface SettledResult {
  /** Whether the call failed. */
  isError: boolean
  /** `result.error?.info?.code` — a stable host error code, or `undefined` on success. */
  errorCode?: string
  /** `result.error?.message` — the model-facing failure text. */
  errorText?: string
  /** `result.content?.[0]?.text` — the leading text block of a successful result. */
  contentText?: string
  /** `!isError` — whether the call succeeded. */
  success: boolean
}

/** Constructor options for {@link RepeatGuardState}, compiled from the package Config. */
export interface RepeatGuardStateOpts {
  /** Tracked tool-name predicates; an empty list means every tool is tracked. */
  include: RegExp[]
  /** Tool-name predicates transparent to the guard (neither count nor reset). */
  exclude: RegExp[]
  /** Sorted advisory thresholds (the gentle tier is `thresholds[0]`). */
  thresholds: number[]
  /** The validated hard-layer config. */
  hard: HardConfig
  /** Cap on quoted canonical arguments in the detailed advisory reminder. */
  argumentsPreviewChars: number
}

/** Stable machine code for an exact-repeat denial. */
export const TOOL_REPEAT_DENIED = 'TOOL_REPEAT_DENIED'
/** Stable machine code for a drift-failure denial. */
export const TOOL_DRIFT_DENIED = 'TOOL_DRIFT_DENIED'

/**
 * Stable codes that mark policy/transport events rather than a genuine tool
 * failure: they never advance the drift chain. Includes the two own denial
 * codes so a guard denial is never mistaken for a drifting failure.
 */
const POLICY_CODES: ReadonlySet<string> = new Set([
  'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE',
  'ABORTED', 'ABORTED_BEFORE_DISPATCH', 'UNKNOWN_TOOL',
  TOOL_REPEAT_DENIED, TOOL_DRIFT_DENIED,
])

/** LRU cap on per-key summary slots, bounding memory under unbounded key growth. */
const SUMMARY_CAP = 16
/**
 * Head cap on the stored most-recent successful arguments (the drift rescue).
 * Per the §0 ruling, the rescue is the raw deep-key-sorted `JSON.stringify(args)`
 * head-truncated to 400 characters with NO outer quotes — the exact shape the
 * model can copy verbatim into a marker-block argument.
 */
const SUCCESS_PREVIEW_CAP = 400
/** Head cap on the first-execution result summary quoted in the exact denial. */
const FIRST_RESULT_CAP = 120

/** Error prefix for every fail-loud validation error in this package. */
const ERR = 'repeat-tool-reminder'

/**
 * Validate the raw `hard` block and return a fully populated {@link HardConfig}.
 *
 * An omitted block (`undefined`) yields every default
 * `{ enabled: true, threshold: 3, driftStreak: 3 }`. Fail-loud: a non-object
 * value (including `null`), a non-boolean `enabled`, or a non-integer / < 2
 * `threshold` or `driftStreak` throws an {@link Error} whose message is
 * prefixed with `repeat-tool-reminder: `.
 */
export function validateHardConfig(raw?: RawHardConfig | null): HardConfig {
  if (raw === undefined) {
    return { enabled: true, threshold: 3, driftStreak: 3 }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${ERR}: \`hard\` config must be an object (omit the whole block for defaults), got ${Array.isArray(raw) ? 'an array' : String(raw)}`)
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled
  if (typeof enabled !== 'boolean') {
    throw new Error(`${ERR}: invalid hard.enabled ${String(enabled)} — must be a boolean`)
  }
  const threshold = raw.threshold === undefined ? 3 : raw.threshold
  if (!Number.isInteger(threshold) || threshold < 2) {
    throw new Error(`${ERR}: invalid hard.threshold ${String(threshold)} — must be an integer >= 2`)
  }
  const driftStreak = raw.driftStreak === undefined ? 3 : raw.driftStreak
  if (!Number.isInteger(driftStreak) || driftStreak < 2) {
    throw new Error(`${ERR}: invalid hard.driftStreak ${String(driftStreak)} — must be an integer >= 2`)
  }
  return { enabled, threshold, driftStreak }
}

/**
 * Deep key-sort of a parsed-JSON value so two argument objects that differ
 * only in property order canonicalize identically. Arguments reach the guard
 * as the loop's `JSON.parse` output (or its raw-string fallback for malformed
 * argument JSON), so JSON's value domain is the whole input domain — no
 * bigint, cycle, or `undefined` handling exists because no input path can
 * produce them.
 */
function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key])
    }
    return sorted
  }
  return value
}

/** Canonical string form of a call's arguments: deep key-sort, then stringify. */
function canonicalize(argumentsValue: unknown): string {
  return JSON.stringify(sortJsonValue(argumentsValue))
}

/** The exact-chain identity key for one call: `[name, canonicalArgs]`. */
function keyOf(name: string, argumentsValue: unknown): string {
  return JSON.stringify([name, canonicalize(argumentsValue)])
}

/** Head-truncate to `cap` characters (no marker; the cap bounds stored strings only). */
function head(value: string, cap: number): string {
  return value.length <= cap ? value : value.slice(0, cap)
}

/** The exact-denial text, verbatim from the host product template. */
function exactDenial(name: string, count: number, summary: string | undefined): string {
  return `The harness stopped this call: it is the ${count}-th consecutive call of tool "${name}" with identical arguments${summary ? ` (first result: ${summary})` : ""}. Re-executing identical arguments produces the same result. Do not call "${name}" with these arguments again; change the arguments or approach, or report the blocker to the user.`
}

/** The drift-denial text, verbatim from the host product template. */
function driftDenial(name: string, streak: number, rescue: string | undefined): string {
  return `The harness stopped this call: tool "${name}" has now failed ${streak} consecutive times with drifting arguments; further blind retries are suppressed.${rescue ? ` A previously successful call of "${name}" in this session used arguments: ${rescue}. Copy them verbatim (do not re-type paths).` : ""} If the failure is inherent, report the blocker to the user.`
}

/** One agent's guard state: a single exact-chain slot, per-tool drift/success tables, and per-key summaries. */
interface AgentSlot {
  /** The last tracked call's identity key, or `undefined` when the agent has no tracked call yet. */
  exactKey: string | undefined
  /** The last tracked call's consecutive run length (0 when none); unbounded on purpose. */
  exactCount: number
  /** Per tool name: consecutive genuine-failure count (the drift chain). */
  drift: Map<string, number>
  /** Per tool name: the head-400 deep-key-sorted JSON of the most recent successful arguments (no outer quotes; the drift rescue). */
  successArgs: Map<string, string>
  /** Per exact key: the first-execution result summary (written once, LRU-capped), most recently touched at the tail. */
  summaries: Map<string, string>
}

/**
 * The dual-chain repeat-tool guard state machine, keyed by agent object
 * identity (WeakMap semantics — the module never reads agent fields).
 *
 * Two independent chains live under each agent:
 * - the **exact** chain (one slot: the last tracked call's key and run length);
 * - the **drift** chain (per tool name: consecutive genuine failures, plus the
 *   most-recent successful arguments used as a rescue in the denial text).
 *
 * The hard layer ({@link guardDecision}) reads both chains synchronously and
 * returns a denial; it never mutates state. Mutation happens only in
 * {@link advancePending} (pre-execute) and {@link settleResult} (post-execute).
 */
export class RepeatGuardState {
  private readonly include: RegExp[]
  private readonly exclude: RegExp[]
  private readonly thresholds: number[]
  private readonly hard: HardConfig
  private readonly argumentsPreviewChars: number
  private readonly agents = new WeakMap<object, AgentSlot>()

  constructor(opts: RepeatGuardStateOpts) {
    this.include = opts.include
    this.exclude = opts.exclude
    this.thresholds = opts.thresholds
    this.hard = opts.hard
    this.argumentsPreviewChars = opts.argumentsPreviewChars
  }

  /** Whether a tool participates in the guard (untracked calls are fully transparent). */
  private tracked(name: string): boolean {
    if (this.include.length > 0 && !this.include.some(pattern => pattern.test(name))) return false
    return !this.exclude.some(pattern => pattern.test(name))
  }

  /** Read (or lazily create) the agent's state slot. */
  private slot(agent: object, create: boolean): AgentSlot | undefined {
    let slot = this.agents.get(agent)
    if (slot === undefined && create) {
      slot = { exactKey: undefined, exactCount: 0, drift: new Map(), successArgs: new Map(), summaries: new Map() }
      this.agents.set(agent, slot)
    }
    return slot
  }

  /**
   * Remember a key's first-execution summary (once per key — a later success
   * for the same key never overwrites it), keeping the LRU order and the
   * {@link SUMMARY_CAP} bound.
   */
  private rememberSummary(slot: AgentSlot, key: string, value: string): void {
    const summaries = slot.summaries
    if (summaries.has(key)) return
    summaries.set(key, value)
    if (summaries.size > SUMMARY_CAP) {
      const oldest = summaries.keys().next().value
      if (oldest !== undefined) summaries.delete(oldest)
    }
  }

  /** A new user turn: clear the agent's exact chain, drift counts, success memory, and summaries. */
  reset(agent: object): void {
    this.agents.delete(agent)
  }

  /**
   * Pre-execute: advance the calling agent's exact chain for this attempt.
   * A tracked call counts as the N-th of its key (an adjacent different key
   * resets the run to 1); an untracked call is transparent (no count, no
   * reset) and leaves every other piece of state untouched.
   */
  advancePending(agent: object, name: string, argumentsValue: unknown): void {
    if (!this.tracked(name)) return
    const key = keyOf(name, argumentsValue)
    const slot = this.slot(agent, true)!
    if (slot.exactKey === key) slot.exactCount += 1
    else {
      slot.exactKey = key
      slot.exactCount = 1
    }
  }

  /**
   * Pure read: the calling agent's current exact-chain count for this key
   * (0 when untracked or when no tracked call has recorded it yet). The
   * advisory layer uses it to compose reminders.
   */
  exactCountFor(agent: object, name: string, argumentsValue: unknown): number {
    if (!this.tracked(name)) return 0
    const key = keyOf(name, argumentsValue)
    const slot = this.agents.get(agent)
    if (slot === undefined || slot.exactKey !== key) return 0
    return slot.exactCount
  }

  /**
   * Synchronous guard decision, called by the host `checkGuards` after
   * `advancePending` and before dispatch. Pure read: it mutates no state, so
   * repeated calls with the same input agree.
   *
   * The exact chain takes priority: when its count has reached
   * `hard.threshold` the call is denied with {@link TOOL_REPEAT_DENIED}.
   * Otherwise, when the tool's drift streak has reached `hard.driftStreak` the
   * call is denied with {@link TOOL_DRIFT_DENIED} (quoting the most recent
   * successful arguments as a rescue). Untracked tools, and calls below both
   * thresholds, return `undefined` (leave the call allowed).
   */
  guardDecision(agent: object, name: string, argumentsValue: unknown): GuardDenial | undefined {
    if (!this.tracked(name)) return undefined
    const key = keyOf(name, argumentsValue)
    const slot = this.agents.get(agent)
    if (slot === undefined) return undefined

    const exact = slot.exactKey === key ? slot.exactCount : 0
    if (exact >= this.hard.threshold) {
      return { reason: exactDenial(name, exact, slot.summaries.get(key)), code: TOOL_REPEAT_DENIED }
    }

    const streak = slot.drift.get(name) ?? 0
    if (streak >= this.hard.driftStreak) {
      return { reason: driftDenial(name, streak, slot.successArgs.get(name)), code: TOOL_DRIFT_DENIED }
    }

    return undefined
  }

  /**
   * Post-execute: fold one normalized result into the drift/success/summary
   * state. A guard denial (errorCode one of the two denial codes) is settled
   * statelessly (§0 ruling): it writes no state at all — the summary slot
   * keeps honestly pointing at the first execution result, the drift chain
   * does not count a denial, and the LRU cap only manages natural eviction —
   * and it asks the glue to skip the advisory reminder. Untracked tools are
   * fully transparent (no state write); `skipAdvisory` still faithfully
   * reflects the denial codes.
   *
   * @returns `{ skipAdvisory }` — true only when the result carries one of
   * the two guard denial codes (the glue must not inject an advisory
   * reminder on top of it).
   */
  settleResult(agent: object, name: string, argumentsValue: unknown, result: SettledResult): { skipAdvisory: boolean } {
    const code = result.errorCode
    const denied = code === TOOL_REPEAT_DENIED || code === TOOL_DRIFT_DENIED
    if (!this.tracked(name)) return { skipAdvisory: denied }

    if (denied) {
      // §0.3 ruling: a guard denial is settled statelessly — pure bookkeeping
      // return; the summary slot (still pointing at the first execution
      // result), the drift chain, and the LRU order are all left untouched.
      return { skipAdvisory: true }
    }

    const key = keyOf(name, argumentsValue)
    const slot = this.slot(agent, true)!

    if (result.success) {
      // §0.2: the drift rescue is the RAW deep-key-sorted JSON head-truncated
      // to 400 chars, with NO outer quotes — exactly the shape the model can
      // copy verbatim into a marker-block argument. A truncated rescue gains a
      // single `…` marker (D1 ruling, aligned with core.mjs) so the model can
      // tell a complete argument from a head-only one; a silent cut would let
      // it "copy verbatim" a broken object. No-arg calls (undefined
      // arguments) have no JSON to quote: clear the slot so a stale rescue
      // from an earlier success cannot linger.
      const canonical = canonicalize(argumentsValue)
      if (canonical === undefined) slot.successArgs.delete(name)
      else slot.successArgs.set(name, canonical.length > SUCCESS_PREVIEW_CAP ? `${head(canonical, SUCCESS_PREVIEW_CAP)}…` : canonical)
      slot.drift.delete(name)
      // The first-execution summary is written once per key; an empty
      // contentText has nothing to remember and must not occupy an LRU slot.
      if (typeof result.contentText === 'string' && result.contentText.length > 0) {
        this.rememberSummary(slot, key, head(result.contentText, FIRST_RESULT_CAP))
      }
      return { skipAdvisory: false }
    }

    if (result.isError && !POLICY_CODES.has(code ?? '')) {
      slot.drift.set(name, (slot.drift.get(name) ?? 0) + 1)
      return { skipAdvisory: false }
    }

    // A policy/transport failure (approval, abort, unknown tool) is not a
    // drifting tool failure: leave the drift chain and summaries untouched.
    return { skipAdvisory: false }
  }
}
