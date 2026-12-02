/**
 * 设置面板的 HTTP 数据桥：`/api/dsh-catpaw/*`。
 *
 * 只服务**状态页**（client.js 的 settings.section）：运行时事实（CLI / 登录态 /
 * 本地服务 / 最近一次调用 / 原生工具表面 / 模型目录 / 弃用键）没有对应的宿主
 * 客户端服务，故走这条只读前缀路由。**配置写入不在这里**——按宿主约定，插件
 * 配置的编辑走 `ctx.configForms`（schema 校验 + revision 冲突保护），由浏览器
 * 半侧直接提交，不再自造写路径（原 POST /config 已移除）。
 *
 * 安全边界：状态接口绝不外泄 token——登录态只上报「是否存在 + 账号名 + 更新时间」；
 * 请求先过宿主 `connection.requestRejection`（若宿主提供），再进路由。
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { liveCatalogEntries, liveCatalogSource } from "./catalog.mjs";
import { classifyCliBinary, readAuth } from "./config.mjs";

/** 插件版本，与 package.json 同步（打包后 package.json 仍在包根）。 */
export const PANEL_VERSION = JSON.parse(
  readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
).version;

/**
 * 把面板补丁合并进插件行当前配置。`thinkingBudgetTokens` 落进嵌套的 `thinking`
 * 组（与 settings-schema 的结构一致），其余键顶层展开。返回新对象，不改入参。
 *
 * 保留给 `catpaw_config` 工具的宿主侧写回使用（agent 工具路径）；设置面板的
 * 配置写入已统一到 configForms，不再经过这里。
 */
export function applyPanelPatch(current, patch) {
  const base = current && typeof current === "object" ? { ...current } : {};
  const next = { ...base };
  for (const [field, value] of Object.entries(patch)) {
    if (field === "thinkingBudgetTokens") {
      const group = next.thinking && typeof next.thinking === "object" ? { ...next.thinking } : {};
      group.budgetTokens = value;
      next.thinking = group;
      continue;
    }
    next[field] = value;
  }
  return next;
}

/** CLI 二进制的诊断信息（不外泄内容，只报格式与平台匹配结论）。 */
export function describeCli(path) {
  const found = Boolean(path) && existsSync(path);
  const info = found ? classifyCliBinary(path) : null;
  return { path: path || "", found, format: info?.format ?? null, foreign: info?.foreign === true };
}

/**
 * 状态页快照：只读运行时事实。
 * @param {{ settings: object, server?: object | null }} deps
 */
export function buildPanelStatus({ settings, server = null }) {
  const cli = describeCli(settings.cliPath);
  // readAuth(required:false) 失败返回 null；只取非敏感字段。
  const auth = readAuth(settings.authPath, { required: false });
  const entries = liveCatalogEntries(settings);
  return {
    ok: true,
    plugin: { name: "dsh-catpaw", version: PANEL_VERSION },
    platform: process.platform,
    cli,
    auth: {
      present: Boolean(auth),
      name: String(auth?.account?.name ?? ""),
      loginType: auth?.loginType ?? "",
      updatedAt: Number(auth?.updatedAt) || 0,
    },
    server: {
      running: Boolean(server?.proc && server?.url),
      url: server?.url ?? null,
    },
    // 「最近一次调用」是用户判断「桥到底通不通」的第一手证据；detail 是失败
    // 分类的短描述（成功时为空）。仅取展示所需字段，绝不带 transcript/消息。
    lastCall: server?.lastCall
      ? {
          at: Number(server.lastCall.at) || 0,
          model: String(server.lastCall.model ?? ""),
          ms: Number(server.lastCall.ms) || 0,
          outcome: String(server.lastCall.outcome ?? ""),
          detail: String(server.lastCall.detail ?? ""),
        }
      : null,
    nativeTools: {
      discovered: server?.discoveryDone === true,
      visible: Array.isArray(server?.visibleNativeTools) ? [...server.visibleNativeTools] : [],
      autoExcluded: Array.isArray(server?.autoExcluded) ? [...server.autoExcluded] : [],
      relayShellLeak: Array.isArray(server?.relayShellLeak) ? [...server.relayShellLeak] : [],
      failure: server?.discoveryFailure ?? null,
    },
    catalog: {
      configured: Array.isArray(settings.models) ? settings.models.length : 0,
      live: entries.length,
      source: liveCatalogSource(settings),
    },
    deprecations: Array.isArray(settings.deprecations) ? [...settings.deprecations] : [],
  };
}

/**
 * 生成 webServer.register 需要的 handler（只读状态接口）。
 * @param {{
 *   getSettings: () => object,
 *   server?: object | null,
 *   requestRejection?: ((request: object) => number | undefined) | null,
 * }} deps
 */
export function createPanelHandler({ getSettings, server = null, requestRejection = null }) {
  return async function panelHandler(request, response) {
    const rejection = requestRejection?.(request);
    if (rejection) {
      response.writeHead(rejection);
      response.end(rejection === 401 ? "unauthorized" : "forbidden");
      return;
    }

    const send = (status, payload) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(payload));
    };

    try {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (request.method === "GET" && path.endsWith("/status")) {
        send(200, buildPanelStatus({ settings: getSettings(), server }));
        return;
      }
      send(404, { ok: false, error: "not found" });
    } catch {
      send(500, { ok: false, error: "内部服务器错误" });
    }
  };
}
