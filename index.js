/**
 * CatPaw (妙手) model bridge for DeepSeek Harness.
 *
 * The 妙手 desktop app ships no local model weights and exposes no
 * OpenAI/Anthropic-compatible endpoint. Its model is only reachable through
 * the local `catpaw-cli server`, which speaks JSON-RPC 2.0 over HTTP and
 * streams SSE from `agent.start`. This plugin registers a `catpaw` LLM
 * provider on the harness `llm` seam and translates harness model calls into
 * one CatPaw agent run, streaming the model's reasoning/text back as harness
 * `StreamChunk`s.
 *
 * Since 1.8.0, `conversationContinuity` is ON by default: instead of
 * re-rendering the whole harness conversation on every call, the bridge
 * continues the CLI's on-disk conversation — the first turn sends the full
 * history, later turns send only the NEW messages (a delta), and a full
 * re-render happens only on a proven divergence (edited history, changed
 * model/directory/account, a turn that did not finish) or when the switch is
 * set to `false`. The CLI's own agent loop also emits tool calls; the bridge
 * turns them into harness tool-call blocks (structured `toolCalls` are the
 * primary path, the text-marker protocol the fallback), so the host stays the
 * one that executes them and owns the approval policy.
 *
 * Only works on this machine, while 妙手 is signed in. Calls consume the
 * signed-in account's CatPaw quota.
 */
import { readSettings } from "./lib/config.mjs";
import { Config as SettingsConfig, hasSettingsSchema } from "./lib/settings-schema.mjs";
import { LIVE_CATALOG_TTL_MS, liveCatalog, refreshLiveCatalog } from "./lib/catalog.mjs";
import { CatPawServer } from "./lib/server.mjs";
import { CatPawAdapter } from "./lib/adapter.mjs";
import { registerCatPawTools } from "./lib/register-tools.mjs";
import { createPanelHandler } from "./lib/panel-api.mjs";

export { readSettings } from "./lib/config.mjs";
export { reasoningFor, modelParamsFor, isModelFree, rateLabel, modelLabel, modelBadge, freeFirst, visibleModels, catalogueDiff } from "./lib/models.mjs";
export { mergedModel, liveCatalogSource, withLiveCatalog } from "./lib/catalog.mjs";
export { resolveToolName, parseLongcatCalls, parseDsmlCalls, parseBracketCalls, parseToolCalls, callSig } from "./lib/tool-protocol.mjs";
export {
  clipText,
  compactSchema,
  renderToolSection,
  renderBlocks,
  renderMessage,
  toolErrorHint,
  repeatedCallSignatures,
  renderPrompt,
  renderReminder,
  renderContextSections,
  catalogFingerprint,
  renderDeltaContent,
} from "./lib/prompt.mjs";
export { ConversationIndex, conversationKey, boundaryHash, planContinuity, CONTINUATION_NOTE, RECOVERY_NOTES } from "./lib/conversation.mjs";
export { usagePayload, FAILURE_CODES, errorFinish, failure } from "./lib/adapter.mjs";

const PROVIDER = "catpaw";
export const name = "dsh-catpaw";
export const inject = ["llm", "tools"];

// The settings page projects this schema into a form keyed by the Loader entry
// id (`dsh-catpaw`). It is `undefined` when the host's schemastery cannot be
// resolved from here (bare local runs); the loader then simply shows no panel,
// and the rest of the plugin is unaffected.
export { SettingsConfig as Config };
if (hasSettingsSchema) apply.Config = SettingsConfig;

export function apply(ctx, config) {
  const getSettings = () => readSettings(config);
  getSettings();
  const server = new CatPawServer(getSettings);
  ctx.effect(() => () => {
    void server.stop();
  }, "dsh-catpaw: catpaw-cli server");
  const adapter = new CatPawAdapter(ctx, getSettings, server);
  ctx.llm.registerAdapter([PROVIDER], adapter);
  registerCatPawTools(ctx, getSettings, server);
  // The model picker caches its first listModels() answer, and a fresh
  // (re)mount is exactly when that cache can go stale — a config row just
  // changed the visible set. Tell consumers to re-read; both events are
  // optional on some host lines, so a missing emitter must not sink the
  // provider.
  try {
    ctx.emit?.("llm/models-updated", PROVIDER);
    ctx.emit?.("llm/adapters-updated");
  } catch {
    // intentional: a throwing host emitter must not break model registration
  }
  // The cost column in DEFAULT_MODELS is a measurement, not a fact: pull the
  // live directory once per TTL so the free/paid split tracks upstream pricing.
  if (Date.now() - liveCatalog.at >= LIVE_CATALOG_TTL_MS && !liveCatalog.refreshing) {
    refreshLiveCatalog(getSettings);
  }

  // ---- 设置面板的状态桥（只读；配置写入走 ctx.configForms，见 client.js）----
  // webServer / connection 由宿主组合提供，缺失时静默降级：状态页不显示数据，
  // 插件其余功能不受影响。
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer", "connection"], (webCtx) => {
      const webServer = webCtx?.webServer;
      if (!webServer || typeof webServer.register !== "function") {
        console.warn("[dsh-catpaw] webServer 不可用，设置面板将无法读取数据");
        return;
      }
      const connection = webCtx?.connection;
      const requestRejection =
        connection && typeof connection.requestRejection === "function"
          ? (request) => connection.requestRejection(request)
          : null;

      webCtx.effect(() => {
        const dispose = webServer.register({
          kind: "prefix",
          path: "/api/dsh-catpaw",
          handler: createPanelHandler({
            getSettings,
            server,
            requestRejection,
          }),
        });
        return () => {
          try {
            dispose();
          } catch {
            // intentional: 路由注销失败不影响 fiber 卸载。
          }
        };
      }, "dsh-catpaw: settings bridge");
    });
  }
}
