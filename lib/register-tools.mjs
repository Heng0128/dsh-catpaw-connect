import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { fetchModelTypes, runLogin, validateToken, whoami } from "../login.mjs";
import {
  NATIVE_TOOLS,
  READONLY_NATIVE_TOOLS,
  NETWORK_NATIVE_TOOLS,
  NO_APPROVAL_MODES,
  classifyCliBinary,
  readAuth,
} from "./config.mjs";
import { catalogueDiff, isModelFree, visibleModels } from "./models.mjs";
import { liveCatalogSource, mergedModel, replaceLiveCatalog } from "./catalog.mjs";
import { applyPanelPatch } from "./panel-api.mjs";
import { discoverAppAgentServer } from "./app-discovery.mjs";

/**
 * The doctor's window row (step ⑥).
 *
 * Printed from the grouped settings so the four SILENCE thresholds are read as
 * four different questions (picked up? / socket alive? / task advancing? /
 * runaway backstop?), never as one "timeout" — and printed in milliseconds with
 * the exact config path, so the row can be pasted into `catpaw.json`.
 */
function describeTimeoutWindows(settings) {
  const t = settings.timeout ?? {
    firstByteMs: settings.firstByteTimeoutMs,
    thinkingFirstByteMs: settings.firstByteThinkingTimeoutMs,
    byteIdleMs: settings.byteIdleTimeoutMs,
    semanticIdleMs: settings.semanticIdleTimeoutMs,
    hardCapMs: settings.hardCapTimeoutMs,
  };
  return `{firstByteMs:${t.firstByteMs}, thinkingFirstByteMs:${t.thinkingFirstByteMs},`
    + ` byteIdleMs:${t.byteIdleMs}, semanticIdleMs:${t.semanticIdleMs}, hardCapMs:${t.hardCapMs}}`;
}

/**
 * The doctor's retry row (step ⑥). Both budgets are shown side by side BECAUSE
 * they are the pair users misread: `maxHostAttempts` is the outer count of host
 * attempts, `maxBackendRetries` is what ONE attempt may spend on the backend
 * restarting itself. They add; they never multiply into one pool.
 */
function describeRetryPolicy(settings) {
  const r = settings.retry ?? {};
  const backoff = r.backoff ?? {};
  return `{maxHostAttempts:${r.maxHostAttempts}, maxBackendRetries:${r.maxBackendRetries},`
    + ` backoff:{baseMs:${backoff.baseMs}, capMs:${backoff.capMs}, jitter:${backoff.jitter}}}`;
}

function cancellation(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(signal?.reason === undefined ? "操作已取消" : String(signal.reason));
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw cancellation(signal);
}

/** Stop waiting on host work that cannot accept a signal, without leaving its rejection unhandled. */
function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(cancellation(signal));
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancellation(signal));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function tokenCheckDetail(check) {
  return `${check.status === undefined ? "" : `HTTP ${check.status}；`}${check.message ?? ""}`;
}

/**
 * Expose the QR login to the agent so a missing or expired credential can be
 * fixed without the 妙手 app and without restarting DSH.
 */
export function registerCatPawTools(ctx, getSettings, server) {
  const state = { pending: null };
  const LOGIN_TTL_MS = 270000;

  ctx.tools.register({
    name: "catpaw_login",
    description:
      "Start a 妙手 (CatPaw) Passport QR login and return an authorization URL for the user to open and confirm. " +
      "The credential is written to ~/.meituan-catpaw/auth.json automatically after approval, and the running " +
      "catpaw-cli server restarts on the next call, so nothing needs a manual restart. Call again for a fresh " +
      "link when the previous one expired.",
    parameters: {
      type: "object",
      properties: {
        restart: {
          type: "boolean",
          description: "Start a brand new login even when one is already pending.",
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { type: "string" },
          url: { type: "string" },
          expiresInSeconds: { type: "number" },
          hint: { type: "string" },
        },
      },
      render: (_args, value) =>
        value.url
          ? [{ type: "text", text: `${value.status}\n${value.url}` }]
          : [{ type: "text", text: value.status }],
    },
    async execute(args, exec) {
      const signal = exec?.signal;
      throwIfAborted(signal);
      const settings = getSettings();
      const current = state.pending;
      if (!args?.restart && current?.url && Date.now() - current.startedAt < LOGIN_TTL_MS) {
        throwIfAborted(signal);
        return {
          status: "pending",
          url: current.url,
          expiresInSeconds: Math.max(0, Math.round((LOGIN_TTL_MS - (Date.now() - current.startedAt)) / 1000)),
          hint: "已有一次登录在等待扫码，直接在浏览器完成授权即可。",
        };
      }

      // Only the newest restart may install the next pending login. Older
      // callers still settle, but cannot start a second QR flow behind it.
      const request = {};
      state.request = request;
      const previous = state.pending;
      if (previous) {
        const reason = new Error("登录已被新的请求替换");
        previous.controller.abort(reason);
        previous.settle({ error: reason });
        await untilAborted(previous.done, signal);
      }
      throwIfAborted(signal);
      if (state.request !== request) throw new Error("登录已被新的请求替换");

      let settle;
      const ready = new Promise((resolve) => {
        settle = resolve;
      });
      const controller = new AbortController();
      let settleDone;
      const done = new Promise((resolve) => {
        settleDone = resolve;
      });
      const pending = { startedAt: Date.now(), url: "", controller, done, settle };
      state.pending = pending;

      const relay = () => {
        const reason = cancellation(signal);
        controller.abort(reason);
        settle({ error: reason });
      };
      if (signal?.aborted) relay();
      else signal?.addEventListener("abort", relay, { once: true });
      const unlink = () => signal?.removeEventListener("abort", relay);

      const login = runLogin({
        baseURL: settings.gateway,
        authPath: settings.authPath,
        signal: controller.signal,
        onUrl: (url) => settle({ url }),
      });
      login.then(
        (result) => {
          settle({ result });
          unlink();
          if (state.pending === pending) state.pending = null;
          settleDone();
        },
        (error) => {
          settle({ error });
          unlink();
          if (state.pending === pending) state.pending = null;
          settleDone();
        },
      );

      let timer;
      try {
        const outcome = await Promise.race([
          ready,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ error: new Error("登录服务 20 秒内没有返回授权链接") }), 20000);
            timer.unref?.();
          }),
        ]);
        throwIfAborted(signal);
        if (state.request !== request) throw new Error("登录已被新的请求替换");
        if (outcome.error) throw outcome.error;
        if (state.pending !== pending) throw new Error("登录已结束，请重新发起");
        pending.url = outcome.url;
        return {
          status: "waiting_for_scan",
          url: outcome.url,
          expiresInSeconds: 300,
          hint: "在浏览器完成扫码授权（或把链接发到手机）。授权后凭据自动写入，无需重启。",
        };
      } finally {
        clearTimeout(timer);
      }
    },
  });

  ctx.tools.register({
    name: "catpaw_doctor",
    description:
      "One-shot health check for the CatPaw bridge: which catpaw-cli binary resolves, whether the credential " +
      "file exists and the token is still accepted, whether the gateway answers, whether the configured model " +
      "catalogue still matches 妙手's live one (including the free/paid split and the effective picker " +
      "visibility), whether the local server is running, whether the user's own CatPaw app has an agent server " +
      "running (version-drift check), how the previous call went, and the effective settings. Use it when a " +
      "call fails for an unclear reason.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { report: { type: "string" } },
      },
      render: (_args, value) => [{ type: "text", text: value.report }],
    },
    async execute(_args, exec) {
      const signal = exec?.signal;
      throwIfAborted(signal);
      const settings = getSettings();
      const lines = [];
      let localServiceReady = false;
      const step = async (label, probe) => {
        throwIfAborted(signal);
        try {
          const value = await untilAborted(probe(), signal);
          throwIfAborted(signal);
          lines.push(`${label}: ${value}`);
        } catch (error) {
          if (signal?.aborted) throw cancellation(signal);
          lines.push(`${label}: 失败 — ${error?.message ?? String(error)}`);
        }
      };

      await step("catpaw-cli", async () => {
        if (!settings.cliPath) return "未找到（用 cliPath / CATPAW_CLI 指定）";
        if (!existsSync(settings.cliPath)) return `${settings.cliPath}（文件不存在！）`;
        try {
          accessSync(settings.cliPath, fsConstants.X_OK);
        } catch {
          return `${settings.cliPath}（存在但没有执行权限，运行 chmod +x 修好）`;
        }
        const binary = classifyCliBinary(settings.cliPath);
        if (binary?.foreign) {
          return `${settings.cliPath}（⚠ 是 ${binary.format} 二进制，无法在 ${
            process.platform === "win32" ? "Windows" : process.platform
          } 上运行 → 用 cliPath / CATPAW_CLI 指定本平台构建）`;
        }
        return settings.cliPath;
      });

      const auth = readAuth(settings.authPath, { required: false });
      await step("凭据", async () => {
        if (!auth) return `未登录（${settings.authPath} 不存在或没有 accessToken）→ 运行 catpaw_login`;
        const identity = await whoami(auth.token, { baseURL: settings.gateway, signal }).catch((error) => {
          if (signal?.aborted) throw cancellation(signal);
          return null;
        });
        const check = await validateToken(auth.token, { baseURL: settings.gateway, signal });
        throwIfAborted(signal);
        const detail = tokenCheckDetail(check);
        const suffix = detail ? `（${detail}）` : "";
        const validity = check.valid ? "有效" : check.retryable ? `无法验证${suffix}` : `已失效${suffix}→ 运行 catpaw_login`;
        return `${identity?.name || auth.account?.name || auth.account?.uid || "未知账号"} / token ${validity}`;
      });

      await step("网关", async () => {
        const started = Date.now();
        await whoami(auth?.token ?? "", { baseURL: settings.gateway, signal });
        return `${settings.gateway} 可访问（${Date.now() - started}ms）`;
      });

      await step("模型表", async () => {
        if (!auth) return "跳过（未登录）";
        const live = await fetchModelTypes(auth.token, { baseURL: settings.baseURL, signal });
        // This fetch IS the live directory: warm the picker's cache, so the
        // free/paid split follows upstream pricing from this point on.
        if (live.length > 0) replaceLiveCatalog(settings, live);
        const diff = catalogueDiff(settings.models, live);
        const source = liveCatalogSource(settings);
        const sourceWord = source === "disk" ? "disk（上次成功抓取的本地缓存）" : source;
        const parts = [`配置 ${settings.models.length} 个 / 线上 ${live.length} 个（缓存源: ${sourceWord}）`];
        if (diff.added.length) parts.push(`线上新增: ${diff.added.join(", ")}（可加进 models）`);
        if (diff.missing.length) parts.push(`配置里有但线上没有: ${diff.missing.join(", ")}`);
        if (!diff.added.length && !diff.missing.length) parts.push("一致");
        const drifted = live.filter((model) => {
          const staticEntry = settings.models.find((candidate) => String(candidate.id) === String(model.id));
          return (
            staticEntry &&
            Number.isFinite(staticEntry.rate) &&
            Number.isFinite(model.rate) &&
            staticEntry.rate !== model.rate
          );
        });
        if (drifted.length > 0) {
          parts.push(
            `倍率已变: ${drifted.map((model) => `${model.name}→${model.rate === 0 ? "免费" : `${model.rate}×`}`).join(", ")}`,
          );
        }
        const merged = settings.models.map((model) => mergedModel(model, settings));
        const freeNames = merged.filter(isModelFree).map((model) => String(model.name ?? model.id));
        parts.push(`免费: ${freeNames.length > 0 ? freeNames.join(", ") : "无"}`);
        // Vision: which configured models actually accept images (so an attached
        // image is forwarded to the CLI, not silently dropped to a text handle).
        const visionNames = merged.filter((model) => model.supportImage === true).map((model) => String(model.name ?? model.id));
        parts.push(`图片: ${visionNames.length > 0 ? visionNames.join(", ") : "未配置（附图会降级为文本句柄）"}`);
        const shown = visibleModels(merged, {
          hidePaid: settings.hidePaidModels,
          enabledModelIds: settings.enabledModelIds,
        });
        parts.push(
          `hidePaidModels=${settings.hidePaidModels ? "on" : "off"} → 选择器展示 ${shown.length}/${merged.length} 个` +
            (settings.enabledModelIds.length > 0 ? `（白名单: ${settings.enabledModelIds.join(", ")}）` : ""),
        );
        return parts.join("；");
      });

      await step("本地服务", async () => {
        if (!server.url) return "未启动（首次调用时自动拉起）";
        const ping = await untilAborted(server.ping(signal), signal);
        if (!ping?.up) {
          const recorded = server.proc?.pid
            ? `已记录进程 ${server.proc.pid} · 监听地址 ${server.url}`
            : `已记录监听地址 ${server.url}`;
          const failure = ping ? `HTTP ${ping.httpStatus ?? "—"}` : "无响应";
          return `${recorded} · ping 失败（${failure}）（服务未就绪）`;
        }
        localServiceReady = true;
        const info = await untilAborted(server.serverInfo(signal), signal);
        const bits = [server.url];
        bits.push(`ping ${ping.ms}ms`);
        if (info?.version) bits.push(`server ${info.version}${info.architecture ? ` ${info.architecture}` : ""}`);
        return `${bits.join(" · ")}（已启动）`;
      });

      // The user's OWN running 妙手 app (as opposed to the bridge's spawned CLI):
      // it ships a catpaw-cli whose agent server listens on a dynamic loopback
      // port. The probe is strictly read-only — it never writes /api/admin/config,
      // because that write surface would pollute the app's own configuration.
      // When the app is not running the TCP connects are refused immediately, so
      // the scan stays fast; the 1-second per-port timeout only guards against
      // a port that accepts but never answers.
      await step("妙手 App 本地服务", async () => {
        const found = await discoverAppAgentServer({
          excludePids: server.proc?.pid ? [server.proc.pid] : [],
          signal,
        });
        if (!found) return "未发现（妙手 App 未运行；桥接自拉 CLI 不受影响）";
        const bits = [
          `妙手 App 内置 CLI 运行于 ${found.baseUrl} · ${found.version ?? "版本未知"}（${found.source === "process" ? "进程定位" : "端口扫描"}）`,
        ];
        if (server.url) {
          const info = await untilAborted(server.serverInfo(signal), signal);
          if (info?.version) {
            // The comparison is on `server.info`'s `version` — the server/agent-sdk
            // protocol version (e.g. "2.0.0"), NOT the CLI build version
            // (`--version` prints `catpaw-cli/1.2.0-beta.x`): a replaced CLI build
            // with an unchanged agent-sdk does not trip this line; build-level
            // drift still goes through the manual Get-FileHash step of the「妙手
            // 应用更新同步检查」checklist in CLAUDE.md.
            bits.push(
              found.version
                ? found.version === info.version
                  ? "与桥接 CLI 同版本"
                  : `⚠ 与桥接 CLI（${info.version}）不一致——对照 CLAUDE.md「妙手应用更新同步检查」`
                : `桥接 CLI 为 ${info.version}（内置 CLI 版本未知，无法判定漂移）`,
            );
          }
        }
        return bits.join(" · ");
      });

      lines.push(
        `配置: permissionMode=${settings.permissionMode}` +
        `, excludeNativeTools=${settings.excludeNativeTools.length ? `${settings.excludeNativeTools.length} 个工具${settings.excludeAllNative ? "（默认全排除）" : ""}` : "关"}` +
        `${settings.exposedNativeTools.length > 0 ? `, exposedNativeTools=${settings.exposedNativeTools.join(", ")}` : ""}` +
        `${
          settings.toolNameAliases.length > 0
            ? `, toolNameAliases=${settings.toolNameAliases.map((pair) => `${pair[0]}→${pair[1]}`).join(", ")}`
            : ""
        }` +
        `, conversationContinuity=${settings.conversationContinuity ? "on" : "off"}` +
        `, localFastPath=${settings.localFastPath === false ? "off" : "on"}` +
        `, systemPrompt=${settings.systemPrompt}, maxPromptChars=${settings.maxPromptChars}` +
        `, timeout=${describeTimeoutWindows(settings)}, retry=${describeRetryPolicy(settings)}, thinking.budgetTokens=${settings.thinking?.budgetTokens ?? "?"}` +
        `, visibility.progressIntervalMs=${settings.visibility?.progressIntervalMs ?? "?"}${settings.visibility?.progressIntervalMs === 0 ? "（关）" : ""}` +
        `${settings.deprecations?.length ? `, 弃用键 ${settings.deprecations.length} 个（见加载日志）` : ""}`,
      );
      // The native surface as the CLI ACTUALLY offers it (agent.getAvailableTools
      // on the running build), not the static seed: a build that added a tool
      // the seed never named is visible here the moment the server is up. The
      // bridge has no approval UI, so classify it: read-only exposure is an
      // info line, anything that writes or reaches the network is a warning.
      await step("原生工具", async () => {
        // Discovery runs lazily at server start; if the doctor is asked before
        // the first model call, kick it off now so the answer is live, not
        // "not yet queried".
        if (!server.url) return "未查询（本地服务未启动；首次调用后自动发现）";
        let discoveryError;
        try {
          await untilAborted(server.discoverNativeTools(signal), signal);
        } catch (error) {
          if (signal?.aborted) throw cancellation(signal);
          discoveryError = error;
        }
        const visible = server.visibleNativeTools ?? server.nativeTools;
        if (!visible) {
          const serviceState = localServiceReady ? "本地服务已启动" : "本地服务已有记录";
          if (server.discoveryFailure) {
            const failure = server.discoveryFailure;
            return `原生工具发现失败（${serviceState}；补排未生效 ×${failure.count}（${failure.reason}））`;
          }
          if (discoveryError) {
            return `原生工具发现失败（${serviceState}；${discoveryError?.message ?? String(discoveryError)}）`;
          }
          if (server.discoveryDone) return `原生工具发现失败（${serviceState}；查询未返回工具列表）`;
          if (server.discoveryInFlight) return `原生工具发现中（${serviceState}；查询尚未完成）`;
          return `未查询（${serviceState}；原生工具发现尚未完成）`;
        }
        const auto = server.autoExcluded ?? [];
        const head = [
          ...(server.nativeTools?.length ? [`启动后可见 ${server.nativeTools.length} 个`] : []),
          ...(auto.length > 0 ? [`桥自动再排除 ${auto.length} 个: ${auto.join(", ")}`] : []),
        ];
        if (visible.length === 0) {
          return `${head.length ? `${head.join("；")}；` : ""}模型可见 0 个（全部排除，动作只走 DSH 工具）`;
        }
        // The native surface as the model actually sees it: classify it. The
        // bridge has no approval UI, so read-only exposure is an info line and
        // anything that writes or reaches the network is a warning.
        const mutating = visible.filter(
          (name) => !READONLY_NATIVE_TOOLS.includes(name) && !NETWORK_NATIVE_TOOLS.includes(name),
        );
        const network = visible.filter((name) => NETWORK_NATIVE_TOOLS.includes(name));
        const unknown = visible.filter((name) => !NATIVE_TOOLS.includes(name));
        const bits = [
          ...head,
          `模型可见 ${visible.length} 个: ${visible.join(", ")}`,
          ...(server.discoveryFailure
            ? [`补排未生效 ×${server.discoveryFailure.count}（${server.discoveryFailure.reason}）`]
            : []),
          // P1: the doctor line that would have named the twelve failed calls.
          ...(server.relayShellLeak?.length > 0
            ? [`⚠ MCP 中转外壳仍可见: ${server.relayShellLeak.join(", ")}（模型会把它当工具调用，宿主必然拒绝）`]
            : []),
          ...(unknown.length > 0 ? [`⚠ 种子表未收录: ${unknown.join(", ")}`] : []),
          ...(mutating.length > 0 ? [`非只读: ${mutating.join(", ")}`] : []),
          ...(network.length > 0 ? [`网络出口: ${network.join(", ")}`] : []),
        ];
        const noApproval = NO_APPROVAL_MODES.has(settings.permissionMode);
        return mutating.length > 0 || network.length > 0
          ? `⚠ ${bits.join("；")} + permissionMode=${settings.permissionMode}：${
              noApproval
                ? "模型无审批直接行动（写/Shell/网络裸奔）"
                : "需审批的调用会停在 interaction_pending（审批界面只在妙手桌面端存在）"
            }`
          : `ℹ ${bits.join("；")}（只读：无写/Shell/网络出口）`;
      });
      await step("上一次调用", async () => {
        const last = server.lastCall;
        if (!last) return "本进程内还没有调用过";
        const when = new Date(last.at).toLocaleTimeString();
        const conv = last.conversationId ? ` · 会话 ${String(last.conversationId).slice(0, 8)}` : "";
        const detail = last.detail ? ` — ${last.detail}` : "";
        let status = "";
        if (last.conversationId && server.url) {
          const info = await untilAborted(server.conversationStatus(last.conversationId, signal), signal);
          if (info?.status) status = `（agent.status: ${info.status}）`;
        }
        // A `process-cwd` working directory means the host's workingDirectory
        // service was absent, so the bridge silently ran in its own cwd — the
        // "looked fine, actually edited the wrong tree" case. Surface it.
        const dirWarn =
          last.directorySource === "process-cwd"
            ? " · ⚠ 工作目录回落到宿主进程 cwd（workingDirectory 服务缺失，请检查宿主）"
            : "";
        // A persist() that could not reach disk (cross-process lock timeout or
        // an IO fault) never changes a continuity decision — it only costs the
        // next round its delta baseline — but it used to be completely silent.
        // `server.lastMappingWriteError` is sticky across the doctor's own model
        // turn, so it is read here rather than only off `last`.
        const writeFailure = server.lastMappingWriteError ?? last.mappingWriteError;
        const writeWarn = writeFailure
          ? ` · ⚠ 会话映射写入失败（${writeFailure.reason}：下一轮可能退化为全量）`
          : "";
        return `${when} · 模型 ${last.model} · ${last.outcome} · ${last.ms}ms${conv}${status}${detail}${dirWarn}${writeWarn}`;
      });

      // The report itself is produced inside a model turn, so by the time this
      // runs the "last call" is that turn — not the failure the user asked
      // about. The short history is what actually answers the question.
      const recent = (server.recentCalls ?? []).slice(0, -1).slice(-3);
      if (recent.length > 0) {
        await step("最近几次调用", async () =>
          recent
            .map((call) => {
              const when = new Date(call.at).toLocaleTimeString();
              const detail = call.detail ? ` — ${call.detail}` : "";
              return `${when} · ${call.outcome} · ${call.ms}ms${detail}`;
            })
            .join("\n  "),
        );
      }

      return { report: lines.join("\n") };
    },
  });

  ctx.tools.register({
    name: "catpaw_config",
    description:
      "Show or adjust which CatPaw models the DSH model picker offers: hidePaidModels (on by default, so only " +
      "the free 限时免费 models are shown) and enabledModelIds (a whitelist of modelType ids, empty means all). " +
      "Call with no arguments to read the effective values; pass a field to change it. The change is persisted " +
      "through the host's config editor — the plugin reloads with it and the picker updates without restarting " +
      "DSH. Other settings (permissionMode, timeouts, …) are not editable here; they live in the plugin row's " +
      "config.",
    parameters: {
      type: "object",
      properties: {
        hidePaidModels: {
          type: "boolean",
          description:
            "true: the picker shows only models that cost no points (rate 0, the 限时免费 tier); false: the whole catalogue.",
        },
        enabledModelIds: {
          type: "array",
          items: { type: "string" },
          description:
            'Show only these modelTypes — the numeric ids from the model table, e.g. ["107", "89"]; an empty array means all.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          hidePaidModels: { type: "boolean" },
          enabledModelIds: { type: "array", items: { type: "string" } },
          shownCount: { type: "number" },
          changed: { type: "boolean" },
          persisted: { type: "boolean" },
          message: { type: "string" },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.message ?? "" }],
    },
    async execute(args, exec) {
      const signal = exec?.signal;
      throwIfAborted(signal);
      const settings = getSettings();
      const merged = settings.models.map((model) => mergedModel(model, settings));
      const shownCount = visibleModels(merged, {
        hidePaid: settings.hidePaidModels,
        enabledModelIds: settings.enabledModelIds,
      }).length;
      if (args?.hidePaidModels === undefined && args?.enabledModelIds === undefined) {
        return {
          hidePaidModels: settings.hidePaidModels,
          enabledModelIds: settings.enabledModelIds,
          shownCount,
          changed: false,
          persisted: false,
          message:
            `现状：hidePaidModels=${settings.hidePaidModels ? "on（只展示免费模型）" : "off（展示全部）"}；` +
            `enabledModelIds=${settings.enabledModelIds.length > 0 ? `[${settings.enabledModelIds.join(", ")}]` : "（全部）"}；` +
            `选择器展示 ${shownCount}/${settings.models.length} 个模型。`,
        };
      }

      const next = {
        hidePaidModels: args.hidePaidModels === undefined ? settings.hidePaidModels : Boolean(args.hidePaidModels),
        enabledModelIds:
          args.enabledModelIds === undefined
            ? settings.enabledModelIds
            : Array.isArray(args.enabledModelIds)
              ? [...new Set(args.enabledModelIds.map((id) => String(id ?? "").trim()).filter((id) => id.length > 0))]
              : [],
      };
      let editor;
      try {
        editor = ctx.get("configEditor");
      } catch {
        // intentional: a host may register no config editor; treat it as absent
      }
      const entry = ctx.fiber?.entry;
      if (!editor?.edit || !entry) {
        return {
          ...next,
          shownCount,
          changed: false,
          persisted: false,
          message: "本 profile 没有可写的配置编辑器；请直接改插件行的 config（hidePaidModels / enabledModelIds）。",
        };
      }
      try {
      await untilAborted(
        editor.edit(entry, (current) => applyPanelPatch(current, next)),
        signal,
      );
        throwIfAborted(signal);
      } catch (error) {
        if (signal?.aborted) throw cancellation(signal);
        return {
          ...next,
          shownCount,
          changed: false,
          persisted: false,
          message: `写入失败：${error?.message ?? String(error)}。当前生效值未变。`,
        };
      }
      return {
        ...next,
        shownCount,
        changed: true,
        persisted: true,
        message: "已保存。插件按新设置重载，模型选择器会自动更新。",
      };
    },
  });

  ctx.tools.register({
    name: "catpaw_auth_status",
    description:
      "Report the 妙手 (CatPaw) login state: whether the credential file exists, which account is signed in, and whether the gateway still accepts the token.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          loggedIn: { type: "boolean" },
          uid: { type: "string" },
          name: { type: "string" },
          valid: { type: "boolean" },
          updatedAt: { type: "number" },
          message: { type: "string" },
        },
      },
      render: (_args, value) =>
        [
          {
            type: "text",
            text: value.loggedIn
              ? `${value.name || value.uid}: ${value.valid ? "token 有效" : value.message || "token 已失效"}`
              : value.message || "未登录",
          },
        ],
    },
    async execute(_args, exec) {
      const signal = exec?.signal;
      throwIfAborted(signal);
      const settings = getSettings();
      const auth = readAuth(settings.authPath, { required: false });
      if (!auth) {
        return {
          loggedIn: false,
          uid: "",
          name: "",
          valid: false,
          updatedAt: 0,
          message: "未登录：调用 catpaw_login 扫码登录。",
        };
      }
      let identity = null;
      try {
        identity = await whoami(auth.token, { baseURL: settings.gateway, signal });
      } catch (error) {
        if (signal?.aborted) throw cancellation(signal);
      }
      const check = await validateToken(auth.token, { baseURL: settings.gateway, signal });
      throwIfAborted(signal);
      const detail = tokenCheckDetail(check);
      const suffix = detail ? `（${detail}）` : "";
      const message = check.valid
        ? ""
        : check.retryable
          ? `无法验证 token${suffix}。请稍后重试。`
          : `token 已失效${suffix}，请重新扫码。`;
      return {
        loggedIn: true,
        uid: identity?.uid || String(auth.account?.uid ?? ""),
        name: identity?.name || String(auth.account?.name ?? ""),
        valid: check.valid,
        updatedAt: auth.updatedAt,
        message,
      };
    },
  });
}
