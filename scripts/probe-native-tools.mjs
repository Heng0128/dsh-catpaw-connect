#!/usr/bin/env node
/**
 * Probe `agent.getAvailableTools` under different CLI configs, to learn the
 * real native-tool surface this build exposes (and whether it respects
 * excludeTools / includeTools in CATPAW_CONFIG_CONTENT).
 *
 *   node scripts/probe-native-tools.mjs [path-to-catpaw-cli]
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// The bridge's own seed table: this probe must mirror exactly what the
// running bridge excludes at launch, so import the single source instead of
// keeping a second (already-stale) copy here.
import { NATIVE_TOOLS } from "../lib/config.mjs";

const CLI =
  process.argv[2] ||
  join(homedir(), "AppData", "Local", "CatPaw", "resources", "app.asar.unpacked", "node_modules", "@catpaw", "agent-sdk", "bin", "catpaw-cli.exe");

const token = JSON.parse(readFileSync(join(homedir(), ".meituan-catpaw", "auth.json"), "utf8")).auth.accessToken;
const base = {
  baseURL: "https://ai.catpaw.meituan.com",
  cookie: `X-Passport-Token=${token}`,
  authTokens: { "x-passport-token": token },
  source: "CatX",
  mode: "CATX_APP",
};

async function startCli(extraConfig) {
  const env = { ...process.env, CATPAW_CONFIG_CONTENT: JSON.stringify({ ...base, ...extraConfig }) };
  const proc = spawn(CLI, ["server", "--host", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"], env });
  let url = null;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no URL in 60s")), 60000);
    proc.stdout.on("data", (buf) => {
      const m = String(buf).match(/https?:\/\/127\.0\.0\.1:(\d+)/);
      if (m && !url) {
        url = `http://127.0.0.1:${m[1]}`;
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return { proc, url };
}

async function toolsAt(url, label) {
  const body = { jsonrpc: "2.0", method: "agent.getAvailableTools", params: {}, id: randomUUID() };
  try {
    const res = await fetch(url + "/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await res.json().catch(() => ({}));
    const result = payload?.result ?? payload;
    const arr = Array.isArray(result) ? result : result?.tools ?? [];
    console.log(`== ${label} ==`);
    for (const tool of arr) {
      console.log(`   ${String(tool.toolUseName ?? tool.name ?? "?").padEnd(24)} enabled=${tool.enabled ?? "?"}${tool.toolDescrption ? `  ${tool.toolDescrption}` : ""}`);
    }
  } catch (error) {
    console.log(`== ${label} == FAILED: ${String(error?.message ?? error)}`);
  }
}

// The bridge's default: exclude the full 23-name seed (NATIVE_TOOLS in
// lib/config.mjs — the 1.7.x-era 19-name table has been superseded: the
// beta.57 additions `powershell` / `docs_search` / `fetch_docs` /
// `km_search` joined it).
const EXCLUDE_ALL = [...NATIVE_TOOLS];

// 1) default config: everything the build ships
let first = await startCli({});
await toolsAt(first.url, "default config (no tool filters)");
first.proc.kill();

// 2) the bridge's default: exclude the 23 seed names
let second = await startCli({ excludeTools: EXCLUDE_ALL });
await toolsAt(second.url, `excludeTools = ${EXCLUDE_ALL.length} bridge names`);
second.proc.kill();

// 3) whitelist of read-only natives only
let third = await startCli({ includeTools: ["read_file", "grep", "list_dir", "glob_file_search"] });
await toolsAt(third.url, "includeTools = 4 read-only");
third.proc.kill();

console.log("\ndone");
