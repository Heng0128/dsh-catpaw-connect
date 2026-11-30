/**
 * Advisory + hard per-agent repeat-call guard.
 *
 * The advisory layer (the original behavior) enriches post-execute decisions
 * with logged model context: when an agent loops on identical tool calls it
 * gets a gentle-then-detailed reminder, never a veto or a rewrite. The hard
 * layer (enabled by default) adds a monotonic pre-dispatch denial: an agent's
 * N-th consecutive identical-argument call, or its M-th consecutive drifting
 * genuine failure, is stopped before the tool body runs, and the model reads
 * a structured denial plus a first-result / last-successful-args rescue.
 *
 * Configuration and chain semantics live in the package README; rationale
 * lives in the repeat-tool-reminder Agent Note.
 * @module @deepseek-ai/dsh-repeat-tool-reminder
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'repeat-tool-reminder': { kind: 'repeat-tool-reminder' } & ContextFormed
  }
}

import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import { RepeatGuardState, validateHardConfig } from './chains.ts'

export const name = 'repeat-tool-reminder'

/**
 * Plugin config, validated by the same-named schemastery schema plus the
 * load-time checks in `apply` (misconfiguration fails loud: an empty
 * `thresholds` list, a non-integer, a value below 2, a duplicate, or a
 * malformed `hard` block throws at plugin load, never a silent fall-back).
 * `include`/`exclude` entries are `*`-wildcard predicates over tool names at
 * call time, not references to registry entries — a pattern matching no
 * currently registered tool is valid (`exclude: [mcp_*]` must stay legal in a
 * deployment that loads no MCP tools).
 */
export interface Config {
  /** Consecutive-repeat counts that trigger a reminder (default `[3, 5, 8]`). */
  thresholds?: number[]
  /** Tool-name patterns to track; empty means every tool is tracked. */
  include?: string[]
  /** Tool-name patterns transparent to the chain (neither count nor reset). */
  exclude?: string[]
  /**
   * Maximum characters of canonical arguments quoted in the DETAILED reminder
   * (default 500). Large payloads (a `write` body, a long command) would
   * otherwise ride into the next request unbounded — precisely in a loop
   * scenario; the cap bounds the reminder, never the detection (the chain key
   * always compares the FULL canonical string).
   */
  argumentsPreviewChars?: number
  /**
   * Hard-layer toggles. The whole block may be omitted (every default), or
   * supply any subset — each absent key falls back to its own default
   * (`enabled: true`, `threshold: 3`, `driftStreak: 3`). Re-validated
   * fail-loud in `apply`. Set `enabled: false` to degrade to the advisory-only
   * behavior (no pre-dispatch denial, no drift chain).
   */
  hard?: {
    /** Enable the pre-dispatch denial layer (default `true`; `false` = advisory-only). */
    enabled?: boolean
    /** 1-based ordinal at which an exact-repeat call is denied (default 3, integer >= 2). */
    threshold?: number
    /** Consecutive genuine-failure streak at which a call is denied (default 3, integer >= 2). */
    driftStreak?: number
  }
}

export const Config: z<Config> = z.object({
  thresholds: z.array(z.number()).default([3, 5, 8]),
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([]),
  argumentsPreviewChars: z.number().default(500),
  // schemastery has no `.optional()`: a bare object schema is nullable-tolerant
  // by default — its factory seeds `meta.default = {}`, so an omitted or empty
  // `hard` resolves through the per-key `.default()`s below to the full
  // defaults. Absence is therefore "every default", and a partial block keeps
  // the per-key defaults.
  hard: z.object({
    enabled: z.boolean().default(true),
    threshold: z.number().default(3),
    driftStreak: z.number().default(3),
  }),
})

/**
 * The `{kind:'repeat-tool-reminder'}` producer source stamped on every reminder
 * this guard injects — the label is load-bearing (an unlabeled context would
 * render as a user prompt in derived history).
 */
const REMINDER_SOURCE: MessageSource = { kind: 'repeat-tool-reminder' }

/**
 * The gentle first-threshold reminder. Keyed to `thresholds[0]`, not a literal
 * count, so a custom first threshold keeps the gentle-then-detailed escalation.
 */
const GENTLE_REMINDER =
  'You are repeating the exact same tool call with identical arguments. '
  + 'Carefully analyze the previous result before calling again: if the task is '
  + 'not complete, try a different approach or different arguments instead of '
  + 'repeating the call.'

/** The detailed later-threshold reminder naming the tool, the run length, and the canonical arguments. */
function detailedReminder(toolName: string, count: number, canonicalArguments: string): string {
  return 'Repeated tool call detected:\n'
    + `- tool: ${toolName}\n`
    + `- consecutive_calls: ${count}\n`
    + `- arguments: ${canonicalArguments}\n`
    + 'The repeated calls are not making progress. Do not call this tool with '
    + 'these exact arguments again. Inspect the latest result and choose a '
    + 'different action, different arguments, or finish the task if enough '
    + 'evidence has been gathered.'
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

/** Compile one `*`-wildcard pattern to an anchored RegExp (every other regex metacharacter is matched literally). */
function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/**
 * Head-truncate the canonical arguments for quoting in the detailed reminder,
 * marking how much was omitted. Bounds only the model-visible text — the
 * chain key always uses the full canonical string.
 */
function previewArguments(canonical: string, cap: number): string {
  if (canonical.length <= cap) return canonical
  return `${canonical.slice(0, cap)}… (+${canonical.length - cap} more chars)`
}

/**
 * Validate `thresholds` per the fail-loud contract and return them sorted
 * ascending (the escalation rule reads `thresholds[0]` as the gentle tier, so
 * order is normalized here, once).
 */
function validateThresholds(values: number[]): number[] {
  if (values.length === 0) {
    throw new Error('repeat-tool-reminder: `thresholds` must not be empty')
  }
  for (const value of values) {
    if (!Number.isInteger(value) || value < 2) {
      throw new Error(`repeat-tool-reminder: invalid threshold ${value} — every threshold must be an integer >= 2`)
    }
  }
  if (new Set(values).size !== values.length) {
    throw new Error('repeat-tool-reminder: `thresholds` must not contain duplicates')
  }
  return [...values].sort((a, b) => a - b)
}

/**
 * Prepend the guard's reminder while preserving every downstream context's
 * source and metadata.
 */
function prependContext(ours: UserMessage, theirs: UserMessage[] | undefined): UserMessage[] {
  return [ours, ...theirs ?? []]
}

/** One agent's consecutive-repeat chain: the last tracked call's identity key and its run length. */
interface Chain {
  key: string
  count: number
}

/**
 * Install the guard's listeners.
 * @param ctx - plugin context; listeners and the guard effect are scoped to it
 *   and disposed with it.
 * @param config - validated {@link Config}; `thresholds` and the `hard` block
 *   are re-checked fail-loud here.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery's .default() guarantees the fields are set after validation.
  const thresholds = validateThresholds(config.thresholds as number[])
  const thresholdSet = new Set(thresholds)
  const includePatterns = (config.include as string[]).map(wildcardToRegExp)
  const excludePatterns = (config.exclude as string[]).map(wildcardToRegExp)
  const argumentsPreviewChars = config.argumentsPreviewChars as number
  if (!Number.isInteger(argumentsPreviewChars) || argumentsPreviewChars < 1) {
    throw new Error(`repeat-tool-reminder: invalid argumentsPreviewChars ${argumentsPreviewChars} — must be an integer >= 1`)
  }
  // Fail-loud re-validation of the `hard` block (a misconfigured value throws
  // at plugin load, never a silent fall-back); the whole block omitted means
  // every default.
  const hard = validateHardConfig(config.hard)
  const hardActive = hard.enabled

  // The dual-chain state machine (exact + drift) keyed by agent identity.
  // Held as a single instance for the whole plugin fiber; its per-agent slots
  // are torn down with the agents, and the guard registration below is
  // disposed with this fiber.
  const state = new RepeatGuardState({
    include: includePatterns,
    exclude: excludePatterns,
    thresholds,
    hard,
    argumentsPreviewChars,
  })

  // The original advisory-only state, kept byte-identical to the pre-hard
  // package so `hard.enabled === false` degrades to exactly today's behavior.
  const chains = new WeakMap<Agent, Chain>()

  /** Whether a tool participates in the chain (untracked calls are transparent: they neither count nor reset). */
  function tracked(toolName: string): boolean {
    if (includePatterns.length > 0 && !includePatterns.some(pattern => pattern.test(toolName))) return false
    return !excludePatterns.some(pattern => pattern.test(toolName))
  }

  /**
   * Advisory-only path (used when the hard layer is off): count in
   * post-execute and deliver the reminder. Counting happens here — in
   * post-execute — because denied calls also flow through this waterfall
   * (`ToolRuntime.execute` routes a deny through the same pipeline), and a
   * model hammering a denied call is exactly the loop worth breaking.
   */
  function observe(exec: ToolExecution): UserMessage | undefined {
    // A direct `ctx.tools.execute()` caller has no model to remind and no id
    // to key on; only agent-loop calls participate.
    if (!exec.agent) return undefined
    if (!tracked(exec.name)) return undefined
    const canonical = canonicalize(exec.arguments)
    const key = JSON.stringify([exec.name, canonical])
    const chain = chains.get(exec.agent)
    const count = chain !== undefined && chain.key === key ? chain.count + 1 : 1
    chains.set(exec.agent, { key, count })
    if (!thresholdSet.has(count)) return undefined
    const text = count === thresholds[0]
      ? GENTLE_REMINDER
      : detailedReminder(exec.name, count, previewArguments(canonical, argumentsPreviewChars))
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} × ${count}` },
    })
  }

  /**
   * Hard-layer advisory (used when the hard layer is on): the exact chain was
   * advanced in pre-execute, so this is a pure read of the current run length
   * via the state. Same threshold/escalation/wording as {@link observe}.
   */
  function advisoryFor(exec: ToolExecution): UserMessage | undefined {
    if (!exec.agent) return undefined
    if (!tracked(exec.name)) return undefined
    const count = state.exactCountFor(exec.agent, exec.name, exec.arguments)
    if (!thresholdSet.has(count)) return undefined
    const canonical = canonicalize(exec.arguments)
    const text = count === thresholds[0]
      ? GENTLE_REMINDER
      : detailedReminder(exec.name, count, previewArguments(canonical, argumentsPreviewChars))
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} × ${count}` },
    })
  }

  // --- Hard layer: pre-dispatch advancement + monotonic guard -------------
  if (hardActive) {
    // Advance the calling agent's exact chain for every tracked call BEFORE
    // the guard is evaluated (the pipeline's `checkGuards` runs after the
    // `tools/pre-execute` waterfall settles). Advance only — never veto here
    // (a veto belongs to the monotonic guard, which is listener-order-proof).
    // `next()` is always called so a later listener can still block or
    // replace the decision.
    ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
      if (exec.agent && tracked(exec.name)) state.advancePending(exec.agent, exec.name, exec.arguments)
      return next()
    })

    // Register the monotonic denial. It is evaluated after the pre-execute
    // policy and approval resolve, before dispatch, and returns the model-
    // facing reason plus a structured error identity. A `checkGuards` denial
    // is routed through the post-execute waterfall as an `isError` result,
    // so the settle step below can recognize it and suppress the advisory.
    const disposeGuard = ctx.tools.guard((exec): string | ToolGuardDenial | undefined => {
      if (!exec.agent || !tracked(exec.name)) return undefined
      const denial = state.guardDecision(exec.agent, exec.name, exec.arguments)
      if (denial === undefined) return undefined
      return { reason: denial.reason, info: { name: 'RepeatToolGuard', code: denial.code } }
    })
    // `ctx.tools` is a traceable proxy: the `guard()` call runs its
    // `ScopedLayers.effect` on the CALLING context's fiber (this plugin's),
    // so the guard entry already dies with plugin unloading. The explicit
    // effect below is an idempotent backstop, not the primary ownership:
    // if the tools service instance ever resolves through a differently
    // scoped fiber, unloading THIS plugin still disposes the guard (the
    // disposer is idempotent, so whichever teardown runs second is a no-op).
    ctx.effect(function* () {
      yield () => { disposeGuard() }
    }, 'repeat-tool-reminder.guard()')
  }

  // --- Post-execute: settle + advisory (always) ----------------------------
  // Observe-and-enrich, never veto: settle the hard state and compose the
  // advisory, DELEGATE so a later listener can still block or replace, then
  // fold the reminder onto whatever came back — additionalContexts rides
  // both decision variants, so a blocked call still gets the nudge.
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    let reminder: UserMessage | undefined
    if (hardActive) {
      // `content` is the `ContentBlock` union; only the text variant carries a
      // `text` field, so project the leading block's text type-safely.
      const first = result.content?.[0]
      const settle = exec.agent
        ? state.settleResult(exec.agent, exec.name, exec.arguments, {
            isError: result.isError,
            errorCode: result.error?.info?.code,
            errorText: result.error?.message,
            contentText: first?.type === 'text' ? first.text : undefined,
            success: !result.isError,
          })
        : { skipAdvisory: false }
      // A guard denial already hands the model a structured reason; do not
      // stack an advisory reminder on top of it.
      if (!settle.skipAdvisory) reminder = advisoryFor(exec)
    } else {
      reminder = observe(exec)
    }
    const downstream = await next()
    if (!reminder) return downstream
    return { ...downstream, additionalContexts: prependContext(reminder, downstream.additionalContexts) }
  })

  // --- User interjection: reset both chains (always) -----------------------
  // A user interjection changes the context; repetition across it is not a
  // loop. Pure reset hook: always delegates (attaching nothing, vetoing
  // nothing).
  ctx.on('agent/pre-step', ({ agent, messages }, next): Promise<PreStepDecision> => {
    if (messages.some(message => message.source.kind === 'user')) {
      if (hardActive) state.reset(agent)
      else chains.delete(agent)
    }
    return next()
  })
}
