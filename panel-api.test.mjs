// 状态数据桥（lib/panel-api.mjs）的契约用例：只读快照、脱敏边界、路由门禁；
// applyPanelPatch 保留给 catpaw_config 工具的宿主侧写回，一并钉住。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PANEL_VERSION,
  applyPanelPatch,
  buildPanelStatus,
  createPanelHandler,
  describeCli,
} from "./lib/panel-api.mjs";

const root = fileURLToPath(new URL("./", import.meta.url));
const missingAuth = join(root, "temp", "panel-api-test-missing-auth.json");

function makeSettings(overrides = {}) {
  return {
    cliPath: "",
    authPath: missingAuth,
    baseURL: "https://ai.catpaw.meituan.com",
    gateway: "https://catx.nocode.cn",
    models: [
      { id: "107", name: "LongCat-2.5", rate: 0, aliases: ["10002544"] },
      { id: "89", name: "DeepSeek-V4", rate: 1.5 },
    ],
    deprecations: [],
    ...overrides,
  };
}

function fakeRequest({ method = "GET", url = "/api/dsh-catpaw/status" } = {}) {
  return { method, url, [Symbol.asyncIterator]: async function* iterate() {} };
}

function fakeResponse() {
  const state = { status: 0, headers: {}, body: "" };
  return {
    state,
    writeHead(status, headers) {
      state.status = status;
      state.headers = headers ?? {};
    },
    end(payload) {
      state.body = payload ?? "";
    },
  };
}

async function call(handler, options) {
  const response = fakeResponse();
  await handler(fakeRequest(options), response);
  let payload;
  try {
    payload = JSON.parse(response.state.body);
  } catch {
    payload = undefined;
  }
  return { status: response.state.status, payload };
}

test("PANEL_VERSION 与 package.json 同步", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(PANEL_VERSION, manifest.version);
});

test("buildPanelStatus：集齐状态区所需字段且不含 token", () => {
  const server = {
    proc: {},
    url: "http://127.0.0.1:54321",
    lastCall: { at: 1767225600000, model: "107", ms: 12345, outcome: "tool-calls", detail: "2 个工具调用" },
    discoveryDone: true,
    visibleNativeTools: [],
    autoExcluded: ["powershell"],
    relayShellLeak: [],
    discoveryFailure: null,
  };
  const status = buildPanelStatus({ settings: makeSettings(), server });
  assert.equal(status.ok, true);
  assert.equal(status.plugin.name, "dsh-catpaw");
  assert.equal(status.server.running, true);
  assert.equal(status.lastCall.model, "107");
  assert.equal(status.nativeTools.autoExcluded[0], "powershell");
  assert.equal(status.catalog.configured, 2);
  // 安全边界：整个快照里不得出现任何凭据字段（thinkingBudgetTokens 之类配置键不在此列）。
  const serialized = JSON.stringify(status);
  assert.doesNotMatch(serialized, /accessToken|refreshToken|"token"/i);
  assert.deepEqual(Object.keys(status.auth).sort(), ["loginType", "name", "present", "updatedAt"]);
  // 未登录（不存在的 authPath）→ 只报缺失，不抛错。
  assert.equal(status.auth.present, false);
});

test("describeCli：找不到的路径如实报未找到，不抛错", () => {
  assert.deepEqual(describeCli(""), { path: "", found: false, format: null, foreign: false });
  const info = describeCli(join(root, "package.json"));
  assert.equal(info.found, true);
  assert.equal(info.format, null, "非二进制文件返回 null（让 spawn 决定）");
  assert.equal(info.foreign, false);
});

test("applyPanelPatch：嵌套组合并且不修改入参（catpaw_config 工具写回用）", () => {
  const current = { hidePaidModels: true, thinking: { enabled: true, budgetTokens: 8192 } };
  const next = applyPanelPatch(current, { thinkingBudgetTokens: 2048, conversationContinuity: false });
  assert.equal(next.thinking.budgetTokens, 2048);
  assert.equal(next.thinking.enabled, true, "同组其他键必须保留");
  assert.equal(next.conversationContinuity, false);
  assert.equal(current.thinking.budgetTokens, 8192, "入参不得被原地修改");
});

test("路由：GET /status 返回快照；未知路径 404；写路径已移除", async () => {
  const handler = createPanelHandler({ getSettings: () => makeSettings() });
  const status = await call(handler, { url: "/api/dsh-catpaw/status" });
  assert.equal(status.status, 200);
  assert.equal(status.payload.ok, true);

  const missing = await call(handler, { url: "/api/dsh-catpaw/nope" });
  assert.equal(missing.status, 404);

  // 配置写入统一走 ctx.configForms：这条自造路由不应再存在。
  const post = await call(handler, { method: "POST", url: "/api/dsh-catpaw/config" });
  assert.equal(post.status, 404);
});

test("路由：宿主 connection 门禁优先于一切处理", async () => {
  const handler = createPanelHandler({
    getSettings: () => {
      throw new Error("不该被调用");
    },
    requestRejection: () => 403,
  });
  const response = fakeResponse();
  await handler(fakeRequest({ url: "/api/dsh-catpaw/status" }), response);
  assert.equal(response.state.status, 403);
  assert.equal(response.state.body, "forbidden");
});
