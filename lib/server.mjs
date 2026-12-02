import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_CLI,
  STANDALONE_CLI,
  classifyCliBinary,
  debugLog,
  packagedCliCandidates,
  readAuth,
} from "./config.mjs";
import { mergedModel } from "./catalog.mjs";
import { findModelEntry, isModelFree } from "./models.mjs";
import { isRelayShellToolName, RELAY_SHELL_TOOL_NAMES } from "./tool-protocol.mjs";

/**
 * P1: names that must never reach the model, independent of every setting.
 *
 * Two groups. The MCP relay shell (`CallMcpTool`) is the one the model reached
 * for twelve times in one session — it is registered by the CLI's own MCP
 * client, so it does not exist when `excludeNativeTools` is resolved and it can
 * survive a `server.configure` that only repeats that list. The rest are the
 * CLI's own PascalCase equivalents of the harness tools; they are excluded for
 * the same reason the seed list is: one name must mean one implementation.
 */
const FORCED_EXCLUDE_NATIVE_TOOLS = Object.freeze([
  ...RELAY_SHELL_TOOL_NAMES,
  "Read",
  "Write",
  "Edit",
  "Bash",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Task",
  "TodoWrite",
  "NotebookEdit",
]);


const START_TIMEOUT_MS = 60000;
const START_OUTPUT_TAIL_CHARS = 8192;
const WINDOWS_CLI_PATH_ENV = "DSH_CATPAW_CLI_PATH";

/**
 * Warm-up probe: a real turn against the backend, using a free model, so the
 * upstream connection is established before the user's next message arrives.
 *
 * Why a real turn and not a health check: the cold-start cost is not in the
 * CLI's local listener but in the TLS/HTTP handshake with the model backend,
 * which only a real turn triggers. Measured on LongCat-2.5: a cold first turn
 * takes ~21s to first text, a warm one ~4s. The probe pays that 21s once,
 * early, instead of on the user's first message.
 *
 * The candidate model is LongCat-2.5. It is probed only while the merged
 * configured/live catalogue still marks it explicitly free, so an upstream
 * price change cannot turn this background request into a paid one.
 */
const WARM_MODEL = 107; // LongCat-2.5 (was 10002544, re-keyed upstream 2026-11)
const WARM_PROBE_TEXT = "hi";
const WARM_TIMEOUT_MS = 60_000;
// The `agent_end` reasons that mean "the probe run finished normally" — the
// same set the adapter treats as clean. A probe that ends any other way
// (an error, a terminated session) must not pin its conversation: the next
// sweep would keep re-attaching to a half-run, dead-end conversation.
const WARM_END_OK = new Set(["completed", "end_turn", "stop"]);
// The probe's working directory. A stable path under the account's own data
// folder, not a per-process mkdtemp: the CLI stores each conversation in a
// per-directory project folder, and a fresh mkdtemp made every 妙手 install
// (and every DSH restart) its own junk conversation, while a stable folder
// lets the warm-up REUSE one small conversation — the probe then costs the
// backend's cache instead of a fresh handshake every time.
const WARM_DIR = (() => {
  try {
    const stable = join(homedir(), ".meituan-catpaw", "dsh-bridge-warmup");
    mkdirSync(stable, { recursive: true });
    return stable;
  } catch {
    return mkdtempSync(join(tmpdir(), "catpaw-warmup-"));
  }
})();
// One warm-up conversation, reused across sweeps and restarts: the probe
// passes its id so the CLI continues the same small stored conversation.
const WARM_CONVERSATION_FILE = join(WARM_DIR, ".warmup-conversation");
function warmupConversationId() {
  try {
    const text = readFileSync(WARM_CONVERSATION_FILE, "utf8").trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}
function rememberWarmupConversation(conversationId) {
  if (!conversationId) return;
  try {
    writeFileSync(WARM_CONVERSATION_FILE, conversationId + "\n", { mode: 0o600 });
  } catch {
    // intentional: the warm-up hint is a cache; failure costs one cold start
  }
}

/**
 * Where the one reusable warm-up conversation lives. Exported as a mutable
 * object so tests can point both sides at scratch state instead of the
 * account's real `~/.meituan-catpaw` folder.
 */
export const warmupConversationStore = {
  load: warmupConversationId,
  remember: rememberWarmupConversation,
};

/**
 * How often to re-prime the CLI while it sits idle, and the floor below which
 * the sweep is skipped entirely. A long-idle CLI has usually had its upstream
 * socket reaped by the OS or the gateway, so the next real turn pays a cold
 * reconnect on top of the agent loop's own start-up. Pinging inside the window
 * keeps that socket warm.
 *
 * The window is deliberately generous: the probe costs one tiny request, but a
 * sweep that runs too often is a background load the user never asked for.
 */
const WARM_REARM_MS = 45_000;
// Idle sweeps back off. Right after real traffic a probe keeps the upstream
// socket hot, but a socket left alone for minutes is reaped by the OS/gateway
// anyway, so re-probing forever at the floor buys little: a fixed 45 s window
// was measured firing ~750 probes in seven hours on an idle machine, each one a
// model request plus a registry touch on the pinned warm-up record.
const WARM_REARM_LADDER_MS = [45_000, 120_000, 300_000, 600_000];
const WARM_SWEEP_INTERVAL_MS = 15_000;
// How long an open transient discovery failure stays quiet before the sweep
// may retry it on the live server; a success clears the record, so this gate
// only bounds the RPC churn against a wedged CLI.
const DISCOVERY_RETRY_MS = 30_000;
// How long a REAL turn will sit behind a background warm-up probe before it
// gives up on it. The probe is best-effort maintenance: its own ceiling is
// WARM_TIMEOUT_MS (60s), and inheriting that as a user's dead air is exactly
// the 『卡住但没有任何提示』 complaint. A warm probe settles in well under
// this; a cold one keeps running on its own and the turn proceeds without it.
// Waiting at all (rather than racing the probe) keeps the documented rule that
// a ping never competes with real traffic.
const WARM_WAIT_MAX_MS = 2_000;

/**
 * Wait for a best-effort background task without letting it own the caller.
 *
 * Three ways out, whichever comes first: the task settles, `signal` aborts, or
 * `maxMs` passes. A rejection from the task is swallowed here — the callers
 * treat these tasks as maintenance, and their own paths already handle the
 * real failure — but an abort is re-thrown so the caller's contract holds.
 */
async function waitBriefly(promise, signal, maxMs) {
  if (!promise) return false;
  let timer;
  let onAbort;
  let gaveUp = false;
  const bail = new Promise((resolve) => {
    timer = setTimeout(() => {
      gaveUp = true;
      resolve();
    }, maxMs);
    // A maintenance wait must never be what keeps the process alive.
    timer.unref?.();
    if (signal) {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    await Promise.race([promise.then(() => undefined, () => undefined), bail]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  signal?.throwIfAborted();
  return gaveUp;
}

/** Everything the spawned CLI caches from its environment, in comparable form. */
function launchSignature(settings, token) {
  // `excludeAllNative` is part of the signature even though it is derived
  // from `excludeNativeTools`: switching the user's intent from "exclude
  // everything (patch the live remainder in)" to "exclude exactly this list"
  // changes what discovery is allowed to do, so a changed intent restarts.
  return JSON.stringify([
    settings.baseURL,
    settings.cliPath,
    token,
    settings.excludeNativeTools,
    settings.exposedNativeTools,
    settings.excludeAllNative,
  ]);
}

/**
 * Owns one `catpaw-cli server` child process.
 *
 * The CLI defaults its cloud endpoint to an address that is unreachable from a
 * normal network, and it reads no harness settings. We therefore pass the same
 * per-launch config the desktop app injects: the reachable endpoint plus the
 * passport token from `~/.meituan-catpaw/auth.json`.
 */
export class CatPawServer {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.url = null;
    this.proc = null;
    this.shellSpawn = false;
    this.ready = null;
    this.readyProc = null;
    // Monotonic lifetime counter: stopping/replacing a process invalidates
    // continuations from its start and discovery promises.
    this.generation = 0;
    // External stops also invalidate queued acquisition; config-change stops
    // intentionally do not, so their current maintenance run can reinitialize.
    this.stopGeneration = 0;
    this.token = null;
    this.uid = "";
    this.signature = "";
    // Calls currently streaming through this process. A config change is only
    // applied while it is zero, so a restart never cuts into another call.
    this.inflight = 0;
    // Tail of the zero-inflight maintenance queue. Calls that arrive while a
    // call is already streaming bypass it; calls that arrive during maintenance
    // wait their turn and then take a slot without repeating that maintenance.
    this.maintenanceQueue = null;
    this.maintenanceVersion = 0;
    // Idle warm-up: when the CLI was last touched, and the periodic sweep that
    // re-primes it. Both are cleared on stop so a restarted server does not
    // inherit a stale timer.
    this.lastTouchMs = 0;
    this.warmSweep = null;
    this.warmupInFlight = null;
    this.warmupController = null;
    // How many idle probes have run since the last real turn; indexes
    // {@link WARM_REARM_LADDER_MS}.
    this.warmIdleLevel = 0;
    // The live native-tool surface, learned from the CLI itself once this
    // server is up: `agent.getAvailableTools` returns what the model can
    // actually call, which a hardcoded list gets wrong the moment the build
    // adds a tool. `autoExcluded` is the difference the bridge patched away.
    // A transient discovery failure stays retriable; its record is for the
    // doctor. All of this state belongs to one spawned CLI lifetime.
    this.#resetDiscoveryState();
  }

  /**
   * Take a slot for one streaming call. Must run while the count is still zero,
   * otherwise the staleness check below can never fire: the very call that
   * would apply a new credential would already be counted as in flight.
   */
  async acquire(signal) {
    signal?.throwIfAborted();
    const stopGeneration = this.stopGeneration;
    const assertCurrent = () => {
      if (stopGeneration !== this.stopGeneration) {
        throw new Error("catpaw-cli server stopped or was replaced while waiting to acquire");
      }
    };
    // Bounded AND abortable: a stop must not queue behind a probe, and a probe
    // that outlives the cap must not become the turn's latency.
    if (this.warmupInFlight) {
      const stillProbing = await waitBriefly(this.warmupInFlight, signal, WARM_WAIT_MAX_MS);
      // A probe that outlived the cap is ABANDONED, not raced: one CLI runs
      // one agent turn at a time, so letting the turn start beside it is the
      // exact competition the idle sweep was written to avoid. Aborting costs
      // nothing the turn would not pay anyway — the connection the probe was
      // warming is needed for real traffic now.
      if (stillProbing) this.warmupController?.abort();
    }
    assertCurrent();
    signal?.throwIfAborted();
    if (this.discoveryInFlight) await this.discoverNativeTools(signal);
    assertCurrent();
    if (this.inflight > 0) {
      signal?.throwIfAborted();
      this.assertNativeToolSafety(this.getSettings());
      this.inflight += 1;
      this.touch();
      return;
    }

    // Keep maintenance serialized even when its caller cancels: the shared
    // operation finishes, but the cancelled caller never takes a slot.
    const previous = this.maintenanceQueue ?? Promise.resolve();
    const maintenanceVersion = this.maintenanceVersion;
    const run = (async () => {
      await previous;
      signal?.throwIfAborted();
      assertCurrent();
      if (this.inflight === 0 && maintenanceVersion === this.maintenanceVersion) {
        if (this.discoveryInFlight) await this.discoverNativeTools();
        assertCurrent();
        await this.refreshIfStale({ fromMaintenance: true });
        assertCurrent();
        const revived = await this.reviveIfHung();
        assertCurrent();
        if (this.discoveryInFlight) await this.discoverNativeTools();
        assertCurrent();
        if (!this.initializationDone && !revived) await this.ensure();
        assertCurrent();
        this.maintenanceVersion += 1;
      }
      this.assertNativeToolSafety(this.getSettings());
      signal?.throwIfAborted();
      assertCurrent();
      this.inflight += 1;
      this.touch();
    })();
    const tail = run.then(() => undefined, () => undefined);
    this.maintenanceQueue = tail;
    void tail.then(() => {
      if (this.maintenanceQueue === tail) this.maintenanceQueue = null;
    });
    if (!signal) return await run;

    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await Promise.race([run, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * A call that ended in a transport or timeout failure may have talked to a
   * CLI that is still alive to the OS but wedged inside: its url is still
   * bound, every retry lands on the dead process, and the only recovery is a
   * DSH restart. So when the last recorded outcome (`lastCall`, written by
   * the adapter on every finished call) is such a failure, ask the local
   * listener once — 3s budget, `ping`'s own catch semantics — before taking
   * the slot: a dead listener kills the process tree and `ensure()` re-spawns
   * it, so the retry lands on a fresh CLI; a live listener changes nothing
   * and the call proceeds as before. The success path pays zero delay: with
   * no recorded failure this is one field read.
   */
  async reviveIfHung() {
    const generation = this.generation;
    const proc = this.proc;
    const last = this.lastCall;
    if (!last || (last.outcome !== "timeout" && last.outcome !== "error")) return;
    if (!this.url) return; // nothing to probe: ensure() (re)spawns anyway
    const probe = await this.ping();
    if (generation !== this.generation || proc !== this.proc) {
      throw new Error("catpaw-cli server stopped or was replaced while probing a hung process");
    }
    if (probe.up) return;
    const settings = this.getSettings();
    debugLog(settings.debug, "catpaw-cli unresponsive after", last.outcome, "— killing the wedged process");
    const old = this.proc;
    // Clear the shared slot BEFORE the kill, exactly like `stop()`: the old
    // process's late `exit` then sees `this.proc` no longer point at it, and
    // the identity-guarded handler (see `spawnServer`) turns it into a no-op,
    // so it cannot blank a freshly re-spawned CLI out from under it.
    this.generation += 1;
    const replacementGeneration = this.generation;
    this.url = null;
    this.proc = null;
    this.ready = null;
    this.readyProc = null;
    // Abort and forget the old discovery before a replacement can join it.
    this.#resetDiscoveryState();
    // Decide whether a kill is even due before issuing one: a process that was
    // already killed (e.g. by `fail`) only needs reaping, not another signal.
    const needsKill = old && !old.killed;
    if (needsKill) {
      this.killTree(old);
      // Bound the wait for the old process to actually exit — a belt-and-
      // suspenders step now that the exit handler is identity-guarded, but
      // it still keeps the re-spawn from racing the old process's teardown.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        old.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (replacementGeneration !== this.generation) {
      throw new Error("catpaw-cli server stopped or was replaced while killing a hung process");
    }
    await this.ensure();
    return true;
  }

  end() {
    this.inflight = Math.max(0, this.inflight - 1);
    this.touch();
  }

  /** Mark the CLI as freshly used, so the warm-up sweep skips its next window. */
  touch() {
    this.lastTouchMs = Date.now();
    // Real traffic restarts the backoff: the next idle probe comes quickly
    // again, because that is when a socket is worth keeping.
    this.warmIdleLevel = 0;
  }

  /** Current idle gate, growing with each consecutive idle probe. */
  warmRearmWindow() {
    const level = Math.min(this.warmIdleLevel ?? 0, WARM_REARM_LADDER_MS.length - 1);
    return WARM_REARM_LADDER_MS[level];
  }

  /**
   * Prime the CLI's upstream connection so the next real turn does not pay a
   * cold reconnect. Best-effort and self-gated: at most one probe per
   * {@link WARM_REARM_MS}, and a failure never surfaces to the caller — the
   * next call pays its own handshake either way.
   *
   * The probe is a real `agent.start` turn against the free LongCat model,
   * not a local health check: the cold-start cost lives in the backend
   * handshake, which only a real turn triggers. It continues one small
   * stored conversation (the id is kept next to WARM_DIR), so each sweep
   * reuses a cached backend prefix instead of minting a fresh transcript.
   */
  async warmup() {
    if (this.warmupInFlight) return this.warmupInFlight;

    // Defer the body by one microtask so the single-flight promise is visible
    // before any settings/store/fetch seam can re-enter warmup().
    const probe = Promise.resolve().then(async () => {
      let settings;
      let warmupController;
      const generation = this.generation;
      try {
        settings = this.getSettings();
        const now = Date.now();
        if (settings.warmup === false) return;
        if (this.lastTouchMs > 0 && now - this.lastTouchMs < this.warmRearmWindow()) return;
        if (!this.url || this.inflight > 0 || this.maintenanceQueue) return;
        this.assertNativeToolSafety(settings);
        // Discovery reconfigures the live server. Never run a model turn while
        // that is pending, and do not probe before the initial discovery has
        // reached a terminal state (success or permanent method-missing).
        if (!this.discoveryDone || this.discoveryInFlight) return;
        const model = mergedModel(findModelEntry(settings.models, WARM_MODEL), settings);
        if (!isModelFree(model)) return;
        // ...and climb one rung of the idle ladder: the longer the CLI has been
        // left alone, the less a fresh probe can still be worth. Computed before
        // `touch()` because touch() restamps real usage and resets the level.
        const nextWarmIdleLevel = Math.min(
          (this.warmIdleLevel ?? 0) + 1,
          WARM_REARM_LADDER_MS.length - 1,
        );
        this.touch();
        this.warmIdleLevel = nextWarmIdleLevel;
        const base = this.url;
        // Reuse one small conversation across sweeps and restarts: its stored
        // prefix is what the backend already caches, so a sweep costs a cache
        // read instead of a fresh stored transcript. A stored id the CLI no
        // longer knows (a re-login to another account) is simply ignored.
        const reusedId = warmupConversationStore.load();
        const params = {
          content: [{ type: "text", text: WARM_PROBE_TEXT }],
          directory: WARM_DIR,
          permissionMode: settings.permissionMode,
          config: { model: WARM_MODEL },
        };
        if (reusedId) params.conversationId = reusedId;
        warmupController = new AbortController();
        this.warmupController = warmupController;
        const response = await fetch(`${base}/api`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "agent.start",
            params,
            stream: true,
            id: randomUUID(),
          }),
          signal: AbortSignal.any([warmupController.signal, AbortSignal.timeout(WARM_TIMEOUT_MS)]),
        });
        if (!response.ok) {
          debugLog(settings.debug, "catpaw-cli warm-up: HTTP", response.status);
          return;
        }
        // Run the probe to completion. Cancelling early would close the very
        // connection the probe exists to establish, forcing the next real turn
        // to handshake again — measured: a cancelled probe made the following
        // turn slower (15.4s vs 5.3s for a straight cold turn).
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let sawAgentEnd = false;
        let agentEndReason = null;
        let observedId = null;
        while (!sawAgentEnd) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith("data:")) continue;
            try {
              const frame = JSON.parse(t.slice(5).trim());
              const event = frame?.event && typeof frame.event === "object" ? frame.event : frame;
              const data =
                event?.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : event;
              if (typeof data?.conversationId === "string" && data.conversationId.length > 0) observedId = data.conversationId;
              if (event?.type === "agent_end") {
                sawAgentEnd = true;
                // An absent reason counts as clean, mirroring the adapter.
                agentEndReason = data?.reason ?? "completed";
              }
            } catch {
              // intentional: a malformed probe frame ends the sweep for this tick
            }
          }
        }
        await reader.cancel().catch(() => {});
        // Only pin a conversation the probe actually finished: a probe whose
        // agent_end reports an error left a half-run conversation, and the next
        // sweep must not keep re-attaching to it. A stopped/replaced server
        // must not carry the old account's conversation into its successor.
        if (generation === this.generation && sawAgentEnd && WARM_END_OK.has(agentEndReason)) {
          warmupConversationStore.remember(observedId);
        }
        debugLog(settings.debug, "catpaw-cli warm-up: upstream connection established");
      } catch (error) {
        debugLog(settings?.debug, "catpaw-cli warm-up failed:", error?.message ?? error);
      } finally {
        if (warmupController && this.warmupController === warmupController) this.warmupController = null;
      }
    });
    this.warmupInFlight = probe;
    try {
      return await probe;
    } finally {
      if (this.warmupInFlight === probe) this.warmupInFlight = null;
    }
  }

  /**
   * Start the idle sweep. One interval per server instance; it is cleared by
   * `stop()` and re-armed by `ensure()`, so a config-change restart cannot
   * accumulate timers.
   */
  startWarmSweep() {
    if (this.warmSweep) return;
    this.warmSweep = setInterval(() => {
      void this.warmup().catch(() => {});
      this.maybeRetryDiscovery();
    }, WARM_SWEEP_INTERVAL_MS);
    // A warm-up timer must never keep the process alive on its own: when the
    // harness tears the plugin down, `stop()` clears it, but an unref'd timer
    // also lets a lone plugin process exit cleanly.
    this.warmSweep.unref?.();
  }

  async ensure(signal, { allowUnsafeNativeTools = false } = {}) {
    signal?.throwIfAborted();
    const generation = this.generation;
    let ready = this.ready;
    if (!this.url) {
      if (!ready) {
        const starting = this.start().catch((error) => {
          // A late rejection from an old start must not clear a replacement's
          // ready promise. The closure compares the exact installed promise.
          if (this.ready === starting) this.ready = null;
          throw error;
        });
        this.ready = starting;
        ready = starting;
      }
      await ready;
      signal?.throwIfAborted();
      if (generation !== this.generation || ready !== this.ready || !this.url) {
        throw new Error("catpaw-cli server stopped or was replaced while starting");
      }
    }
    if (!this.initializationDone) {
      // A cancelled cold-start waiter may leave the shared process running but
      // never reach discovery. The next caller must finish that one-time safety
      // initialisation instead of treating a published URL as fully ready.
      await this.discoverNativeTools(signal);
      signal?.throwIfAborted();
      if (generation !== this.generation || ready !== this.ready || !this.url) {
        throw new Error("catpaw-cli server stopped or was replaced while starting");
      }
      // Only arm the sweep after discovery: warmup is also gated on discovery,
      // so a background model turn can never race server.configure.
      this.startWarmSweep();
      this.initializationDone = true;
    }
    if (!allowUnsafeNativeTools) this.assertNativeToolSafety(this.getSettings());
    return this.url;
  }

  assertNativeToolSafety(settings) {
    const included = settings.exposedNativeTools ?? [];
    const verified = Array.isArray(this.visibleNativeTools)
      && this.visibleNativeTools.every((name) => typeof name === "string" && name.length > 0);
    if (included.length > 0) {
      if (!verified) {
        throw new Error("安全拒绝调用：catpaw-cli 原生工具表面尚未验证；请更新 CLI 或检查 exposedNativeTools 配置");
      }
      const outside = this.visibleNativeTools.filter((name) => !included.includes(name));
      if (outside.length > 0) {
        throw new Error(
          `安全拒绝调用：catpaw-cli 原生工具白名单之外仍可见 ${outside.join(", ")}；请更新 CLI 或检查 exposedNativeTools 配置`,
        );
      }
      return;
    }
    if (
      settings.excludeAllNative === true &&
      (!verified || this.visibleNativeTools.length > 0)
    ) {
      const detail = verified && this.visibleNativeTools.length > 0
        ? `排除原生工具后仍可见 ${this.visibleNativeTools.join(", ")}`
        : "原生工具表面尚未验证";
      throw new Error(
        `安全拒绝调用：catpaw-cli ${detail}；请更新 CLI 或检查 excludeNativeTools 配置`,
      );
    }
  }

  /** Reset all discovery state that belongs to the current CLI process. */
  #resetDiscoveryState() {
    this.discoveryController?.abort();
    this.discoveryController = null;
    this.discoveryInFlight = null;
    this.discoveryDone = false;
    this.initializationDone = false;
    this.discoveryFailure = null;
    this.nativeTools = null;
    this.visibleNativeTools = null;
    this.autoExcluded = [];
    this.relayShellLeak = [];
  }

  /**
   * Ask the running CLI which native tools it actually offers, and make sure
   * the bridge's intent holds against that live answer.
   *
   * The launch-time `excludeTools`/`includeTools` list is a seed — correct for
   * the build it was measured on, stale the moment the CLI ships a new tool
   * (it has happened: beta.57 added `docs_search` / `fetch_docs` /
   * `km_search` / `powershell`, none of which the nineteen-name seed knew,
   * and `powershell` is a full shell). `agent.getAvailableTools` is the
   * authoritative surface; `server.configure` applies the fix to the running
   * process, no restart. Best-effort throughout: a CLI that predates the
   * query simply keeps its seed behaviour.
   *
   * Records on the instance for the doctor:
   *   - `nativeTools`: the names still visible after the launch config was
   *     applied (the leak a new build may have opened);
   *   - `visibleNativeTools`: what the model actually sees after the bridge's
   *     own patch (empty under the exclude-everything default);
   *   - `autoExcluded`: the names the bridge's patch removed, i.e. live
   *     tools the user's exclusion list did not already name.
   */
  async discoverNativeTools(signal) {
    signal?.throwIfAborted();
    if (this.discoveryDone) return;
    const waitingGeneration = this.generation;
    if (this.warmupInFlight) await this.warmupInFlight;
    signal?.throwIfAborted();
    if (waitingGeneration !== this.generation) {
      throw new Error("catpaw-cli server stopped or was replaced while waiting for warm-up");
    }
    if (this.discoveryDone) return;
    let discovery = this.discoveryInFlight;
    if (!discovery) {
      const generation = this.generation;
      const proc = this.proc;
      const controller = new AbortController();
      this.discoveryController = controller;
      const isCurrent = () => generation === this.generation && (!proc || proc === this.proc);
      let settings;
      discovery = (async () => {
        try {
          settings = this.getSettings();
          // Both restrictive intents are verified against a fresh read. An
          // explicit exclude array remains the user's own unmodified choice.
          const included = settings.exposedNativeTools ?? [];
          const excluded = settings.excludeNativeTools ?? [];
          const whitelist = included.length > 0;
          const shouldClose = whitelist || settings.excludeAllNative === true;
          const readVisible = async () => {
            const reported = await this.requestRaw("agent.getAvailableTools", {}, { timeoutMs: 10000, signal: controller.signal });
            const list = Array.isArray(reported) ? reported : reported?.tools;
            // A shape we do not recognize (a scalar, a missing `tools` field, …)
            // is not an empty surface: throwing lands in the catch below, which
            // records it as transient and falls back to `nativeTools` instead of
            // silently treating the model's tool list as `[]`.
            if (!Array.isArray(list)) throw new Error("agent.getAvailableTools: unexpected result shape");
            const names = list.map((tool) => {
              if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
                throw new Error("agent.getAvailableTools: invalid tool entry");
              }
              const name = tool.toolUseName ?? tool.name;
              if (typeof name !== "string" || name.length === 0) {
                throw new Error("agent.getAvailableTools: invalid tool entry");
              }
              return name;
            });
            return [...new Set(names)];
          };
          const visible = await readVisible();
          if (!isCurrent()) return;
          this.nativeTools = visible;
          // (The transient-failure record is retired only at a genuine success
          //  below — not here, so a later `server.configure` hiccup still counts.)
          const bounded = whitelist
            ? visible.every((name) => included.includes(name))
            : visible.length === 0;
          if (!shouldClose || bounded) {
            this.visibleNativeTools = visible;
            this.autoExcluded = [];
            // P1: an empty surface is the honest answer, but a relay shell seen
            // here would mean the CLI is already offering it before configure —
            // record it, so the doctor never reports "0 个" over a live shell.
            this.relayShellLeak = visible.filter(isRelayShellToolName);
            this.discoveryFailure = null; // a clean surface retires the open record
            this.discoveryDone = true;
            return;
          }
          // Close the leak, then verify: configure succeeding alone does not
          // prove the CLI applied the whitelist or exclusion. The forced list is
          // appended unconditionally in exclude mode — `visible` is a
          // before-configure snapshot and the relay shell is injected by the
          // CLI's MCP client, so it need not appear in it.
          const forcedExcluded = FORCED_EXCLUDE_NATIVE_TOOLS.filter((name) => !included.includes(name));
          const patch = whitelist
            ? { includeTools: [...included] }
            : { excludeTools: [...new Set([...excluded, ...forcedExcluded, ...visible])] };
          await this.requestRaw("server.configure", { config: patch }, { timeoutMs: 10000, signal: controller.signal });
          if (!isCurrent()) return;
          const finalVisible = await readVisible();
          if (!isCurrent()) return;
          this.visibleNativeTools = finalVisible;
          this.autoExcluded = visible.filter(
            (name) => !(whitelist ? included : excluded).includes(name) && !finalVisible.includes(name),
          );
          debugLog(settings.debug, "catpaw-cli native surface closed; newly excluded:", this.autoExcluded.join(", "));
          // A successful configure call is not proof that the exclusion took
          // effect. Keep the final surface and failure visible to the doctor, and
          // leave discovery retriable rather than claiming the leak is closed.
          const remaining = whitelist ? finalVisible.filter((name) => !included.includes(name)) : finalVisible;
          // P1: a relay shell that survives configure is its own class of leak —
          // it is what the model then calls as a tool and the host rejects. It is
          // usually inside `remaining` already, but a whitelist that named it
          // explicitly would not be, and the doctor must say so either way.
          this.relayShellLeak = finalVisible.filter(isRelayShellToolName);
          if (this.relayShellLeak.length > 0) {
            debugLog(
              settings.debug,
              "MCP relay shell still visible after server.configure:",
              this.relayShellLeak.join(", "),
            );
          }
          if (remaining.length > 0) {
            throw new Error(`native tools remain after server.configure: ${remaining.join(", ")}`);
          }
          this.discoveryFailure = null; // closed the leak cleanly: retire the record
          this.discoveryDone = true;
        } catch (error) {
          if (controller.signal.aborted || !isCurrent()) return;
          this.visibleNativeTools = this.visibleNativeTools ?? this.nativeTools;
          debugLog(settings?.debug, "native-tool discovery skipped:", error?.message ?? error);
          const reason = String(error?.message ?? error);
          // Method-missing is permanent. The safety gate preserves this legacy
          // seed only for explicit non-default choices, never for an unverified
          // exclude-all or include-whitelist surface. Other failures stay retriable.
          if (/method not found|unknown method|no such method|-32601/i.test(reason)) {
            this.discoveryDone = true;
          } else {
            this.discoveryFailure = {
              count: (this.discoveryFailure?.count ?? 0) + 1,
              reason: reason.slice(0, 200),
              at: Date.now(),
            };
          }
        }
      })();
      this.discoveryInFlight = discovery;
      const clear = () => {
        if (this.discoveryInFlight === discovery) this.discoveryInFlight = null;
        if (this.discoveryController === controller) this.discoveryController = null;
      };
      void discovery.then(clear, clear);
    }
    if (!signal) return await discovery;
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await Promise.race([discovery, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Retry an open transient discovery failure on this live server, at most
   * once every {@link DISCOVERY_RETRY_MS}. Before this, a `server.configure`
   * hiccup left the "exclude everything" intent half-patched until the next
   * spawn; now the sweep (the timer that already runs here) heals it in place.
   * A no-op once `discoveryDone` — a success clears the record itself (see
   * {@link discoverNativeTools}), so the retry stops on its own.
   */
  maybeRetryDiscovery() {
    if (!this.discoveryFailure || this.discoveryInFlight || this.discoveryDone || this.inflight > 0 || this.warmupInFlight || this.maintenanceQueue) return;
    if (Date.now() - this.discoveryFailure.at < DISCOVERY_RETRY_MS) return;
    void this.discoverNativeTools().catch(() => {});
  }

  /** Cheap liveness of the local listener (no backend handshake). */
  async ping(signal) {
    signal?.throwIfAborted();
    if (!this.url) return { up: false };
    const signals = [signal, AbortSignal.timeout(3000)].filter(Boolean);
    try {
      const started = Date.now();
      const response = await fetch(`${this.url}/ping`, { signal: AbortSignal.any(signals) });
      await response.text().catch(() => {});
      if (!response.ok) return { up: false, httpStatus: response.status, ms: Date.now() - started };
      return { up: true, ms: Date.now() - started };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return { up: false };
    }
  }

  /**
   * What the CLI's server reports about itself (version/architecture).
   * Read-only against the already-running server: the doctor must not spawn
   * the CLI just to ask it its version.
   */
  async serverInfo(signal) {
    signal?.throwIfAborted();
    if (!this.url) return null;
    try {
      const info = await this.requestRaw("server.info", {}, { timeoutMs: 5000, signal });
      return info && typeof info === "object" ? info : null;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return null;
    }
  }

  /**
   * The state of one CLI conversation, for the doctor: `completed`,
   * `running`, `stopped`, or the error text. `agent.status` is a plain
   * (non-streaming) RPC, so it answers even while a turn is in flight.
   */
  async conversationStatus(conversationId, signal) {
    signal?.throwIfAborted();
    if (!this.url || !conversationId) return null;
    try {
      const status = await this.requestRaw("agent.status", { conversationId }, { timeoutMs: 5000, signal });
      return status && typeof status === "object" ? status : null;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      return null;
    }
  }

  async start() {
    const settings = this.getSettings();
    if (!settings.cliPath) {
      throw new Error(
        `找不到 catpaw-cli。它应该在包内子包 ${packagedCliCandidates().join(
          " 或 ",
        )}，或拷到 ${STANDALONE_CLI}（妙手自带：${APP_CLI}），或用 CATPAW_CLI 环境变量 / 配置项 cliPath 指定路径。`,
      );
    }
    // The bundled build is macOS-only, and spawning a foreign binary would die
    // with an opaque ENOENT. Name the real problem up front; a wrapper script
    // (`.cmd`/shell shim) is not a native format and never trips this check.
    const binary = classifyCliBinary(settings.cliPath);
    if (binary?.foreign) {
      throw new Error(
        `catpaw-cli 平台不匹配：${settings.cliPath} 是 ${binary.format} 二进制，无法在 ${
          process.platform === "win32" ? "Windows" : process.platform
        } 上执行。请获取对应平台的 catpaw-cli，用 cliPath 配置项或 CATPAW_CLI 环境变量指过去。`,
      );
    }
    const auth = readAuth(settings.authPath);
    const token = auth.token;
    this.token = token;
    // The account the conversation store belongs to: 妙手 keeps its
    // on-disk conversations per account uid, so a re-login to a different
    // account must not continue conversations the other account stored.
    this.uid = String(auth.account?.uid ?? auth.account?.entId ?? "");
    this.signature = launchSignature(settings, token);
    // The native tool surface: a non-empty whitelist (`includeTools`) wins over
    // the exclusion list — everything not listed is simply not there. The
    // default (no whitelist) leaves the model with exactly one way to act:
    // the marked tool block.
    const nativeToolsConfig =
      settings.exposedNativeTools.length > 0
        ? { includeTools: settings.exposedNativeTools }
        : settings.excludeNativeTools.length > 0
          ? { excludeTools: settings.excludeNativeTools }
          : {};
    const config = {
      baseURL: settings.baseURL,
      cookie: `X-Passport-Token=${token}`,
      authTokens: { "x-passport-token": token },
      source: "CatX",
      mode: "CATX_APP",
      ...nativeToolsConfig,
    };
    const generation = this.generation;
    try {
      return await this.spawnServer(settings, config);
    } catch (error) {
      // A checkout or a tarball can lose the executable bit, and some installers
      // do not restore it. The file is ours to fix, so fix it and try once more
      // instead of failing the first call a user ever makes. A stop/replacement
      // that won the race invalidates the retry: an old start must not spawn a
      // new process after its lifetime ended.
      if (error?.code !== "EACCES" || generation !== this.generation || this.proc) throw error;
      try {
        chmodSync(settings.cliPath, 0o755);
      } catch {
        throw error;
      }
      debugLog(settings.debug, "chmod +x applied to", settings.cliPath);
      return await this.spawnServer(settings, config);
    }
  }

  async spawnServer(settings, config) {
    debugLog(settings.debug, "starting", settings.cliPath);
    // A `.cmd`/`.bat` shim (the test fixture, and a user's own wrapper) is
    // not something CreateProcess can exec on Windows: a direct spawn dies
    // with EINVAL. Route those through an explicit cmd.exe invocation; a
    // native `.exe` or a POSIX script spawns directly.
    const scriptShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(settings.cliPath);
    if (this.proc) this.generation += 1;
    const generation = this.generation;
    const proc = this.spawnCli(settings, scriptShim, config);
    proc.catpawShellSpawn = scriptShim;
    this.proc = proc;
    this.shellSpawn = scriptShim;
    this.readyProc = proc;

    return await new Promise((resolve, reject) => {
      let settled = false;
      let stdoutTail = "";
      const ownsSlot = () => proc === this.proc && generation === this.generation;
      const clearOwnedSlot = () => {
        if (!ownsSlot()) return;
        this.url = null;
        this.proc = null;
        if (this.readyProc === proc) {
          this.ready = null;
          this.readyProc = null;
        }
      };
      const timer = setTimeout(
        () => fail(new Error(`catpaw-cli server 在 ${START_TIMEOUT_MS / 1000} 秒内没有启动`)),
        START_TIMEOUT_MS,
      );
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // A stale failure rejects only this old start promise. It may kill its
        // own process, but must never clear the replacement's shared slot.
        if (ownsSlot()) {
          this.url = null;
          this.proc = null;
          if (this.readyProc === proc) {
            this.readyProc = null;
            // start() retries EACCES once after chmod. Keep the exact ready
            // wrapper installed across that retry; final failures clear it in
            // ensure()'s identity-guarded catch.
            if (error?.code !== "EACCES") this.ready = null;
          }
        }
        this.killTree(proc);
        reject(error);
      };
      const onData = (buf) => {
        const text = String(buf);
        debugLog(settings.debug, text.trim());
        if (settled) return;
        // The listener URL can straddle arbitrary stdout chunk boundaries.
        stdoutTail = (stdoutTail + text).slice(-START_OUTPUT_TAIL_CHARS);
        const match = stdoutTail.match(/https?:\/\/127\.0\.0\.1:(\d+)/);
        if (!match) return;
        settled = true;
        clearTimeout(timer);
        const url = `http://127.0.0.1:${match[1]}`;
        // Late stdout may satisfy its own old caller, but only the process
        // that still owns the slot can publish a shared URL.
        if (ownsSlot()) this.url = url;
        resolve(url);
      };
      proc.stdout.on("data", onData);
      proc.stderr.on("data", (buf) => debugLog(settings.debug, String(buf).trim()));
      proc.on("error", (error) => {
        fail(
          error?.code === "EACCES"
            ? Object.assign(new Error(`catpaw-cli 没有执行权限：${settings.cliPath}（运行 chmod +x 修好）`), {
                code: "EACCES",
              })
            : error,
        );
      });
      proc.on("exit", (code, signal) => {
        if (!settled) {
          fail(new Error(`catpaw-cli server 退出（code=${code}，signal=${signal}）`));
          return;
        }
        // Only the CURRENT process may invalidate the shared url/proc/ready
        // and discovery state. stop/revive/replacement all detach the old
        // process before its late exit, making that exit a no-op on the fresh
        // process's state.
        if (ownsSlot()) {
          clearOwnedSlot();
          this.generation += 1;
          this.#resetDiscoveryState();
        }
      });
    });
  }

  /**
   * The one `child_process.spawn` call, isolated so a test can drive
   * `spawnServer` with fake processes it controls — the exit-handler race
   * (a replaced process dying late must not blank the fresh one) is
   * otherwise untestable without spawning a real CLI.
   */
  spawnCli(settings, scriptShim, config) {
    const env = { ...process.env, CATPAW_CONFIG_CONTENT: JSON.stringify(config) };
    if (scriptShim) {
      // Passing the path through a child-only environment variable avoids cmd
      // percent expansion and metacharacter parsing entirely. Delayed expansion
      // happens after cmd has parsed operators, and expanded values are not
      // scanned again, so spaces, &, |, ^, %, ! and parentheses stay literal.
      // /v:off is not usable here; /d prevents AutoRun and /v:on enables only
      // this single controlled expansion. windowsVerbatimArguments preserves
      // the standard `cmd /d /s /c ""<command>" <args>"` quoting exactly.
      env[WINDOWS_CLI_PATH_ENV] = settings.cliPath;
      const command = `""!${WINDOWS_CLI_PATH_ENV}!" server --host 127.0.0.1"`;
      return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/v:on", "/c", command], {
        stdio: ["ignore", "pipe", "pipe"],
        env,
        windowsVerbatimArguments: true,
      });
    }
    return spawn(settings.cliPath, ["server", "--host", "127.0.0.1"], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  }

  /**
   * Kill the CLI process and, on a shell-spawned Windows shim, its whole
   * tree: a `.cmd` wrapper runs `node <fake-or-real>.mjs` underneath, and
   * `proc.kill()` only takes out cmd.exe, leaving that child holding the
   * port (and, for the test fixture, the log file) after the test ends.
   */
  killTree(proc = this.proc) {
    if (!proc) return;
    const shellSpawn = proc.catpawShellSpawn ?? this.shellSpawn;
    if (process.platform === "win32" && shellSpawn && proc.pid) {
      try {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" });
        return;
      } catch {
        // intentional: taskkill fails on a dead pid; proc.kill() below still runs
      }
    }
    try {
      proc.kill();
    } catch {
      // intentional: kill throws once the child is gone; nothing left to stop
    }
  }

  /**
   * The CLI only reads its config at spawn: a fresh QR login rewrites auth.json,
   * and the plugin row's `baseURL` / `excludeNativeTools` can change on a config
   * reload. Restart the server when any of them moved, so the next call uses the
   * new values without restarting DSH.
   */
  async refreshIfStale({ fromMaintenance = false } = {}) {
    const settings = this.getSettings();
    const auth = readAuth(settings.authPath, { required: false });
    if (!auth) {
      // Never keep serving with a credential that is no longer readable. The
      // next ensure()/start() performs the required-auth read and reports the
      // login-required error instead of silently reusing this stale token.
      if (this.proc || this.token) {
        debugLog(settings.debug, "catpaw-cli auth is no longer readable, stopping server");
        await this.stop({ fromMaintenance });
      }
      return;
    }
    if (!this.token) return;
    const signature = launchSignature(settings, auth.token);
    if (signature === this.signature) return;
    // Callers only reach this while nothing else is streaming (see `acquire`),
    // so the restart cannot cut into another call's stream.
    debugLog(settings.debug, "catpaw-cli launch config changed, restarting server");
    await this.stop({ fromMaintenance });
  }

  async request(method, params, { stream = false, signal, timeoutMs } = {}) {
    // Stopping an existing conversation must still work when new starts are
    // blocked because the live native-tool surface cannot be verified.
    const base = await this.ensure(signal, { allowUnsafeNativeTools: method === "agent.stop" });
    // Any real traffic is itself a warm-up; counting it keeps the sweep from
    // pinging in the middle of a burst of calls.
    this.touch();
    const body = { jsonrpc: "2.0", method, params, id: randomUUID() };
    if (stream) body.stream = true;
    const signals = [signal].filter(Boolean);
    if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs));
    return fetch(`${base}/api`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
    });
  }

  /**
   * One JSON-RPC call against an already-running server, returning the parsed
   * `result` (a JSON-RPC `error` object becomes a thrown Error). The discovery
   * and health helpers use this rather than `request` so they cannot recurse
   * through `ensure()` while the server is still coming up.
   */
  async requestRaw(method, params, { timeoutMs = 5000, signal } = {}) {
    signal?.throwIfAborted();
    if (!this.url) throw new Error("catpaw-cli server not running");
    const body = { jsonrpc: "2.0", method, params, id: randomUUID() };
    const signals = [signal, AbortSignal.timeout(timeoutMs)].filter(Boolean);
    const response = await fetch(`${this.url}/api`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
    const payload = await response.json().catch(() => ({}));
    if (payload?.error) {
      throw new Error(`JSON-RPC ${method} failed: ${JSON.stringify(payload.error).slice(0, 200)}`);
    }
    return payload?.result;
  }

  async stop({ fromMaintenance = false } = {}) {
    const proc = this.proc;
    const ready = this.ready;
    const maintenance = this.maintenanceQueue;
    // Invalidate old ensure/discovery/acquisition continuations before touching
    // the slot. A config refresh owns the current maintenance run and continues.
    if (!fromMaintenance) this.stopGeneration += 1;
    this.generation += 1;
    this.proc = null;
    this.url = null;
    this.ready = null;
    this.readyProc = null;
    this.token = null;
    this.uid = "";
    this.lastTouchMs = 0;
    this.warmupController?.abort();
    this.warmupController = null;
    // A restarted CLI gets a fresh discovery: its tool surface is the new
    // process's, and the old patch does not survive the restart.
    this.#resetDiscoveryState();
    // Clear before the process kill: a sweep firing during the teardown would
    // find `this.url` null and no-op, but leaving it armed means a later
    // `ensure()` sees a non-null timer and never re-arms after a config-change
    // restart.
    if (this.warmSweep) {
      clearInterval(this.warmSweep);
      this.warmSweep = null;
    }
    let exitWait = Promise.resolve();
    if (proc && !proc.killed) {
      this.killTree(proc);
      exitWait = new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await exitWait;
    // Do not let stop() return while an old start can still settle and run its
    // post-ready continuation. Rejections are expected during teardown.
    if (ready) await ready.catch(() => {});
    // Maintenance calls stop to replace its own process; awaiting its tail here
    // would deadlock. External stops drain queued work before returning.
    if (!fromMaintenance && maintenance) await maintenance;
  }
}
