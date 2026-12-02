import { randomUUID } from "node:crypto";
import {
  BRACKET_OPEN,
  DSML_OPEN,
  LONGCAT_OPEN,
  MarkerGate,
  TextChannel,
  TOOL_CALL_CLOSE,
  TOOL_CALL_OPEN,
  callStreamState,
  extractCompletedCalls,
  extractStreamingCalls,
  splitTrailingBlocks
} from "../stream-text.mjs";
import { debugLog, readAuth } from "./config.mjs";
import { canonicalModelId, DEFAULT_CONTEXT_WINDOW, findModelEntry, inputModalitiesFor, modelBadge, modelParamsFor, reasoningFor, visibleModels } from "./models.mjs";
import { mergedModel, refreshLiveCatalog } from "./catalog.mjs";
import {
  aliasTool,
  callSig,
  canonicalArgsText,
  countProtocolResidue,
  isPlausibleToolName,
  isRelayShellToolName,
  makeNameResolver,
  parseBracketCalls,
  parseDsmlCalls,
  parseLongcatCalls,
  parseRelayShellEnvelope,
  parseToolCalls,
  remapArgumentsJsonForAlias,
  repairTruncatedJsonArgs,
  splitOrphanCloseBlocks
} from "./tool-protocol.mjs";

/**
 * P0: the one note the model gets when a relay envelope cannot be unwrapped.
 * It names the marker syntax explicitly — the session's model recovered only
 * after being told the wrapper was the problem, and it then sent the identical
 * call as a marker block. Silence would just repeat the failed attempt.
 */
// Deliberately carries NO example payload: the note is published through the
// same text stream the marker parser scans, and a literal
// `{"name":…,"arguments":…}` in it was re-read as a call of its own (the
// salvage pass repaired it into `bash {"command":"…"}` and published a phantom
// block). The marker names alone are inert; the shape is described in words.
const RELAY_SHELL_UNAVAILABLE_NOTE =
  "（CallMcpTool 在本会话不可用：它只是一层 MCP 中转外壳，宿主并没有注册这个工具，本次未执行任何调用。"
  + `请改用 ${TOOL_CALL_OPEN} … ${TOOL_CALL_CLOSE} 标记块直接调用 dsh_ 前缀的工具：标记块内放一个 JSON 对象，`
  + "name 写工具名（如 dsh_pwsh），arguments 写该工具的参数。）";

// A drift cut can leave a call whose arguments never finished. Closing the card
// with the half-written string would hand the host an executable fragment, so
// the slot is restated as this note instead (the assembler takes the first
// block-end per index as final).
const DRIFT_DROP_NOTE =
  "（该工具调用的参数没有写完，本轮未执行；请用完整的 " + TOOL_CALL_OPEN + " … " + TOOL_CALL_CLOSE + " 标记块重新发起。）";

// I-C (same batch) adds `repeatedFromSigCounts` here; the namespace keeps
// this file linked before that lands — the adapter's call sites guard the
// export at run time and fall back to the standalone wrapper (same value).
import * as promptModule from "./prompt.mjs";
import { callSignatureCounts, catalogFingerprint, renderDeltaContent, renderPrompt, repeatedCallSignatures, stalledToolStreak } from "./prompt.mjs";
import { boundaryHash, ConversationIndex, conversationKey, planContinuity, RECOVERY_NOTES } from "./conversation.mjs";
// 本地确定性快速通道：高频只读文件操作直接合成宿主工具调用，跳过整个后端回合。
import { resolveLocalFastPath } from "./local-fast-path.mjs";
// The DECISION (decideRecovery / backoff / buildContinuation) belongs to the
// host; the adapter only COLLECTS its argument — the attempt ledger — and
// ships it on the failure. Importing the decision helpers here would keep a
// second, never-called copy of the policy inside the plugin (dead code that
// silently drifts from src/recovery-policy.ts).
import {
  createLedger,
  freezeLedger,
  noteHostToolBlock,
  notePartialChars,
  SIDE_EFFECT_STATES,
  noteSemanticFrame,
  noteSideEffectFrame,
  RECOVERY_MAX_ATTEMPTS,
  RETRYABLE_CODES,
  SIDE_EFFECT_FRAME_TYPES,
  toolCallsDelivered,
} from "./recovery.mjs";

/** `agent_end` reasons that mean "the run finished normally". */
const AGENT_END_OK = new Set(["completed", "end_turn", "stop"]);

// The CatPaw round endpoint (POST /api/agent/conversation/round) sits behind
// a gateway that 413s bodies above 1 MiB (probed against the live gateway
// 2026-11-18: a ~1.04 MiB round body went through, ~1.10 MiB came back 413).
// The round body is CLI scaffold + rendered prompt + every forwarded image's
// base64, so the image projection budget is whatever the prompt leaves of
// that 1 MiB — computed per turn in `stream()` (bigger prompt or more images
// → smaller per-image share), not a fixed target. `maxBytes` everywhere is
// the encoded-byte budget BEFORE base64.
const GATEWAY_BODY_CAP = 1024 * 1024; // round bodies above this 413 at the gateway
const BODY_FIXED_OVERHEAD = 2048; // JSON-RPC scaffold, content array, misc. frames
const DATA_URL_PREFIX_LEN = 32; // `data:image/…;base64,` per forwarded image
const IMAGE_SIDE = 1536; // long-edge target: the VLMs downsample around 1568 anyway
// What the CLI accounts for one image in its own token meter. It is a FLAT
// per-image charge, not a pixel estimate: the CLI bills one image as 2000
// visual tokens no matter what was sent, so the host's request-side estimate
// matches the backend's own accounting only if it uses the same flat number.
// Deriving it from `IMAGE_SIDE` would look more precise and be wrong.
const IMAGE_VISUAL_TOKENS = 2000;
const IMAGE_MIN_MAX_BYTES = 32 * 1024; // below this the projection buys nothing
const CLI_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/bmp"]);

// Failure taxonomy, timeout classification and retry arithmetic moved into
// `adapter/failure.mjs`; imported for local use and re-exported so every
// existing import site keeps working.
import {
  BACKEND_EXHAUSTED_REPORT,
  BACKEND_RETRY_STATUS,
  DEFAULT_MAX_BACKEND_RETRIES,
  FAILURE_CODES,
  LOOP_REPEAT_REPORT_THRESHOLD,
  RETRY_AFTER_MAX_MS,
  SEMANTIC_FRAME_TYPES,
  TIMEOUT_KINDS,
  TIMEOUT_REPORT,
  WATCHDOG_LAYERS,
  classifyTimeout,
  classifyTransportFailure,
  errorFinish,
  failure,
  gateRetryableCode,
  isTransportStreamError,
  parseRetryAfterMs,
  positiveInt,
  usagePayload,
  withLedger,
} from "./adapter/failure.mjs";
export * from "./adapter/failure.mjs";

// Derived locally on purpose: this set was never part of the module's public
// surface, so `failure.mjs` keeps it private and the export list stays exactly
// what it was before the split. `FAILURE_CODES` is the single source of truth.
const KNOWN_FAILURE_CODES = new Set(Object.values(FAILURE_CODES));

// ---------------------------------------------------------------------------
// Continuity reason labels for the doctor line.
//
// `planContinuity` (lib/conversation.mjs) decides whether a call rides the CLI
// conversation this session already started, or re-renders fresh. Before this
// the success-path suffixes ("增量续接" / "续接（工具已执行）" /
// "续写（正文已落）") were the whole continuity telemetry: a FRESH call only
// told its reason into the debug log, so the doctor's 上一次调用 line stayed
// silent about why the delta baseline was lost. The labels below name every
// fresh reason in the doctor's language. When the prefix change is attributable
// to the host rewriting its own surface — a compaction checkpoint user message
// (`source.kind === "compact-checkpoint"`, the cordis-free marker the host
// exports for exactly this recognition) or a tool-result-pruner replacement —
// the tag says so: that is the case the user cannot fix from their side, and
// the one the bridge should later learn to ride through instead of re-rendering.
// The tag is a record, not a decision: the plan's mode/reason are untouched.
// ---------------------------------------------------------------------------
const PLAN_REASON_ZH = {
  disabled: "未开启",
  auxiliary: "辅助请求",
  "no-mapping": "新会话",
  shorter: "历史变短",
  edited: "历史被改写",
  "no-conversation-id": "会话ID缺失",
  dirty: "上轮中断",
};

/** Whether the transcript carries a host compaction checkpoint (the host's own summary user message). */
function transcriptHasHostCheckpoint(messages) {
  return (Array.isArray(messages) ? messages : []).some(
    (message) => message?.role === "user" && message?.source?.kind === "compact-checkpoint",
  );
}

/** The doctor-line suffix naming what continuity mode this call used, and — for a fresh one — why. */
export function continuityTagOf(plan, messages) {
  switch (plan?.mode) {
    case "delta":
      return " · 增量续接";
    case "resume":
      return " · 续接（工具已执行）";
    case "continue":
      return " · 续写（正文已落）";
    default: {
      const reason = PLAN_REASON_ZH[plan?.reason] ?? String(plan?.reason ?? "");
      const host =
        (plan?.reason === "edited" || plan?.reason === "shorter") && transcriptHasHostCheckpoint(messages)
          ? "·宿主压缩"
          : "";
      return ` · 全量（${reason}${host}）`;
    }
  }
}

/**
 * The doctor-line suffix naming what THIS round actually spent: the rendered
 * prompt's character count against `settings.maxPromptChars`, plus — only when
 * the assembly dropped anything — how many pieces went into `<omitted>` and of
 * which kinds. Every number is handed over by the renderer
 * (`extra.telemetry` = assembleTranscript's own return value), so the report
 * cannot disagree with the prompt that was sent.
 */
export function contextTagOf(promptText, telemetry) {
  const chars = Number.isFinite(promptText?.length) ? promptText.length : 0;
  const budget = Number(telemetry?.budget) > 0 ? Number(telemetry.budget) : 0;
  const bits = [budget > 0 ? `上下文 ${chars}/${budget} 字` : `上下文 ${chars} 字`];
  if (Number(telemetry?.omitted) > 0) {
    const breakdown = promptModule.omittedBreakdown(telemetry);
    bits.push(`省略 ${telemetry.omitted} 条${breakdown ? `（${breakdown}）` : ""}`);
  } else if (Number(telemetry?.clipped) > 0) {
    bits.push(`裁剪 ${telemetry.clipped} 条`);
  }
  return ` · ${bits.join(" · ")}`;
}

export class CatPawAdapter {
  constructor(ctx, getSettings, server) {
    this.ctx = ctx;
    this.getSettings = getSettings;
    this.server = server;
  }

  providerInfo(provider) {
    return { id: provider, name: "CatPaw (妙手)" };
  }

  providerRetryPolicy() {
    return {
      mode: "normal",
      // A host retry re-runs the WHOLE step, so this list may only contain
      // codes whose cause is a dead or angry wire. WHICH failures qualify is
      // now a property of `lib/recovery.mjs` (the single retry authority),
      // not of this file: the plugin selects the code at emission time from
      // the attempt's ledger, and the ledger — not the code string — is what
      // keeps a turn that ran a tool out of this list. Keeping one shared
      // table means the host budget and the plugin budget can never drift
      // apart into `host × backend` attempts.
      retryableCodes: [...RETRYABLE_CODES],
      // The adapter contract takes resolved fields, not a nested backoff config.
      // `lib/recovery.mjs backoff()` owns the plugin-side delay; these two
      // only describe how fast the HOST may come back, and they stay short so
      // the two waits add up to seconds, not minutes.
      maxRetries: RECOVERY_MAX_ATTEMPTS - 1,
      initialDelayMs: 800,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    };
  }

  imageRequestPricing(_provider, model) {
    // A vision route must tell the host's token meter / spill policy what one
    // image costs: the CLI accounts `IMAGE_VISUAL_TOKENS` per image (a flat
    // charge, see the constant), and an `offloaded` block (already a text
    // handle the host wrote into the prompt) costs nothing. Text-only routes
    // return `undefined` so the host keeps its fixed heuristic for them.
    const settings = this.getSettings();
    const raw = findModelEntry(settings.models, model);
    const merged = raw ? mergedModel(raw, settings) : undefined;
    if (!inputModalitiesFor(merged).includes("image")) return undefined;
    return {
      priceImages: (images) =>
        (Array.isArray(images) ? images : []).map((block) => ({
          visualTokens: block?.offloaded ? 0 : IMAGE_VISUAL_TOKENS,
          text: "",
        })),
    };
  }

  imageRequestTarget(_provider, _model, _image) {
    // Bound the image the host hands the forward path (and CUA / read_image):
    // the CLI carries `data:` URLs to the backend, so an unbounded full-res
    // image would 413 the round (the gateway's 1 MiB body cap). This static
    // target is the single-image worst case of the per-turn budget computed
    // in `stream()`: 384 KiB pre-base64 (512 KiB encoded) keeps the round
    // body under the cap even against a full-size prompt.
    return { width: IMAGE_SIDE, height: IMAGE_SIDE, maxBytes: 384 * 1024 };
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }

  /**
   * What the model picker shows: the configured catalogue with the live cost
   * data merged over it, narrowed by `hidePaidModels` / `enabledModelIds`,
   * free models first, and the cost badge folded into the display name.
   *
   * The narrowing is a visibility rule only — `resolveModel` and `stream`
   * still serve every configured id, so a session default that points at a
   * hidden model keeps working.
   */
  async listModels(provider) {
    const settings = this.getSettings();
    // Hydrate this profile's disk mirror synchronously, then refresh live in
    // the background when its TTL has expired.
    refreshLiveCatalog(() => settings);
    const models = visibleModels(settings.models.map((model) => mergedModel(model, settings)), {
      hidePaid: settings.hidePaidModels,
      enabledModelIds: settings.enabledModelIds,
    });
    // The cost now rides the host's selector chip (`LlmModelBadge`), not the
    // name string: the model's own display name stays plain, and the free /
    // points tier is the small labelled chip the picker draws beside it.
    return models.map((model) => {
      const badge = modelBadge(model);
      return {
        provider,
        id: String(model.id),
        name: model.name ? String(model.name) : `CatPaw ${model.id}`,
        ...(model.description ? { description: String(model.description) } : {}),
        inputModalities: inputModalitiesFor(model),
        ...(badge ? { badge } : {}),
      };
    });
  }

  async resolveModel(provider, model) {
    const settings = this.getSettings();
    const raw = findModelEntry(settings.models, model);
    const entry = raw ? mergedModel(raw, settings) : undefined;
    const reasoning = reasoningFor(entry);
    // Plain display name: the badge is a catalog (`listModels`) adornment and
    // exact-route resolution strips it, so the name here is what stats and
    // model-switch lines quote.
    return {
      provider,
      id: model,
      name: entry?.name ? String(entry.name) : `CatPaw ${model}`,
      ...(entry?.description ? { description: String(entry.description) } : {}),
      // Advertise the real modalities: the host only lets image blocks reach
      // `stream()` for a route that declares `image` here.
      inputModalities: inputModalitiesFor(entry),
      // The host validates the context window as a positive integer; a
      // fractional live value must not poison the model group, so it falls back.
      context: { contextWindow: positiveInt(entry?.contextWindow, DEFAULT_CONTEXT_WINDOW) },
      ...(reasoning ? { reasoning } : {}),
    };
  }

  /**
   * Resolve the working directory for a call, and tag WHERE the answer came
   * from: `{ path, source }` with `source` one of
   *   "config"       – the plugin row's `directory` override won;
   *   "session"      – the host's working-directory service answered for the
   *                    session;
   *   "header-cwd"   – the session's own header `cwd` (a service lookup that
   *                    answers with nothing is not an answer);
   *   "default"      – the service's `defaultDirectory`;
   *   "process-cwd"  – the last-resort `process.cwd()`: a silent, likely-wrong
   *                    answer. The tag exists so the doctor line can show the
   *                    user when their turn ran in the host process's cwd.
   */
  resolveDirectory(options, settings) {
    if (settings.directory) return { path: settings.directory, source: "config" };
    let sessions;
    let workingDirectory;
    try {
      sessions = this.ctx.get("sessions");
    } catch {
      // intentional: a host without a session store simply has none to consult
    }
    try {
      workingDirectory = this.ctx.get("workingDirectory");
    } catch {
      // intentional: without the working-directory service only cwd remains
    }
    if (options.sessionId && sessions) {
      try {
        const session = sessions.get(options.sessionId);
        if (session) {
          if (workingDirectory) {
            try {
              // A lookup that answers with nothing is not an answer: fall through
              // to the session's own header instead of handing `undefined` to
              // the CLI, which silently runs in its own cwd.
              const resolved = workingDirectory.get(session);
              if (typeof resolved === "string" && resolved.length > 0) {
                return { path: resolved, source: "session" };
              }
            } catch {
              // intentional: a throwing lookup gives no path; the header cwd wins
            }
          }
          if (session.header?.cwd) return { path: session.header.cwd, source: "header-cwd" };
        }
      } catch {
        // intentional: a broken session record yields no path; defaults apply
      }
    }
    const fallback = workingDirectory?.defaultDirectory;
    return fallback == null
      ? { path: process.cwd(), source: "process-cwd" }
      : { path: fallback, source: "default" };
  }

  /**
   * The on-disk DSH-session → CLI-conversation map. One per configured path;
   * rebuilt when the path moves (a custom `authPath` points at a different
   * account root). Reading it on every call is deliberate: a DSH restart
   * starts a fresh adapter, and the whole point is that the map — and the
   * CLI conversations it names — survive it.
   */
  getConversationIndex(settings) {
    if (!this.conversationIndex || this.conversationIndex.path !== settings.conversationIndexPath) {
      this.conversationIndex = new ConversationIndex(settings.conversationIndexPath);
    }
    return this.conversationIndex;
  }

  /**
   * The account whose CLI conversation store this bridge talks to, read from
   * the credential file itself (a re-login rewrites it and moves the store).
   * `""` when there is no credential: such a call cannot succeed anyway, and
   * its mapping is never consulted for a delta.
   */
  storeUid(settings) {
    try {
      const auth = readAuth(settings.authPath, { required: false });
      return String(auth?.account?.uid ?? auth?.account?.entId ?? "");
    } catch {
      return "";
    }
  }

  async *stream(options) {
    const settings = this.getSettings();
    // The host may hand down request controls (`GenerateOptions.maxTokens` /
    // `temperature` / `stop`) that CatPaw's `agent.start` has no verified
    // mapping for. Refusing the round outright made every profile that sets
    // `maxTokens` (a host-side agent option) unusable — the model never got a
    // single token. They are ignored instead, once per round, naming only the
    // fields that actually arrived so the doctor and the debug log still
    // explain the gap. `temperature` / `stop` are the same kind of unmapped
    // knob; dropping them keeps the round alive.
    const ignoredControls = ["maxTokens", "temperature", "stop"].filter(
      (key) => options[key] !== undefined,
    );
    if (ignoredControls.length > 0) {
      debugLog(
        settings.debug,
        "ignoring request controls with no CatPaw agent.start mapping:",
        ignoredControls.map((key) => `${key}=${JSON.stringify(options[key])}`).join(", "),
      );
    }
    const model = String(options.model ?? "");
    // Send the canonical ID on the wire (e.g. `107` for LongCat-2.5, not the
    // retired alias `10002544`); the conversation key below keeps the
    // requested ID so in-flight sessions survive an upstream re-key.
    const canonical = canonicalModelId(settings.models, model);
    const modelValue = /^\d+$/.test(canonical) ? Number(canonical) : canonical;
    const messages = Array.isArray(options.messages) ? options.messages : [];
    const aliases = new Map();
    for (const tool of Array.isArray(options.tools) ? options.tools : []) {
      if (tool && typeof tool.name === "string" && tool.name.length > 0) {
        aliases.set(aliasTool(tool.name), tool.name);
      }
    }
    // P0: the tool names actually on offer this round — the alias table's values
    // are exactly those names. Unwrapping an MCP relay envelope is only allowed
    // to produce a name from this set: an inner name the host does not offer
    // would just move the "unknown tool" failure from the wrapper to the target.
    const offeredToolNames = new Set(aliases.values());
    // User-configured alias pairs (settings.toolNameAliases) take precedence over
    // the built-in table for the same name; threaded as the parsers' 4th arg.
    const extraAliases = new Map(settings.toolNameAliases ?? []);
    let nameRemaps = 0; // parsed calls whose name the bridge corrected to a real tool
    const onNameRemap = () => {
      nameRemaps += 1;
    };
    // Per-round name-resolution context (I-A): the hot path resolves a name on
    // EVERY toolCalls frame — measured 35µs on a tail frame, most of it
    // rebuilding the available/normalized tables. The resolver is precomputed
    // over this round's tool table; `resolve` is byte-identical to the
    // standalone `resolveToolName`, the memo caches the RESULT, not the side
    // effect — a remap re-notices on every call, so the doctor's
    // `工具名归一 ×N` counts per-call remaps, not once-per-name.
    const nameResolver = makeNameResolver(aliases, extraAliases, onNameRemap);
    // H4: the old code walked the transcript 5–6 times per round (`repeatedCallSignatures`
    // here, three more passes inside the renderers, and a fresh drift-streak
    // scan at the stream tail). Now: two thin-walk calls HERE (each is one
    // merged `transcriptToolWalk` pass; the hint path inside the renderers
    // needs its own callId tables and always walks once more) — 3 walks,
    // down from 5–6, and every consumer of this round sees the same
    // `messages` snapshot: the ≥3-filtered repeat list (I-C's
    // `repeatedFromSigCounts`; the standalone wrapper is the value-identical
    // fallback until that export lands) and the drift streak.
    const sigCounts = callSignatureCounts(messages);
    const streak = stalledToolStreak(messages);
    const repeated =
      typeof promptModule.repeatedFromSigCounts === "function"
        ? promptModule.repeatedFromSigCounts(sigCounts)
        : repeatedCallSignatures(messages);
    // The same repeat-call signal renderPrompt just nudged the model with;
    // the doctor line says it happened even when the model ignores it.
    // (Gated exactly as before: with an empty tool table the old code never
    // scanned, and the reminder must stay empty too.)
    const repeatedNow =
      Array.isArray(options.tools) && options.tools.length > 0 ? repeated : [];
    // Structured signals from the PREVIOUS recorded round (rescued bare-JSON
    // calls, a malformed marker block), handed to BOTH prompt paths: a delta
    // re-announces them to the continuing conversation, and a fresh re-render
    // (the error path forgets the mapping, so the next round may be fresh)
    // would otherwise miss them.
    const prevSignals = this.server.lastCall?.signals ?? [];
    const { path: directory, source: directorySource } = this.resolveDirectory(options, settings);
    // The live-merged entry, so a tier the picker offered from the live
    // definitions maps back to the very parameters the backend accepts.
    const entry = mergedModel(findModelEntry(settings.models, model), settings);
    // A budget is only a CEILING when the caller stated one: `budgetTokens`
    // defaults to 8192 purely so the doctor can print a number, and enforcing
    // that default would demote every `high` selection whose tier estimate sits
    // above it. Pass 0 (= no ceiling) unless the key was set explicitly.
    const budgetCeiling = settings.thinking?.budgetTokensExplicit
      ? settings.thinking?.budgetTokens
      : 0;
    const modelParams = modelParamsFor(entry, options.reasoningEffort, {
      budgetTokens: budgetCeiling,
    });
    const hasModelParams = Object.keys(modelParams).length > 0;

    // ---------------------------------------------------------------------
    // Continuity plan: does this call continue the CLI conversation this
    // DSH session started, sending only the NEW messages, or does it open a
    // fresh one with the full re-render? Every guard that says "fresh" is a
    // divergence we can prove, not a guess — the fallback is byte-for-byte
    // the old, always-correct behaviour.
    // ---------------------------------------------------------------------
    const catalogHash = catalogFingerprint(options, settings);
    const sessionId = typeof options.sessionId === "string" ? options.sessionId : "";
    const index = settings.conversationContinuity && sessionId ? this.getConversationIndex(settings) : null;
    // The uid keys the CLI's on-disk conversation store. It must be read from
    // the auth file (the source of truth) at plan time, not from the server:
    // the server only learns it once it has started, so the very first call
    // would key on an empty uid and the next on the real one — two different
    // keys for the same conversation, and continuity would never engage.
    const keyUid = this.storeUid(settings);
    // acquire() can refresh auth and restart the CLI for another account. Keep
    // every continuity read/write tied to the identity that built this plan;
    // callers re-check at the request and persistence boundaries.
    const sameAccountAsPlan = () => this.storeUid(settings) === keyUid;
    const key = index
      ? conversationKey({
          uid: keyUid,
          sessionId,
          model,
          permissionMode: settings.permissionMode,
          directory,
        })
      : "";
    const stored = key ? index.get(key) : undefined;
    // A DSH auxiliary request (title/summary/eval — `options.purpose` set) is
    // not the user's live thread. It must neither ride the live conversation's
    // delta nor advance its baseline: it renders fresh on a CLI conversation of
    // its own, leaving the mapping for the next real call untouched.
    const requestPurpose = typeof options.purpose === "string" ? options.purpose : "";
    const plan = planContinuity({ settings, entry: stored, messages, catalogHash, purpose: requestPurpose });
    // The doctor-line record of which continuity mode this call used — and,
    // for a fresh one, the plan reason that cost the delta baseline (previously
    // only a debug log; the 上一次调用 line read it back as nothing).
    const continuityTagLine = continuityTagOf(plan, messages);
    // ---------------------------------------------------------------------
    // 本地确定性快速通道（决策点）。路由所需字段（options / offeredToolNames /
    // nameResolver / sigCounts / repeatedNow）在此已全部就绪；命中结果由下方
    // 后端请求前的独立分支消费。纯函数只做保守解析，拿不准就返回 null，主路径
    // 行为完全不变；执行点复用 cleanup() 停掉看门狗定时器并摘掉 abort 转发。
    // ---------------------------------------------------------------------
    const localFastPathCalls = resolveLocalFastPath({
      options,
      offeredToolNames,
      nameResolver,
      callSignatureCounts: sigCounts,
      repeatedNow,
      tools: options.tools,
      enabled: settings.localFastPath !== false,
    });
    // Observability sink shared by both render paths: whichever runs last fills
    // it with assembleTranscript's own omission stats (see `contextTagOf`).
    const telemetry = {};
    let conversationIdParam;
    let prompt;
    // Three ways to ride an existing CLI conversation: `delta` on a clean
    // mapping, and `resume` / `continue` on a dirty one (the previous turn
    // broke after a tool ran, or after assistant text was committed). All three
    // send only the new suffix; the recovery two add one line saying how the
    // last attempt ended, because the model has to finish the job instead of
    // doing it again.
    // 快速通道命中时整段跳过渲染：后端这一轮根本不会看到 prompt，省掉
    // renderPrompt/renderDeltaContent/contextTagOf（声明不移动，TDZ 安全）。
    if (!localFastPathCalls && (plan.mode === "delta" || plan.mode === "resume" || plan.mode === "continue")) {
      conversationIdParam = plan.conversationId;
      prompt = renderDeltaContent(options, settings, stored, {
        catalogChanged: plan.catalogChanged,
        repeated: repeatedNow,
        signals: prevSignals,
        telemetry,
      });
      if (plan.mode !== "delta") prompt = `${RECOVERY_NOTES[plan.mode]}\n\n${prompt}`;
      debugLog(
        settings.debug,
        `${plan.mode} continuation (${plan.reason}) ${conversationIdParam}: ${prompt.length} chars (full re-render avoided)`,
      );
    } else if (!localFastPathCalls) {
      // "disabled" (continuity off) leaves the index untouched; every other
      // reason is a diverged or dirty mapping, and it goes. "auxiliary" is NOT
      // a divergence — that call simply is not this conversation, so the live
      // mapping must survive it.
      if (key && plan.reason !== "disabled" && plan.reason !== "auxiliary" && stored) index.forget(key);
      // H4: hand the renderer the entry's precomputed transcript scan. The
      // extra key is inert until I-C's `precomputed` parameter lands, and
      // then must yield byte-identical output to the renderer's own
      // self-computation (the old path). `repeated` is the GATED list, so
      // an empty tool table still renders the reminder-less prompt.
      prompt = renderPrompt(options, settings, {
        signals: prevSignals,
        precomputed: { repeated: repeatedNow, sigCounts, streak },
        telemetry,
      });
      debugLog(settings.debug, `fresh prompt ${prompt.length} chars (${plan.reason}), ${(options.tools ?? []).length} tools, model ${model}`);
    }
    // 快速通道命中时没有 prompt/telemetry，doctor 也不应看到空的上下文标签。
    const contextTagLine = localFastPathCalls ? "" : contextTagOf(prompt, telemetry);

    // One small record of the last finished call, so `catpaw_doctor` can answer
    // "was it slow? did it fail?" without the user digging through logs.
    const startedAt = Date.now();
    // The id arrives on the first frame that carries it.
    let conversationId = null;
    /**
     * `signals` carries the round's STRUCTURED facts (rescued bare-JSON calls,
     * a malformed marker block) into the entry, so the next round's prompt
     * can re-announce them in its recency section (`renderReminder`'s signal
     * lines). The doctor's own model turn records WITHOUT signals — it has no
     * rescue/malformed context of its own — which clears the previous round's
     * nudge; that is acceptable: the nudge either already reached the model
     * or the slip gets re-detected and re-recorded on the next real round.
     * Old entries keep their shape: no `signals` key at all when the array
     * is empty, and the `recentCalls` slice is untouched.
     */
    const record = (outcome, detail = "", signals = []) => {
      // Index-write outcome as of THIS record: every mutation (dirty marker,
      // clean anchor) happens before one. A failure never changes a continuity
      // decision — it is only surfaced, so the doctor can name it.
      const mappingWriteError = index?.lastWriteError
        ? { at: index.lastWriteError.at, reason: index.lastWriteError.reason }
        : null;
      if (index) this.server.lastMappingWriteError = mappingWriteError;
      const entry = {
        at: startedAt,
        model,
        ms: Date.now() - startedAt,
        outcome,
        detail,
        // Where this round's working directory came from (config / session /
        // header-cwd / default / process-cwd) — the doctor's next batch reads
        // it to flag a turn that fell back to the host process's own cwd.
        directorySource,
        ...(conversationId ? { conversationId } : conversationIdParam ? { conversationId: conversationIdParam } : {}),
        ...(signals.length > 0 ? { signals } : {}),
        ...(mappingWriteError ? { mappingWriteError } : {}),
      };
      this.server.lastCall = entry;
      // A doctor call is itself preceded by a model turn, which overwrites
      // `lastCall` — so the failure the user is asking about would be gone by
      // the time the report is built. Keep a short history as well.
      this.server.recentCalls = [...(this.server.recentCalls ?? []), entry].slice(-6);
    };
    // Declared HERE, not where they are first touched: `finishError` can run
    // on the pre-stream failure paths (a dead gateway) long before the loop
    // below, and its record call reads both counters — a `let` in the loop's
    // neighborhood would still be in its temporal dead zone there.
    //
    // The timeout counters live at this same scope for the same reason, and so
    // does `timeoutKindNow`: a helper declared inside `finishError` cannot be
    // reached from a timer callback (that is a ReferenceError at the first
    // fire, not a telemetry bug).
    let sawAnyData = false; // BYTE level: at least one chunk arrived from the wire
    let frameCount = 0; // parsed JSON frames of any shape
    // The attempt ledger: what actually happened before the failure, in the
    // three facts the recovery decision is allowed to read (lib/recovery.mjs).
    // `sideEffects` is monotonic — none → possible → observed — so nothing
    // arriving later can launder a tool call that already ran back into a
    // replayable turn. `partialChars` counts what the host already holds.
    const ledger = createLedger();
    const timeoutKindNow = (layer) => classifyTimeout({ sawAnyData, semanticFrames: ledger.semanticFrames, layer });

    // Output totals for the run. Declared up here (not beside the block-emit
    // helpers below) because the failure/abort paths must be able to read them:
    // "did we already hand the backend any assistant text" is what decides
    // between `continue` and a clean restart on the next call.
    const emittedChars = { reasoning: 0, text: 0 };
    let emittedToolBlocks = 0; // tool-call blocks that reached a block-end
    let rawRescues = 0; // calls the model forgot to wrap, rescued from bare JSON
    // Orphan-marker salvage (1.15.3): the model wrote the call as JSON plus
    // ONLY the closing marker. `orphanRescues` counts the calls that were
    // therefore executed after all; `orphanLost` counts the ones that stayed
    // unexecutable — the whole point of this pair is that a dropped call can
    // no longer disappear without leaving a mark on the round.
    let orphanRescues = 0;
    let orphanLost = 0;
    // Salvaged calls wait here until the stream tail's emit loop, so they take
    // their block indices after the response blocks are finalised — the same
    // order the bare-JSON rescue's calls take.
    const orphanCalls = [];
    // Text that carried an orphan closing marker, kept verbatim (the JSON and
    // the marker together) while only the token was hidden from the stream.
    // The salvage pass at the tail reads this instead of the already-filtered
    // prose: adjacency survives here, and the prose itself has long been
    // published, so the pass only extracts calls (never re-prints text).
    let orphanMarkerText = [];
    let orphanNoteEmitted = false;
    let malformedBlock = false; // a call-shaped marker block that parsed to nothing
    let telemetrySuffix = "";
    // Set once the image section below runs (before any `record` can fire);
    // an empty string stays empty, so a turn without dropped images is
    // invisible on the doctor line.
    let imageNote = "";
    // A turn that dies mid-flight leaves the CLI conversation half-run. What the
    // NEXT call may do with it depends on what the backend already did before
    // the break, so the mapping is not simply dropped any more: it becomes a
    // dirty marker that carries that evidence (lib/conversation.mjs `planDirty`
    // reads it back to pick resume / continue / fresh).
    //   sideEffects       — a tool reached execution, so replaying the
    //                       transcript would run it twice.
    //   partialCommitted  — assistant text was already handed to the backend,
    //                       so a fresh render would duplicate it.
    //   backendSessionAlive — the conversation id is still addressable.
    const markDirty = (cause) => {
      // `drop` is the explicit "nothing durable happened, and this conversation
      // is not worth continuing" case (an empty round). Writing a dirty marker
      // instead would make the next call plan `continue` into the very history
      // that produced the failure — measured as three identical retries on one
      // step. Deleting sends the retry to a fresh conversation.
      if (cause === "drop") {
        if (streamStarted && key && index && !requestPurpose && sameAccountAsPlan()) index.forget(key);
        return;
      }
      // A cutover already decided this conversation is untrusted and will be
      // forgotten at the clean finish; writing a dirty marker here would point
      // the next round's `planDirty` straight back at it.
      if (driftCutover) return;
      if (!(streamStarted && key && index && !requestPurpose && sameAccountAsPlan())) return;
      const liveConversationId = conversationId || conversationIdParam || "";
      if (!liveConversationId) {
        // Nothing on the backend to address: a marker without an id can never
        // be resumed, so the mapping goes for good (the old behavior).
        index.forget(key);
        return;
      }
      index.set(key, {
        key,
        conversationId: liveConversationId,
        sentCount: messages.length,
        boundaryHash: boundaryHash(messages, messages.length),
        catalogHash,
        ok: false,
        sideEffects: emittedToolBlocks > 0 ? "tool" : "none",
        backendSessionAlive: true,
        partialCommitted: emittedChars.text + emittedChars.reasoning > 0,
        dirtyCause: cause,
        at: Date.now(),
      });
    };
    const finishError = function* (error, code, extra) {
      // Step A, the retry gate: a retryable code may only be reported while
      // this attempt has NOT handed a tool to the host (see
      // `gateRetryableCode`). It runs before anything reads `code`, so the
      // outcome bucket, the doctor line and the finish payload all see the
      // same value; `error.code` is rewritten too, because `errorFinish`
      // prefers the error's own known code over the caller's argument.
      const declaredCode =
        typeof error?.code === "string" && KNOWN_FAILURE_CODES.has(error.code) ? error.code : code;
      const retryGate = gateRetryableCode(declaredCode, ledger, {
        // `error.replaySafe` is the bridge asserting "nothing user-visible was
        // produced this round" (see `gateRetryableCode`).
        forceReplayable: error?.replaySafe === true,
      });
      if (retryGate.blockedFrom) {
        code = retryGate.code;
        try {
          if (error && typeof error === "object") error.code = retryGate.code;
        } catch {
          // intentional: a frozen error refuses the write; `errorFinish` still
          // receives the gated code explicitly, so the payload stays correct
        }
      }
      // Three different things were all landing on "error": a real failure, a
      // stall we gave up on, and the user pressing stop. A stop is not a fault,
      // and calling it one makes the doctor read like something broke.
      // Every timeout kind now reports STREAM_CLOSED and carries a kind; the
      // check below accepts either code so a future re-emit of TIMEOUT still
      // lands in the timeout bucket instead of the error bucket.
      const timeoutKind = typeof error?.kind === "string" ? error.kind : "";
      const isTimeoutFamily =
        code === FAILURE_CODES.timeout ||
        (code === FAILURE_CODES.streamClosed && timeoutKind.length > 0) ||
        // A watchdog expiry with zero progress now reports TRANSPORT so the
        // host may retry it. It is still a timeout to the reader, so the
        // doctor must keep filing it in the timeout bucket instead of the
        // error one — the reason it looks like a wire fault is the kind.
        (code === FAILURE_CODES.transport && timeoutKind.length > 0);
      // Step ⑤: a backend-retry budget exhaustion is an automatic abort of the
      // same family (nothing the caller did wrong), but it is NOT a timeout and
      // must never borrow a timeout kind — its own flag keeps the two apart in
      // both the bucket and the doctor detail.
      const backendExhaustedHere = error?.backendRetryExhausted === true;
      const outcome = options.signal?.aborted ? "stopped" : isTimeoutFamily || backendExhaustedHere ? "timeout" : "error";
      // The ledger is the whole recovery argument, so it is frozen into the
      // report at THIS instant: a later frame cannot make a turn that ran a
      // tool look replayable after the fact.
      const attemptLedger = freezeLedger(ledger);
      record(
        outcome,
        `${error?.message ? String(error.message) : String(error)}${
          backendExhaustedHere
            ? ` [kind=backendRetryExhausted frames=${frameCount} side=${attemptLedger.sideEffects}`
              + ` partial=${attemptLedger.partialChars} bytes=${sawAnyData ? "yes" : "no"}]`
            : ""
        }${
          timeoutKind
            ? ` [kind=${timeoutKind} frames=${frameCount} semantic=${attemptLedger.semanticFrames}`
              + ` side=${attemptLedger.sideEffects} partial=${attemptLedger.partialChars}`
              + ` bytes=${sawAnyData ? "yes" : "no"}`
              // Which window fired, and how long it had been quiet before it
              // did. Without these the doctor line can only say timeout, and
              // the same word covers a 5-minute dead handshake and a
              // 30-minute heartbeat-only zombie; the reader has to guess from
              // config which one they are looking at. Local numbers only --
              // nothing here reaches the transcript, so the wait stays free of
              // tokens.
              + (Number.isFinite(error?.windowMs) ? ` win=${error.windowMs}` : "")
              + (Number.isFinite(error?.lastByteElapsedMs)
                ? ` sinceByte=${error.lastByteElapsedMs}`
                : "")
              + (Number.isFinite(error?.lastSemanticElapsedMs)
                ? ` sinceSemantic=${error.lastSemanticElapsedMs}`
                : "")
              + "]"
            : ""
        }${
          retryGate.blockedFrom
            ? ` [retryGate=${retryGate.blockedFrom}->${retryGate.code} by=${retryGate.blockedBy} side=${attemptLedger.sideEffects} shown=${attemptLedger.partialChars}]`
            : ""
        }${telemetrySuffix}${imageNote}${continuityTagLine}${contextTagLine}`,
        [
          ...(rawRescues > 0 ? [{ id: "raw_json", count: rawRescues }] : []),
          ...(malformedBlock ? [{ id: "malformed_block" }] : []),
        ],
      );
      // A turn that errored mid-stream left the CLI conversation half-run. The
      // mapping becomes a dirty marker instead of vanishing, so the next call
      // can resume (a tool ran) or continue (text was committed) rather than
      // replaying work the backend already did. (Pre-stream failures — with
      // streamStarted still false — never started a conversation, so the
      // mapping stands untouched; an auxiliary request owns its own CLI
      // conversation and cannot dirty the live thread's mapping.)
      markDirty(extra?.dropMapping ? "drop" : "error");
      // `dropMapping` is an instruction to the mapping bookkeeping, not a fact
      // about the failure — keep it off the host-facing payload.
      const { dropMapping: dropMappingFlag, ...finishExtra } =
        extra && typeof extra === "object" ? extra : {};
      // The ledger rides on the failure (and on the error object, for callers
      // that only hold the error) so the host's four-way decision sees facts
      // rather than a code string it has to guess from.
      const carry = withLedger(error, attemptLedger);
      yield errorFinish(carry, code, {
        ...(retryGate.blockedFrom
          ? { retryGate: { from: retryGate.blockedFrom, to: retryGate.code, by: retryGate.blockedBy } }
          : {}),
        ...(timeoutKind ? { kind: timeoutKind } : {}),
        ...(backendExhaustedHere ? { kind: "backendRetryExhausted" } : {}),
        ledger: attemptLedger,
        // Facts a thrower attached for the finish payload only (the retry
        // budget, the abort source). They stay OFF the error's own `kind` so
        // they cannot be mistaken for a timeout classification.
        ...(error?.failureExtra && typeof error.failureExtra === "object" ? error.failureExtra : {}),
        ...finishExtra,
      });
    };

    const abort = new AbortController();
    // CatPaw keeps running server-side after we drop the SSE stream, so a stop
    // has to reach the CLI too — otherwise the turn keeps burning quota in the
    // background.
    let stopped = false;
    // Whether agent.start actually started streaming. A stop BEFORE that left
    // the stored conversation untouched (the mapping may stand); a stop in
    // the middle of a turn left it half-run (the mapping must go, so the
    // next call starts clean instead of continuing a half-run).
    let streamStarted = false;
    const stopBackend = () => {
      const targetConversationId = conversationId || conversationIdParam;
      if (stopped || !targetConversationId) return;
      stopped = true;
      void this.server.request("agent.stop", { conversationId: targetConversationId }).catch(() => {});
    };
    const relay = () => {
      // Record here rather than after the read loop: when the harness cancels it
      // may close this generator instead of pulling another chunk, and then the
      // code after the loop never runs — the stop would leave no trace at all.
      record("stopped", "用户中止");
      // A stop is not a failure, but the turn is just as half-run: whatever the
      // backend already produced stays in the conversation, so the same dirty
      // marker records it (an auxiliary request keeps its own conversation and
      // never touches the live thread's mapping).
      markDirty("stopped");
      abort.abort(options.signal?.reason ?? new Error("aborted"));
      stopBackend();
    };

    // Drift cutover. The CLI runs an agent loop of its own, and its tool
    // registry is empty by design (`exposedNativeTools` is opt-in). A structured
    // call it resolves from the model's output can therefore only fail: it
    // validates the call, appends `Tool "…" not found. Available tools: .` to
    // its conversation, and re-prompts the model — which reads its own failure
    // as "the tool is broken" and keeps retrying until the turn budget dies.
    // That fake record, not the call itself, is what poisons the long blank
    // turns.
    //
    // So the turn ends on OUR side once such a call exists. Everything captured
    // so far was real and is still handed to the host; the only thing skipped is
    // the CLI's reaction. The trigger point matters:
    //   - the first structured-call frame lands ~1.1 s before the validation
    //     error, but it also arrives while the arguments are still streaming —
    //     cutting there would hand the host a half-written command;
    //   - `model_end` carries the final arguments and still precedes the
    //     validator by 340–600 ms, which is enough for the stop round-trip.
    // Hence: record candidates while streaming, cut over at `model_end`, and
    // keep `tool_validation_error` as the late backstop.
    const exposedNative = new Set(
      Array.isArray(settings.exposedNativeTools) ? settings.exposedNativeTools : [],
    );
    let driftCutover = null;
    const driftCandidates = [];
    // The SSE chunk currently being walked, so a cutover can still find the
    // conversation id in the part of the chunk that has not been rendered yet
    // (`reader.cancel()` below means no later frame will be processed).
    let activeChunkLines = null;
    const callToolName = (call) => {
      if (!call || typeof call !== "object") return "";
      if (typeof call.toolName === "string" && call.toolName) return call.toolName;
      if (typeof call.name === "string" && call.name) return call.name;
      return "";
    };
    const noteDriftCandidates = (calls) => {
      // An auxiliary request (title/summary) must not end a turn on its own,
      // and its signals must not leak into the next real round.
      if (requestPurpose) return;
      // When the user manages their own native surface (`excludeNativeTools`
      // as an array or `false`), the CLI really can run some of its tools and
      // "drift" is not ours to judge.
      if (!settings.excludeAllNative) return;
      for (const call of Array.isArray(calls) ? calls : []) {
        const name = callToolName(call);
        // Prose that merely parses like a call is filtered the same way the
        // live path filters it; otherwise one odd sentence ends a turn.
        if (!name || !isPlausibleToolName(name)) continue;
        // The relay shell has its own unwrapping path (`settleRelayShellCalls`)
        // and the allow-list is an explicit user opt-in: neither is drift.
        if (exposedNative.has(name) || isRelayShellToolName(name)) continue;
        if (!driftCandidates.includes(name)) {
          driftCandidates.push(name);
          // A decision already taken must still learn about candidates that only
          // the authoritative `model_end` list revealed — doctor and the next
          // round's correction both read this list.
          if (driftCutover && !driftCutover.names.includes(name) && driftCutover.names.length < 8) {
            driftCutover.names.push(name);
          }
        }
      }
    };
    // Decision and execution are separate: `model_end` decides (so the call
    // settlement below can see it), while the socket is only dropped after the
    // captured calls have been finalised.
    const decideDriftCutover = () => {
      if (driftCutover || driftCandidates.length === 0) return;
      driftCutover = { names: driftCandidates.slice(0, 8), late: false };
      // The decision is final here, so the mapping goes immediately: there are
      // several `yield*` suspension points between this and `executeCutover`,
      // and an abort at any of them would otherwise leave a clean marker
      // pointing at the abandoned session.
      if (key && index && !requestPurpose && sameAccountAsPlan()) index.forget(key);
    };
    const executeCutover = () => {
      if (!driftCutover) return;
      // Drop the tail buffer too. Frames that arrived after `model_end` were
      // queued rather than rendered, and the stream tail replays them — without
      // this they would still reach the host after the turn was cut.
      postEndWindow = false;
      postEndFrames.length = 0;
      if (key && index && !requestPurpose && sameAccountAsPlan()) index.forget(key);
      // A first round may not have reported its conversation id yet. Look in
      // the un-rendered remainder of this chunk before giving up on stopping
      // the backend — after `cancel()` nothing else will be read.
      if (!(conversationId || conversationIdParam) && Array.isArray(activeChunkLines)) {
        // Parsed properly rather than regex-matched, so a `conversationId` that
        // merely appears inside some other frame's text cannot stop the wrong
        // backend.
        for (const line of activeChunkLines) {
          const trimmed = String(line ?? "").trim();
          if (!trimmed.startsWith("data:")) continue;
          let parsed;
          try {
            parsed = JSON.parse(trimmed.slice(5).trim());
          } catch {
            continue;
          }
          const data = parsed?.event?.data ?? parsed?.data ?? parsed;
          const id = data?.conversationId;
          if (typeof id === "string" && id) {
            conversationId = id;
            break;
          }
        }
      }
      stopBackend();
      void reader.cancel().catch(() => {});
    };
    const cutoverOnForeignCalls = (names, late = false) => {
      const list = (Array.isArray(names) ? names : []).filter((name) => typeof name === "string");
      if (driftCutover || list.length === 0) return;
      driftCutover = { names: list.slice(0, 8), late: Boolean(late) };
      executeCutover();
    };
    if (options.signal?.aborted) relay();
    else options.signal?.addEventListener("abort", relay, { once: true });

    // ---------------------------------------------------------------------
    // The watchdog. Each layer measures SILENCE, never duration:
    // a stream that keeps producing progress is never cut, however long it
    // takes. The clock that used to accumulate total elapsed time (600s) is
    // gone — it killed turns that were visibly working, and the only model of
    // "too long" that survives is the hard cap (6h by default), which exists to stop a
    // runaway rather than to bound a slow answer.
    // ---------------------------------------------------------------------
    // A local correlation id for THIS attempt. The stream seam hands back no
    // backend request id, and a timeout report with no way to line it up
    // against the surrounding log output is hard to read after the fact.
    const requestId = `catpaw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const watchdog = {
      // Two clocks per layer: which timer is armed, and when it was last
      // (re-)armed, so the hot path can re-arm at 1s granularity — see the
      // note on ARM_GRANULARITY_MS below.
      timers: { firstByte: undefined, byteIdle: undefined, semanticIdle: undefined, hardCap: undefined },
      armedAt: { byteIdle: 0, semanticIdle: 0 },
      // The window each layer was actually armed with, so the report can say
      // WHICH number fired rather than leaving the reader to guess from config.
      armedWindow: {},
      // Progress stamps for the timeout report. `startedAt` is the moment the
      // watchdog was built; the two "last" stamps are what turn "it timed out"
      // into "it timed out N ms after the last byte / the last real frame".
      startedAt: Date.now(),
      lastByteAt: 0,
      lastSemanticAt: 0,
      bytes: 0,
      byteEvents: 0,
    };
    // One watchdog, one verdict: whichever layer fires first claims the round.
    let timedOut = false;
    // H2: lazy re-arm. Re-arming on EVERY frame costs a clearTimeout +
    // setTimeout pair (measured 2-6µs/frame) on the hot path, so each layer
    // re-arms at 1-second granularity instead. The armed timer still anchors on
    // the LAST ACTUAL re-arm: a hang now fires at most ~1s EARLIER than the old
    // per-frame semantics (the last re-arm sits within a second of the last
    // progress frame), never later — and the granularity is CLAMPED to the
    // window itself: with a small window (< 1000ms, e.g. a 500ms test setting)
    // a 1s anchor lag would fire the watchdog while frames are still flowing;
    // capping the lag at the window keeps the deadline ≥ lastFrame, so a
    // healthy stream never triggers early at any setting.
    const armGranularity = (windowMs) => Math.min(1000, windowMs);
    // Step ⑥: the four windows are read from the grouped `timeout.*` settings.
    // The flat pre-1.19 keys (`firstByteTimeoutMs` / `byteIdleTimeoutMs` / …)
    // stay valid as fallbacks — config.mjs still resolves and emits them — so
    // an older config or a test that mounts the adapter with flat keys behaves
    // exactly as before.
    const timeoutWindows = settings.timeout ?? {
      firstByteMs: settings.firstByteTimeoutMs,
      thinkingFirstByteMs: settings.firstByteThinkingTimeoutMs,
      byteIdleMs: settings.byteIdleTimeoutMs,
      semanticIdleMs: settings.semanticIdleTimeoutMs,
      hardCapMs: settings.hardCapTimeoutMs,
    };
    const ARM_GRANULARITY_MS = armGranularity(timeoutWindows.byteIdleMs);
    const SEMANTIC_ARM_GRANULARITY_MS = armGranularity(timeoutWindows.semanticIdleMs);

    // The single exit for all four layers. The kind is computed HERE, from the
    // counters as they stand at the moment of the verdict, and attached to the
    // failure it produces — not read back from a shared field later.
    const fireTimeout = (layer) => {
      if (timedOut) return;
      timedOut = true;
      for (const timer of Object.values(watchdog.timers)) clearTimeout(timer);
      const kind = timeoutKindNow(layer);
      const report = TIMEOUT_REPORT[kind];
      const attemptLedger = freezeLedger(ledger);
      // Stage + stamps: the two questions a timeout report has to answer are
      // "which phase was it in" and "how long since the last sign of life".
      // Without them every kill looks the same and the triage is guesswork:
      // `connect` means the backend never picked the request up, `idle` means
      // it did and then went quiet, `hard` means the ceiling fired.
      const flaggedAt = Date.now();
      // Step B: THREE stages, one per question the report has to answer.
      // `connect` — the backend never picked the request up; `idle` — it did,
      // then went quiet (the byte and semantic layers); `hard` — the runaway
      // ceiling. The old `streaming` value covered both the healthy stream and
      // the silence after it, so every idle kill read as "it was streaming"
      // and a stalled turn was indistinguishable from a productive one.
      const stage =
        layer === WATCHDOG_LAYERS.hardCap ? "hard" : sawAnyData ? "idle" : "connect";
      // A stage-specific tag on top of the shared `code`. The host only sees
      // `code` (the whole timeout family is non-retryable), so this is for
      // humans reading the detail: it names WHICH layer and which first-byte
      //档 fired, which is the one thing the old report could not tell apart.
      const stageCode =
        layer === WATCHDOG_LAYERS.hardCap
          ? "TIMEOUT_HARD_CAP"
          : layer === WATCHDOG_LAYERS.byteIdle
            ? "TIMEOUT_BYTE_IDLE"
            : layer === WATCHDOG_LAYERS.semanticIdle
              ? "TIMEOUT_SEMANTIC_IDLE"
              : explicitlyNonThinking
                ? "TIMEOUT_FIRST_BYTE"
                : "TIMEOUT_THINKING_FIRST_BYTE";
      const lastByteElapsedMs = watchdog.lastByteAt > 0 ? flaggedAt - watchdog.lastByteAt : null;
      const lastSemanticElapsedMs =
        watchdog.lastSemanticAt > 0 ? flaggedAt - watchdog.lastSemanticAt : null;
      // The same facts ALSO ride in `failureExtra`, which `errorFinish` merges
      // into the finish payload. `failure()`'s own properties stay on the Error
      // (in-process callers and tests read them), but only `failureExtra` reaches
      // the host — and a timeout report nobody can read afterwards is a report
      // that never happens: every kill would look identical in the logs again.
      const timeoutFacts = {
        stage,
        stageCode,
        windowMs: watchdog.armedWindow[layer] ?? null,
        elapsedMs: flaggedAt - watchdog.startedAt,
        lastByteElapsedMs,
        lastSemanticElapsedMs,
        receivedBytes: watchdog.bytes,
        byteEvents: watchdog.byteEvents,
        // Keep-alives reach us as SSE comments or unmodelled frame shapes, so
        // they cannot be counted directly; anything that arrived as bytes
        // without becoming a typed frame is the closest honest estimate.
        heartbeatFrames: Math.max(0, watchdog.byteEvents - frameCount),
        frames: frameCount,
        semanticFrames: attemptLedger.semanticFrames,
        model,
        provider: typeof options.provider === "string" ? options.provider : null,
        requestId,
        sawAnyData,
      };
      // A watchdog expiry is OUR verdict, never the backend's — so it must not
      // be final. When the counters prove nothing was produced and nothing
      // ran, the honest report is a dead wire: the same shape as TRANSPORT,
      // which the host MAY retry, and a retry there is invisible (nothing was
      // printed, no tool reached the machine, so re-running duplicates
      // nothing). Only once progress exists does the verdict become
      // non-retryable, because a replay would duplicate what the user already
      // read or what already executed. The label keeps naming WHICH layer
      // fired; only the code decides who may act on it.
      const nothingHappened =
        attemptLedger.semanticFrames === 0 &&
        attemptLedger.sideEffects === SIDE_EFFECT_STATES.none;
      const emissionCode = nothingHappened ? FAILURE_CODES.transport : report.code;
      abort.abort(
        failure(report.label, emissionCode, {
          kind,
          layer,
          ...timeoutFacts,
          failureExtra: timeoutFacts,
          sideEffects: attemptLedger.sideEffects,
          partialChars: attemptLedger.partialChars,
          sawAnyData,
          ledger: attemptLedger,
        }),
      );
      stopBackend();
    };

    /**
     * (Re-)arm one layer, rate-limited to its granularity.
     *
     * A window of 0 (or less) disables the layer rather than firing at once:
     * every window here is a silence threshold, and "no silence tolerated"
     * would mean "abort on the first idle tick", which is never what a caller
     * means by 0.
     */
    const armLayer = (layer, windowMs, granularityMs) => {
      if (timedOut || !(windowMs > 0)) return;
      const now = Date.now();
      if (now - (watchdog.armedAt[layer] ?? 0) < granularityMs) return;
      watchdog.armedAt[layer] = now;
      watchdog.armedWindow[layer] = windowMs;
      clearTimeout(watchdog.timers[layer]);
      watchdog.timers[layer] = setTimeout(() => fireTimeout(layer), windowMs);
    };

    /**
     * A byte arrived (any chunk: real frame, keep-alive, lifecycle event).
     *
     * Bytes prove the CONNECTION, nothing more — which is exactly why the
     * first-byte layer is disarmed here and only here, and why the semantic
     * layer is deliberately NOT touched: a backend that streams keep-alives
     * forever has a healthy socket and a dead task.
     *
     * `byteCount` only feeds the timeout report; the layer logic is indifferent
     * to HOW MUCH arrived, just to whether anything did. `wireChunk` separates
     * an actual read off the socket from a typed-frame re-arm of the same
     * window, so the report's byte counters never double-count one chunk.
     */
    const onBytes = (byteCount = 0, wireChunk = true) => {
      if (timedOut) return;
      if (wireChunk) {
        watchdog.byteEvents += 1;
        if (byteCount > 0) watchdog.bytes += byteCount;
      }
      watchdog.lastByteAt = Date.now();
      if (!sawAnyData) {
        sawAnyData = true;
        clearTimeout(watchdog.timers.firstByte);
      }
      armLayer("byteIdle", timeoutWindows.byteIdleMs, ARM_GRANULARITY_MS);
    };

    /** A frame that proves the TASK progressed (see SEMANTIC_FRAME_TYPES). */
    const onSemanticProgress = () => {
      watchdog.lastSemanticAt = Date.now();
      armLayer("semanticIdle", timeoutWindows.semanticIdleMs, SEMANTIC_ARM_GRANULARITY_MS);
    };

    // first-byte: the layer that answers "did the backend even pick this up".
    // A reasoning model legitimately takes minutes to emit its first token, so
    // a thinking turn gets the longer window; the first byte of ANY shape
    // (a keep-alive counts — it does prove the connection) disarms it.
    //
    // The selection is deliberately the INVERSE of the old test: the long
    // window is the default, and the short one has to be earned by evidence
    // that thinking is off. `modelParams` carries no `thinking` key at all when
    // the model has no such parameter, an absent reasoning effort is equally
    // unknown, and a provider-side default of "thinking on" is invisible from
    // here — reading any of those as "not thinking" is how a deep-CoT request
    // ends up on the short window and gets killed mid-thought.
    const explicitlyNonThinking =
      modelParams.thinking?.enabled === false || String(options.reasoningEffort ?? "") === "off";
    const firstByteWindow = explicitlyNonThinking
      ? timeoutWindows.firstByteMs
      : timeoutWindows.thinkingFirstByteMs;
    if (firstByteWindow > 0) {
      watchdog.armedWindow[WATCHDOG_LAYERS.firstByte] = firstByteWindow;
      watchdog.timers.firstByte = setTimeout(() => fireTimeout(WATCHDOG_LAYERS.firstByte), firstByteWindow);
    }
    // semantic-idle is armed HERE, before the first byte: a stream that only
    // ever emits keep-alives must be caught by the same window a silent
    // one is. Armed later (on the first semantic frame) the ping-only zombie
    // would be immortal — byte-idle keeps being re-armed, so nothing fires.
    armLayer("semanticIdle", timeoutWindows.semanticIdleMs, 0);
    // hard-cap: armed once, never re-armed by construction (no call site).
    if (timeoutWindows.hardCapMs > 0) {
      watchdog.armedWindow[WATCHDOG_LAYERS.hardCap] = timeoutWindows.hardCapMs;
      watchdog.timers.hardCap = setTimeout(() => fireTimeout(WATCHDOG_LAYERS.hardCap), timeoutWindows.hardCapMs);
    }
    // byte-idle is NOT armed yet: before the first byte it would fire early in
    // and report `stall` for what is really a dead gateway, and `silence` is
    // the honest record. `onBytes` arms it.

    // Step C: the LOCAL clock. Nothing here becomes a chunk — the protocol has
    // no status/meta frame (PROTOCOL.md), and the one shape that would reach the
    // user today is a blockquote in the body, which the next turn feeds straight
    // back to the model. So the tick writes only where a waiting operator can
    // read it without paying for it: the debug log, plus the numbers the finish
    // report already carries. What it buys is the thing a silent turn cannot
    // otherwise prove — that the wait is progress, not a corpse.
    const progressIntervalMs = Number(settings.visibility?.progressIntervalMs ?? settings.visibilityProgressIntervalMs ?? 10000);
    const visibility = {
      ticks: 0,
      startedAt: watchdog.startedAt,
      elapsedMs: 0,
      lastEventAgoMs: null,
      lastTickAt: 0,
    };
    const progressTimer =
      progressIntervalMs > 0
        ? setInterval(() => {
            const now = Date.now();
            const lastEventAt = Math.max(watchdog.lastByteAt, watchdog.lastSemanticAt);
            visibility.ticks += 1;
            visibility.lastTickAt = now;
            visibility.elapsedMs = now - visibility.startedAt;
            visibility.lastEventAgoMs = lastEventAt > 0 ? now - lastEventAt : null;
            // One line per interval, debug only: an unconditional log would be
            // noise for every turn, and this is diagnostics, not telemetry.
            debugLog(
              settings.debug,
              `[visibility] tick=${visibility.ticks} elapsed=${visibility.elapsedMs}ms` +
                ` lastEventAgo=${visibility.lastEventAgoMs ?? "none"} bytes=${watchdog.bytes}` +
                ` semanticFrames=${ledger.semanticFrames} side=${ledger.sideEffects}`,
            );
          }, progressIntervalMs)
        : null;
    // A live tick must never be the reason the process refuses to exit.
    progressTimer?.unref?.();

    let acquired = false;
    let released = false;
    const cleanup = () => {
      if (progressTimer) clearInterval(progressTimer);
      for (const timer of Object.values(watchdog.timers)) clearTimeout(timer);
      // `clearTimeout` only cancels a timer that has not fired yet: a callback
      // already dispatched into the event queue still runs. Closing the round
      // claims the verdict slot here too, so a late fire cannot abort a turn
      // that already finished nor append a second `timeout` line for it.
      timedOut = true;
      options.signal?.removeEventListener("abort", relay);
      if (acquired && !released) {
        released = true;
        this.server.end();
      }
    };

    // ---------------------------------------------------------------------
    // 本地确定性快速通道（执行点）。放在看门狗/定时器建好之后、acquire() 与
    // 任何后端请求之前：命中就合成 tool-call 块并结束，CLI 完全看不到这一轮。
    // cleanup() 负责停表并摘掉 abort 转发；连续性按“漂移截断”处理——只 forget
    // 映射，不写 index.set、不推进 baseline（本地工具结果由宿主回灌，下一轮
    // 全量重渲染）。仍走 record(...)，让 doctor 的「上一次调用」有这一笔。
    // ---------------------------------------------------------------------
    if (localFastPathCalls && localFastPathCalls.length > 0 && !options.signal?.aborted) {
      cleanup();
      if (key && index && !requestPurpose && sameAccountAsPlan()) index.forget(key);
      let fastBlockIndex = 0;
      for (const call of localFastPathCalls) {
        const id = `catpaw-call-${randomUUID()}`;
        const argsText = JSON.stringify(call.arguments ?? {});
        yield { type: "block-start", index: fastBlockIndex, blockType: "tool-call" };
        yield { type: "tool-call-delta", index: fastBlockIndex, id, name: call.name, argumentsDelta: argsText };
        yield {
          type: "block-end",
          index: fastBlockIndex,
          block: { type: "tool-call", id, name: call.name, arguments: argsText },
        };
        fastBlockIndex += 1;
      }
      // 快速通道没有联系后端：delta 计划会在这里留下一个 plan.conversationId，
      // 但这一轮 CLI 根本没见过它。清掉，让 doctor 的「上一次调用」如实省略。
      conversationIdParam = undefined;
      record(
        "tool-calls",
        `本地快速通道 ${localFastPathCalls.length} 个工具调用（reason=local-fast-path）` +
          (nameRemaps > 0 ? ` · 工具名归一 ×${nameRemaps}` : ""),
      );
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }

    // The images this turn must forward to the CLI. DSH hands the bridge its
    // image blocks on a vision route; the CLI's `agent.start` accepts them as
    // `image_url` entries (data: URLs, detail "auto"). Only forward what the
    // CLI's stored conversation does not already hold: a fresh turn carries
    // every message's images, a delta only the new suffix — the older ones
    // live in the CLI's stored conversation and re-sending them would double
    // them. An `offloaded` block is already a text handle the host wrote into
    // the prompt; re-sending it would burn image tokens for nothing. A read
    // failure (no store, a thrown readImage, empty data) skips the image
    // silently: the `[image: …]` handle in the prompt still tells the model
    // what it is, and a broken block would break the whole turn.
    const imageStore = this.ctx?.get?.("attachments");
    // Any continuation (delta / resume / continue) already holds the prefix's
    // images in the CLI conversation; only a fresh render re-sends them all.
    const imageRange = Number.isSafeInteger(plan.fromIndex) ? messages.slice(plan.fromIndex) : messages;
    // Collect the forwardable attachments first: the per-image byte share and
    // the projection side both depend on HOW MANY share this round's body.
    const imageAttachments = [];
    for (const message of imageRange) {
      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const block of blocks) {
        if (!block || block.type !== "image" || block.offloaded) continue;
        const attachment = block.attachment;
        if (!attachment || typeof attachment !== "object") continue;
        imageAttachments.push(attachment);
      }
    }
    // A store that cannot read is "no image support", not a failed read: only the
    // latter is worth reporting on the doctor line.
    const canReadImages = Boolean(imageStore?.readImage || imageStore?.readImageRequest);
    const imageBlocks = [];
    const droppedImages = []; // { name, bytes?, reason } → `imageNote` on the doctor line
    if (imageAttachments.length > 0) {
      const promptBytes = prompt ? new TextEncoder().encode(prompt).length : 0;
      // Base64 inflates 4/3: budget in ENCODED characters, ask the store for
      // 3/4 of the share. Bigger prompt or more images → smaller per-image
      // share; the sum still leaves the round body under GATEWAY_BODY_CAP.
      const encodedBudget = Math.max(
        0,
        GATEWAY_BODY_CAP - promptBytes - BODY_FIXED_OVERHEAD - imageAttachments.length * DATA_URL_PREFIX_LEN,
      );
      const perImageMaxBytes = Math.max(
        IMAGE_MIN_MAX_BYTES,
        Math.floor((encodedBudget / imageAttachments.length) * (3 / 4)),
      );
      // More images share one body: the long-edge target drops with their
      // count so the store's quality ladder has room to fit each into its
      // byte share.
      const side = Math.max(
        512,
        Math.min(IMAGE_SIDE, Math.round(IMAGE_SIDE / Math.sqrt(imageAttachments.length))),
      );
      const imageTarget = { width: side, height: side, maxBytes: perImageMaxBytes };
      for (const attachment of imageAttachments) {
        const name = attachment.name ?? attachment.attachmentId ?? "image";
        // Prefer a bounded, whitelisted projection: readImageRequest resizes
        // to `imageTarget` and transcodes (e.g. webp→jpeg) to a MIME the CLI
        // takes. The base attachment store rejects it, so fall back to the
        // raw normalized bytes (still guarded by the same per-image budget).
        let img = null;
        try {
          const projected = await imageStore?.readImageRequest?.(attachment, imageTarget, options.signal);
          if (projected?.data) img = projected;
        } catch {
          // intentional: a failed projection falls back to the raw bytes read below
          // fall through: a throwing read/projection is recorded below
        }
        if (!img) {
          try {
            const raw = await imageStore?.readImage?.(attachment, options.signal);
            if (raw?.data) img = { data: raw.data, mediaType: attachment.mediaType };
        } catch {
          // intentional: a failed raw read is recorded as read-failed just below
          // fall through: a throwing read/projection is recorded below
        }
        }
        const mediaType = img?.mediaType || attachment.mediaType || "image/png";
        if (!img?.data || img.data.length === 0) {
          // A broken read is not a silent skip: it lands in `droppedImages`
          // so the doctor line says the image was lost, not merely oversized.
          if (canReadImages) droppedImages.push({ name, reason: "read-failed" });
          continue; // broken read: the caption stands
        }
        if (img.data.length > perImageMaxBytes) {
          // The projection ladder came up short (or the raw fallback has no
          // projection at all on an old host): shipping it would 413 the
          // whole round, so drop to the `[image: …]` caption instead.
          droppedImages.push({ name, bytes: img.data.length, reason: "oversize" });
          continue;
        }
        if (!CLI_IMAGE_MIME.has(mediaType)) {
          // A MIME the store kept but the CLI's backend rejects (e.g. an
          // alpha webp that stayed webp): drop to the caption.
          droppedImages.push({ name, reason: "mime" });
          continue;
        }
        imageBlocks.push({
          type: "image_url",
          imageUrl: {
            url: `data:${mediaType};base64,${Buffer.from(img.data).toString("base64")}`,
            detail: "auto",
          },
        });
      }
      const humanBytes = (n) =>
        n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.ceil(n / 1024))}KB`;
      if (droppedImages.length > 0) {
        const whyReasons = new Set(droppedImages.map((d) => d.reason));
        const why =
          whyReasons.size > 1
            ? "超出上限或读取失败"
            : whyReasons.has("mime")
              ? "MIME 不可转码"
              : whyReasons.has("read-failed")
                ? "附件读取失败"
                : "超网关 1MiB 请求上限";
        const named = droppedImages
          .slice(0, 3)
          .map((d) => `${d.name}${d.bytes ? `（${humanBytes(d.bytes)}）` : ""}`)
          .join("、");
        imageNote = ` · 图像未转发（${why}）：${named}${droppedImages.length > 3 ? "…" : ""}`;
      }
    }

    // Tell the model which images did NOT make it, so "look at the picture"
    // answers don't pretend to see one: the `[image: …]` captions in the
    // prompt name the files, this names the gap. (The bytes are tiny; the
    // 2 KiB body overhead above already covers it.)
    const whyTextReasons = new Set(droppedImages.map((d) => d.reason));
    const whyText =
      whyTextReasons.size > 1
        ? "体积超限、格式不受支持或读取失败"
        : whyTextReasons.has("mime")
          ? "格式不受支持"
          : whyTextReasons.has("read-failed")
            ? "附件读取失败"
            : "体积超出网关 1MiB 请求上限";
    const dropNote =
      droppedImages.length > 0
        ? `\n（本轮 ${droppedImages.length} 张图片因${whyText}未随轮转发，只能看到 [image: …] 文件名句柄。）`
        : "";
    let response;
    try {
      await this.server.acquire(abort.signal);
      acquired = true;
      // Fail closed rather than replanning after a restart: the rendered delta
      // and conversationId above belong to the account captured at plan time.
      if (!sameAccountAsPlan()) {
        throw failure("CatPaw 登录账号已变更，请重试", FAILURE_CODES.transport);
      }
      response = await this.server.request(
        "agent.start",
        {
          content: [{ type: "text", text: prompt + dropNote }, ...imageBlocks],
          directory,
          permissionMode: settings.permissionMode,
          config: { model: modelValue },
          ...(hasModelParams ? { dynamicContext: { requestContext: { modelParams } } } : {}),
          // A delta turn continues the CLI conversation this DSH session
          // already started; a fresh turn opens one (the id comes back on
          // the frames, and the mapping is written after the call succeeds).
          ...(conversationIdParam ? { conversationId: conversationIdParam } : {}),
        },
        { stream: true, signal: abort.signal },
      );
    } catch (error) {
      cleanup();
      if (options.signal?.aborted) return;
      // A refusal to connect is worth another attempt; a bad response is not.
      // Neither case started the CLI conversation, so a stored mapping for
      // this key is untouched and stays valid for the next call.
      // A watchdog can fire during the handshake too. Keep the whole timeout
      // family verbatim: collapsing STREAM_CLOSED into TRANSPORT here would
      // hand the host a retryable code for a turn we just decided must NOT be
      // replayed.
      const code =
        error?.code === FAILURE_CODES.timeout || error?.code === FAILURE_CODES.streamClosed
          ? error.code
          : FAILURE_CODES.transport;
      yield* finishError(error, code);
      return;
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      cleanup();
      const auth = response.status === 401 || response.status === 403 ? "（登录态可能已失效，运行 catpaw_login 重新扫码）" : "";
      // 401 / 403 are auth faults the host recognises by its own LlmError codes
      // (`AUTH` / `ACCOUNT_TOKEN_INVALID`), which sit outside the retry table —
      // retrying a bad credential just burns two attempts. (The adapter's own
      // `FAILURE_CODES` are left untouched; these are host-side codes.)
      const code =
        response.status === 429
          ? FAILURE_CODES.rateLimit
          : response.status >= 500
            ? FAILURE_CODES.server
            : response.status === 401
              ? "AUTH"
              : response.status === 403
                ? "ACCOUNT_TOKEN_INVALID"
                : FAILURE_CODES.permanent;
      // A 429 (or a gateway-side 5xx) may name its own wait. The host's retry
      // loop already reads `providerRetryAfterMs` off the failure and takes it
      // as the floor of its own backoff, so carrying it here is the whole fix:
      // the server knows more about its own drain than our jitter curve does.
      // Absent or unparseable means "no hint" rather than "wait 0".
      const retryAfterMs =
        response.status === 429 || response.status >= 500
          ? parseRetryAfterMs(response.headers?.get?.("retry-after"))
          : 0;
      const retryHint = retryAfterMs > 0 ? { providerRetryAfterMs: retryAfterMs } : undefined;
      yield* finishError(
        new Error(`CatPaw HTTP ${response.status}${auth}${detail ? `: ${detail.slice(0, 300)}` : ""}`),
        code,
        retryHint,
      );
      return;
    }

    // A 200 with a null body (an empty body, or a proxy that stripped it)
    // would make `getReader()` throw a raw TypeError out of this generator
    // and skip `cleanup()` — dangling the idle/total timers, the abort
    // listener, and the shared `server.inflight` for the process's lifetime.
    // Report it as a transport error and clean up. This runs before
    // `streamStarted` is set: the CLI did not actually stream a turn here.
    if (!response?.body) {
      cleanup();
      yield errorFinish(new Error("CatPaw HTTP 200 without a response body"), FAILURE_CODES.transport);
      return;
    }

    // From here the CLI is running this turn: a later stop or error leaves
    // the stored conversation half-run, which is exactly when the mapping
    // must not survive to the next call.
    streamStarted = true;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let nextIndex = 0;
    // `model_chunk.content` arrives as a delta (1-4 characters per frame on this
    // CLI); TextChannel also accepts cumulative snapshots, because the two
    // shapes are indistinguishable per frame and other builds stream snapshots.
    const reasoningChannel = new TextChannel();
    const textChannel = new TextChannel();
    const gate = new MarkerGate(textChannel);
    // Blocks are emitted in TRUE chronological stream order: each text
    // segment and each reasoning segment gets its own block at the moment it
    // actually occurs, interleaved with tool-call blocks as they happen —
    // think → "let me check" → call → "now check other" → call becomes
    // [reasoning][text1][call1][text2][call2]. Every block gets a stable,
    // unique index at creation (`nextIndex` is monotonic and never reused),
    // and every delta carries that index, so deltas may interleave across
    // open blocks. Each response's blocks are finalised only when the
    // response ends (model_end / turn_end / the next model_start / stream
    // end), in index (= creation = stream) order: the block-ends come out in
    // the order the blocks first appeared, and each carries its full final
    // content. The host's BlockAssembler renders strictly in first-appearance
    // index order and puts no limit on the number of text blocks per
    // response, so the chronological layout is achievable purely here. A
    // late authoritative tail (the model_end / turn_end settle text) extends
    // the response's most recent block of its kind while that block is
    // still open — settle routing never re-opens a block the host already
    // closed. Closing a response clears its block text, not the run's
    // output totals.
    // tool-call bookkeeping shared by the native (structured) and marker
    // (prose) paths: a call signature is "closed" once its block has ended,
    // so no path can emit the same call twice.
    const nativeDone = new Set();
    // Root cause 1 telemetry: calls that were dropped because the same response
    // already carries an identical one (name + key-order-independent args).
    let duplicateCallsSuppressed = 0;
    // Parse hygiene telemetry: frames whose NAME slot held prose instead of a
    // tool name (a leaked marker block) — dropped rather than executed.
    let malformedCallsSuppressed = 0;
    // P0 telemetry: MCP relay envelopes (`CallMcpTool`) whose inner call was
    // unwrapped into a real tool call, and envelopes dropped because the inner
    // name was unusable (empty, `x`, or not on offer this round).
    let relayShellUnwrapped = 0;
    let relayShellSuppressed = 0;
    // Per-response fingerprint set, `name\0canonicalArgs`, for the native path.
    // Reset at every response boundary alongside `emittedCallCards`.
    const publishedCallFingerprints = new Set();
    // The blocks of the CURRENT model response, in creation order — which
    // IS the chronological stream order: one block per text segment and per
    // reasoning segment (a segment continues only while it is the response's
    // most recently created block; any block created after it — typically a
    // tool call — ends the segment, and later prose of that kind opens the
    // next block of that kind), and one block per tool call.
    // `reasoningBlock` / `textBlock` point at the most recently created
    // block of their kind (settle routing extends one of those when it is
    // still open); `started`/`ended` track the chunk stream; a record may
    // exist without its block-start yet (created lazily, no delta arrived),
    // and finishOneBlock backfills it.
    let respBlocks = [];
    let reasoningBlock = null;
    let textBlock = null;
    let callBlocks = new Map(); // key -> live (not yet ended) record
    const deferredProse = [];

    /**
     * Open (or continue) the current response's prose block of `kind`.
     *
     * "live" routing (the default, used by streamed deltas): a piece
     * continues the response's most recently created block ONLY when that
     * block is of the SAME kind and not yet ended — the moment any other
     * block (typically a tool call) was created after it, the next piece of
     * this kind opens a fresh block. That is what makes text that arrives
     * after a tool call chronologically its own block.
     *
     * "settle" routing (the authoritative late tail from model_end /
     * turn_end / stream end): a piece continues the most recently created
     * block of that kind (`reasoningBlock` / `textBlock`) when it is still
     * open, so the tail lands back on the block it extends instead of
     * opening a fresh block after the call cards.
     *
     * Returns `{ rec, isNew }`; the caller trims the first piece only when
     * `isNew` (see `publish`). `reasoningBlock` / `textBlock` are updated on
     * both reuse and creation, so they always name the most recently
     * created block of their kind.
     */
    const ensureProseBlock = (kind, mode = "live") => {
      const mostRecent = kind === "reasoning" ? reasoningBlock : textBlock;
      const last = respBlocks[respBlocks.length - 1];
      const reuse =
        mode === "settle"
          ? mostRecent && !mostRecent.ended
            ? mostRecent
            : null
          : last && last.kind === kind && !last.ended
            ? last
            : null;
      if (reuse) {
        if (kind === "reasoning") reasoningBlock = reuse;
        else textBlock = reuse;
        return { rec: reuse, isNew: false };
      }
      const rec = { kind, index: nextIndex++, text: "", started: false, ended: false };
      respBlocks.push(rec);
      if (kind === "reasoning") reasoningBlock = rec;
      else textBlock = rec;
      return { rec, isNew: true };
    };

    /** Lazily create one tool-call block, updating id/name as frames learn more. */
    const ensureCallBlock = (key, id, name, rawName) => {
      let rec = callBlocks.get(key);
      if (rec && !rec.ended) {
        if (id) rec.id = id;
        if (name) rec.name = name;
        if (rawName) rec.rawName = rawName;
        return rec;
      }
      rec = {
        kind: "tool-call",
        key,
        id: id ?? "",
        name: name ?? "",
        // The name the model WROTE, kept beside the resolved one: a rename has
        // to carry its arguments along (root cause 3), and by block-end the
        // original spelling is otherwise gone.
        rawName: rawName ?? "",
        index: nextIndex++,
        text: "",
        started: false,
        ended: false,
      };
      callBlocks.set(key, rec);
      respBlocks.push(rec);
      return rec;
    };

    /** Emit the record's block-start once, before its first delta or end. */
    const startBlock = function* (rec) {
      if (rec.started) return;
      rec.started = true;
      yield { type: "block-start", index: rec.index, blockType: rec.kind };
    };

    /** Close one block, carrying its full final content (idempotent). */
    const finishOneBlock = function* (rec) {
      if (rec.ended) return;
      rec.ended = true;
      // A drift cut left this call's arguments unfinished; `closeNativeCall`
      // refused to repair them into something runnable. The host assembles an
      // unclosed tool-call from the streamed deltas alone, so simply skipping
      // the close is not enough — restate the slot as a text note, which the
      // assembler accepts as the final block for this index.
      if (rec.driftDrop) {
        yield { type: "block-end", index: rec.index, block: { type: "text", text: DRIFT_DROP_NOTE } };
        return;
      }
      // P0 backstop. The streaming hold (`emitNativeCallDelta`) is what keeps a
      // relay envelope from ever opening a block; if one still reaches a block —
      // a frame shape the hold does not see — turn it back into the call it
      // wraps, or refuse it. Either way the host never receives `CallMcpTool`,
      // and `startBlock` has not run yet, so the refusal leaves no dangling
      // block behind (only a text note).
      if (rec.kind === "tool-call" && isRelayShellToolName(rec.name)) {
        const envelope = parseRelayShellEnvelope(rec.text);
        const resolved = envelope ? nameResolver.resolve(envelope.toolName) : "";
        if (envelope && resolved && isPlausibleToolName(resolved) && offeredToolNames.has(resolved)) {
          rec.name = resolved;
          rec.rawName = resolved; // the arguments are already the inner tool's own
          rec.text = JSON.stringify(envelope.argumentsValue);
          relayShellUnwrapped += 1;
        } else {
          relayShellSuppressed += 1;
          yield* publish("text", RELAY_SHELL_UNAVAILABLE_NOTE);
          return;
        }
      }
      yield* startBlock(rec);
      let block;
      if (rec.kind === "tool-call") {
        // Root cause 3, native side: the name was resolved (possibly renamed)
        // frame by frame, while `arguments` stayed exactly what the model
        // wrote. When a rename happened, the argument names have to travel
        // with it or the host resolves the tool and still rejects the call
        // (`target_file` for `read`, `contents` for `write`, `query` for
        // `grep`). A call that kept its own name is passed through untouched.
        const args =
          rec.rawName && rec.rawName !== rec.name
            ? remapArgumentsJsonForAlias(rec.name, rec.text, rec.rawName)
            : rec.text;
        block = { type: "tool-call", id: rec.id ?? "", name: rec.name ?? "", arguments: args };
      } else {
        block = { type: rec.kind, text: rec.text };
      }
      yield { type: "block-end", index: rec.index, block };
      if (rec.kind === "tool-call") {
        nativeDone.add(`${rec.key ?? ""}:${rec.id ?? ""}`);
        emittedToolBlocks += 1;
        // The host is about to execute this call. Under `excludeNativeTools`
        // (the default) the CLI runs nothing, so no `tool_execution_*` frame
        // will ever arrive — if the ledger only listened to those, a turn that
        // handed the host a destructive call would still read
        // `sideEffects: none` and look replayable. `possible` is the most the
        // bridge can honestly claim (the host owns execution), and `possible`
        // already forbids a replay.
        noteHostToolBlock(ledger);
      }
    };

    /**
     * Finalise every block of the current model response in index (=
     * creation = chronological stream) order: deltas may have interleaved
     * across blocks, but the block-ends come out in the order the blocks
     * were created, and each carries its full final content. Idempotent per
     * block; a response whose model_end never arrived is finalised at the
     * next boundary instead.
     */
    const responsePublishedFingerprints = [];
    const markerResponseBoundaries = [];
    const finishResponseBlocks = function* ({ resetResponse = true } = {}) {
      // A later same-name native call may still be held. Resolve the queues
      // before closing records so suppression happens before any host-visible
      // block-start/delta, never as a late attempt to hide an executable call.
      yield* flushReadyHeldCalls({ force: true });
      // P0: relay shells settle before any block closes. They were buffered from
      // their first frame, so this is the single point where an envelope becomes
      // one real call (or one note) — never a wrapper call the host cannot run.
      yield* settleRelayShellCalls();
      for (const rec of respBlocks) yield* finishOneBlock(rec);
      respBlocks = [];
      reasoningBlock = null;
      textBlock = null;
      callBlocks = new Map();
      if (!resetResponse) return;
      for (const [start, held] of heldMarkerSpans) {
        heldMarkerSpans.delete(start);
        cardedCallStarts.add(start);
        const args = repairTruncatedJsonArgs(held.argsText);
        if (args === null) {
          malformedBlock = true;
          yield* publish("text", `（工具调用块无法解析，未执行任何调用。）`);
          continue;
        }
        const call = { name: held.name, arguments: JSON.parse(args) };
        const sig = callSig(call);
        if (responseLiveSig.has(sig)) {
          duplicateCallsSuppressed += 1;
          continue;
        }
        responseLiveSig.add(sig);
        yield* emitToolCallBlock(call);
      }
      settleMarks();
      const responseIndex = responsePublishedFingerprints.length;
      responsePublishedFingerprints.push(new Set(publishedCallFingerprints));
      markerResponseBoundaries.push({
        at: gate.mode === "tool" ? gate.remainder().length : 0,
        response: responseIndex,
      });
      emittedCallCards.length = 0; // F3: per-response record; the next response starts fresh
      publishedCallFingerprints.clear(); // root cause 1: the native dedup window is per response too
      responseLiveSig.clear();
      responseSawNativeToolCalls = false;
      liveCallCards.clear(); // live cards are per-response too: a next response's same-named call must not inherit them
      markerNamesSeen.clear();
      nativeNamesSeen.clear();
      nativeResponseKeys = [];
      nativeCallOrder.length = 0;
      heldNativeCalls.clear();
      heldNativeOrder.length = 0;
      relayShellCalls.clear(); // P0 buffers are per response, like the queues above
      relayShellNoticeShown = false;
      textChannel.beginResponse();
      reasoningChannel.beginResponse();
    };
    let errorMessage = null;
    // The object, not just its text: it carries the failure code the harness's
    // retry policy reads, and rebuilding an Error from the message lost it.
    let errorCause = null;
    let agentEndReason = null;
    let sawAgentEnd = false;
    // What the backend spent and how much it thought: token stats ride on the
    // last `model_end`, the points cost on `agent_end.roundInfo`.
    let usageStats = null;
    let creditCost = null;
    const thinkingOn = modelParams.thinking?.enabled === true;
    // The CLI's full event surface (PROTOCOL.md) carries agent-loop telemetry
    // the reply itself never shows: how many turns the run took, whether the
    // backend compacted its own context, how often it retried, whether any
    // native tool loop actually ran, and what it was asking a human to
    // approve. None of it belongs in the answer; all of it belongs on the
    // doctor's "上一次调用" line, so "what happened" is answerable after the fact.
    let modelCalls = 0;
    let turnStarts = 0;
    let totalTurns = 0;
    let compacted = 0;
    let compactFailed = 0;
    let retries = 0;
    let stopConfirmed = false;
    let nativeToolEvents = 0;
    let pendingInteraction = null; // { tool, message } the run paused on
    const unknownEvents = new Set();
    // (`malformedBlock` is declared up top with the other finish-time state.)
    let sawReasoningContent = false; // did any model_chunk carry reasoningContent?
    // did the backend signal that this generation never properly finished?
    let sawUnfinishedResponse = false;
    // protocol fragments that reached prose (`<<<catpaw_tool_call>>` etc.).
    // They are a few-shot example once replayed, so the CLI conversation that
    // holds them is quarantined below.
    let protocolResidueCount = 0;
    // Volume guard (timeout.maxResponseBytes): bytes received on this turn's
    // stream, and whether it tripped.
    const volumeCapBytes = Number(settings.timeout?.maxResponseBytes ?? 0) || 0;
    let receivedBytes = 0;
    let responseTooLarge = false;
    let backendRetries = 0; // agent_restart events: the CLI itself re-ran a stalled round
    let nonStringContentFrames = 0; // model_chunk frames whose content/reasoningContent was not a string
    let backendReportedError = false; // the backend itself reported an error event (agent_error / pending)
    // (`nameRemaps` / `onNameRemap` moved up with the per-round name resolver,
    // because the resolver's constructor takes the remap callback.)
    let resultEchoesStripped = 0;

    // ---- Backend retry budget (steps ⑤ / ⑥) ------------------------------
    // `retry.maxBackendRetries` bounds what ONE plugin call may spend on the
    // backend restarting ITSELF (the CLI re-running a stalled round, or a
    // transport-level retry it performed on its own). The host's outer attempt
    // budget (`retry.maxHostAttempts`) is a separate counter in a separate
    // layer: a host attempt that burns the whole backend budget still costs the
    // host exactly one attempt, so the two layers add up and never multiply.
    const maxBackendRetries =
      Number.isSafeInteger(settings.retry?.maxBackendRetries) && settings.retry.maxBackendRetries > 0
        ? settings.retry.maxBackendRetries
        : DEFAULT_MAX_BACKEND_RETRIES;
    const maxHostAttempts =
      Number.isSafeInteger(settings.retry?.maxHostAttempts) && settings.retry.maxHostAttempts > 0
        ? settings.retry.maxHostAttempts
        : RECOVERY_MAX_ATTEMPTS;
    // Every retry this turn performed, visible in the doctor even when the turn
    // ends normally: "it worked, but only after the backend restarted twice" is
    // the fact a user needs to judge whether the setup is stable.
    const backendRetryNotes = [];
    let backendExhausted = false;

    // The model sometimes echoes the host's tool-result back verbatim in its
    // next response (e.g. `<|DSML|>[{ "tool_call_id":…, "is_error": false }]`).
    // The result already reached the model; repeating it in the visible text
    // adds nothing. Strip it.
    const RESULT_ECHO_RE = /<\|DSML\|>\s*\[\s*\{[^}]*"tool_call_id"[^}]*\}\s*\]/g;

    const publish = function* (kind, piece, mode = "live") {
      if (!piece) return;
      if (kind === "text") {
        // A1: prefilter before the global-regex pass. RESULT_ECHO_RE's
        // literal opening is `<|DSML|>` — plain ASCII pipe (U+007C), NOT the
        // fullwidth ｜ the DSML_OPEN marker uses — so a piece without a
        // `<|` prefix cannot match at all and the regex is skipped.
        // Strictly equivalent; the stripped-count semantics are unchanged.
        const stripped = piece.includes("<|") ? piece.replace(RESULT_ECHO_RE, "") : piece;
        if (stripped !== piece) resultEchoesStripped += 1;
        piece = stripped;
        // Issue 1 (1.15.3): an ORPHAN closing marker (the model wrote the
        // call's JSON and only the CLOSE half) never opens a gate block, so
        // its marker text would reach the user as ordinary prose — the visible
        // half of the "the call silently vanished" defect. The piece is kept
        // verbatim in `orphanMarkerText` because the salvage (`absorbOrphanCalls`)
        // needs the JSON and the marker TOGETHER: it finds the structure
        // adjacent to the marker, and a stripped marker destroys that
        // adjacency. Only the token is hidden here; the JSON still streams.
        if (gate.mode === "text" && piece.includes(TOOL_CALL_CLOSE)) {
          orphanMarkerText.push({ text: piece, responseScope: responsePublishedFingerprints.length });
          piece = piece.split(TOOL_CALL_CLOSE).join("");
          if (!piece.trim()) return;
        }
        if (!piece.trim()) return;
      }
      // The host orders blocks by first arrival, not reserved index. A held
      // same-name call must therefore block later prose until its duplicate
      // verdict is known, or prose would permanently overtake the call card.
      if (heldNativeOrder.length > 0) {
        deferredProse.push({ kind, piece, mode });
        return;
      }
      // Route FIRST, then decide the trim from `isNew`: the LongCat backend
      // opens its reasoning streams with bare newlines ("\nI made a
      // mistake…"). The host summarizes a settled thinking row by the
      // block's first line — a leading newline makes that summary empty, so
      // the collapsed row renders as a blank strip the user has to click
      // open. Trim the leading whitespace only when the piece actually
      // opens a FRESH reasoning block: interior newlines stay, and the raw
      // channel below keeps the untouched text for the settle math.
      const { rec, isNew } = ensureProseBlock(kind, mode);
      let out = piece;
      if (kind === "reasoning" && isNew) out = piece.replace(/^\s+/, "");
      // The piece lands on its block's own stable index (unique, never
      // reused): in live mode, the moment any other block is created after
      // a prose segment, the next piece of that kind opens a fresh block —
      // the host renders strictly in first-appearance order, and the
      // block-end that follows carries the whole block; in settle mode the
      // late authoritative tail extends the most recent block of its kind.
      // Claim the chronological slot BEFORE any early return: a whitespace-only
      // opener (a bare "\n" first piece) still owns a position in the stream, so
      // its block-start must be emitted in place — never left un-started and
      // backfilled out of order at the response boundary (that would put the
      // thinking row below the answer in the settled, host first-appearance
      // order).
      yield* startBlock(rec);
      if (!out) return; // whitespace-only new reasoning block: started in place, no delta
      rec.text += out;
      emittedChars[kind] += out.length;
      // The ledger's third counter: how much of the answer the host already
      // holds. It is what separates `continue` (there is a tail to continue
      // from) from `retry` (nothing was shown, so a replay costs the user
      // nothing) when the wire dies mid-answer.
      notePartialChars(ledger, out.length);
      yield { type: kind === "text" ? "text-delta" : "reasoning-delta", index: rec.index, text: out };
    };

    /**
     * `emitStatus` — the one visible channel a backend retry has (step ⑤).
     *
     * The host gives the bridge no structured status chunk: the plugin's yield
     * surface is text / reasoning deltas plus the terminal finish (PROTOCOL.md;
     * `meta` / `status` are not first-class chunks yet). So "visible" is done
     * the only way that renders TODAY — a short blockquote note in the answer
     * stream, plus the same fact on the doctor's 上一次调用 line. The status
     * object is kept as-is (`{ kind: "backend-retry", attempt, max }`) so that
     * when the host grows a status channel the note becomes a chunk and nothing
     * else has to change.
     */
    const emitStatus = function* (status) {
      backendRetryNotes.push(status);
      if (status.kind !== BACKEND_RETRY_STATUS.kind) return;
      yield* publish(
        "text",
        `\n\n> 后端本轮无实质进展，已自动重启（第 ${status.attempt}/${status.max} 次）；已生成内容保留。\n\n`,
      );
    };

    /**
     * One backend retry arrived: make it visible, then make it FINITE.
     *
     * `retries` (the CLI's own transport retry) and `backendRetries`
     * (`agent_restart`) spend ONE pooled budget: from the user's seat both are
     * "the backend started over without telling me", and two separate budgets
     * would just double the silence before anything is reported.
     *
     * Running out is an ABORT, not a rethrow of the last backend error: the
     * partial answer must stay on screen (phase ① invariant), and the verdict
     * has to be this budget rather than whatever the dead socket happened to
     * say. The failure carries the frozen ledger so the host can still decide
     * resume-vs-retry from side effects — this code never decides that.
     */
    const noteBackendRetry = function* (source) {
      if (timedOut || backendExhausted) return;
      const spent = retries + backendRetries;
      const status = {
        kind: BACKEND_RETRY_STATUS.kind,
        attempt: Math.min(spent, maxBackendRetries),
        max: maxBackendRetries,
        source,
      };
      yield* emitStatus(status);
      if (spent <= maxBackendRetries) return;
      backendExhausted = true;
      const attemptLedger = freezeLedger(ledger);
      const meta = {
        source,
        backendRetries: spent,
        maxBackendRetries,
        frames: frameCount,
        semanticFrames: attemptLedger.semanticFrames,
        sideEffects: attemptLedger.sideEffects,
        partialChars: attemptLedger.partialChars,
        sawAnyData,
        // Down-streamed budget: the host's own attempt policy may read the shape
        // it is about to spend instead of guessing a second one. The two budgets
        // ADD (host attempts x one backend budget each), they never multiply.
        budget: { maxHostAttempts, maxBackendRetries, backoff: settings.retry?.backoff },
      };
      abort.abort(
        failure(BACKEND_EXHAUSTED_REPORT.label, BACKEND_EXHAUSTED_REPORT.code, {
          ...meta,
          backendRetryExhausted: true,
          failureExtra: meta,
        }),
      );
      stopBackend();
    };

    // One CatPaw run can contain several responses (its own tool loop, denied
    // or not), and `model_end` reports only the CURRENT response's message.
    // Each response is measured against what its own channel span already
    // holds — not against what has been published, because the marker
    // hold-back keeps a tail unpublished and comparing with it re-appended
    // that tail. The span mark advances on every response boundary that the
    // CLI may or may not signal (model_start / model_end / turn_end), so a
    // second response in a turn settles against response 2's span instead of
    // the whole turn's text.
    let textMark = 0;
    let reasoningMark = 0;
    const settleMarks = () => {
      textMark = textChannel.text.length;
      reasoningMark = reasoningChannel.text.length;
    };

    const feedReasoning = function* (part) {
      const added = reasoningChannel.push(part);
      if (added) yield* publish("reasoning", added);
    };

    const feedText = function* (part) {
      const piece = gate.push(part);
      if (piece) yield* publish("text", piece);
    };

    // The authoritative late tail (model_end / turn_end settle) routes in
    // "settle" mode: it extends the response's most recent block of the
    // piece's kind while that block is still open, instead of opening a
    // fresh block after the call cards.
    const feedReasoningSettle = function* (part) {
      const added = reasoningChannel.push(part);
      if (added) yield* publish("reasoning", added, "settle");
    };

    const feedTextSettle = function* (part) {
      const piece = gate.push(part);
      if (piece) yield* publish("text", piece, "settle");
    };

    /* ---------------------------------------------------------------- *
     * Structured native tool-call stream (CLI model_chunk.toolCalls).
     *
     * The CLI already resolves the model's tool calls into structured
     * events: every `model_chunk` may carry `toolCalls: [{ index,
     * toolCallId, toolName, toolParams }]` (toolParams is the cumulative
     * JSON-string prefix the model has produced so far), and `model_end`
     * carries the authoritative full list. Consuming that directly is what
     * makes the bridge as smooth as dsh-agnes-connect: the host starts
     * rendering a tool card the moment the first arguments characters
     * arrive, instead of waiting for a text marker block to balance and be
     * parsed. The text-marker path below stays as a fallback for backends
     * that really do emit calls only as prose.
     *
     * `nativeState` tracks, per call, how much of the arguments JSON has
     * already been published, so each frame yields only the new tail.
     * `nativeDone` remembers calls fully emitted so the end-of-stream pass
     * does not repeat them.
     *
     * The key is the call's stable `toolCallId`, NOT its `index`: the CLI
     * numbers a response's calls 0,1,2… and starts over at 0 on the next
     * `model_start` (it keeps its own per-response list to slice the argument
     * tail). Keying by `index` made a later response's first call reuse an
     * earlier response's state, so `publishedArgs` accumulated across calls
     * (`{"a":1}{"b":2}`) and the host rejected the blob.
     * ------------------------------------------------------------------ */
    const nativeState = new Map(); // key -> { key, id, name, publishedArgs }
    // The first call of each resolved name streams normally. Later different-id
    // calls wait here until their arguments can be compared canonically.
    const nativeNamesSeen = new Set();
    const nativeCallOrder = []; // this response's states, in first-seen order
    const heldNativeCalls = new Map(); // resolved name -> states, in arrival order
    const heldNativeOrder = []; // all held states, in arrival order
    // P0: MCP relay envelopes buffered for THIS response, key -> {key, id,
    // args, rawName}. A relay shell must never open a block: the host already
    // executed the wrapper by the time its arguments are complete (that is the
    // 12 "unknown tool" failures). Buffering before the first delta lets the
    // response boundary publish the INNER call as a normal card — or, when the
    // inner name is unusable, a text note and no call at all.
    const relayShellCalls = new Map();
    let relayShellNoticeShown = false; // one hint per response, not per envelope
    // `index` -> key for the CURRENT model response only; a frame that carries
    // just `{ index, toolParams }` is a tail for whichever call sits there.
    let nativeResponseKeys = [];
    let responseSawNativeToolCalls = false;
    // F3: every call card emitted LOCALLY this response (raw-rescued or
    // marker-live), { name, args } where args is the JSON string already shown.
    // When a later frame re-delivers the same logical call as structured
    // `toolCalls`, it folds onto this card instead of opening a second one —
    // two cards would make the host run the tool twice.
    const emittedCallCards = [];

    const hostVisibleArgs = (name, rawName, args) =>
      rawName && rawName !== name ? remapArgumentsJsonForAlias(name, args, rawName) : args;

    const cardVisibleArgs = (card) => hostVisibleArgs(
      card?.name ?? card?.rec?.name ?? "",
      card?.rawName ?? card?.rec?.rawName ?? "",
      String(card?.args ?? card?.rec?.text ?? ""),
    );

    const canonicalCardArgs = (card) => canonicalArgsText(cardVisibleArgs(card));

    const canonicalPublishedArgs = (state) =>
      canonicalArgsText(hostVisibleArgs(state?.name ?? "", state?.rawName ?? "", state?.publishedArgs));

    const publishedFingerprint = (state) => {
      const canonical = canonicalPublishedArgs(state);
      return canonical === null || canonical.startsWith("raw:") ? "" : `${state.name ?? ""}\u0000${canonical}`;
    };

    /**
     * Record a call that has already been published this response, so a later
     * re-delivery of the same tool+arguments folds away instead of running the
     * tool twice (root cause 1). Only a PARSEABLE argument object is recorded:
     * a half-streamed prefix cannot fingerprint, and its `raw:` fallback must
     * not match the complete delivery that follows.
     */
    const rememberPublishedCall = (state) => {
      const fingerprint = publishedFingerprint(state);
      if (!fingerprint) return;
      publishedCallFingerprints.add(fingerprint);
      // Issue 3 (1.15.3): the TEXT paths (marker block, bare JSON list) dedup
      // on `liveSig`, not on `publishedCallFingerprints`. A structured call
      // therefore has to be registered in both sets: the model often repeats
      // the same call in its prose as well, and with only the native set
      // populated that echo parsed as a NEW call and ran the tool twice.
      // Same canonical form on both sides (sorted keys, compact JSON), so a
      // respelled duplicate still collides.
      liveSig.add(fingerprint);
      responseLiveSig.add(fingerprint);
    };

    const rememberPublishedCard = (card) => {
      rememberPublishedCall({
        name: card?.rec?.name ?? card?.name,
        rawName: card?.rawName ?? card?.rec?.rawName,
        publishedArgs: card?.rec?.text ?? card?.args,
      });
    };

    const holdNativeCall = (state) => {
      if (!state.name || state.held || state.merged || state.suppressed || callBlocks.get(state.key)?.started) return;
      state.held = true;
      let queue = heldNativeCalls.get(state.name);
      if (!queue) heldNativeCalls.set(state.name, (queue = []));
      queue.push(state);
      heldNativeOrder.push(state);
    };

    const trackNativeCall = (state, isNew) => {
      if (state.merged || state.suppressed) return;
      if (isNew) nativeCallOrder.push(state);
      if (!state.name || state.trackedName === state.name) return;
      state.trackedName = state.name;
      if (nativeNamesSeen.has(state.name)) holdNativeCall(state);
      else nativeNamesSeen.add(state.name);
    };

    const releaseHeldNativeCall = (state) => {
      state.held = false;
      const queue = heldNativeCalls.get(state.name);
      if (queue) {
        const at = queue.indexOf(state);
        if (at >= 0) queue.splice(at, 1);
        if (queue.length === 0) heldNativeCalls.delete(state.name);
      }
      const at = heldNativeOrder.indexOf(state);
      if (at >= 0) heldNativeOrder.splice(at, 1);
    };

    /**
     * P0: settle this response's buffered MCP relay envelopes.
     *
     * An envelope `{server, toolName, arguments}` is unwrapped into the single
     * call it wraps: the inner name loses its `dsh_` alias, resolves through this
     * round's resolver + `toolNameAliases`, and must land on a tool the host
     * actually offers. The unwrapped call is published as an ordinary card
     * (`emitToolCallBlock`, which registers its fingerprint in BOTH dedup sets),
     * so the model's later text re-send of the same call in this response — the
     * pattern the session always produced after the wrapper failed — is
     * suppressed instead of running the tool twice.
     *
     * An envelope whose inner name is empty, a placeholder (`x`), or a name this
     * round does not offer is DROPPED: the host never sees a call that can only
     * fail. One text note per response tells the model what to write instead.
     */
    const settleRelayShellCalls = function* () {
      if (relayShellCalls.size === 0) return;
      const pending = [...relayShellCalls.values()];
      relayShellCalls.clear();
      for (const held of pending) {
        const envelope = parseRelayShellEnvelope(held.args);
        const resolved = envelope ? nameResolver.resolve(envelope.toolName) : "";
        const usable =
          resolved !== "" &&
          isPlausibleToolName(resolved) &&
          (offeredToolNames.has(resolved) || aliases.has(aliasTool(resolved)));
        if (!envelope || !usable) {
          relayShellSuppressed += 1;
          if (!relayShellNoticeShown) {
            relayShellNoticeShown = true;
            yield* publish("text", RELAY_SHELL_UNAVAILABLE_NOTE);
          }
          continue;
        }
        const call = { name: resolved, arguments: envelope.argumentsValue };
        const sig = callSig(call);
        // The wrapper often follows a text marker block carrying the same call
        // (or follows another wrapper): the fingerprint is what makes the two
        // deliveries one execution.
        if (responseLiveSig.has(sig)) {
          duplicateCallsSuppressed += 1;
          continue;
        }
        responseLiveSig.add(sig);
        relayShellUnwrapped += 1;
        yield* emitToolCallBlock(call);
      }
    };

    /**
     * Flush held same-name calls in arrival order. A parseable fingerprint that
     * matches an already published call is suppressed before its block exists;
     * a distinct call is emitted whole because none of its prefix was public.
     * At a response boundary `force` repairs a truncated tail (or emits it as a
     * distinct invalid call for the host to reject) rather than dropping it.
     */
    const flushReadyHeldCalls = function* ({ force = false } = {}) {
      if (force) {
        // closeNativeCall repairs a truncated first call at the same boundary.
        // Register that repaired form before comparing held calls, otherwise a
        // complete duplicate could run beside the first call's repaired end.
        for (const prior of nativeCallOrder) {
          if (prior.held || prior.merged || prior.suppressed || nativeDone.has(`${prior.key}:${prior.id}`)) continue;
          const canonical = canonicalPublishedArgs(prior);
          if (canonical !== null && !canonical.startsWith("raw:")) continue;
          const fixed = repairTruncatedJsonArgs(prior.publishedArgs);
          if (fixed === null) continue;
          prior.publishedArgs = fixed;
          const rec = callBlocks.get(prior.key);
          if (rec) rec.text = fixed;
          rememberPublishedCall(prior);
        }
      }
      while (heldNativeOrder.length > 0) {
        const state = heldNativeOrder[0];
        if (state.suppressed) {
          releaseHeldNativeCall(state);
          continue;
        }
        let canonical = canonicalPublishedArgs(state);
        if (force && (canonical === null || canonical.startsWith("raw:"))) {
          const fixed = repairTruncatedJsonArgs(state.publishedArgs);
          if (fixed !== null) {
            state.publishedArgs = fixed;
            canonical = canonicalPublishedArgs(state);
          }
        }
        if (state.localCard?.folded) state.localCard = null;
        if (force && hostVisibleArgs(state.name, state.rawName, state.publishedArgs).trim() === "") {
          const remaining = nativeCallOrder.filter((prior) =>
            prior.name === state.name &&
            !prior.merged &&
            !prior.suppressed &&
            !nativeDone.has(`${prior.key}:${prior.id}`) &&
            hostVisibleArgs(prior.name, prior.rawName, prior.publishedArgs).trim() === "",
          );
          const cards = emittedCallCards.filter((card) => card.name === state.name && !card.folded);
          if (remaining.length > 0 && remaining.length === cards.length) {
            state.localCard = cards[remaining.indexOf(state)];
          }
        }
        if (canonical !== null && !canonical.startsWith("raw:")) {
          const matches = emittedCallCards.filter((card) =>
            card.name === state.name && !card.folded && canonicalCardArgs(card) === canonical,
          );
          if (matches.length === 1) state.localCard = matches[0];
        }
        if (state.localCard) {
          const cardCanonical = canonicalCardArgs(state.localCard);
          const currentText = hostVisibleArgs(state.name, state.rawName, state.publishedArgs).replace(/\s+/g, "");
          const cardText = cardVisibleArgs(state.localCard).replace(/\s+/g, "");
          const compatible = currentText === "" || cardText === "" || currentText.startsWith(cardText) || cardText.startsWith(currentText);
          const currentReady = canonical !== null && !canonical.startsWith("raw:");
          const cardReady = cardCanonical !== null && !cardCanonical.startsWith("raw:");
          const matchesOpenCard =
            currentReady &&
            cardText.length > 0 &&
            currentText.startsWith(cardText);
          if (
            (currentReady && cardReady && canonical === cardCanonical) ||
            (force && matchesOpenCard) ||
            (force && currentText === "")
          ) {
            state.localCard.folded = true;
            state.suppressed = true;
            releaseHeldNativeCall(state);
            nativeDone.add(`${state.key}:${state.id}`);
            duplicateCallsSuppressed += 1;
            continue;
          }
          if (!compatible || (currentReady && cardReady) || (force && !currentReady)) state.localCard = null;
          else if (!force) break;
        }
        if (!force && (canonical === null || canonical.startsWith("raw:"))) break;
        if (!force) {
          // The first call streams immediately and may still be incomplete. Do
          // not publish a later same-name call until every earlier one can be
          // compared, or the completed duplicate could run before its original.
          let earlierReady = true;
          for (const prior of nativeCallOrder) {
            if (prior === state) break;
            if (prior.name !== state.name || prior.held || prior.merged || prior.suppressed) continue;
            if (nativeDone.has(`${prior.key}:${prior.id}`)) continue;
            const priorCanonical = canonicalPublishedArgs(prior);
            if (priorCanonical === null || priorCanonical.startsWith("raw:")) {
              earlierReady = false;
              break;
            }
          }
          if (!earlierReady) break;
        }
        releaseHeldNativeCall(state);
        state.flushed = true;
        const fingerprint = publishedFingerprint(state);
        if (fingerprint && publishedCallFingerprints.has(fingerprint)) {
          if (state.localCard) state.localCard.folded = true;
          state.suppressed = true;
          nativeDone.add(`${state.key}:${state.id}`);
          duplicateCallsSuppressed += 1;
          continue;
        }
        const rec = ensureCallBlock(state.key, state.id, state.name, state.rawName);
        rec.text = state.publishedArgs;
        rememberPublishedCall(state);
        yield* startBlock(rec);
        if (state.publishedArgs) {
          yield {
            type: "tool-call-delta",
            index: rec.index,
            id: state.id,
            ...(state.name ? { name: state.name } : {}),
            argumentsDelta: state.publishedArgs,
          };
        }
      }
      if (heldNativeOrder.length === 0) {
        const queued = deferredProse.splice(0);
        for (const { kind, piece, mode } of queued) yield* publish(kind, piece, mode);
      }
    };

    /**
     * Publish one structured call's arguments delta.
     *
     * The CLI's `model_chunk.toolCalls` is already incremental: the first
     * frame for a call carries `{ index, toolCallId, toolName, toolParams }`
     * with the full name and the arguments produced so far, and every later
     * frame for that same call carries only `{ index, toolParams }` where
     * toolParams is the NEW tail (the CLI slices it against its own running
     * copy). So the delta is simply `toolParams` as given. A frame that also
     * carries a toolName/toolCallId updates the block's identity; a frame with
     * an empty toolParams and nothing new is a no-op.
     *
     * `model_end.toolCalls` is the authoritative full list, used to stream
     * any missing argument tail into the call's block and to catch any call
     * whose stream was cut off; the block-ends happen when the response's
     * blocks are finalised in index order.
     */
    const emitNativeCallDelta = function* (call) {
      const index = Number.isInteger(call.index) ? call.index : -1;
      const hasId = typeof call.toolCallId === "string" && call.toolCallId.length > 0;
      const id = hasId ? call.toolCallId : `catpaw-call-${randomUUID()}`;
      // The prompt catalogue renders host tools under their `dsh_` alias (so the
      // model never mistakes one for a same-named CatPaw native tool), and the
      // text-marker path already maps that alias back through `resolveToolName`.
      // This structured native path is the main route, so it must apply the same
      // mapping: a model that reads the catalogue and then answers with
      // `toolCalls` otherwise hands the host `dsh_read`, which only ever knows
      // `read`, and the call dies as "unknown tool".
      const rawName = typeof call.toolName === "string" ? call.toolName : "";
      // A frame that names its call but carries PROSE in the name slot is a
      // parse accident, not a call: session-ecfe4726 turn 6 step 7 delivered
      // ```bash`...`</longcat_arg_value>`，这是错误的…``` here, and the host
      // answered "auto-review: the pending native tool schema is missing or
      // ambiguous" for it. Dropping it loses nothing (no such tool can be
      // invoked) and keeps a garbage block out of the transcript.
      if (rawName !== "" && !isPlausibleToolName(rawName)) {
        malformedCallsSuppressed += 1;
        return;
      }
      // Missing names stay inert even when a short offered tool would
      // fuzzy-match "". Publishing that guess can create a second executable
      // card before the authoritative name arrives; arguments buffer instead.
      const name = rawName === "" ? "" : nameResolver.resolve(rawName);
      const delta = typeof call.toolParams === "string" ? call.toolParams : "";
      // Root cause 3 needs the ORIGINAL spelling at block-end, so one hop
      // earlier than the resolved name: a rename that reaches block-end with
      // the model's `target_file` / `contents` / `query` keys is rejected by
      // the host even though the tool was found.
      const writtenName = rawName;
      // A frame that names its call carries the stable identity; one that only
      // carries an index is a tail for the call at that position in the current
      // response. A new response restarts the numbering, so a fresh index 0
      // under a different id means the map itself is stale.
      let key;
      if (hasId) {
        // An index already holding a different id means the numbering restarted
        // without a `model_start` we saw; drop the stale map rather than
        // attributing this call to the previous response's state.
        if (index >= 0 && nativeResponseKeys[index] !== undefined && nativeResponseKeys[index] !== call.toolCallId) {
          nativeResponseKeys = [];
        }
        key = call.toolCallId;
      } else {
        key = index >= 0 ? nativeResponseKeys[index] : undefined;
        if (typeof key !== "string" || key.length === 0) key = `catpaw-call-key-${randomUUID()}`;
      }
      if (index >= 0 && nativeResponseKeys[index] === undefined) nativeResponseKeys[index] = key;
      // P0: an MCP relay shell never opens a block. Opening one is already fatal
      // — the host executes the block at its block-end, and the wrapper is not a
      // tool it registers (`Error: unknown tool "CallMcpTool"`, 12× in the
      // `pelican-ride` session). Buffer the envelope here, before the first
      // block-start/delta, and let the response boundary settle it into the ONE
      // call the model actually meant (or into a note when the inner name is
      // unusable) — see `settleRelayShellCalls`.
      if (isRelayShellToolName(rawName) || relayShellCalls.has(key)) {
        const prior = relayShellCalls.get(key);
        relayShellCalls.set(key, {
          key,
          id: prior?.id ?? id,
          rawName: rawName || prior?.rawName || "",
          args: (prior?.args ?? "") + delta,
        });
        return;
      }
      const isNewState = !nativeState.has(key);
      let state = nativeState.get(key);
      if (!state) {
        // Root cause 1 (native side): the same logical call re-delivered
        // inside ONE response — a second id for the same tool+arguments (the
        // CLI's `call_…` and `catpaw-call-…` channels both carrying it), or
        // the model respelling one call with a different key order. The first
        // delivery already opened its block, and the host would RUN it again.
        // Fingerprints are canonical (sorted keys), so a respelling collides;
        // the window is this response only, because the next response's
        // identical call is a legitimate retry.
        const visibleDelta = hostVisibleArgs(name, writtenName, delta);
        const canonicalDelta = canonicalArgsText(visibleDelta);
        if (name && canonicalDelta !== null && !canonicalDelta.startsWith("raw:")) {
          const fingerprint = `${name}\u0000${canonicalDelta}`;
          if (publishedCallFingerprints.has(fingerprint)) {
            const card = emittedCallCards.find((candidate) =>
              candidate.name === name && !candidate.folded && canonicalCardArgs(candidate) === canonicalDelta,
            );
            if (card) card.folded = true;
            state = { key, id, name, rawName: writtenName, publishedArgs: delta, merged: true };
            nativeState.set(key, state);
            nativeDone.add(`${key}:${id}`);
            duplicateCallsSuppressed += 1;
            return;
          }
        }
        // F3: a complete local card can fold immediately. A shared prefix is
        // only provisional: hold the structured call until the arguments close
        // so a distinct call that diverges can still open its own card.
        const stripWs = (s) => s.replace(/\s+/g, "");
        const dargs = stripWs(visibleDelta);
        const candidates = emittedCallCards.filter((card) => card.name === name && !card.folded);
        const exact = candidates.filter((card) => {
          const cardCanonical = canonicalCardArgs(card);
          return cardCanonical !== null && canonicalDelta !== null && !canonicalDelta.startsWith("raw:") && cardCanonical === canonicalDelta;
        });
        if (exact.length === 1) {
          const match = exact[0];
          match.folded = true;
          rememberPublishedCard(match);
          nativeNamesSeen.add(name);
          state = { key, id, name, rawName: writtenName, publishedArgs: delta, merged: true };
          nativeState.set(key, state);
          nativeDone.add(`${key}:${id}`);
          return;
        }
        let localCard = null;
        const prefix = candidates.filter((card) => {
          const a = stripWs(cardVisibleArgs(card));
          return a.startsWith(dargs) || dargs.startsWith(a);
        });
        if (prefix.length === 1) localCard = prefix[0];
        else if (dargs === "" && candidates.length === 1) localCard = candidates[0];
        const ambiguousLocalCards = prefix.length > 1 || (dargs === "" && candidates.length > 1);
        state = { key, id, name, rawName: writtenName, publishedArgs: "", localCard, ambiguousLocalCards };
        nativeState.set(key, state);
      } else {
        if (name) state.name = name;
        if (call.toolCallId) state.id = call.toolCallId;
        if (writtenName) state.rawName = writtenName;
      }
      const sig = `${key}:${state.id}`;
      if (state.merged) return; // F3: merged call already emitted locally; never open a second card
      if (nativeDone.has(sig)) return; // a closed/suppressed id must never reopen
      trackNativeCall(state, isNewState);
      if (state.localCard || state.ambiguousLocalCards) holdNativeCall(state);
      const order = nativeCallOrder.indexOf(state);
      if (heldNativeOrder.some((prior) => prior !== state && nativeCallOrder.indexOf(prior) < order)) {
        holdNativeCall(state);
      }
      if (state.held) {
        if (delta) state.publishedArgs += delta;
        yield* flushReadyHeldCalls();
        return;
      }
      if (!state.name) {
        if (delta) state.publishedArgs += delta;
        return;
      }
      // The call's block is its own stable slot: prose streaming in between
      // does not close it, so the block's card keeps receiving its later
      // tails instead of being frozen (with partial arguments) and
      // re-opened. Deltas carry the index, id, and name the host's
      // tool-call-delta shape expects — the same shape pi-ai streams.
      const rec = ensureCallBlock(key, state.id, state.name, state.rawName);
      const unpublished = state.publishedArgs.slice(rec.text.length);
      if (delta || unpublished) {
        state.publishedArgs += delta;
        rec.text = state.publishedArgs;
        rememberPublishedCall(state); // root cause 1: fingerprint what the host is now allowed to run
        yield* startBlock(rec);
        yield {
          type: "tool-call-delta",
          index: rec.index,
          id: state.id,
          ...(state.name ? { name: state.name } : {}),
          argumentsDelta: unpublished + delta,
        };
      }
    };

    /**
     * Stream the authoritative argument tail of one structured call into its
     * own block (idempotent: a call whose block already ended is not touched
     * again). A call that never streamed a delta still gets a record, so its
     * start + end happen whole when the response's blocks are finalised —
     * the block-end itself is emitted by finishResponseBlocks, in index
     * order, the way pi-ai finalises its content array.
     */
    const closeNativeCall = function* (state) {
      if (state.merged) return; // F3: merged call's card is already out; never stream a tail into a fresh block
      if (state.held) {
        yield* flushReadyHeldCalls({ force: true });
        return;
      }
      const sig = `${state.key}:${state.id}`;
      if (nativeDone.has(sig)) return;
      if (!state.name) return;
      const rec = ensureCallBlock(state.key, state.id, state.name, state.rawName);
      if (state.publishedArgs.length > 0) {
        let balanced = true;
        try {
          JSON.parse(state.publishedArgs);
        } catch {
          balanced = false;
        }
        // Checked before the rewrite path on purpose: a rewritten string is
        // final and authoritative, but "final" is not "complete", and on the
        // drift path no later frame can finish it either.
        if (!balanced && driftCutover) {
          nativeDone.add(sig);
          rec.driftDrop = true;
          return;
        }
      }
      if (state.rewritten) {
        // The authoritative arguments replaced a stale streamed prefix; the
        // block is re-stated whole so no half-old string stays executable.
        rec.text = state.publishedArgs;
        rememberPublishedCall(state);
        yield* startBlock(rec);
        return;
      }
      // A call cut off at the output limit leaves a broken `arguments` string the
      // host would reject. Salvage the key:values that DID complete (a no-op for
      // a valid-JSON argument string, which is the pinned native path).
      let repaired = false;
      if (state.publishedArgs.length > 0) {
        try {
          JSON.parse(state.publishedArgs);
        } catch {
          const fixed = repairTruncatedJsonArgs(state.publishedArgs);
          if (fixed !== null) {
            state.publishedArgs = fixed;
            repaired = true;
          }
        }
      }
      if (repaired) {
        if (driftCutover) {
          // Drift path: this turn ends here precisely because the CLI cannot
          // run the call, and its arguments never finished streaming. Repairing
          // them would hand the host a half-written command or file, so the
          // card is dropped and the next round re-asks from a clean context.
          nativeDone.add(sig);
          return;
        }
        // The streamed prefix was a broken tail; the salvaged JSON replaces it
        // whole (no append-delta is representable) — the block-end carries it.
        rec.text = state.publishedArgs;
        rememberPublishedCall(state);
        yield* startBlock(rec);
        return;
      }
      const missing = state.publishedArgs.slice(rec.text.length);
      if (!missing) return;
      rec.text = state.publishedArgs;
      rememberPublishedCall(state); // root cause 1: the completed arguments are now runnable
      yield* startBlock(rec);
      yield {
        type: "tool-call-delta",
        index: rec.index,
        id: state.id,
        ...(state.name ? { name: state.name } : {}),
        argumentsDelta: missing,
      };
    };

    /* ---------------------------------------------------------------- *
     * Live tool-call streaming (learned from dsh-agnes-connect).
     *
     * The native `catpaw_tool_call` block is a JSON array, and its objects
     * are written one at a time as the model streams them. Show each call
     * WHILE it is being written: the card opens the moment the name value
     * closes (a `block-start`, plus a first `tool-call-delta` when the
     * arguments value was already written before the name), the arguments
     * stream in as they arrive (one `tool-call-delta` per new chunk), and
     * the card closes on the object's balancing frame (a `block-end`
     * carrying the normalized arguments) — instead of the old
     * wait-for-the-whole-object triple burst. `liveSig` remembers what was
     * already revealed so the authoritative end-of-stream pass below does
     * not repeat it; `callStream` is the streaming scanner's resumable
     * state (the successor of `toolCursor`), accumulating across frames AND
     * responses — the marker body the gate holds only grows.
     *
     * This path is the fallback: it only runs when the CLI did not hand us
     * structured `toolCalls` (some backends really do emit calls as prose).
     * ------------------------------------------------------------------ */
    const liveSig = new Set();
    const responseLiveSig = new Set();
    const markerNamesSeen = new Set();
    // The streaming scanner's resumable state: where the previous pass
    // stopped (plus the object still being written), across frames AND
    // responses, exactly the old `toolCursor`'s lifecycle.
    const callStream = callStreamState();
    // The marker block's live call cards, keyed by the object's start index
    // in the block body: { rec, id, name, f3 }. `rec` is the block record —
    // its block-end happens on the balancing frame (the close event), or at
    // the response's finalisation when the object never balanced; `f3` is
    // the F3 fold record, kept as a REFERENCE so a structured re-delivery of
    // the same call matches the card's arguments as they grow.
    const liveCallCards = new Map();
    const markerObjectScopes = new Map();
    // Every object start that got a live card, for the whole run: the marker
    // body may span responses, so the end pass's parse-0 salvage must see
    // which of the block's balanced objects already own a card.
    const cardedCallStarts = new Set();
    // Issue 3 (1.15.3): text-marker spans HELD because the structured path
    // already delivered calls this response. A marker card is emitted at its
    // object's `open` — before its arguments exist — so it cannot be compared
    // with a structured call yet; once the block is on screen the duplicate is
    // unstoppable and the host runs the tool twice (the "1 succeeds, N are
    // lost/duplicated" shape of session-ecfe4726). Hold the span here and let
    // its `close` decide: same signature as a structured call → an echo, drop
    // it; a new signature → a genuine second call, execute it.
    const heldMarkerSpans = new Map();

    /**
     * One complete tool-call block (a marker call that just balanced, or the
     * end-of-stream parse): its own block record, opened, streamed whole,
     * closed. It takes the next free index of the current response, so the
     * card lands in chronological order after whatever streamed before it.
     * `finishOneBlock` records it in the tool-call counters.
     */
    const emitToolCallBlock = function* (call) {
      const id = `catpaw-call-${randomUUID()}`;
      const args = JSON.stringify(call.arguments ?? {});
      const rec = ensureCallBlock(id, id, call.name);
      rec.text = args;
      yield* startBlock(rec);
      yield { type: "tool-call-delta", index: rec.index, id, name: call.name, argumentsDelta: args };
      yield* finishOneBlock(rec);
      // F3: record the locally-emitted card so a duplicate structured call
      // that re-delivers this same call folds onto it (no second card).
      emittedCallCards.push({ name: call.name, args });
      rememberPublishedCall({ name: call.name, publishedArgs: args });
    };

    /**
     * Apply one pass of the streaming scanner's events to the live cards —
     * shared by the live frames and the authoritative settle pass so both
     * speak the same card language.
     *
     * - open: the object's name value just closed. Open the card NOW: its
     *   block-start, and a first tool-call-delta when the arguments value
     *   was written before the name (the open event carries that written
     *   prefix in `argsText`). An object that resolves to an empty name
     *   opens no card — the host's delta contract forbids an empty name,
     *   and the object's close (or the end pass) still adjudicates it.
     * - args: the new part of the arguments value since the last report.
     * - close: the object balanced. Its span is parsed with the settle
     *   path's authority: a parsed call normalizes the card (the terminal
     *   name, and the arguments as `JSON.stringify` of the parsed object —
     *   the exact shape `emitToolCallBlock` always emitted) and registers
     *   its signature so the end pass never re-emits it; a span that parses
     *   to nothing keeps the card on screen with a REPAIRED arguments
     *   string (its legal terminal state is the block-end, not a note
     *   block — the host's INVALID_ARGS + toolErrorHint loop is the
     *   self-correction) and the doctor flag goes up. The compact
     *   「工具调用块无法解析」note stays with the end pass's object-free
     *   case (the block parsed to nothing AND no card was ever opened).
     */
    const applyCallEvents = function* (events) {
      for (const ev of events) {
        if (ev.kind === "open") {
          if (liveCallCards.has(ev.start)) continue; // a retransmit cannot re-open
          // Event level (open events are rare): the same per-round resolver,
          // byte-identical to the standalone `resolveToolName` call it
          // replaced (a missing `ev.name` lowers to "" exactly as before).
          const name = nameResolver.resolve(ev.name);
          if (!name) continue; // empty name: no card; the close adjudicates
          markerObjectScopes.set(ev.start, responsePublishedFingerprints.length);
          if (responseSawNativeToolCalls || markerNamesSeen.has(name)) {
            // A structured echo or a repeated same-name span cannot be compared
            // until its arguments close; holding prevents an executable partial.
            heldMarkerSpans.set(ev.start, { name, argsText: ev.argsText ?? "" });
            continue;
          }
          markerNamesSeen.add(name);
          const id = `catpaw-call-${randomUUID()}`;
          const rec = ensureCallBlock(`marker-${ev.start}`, id, name, ev.name);
          const f3 = { name, rawName: ev.name, args: ev.argsText ?? "", folded: false };
          emittedCallCards.push(f3); // a reference: F3 sees the args as they grow
          liveCallCards.set(ev.start, { rec, id, name, f3 });
          cardedCallStarts.add(ev.start);
          yield* startBlock(rec);
          if (ev.argsText) {
            rec.text = ev.argsText;
            rememberPublishedCard({ rec, name });
            yield {
              type: "tool-call-delta",
              index: rec.index,
              id,
              name,
              argumentsDelta: ev.argsText,
            };
          }
        } else if (ev.kind === "args") {
          const held = heldMarkerSpans.get(ev.start);
          if (held) {
            held.argsText += ev.raw; // held spans stream no deltas: decided at close
            continue;
          }
          const card = liveCallCards.get(ev.start);
          if (!card) continue;
          card.rec.text += ev.raw;
          card.f3.args = card.rec.text;
          rememberPublishedCard(card);
          yield {
            type: "tool-call-delta",
            index: card.rec.index,
            id: card.id,
            name: card.name,
            argumentsDelta: ev.raw,
          };
        } else {
          // close
          const held = heldMarkerSpans.get(ev.start);
          if (held) {
            // Issue 3 (1.15.3): the held span's verdict. Its signature exists
            // now, so an echo of a structured call is dropped (it already
            // ran) and anything new executes as its own block. A span that
            // parses to nothing is NOT dropped silently: it says so, and the
            // block keeps that note as its carrier so the end pass does not
            // repeat it (Issue 2).
            heldMarkerSpans.delete(ev.start);
            const parsed = parseToolCalls(ev.raw, aliases, onNameRemap, extraAliases).filter(
              (call) => call.name.length > 0,
            );
            const fresh = parsed.filter((call) => {
              const sig = callSig(call);
              if (responseLiveSig.has(sig)) return false;
              const markerArgs = JSON.stringify(call.arguments ?? {});
              const markerText = markerArgs.replace(/\s+/g, "");
              const matches = nativeCallOrder.filter((state) => {
                if (
                  state.name !== call.name || state.merged || state.suppressed ||
                  nativeDone.has(`${state.key}:${state.id}`) ||
                  !callBlocks.get(state.key)?.started
                ) return false;
                const nativeText = hostVisibleArgs(state.name, state.rawName, state.publishedArgs).replace(/\s+/g, "");
                return markerText.startsWith(nativeText);
              });
              if (matches.length !== 1) return true;
              const state = matches[0];
              state.publishedArgs = markerArgs;
              const rec = callBlocks.get(state.key);
              if (rec) rec.text = markerArgs;
              rememberPublishedCall(state);
              return false;
            });
            duplicateCallsSuppressed += parsed.length - fresh.length;
            if (fresh.length > 0) {
              for (const call of fresh) {
                responseLiveSig.add(callSig(call));
                yield* emitToolCallBlock(call);
              }
            } else if (parsed.length === 0) {
              malformedBlock = true;
              cardedCallStarts.add(ev.start); // claimed: the note below is the failure carrier
              yield* publish("text", `（工具调用块无法解析，未执行任何调用。）`);
            }
            continue;
          }
          const card = liveCallCards.get(ev.start);
          liveCallCards.delete(ev.start);
          if (!card) continue; // an object that never opened a card is silent
          const calls = parseToolCalls(ev.raw, aliases, onNameRemap, extraAliases);
          if (calls.length > 0) {
            card.rec.name = calls[0].name; // the terminal name (the parse's own priority order)
            card.rec.text = JSON.stringify(calls[0].arguments ?? {}); // normalized, as emitToolCallBlock always emitted
            card.f3.args = card.rec.text;
            rememberPublishedCard(card);
          } else {
            // The span parsed to nothing (a broken object the braces still
            // balanced): the card is already on screen, and its legal
            // terminal state is the block-end with a repaired arguments
            // string — no note block, no second card.
            malformedBlock = true;
            const repaired = repairTruncatedJsonArgs(card.rec.text);
            card.rec.text = repaired ?? card.rec.text;
            card.f3.args = card.rec.text;
            rememberPublishedCard(card);
          }
          yield* finishOneBlock(card.rec); // idempotent; backfills the block-start when one was never sent
        }
      }
    };

    /**
     * Stream the marker's call objects as they are written: the streaming
     * scanner reports each object's open / args / close on the frames they
     * actually happen, so a card opens when its name value closes, its
     * arguments stream in, and it ends on the balancing frame. No-op
     * unless the gate is in the native marker; the other marker shapes
     * (DSML / BRACKET / LONGCAT) keep the old end-of-stream pass.
     */
    const emitLiveToolCalls = function* () {
      if (gate.mode !== "tool") return;
      // H3: shape guard BEFORE the O(body) slice. The live pass is a no-op
      // for the DSML / BRACKET / LONGCAT markers (their blocks keep the
      // end-of-stream pass), but the old check paid `gate.payload()` — a
      // whole-body slice — on every frame just to discover that. The
      // marker object carries the same `open` the payload would report, so
      // this bails byte-identically without the slice: in text mode
      // `gate.marker` is null (undefined ≠ TOOL_CALL_OPEN), and in tool
      // mode it is exactly the marker payload() would describe.
      if (gate.marker?.open !== TOOL_CALL_OPEN) return;
      const payload = gate.payload();
      yield* applyCallEvents(extractStreamingCalls(payload.body, callStream));
    };

    /**
     * Settle the marker's live cards at an authoritative boundary (the
     * model_end, and the stream tail, both BEFORE the end pass's parse):
     * run the scanner once more over the settled body — the authoritative
     * tail can just have balanced the object the frames cut off — then
     * repair every card still open (a call truncated at the output limit)
     * to a parseable arguments string, registering its signature so the
     * end pass does not re-emit it. The cards' block-ends leave to
     * `finishResponseBlocks`, in index order. Idempotent: a repeated
     * boundary sees no new scanner events, no open cards, a no-op repair
     * on already-valid JSON, and an idempotent set-add.
     */
    const settleLiveMarkerCalls = function* () {
      if (gate.mode !== "tool") return;
      const payload = gate.payload();
      if (payload.open !== TOOL_CALL_OPEN) return;
      yield* applyCallEvents(extractStreamingCalls(payload.body, callStream));
      for (const card of [...liveCallCards.values()]) {
        if (card.rec.ended) continue;
        const fixed = repairTruncatedJsonArgs(card.rec.text);
        if (fixed !== null) {
          if (fixed !== card.rec.text) {
            card.rec.text = fixed;
            card.f3.args = fixed;
          }
          rememberPublishedCard(card);
        }
      }
    };

    // (`rawRescues` is declared up top with the other finish-time state.)
    /**
     * The tolerant path: the model sometimes writes the call list as bare JSON
     * and simply forgets the marker block — the observed LongCat slip ("I
     * keep forgetting the marker block"). Such a list was already held back
     * by the gate while it *could* still be a call; once it balanced, parse
     * it and emit the calls, so a forgotten marker costs nothing. A span that
     * parses to nothing naming a tool this turn is JSON data the model was
     * showing, not a call — it releases back to prose.
     *
     * `echoDrop` says the structured path already delivered this response's
     * calls: a candidate that parses to NOTHING call-shaped is then the model
     * echoing its own call in prose, so it is swallowed instead of printed —
     * but a candidate that parses to calls the native path never sent is
     * still published (`native + text-block` in one message must run both).
     */
    const emitLiveRawCalls = function* (opts = {}) {
      const cand = gate.rawCandidate();
      if (!cand || !cand.balanced) return; // still streaming: the closing frame settles it
      const parsed = parseToolCalls(cand.text, aliases, onNameRemap, extraAliases);
      const calls = parsed.filter(
        // Name-only hygiene, same rule as the orphan repair: an object that
        // NAMES a tool is a call even when the host has not registered it (the
        // host's unknown-tool error is the visible outcome); dropping it here
        // would make the call disappear silently.
        (call) => call.name.length > 0,
      );
      if (calls.length === 0) {
        if (opts.echoDrop) {
          // Not a call the host could run, and the native path already
          // delivered this response's calls: printing the raw JSON would show
          // the model's echo as if it were output. Counted, so the silence is
          // visible on the doctor line.
          gate.consumeRaw();
          malformedCallsSuppressed += 1;
        } else {
          gate.releaseRaw();
        }
        return;
      }
      for (const call of calls) {
        const sig = callSig(call);
        if (responseLiveSig.has(sig)) {
          duplicateCallsSuppressed += 1;
          continue;
        }
        responseLiveSig.add(sig);
        rawRescues += 1;
        yield* emitToolCallBlock(call);
      }
      gate.consumeRaw();
    };

    /**
     * Issue 1 (1.15.3): the ORPHAN marker block. The model sometimes writes a
     * call as bare JSON followed by ONLY `<<<end_catpaw_tool_call>>>`, omitting
     * the opening marker. The gate opens a block on the OPENING marker, so such
     * a call never became a block at all: its JSON was going to print as prose
     * and the call was never executed — session-ecfe4726 has 13 closing markers
     * and 0 opening ones, and turn 8's dsh_glob/dsh_read/dsh_web_search went
     * out exactly this way ("the call vanished, no error").
     *
     * Every balanced structure adjacent to a closing marker is salvaged: it is
     * parsed with the normal call semantics, deduped by signature against what
     * the native path published, and queued for the tail emit loop. Whatever
     * parses to no call keeps its JSON in the prose AND is counted
     * (`orphanLost`) — a dropped call must never be silent again.
     */
    const absorbOrphanCalls = (text, opts = {}) => {
      // `keepProse: false` is the pass over `orphanMarkerText`: that prose was
      // already streamed (with only the token hidden), so this pass must not
      // print it a second time — it extracts calls and, when a block is
      // un-runnable, the note that says so.
      const keepProse = opts.keepProse !== false;
      if (!text || !text.includes(TOOL_CALL_CLOSE)) return keepProse ? text : "";
      const parts = splitOrphanCloseBlocks(text);
      if (!parts.some((part) => part.kind === "json")) return keepProse ? text : "";
      const kept = [];
      for (const part of parts) {
        if (part.kind === "text") {
          if (keepProse) kept.push(part.content);
          continue;
        }
        const calls = parseToolCalls(part.content, aliases, onNameRemap, extraAliases).filter(
          // Only a NAMELESS object is un-runnable here. An object that names a
          // tool the host has not registered is still a call: dropping it for
          // not being in `available` would re-create the very failure this
          // repair exists for (a call vanishes with no error). The host's own
          // unknown-tool error is the correct, visible outcome.
          (call) => call.name.length > 0,
        );
        if (calls.length === 0) {
          // A call-shaped block that names nothing runnable: keep the JSON
          // visible (the model has to see what it wrote to correct it) and
          // say so out loud at the end of the tail. In the already-streamed
          // pass the JSON is on screen, so only the note is new.
          orphanLost += 1;
          if (keepProse) kept.push(part.content);
          continue;
        }
        for (const call of calls) {
          const sig = callSig(call);
          const scope = Number.isInteger(opts.responseScope) ? opts.responseScope : undefined;
          const seen = scope === responsePublishedFingerprints.length
            ? responseLiveSig
            : responsePublishedFingerprints[scope] ?? liveSig;
          if (seen.has(sig)) {
            duplicateCallsSuppressed += 1;
            continue;
          }
          orphanRescues += 1;
          orphanCalls.push({ ...call, responseScope: scope });
        }
      }
      if (orphanLost > 0 && !orphanNoteEmitted) {
        orphanNoteEmitted = true;
        kept.push(`\n（有 ${orphanLost} 个工具调用块缺少开头标记，未能执行。）`);
      }
      return kept.join("");
    };


    /**
     * `model_end` is authoritative for the turn it closes: publish only the
     * part this turn's deltas did not already deliver. A message that is not an
     * extension of the turn's text is ignored rather than appended, because
     * appending it would print the turn twice.
     */
    const settle = function* (channel, mark, message, feed) {
      if (typeof message !== "string" || message.length === 0) return;
      // Counted on the AUTHORITATIVE text: fragments we hide locally (an orphan
      // close, for one) still sit in the backend's own replay history, so it is
      // the source that decides whether a conversation is poisoned.
      protocolResidueCount += countProtocolResidue(message);
      const current = channel.text.slice(mark);
      if (current.length > 0 && !message.startsWith(current)) return;
      // A duplicate `model_end` for the SAME response re-delivers the same
      // authoritative message after the mark has already advanced past it:
      // `current` is empty and the whole message would be re-fed. That is NOT
      // the exact-frame repeat TextChannel dedups — the channel accumulates
      // across responses, so re-feeding would append the text a second time.
      // Only this response's accepted text can prove a duplicate end; the same
      // authoritative message in a later response is legitimate new output.
      if (current.length === 0 && channel.responseText.endsWith(message)) return;
      const missing = message.slice(current.length);
      if (missing) yield* feed(missing);
    };

    const settleText = function* (message) {
      yield* settle(textChannel, textMark, message, feedTextSettle);
    };

    const settleReasoning = function* (message) {
      yield* settle(reasoningChannel, reasoningMark, message, feedReasoningSettle);
    };

    function* processModelChunk(data) {
      // `finished` rides on the frame that carries the backend's terminal chunk.
      // `false` is the CLI's own "Last response is not finished" signal: the
      // generation ended without a proper stop, which in practice leaves only
      // thinking behind. Recorded here so the finish can classify the round.
      if (data.finished === false) sawUnfinishedResponse = true;
      // A CLI generation drift can deliver content / reasoningContent as
      // a non-string. Coercing it to "" silently would make the whole
      // round look like an EMPTY_RESPONSE with no visible root cause,
      // so count the frames and let the doctor line name it.
      let rc = "";
      let content = "";
      if (typeof data.reasoningContent === "string") rc = data.reasoningContent;
      else if (data.reasoningContent !== undefined) nonStringContentFrames += 1;
      if (typeof data.content === "string") content = data.content;
      else if (data.content !== undefined) nonStringContentFrames += 1;
      if (rc) sawReasoningContent = true;
      // Structured native calls first: the CLI resolves the model's
      // tool_use blocks into `toolCalls` on every chunk. When present,
      // this is the fast path — the host sees the tool as it is typed.
      // Checking before feedText matters: the model sometimes echoes a
      // marker block in prose alongside the structured call, and the
      // text-marker live pass must not parse that echo into a duplicate.
      const native = Array.isArray(data.toolCalls) ? data.toolCalls : null;
      if (native && native.length > 0) {
        // The CLI cannot run any of these (its registry is empty unless the user
        // opted into `exposedNativeTools`), so its loop would only fail them and
        // write the fake failure. Record them now; the turn is cut at
        // `model_end`, once their arguments are final.
        noteDriftCandidates(native);
        responseSawNativeToolCalls = true;
        // The same call the model echoed as bare JSON text is held in
        // the gate as a raw candidate; swallow it so it cannot print.
        gate.markRawDiscard();
        yield* feedReasoning(rc);
        yield* feedText(content);
        // Within one frame the order is reasoning → text → calls:
        // each stream lands, in that order, on its own stable block,
        // so a call block created in this frame opens AFTER the prose
        // that introduced it. Chronological order across frames is
        // what the per-block routing keeps: prose that arrives in a
        // later frame opens its own fresh block after the call.
        for (const call of native) {
          if (call && typeof call === "object") yield* emitNativeCallDelta(call);
        }
        // Issue 3 (1.15.3): one message can carry BOTH channels — the
        // CLI resolved part of the model's tool_use blocks into
        // `toolCalls` while the rest stayed in prose. Skipping the
        // text passes once `sawNativeToolCalls` was set let that
        // native call hide the losses: turn 8 of session-ecfe4726
        // shipped 1 real call and 3 that vanished. Both passes run
        // here; the parts the native path already published are
        // dropped by signature (`liveSig`), so the echo stays a
        // non-event while a text-only call still executes.
        yield* emitLiveToolCalls();
        yield* emitLiveRawCalls({ echoDrop: true });
      } else {
        yield* feedReasoning(rc);
        yield* feedText(content);
        // Issue 3: the same merge from the other side — a text frame
        // that arrives while structured calls are already in flight
        // still has to be parsed. `echoDrop` only changes how a
        // NON-call candidate is disposed of (swallowed as the model's
        // echo instead of printed back as prose).
        yield* emitLiveToolCalls();
        yield* emitLiveRawCalls({ echoDrop: responseSawNativeToolCalls });
      }
    }

    let postEndWindow = false;
    const postEndFrames = [];
    const flushPostEndFrames = function* () {
      if (!postEndWindow) return;
      postEndWindow = false;
      const queued = postEndFrames.splice(0);
      for (const data of queued) yield* processModelChunk(data);
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // Volume is a dimension of its own: the silence layers above answer "is
        // anything moving?", and a runaway generation answers that with a flood.
        // Measured on this host: single turns carrying 100–450 MB until the
        // connection finally dies under them. Abort instead of riding it out.
        receivedBytes += value.byteLength;
        if (volumeCapBytes > 0 && receivedBytes > volumeCapBytes) {
          responseTooLarge = true;
          stopBackend();
          void reader.cancel().catch(() => {});
          break;
        }
        // Liveness is a BYTE fact, progress is a SEMANTIC one, and the two are
        // kept apart on purpose. A keep-alive may reach us as an SSE comment
        // (`: ping`) or as a frame shape we do not model, so the parsed-frame
        // count cannot answer "did anything arrive?" — a pure keep-alive stream
        // would count 0 frames and be filed as `silence` while the socket is
        // demonstrably alive. Any chunk therefore sets `sawAnyData`, and only
        // `SEMANTIC_FRAME_TYPES` move `semanticFrames`.
        // The `done` break above keeps "headers arrived, then the body ended
        // with zero bytes" filed as `silence` rather than `stall`; the length
        // guard also rejects the empty-chunk shape some runtimes emit.
        // `onBytes` (not a bare flag write) because byte arrival is what
        // disarms the first-byte layer and arms byte-idle: a stream of
        // keep-alives may never produce a parsed frame at all, and without
        // this call the first-byte layer would fire on a demonstrably live
        // socket.
        if (value && value.length > 0) onBytes(value.length);
        buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      activeChunkLines = lines;
      for (const line of lines) {
        // P2: a cutover ends the turn. Frames already inside this TCP chunk
        // would otherwise keep being rendered after it.
        if (driftCutover) break;
        const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const json = trimmed.slice(5).trim();
          if (!json) continue;
          let frame;
          try {
            frame = JSON.parse(json);
          } catch {
            continue;
          }
          const event =
            frame && typeof frame === "object" && frame.event && typeof frame.event === "object"
              ? frame.event
              : frame;
          const data =
            event && typeof event === "object" && event.data && typeof event.data === "object" && !Array.isArray(event.data)
              ? event.data
              : event;
          if (typeof data?.conversationId === "string" && data.conversationId.length > 0) {
            conversationId = data.conversationId;
          }
          const type = event?.type;
          if (typeof type === "string" && type.length > 0) {
            frameCount += 1;
            // Semantics (was the task worked on?) and side effects (did
            // anything run?) are separate facts about the same frame. Both are
            // recorded in the ledger; only the first re-arms the semantic
            // layer, because a keep-alive re-arming it would let a zombie
            // stream live forever.
            if (SEMANTIC_FRAME_TYPES.has(type)) {
              noteSemanticFrame(ledger);
              onSemanticProgress();
            }
            if (SIDE_EFFECT_FRAME_TYPES.has(type)) noteSideEffectFrame(ledger, type);
            // ANY typed frame re-arms the BYTE window, keep-alives included: a
            // keep-alive proves the connection is alive, which is all that
            // layer claims. What it does NOT prove is progress — that is the
            // semantic layer's job, and a stream that only pings is caught
            // there once its window expires.
            // `false`: this chunk was already counted by the read itself, and a
            // single chunk may carry several frames — counting again per frame
            // would inflate `receivedBytes` and erase the keep-alive estimate.
            onBytes(0, false);
          }
          if (type === "interaction_pending") {
            // Awaiting approval is a legal pause — neither progress nor a
            // fault, so it is not in the semantic set and does not re-arm the
            // semantic window. The byte window keeps the connection checked
            // while the user decides; a paused turn can still spend its hard
            // cap, which is the intended backstop rather than a budget.
          }
          if (!type) {
            const result = frame?.result;
            if (result && result.status === "error") {
              errorMessage = String(result.error ?? "CatPaw 请求失败");
              backendReportedError = true;
            } else if (result && result.status === "interaction_pending") {
              pendingInteraction = {
                tool: typeof result.toolName === "string" ? result.toolName : null,
                message: typeof result.message === "string" ? result.message : null,
              };
              errorMessage = pendingInteraction.tool
                ? `妙手停在一个工具权限确认上（${pendingInteraction.tool} 工具）。请把 permissionMode 改成 dontAsk 或 bypassPermissions。`
                : "妙手停在一个工具权限确认上。请把 permissionMode 改成 dontAsk 或 bypassPermissions。";
              backendReportedError = true;
            }
            continue;
          }
          switch (type) {
            case "model_chunk": {
              if (postEndWindow) {
                postEndFrames.push(data);
                break;
              }
              yield* processModelChunk(data);
              break;
            }
            case "model_end": {
              // The authoritative message can carry the same signal as the
              // streamed chunks; either shape means the generation stopped
              // without a proper finish.
              if (data?.finished === false || data?.message?.finished === false) {
                sawUnfinishedResponse = true;
              }
              // Decide before anything is settled: the candidates may have come
              // from a streamed `toolCalls` frame, and a call whose arguments
              // never finished must not be executed after a repair.
              decideDriftCutover();
              if (postEndWindow && postEndFrames.length > 0) {
                postEndWindow = false;
                const queued = postEndFrames.splice(0);
                yield* finishResponseBlocks();
                for (const queuedData of queued) yield* processModelChunk(queuedData);
              }
              const message = data.message;
              if (message && Array.isArray(message.content)) {
                for (const block of message.content) {
                  if (!block || typeof block !== "object") continue;
                  // `model_end` carries the authoritative message; feeding it
                  // through the same channel publishes only what the stream had
                  // not delivered yet (normally the held-back tail).
                  if (block.type === "text") {
                    yield* settleReasoning(
                      typeof block.reasoningContent === "string" ? block.reasoningContent : "",
                    );
                    yield* settleText(typeof block.text === "string" ? block.text : "");
                  } else if (block.type === "reasoning") {
                    yield* settleReasoning(typeof block.text === "string" ? block.text : "");
                  }
                }
              }
              // The authoritative structured call list. When the CLI provides
              // it, close any call whose block is still open (the model may
              // have been cut off mid-arguments) and mark the turn as native.
              const native = Array.isArray(data.toolCalls) ? data.toolCalls : null;
              if (native && native.length > 0) {
                // Same candidate recording on the authoritative list; the
                // decision is taken before the blocks are settled, so a call
                // whose arguments never finished cannot be executed repaired.
                noteDriftCandidates(native);
                decideDriftCutover();
                responseSawNativeToolCalls = true;
                for (const call of native) {
                  if (!call || typeof call !== "object") continue;
                  // Same name hygiene as the live frames: a name slot holding
                  // prose is a parse accident — never a call (see
                  // `isPlausibleToolName`).
                  if (typeof call.toolName === "string" && call.toolName !== "" && !isPlausibleToolName(call.toolName)) {
                    malformedCallsSuppressed += 1;
                    continue;
                  }
                  // `model_end.toolCalls` are the raw `tool_use` blocks: they
                  // carry `toolCallId` but no `index`, so the id is the only
                  // stable key — and it is the same key the chunk frames used.
                  const hasCallId = typeof call.toolCallId === "string" && call.toolCallId.length > 0;
                  const key = hasCallId ? call.toolCallId : `end-${randomUUID()}`;
                  const priorState = nativeState.get(key);
                  const priorId = priorState?.id ?? (hasCallId ? call.toolCallId : `catpaw-call-${randomUUID()}`);
                  // An authoritative repeat must not reopen a block that was
                  // already closed, nor a same-name duplicate suppressed before
                  // its first chunk reached the host.
                  if (nativeDone.has(`${key}:${priorId}`)) continue;

                  // The name is resolved at most ONCE per call: `nameRemaps`
                  // counts per-call remaps (the doctor's `工具名归一 ×N`), so a
                  // second resolve here would double the count.
                  const rawCallName = typeof call.toolName === "string" ? call.toolName : "";
                  // P0: the MCP relay shell is never a call. The chunk frames
                  // are already buffered by `emitNativeCallDelta`; without this
                  // branch `model_end` would open a SECOND, fresh block for
                  // `CallMcpTool` (its own state, its own block) even though
                  // every frame of it was held. Route it into the same buffer
                  // and let the response boundary unwrap it.
                  if (isRelayShellToolName(rawCallName) || relayShellCalls.has(key)) {
                    const priorHeld = relayShellCalls.get(key);
                    const entry = {
                      key,
                      id: priorHeld?.id ?? priorId,
                      rawName: rawCallName || priorHeld?.rawName || "",
                      args: priorHeld?.args ?? "",
                    };
                    // `model_end` carries the COMPLETE argument string, so it
                    // replaces the buffered prefix instead of extending it (the
                    // frames already delivered that prefix).
                    if (typeof call.toolParams === "string" && call.toolParams.length > 0) entry.args = call.toolParams;
                    relayShellCalls.set(key, entry);
                    continue;
                  }
                  let resolvedCallName;
                  const resolveOnce = () => {
                    if (resolvedCallName === undefined) {
                      resolvedCallName = rawCallName === "" ? "" : nameResolver.resolve(rawCallName);
                    }
                    return resolvedCallName;
                  };
                  if (typeof call.toolParams === "string" && call.toolParams.length > 0) {
                    const resolvedName = resolveOnce();
                    const canonicalDelta = canonicalArgsText(hostVisibleArgs(resolvedName, rawCallName, call.toolParams));
                    if (resolvedName !== "" && canonicalDelta !== null && !canonicalDelta.startsWith("raw:")) {
                      const fingerprint = `${resolvedName}\u0000${canonicalDelta}`;
                      const card = emittedCallCards.find((candidate) =>
                        candidate.name === resolvedName && !candidate.folded && canonicalCardArgs(candidate) === canonicalDelta,
                      );
                      const priorStarted = priorState ? Boolean(callBlocks.get(priorState.key)?.started) : false;
                      if ((!priorState || !priorStarted) && (publishedCallFingerprints.has(fingerprint) || card)) {
                        if (card) card.folded = true;
                        if (priorState) {
                          priorState.merged = true;
                          priorState.suppressed = true;
                          if (priorState.held) releaseHeldNativeCall(priorState);
                          const priorRec = callBlocks.get(priorState.key);
                          if (priorRec && !priorRec.started) {
                            callBlocks.delete(priorState.key);
                            const at = respBlocks.indexOf(priorRec);
                            if (at >= 0) respBlocks.splice(at, 1);
                          }
                        }
                        nativeDone.add(`${key}:${priorId}`);
                        duplicateCallsSuppressed += 1;
                        continue;
                      }
                    }
                  }

                  let state = priorState;
                  const isNewState = !state;
                  if (!state) {
                    state = {
                      key,
                      id: priorId,
                      // Same alias mapping as the live chunks: `model_end` is
                      // authoritative for the turn, so a `dsh_`-named call has to
                      // land on the real host tool here too.
                      name: resolveOnce(),
                      rawName: rawCallName,
                      publishedArgs: "",
                    };
                    nativeState.set(key, state);
                  } else if (rawCallName !== "") {
                    state.name = resolveOnce();
                    state.rawName = rawCallName;
                  }
                  if (hasCallId) state.id = call.toolCallId;
                  trackNativeCall(state, isNewState);
                  // model_end's toolParams is the FULL arguments string, while
                  // the chunks already published a prefix of it. closeNativeCall
                  // streams only the missing tail into the call's own block.
                  if (typeof call.toolParams === "string" && call.toolParams.length > 0) {
                    const full = call.toolParams;
                    if (full.startsWith(state.publishedArgs)) {
                      state.publishedArgs = full;
                    } else if (state.publishedArgs.length === 0) {
                      // Nothing streamed yet: the whole string is new.
                      state.publishedArgs = full;
                    } else {
                      // A retry rewrote the arguments, so the streamed prefix is
                      // stale. The authoritative string wins outright: keeping
                      // the prefix would execute an old command, and the cutover
                      // that follows leaves no second chance to correct it.
                      state.publishedArgs = full;
                      state.rewritten = true;
                    }
                  }
                  if (state.held) {
                    yield* flushReadyHeldCalls();
                    continue;
                  }
                  // Root cause 1: a `model_end`-only delivery must also claim
                  // its fingerprint, or a repeated end pass would run it again.
                  rememberPublishedCall(state);
                  yield* closeNativeCall(state);
                }
              }
              // The last turn's token stats are the ones the call is billed on;
              // keep the newest and drop any older turn's.
              if (data.contextInfo && typeof data.contextInfo.usage === "object" && data.contextInfo.usage !== null) {
                usageStats = data.contextInfo.usage;
              }
              // A bare-JSON call list: by now the authoritative text has
              // settled the channel, so any candidate still held is final —
              // emit it if it just balanced, and let the stream end release
              // or swallow the rest. Issue 3 (1.15.3): this runs even when
              // structured calls arrived, because the candidate may be a SECOND
              // call the model wrote in prose (not an echo); `echoDrop` only
              // stops a non-call candidate from being printed back.
              yield* emitLiveRawCalls({ echoDrop: responseSawNativeToolCalls });
              // The marker path's own settle, before the response's blocks
              // finalise: the authoritative tail may just have balanced the
              // object the frames cut off, and a still-open card is closed
              // with its repaired arguments instead of waiting on the end
              // pass (which would only re-parse what it already settled).
              yield* settleLiveMarkerCalls();
              // This response's settled prose tails and authoritative call
              // tails all landed on their own blocks above; finalise the
              // response's blocks in index order now (pi-ai's end-of-response
              // shape), and move the settle span past what was just published.
              settleMarks();
              yield* finishResponseBlocks({ resetResponse: false });
              // Blocks are final here, so every captured call is complete and
              // runnable — drop the socket before the CLI can validate it,
              // still 340–600 ms ahead of its validator (measured).
              executeCutover();
              postEndWindow = true;
              break;
            }
            case "model_start": {
              yield* flushPostEndFrames();
              modelCalls += 1;
              // `index` in `model_chunk.toolCalls` numbers the calls of THIS
              // response and restarts at 0 here, so the index -> key map must
              // not survive into the next one.
              nativeResponseKeys = [];
              // This response's settle spans from here on.
              settleMarks();
              // Finalise the previous response's blocks (a no-op when its
              // model_end already did), so each response's blocks keep their
              // own chronological stream order: [thinking 1] [text 1]
              // [call 1] [text 2] …
              yield* finishResponseBlocks();
              break;
            }
            case "turn_start": {
              yield* flushPostEndFrames();
              yield* finishResponseBlocks();
              turnStarts += 1;
              break;
            }
            case "turn_end": {
              yield* flushPostEndFrames();
              settleMarks();
              yield* finishResponseBlocks();
              break;
            }
            case "agent_end": {
              yield* flushPostEndFrames();
              sawAgentEnd = true;
              agentEndReason = data.reason ?? "completed";
              // The round's points cost, when the backend reports it.
              const cost = data.roundInfo?.creditCost;
              if (typeof cost === "string" || typeof cost === "number") creditCost = String(cost);
              // Run-level telemetry the CLI reports on the final frame.
              if (typeof data.totalTurns === "number" && data.totalTurns > 0) totalTurns = data.totalTurns;
              // agent_end can carry final usage; fall back to it when no model_end
              // delivered stats (a run that died before its last model_end).
              if (
                usageStats === null &&
                data.contextInfo &&
                typeof data.contextInfo.usage === "object" &&
                data.contextInfo.usage !== null
              ) {
                usageStats = data.contextInfo.usage;
              }
              break;
            }
            case "agent_error": {
              yield* flushPostEndFrames();
              const raw =
                typeof data.error === "string" ? data.error : (data.error?.message ?? "CatPaw agent 报错");
              errorMessage = /unauthor|forbidden|token|401|403/i.test(raw)
                ? `${raw}（登录态可能已失效，运行 catpaw_login 重新扫码）`
                : raw;
              backendReportedError = true;
              break;
            }
            case "interaction_pending": {
              pendingInteraction = {
                tool: data.toolName ?? (data.tool && typeof data.tool.name === "string" ? data.tool.name : null),
                message: typeof data.message === "string" ? data.message : null,
              };
              errorMessage = pendingInteraction.tool
                ? `妙手停在一个工具权限确认上（${pendingInteraction.tool} 工具${pendingInteraction.message ? `：${pendingInteraction.message}` : ""}），而 DSH 桥接没有权限界面。请把 permissionMode 改成 dontAsk 或 bypassPermissions。`
                : "妙手停在一个工具权限确认上，而 DSH 桥接没有权限界面。请把 permissionMode 改成 dontAsk 或 bypassPermissions。";
              backendReportedError = true;
              break;
            }
            // The CLI reports stop confirmations back over the stream; seeing one
            // means agent.stop actually reached the backend, not just the socket.
            case "agent_stopping":
            case "agent_stopped": {
              stopConfirmed = true;
              break;
            }
            // The backend compacted its own context mid-run: DSH re-renders the
            // full transcript every turn, so this can change what the model saw.
            case "compact_end": {
              compacted += 1;
              break;
            }
            case "compact_failed": {
              compactFailed += 1;
              break;
            }
            // The CLI retried on its own. Counted apart from `agent_restart`
            // for the doctor, but the two spend the SAME pooled budget: from
            // the user's seat both are "the backend started over".
            case "retry": {
              retries += 1;
              yield* noteBackendRetry("retry");
              break;
            }
            // The CLI re-ran a stalled round on its own: this used to be the
            // invisible "keeps thinking" loop the user had to break by hand.
            // Now it is announced, budgeted, and aborts when the budget is out.
            case "agent_restart": {
              backendRetries += 1;
              yield* noteBackendRetry("agent_restart");
              break;
            }
            // Natives are excluded by default, so these should not fire at all;
            // when they do, the model's own loop acted directly on the machine.
            case "tool_execution_start":
            case "tool_execution_progress":
            case "tool_execution_result":
            case "tool_execution_error":
            case "tool_validation_start":
            case "tool_validation_success": {
              nativeToolEvents += 1;
              break;
            }
            case "tool_validation_error": {
              nativeToolEvents += 1;
              // Backstop for a drift the frame-level detector missed (a call that
              // arrived in one shape and was validated before any toolCalls frame
              // reached us). The fake record may already be in the CLI's
              // conversation by now, so this cannot be prevented — but the turn is
              // still cut short (no internal retry loop) and the mapping dropped,
              // so the poison dies with this conversation.
              cutoverOnForeignCalls(
                [String(data?.toolName ?? data?.name ?? data?.tool?.name ?? "?")],
                true,
              );
              break;
            }
            default: {
              // status_update, goal_state_update, artifact_*, round_diff_update,
              // task_*, queue_update, steer_status, resume_*, interaction_interrupt:
              // agent-loop telemetry the bridge intentionally does not render.
              // Remember what showed up so the doctor can prove that nothing
              // unknown was silently dropped.
              unknownEvents.add(String(type));
              break;
            }
          }
        }
        activeChunkLines = null;
      }
    } catch (error) {
      if (!options.signal?.aborted) {
        errorCause = errorCause ?? error;
        // A mid-stream socket death (the backend's connection dropped under us)
        // is a transport fault, not a permanent `PI_AI_ERROR` — but only a turn
        // that never made progress is safe to retry. Tag it before the finish
        // path reads `errorCause.code`.
        if (isTransportStreamError(errorCause)) {
          if (typeof errorCause.code !== "string" || !KNOWN_FAILURE_CODES.has(errorCause.code)) {
            // Emission-time code selection, isomorphic to the timeout family:
            // the verdict comes from the counters as they stand NOW, not from
            // a shared field read later. With progress already on the wire the
            // host must not rerun the step (it would replay a tool that
            // already ran), so the turn reports STREAM_CLOSED(`interrupted`)
            // and the original socket message stays as the cause. Zero
            // progress stays TRANSPORT, which is retryable by design.
            const verdict = classifyTransportFailure({
              semanticFrames: ledger.semanticFrames,
              sideEffects: ledger.sideEffects,
              partialChars: ledger.partialChars,
            });
            errorCause.code = verdict.code;
            if (verdict.kind) errorCause.kind = verdict.kind;
          }
        }
        errorMessage = errorMessage ?? (errorCause?.message ?? String(errorCause));
      }
    } finally {
      cleanup();
      try {
        await reader.cancel();
      } catch {
        // intentional: the reader may already be cancelled; the real error stands
      }
    }

    yield* flushPostEndFrames();

    // Publish whatever the hold-back window kept out of the stream, in live
    // mode: a tail that belongs to the last still-open response continues
    // that response's most recent text block; one that arrives after the
    // response's blocks were finalised opens a FRESH text block after the
    // call cards — which is exactly the chronological order, since that
    // text really did stream in after the calls. It is a new block, not a
    // re-open of a block the host already closed.
    // When the CLI delivered the calls as structured data, any bare JSON the
    // model echoed in its text was swallowed as an echo, not printed.
    // Issue 1 (1.15.3): the tail can still hold an orphan marker block (JSON +
    // closing marker only). Salvage it before publishing — the calls are
    // queued for the tail emit loop below instead of being dropped as prose.
    // Two sources, in order: text whose marker was hidden while it streamed
    // (`orphanMarkerText` — the prose is already on screen, so only new notes
    // come out of this pass), then whatever the hold-back window still retains.
    if (orphanMarkerText.length > 0) {
      for (const entry of orphanMarkerText) {
        const note = absorbOrphanCalls(entry.text, {
          keepProse: false,
          responseScope: entry.responseScope,
        });
        yield* publish("text", note);
      }
      orphanMarkerText = [];
    }
    yield* publish("text", absorbOrphanCalls(gate.flush(responseSawNativeToolCalls), {
      responseScope: responsePublishedFingerprints.length,
    }));

    // Stream the authoritative tail of any structured call whose block is
    // still open — the model may have been cut off mid-arguments. The
    // block-ends happen with the response's finalisation below.
    for (const state of nativeState.values()) {
      yield* closeNativeCall(state);
    }

    // The marker path's settle, before its end pass's parse: a still-open
    // call object (the stream cut it off) is closed with its repaired
    // arguments, and the scanner gets one last pass over the settled text.
    // A no-op when the gate is not in the native marker.
    yield* settleLiveMarkerCalls();

    const splitResponseMarkerBody = (body, { offset = 0, open = "", close = "" } = {}) => {
      const segments = [];
      const objects = extractCompletedCalls(body).calls;
      let start = 0;
      let scan = 0;
      let depth = 0;
      let scope = 0;
      for (const boundary of markerResponseBoundaries) {
        const at = boundary.at + offset;
        if (at < 0 || at > body.length) continue;
        const span = body.slice(scan, at);
        scan = at;
        if (open) depth += span.split(open).length - 1;
        if (close) depth -= span.split(close).length - 1;
        const insideObject = objects.some((item) => item.start < at && at < item.end);
        const insideLiveCall = callStream.live && callStream.live.start < at && at < body.length;
        if (at === start && at < body.length) {
          scope = boundary.response + 1;
        } else if (at > start && at < body.length && depth <= 0 && !insideObject && !insideLiveCall) {
          segments.push({ text: body.slice(start, at), scope });
          start = at;
          scope = boundary.response + 1;
        }
      }
      if (start < body.length) segments.push({ text: body.slice(start), scope });
      return segments;
    };

    const responseScopeAt = (offset) => {
      let scope = 0;
      for (const boundary of markerResponseBoundaries) {
        if (boundary.at > offset) break;
        scope = boundary.response + 1;
      }
      return scope;
    };

    const appendMarkerObjectCalls = (body, offset = 0, tracked = false) => {
      const calls = [];
      for (const item of extractCompletedCalls(body).calls) {
        const alreadyCarded = tracked && markerObjectScopes.has(item.start);
        const scope = tracked && markerObjectScopes.has(item.start)
          ? markerObjectScopes.get(item.start)
          : responseScopeAt(offset + item.end - 1);
        for (const call of parseToolCalls(item.raw, aliases, onNameRemap, extraAliases)) {
          call.responseScope = scope;
          call.alreadyCarded = alreadyCarded;
          calls.push(call);
        }
      }
      return calls;
    };

    const appendScopedCalls = (parser, body, scope) => {
      const calls = parser(body, aliases, onNameRemap, extraAliases);
      for (const call of calls) {
        call.responseScope = scope;
        toolCalls.push(call);
      }
      return calls;
    };

    let toolCalls = [];
    let pendingTrailing = "";
    const payload = gate.payload();
    // The text-marker parsers are the fallback for backends that emit tool
    // calls only as prose. When the CLI handed us structured `toolCalls`
    // (sawNativeToolCalls), the calls were already streamed as native blocks
    // and any marker text in the body is the model echoing the protocol, not
    // a real call — re-parsing it would duplicate the call.
    if (gate.mode === "tool" && payload.open === DSML_OPEN) {
      const remainder = DSML_OPEN + gate.remainder();
      for (const segment of splitResponseMarkerBody(remainder, { offset: DSML_OPEN.length, open: DSML_OPEN, close: "</｜｜DSML｜｜ calls>" })) {
        appendScopedCalls(parseDsmlCalls, segment.text, segment.scope);
      }
      if (toolCalls.length === 0) {
        const fallback = remainder.replace(/<\/?\uFF5C\uFF5CDSML\uFF5C\uFF5C[^>]*>/g, "").trim();
        if (fallback) yield* publish("text", fallback);
      }
      pendingTrailing = payload.trailing ?? "";
    } else if (gate.mode === "tool" && payload.open === BRACKET_OPEN) {
      // This marker has no closing sequence: the call ends where its JSON does,
      // so it is parsed from the accumulated text rather than a delimited body.
      const remainder = BRACKET_OPEN + payload.body;
      for (const segment of splitResponseMarkerBody(remainder, { offset: BRACKET_OPEN.length })) {
        appendScopedCalls(parseBracketCalls, segment.text, segment.scope);
      }
      if (toolCalls.length === 0) {
        const fallback = remainder.trim();
        if (fallback) yield* publish("text", fallback);
      }
      // The call is consumed; nothing after it belongs on screen. Mark the
      // gate "settled" (an adapter-layer sentinel): in this end-pass path the
      // stream's flush() and settleLiveMarkerCalls() have ALREADY run, so this
      // assignment is a defensive invariant, not a live gate — it keeps a
      // future re-entry of a settle/flush path from re-processing a marker the
      // BRACKET branch has already parsed and consumed. If a mode branch is
      // ever added to flush()/settleLiveMarkerCalls(), this early-return
      // semantics must be preserved.
      gate.mode = "settled";
      pendingTrailing = "";
    } else if (gate.mode === "tool" && payload.open === LONGCAT_OPEN) {
      // LongCat's own format: several blocks may follow the first, so the parser
      // sees everything after the opening tag rather than one block.
      const remainder = LONGCAT_OPEN + gate.remainder();
      for (const segment of splitResponseMarkerBody(remainder, { offset: LONGCAT_OPEN.length, open: LONGCAT_OPEN, close: "</longcat_tool_call>" })) {
        appendScopedCalls(parseLongcatCalls, segment.text, segment.scope);
      }
      if (toolCalls.length === 0) {
        const fallback = remainder.replace(/<\/?longcat_[^>]*>/g, "").trim();
        if (fallback) yield* publish("text", fallback);
      }
      pendingTrailing = payload.trailing ?? "";
    } else if (gate.mode === "tool") {
      const allCalls = appendMarkerObjectCalls(payload.body, 0, true);
      toolCalls.push(...allCalls);

      // The MarkerGate captures only the first marker it sees. When the model
      // emits several catpaw_tool_call blocks in one stream, the extras sit in
      // payload.trailing. Split them out so their calls are parsed and emitted
      // as tool blocks instead of leaking to the user as raw <<<...>>> text.
      if (payload.open === TOOL_CALL_OPEN && payload.trailing) {
        const segments = splitTrailingBlocks(payload.trailing);
        const textParts = [];
        const trailingBase = gate.remainder().length - payload.trailing.length;
        let trailingCursor = 0;
        for (const seg of segments) {
          const at = payload.trailing.indexOf(seg.content, trailingCursor);
          trailingCursor = at + seg.content.length;
          if (seg.kind === "text") {
            textParts.push(seg.content);
          } else {
            const absoluteStart = trailingBase + Math.max(0, at);
            const extraCalls = appendMarkerObjectCalls(seg.content, absoluteStart);
            toolCalls.push(...extraCalls);
            if (extraCalls.length === 0 && (seg.content.trim().startsWith("[") || seg.content.trim().startsWith("{"))) {
              malformedBlock = true;
            }
          }
        }
        pendingTrailing = textParts.join("").trim();
      } else {
        pendingTrailing = payload.trailing ?? "";
      }

      if (allCalls.length === 0) {
        const hadClose = textChannel.text.slice(gate.markerIndex + payload.open.length).includes(payload.close);
        const attempt = payload.body.trim();
        if (attempt.startsWith("[") || attempt.startsWith("{")) {
          // A call-shaped block that parsed to nothing: a malformed attempt
          // (duplicated closers, cut-off mid-object, a missing name key),
          // not a quote. Dumping the raw block into the transcript would
          // teach the model the broken format again — and the doctor line
          // keeps the fact on record.
          malformedBlock = true;
          // A balanced object may still sit in the block without owning a
          // card: one the streaming scanner never promoted (its name key is
          // missing or broken, so it emitted no open event). Such an object
          // CANNOT become an executable card — the host drops a card whose
          // `name` is empty, and a nameless object carries no name to
          // salvage — so it is carried by the compact note instead: the
          // model sees the broken attempt plus the malformedBlock doctor
          // line and the next turn's recency signal, and rewrites the block
          // with a real name key. Objects that DID stream a card (their
          // close step kept it on screen with a repaired arguments string)
          // keep the card as their carrier and suppress the note.
          const completed = extractCompletedCalls(payload.body, 0).calls;
          const orphans = completed.filter((item) => !cardedCallStarts.has(item.start));
          // The note is the failure carrier ONLY when no card already is one:
          //   - a nameless balanced object (an orphan) never opened a card, so
          //     the note is all the model gets to act on; and
          //   - a block with no balanced object AND no promoted card at all
          //     (pure prose, or cut off before any name key closed) has no
          //     carrier either.
          // When a promoted card carries the failure — a balanced parse-0 card
          // kept on screen by the close step, or a cut-off card the settle
          // pass repaired and registered — the note is suppressed, so a
          // duplicate model_end (or the end pass after a repaired card) does
          // not re-print it.
          if (orphans.length > 0 || (completed.length === 0 && cardedCallStarts.size === 0)) {
            yield* publish(
              "text",
              `（工具调用块无法解析，未执行任何调用${hadClose ? "" : "——标记块疑似在输出上限处被截断"}。）`,
            );
          }
        } else {
          // No parseable call: the marker pair was quoted in prose (the model
          // summarising the protocol itself) rather than opening a real block.
          // Re-emit the markers verbatim so the quoted text survives.
          const fallback = `${payload.open}${payload.body}${hadClose ? payload.close : ""}`;
          if (fallback) yield* publish("text", fallback);
        }
        // Publish the non-block text from the trailing now; the later
        // `emittedToolBlocks > 0` check would skip it when no calls were emitted.
        if (pendingTrailing) {
          yield* publish("text", pendingTrailing);
          pendingTrailing = "";
        }
      }
    }

    // Finalise the last response's still-open blocks in index order, so the
    // marker tool-call blocks (and any trailing prose) that follow take
    // fresh indices after them.
    yield* finishResponseBlocks();

    // Issue 1 (1.15.3): calls salvaged from orphan marker blocks execute here,
    // in the same pass as the marker/bare-JSON ones — they were dropped
    // entirely before this fix.
    for (const call of orphanCalls) toolCalls.push(call);
    const endPassScopes = new Map();
    for (const call of toolCalls) {
      if (call.alreadyCarded) continue;
      const sig = callSig(call);
      const scope = call.responseScope;
      const seen = typeof scope === "number"
        ? endPassScopes.get(scope) ?? new Set()
        : liveSig;
      if (seen.has(sig) || (typeof scope === "number" && responsePublishedFingerprints[scope]?.has(sig))) {
        duplicateCallsSuppressed += 1;
        continue;
      }
      if (typeof scope === "number") {
        seen.add(sig);
        endPassScopes.set(scope, seen);
      } else {
        liveSig.add(sig);
      }
      yield* emitToolCallBlock(call);
    }

    // Prose the model wrote after the last marker block. For TOOL_CALL_OPEN,
    // pendingTrailing already has the extra marker blocks stripped; for the
    // other marker formats it is the raw trailing as before. It lands on a
    // text block opened after the calls, so it stays last in the order.
    if (emittedToolBlocks > 0 && pendingTrailing) {
      yield* publish("text", pendingTrailing);
      yield* finishResponseBlocks();
    }

    // Token stats and points cost: the harness shows them in the turn's stat
    // readout, and a plugin provider without a usage chunk is the one that
    // looks "unmetered". Emitted before the error/finish paths, because even
    // a failed round already burned its tokens.
    // The CLI's own run-level telemetry: what the backend did behind the answer
    // (how many turns it took, whether it compacted context, how often it
    // retried, whether any native tool loop ran, what unknown events passed
    // by). The common single-turn run stays silent.
    const telemetryBits = [];
    const turnsFinal = totalTurns > 0 ? totalTurns : turnStarts;
    if (turnsFinal > 1) telemetryBits.push(`${turnsFinal} 轮`);
    // Visible on the doctor line: the backend ended a generation without its
    // finish flag, which is the signature behind "the task stopped halfway".
    if (sawUnfinishedResponse) telemetryBits.push("后端未收尾");
    if (modelCalls > 1) telemetryBits.push(`${modelCalls} 次模型调用`);
    if (compacted > 0) telemetryBits.push("上下文被压缩");
    if (compactFailed > 0) telemetryBits.push("压缩失败");
    // Step ⑤/⑥: the two backend counters share ONE budget, so the doctor must
    // show them against that budget instead of as two unrelated tallies.
    const backendSpent = retries + backendRetries;
    if (backendSpent > 0) {
      telemetryBits.push(`后端重试 ${backendSpent}/${maxBackendRetries}（自动重启 ${backendRetries}、传输重试 ${retries}）`);
    }
    if (backendExhausted) telemetryBits.push("后端重试预算耗尽");
    if (repeatedNow.length > 0) {
      // ×N used to mean "N signatures are repeated" — the session behind
      // `重复调用 ×13` had ONE signature at ×62, which read as "13 repeats"
      // and hid the real loop. Report the hottest count, not the class count.
      const hottest = Math.max(...repeatedNow.map((entry) => entry.count));
      // Step ⑥: repetition is a FACT, a loop is a VERDICT, and only the pair
      // "the sliding window keeps repeating itself AND no new tool made
      // progress" earns the verdict. A long answer that re-reads two files
      // while still advancing must never be labelled a loop.
      const loopShape = hottest >= LOOP_REPEAT_REPORT_THRESHOLD && Boolean(streak);
      telemetryBits.push(
        repeatedNow.length > 1 ? `重复调用 ${repeatedNow.length} 类（最长 ×${hottest}）` : `重复调用 ×${hottest}`,
      );
      if (loopShape) telemetryBits.push("疑似循环：滑窗重复率高且无新工具进展");
    }
    // The drift loop the exact-signature counter cannot see: the same tool
    // failing in a row while each retry corrupts the arguments a little more.
    // (Entry-computed: the one transcript scan per round feeds every
    // consumer, so this tail line re-uses it instead of re-scanning.)
    if (streak) telemetryBits.push(`${streak.name} 连续失败 ×${streak.count}`);
    if (nameRemaps > 0) telemetryBits.push(`工具名归一 ×${nameRemaps}`);
    // Root cause 1 telemetry: duplicates the host would otherwise have RUN twice.
    if (duplicateCallsSuppressed > 0) telemetryBits.push(`重复调用已抑制 ×${duplicateCallsSuppressed}`);
    // Parse hygiene: frames whose name slot held prose (never a call).
    if (malformedCallsSuppressed > 0) telemetryBits.push(`非法工具名已丢弃 ×${malformedCallsSuppressed}`);
    if (rawRescues > 0) telemetryBits.push(`裸 JSON 调用已挽回 ×${rawRescues}`);
    // P0 telemetry: `已解包` is an envelope that became the call it wrapped, so
    // the tool ran once under its real name; `已拦截` is an envelope refused as
    // unaddressable (`x`, empty, off-table) — the host saw no failing call.
    if (relayShellUnwrapped > 0) telemetryBits.push(`MCP 外壳已解包 ×${relayShellUnwrapped}`);
    if (relayShellSuppressed > 0) telemetryBits.push(`MCP 外壳已拦截 ×${relayShellSuppressed}`);
    // Issue 1/2 (1.15.3): orphan marker blocks. `已回收` means the call ran
    // after all; `未解析` means it did not — and the doctor line is the only
    // place that difference is allowed to be invisible-looking, never absent.
    if (orphanRescues > 0) telemetryBits.push(`残缺标记块已回收 ×${orphanRescues}`);
    if (orphanLost > 0) telemetryBits.push(`残缺标记块未解析 ×${orphanLost}`);
    if (nativeToolEvents > 0) telemetryBits.push(`原生工具 ×${nativeToolEvents}`);
    // The cutover is a P0 outcome in its own right: it says "the model reached
    // for a structured call, so this turn ended early and the CLI conversation
    // was dropped". Without this line the doctor would show a plain tool-call
    // round and the whole mechanism would be invisible.
    if (driftCutover) {
      const names = driftCutover.names.slice(0, 3).join("/");
      telemetryBits.push(
        `漂移截断（${names}${driftCutover.names.length > 3 ? "…" : ""}` +
          `${driftCutover.late ? "·校验后兜底" : ""}）`,
      );
    }
    if (resultEchoesStripped > 0) telemetryBits.push(`工具结果回声已过滤 ×${resultEchoesStripped}`);
    if (protocolResidueCount > 0) telemetryBits.push(`协议残片 ×${protocolResidueCount}（会话已隔离）`);
    if (emittedToolBlocks > 0) telemetryBits.push(`工具调用块 ×${emittedToolBlocks}`);
    if (nonStringContentFrames > 0) telemetryBits.push(`非字符串正文帧 ×${nonStringContentFrames}`);
    if (malformedBlock) telemetryBits.push("标记块解析失败");
    if (stopConfirmed) telemetryBits.push("后端确认停止");
    if (thinkingOn && !sawReasoningContent && emittedChars.reasoning === 0) {
      telemetryBits.push("思考链未分离（CLI 未传 reasoningContent，思考文本混入正文）");
    }
    if (emittedChars.reasoning > 3000) {
      // Step ⑥: a long chain of thought is INFORMATION, not a diagnosis. The
      // old parenthetical ("可能循环规划") turned every deep-thinking turn into
      // a suspected loop; length now stands alone, and the loop verdict is the
      // repetition+stall test above.
      telemetryBits.push(`思考链 ${emittedChars.reasoning} 字（仅供参考）`);
    }
    if (unknownEvents.size > 0) telemetryBits.push(`未渲染事件 ${[...unknownEvents].slice(0, 4).join("/")}`);
    telemetrySuffix = telemetryBits.length > 0 ? ` · ${telemetryBits.join(" · ")}` : "";

    const usage = usagePayload(usageStats, creditCost);
    if (!options.signal?.aborted && usage) {
      yield { type: "usage", usage };
    }

    if (options.signal?.aborted) {
      // Already recorded by the abort relay, which fires whether the harness
      // closes this generator or keeps pulling from it.
      return;
    }
    if (errorCause) {
      const code = errorCause?.code;
      if (backendReportedError && errorMessage) {
        // The backend's own last report (an agent_error / pending event) is
        // more specific than the transport error that killed the stream; keep
        // both on the finish line so the real cause (e.g. an expired login)
        // is not masked by "fetch failed".
        const original = errorCause?.message ? String(errorCause.message) : String(errorCause);
        const merged = new Error(`${original}（后端最后报告：${errorMessage}）`);
        if (typeof code === "string") merged.code = code;
        // The timeout kind must survive the merge, or a timeout whose stream
        // also carried a backend error report would be filed as a plain error
        // (and lose its `kind=` telemetry).
        if (typeof errorCause?.kind === "string") merged.kind = errorCause.kind;
        errorCause = merged;
      }
      yield* finishError(errorCause, code);
      return;
    }
    if (errorMessage) {
      yield* finishError(new Error(errorMessage));
      return;
    }
    if (sawAgentEnd && agentEndReason === "interaction_pending") {
      const tool = pendingInteraction?.tool;
      const msg = pendingInteraction?.message;
      yield* finishError(
        new Error(
          `妙手停在一个工具权限确认上${tool ? `（${tool} 工具${msg ? `：${msg}` : ""}）` : ""}，而 DSH 桥接没有权限界面。请把 permissionMode 改成 dontAsk 或 bypassPermissions。`,
        ),
      );
      return;
    }
    // `agent_end` can also mean the run died: an agent error, a terminated
    // session, or the turn budget. Reporting that as a normal stop handed the
    // harness half an answer with no indication anything went wrong.
    if (sawAgentEnd && !AGENT_END_OK.has(agentEndReason)) {
      yield* finishError(
        new Error(`CatPaw 提前结束（${agentEndReason}）${emittedChars.text || emittedChars.reasoning ? "，回答可能不完整" : ""}`),
      );
      return;
    }
    if (responseTooLarge) {
      // Runaway generation: aborting is the only sane outcome — a retry would
      // replay the same loop, and letting it run ends with the connection dying
      // anyway (then the host files a non-retryable STREAM_CLOSED for something
      // we could have named precisely).
      const gotMb = (receivedBytes / 1048576).toFixed(1);
      const capMb = Math.round(volumeCapBytes / 1048576);
      const tooLargeError = new Error(
        `CatPaw 这一轮接收的数据量超过上限（${gotMb} MB > ${capMb} MB），已中止；这是防失控生成，不是网络故障`,
      );
      tooLargeError.replaySafe = true;
      yield* finishError(tooLargeError, FAILURE_CODES.streamClosed, { dropMapping: true });
      return;
    }

    if (
      // Zero text blocks and zero tool calls is not a reply, whatever the
      // reasoning column says. Measured twice on live sessions: the backend can
      // end a generation early leaving only thinking, and — worse — the marker
      // text can surface as a bogus tool name (`catpaw_tool_call>>>`) which the
      // CLI then validates, fails, and reports. The cutover that stops that
      // churn must NOT turn the round into a clean stop, or the host closes the
      // turn as `completed` with nothing to show. So the guard that used to
      // spare cut-over rounds is gone: with no blocks delivered there are no
      // side effects either way, and EMPTY_RESPONSE keeps the step retryable.
      emittedChars.text === 0 &&
      emittedToolBlocks === 0
    ) {
      const emptyError = new Error(
        sawUnfinishedResponse
          ? "CatPaw 这一轮没有正常收尾，也没有返回内容"
          : "CatPaw 没有返回任何内容",
      );
      // No text block and no tool call ever reached the host, so a replay can
      // only repeat thinking. Saying so keeps the code retryable instead of
      // being downgraded to STREAM_CLOSED by the partial-output ledger.
      emptyError.replaySafe = true;
      // And the replay must start CLEAN. The CLI's stored history now carries
      // this dangling attempt — thinking with no content and no result — and
      // measured behaviour is that an in-place retry continues that thought and
      // stops the same way (one real step needed three identical attempts).
      // `dropMapping` makes finishError delete the mapping rather than write a
      // dirty marker, so the host's retry opens a fresh conversation.
      yield* finishError(emptyError, FAILURE_CODES.empty, { dropMapping: true });
      return;
    }
    // What the doctor can say about this round: how much the model thought,
    // and what it cost. "Thinking on but no reasoning came back" is the
    // exact answer to "why is there no thinking chain" for a round whose
    // backend did not surface one. (LongCat-2.5 used to be the standing
    // example; as of 2026-11-12 its backend streams reasoningContent, so a
    // normal deep-thinking round now shows 思考链 N 字 instead.)
    const cost = Number(creditCost);
    const extras = [];
    if (thinkingOn && emittedChars.reasoning > 0) extras.push(`思考链 ${emittedChars.reasoning} 字`);
    else if (thinkingOn) extras.push("已开思考，模型未返回思考链");
    if (creditCost !== null && creditCost !== undefined && Number.isFinite(cost)) {
      extras.push(`积分 ${cost}`);
    }
    const suffix = extras.length > 0 ? ` · ${extras.join(" · ")}` : "";
    // A clean finish is the only moment the mapping may be written: the CLI
    // conversation now holds a fully-finished run, and the transcript prefix
    // it contains is exactly `messages` up to now — so the next call's
    // delta can be validated against this very hash. An auxiliary request
    // (`requestPurpose`) runs on a CLI conversation of its own, so writing it
    // here would hijack the live thread's mapping with someone else's prefix.
    if (driftCutover || protocolResidueCount > 0) {
      // The cutover leaves the CLI conversation half-run and — on the late
      // backstop path — possibly already holding one fake failure record; a
      // residue finding means its stored history now carries marker fragments.
      // Either way it must never be continued: forgetting it sends the next
      // round to a fresh conversation, which is what the host needs (it
      // re-renders the full transcript, real tool results included), and it is
      // the only way to stop the backend replaying those fragments as examples.
      if (key && index && !requestPurpose && sameAccountAsPlan()) index.forget(key);
    } else if (key && index && !requestPurpose && sameAccountAsPlan() && (conversationId || conversationIdParam)) {
      index.set(key, {
        key,
        conversationId: conversationId || conversationIdParam,
        sentCount: messages.length,
        boundaryHash: boundaryHash(messages, messages.length),
        catalogHash,
        ok: true,
        at: Date.now(),
      });
    }
    record(
      emittedToolBlocks > 0 ? "tool-calls" : "stop",
      (emittedToolBlocks > 0 ? `${emittedToolBlocks} 个工具调用` : `${emittedChars.text} 字`) +
        suffix +
        telemetrySuffix +
        continuityTagLine +
        contextTagLine +
        imageNote,
      [
        ...(rawRescues > 0 ? [{ id: "raw_json", count: rawRescues }] : []),
        ...(malformedBlock ? [{ id: "malformed_block" }] : []),
        // P2: a suppressed relay shell is a protocol failure of the same family
        // — the model addressed a name the host does not have. It is what earns
        // the next round a fresh restatement of the contract.
        ...(relayShellSuppressed > 0 ? [{ id: "unknown_tool", count: relayShellSuppressed }] : []),
        // The cutover earns the NEXT round an explicit correction: the model
        // reached for a syntax the CLI would have failed, so the contract is
        // restated before anything else.
        ...(driftCutover
          ? [{
              id: "tool_drift",
              count: 1,
              names: driftCutover.names.join(", "),
            }]
          : []),
        // Fragments that reached prose would otherwise be replayed as an
        // example; the session is dropped, and this restates the format.
        ...(protocolResidueCount > 0
          ? [{ id: "protocol_residue", count: protocolResidueCount }]
          : []),
      ],
    );
    yield { type: "finish", reason: { kind: emittedToolBlocks > 0 ? "tool-calls" : "stop" } };
  }
}
