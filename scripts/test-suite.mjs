/**
 * Test entry point.
 *
 * `SUITES` is the explicit manifest: it pins the order CI has always used and
 * makes a deleted file fail loudly. Discovery covers the other direction - a
 * new *.test.mjs that nobody registered - so it still runs instead of being
 * silently skipped.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const SUITES = [
  "adapter-http.test.mjs",
  "adapter.test.mjs",
  "app-discovery.test.mjs",
  "classify-timeout.test.mjs",
  "client.test.mjs",
  "conversation.test.mjs",
  "defaults.test.mjs",
  "duplicate-and-noise.test.mjs",
  "drift-cutover.test.mjs",
  "image.test.mjs",
  "login.test.mjs",
  "local-fast-path.test.mjs",
  "models-visibility.test.mjs",
  "models.test.mjs",
  "native-toolcall.test.mjs",
  "orphan-marker.test.mjs",
  "packaging.test.mjs",
  "panel-api.test.mjs",
  "prompt.test.mjs",
  "recovery.test.mjs",
  "retry-budget.test.mjs",
  "server-warmup.test.mjs",
  "settings-cache.test.mjs",
  "settings-schema.test.mjs",
  "stream-text.test.mjs",
  "tool-protocol.test.mjs",
  "tools.test.mjs",
  "host-guard-hard/core.test.mjs",
];

const DISCOVERY_DIRS = ["", "host-guard-hard"];

function discover() {
  const found = [];
  for (const dir of DISCOVERY_DIRS) {
    let names = [];
    try {
      names = readdirSync(join(ROOT, dir));
    } catch {
      // intentional: optional directory, nothing to discover here
      names = [];
    }
    for (const name of names) {
      if (!name.endsWith(".test.mjs")) continue;
      found.push(dir === "" ? name : dir + "/" + name);
    }
  }
  return found;
}

const known = new Set(SUITES);
const extras = discover()
  .filter((file) => !known.has(file))
  .sort();
if (extras.length > 0) {
  console.warn("test-suite: not listed in SUITES, running anyway: " + extras.join(", "));
}

const result = spawnSync(
  process.execPath,
  ["--test", ...process.argv.slice(2), ...SUITES, ...extras],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
