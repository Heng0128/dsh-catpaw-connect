/**
 * Discovery of the running 妙手 (CatPaw) App's local agent server.
 *
 * Batch 1-B: the module + unit tests only; the doctor line that consumes it is
 * wired in a later batch. The question it answers: "is the user's own 妙手
 * app running right now, and on which port does its catpaw-cli agent server
 * listen?" — the discovery half of the planned attach mode, and the input a
 * future doctor line will use to version-check the app's CLI against the one
 * this plugin spawns.
 *
 * Protocol facts pinned by a sister project's probes (妙手 2026.1112,
 * beta.57-era CLI):
 *   - the agent server binds 127.0.0.1 on a DYNAMIC port: 6984/6985 were seen,
 *     but also 8553/9465/14608 — a static range alone misses real
 *     installations, so the process-located ports come first and the range
 *     6983..6990 is only a fallback;
 *   - `GET /` on that port answers with a body containing the banner
 *     `CatPaw Agent Server` regardless of the status code, and no other
 *     loopback service carries that banner — so the banner, not the status,
 *     is the identity check;
 *   - the app's CLI process is named `catpaw-cli`; on Windows its listening
 *     ports are locatable in ONE PowerShell call (`Get-Process` →
 *     `Get-NetTCPConnection` filtered by `OwningProcess`).
 *
 * Discovery strategy:
 *   1. candidates = process-located ports (pid-associated, preferred) ∪ the
 *      static range 6983..6990, deduplicated, process ports first;
 *   2. probe SEQUENTIALLY, one port at a time (a concurrent fan-out would
 *      fire 8+ connections at once in the common "app not running" case):
 *      `GET http://127.0.0.1:<port>/` with a 1s timeout, banner in the body
 *      text → hit;
 *   3. on a hit, optionally ask `POST /api` for a JSON-RPC `server.info`
 *      (2s timeout) to lift the version/identity out of the live server; a
 *      failure there never demotes the hit;
 *   4. nothing hit → `null`.
 *
 * The exported function NEVER throws: any synchronous or asynchronous failure
 * anywhere in the flow resolves to `null`, so the consuming doctor line needs
 * no try/catch of its own.
 *
 * Nothing is spawned unless the DEFAULT process query runs on Windows (one
 * `powershell.exe` call, 5s timeout, hidden window); tests inject
 * `runProcessQuery` and `fetchFn` instead and therefore stay spawn-free.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";

/** The agent server always binds loopback; no other host is a candidate. */
const LOOPBACK_HOST = "127.0.0.1";

/** Banner in the `GET /` body that identifies the CatPaw agent server. */
const DEFAULT_BANNER = "CatPaw Agent Server";

/** Static fallback range (inclusive): seen ports, plus the common low ones. */
const PORT_RANGE_FIRST = 6983;
const PORT_RANGE_LAST = 6990;

/** One port probe budget: an unresponsive-but-connected service must not stall discovery. */
const PROBE_TIMEOUT_MS = 1000;

/** The optional server.info follow-up budget; it is enrichment, not the hit. */
const INFO_TIMEOUT_MS = 2000;

/** The whole PowerShell call gets 5s: process start is 200~800ms, allow slack. */
const PROCESS_QUERY_TIMEOUT_MS = 5000;

/** The app's CLI process name (both platforms use `catpaw-cli`). */
const PROCESS_NAME = "catpaw-cli";

/**
 * One PowerShell call that does both steps (PID lookup, then listening ports):
 *   1. PIDs of every `catpaw-cli` process; none → clean exit, empty output;
 *   2. their `Listen`-state TCP connections, one "pid port" line per pair.
 *
 * Every failure mode (no such process, missing cmdlet, permission, timeout)
 * exits normally with empty output — the caller treats empty as "no process
 * data, fall back to the static range", never as an error.
 */
const PROCESS_QUERY_SCRIPT = [
  `$pids = @(Get-Process -Name ${PROCESS_NAME} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)`,
  "if ($pids.Count -eq 0) { exit 0 }",
  "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |",
  "  Where-Object { $pids -contains $_.OwningProcess } |",
  '  ForEach-Object { "{0} {1}" -f $_.OwningProcess, $_.LocalPort }',
].join("\n");

/**
 * Parse the PowerShell output (one "pid port" line per pair) into
 * `{ pid, port }` entries. Malformed lines and out-of-range ports are
 * dropped; a port seen twice (two PIDs on one port) keeps the first pid.
 * Pure: unit-testable and used by the default query.
 */
export function parseProcessQueryOutput(stdout) {
  const entries = [];
  const seenPorts = new Set();
  if (typeof stdout !== "string") return entries;
  for (const raw of stdout.split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/);
    const pid = Number.parseInt(parts[0], 10);
    const port = Number.parseInt(parts[1], 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (seenPorts.has(port)) continue;
    seenPorts.add(port);
    entries.push({ pid, port });
  }
  return entries;
}

/**
 * The default process query for ONE platform (the platform decision is pure
 * and exported so tests can pin it without spawning):
 *   - non-Windows: `catpaw-cli` port location is unimplemented — resolves to
 *     `[]` immediately, no process is ever started;
 *   - Windows: the single PowerShell call above. It NEVER rejects: any
 *     failure (missing binary, timeout, parse) resolves to `[]`, leaving the
 *     static range as the fallback.
 *
 * The Windows path is exercised for real only by the doctor on a Windows
 * machine; unit tests inject `runProcessQuery` instead.
 */
export function processQueryFor(platform) {
  if (platform !== "win32") return async () => [];
  return runWindowsProcessQuery;
}

/**
 * The Windows implementation of the default process query (see
 * {@link processQueryFor}). Always settles, never rejects.
 */
function runWindowsProcessQuery() {
  return new Promise((resolve) => {
    try {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", PROCESS_QUERY_SCRIPT],
        { timeout: PROCESS_QUERY_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          if (error !== null || typeof stdout !== "string") {
            resolve([]);
            return;
          }
          resolve(parseProcessQueryOutput(stdout));
        },
      );
    } catch {
      // execFile itself refused to start: same as "no data".
      resolve([]);
    }
  });
}

/**
 * Discover the running app's agent server.
 *
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchFn] Fetch implementation; defaults to
 *   the global `fetch`. Injected in tests.
 * @param {() => Promise<Array<number | { pid?: number, port: number }>>}
 *   [options.runProcessQuery] Where the process-located candidate ports come
 *   from. Defaults to {@link processQueryFor} for `process.platform`
 *   (Windows: the PowerShell call; elsewhere: `[]`). Each entry may be a
 *   bare port or `{ pid, port }`; entries without a valid `port` are
 *   dropped.
 * @param {Array<number>} [options.excludePids] PIDs that OWNED the process
 *   query but must not be reported as the hit — this plugin's own spawned
 *   catpaw-cli (the doctor will pass `server.proc?.pid`). A candidate port
 *   whose KNOWN pids are all excluded is skipped; a port with unknown or
 *   partially-excluded pids is still probed. Non-numeric entries ignored.
 * @param {string} [options.banner] The banner to look for in the `GET /`
 *   body; defaults to `CatPaw Agent Server`.
 *
 * @returns {Promise<{
 *   baseUrl: string,
 *   source: "process" | "port-scan",
 *   version?: string,
 *   serverInfo?: object,
 *   pids?: number[],
 * } | null>} The hit (`baseUrl` like `http://127.0.0.1:8553`, `source` how
 * the port was located, `pids` only when process-located, `version` /
 * `serverInfo` only when the follow-up answered), or `null` when no
 * candidate carries the banner. Never throws.
 */
export async function discoverAppAgentServer(options = {}) {
  try {
    return await discoverAppAgentServerImpl(options);
  } catch {
    // The contract is "never throws": any unexpected shape in options or an
    // injected callable that rejects falls out the same way.
    return null;
  }
}

/** The real work; the public wrapper above is only the catch-all. */
async function discoverAppAgentServerImpl(options) {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const runProcessQuery = options.runProcessQuery ?? processQueryFor(process.platform);
  const banner = options.banner ?? DEFAULT_BANNER;

  // PIDs the caller says are "ours" (the plugin's own spawned CLI): a hit
  // port belonging to them would be our server, not the app's.
  const excluded = new Set();
  for (const raw of options.excludePids ?? []) {
    const pid = Number(raw);
    if (Number.isInteger(pid) && pid > 0) excluded.add(pid);
  }

  // —— candidates: process-located ports first, static range fills the gaps —
  const candidates = [];
  const seenPorts = new Set();
  let processEntries = [];
  try {
    processEntries = await runProcessQuery();
  } catch {
    processEntries = []; // a rejecting query degrades to "no process data"
  }
  if (!Array.isArray(processEntries)) processEntries = [];
  for (const entry of processEntries) {
    let pid;
    let port;
    if (typeof entry === "number") {
      port = entry;
    } else if (entry && typeof entry === "object") {
      pid = entry.pid;
      port = entry.port;
    }
    if (typeof pid === "number" && !Number.isInteger(pid)) pid = undefined;
    if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (seenPorts.has(port)) continue;
    seenPorts.add(port);
    candidates.push({ port, source: "process", pids: pid !== undefined ? [pid] : [] });
  }
  for (let port = PORT_RANGE_FIRST; port <= PORT_RANGE_LAST; port += 1) {
    if (seenPorts.has(port)) continue;
    seenPorts.add(port);
    candidates.push({ port, source: "port-scan", pids: [] });
  }

  // —— sequential banner probes —
  for (const candidate of candidates) {
    // A port whose known owners are ALL excluded is our own server, not the
    // app's: skip it. Unknown owners (no pids recorded) stay probeable.
    if (
      candidate.source === "process" &&
      candidate.pids.length > 0 &&
      candidate.pids.every((pid) => excluded.has(pid))
    ) {
      continue;
    }
    const baseUrl = `http://${LOOPBACK_HOST}:${candidate.port}`;
    let body;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      try {
        const response = await fetchFn(`${baseUrl}/`, { signal: controller.signal });
        body = await response.text();
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Unlisted port, timeout, or a fetch that rejects: next candidate.
      continue;
    }
    if (typeof body !== "string" || !body.includes(banner)) continue;

    // Hit. The optional enrichment must never demote it.
    const result = { baseUrl, source: candidate.source };
    if (candidate.pids.length > 0) result.pids = candidate.pids;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), INFO_TIMEOUT_MS);
      let envelope;
      try {
        const response = await fetchFn(
          `${baseUrl}/api`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", method: "server.info", id: randomUUID() }),
            signal: controller.signal,
          },
        );
        envelope = await response.json();
      } finally {
        clearTimeout(timer);
      }
      const info = envelope && typeof envelope === "object" ? envelope.result : undefined;
      if (info && typeof info === "object") {
        result.serverInfo = info;
        if (typeof info.version === "string") result.version = info.version;
      }
    } catch {
      // intentional: process probe failed; treat the app server as absent
      // server.info unanswered (status, JSON shape, timeout): the hit stands
      // without the enrichment.
    }
    return result;
  }
  return null;
}
