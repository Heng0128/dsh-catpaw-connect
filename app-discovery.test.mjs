/**
 * Discovery of the running 妙手 app's local agent server.
 *
 * Pure module-level: no process is spawned and no network is touched — the
 * process query and fetch are both injected. The cases pin the discovery
 * contract: candidate ordering (process-located ports first, static range as
 * fallback), the banner-ignoring-status identity check, the excludePids
 * filter, the optional server.info enrichment, and the "never throws, null
 * when nothing matches" bottom of the contract.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  discoverAppAgentServer,
  parseProcessQueryOutput,
  processQueryFor,
} from "./lib/app-discovery.mjs";

/**
 * A fake fetch keyed by "METHOD URL" (default GET). A route value may be a
 * response object, a function (called with init, may throw), or be absent
 * (any fetch to that key rejects — the "port not listening" case).
 * `calls` records every request in order.
 */
function makeFetch(routes = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, body: init.body });
    const route = routes[`${method} ${url}`];
    if (route === undefined) {
      throw new Error(`fetch: connection refused (${method} ${url})`);
    }
    return typeof route === "function" ? route(init) : route;
  };
  fetchFn.calls = calls;
  return fetchFn;
}

/** A minimal Response stand-in: status + text/json only. */
function http(status, body = "") {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

const BANNER = "CatPaw Agent Server";
const HIT_6983 = `GET http://127.0.0.1:6983/`;

test("candidate order: a process-located port is probed before the static range", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:8553/": http(200, "nginx: 404 not found"), // no banner
    [HIT_6983]: http(200, BANNER),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [{ pid: 1234, port: 8553 }],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6983");
  assert.equal(result?.source, "port-scan");
  // The process port was tried FIRST, then the range filled in.
  assert.equal(fetchFn.calls[0]?.url, "http://127.0.0.1:8553/");
  assert.equal(fetchFn.calls[1]?.url, "http://127.0.0.1:6983/");
  // No pids were known for a range-located hit: the key stays absent.
  assert.ok(!("pids" in result));
});

test("static range fallback: an empty process query starts at 6983", async () => {
  const fetchFn = makeFetch({
    [HIT_6983]: http(200, `Welcome to the ${BANNER}`),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6983");
  assert.equal(result?.source, "port-scan");
  assert.equal(fetchFn.calls[0]?.url, "http://127.0.0.1:6983/");
});

test("the banner is matched in the body and the status code is ignored", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:6983/": http(500, "internal error"), // no banner, wrong port
    "GET http://127.0.0.1:6984/": http(404, `404 page, but the ${BANNER} banner sticks`),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6984");
  assert.equal(result?.source, "port-scan");
});

test("excludePids: a hit port owned by an excluded PID is skipped", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:7000/": http(200, BANNER), // must never be probed
    [HIT_6983]: http(200, BANNER),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [{ pid: 4242, port: 7000 }],
    excludePids: [4242],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6983");
  assert.equal(result?.source, "port-scan");
  assert.ok(
    !fetchFn.calls.some((call) => call.url === "http://127.0.0.1:7000/"),
    "the excluded port must not be probed at all",
  );
});

test("excludePids: a port still owned by a non-excluded PID is probed", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:7000/": http(200, BANNER),
    "GET http://127.0.0.1:7001/": http(200, BANNER),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [
      { pid: 4242, port: 7000 },
      { pid: 9999, port: 7001 },
    ],
    excludePids: [4242],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:7001");
  assert.equal(result?.source, "process");
  assert.deepEqual(result?.pids, [9999]);
  assert.ok(
    !fetchFn.calls.some((call) => call.url === "http://127.0.0.1:7000/"),
    "the fully-excluded port must be skipped, its sibling probed",
  );
});

test("garbage excludePids entries are coerced: the numeric one still excludes", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:7000/": http(200, BANNER),
    [HIT_6983]: http(200, BANNER),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [{ pid: 4242, port: 7000 }],
    excludePids: ["4242", NaN, undefined, 4242],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6983");
  assert.ok(
    !fetchFn.calls.some((call) => call.url === "http://127.0.0.1:7000/"),
  );
});

test("a server.info failure does not demote the hit", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:6985/": http(200, BANNER),
    "POST http://127.0.0.1:6985/api": () => {
      throw new Error("api down");
    },
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [{ pid: 1234, port: 6985 }],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6985");
  assert.equal(result?.source, "process");
  assert.deepEqual(result?.pids, [1234]);
  assert.ok(!("version" in result));
  assert.ok(!("serverInfo" in result));
});

test("a server.info success fills version and serverInfo", async () => {
  const info = { name: "CatPaw Agent", version: "1.2.0-beta.57", architecture: "Unified" };
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:6985/": http(200, BANNER),
    "POST http://127.0.0.1:6985/api": http(
      200,
      JSON.stringify({ jsonrpc: "2.0", id: "whatever", result: info }),
    ),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [{ pid: 1234, port: 6985 }],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6985");
  assert.equal(result?.version, "1.2.0-beta.57");
  assert.deepEqual(result?.serverInfo, info);
  // The enrichment request is a JSON-RPC server.info against /api.
  const post = fetchFn.calls.find((call) => call.method === "POST");
  assert.equal(post?.url, "http://127.0.0.1:6985/api");
  const body = JSON.parse(post?.body);
  assert.equal(body.method, "server.info");
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(typeof body.id, "string");
});

test("when nothing carries the banner the result is null, never a throw", async () => {
  const fetchFn = makeFetch({}); // every probe rejects
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [],
  });
  assert.equal(result, null);
});

test("a rejecting process query degrades to the static range", async () => {
  const fetchFn = makeFetch({
    [HIT_6983]: http(200, BANNER),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => {
      throw new Error("powershell exploded");
    },
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6983");
  assert.equal(result?.source, "port-scan");
});

test("malformed process entries are dropped, valid ones keep their pids", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:42/": http(200, "some other service"),
    [HIT_6983]: http(200, BANNER),
  });
  const result = await discoverAppAgentServer({
    fetchFn,
    // "abc" port, port out of range, null, bare number 42, and one good
    // object entry on 6983 (which the static range would also offer —
    // the process copy wins and keeps its pid).
    runProcessQuery: async () => [{ port: "abc" }, { port: 70000 }, null, 42, { pid: 7, port: 6983 }],
  });
  assert.equal(result?.baseUrl, "http://127.0.0.1:6983");
  assert.equal(result?.source, "process");
  assert.deepEqual(result?.pids, [7]);
  assert.ok(
    !fetchFn.calls.some((call) => call.url === "http://127.0.0.1:70000/"),
    "out-of-range ports are not candidates",
  );
});

test("a custom banner option is honored", async () => {
  const fetchFn = makeFetch({
    "GET http://127.0.0.1:6983/": http(200, "FooBar"),
  });
  const hit = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [],
    banner: "FooBar",
  });
  assert.equal(hit?.baseUrl, "http://127.0.0.1:6983");
  const miss = await discoverAppAgentServer({
    fetchFn,
    runProcessQuery: async () => [],
    banner: "Not FooBar",
  });
  assert.equal(miss, null);
});

test("processQueryFor: non-Windows platforms resolve to [] without spawning", async () => {
  assert.deepEqual(await processQueryFor("linux")(), []);
  assert.deepEqual(await processQueryFor("darwin")(), []);
  // The Windows flavour must NOT be called here: it starts a real
  // PowerShell process. Pinning its shape is enough for this suite.
  assert.equal(typeof processQueryFor("win32"), "function");
});

test("parseProcessQueryOutput: pid/port lines are parsed and deduplicated", () => {
  const stdout = "4242 8553\r\n4242 8553\n9999 9465\nnot-a-number 1\n7 70000\n";
  assert.deepEqual(parseProcessQueryOutput(stdout), [
    { pid: 4242, port: 8553 },
    { pid: 9999, port: 9465 },
  ]);
  assert.deepEqual(parseProcessQueryOutput(""), []);
  assert.deepEqual(parseProcessQueryOutput(null), []);
});
