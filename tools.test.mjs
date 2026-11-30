import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { replaceLiveCatalog } from "./lib/catalog.mjs";
import { readSettings } from "./lib/config.mjs";
import { registerCatPawTools } from "./lib/register-tools.mjs";
import { LOGIN_CONFIG_PATH } from "./login.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout(promise, label, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function settingsIn(dir, overrides = {}) {
  const settings = readSettings({
    authPath: join(dir, "auth.json"),
    gateway: "http://127.0.0.1:9",
    baseURL: "http://127.0.0.1:9",
    ...overrides,
  });
  settings.cliPath = overrides.cliPath ?? "";
  return settings;
}

function register(settings, server, context = {}) {
  const definitions = [];
  const ctx = {
    tools: { register: (definition) => definitions.push(definition) },
    fiber: { entry: { id: "catpaw-test" } },
    ...context,
  };
  registerCatPawTools(ctx, () => settings, server);
  return { ctx, definitions, tools: Object.fromEntries(definitions.map((tool) => [tool.name, tool])) };
}

function serverStub(overrides = {}) {
  return {
    url: null,
    proc: null,
    ping: async () => ({ up: false }),
    serverInfo: async () => null,
    conversationStatus: async () => null,
    discoverNativeTools: async () => {},
    visibleNativeTools: undefined,
    nativeTools: undefined,
    autoExcluded: [],
    discoveryFailure: null,
    discoveryInFlight: null,
    lastCall: null,
    recentCalls: [],
    ...overrides,
  };
}

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return { server, baseURL: `http://127.0.0.1:${server.address().port}` };
}

async function closedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function reportLine(report, label) {
  const line = report.split("\n").find((entry) => entry.startsWith(`${label}:`));
  assert.ok(line, `doctor report has a ${label} line`);
  return line;
}

test("all four tools honor a pre-aborted host execution signal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-abort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tools } = register(settingsIn(dir), serverStub());
  const controller = new AbortController();
  const reason = new Error("host stopped");
  controller.abort(reason);

  for (const [name, args] of [
    ["catpaw_login", {}],
    ["catpaw_doctor", {}],
    ["catpaw_config", {}],
    ["catpaw_auth_status", {}],
  ]) {
    await assert.rejects(tools[name].execute(args, { signal: controller.signal }), (error) => error === reason, name);
  }
});

test("auth_status renders an unreachable gateway as unverifiable, not expired", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = "test-private-token";
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    auth: { accessToken: token, loginType: "passport" },
    account: { uid: "42", name: "测试账号" },
    updatedAt: 123,
  }));
  const port = await closedPort();
  const settings = settingsIn(dir, { gateway: `http://127.0.0.1:${port}` });
  const { tools } = register(settings, serverStub());
  const tool = tools.catpaw_auth_status;

  const out = await tool.execute({}, { signal: new AbortController().signal });
  assert.equal(out.loggedIn, true);
  assert.equal(out.valid, false);
  assert.match(out.message, /无法验证/);
  assert.doesNotMatch(out.message, /token 已失效/);
  const rendered = tool.output.render({}, out).map((block) => block.text).join("\n");
  assert.match(rendered, /无法验证/);
  assert.doesNotMatch(rendered, /token 已失效/);
  assert.doesNotMatch(JSON.stringify(out), /test-private-token/, "tool output never contains the token");
});

test("auth_status forwards cancellation to its gateway probe", { timeout: 10000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-auth-cancel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({
    auth: { accessToken: "test-private-token", loginType: "passport" },
    account: { uid: "42" },
    updatedAt: 123,
  }));
  const started = deferred();
  const { baseURL } = await listen(t, (req, res) => {
    assert.equal(req.headers["x-auth-token"], "test-private-token");
    started.resolve();
    // Deliberately leave the response open until the client aborts.
  });
  const { tools } = register(settingsIn(dir, { gateway: baseURL }), serverStub());
  const controller = new AbortController();
  const reason = new Error("stop auth probe");
  const running = tools.catpaw_auth_status.execute({}, { signal: controller.signal });
  await withTimeout(started.promise, "gateway probe");
  controller.abort(reason);
  await assert.rejects(running, (error) => error === reason);
});

test("doctor reports a recorded listener with failed ping and unfinished discovery honestly", { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-doctor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  let pingSignal;
  let discoverySignal;
  const server = serverStub({
    url: "http://127.0.0.1:65530",
    proc: { pid: 4242 },
    ping: async (received) => {
      pingSignal = received;
      return { up: false, httpStatus: 503 };
    },
    discoverNativeTools: async (received) => {
      discoverySignal = received;
    },
  });
  const { tools } = register(settingsIn(dir), server);
  const { report } = await tools.catpaw_doctor.execute({}, { signal });

  const local = reportLine(report, "本地服务");
  assert.match(local, /已记录进程 4242/);
  assert.match(local, /监听地址 http:\/\/127\.0\.0\.1:65530/);
  assert.match(local, /ping 失败/);
  assert.doesNotMatch(local, /已启动/);
  assert.equal(pingSignal, signal);
  assert.equal(discoverySignal, signal);
  assert.match(reportLine(report, "原生工具"), /本地服务已有记录；原生工具发现尚未完成/);
  assert.doesNotMatch(report, /已启动/, "a failed ping must not claim the service is started");
});

test("doctor names a failed conversation-mapping write on the 上一次调用 line", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-mapwrite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = serverStub({
    lastCall: { at: Date.now(), model: "m", ms: 12, outcome: "stop", detail: "", directorySource: "config" },
    lastMappingWriteError: { at: Date.now(), reason: "锁超时" },
  });
  const { tools } = register(settingsIn(dir), server);
  const { report } = await tools.catpaw_doctor.execute({}, { signal: new AbortController().signal });
  assert.match(reportLine(report, "上一次调用"), /会话映射写入失败（锁超时[^）]*）/);
});

test("doctor distinguishes failed native-tool discovery from a stopped service", { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-discovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const failedServer = serverStub({
    url: "http://127.0.0.1:65530",
    ping: async () => ({ up: true, ms: 2 }),
    serverInfo: async () => ({ version: "1.2.3" }),
    discoveryFailure: { count: 2, reason: "query timeout" },
  });
  const failed = register(settingsIn(dir), failedServer).tools;
  const failedReport = (await failed.catpaw_doctor.execute({}, { signal: new AbortController().signal })).report;
  assert.match(reportLine(failedReport, "原生工具"), /发现失败（本地服务已启动；.*query timeout/);

  const stopped = register(settingsIn(dir), serverStub()).tools;
  const stoppedReport = (await stopped.catpaw_doctor.execute({}, { signal: new AbortController().signal })).report;
  assert.match(reportLine(stoppedReport, "原生工具"), /本地服务未启动/);
  assert.doesNotMatch(reportLine(stoppedReport, "原生工具"), /发现失败/);
});

test("catpaw_config counts models using the active profile's live catalog", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-config-catalog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = settingsIn(dir, {
    models: [
      { id: "107", name: "Static free", rate: 0 },
      { id: "108", name: "Live free A", rate: 1 },
      { id: "109", name: "Live free B", rate: 1 },
    ],
    hidePaidModels: true,
  });
  replaceLiveCatalog(settings, [{ id: "107", rate: 1 }, { id: "108", rate: 0 }, { id: "109", rate: 0 }]);
  t.after(() => replaceLiveCatalog(settings, []));
  const { tools } = register(settings, serverStub());

  const out = await tools.catpaw_config.execute({}, { signal: new AbortController().signal });
  assert.equal(out.shownCount, 2);
  assert.match(out.message, /选择器展示 2\/3 个模型/);
});

test("catpaw_config stops waiting when the host cancels an editor write", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-config-cancel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const started = deferred();
  const finish = deferred();
  const editor = {
    edit: async () => {
      started.resolve();
      return finish.promise;
    },
  };
  const { tools } = register(settingsIn(dir), serverStub(), {
    get: (name) => {
      assert.equal(name, "configEditor");
      return editor;
    },
  });
  const controller = new AbortController();
  const reason = new Error("stop config edit");
  const running = tools.catpaw_config.execute({ hidePaidModels: false }, { signal: controller.signal });
  await withTimeout(started.promise, "config editor");
  controller.abort(reason);
  await assert.rejects(running, (error) => error === reason);
  finish.reject(new Error("late editor failure"));
  await new Promise((resolve) => setImmediate(resolve));
});

test("catpaw_login aborts and settles the old flow before starting a restart", { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-tools-login-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const firstSeen = deferred();
  const secondSeen = deferred();
  const firstAborted = deferred();
  const events = [];
  let loginConfigRequests = 0;
  const { baseURL } = await listen(t, (req, res) => {
    if (!req.url.startsWith(LOGIN_CONFIG_PATH)) {
      res.writeHead(404).end();
      return;
    }
    loginConfigRequests += 1;
    const noteAbort = (label, deferredAbort) => {
      let noted = false;
      const abort = () => {
        if (noted) return;
        noted = true;
        events.push(label);
        deferredAbort?.resolve();
      };
      req.once("aborted", abort);
      res.once("close", abort);
    };
    if (loginConfigRequests === 1) {
      events.push("first-request");
      noteAbort("first-aborted", firstAborted);
      firstSeen.resolve();
    } else {
      events.push("second-request");
      noteAbort("second-aborted");
      secondSeen.resolve();
    }
    // Never return login-config: no browser is opened and no credential is written.
  });
  const { tools } = register(settingsIn(dir, { gateway: baseURL }), serverStub());
  const firstController = new AbortController();
  const secondController = new AbortController();
  t.after(() => {
    firstController.abort();
    secondController.abort();
  });
  const first = tools.catpaw_login.execute({}, { signal: firstController.signal }).then(
    () => null,
    (error) => error,
  );
  await withTimeout(firstSeen.promise, "first login request");

  const second = tools.catpaw_login.execute({ restart: true }, { signal: secondController.signal }).then(
    () => null,
    (error) => error,
  );
  await withTimeout(secondSeen.promise, "restarted login request");
  await withTimeout(firstAborted.promise, "old login abort");
  const firstError = await first;
  assert.ok(firstError instanceof Error);
  assert.match(firstError.message, /登录已被新的请求替换/);
  assert.ok(events.indexOf("first-aborted") < events.indexOf("second-request"), events.join(" → "));

  const reason = new Error("stop restarted login");
  secondController.abort(reason);
  const secondError = await second;
  assert.equal(secondError, reason);
});
