import assert from "node:assert/strict";
import test from "node:test";
import { clearSettingsCache, readSettings } from "./lib/config.mjs";

/**
 * `readSettings` is on the per-round path three times (adapter + server ×2), and
 * each call used to re-probe the filesystem for the CLI. The memo is keyed by the
 * config OBJECT because that is what the host hands the plugin per mount; these
 * tests pin both the hit and the invalidation semantics.
 */

const base = () => ({
  cliPath: "",
  authPath: "C:/Users/snowb/.meituan-catpaw/auth.json",
  gateway: "https://api.longcat.chat/openai/v1",
  baseURL: "https://ai.catpaw.meituan.com",
});

test("the same config object returns the same settings instance", () => {
  clearSettingsCache();
  const config = base();
  const first = readSettings(config);
  const second = readSettings(config);
  assert.equal(first, second, "identity memo: one build per config object");
});

test("a fresh config object recomputes (no cross-talk between mounts)", () => {
  clearSettingsCache();
  const a = readSettings(base());
  const b = readSettings(base());
  assert.notEqual(a, b, "each mount owns its settings object");
  assert.deepEqual(a, b, "but identical inputs still resolve identically");
});

test("clearSettingsCache forces a rebuild that sees edited fields", () => {
  clearSettingsCache();
  const config = { ...base(), directory: "C:/one" };
  assert.equal(readSettings(config).directory, "C:/one");
  config.directory = "C:/two";
  assert.equal(
    readSettings(config).directory,
    "C:/one",
    "an in-place edit is not observed until the cache is cleared (identity contract)",
  );
  clearSettingsCache();
  assert.equal(readSettings(config).directory, "C:/two", "after clearing, the edit is picked up");
});
