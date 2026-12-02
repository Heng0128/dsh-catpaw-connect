import assert from "node:assert/strict";
import test from "node:test";
import { readSettings } from "./lib/config.mjs";
import { Config, hasSettingsSchema } from "./lib/settings-schema.mjs";

/**
 * 设置页面板的 schema。本地裸跑解析不到宿主的 `@deepseek-ai/schemastery`
 * （它是 peerDependency，由 DSH 的模块上下文提供），此时 `Config` 为
 * `undefined`：插件照常工作，只是设置页没有本插件的表单。
 * 在能拿到宿主的机器上（DSH 内加载）才会真正构建。
 */
test("settings schema degrades gracefully when the host module is unavailable", () => {
  if (!hasSettingsSchema) {
    assert.equal(Config, undefined, "no host schemastery -> no panel schema, no crash");
    return;
  }
  const dict = Config.dict ?? {};
  for (const key of [
    "hidePaidModels",
    "enabledModelIds",
    "excludeNativeTools",
    "exposedNativeTools",
    "conversationContinuity",
    "localFastPath",
    "warmup",
    "thinking",
    "retry",
    "timeout",
    "visibility",
    "maxPromptChars",
    "toolResultChars",
    "messageChars",
    "systemPrompt",
    "permissionMode",
    "debug",
    "cliPath",
    "authPath",
    "baseURL",
    "gateway",
    "toolNameAliases",
  ]) {
    assert.ok(key in dict, `schema declares ${key}`);
  }
  assert.equal(
    dict.conversationContinuity?.meta?.volatile,
    true,
    "the settings page projects only volatile leaves",
  );
  assert.equal(dict.localFastPath?.meta?.volatile, true, "localFastPath is hot-configurable");
});

test("the volume cap defaults to 32MB and can be turned off with 0", () => {
  assert.equal(readSettings({}).timeout.maxResponseBytes, 33554432);
  assert.equal(readSettings({ timeout: { maxResponseBytes: 0 } }).timeout.maxResponseBytes, 0);
  assert.equal(
    readSettings({ timeout: { maxResponseBytes: 67108864 } }).timeout.maxResponseBytes,
    67108864,
  );
});

test("the entry exports the panel schema for the loader", async () => {
  const entry = await import("./index.js");
  assert.equal(entry.Config, Config, "named export matches the module");
  if (hasSettingsSchema) assert.equal(entry.apply.Config, Config, "function-plugin static form too");
});
