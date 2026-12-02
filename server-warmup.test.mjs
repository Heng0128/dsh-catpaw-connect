/**
 * Warm-up sweep on CatPawServer.
 *
 * The sweep exists to keep the CLI's upstream socket warm while idle, so the
 * next real turn does not pay a cold reconnect. These tests pin the three
 * behaviours that matter and nothing else:
 *
 *   1. self-gating — at most one ping per WARM_REARM_MS, so a sweep that runs
 *      often cannot hammer the CLI;
 *   2. idle-only — a ping never fires while a call is streaming, because that
 *      would compete with real traffic;
 *   3. best-effort — a failed ping must not surface to the caller, and must
 *      not leave the server broken.
 *
 * The CLI is never spawned: `warmup()` and `startWarmSweep()` only need
 * `this.url` and `this.inflight`, so a bare instance with those set is enough.
 *
 * The file later extends to three more module-level sections (same no-spawn
 * discipline, fake ping / killTree / ensure / requestRaw / fetch / store):
 *
 *   4. revive-if-hung — a call that failed transport/timeout pings the local
 *      listener once; a dead listener kills and re-spawns, a live one passes;
 *   5. discovery failure semantics — a transient server.configure hiccup does
 *      not lock the door (a pre-RPC CLI does);
 *   6. warm-up conversation pinning — only a probe that finished clean pins
 *      its conversation (an agent_end error does not).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { replaceLiveCatalog } from "./lib/catalog.mjs";
import { CatPawServer, warmupConversationStore } from "./lib/server.mjs";

/**
 * A minimal readable body for the warm-up probe. The probe runs the turn to
 * completion, so the body must end with an `agent_end` frame — otherwise the
 * probe would block waiting for one.
 */
function fakeStream() {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("data: {}\n\n"));
      controller.enqueue(encoder.encode("data: {\"event\":{\"type\":\"agent_end\"}}\n\n"));
      controller.close();
    },
  });
}

/** Build a server with a fake URL and a settings stub, without spawning anything. */
function fakeServer() {
  const server = new CatPawServer(() => ({
    debug: false,
    warmup: true,
    permissionMode: "default",
    models: [{ id: "107", rate: 0 }],
  }));
  server.url = "http://127.0.0.1:1";
  server.token = "t";
  server.signature = "s";
  server.discoveryDone = true;
  server.initializationDone = true;
  return server;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A pending child process whose stdout/error/exit events a test can fire. */
function controllableProc(pid) {
  const proc = Object.assign(new EventEmitter(), { killed: false, pid });
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
    return true;
  };
  return proc;
}

test("warmup is self-gated: a second call inside the window does not probe again", async () => {
  const server = fakeServer();
  let calls = 0;
  // Replace the network: count attempts instead of failing on a dead port.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    await server.warmup();
    await server.warmup();
    await server.warmup();
    assert.equal(calls, 1, "only the first call inside the window should probe");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("idle probes back off on a ladder and real traffic resets it", async () => {
  const server = fakeServer();
  let calls = 0;
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, body: fakeStream() };
  };
  let now = originalNow();
  Date.now = () => now;
  const at = (ms) => {
    now += ms;
  };
  try {
    server.touch();
    at(45_000);
    await server.warmup();
    assert.equal(calls, 1, "the first idle probe lands on the floor");

    at(60_000); // 60s since the probe < the second rung (120s)
    await server.warmup();
    assert.equal(calls, 1, "inside the second rung nothing probes");
    at(60_000); // 120s since the probe
    await server.warmup();
    assert.equal(calls, 2, "the second rung admits one probe");

    at(180_000); // 180s < the third rung (300s)
    await server.warmup();
    assert.equal(calls, 2);
    at(120_000); // 300s since the probe
    await server.warmup();
    assert.equal(calls, 3);

    at(300_000); // 300s < the cap (600s)
    await server.warmup();
    assert.equal(calls, 3, "the ladder is capped");
    at(300_000); // 600s since the probe
    await server.warmup();
    assert.equal(calls, 4);

    // Real usage restarts the backoff: the next probe is one floor away again.
    server.touch();
    at(1_000);
    await server.warmup();
    assert.equal(calls, 4, "right after traffic the gate still holds");
    at(45_000);
    await server.warmup();
    assert.equal(calls, 5, "and the floor applies again");
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
  }
});

test("warmup skips while a call is in flight", async () => {
  const server = fakeServer();
  server.inflight = 1;
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    await server.warmup();
    assert.equal(calls, 0, "a warm-up must not compete with a streaming call");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("warmup is best-effort: a transport failure does not throw", async () => {
  const server = fakeServer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("ECONNREFUSED");
  };
  try {
    // Must resolve, not reject: the next real call pays its own handshake, and
    // a warm-up failure must never surface to the caller.
    await assert.doesNotReject(() => server.warmup());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("touch() pushes the next warm-up out by the full window", async () => {
  const server = fakeServer();
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    await server.warmup();
    server.touch();
    await server.warmup();
    assert.equal(calls, 1, "a fresh touch must re-arm the window");
    // Simulate the window elapsing: rewind the touch marker.
    server.lastTouchMs = Date.now() - 60_000;
    await server.warmup();
    assert.equal(calls, 2, "after the window the sweep may probe again");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("warmup sends a real agent.start probe, not a local health check", async () => {
  const server = fakeServer();
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, options) => {
    captured = JSON.parse(options.body);
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    await server.warmup();
    assert.equal(captured.method, "agent.start", "the probe must be a real turn");
    assert.equal(captured.params.config.model, 107, "the probe must use the free model");
    assert.equal(captured.params.permissionMode, "default", "the probe must respect the configured permission mode");
    assert.ok(captured.stream === true, "the probe must stream");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("startWarmSweep arms one interval and stop() clears it", async () => {
  const server = fakeServer();
  server.startWarmSweep();
  assert.ok(server.warmSweep, "the sweep should be armed");
  const first = server.warmSweep;
  server.startWarmSweep();
  assert.equal(server.warmSweep, first, "arming twice must not accumulate timers");
  await server.stop();
  assert.equal(server.warmSweep, null, "stop() must clear the sweep");
});

test("stop() clears the touch marker so a restart does not inherit warmth", async () => {
  const server = fakeServer();
  server.touch();
  assert.ok(server.lastTouchMs > 0);
  await server.stop();
  assert.equal(server.lastTouchMs, 0);
});

test("acquire() and end() mark the CLI as recently used", async () => {
  const server = fakeServer();
  // acquire() calls refreshIfStale(), which reads settings and auth; stub both
  // so the test stays offline.
  server.refreshIfStale = async () => {};
  await server.acquire();
  assert.ok(server.lastTouchMs > 0, "a real call is itself a warm-up");
  server.end();
  assert.equal(server.inflight, 0);
});

/* ------------------------------------------------------------------------
 * Revive-if-hung: when the last recorded call failed (transport/timeout) the
 * CLI may be alive to the OS but wedged inside; the next acquire() pings the
 * local listener once and re-spawns if the probe is dead. All three tests are
 * module-level: fake ping / killTree / ensure, no CLI spawn.
 * ---------------------------------------------------------------------- */

test("acquire() re-spawns when the last call failed and the listener is dead", async () => {
  const server = fakeServer();
  // The wedged CLI as the OS sees it: an EventEmitter the bounded exit-wait
  // can listen on, plus the `killed` flag the native `proc.kill()` sets.
  const wedged = Object.assign(new EventEmitter(), { killed: false, pid: 4242 });
  server.proc = wedged;
  server.lastCall = { at: 1, model: "64", ms: 5, outcome: "timeout", detail: "" };
  let kills = 0;
  let ensures = 0;
  server.killTree = (proc) => {
    kills += 1;
    // Mirror the OS: the signal lands, the process exits one tick later.
    proc.killed = true;
    setImmediate(() => proc.emit("exit", 0, "SIGTERM"));
  };
  server.ping = async () => ({ up: false });
  server.ensure = async () => {
    ensures += 1;
    server.url = "http://127.0.0.1:9";
    server.proc = Object.assign(new EventEmitter(), { killed: false, pid: 4243 });
    return server.url;
  };
  server.refreshIfStale = async () => {};
  await server.acquire();
  assert.equal(kills, 1, "the wedged process is killed");
  assert.equal(ensures, 1, "ensure() is asked to re-spawn");
  assert.equal(server.url, "http://127.0.0.1:9", "the slot now points at the re-spawned server");
  assert.equal(server.proc?.pid, 4243, "the fresh process owns the slot");
  server.end();
  assert.equal(server.inflight, 0);
});

test("a replaced CLI process dying late cannot blank the fresh process's state", async () => {
  // Drives the REAL spawnServer (with its identity-guarded exit handler)
  // through the spawnCli seam: two fake processes, the first replaced the way
  // reviveIfHung replaces it, then the old one's late `exit` must be a no-op
  // on the shared slot. Without the guard this late exit nulls the fresh
  // process's url/proc/ready — the orphan-CLI leak behind the "wedged" case.
  const server = fakeServer();
  const settings = { cliPath: "fake-cli", debug: false };
  const makeProc = (port) => {
    const proc = Object.assign(new EventEmitter(), { killed: false, pid: port });
    proc.stdout = Readable.from([Buffer.from(`listening on http://127.0.0.1:${port}`)]);
    proc.stderr = Readable.from([]);
    proc.kill = () => {
      proc.killed = true;
      return true;
    };
    return proc;
  };
  const oldProc = makeProc(4141);
  const newProc = makeProc(4142);
  const procs = [oldProc, newProc];
  server.spawnCli = () => procs.shift();

  await server.spawnServer(settings, {});
  assert.equal(server.url, "http://127.0.0.1:4141", "the first process owns the slot");
  assert.equal(server.proc, oldProc);

  // What reviveIfHung does: clear the slot, kill the old process, re-spawn.
  server.url = null;
  server.proc = null;
  server.ready = null;
  oldProc.kill();
  await server.spawnServer(settings, {});
  assert.equal(server.url, "http://127.0.0.1:4142", "the fresh process owns the slot");
  assert.equal(server.proc, newProc);

  // Leave the replacement with its own discovery in flight when the old
  // process finally dies: the identity guard must protect discovery as well as
  // the URL/process slot.
  server.discoveryDone = false;
  server.discoveryFailure = { count: 1, reason: "replacement transient failure", at: Date.now() };
  server.getSettings = () => ({ debug: false, excludeAllNative: false, exposedNativeTools: [], excludeNativeTools: [] });
  const replacementAnswer = deferred();
  let replacementSignal;
  server.requestRaw = async (_method, _params, { signal }) => {
    replacementSignal = signal;
    return replacementAnswer.promise;
  };
  const replacementDiscovery = server.discoverNativeTools();
  await Promise.resolve();
  const replacementInFlight = server.discoveryInFlight;
  const replacementController = server.discoveryController;
  const replacementFailure = server.discoveryFailure;
  const replacementGeneration = server.generation;
  assert.ok(replacementSignal);

  // The wedged old process finally dies, late, after the replacement is up.
  oldProc.emit("exit", 0, "SIGTERM");
  assert.equal(server.url, "http://127.0.0.1:4142", "a late exit must not blank the fresh url");
  assert.equal(server.proc, newProc, "a late exit must not blank the fresh proc");
  assert.equal(server.generation, replacementGeneration, "a stale exit must not invalidate the replacement");
  assert.equal(replacementSignal.aborted, false, "a stale exit must not abort the replacement's RPC");
  assert.equal(server.discoveryInFlight, replacementInFlight);
  assert.equal(server.discoveryController, replacementController);
  assert.equal(server.discoveryFailure, replacementFailure);

  replacementAnswer.resolve([]);
  await replacementDiscovery;
  assert.equal(server.discoveryDone, true, "the replacement's discovery still completes");
  assert.deepEqual(server.visibleNativeTools, []);
});

test("a natural owned-process exit gives its replacement a fresh native-tool discovery", async () => {
  const server = fakeServer();
  const settings = {
    cliPath: "fake-cli",
    debug: false,
    excludeAllNative: true,
    exposedNativeTools: [],
    excludeNativeTools: ["bash"],
  };
  server.getSettings = () => settings;
  const oldProc = controllableProc(4211);
  const newProc = controllableProc(4212);
  const procs = [oldProc, newProc];
  server.spawnCli = () => procs.shift();
  server.start = () => server.spawnServer(settings, {});

  const reads = [];
  const readCounts = new Map();
  server.requestRaw = async (method) => {
    if (method === "server.configure") return null;
    assert.equal(method, "agent.getAvailableTools");
    const proc = server.proc;
    reads.push(proc === oldProc ? "old" : "new");
    const count = (readCounts.get(proc) ?? 0) + 1;
    readCounts.set(proc, count);
    return count === 1 ? [{ toolUseName: proc === oldProc ? "old-tool" : "new-tool" }] : [];
  };

  const oldStart = server.spawnServer(settings, {});
  oldProc.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4211"));
  await oldStart;
  server.discoveryDone = false;
  await server.discoverNativeTools();
  assert.deepEqual(server.nativeTools, ["old-tool"]);
  assert.deepEqual(server.visibleNativeTools, []);
  assert.deepEqual(server.autoExcluded, ["old-tool"]);
  assert.equal(server.discoveryDone, true);

  const generation = server.generation;
  oldProc.emit("exit", 0, null);
  assert.equal(server.generation, generation + 1, "the owned exit invalidates its generation");
  assert.equal(server.url, null);
  assert.equal(server.proc, null);
  assert.equal(server.ready, null);
  assert.equal(server.nativeTools, null, "the old native surface must not survive");
  assert.equal(server.visibleNativeTools, null);
  assert.deepEqual(server.autoExcluded, []);
  assert.equal(server.discoveryInFlight, null);
  assert.equal(server.discoveryController, null);
  assert.equal(server.discoveryDone, false, "the replacement must discover again");
  assert.equal(server.discoveryFailure, null);

  const replacement = server.ensure();
  newProc.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4212"));
  assert.equal(await replacement, "http://127.0.0.1:4212");
  assert.deepEqual(reads, ["old", "old", "new", "new"], "the replacement runs its own full discovery");
  assert.deepEqual(server.nativeTools, ["new-tool"]);
  assert.deepEqual(server.visibleNativeTools, []);
  assert.deepEqual(server.autoExcluded, ["new-tool"]);
  assert.equal(server.discoveryDone, true);
  assert.equal(server.discoveryFailure, null);

  server.killTree = (proc) => {
    proc.kill();
    setImmediate(() => proc.emit("exit", 0, "SIGTERM"));
  };
  await server.stop();
});

test("an owned-process exit prevents replacement from joining or resurrecting inflight discovery", { timeout: 2000 }, async () => {
  const server = fakeServer();
  server.url = null;
  const settings = {
    cliPath: "fake-cli",
    debug: false,
    excludeAllNative: false,
    exposedNativeTools: [],
    excludeNativeTools: [],
  };
  server.getSettings = () => settings;
  const oldProc = controllableProc(4221);
  const newProc = controllableProc(4222);
  const procs = [oldProc, newProc];
  server.spawnCli = () => procs.shift();
  server.start = () => server.spawnServer(settings, {});

  const oldAnswer = deferred();
  const oldStarted = deferred();
  let oldSignal;
  let oldRequests = 0;
  let newRequests = 0;
  server.requestRaw = async (method, _params, { signal }) => {
    assert.equal(method, "agent.getAvailableTools");
    if (server.proc === oldProc) {
      oldRequests += 1;
      oldSignal = signal;
      oldStarted.resolve();
      // Deliberately ignore abort so a late answer can test resurrection too.
      return oldAnswer.promise;
    }
    newRequests += 1;
    return [{ toolUseName: "new-tool" }];
  };

  const oldStart = server.spawnServer(settings, {});
  oldProc.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4221"));
  await oldStart;
  server.discoveryDone = false;
  server.discoveryFailure = { count: 1, reason: "earlier transient failure", at: Date.now() };
  const oldDiscovery = server.discoverNativeTools();
  await oldStarted.promise;
  assert.equal(oldSignal.aborted, false);

  oldProc.emit("exit", 0, null);
  assert.equal(oldSignal.aborted, true, "owned-process exit aborts the shared internal RPC");
  assert.equal(server.discoveryInFlight, null, "the old discovery cannot be joined");
  assert.equal(server.discoveryController, null);
  assert.equal(server.discoveryDone, false);
  assert.equal(server.discoveryFailure, null);
  assert.equal(server.nativeTools, null);
  assert.equal(server.visibleNativeTools, null);
  assert.deepEqual(server.autoExcluded, []);

  const replacement = server.ensure();
  newProc.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4222"));
  await replacement;
  assert.equal(oldRequests, 1);
  assert.equal(newRequests, 1, "the replacement starts a new RPC instead of joining the old one");
  assert.deepEqual(server.nativeTools, ["new-tool"]);
  assert.deepEqual(server.visibleNativeTools, ["new-tool"]);
  assert.equal(server.discoveryDone, true);

  oldAnswer.resolve([{ toolUseName: "stale-tool" }]);
  await oldDiscovery;
  assert.deepEqual(server.nativeTools, ["new-tool"], "a late old answer cannot restore its surface");
  assert.deepEqual(server.visibleNativeTools, ["new-tool"]);
  assert.deepEqual(server.autoExcluded, []);
  assert.equal(server.discoveryDone, true);
  assert.equal(server.discoveryFailure, null);

  server.killTree = (proc) => {
    proc.kill();
    setImmediate(() => proc.emit("exit", 0, "SIGTERM"));
  };
  await server.stop();
});

test("acquire() does not re-spawn when the last call failed but the listener is alive", async () => {
  const server = fakeServer();
  server.lastCall = { at: 1, model: "64", ms: 5, outcome: "error", detail: "" };
  let kills = 0;
  let ensures = 0;
  server.killTree = () => {
    kills += 1;
  };
  server.ping = async () => ({ up: true });
  server.ensure = async () => {
    ensures += 1;
    return server.url;
  };
  server.refreshIfStale = async () => {};
  await server.acquire();
  assert.equal(kills, 0, "a live listener must not be killed");
  assert.equal(ensures, 0, "no re-spawn when the ping answers");
  assert.equal(server.url, "http://127.0.0.1:1", "the slot stays where it was");
  server.end();
});

test("acquire() never pings when the last call succeeded or no call was recorded", async () => {
  const server = fakeServer();
  let pings = 0;
  let kills = 0;
  let ensures = 0;
  server.killTree = () => {
    kills += 1;
  };
  server.ping = async () => {
    pings += 1;
    return { up: true };
  };
  server.ensure = async () => {
    ensures += 1;
    return server.url;
  };
  server.refreshIfStale = async () => {};
  server.lastCall = { at: 1, model: "64", ms: 5, outcome: "stop", detail: "" };
  await server.acquire();
  server.end();
  delete server.lastCall;
  await server.acquire();
  server.end();
  assert.equal(pings, 0, "the success path pays zero delay");
  assert.equal(kills, 0);
  assert.equal(ensures, 0);
});

/* ------------------------------------------------------------------------
 * Discovery failure semantics: a transient server.configure hiccup must not
 * lock the door for the server's whole lifetime; a CLI without the RPC does.
 * ---------------------------------------------------------------------- */

test("a transient discovery failure does not lock; the retry succeeds and clears the record", async () => {
  const server = fakeServer();
  // the exclude-everything intent, so discovery takes the configure path
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: ["bash"] });
  // first: the live surface leaks a tool the seed did not name, and
  // server.configure dies — a transient failure
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return [{ toolUseName: "powershell" }];
    throw new Error("socket hang up");
  };
  await server.discoverNativeTools();
  assert.equal(server.discoveryDone, false, "a transient failure must stay retriable");
  assert.equal(server.discoveryFailure?.count, 1, "the failure is counted, for the doctor");
  assert.match(String(server.discoveryFailure?.reason), /socket hang up/, "the reason is recorded");
  assert.deepEqual(server.visibleNativeTools, ["powershell"], "the leak stays open until the retry lands");

  // second: the same ensure() run on the next spawn — configure now succeeds
  let configured = false;
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return configured ? [] : [{ toolUseName: "powershell" }];
    configured = true;
    return null;
  };
  await server.discoverNativeTools();
  assert.equal(configured, true, "server.configure actually ran on the retry");
  assert.equal(server.discoveryDone, true, "a successful discovery locks the door");
  assert.equal(server.discoveryFailure, null, "the failure record clears with it");
  assert.deepEqual(server.visibleNativeTools, []);
});

test("a CLI without the discovery RPC locks discovery permanently, as before", async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: ["bash"] });
  server.requestRaw = async (method) => {
    throw new Error(`JSON-RPC ${method} failed: {"code":-32601,"message":"Method not found"}`);
  };
  await server.discoverNativeTools();
  assert.equal(server.discoveryDone, true, "a pre-RPC CLI can only answer the same — lock it");
  assert.equal(server.discoveryFailure, null, "method-missing is not a transient failure");
  assert.equal(server.visibleNativeTools, null, "the seed behaviour stands, doctor says so");
});

test("an open transient discovery failure is retried on the same live server, no re-spawn", async () => {
  const server = fakeServer();
  // the exclude-everything intent, so discovery takes the configure path
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: ["bash"] });
  // the live surface leaks a tool, and server.configure dies — a transient failure
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return [{ toolUseName: "powershell" }];
    throw new Error("socket hang up");
  };
  await server.discoverNativeTools();
  assert.equal(server.discoveryDone, false, "the transient failure stays open");
  assert.equal(server.discoveryFailure?.count, 1, "the failure is counted, for the doctor");

  // within the 30 s window the retry is a no-op: a fresh record, no RPC churn
  let requests = 0;
  server.requestRaw = async (method) => {
    requests += 1;
    if (method === "agent.getAvailableTools") return [{ toolUseName: "powershell" }];
    throw new Error("socket hang up");
  };
  server.maybeRetryDiscovery();
  assert.equal(server.discoveryDone, false, "inside the gate the retry must not fire");
  assert.equal(requests, 0, "no RPC churn before the gate opens");

  // backdate the record past the gate; the configure hiccup is gone and the
  // surface reads back clean — the retry lands on this live server
  let ensures = 0;
  server.ensure = async () => {
    ensures += 1;
    return server.url;
  };
  server.discoveryFailure.at = Date.now() - 31_000;
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return [];
    return null;
  };
  server.maybeRetryDiscovery();
  await server.discoverNativeTools(); // join the fire-and-forget retry
  assert.equal(server.discoveryDone, true, "the retry succeeded on the same live server");
  assert.equal(server.discoveryFailure, null, "a success clears the record");
  assert.deepEqual(server.visibleNativeTools, []);
  assert.equal(ensures, 0, "the retry did not re-spawn the CLI");
});

test("consecutive transient failures accumulate the count, not reset it", async () => {
  // The success path no longer nulls the record mid-way (before the `configure`
  // call), so a wedged `server.configure` that keeps failing shows up in the
  // doctor as ×N, not a stuck ×1.
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: ["bash"] });
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return [{ toolUseName: "powershell" }];
    throw new Error("socket hang up"); // configure always dies → transient
  };
  await server.discoverNativeTools();
  assert.equal(server.discoveryFailure?.count, 1, "the first transient failure is counted");
  await server.discoverNativeTools();
  assert.equal(server.discoveryFailure?.count, 2, "a second transient failure accumulates, not restarts at 1");
  assert.equal(server.discoveryDone, false, "still open (not locked) until a success");
});

test("an unexpected getAvailableTools shape is transient, not an empty surface", async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: ["bash"] });
  // first read: the pre-patch surface; the re-read after the configure patch
  // answers with an unrecognized shape — 42 is neither an array nor {tools}
  let reads = 0;
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") {
      reads += 1;
      return reads === 1 ? [{ toolUseName: "powershell" }, { toolUseName: "bash" }] : 42;
    }
    return null; // server.configure succeeds
  };
  await server.discoverNativeTools();
  assert.equal(server.discoveryDone, false, "an unrecognized shape is transient, not a permanent lock");
  assert.match(String(server.discoveryFailure?.reason), /unexpected/, "the shape error is recorded");
  assert.deepEqual(server.nativeTools, ["powershell", "bash"], "the pre-patch read is remembered");
  assert.deepEqual(server.visibleNativeTools, server.nativeTools, "the surface falls back to the pre-patch read, not []");

  // a proper array again: the retry closes the leak for good
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return [];
    return null;
  };
  await server.discoverNativeTools();
  assert.equal(server.discoveryDone, true);
  assert.equal(server.discoveryFailure, null);
  assert.deepEqual(server.visibleNativeTools, []);
});

test("confirmed residual native tools block ensure and acquire under the default exclusion intent", async () => {
  const server = fakeServer();
  server.getSettings = () => ({
    debug: false,
    excludeAllNative: true,
    exposedNativeTools: [],
    excludeNativeTools: ["bash"],
  });
  server.visibleNativeTools = ["powershell"];
  server.refreshIfStale = async () => {};

  await assert.rejects(server.ensure(), /安全拒绝调用.*powershell/);
  await assert.rejects(server.acquire(), /安全拒绝调用.*powershell/);
  assert.equal(server.inflight, 0, "a refused call never takes a slot");

  server.visibleNativeTools = [];
  assert.equal(await server.ensure(), server.url);
  await server.acquire();
  assert.equal(server.inflight, 1);
  server.end();
});

test("an explicit native-tool choice is not blocked by the default safety gate", async () => {
  const server = fakeServer();
  server.getSettings = () => ({
    debug: false,
    excludeAllNative: false,
    exposedNativeTools: [],
    excludeNativeTools: ["bash"],
  });
  server.visibleNativeTools = ["bash"];
  assert.equal(await server.ensure(), server.url);
});

test("a cancelled cold-start waiter does not skip later discovery", async () => {
  const server = fakeServer();
  server.url = null;
  server.ready = null;
  // `fakeServer()` starts out fully initialised; a cold start has to clear the
  // one-time flags too, or `ensure()` skips discovery no matter who waits.
  server.discoveryDone = false;
  server.initializationDone = false;
  const started = deferred();
  const release = deferred();
  server.start = async () => {
    started.resolve();
    await release.promise;
    server.url = "http://127.0.0.1:1";
    return server.url;
  };
  let discoveries = 0;
  server.discoverNativeTools = async (signal) => {
    signal?.throwIfAborted();
    discoveries += 1;
    server.discoveryDone = true;
  };

  const controller = new AbortController();
  const reason = new Error("cold-start waiter cancelled");
  const pending = server.ensure(controller.signal);
  const rejected = assert.rejects(pending, (error) => error === reason);
  await started.promise;
  controller.abort(reason);
  release.resolve();
  await rejected;
  assert.equal(discoveries, 0);

  await server.ensure();
  assert.equal(discoveries, 1, "the next caller finishes the skipped one-time discovery");
  assert.equal(server.initializationDone, true);
  assert.ok(server.warmSweep);
  await server.stop();
});

test("warmup respects pending maintenance and the native-tool safety gate", async () => {
  const server = fakeServer();
  const maintenance = deferred();
  const started = deferred();
  let settings = { debug: false, warmup: true, excludeAllNative: false, exposedNativeTools: [], excludeNativeTools: [] };
  server.getSettings = () => settings;
  server.refreshIfStale = async () => {
    started.resolve();
    await maintenance.promise;
  };
  server.reviveIfHung = async () => {};
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    return { ok: true, body: fakeStream() };
  };
  try {
    const acquiring = server.acquire();
    const rejected = assert.rejects(acquiring, /安全拒绝调用/);
    await started.promise;
    settings = { debug: false, warmup: true, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: [] };
    server.visibleNativeTools = ["powershell"];

    await server.warmup();
    assert.equal(fetches, 0, "a warm-up cannot bypass serialized maintenance");
    maintenance.resolve();
    await rejected;
    await Promise.resolve();
    await server.warmup();
    assert.equal(fetches, 0, "a warm-up cannot bypass the native-tool safety gate");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("acquire waits for an in-flight discovery retry before taking a slot", async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.discoveryFailure = { count: 1, reason: "old", at: Date.now() - 1_000_000 };
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: [] });
  server.refreshIfStale = async () => {};
  server.reviveIfHung = async () => {};
  const configuring = deferred();
  const release = deferred();
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") return [{ toolUseName: "powershell" }];
    configuring.resolve();
    await release.promise;
    return null;
  };

  server.maybeRetryDiscovery();
  await configuring.promise;
  const acquiring = server.acquire();
  const rejected = assert.rejects(acquiring, /安全拒绝调用/);
  await Promise.resolve();
  assert.equal(server.inflight, 0, "no model slot while discovery is still configuring");
  release.resolve();
  await rejected;
  assert.equal(server.inflight, 0);
});

test("malformed discovered tool entries fail closed instead of disappearing", async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: [] });
  server.requestRaw = async () => [{}];
  server.refreshIfStale = async () => {};

  await server.discoverNativeTools();
  assert.equal(server.discoveryDone, false);
  assert.match(String(server.discoveryFailure?.reason), /invalid tool entry/);
  await assert.rejects(server.acquire(), /原生工具表面尚未验证/);
  assert.equal(server.inflight, 0);
});

test("health RPCs forward host cancellation to their HTTP requests", { timeout: 10000 }, async (t) => {
  const requests = new EventEmitter();
  const listener = createServer((req) => requests.emit("request", req));
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    listener.close(resolve);
    listener.closeAllConnections?.();
  }));
  const server = fakeServer();
  server.url = `http://127.0.0.1:${listener.address().port}`;
  server.getSettings = () => ({
    debug: false,
    excludeAllNative: true,
    exposedNativeTools: [],
    excludeNativeTools: ["bash"],
  });

  const cases = [
    ["ping", (signal) => server.ping(signal)],
    ["serverInfo", (signal) => server.serverInfo(signal)],
    ["conversationStatus", (signal) => server.conversationStatus("conversation", signal)],
    ["requestRaw", (signal) => server.requestRaw("server.info", {}, { signal })],
  ];
  for (const [name, invoke] of cases) {
    const controller = new AbortController();
    const reason = new Error(`stop ${name}`);
    const received = once(requests, "request");
    const running = invoke(controller.signal);
    await received;
    controller.abort(reason);
    await assert.rejects(running, (error) => error === reason, name);
  }
});

test("stop aborts shared discovery without recording a failure", async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({
    debug: false,
    excludeAllNative: false,
    exposedNativeTools: [],
    excludeNativeTools: [],
  });
  const started = deferred();
  let requestSignal;
  server.requestRaw = async (_method, _params, { signal }) => {
    requestSignal = signal;
    started.resolve();
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };

  const waiter = server.discoverNativeTools();
  await started.promise;
  assert.equal(requestSignal.aborted, false);
  await server.stop();
  await waiter;
  assert.equal(requestSignal.aborted, true, "server teardown cancels the shared RPC");
  assert.equal(server.discoveryInFlight, null);
  assert.equal(server.discoveryController, null);
  assert.equal(server.discoveryFailure, null, "teardown is not a transient discovery failure");
});

test("shared discovery cancels each waiter without cancelling the others", { timeout: 2000 }, async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({
    debug: false,
    excludeAllNative: false,
    exposedNativeTools: [],
    excludeNativeTools: [],
  });
  const started = deferred();
  const answer = deferred();
  let requests = 0;
  server.requestRaw = async () => {
    requests += 1;
    started.resolve();
    return answer.promise;
  };

  const ownerController = new AbortController();
  const joinerController = new AbortController();
  const ownerReason = new Error("owner stopped");
  const joinerReason = new Error("joiner stopped");
  const owner = server.discoverNativeTools(ownerController.signal);
  const ownerRejected = assert.rejects(owner, (error) => error === ownerReason);
  await started.promise;
  const joiner = server.discoverNativeTools(joinerController.signal);
  const joinerRejected = assert.rejects(joiner, (error) => error === joinerReason);
  const survivor = server.discoverNativeTools();

  ownerController.abort(ownerReason);
  await ownerRejected;
  joinerController.abort(joinerReason);
  await joinerRejected;
  assert.equal(requests, 1, "cancelled waiters do not start replacement discoveries");

  answer.resolve([]);
  await survivor;
  assert.equal(requests, 1, "all waiters shared one discovery");
  assert.equal(server.discoveryDone, true);
  assert.equal(server.discoveryFailure, null, "host cancellation is not a discovery failure");
});

/* ------------------------------------------------------------------------
 * Warm-up conversation pinning: only a probe that finished clean may pin its
 * conversation; an agent_end error must not leave the next sweep re-attaching
 * to a dead-end. The pin is asserted through the exported store seam, so no
 * real `~/.meituan-catpaw` file is touched.
 * ---------------------------------------------------------------------- */

function agentEndStream(conversationId, reason) {
  const frame = {
    event: { type: "agent_end", data: { conversationId, ...(reason === undefined ? {} : { reason }) } },
  };
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      controller.close();
    },
  });
}

function stubWarmupStore() {
  const original = { load: warmupConversationStore.load, remember: warmupConversationStore.remember };
  const remembered = [];
  warmupConversationStore.load = () => null;
  warmupConversationStore.remember = (id) => {
    remembered.push(id);
  };
  return {
    remembered,
    restore() {
      warmupConversationStore.load = original.load;
      warmupConversationStore.remember = original.remember;
    },
  };
}

test("a warm-up probe whose agent_end reports an error does not pin its conversation", async () => {
  const server = fakeServer();
  const store = stubWarmupStore();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, body: agentEndStream("conv-err", "error") });
  try {
    await server.warmup();
    assert.deepEqual(store.remembered, [], "the next sweep must not re-attach to a dead-end conversation");
  } finally {
    store.restore();
    globalThis.fetch = originalFetch;
  }
});

test("a clean warm-up probe pins its conversation; an absent reason counts as clean", async () => {
  const server = fakeServer();
  const store = stubWarmupStore();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, body: agentEndStream("conv-ok", "completed") });
    await server.warmup();
    server.lastTouchMs = 0; // rewind the self-gate so the second probe is allowed
    globalThis.fetch = async () => ({ ok: true, status: 200, body: agentEndStream("conv-noreason", undefined) });
    await server.warmup();
    assert.deepEqual(store.remembered, ["conv-ok", "conv-noreason"]);
  } finally {
    store.restore();
    globalThis.fetch = originalFetch;
  }
});

/* ------------------------------------------------------------------------
 * Zero-inflight maintenance and start identity races.
 * ---------------------------------------------------------------------- */

test("acquire() serializes deferred refresh/revive and increments inflight only after maintenance", async () => {
  const server = fakeServer();
  const maintenance = deferred();
  let refreshes = 0;
  let revives = 0;
  server.refreshIfStale = async () => {
    refreshes += 1;
    await maintenance.promise;
  };
  server.reviveIfHung = async () => {
    revives += 1;
  };

  const pending = [server.acquire(), server.acquire(), server.acquire()];
  await Promise.resolve();
  assert.equal(refreshes, 1, "only the queue head may enter refresh");
  assert.equal(revives, 0, "revive must wait for refresh");
  assert.equal(server.inflight, 0, "maintenance is not a streaming call");

  maintenance.resolve();
  await Promise.all(pending);
  assert.equal(refreshes, 1, "concurrent zero-inflight callers share one refresh");
  assert.equal(revives, 1, "concurrent zero-inflight callers share one revive");
  assert.equal(server.inflight, 3, "each caller takes one slot after maintenance");

  await server.acquire();
  assert.equal(refreshes, 1, "an already-running call bypasses maintenance");
  assert.equal(revives, 1, "an already-running call bypasses maintenance");
  assert.equal(server.inflight, 4);
  for (let i = 0; i < 4; i += 1) server.end();
  assert.equal(server.inflight, 0);
  assert.equal(server.maintenanceQueue, null);
});

test("acquire() rejects a pre-aborted caller before maintenance or slot acquisition", async () => {
  const server = fakeServer();
  const controller = new AbortController();
  const reason = new Error("cancelled before acquire");
  controller.abort(reason);
  server.refreshIfStale = async () => assert.fail("cancelled callers must not enter maintenance");

  await assert.rejects(server.acquire(controller.signal), (error) => error === reason);
  assert.equal(server.inflight, 0);
  assert.equal(server.maintenanceQueue, null);
});

test("a cancelled acquire waiter leaves shared maintenance serialized and takes no slot", async () => {
  const server = fakeServer();
  const maintenance = deferred();
  let refreshes = 0;
  server.refreshIfStale = async () => {
    refreshes += 1;
    await maintenance.promise;
  };
  server.reviveIfHung = async () => {};

  const first = server.acquire();
  await Promise.resolve();
  const controller = new AbortController();
  const cancelled = server.acquire(controller.signal);
  await Promise.resolve();
  const reason = new Error("cancelled while queued");
  controller.abort(reason);
  await assert.rejects(cancelled, (error) => error === reason);
  assert.equal(server.inflight, 0, "cancellation does not cancel the shared maintenance operation");

  const third = server.acquire();
  await Promise.resolve();
  assert.equal(refreshes, 1, "the next caller still waits for the same maintenance");
  maintenance.resolve();
  await Promise.all([first, third]);
  assert.equal(refreshes, 1);
  assert.equal(server.inflight, 2, "only the two live callers take slots");
  server.end();
  server.end();
  assert.equal(server.maintenanceQueue, null);
});

test("a cancelled maintenance head still publishes completion for queued live callers", async () => {
  const server = fakeServer();
  const maintenance = deferred();
  const started = deferred();
  let refreshes = 0;
  let revives = 0;
  server.refreshIfStale = async () => {
    refreshes += 1;
    started.resolve();
    await maintenance.promise;
  };
  server.reviveIfHung = async () => { revives += 1; };

  const controller = new AbortController();
  const reason = new Error("maintenance owner cancelled");
  const head = server.acquire(controller.signal);
  const headRejected = assert.rejects(head, (error) => error === reason);
  await started.promise;
  const survivor = server.acquire();
  await Promise.resolve();
  controller.abort(reason);
  await headRejected;
  assert.equal(server.inflight, 0, "the cancelled owner never takes a slot");

  maintenance.resolve();
  await survivor;
  assert.equal(refreshes, 1, "the queued caller reuses the completed shared refresh");
  assert.equal(revives, 1, "shared maintenance finishes even after its owner cancels");
  assert.equal(server.inflight, 1);
  server.end();
  assert.equal(server.maintenanceQueue, null);
});

test("late stdout settles only its old start and cannot overwrite the replacement URL", async () => {
  const server = fakeServer();
  const settings = { cliPath: "fake-cli", debug: false };
  const oldProc = controllableProc(4151);
  const newProc = controllableProc(4152);
  const procs = [oldProc, newProc];
  server.spawnCli = () => procs.shift();

  const oldStart = server.spawnServer(settings, {});
  const newStart = server.spawnServer(settings, {});
  newProc.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4152"));
  assert.equal(await newStart, "http://127.0.0.1:4152");
  const replacementReady = Promise.resolve("replacement-ready");
  server.ready = replacementReady;

  oldProc.stdout.emit("data", Buffer.from("late listening on http://127.0.0.1:4151"));
  assert.equal(await oldStart, "http://127.0.0.1:4151", "the old caller may still settle");
  assert.equal(server.url, "http://127.0.0.1:4152", "stale stdout must not publish its URL");
  assert.equal(server.proc, newProc, "stale stdout must not replace the process");
  assert.equal(server.ready, replacementReady, "stale stdout must not clear ready");
});

test("late error rejects only its old start and cannot blank the replacement", async () => {
  const server = fakeServer();
  const settings = { cliPath: "fake-cli", debug: false };
  const oldProc = controllableProc(4161);
  const newProc = controllableProc(4162);
  const procs = [oldProc, newProc];
  server.spawnCli = () => procs.shift();

  const oldStart = server.spawnServer(settings, {});
  const newStart = server.spawnServer(settings, {});
  newProc.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4162"));
  await newStart;
  const replacementReady = Promise.resolve("replacement-ready");
  server.ready = replacementReady;

  const rejected = assert.rejects(oldStart, /late old-process error/);
  oldProc.emit("error", new Error("late old-process error"));
  await rejected;
  assert.equal(server.url, "http://127.0.0.1:4162", "stale error must not blank the fresh URL");
  assert.equal(server.proc, newProc, "stale error must not blank the fresh process");
  assert.equal(server.ready, replacementReady, "stale error must not clear fresh ready");
  assert.equal(oldProc.killed, true, "the stale failure may still kill its own process");
  assert.equal(newProc.killed, false, "the replacement must stay alive");
});

test("an old ready rejection cannot null a replacement ready promise, and stop waits for old settlement", async () => {
  const server = fakeServer();
  server.url = null;
  const oldStart = deferred();
  const newStart = deferred();
  let starts = 0;
  server.start = () => {
    starts += 1;
    if (starts === 1) return oldStart.promise;
    return newStart.promise.then((url) => {
      server.url = url;
      return url;
    });
  };
  server.discoverNativeTools = async () => {};

  const oldEnsure = server.ensure();
  const oldReady = server.ready;
  const oldRejection = assert.rejects(oldEnsure, /old start failed/);
  let stopped = false;
  const stopping = server.stop().then(() => {
    stopped = true;
  });
  const newEnsure = server.ensure();
  const replacementReady = server.ready;
  assert.notEqual(replacementReady, null);
  assert.notEqual(replacementReady, oldReady);
  await Promise.resolve();
  assert.equal(stopped, false, "stop must not return while the old start is pending");

  oldStart.reject(new Error("old start failed"));
  await oldRejection;
  await stopping;
  assert.equal(server.ready, replacementReady, "the identity-guarded old catch must preserve new ready");

  newStart.resolve("http://127.0.0.1:4172");
  assert.equal(await newEnsure, "http://127.0.0.1:4172");
  await server.stop();
});

test("an old start that succeeds after stop cannot arm sweep or discovery on the replacement", async () => {
  const server = fakeServer();
  server.url = null;
  const oldStart = deferred();
  const newStart = deferred();
  let starts = 0;
  let sweeps = 0;
  let discoveries = 0;
  server.start = () => {
    starts += 1;
    if (starts === 1) return oldStart.promise;
    return newStart.promise.then((url) => {
      server.url = url;
      return url;
    });
  };
  server.startWarmSweep = () => {
    sweeps += 1;
  };
  server.discoverNativeTools = async () => {
    discoveries += 1;
  };

  const oldEnsure = server.ensure();
  const oldRejection = assert.rejects(oldEnsure, /stopped or was replaced/);
  const stopping = server.stop();
  const newEnsure = server.ensure();
  const replacementReady = server.ready;

  oldStart.resolve("http://127.0.0.1:4181");
  await oldRejection;
  await stopping;
  assert.equal(server.ready, replacementReady);
  assert.equal(server.url, null, "the stale start did not publish a URL");
  assert.equal(sweeps, 0, "the stale continuation must not arm a timer");
  assert.equal(discoveries, 0, "the stale continuation must not discover on the replacement");

  newStart.resolve("http://127.0.0.1:4182");
  assert.equal(await newEnsure, "http://127.0.0.1:4182");
  assert.equal(sweeps, 1);
  assert.equal(discoveries, 1);
  await server.stop();
});

/* ------------------------------------------------------------------------
 * Authentication invalidation. Fixtures are synthetic temp files only.
 * ---------------------------------------------------------------------- */

function staleAuthServer(authPath) {
  const server = fakeServer();
  server.getSettings = () => ({ debug: false, authPath, cliPath: "fake-cli" });
  server.proc = controllableProc(4191);
  server.token = "synthetic-stale-token";
  server.killTree = (proc) => {
    proc.killed = true;
    setImmediate(() => proc.emit("exit", 0, null));
  };
  return server;
}

test("missing auth stops a live token/server and the next ensure reports login-required", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-missing-auth-"));
  const authPath = join(dir, "missing-auth.json");
  try {
    const server = staleAuthServer(authPath);
    await server.refreshIfStale();
    assert.equal(server.proc, null);
    assert.equal(server.url, null);
    assert.equal(server.token, null, "the stale CLI token must not survive");
    await assert.rejects(() => server.ensure(), /找不到妙手登录态/);

    const idle = fakeServer();
    idle.proc = null;
    idle.token = null;
    idle.getSettings = () => ({ debug: false, authPath });
    let stops = 0;
    idle.stop = async () => {
      stops += 1;
    };
    await idle.refreshIfStale();
    assert.equal(stops, 0, "no process and no token remains a no-op");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncated auth stops a live token/server instead of continuing with stale credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-truncated-auth-"));
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, '{"auth":{"accessToken":"synthetic"', "utf8");
  try {
    const server = staleAuthServer(authPath);
    await server.refreshIfStale();
    assert.equal(server.proc, null);
    assert.equal(server.token, null);
    await assert.rejects(() => server.ensure(), /登录态无法解析/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------
 * Warmup eligibility, single-flight, and discovery coordination.
 * ---------------------------------------------------------------------- */

test("concurrent warmup calls share one in-flight probe", async () => {
  const server = fakeServer();
  const store = stubWarmupStore();
  const response = deferred();
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    await response.promise;
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    const first = server.warmup();
    const second = server.warmup();
    await Promise.resolve();
    assert.equal(calls, 1, "the second caller must join the first probe");
    assert.ok(server.warmupInFlight, "the single-flight promise is published");
    response.resolve();
    await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal(server.warmupInFlight, null);
  } finally {
    store.restore();
    globalThis.fetch = originalFetch;
  }
});

test("acquire() waits only briefly behind a warm-up probe, then abandons it", async () => {
  // The probe's own ceiling is 60s. Inheriting that as a real turn's dead air
  // is the stuck-with-no-notice case: the caller must get its slot back long
  // before that, and the abandoned probe must be aborted rather than raced
  // (one CLI runs one agent turn at a time).
  const server = fakeServer();
  server.refreshIfStale = async () => {};
  server.reviveIfHung = async () => {};
  const controller = new AbortController();
  server.warmupController = controller;
  let settleProbe;
  server.warmupInFlight = new Promise((resolve) => {
    settleProbe = resolve;
  });

  const startedAt = Date.now();
  await server.acquire();
  const waited = Date.now() - startedAt;

  assert.ok(waited < 10_000, `the turn is not held for the probe's 60s ceiling (waited ${waited}ms)`);
  assert.equal(server.inflight, 1, "the turn still took its slot");
  assert.equal(controller.signal.aborted, true, "the over-long probe is abandoned, not raced");
  settleProbe();
});

test("warmup respects the explicit off switch", async () => {
  const server = fakeServer();
  server.getSettings = () => ({ debug: false, warmup: false, models: [{ id: "107", rate: 0 }] });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    await server.warmup();
    assert.equal(calls, 0);
    assert.equal(server.lastTouchMs, 0, "a disabled probe does not rearm warmth");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("warmup skips model 107 when merged live rate data says it is not free", async () => {
  const server = fakeServer();
  const settings = {
    debug: false,
    authPath: join(tmpdir(), "catpaw-warmup-no-auth.json"),
    baseURL: "http://127.0.0.1:0",
    models: [{ id: "107", rate: 0 }],
  };
  server.getSettings = () => settings;
  server.discoveryDone = true;
  replaceLiveCatalog(settings, [{ id: "107", rate: 0.25 }]);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    await server.warmup();
    assert.equal(calls, 0, "a static free row cannot override a live paid rate");
    assert.equal(server.lastTouchMs, 0);
  } finally {
    replaceLiveCatalog(settings, []);
    globalThis.fetch = originalFetch;
  }
});

test("warmup never overlaps an in-flight native-tool discovery", async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: false, exposedNativeTools: [], excludeNativeTools: [] });
  const read = deferred();
  server.requestRaw = async () => {
    await read.promise;
    return [];
  };
  const originalFetch = globalThis.fetch;
  let warmupCalls = 0;
  globalThis.fetch = async () => {
    warmupCalls += 1;
    return { ok: true, status: 200, body: fakeStream() };
  };
  try {
    const discovery = server.discoverNativeTools();
    await server.warmup();
    assert.equal(warmupCalls, 0, "discovery reconfiguration and a model turn must not overlap");
    read.resolve();
    await discovery;
    assert.equal(server.discoveryDone, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("configure success does not mark discovery done while native tools remain visible", async () => {
  const server = fakeServer();
  server.discoveryDone = false;
  server.getSettings = () => ({ debug: false, excludeAllNative: true, exposedNativeTools: [], excludeNativeTools: ["bash"] });
  let reads = 0;
  server.requestRaw = async (method) => {
    if (method === "agent.getAvailableTools") {
      reads += 1;
      return [{ toolUseName: "powershell" }];
    }
    if (method === "server.configure") return null;
    throw new Error(`unexpected ${method}`);
  };

  await server.discoverNativeTools();
  assert.equal(reads, 2, "discovery must read the final visible surface after configure");
  assert.equal(server.discoveryDone, false, "a remaining tool leaves discovery retriable");
  assert.deepEqual(server.visibleNativeTools, ["powershell"], "the doctor keeps the final visible list");
  assert.deepEqual(server.autoExcluded, [], "a tool that remains visible was not actually excluded");
  assert.equal(server.discoveryFailure?.count, 1);
  assert.match(String(server.discoveryFailure?.reason), /remain after server\.configure/);
});

/* ------------------------------------------------------------------------
 * Real Windows shim spawn. No CatPaw CLI, login, or backend is involved.
 * ---------------------------------------------------------------------- */

test("Windows starts a .cmd shim from a spaced path containing cmd metacharacters", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-cmd-shim-"));
  const shimDir = join(dir, "space & %TEMP% !bang! ^caret (x)");
  mkdirSync(shimDir);
  const shim = join(shimDir, "tiny.cmd");
  // Batch fixtures stay ASCII with CRLF, including on a CJK Windows account.
  writeFileSync(
    shim,
    "@echo off\r\necho listening on http://127.0.0.1:43127\r\nnode -e \"setTimeout(()=>{}, 30000)\"\r\n",
    { encoding: "ascii" },
  );
  const server = new CatPawServer(() => ({ debug: false }));
  try {
    const url = await server.spawnServer({ cliPath: shim, debug: false }, {});
    assert.equal(url, "http://127.0.0.1:43127");
    assert.equal(server.url, url);
    assert.equal(server.shellSpawn, true);
    assert.ok(server.proc?.pid, "the real cmd.exe shim process started");
    await server.stop();
    assert.equal(server.proc, null);
    assert.equal(server.url, null);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
