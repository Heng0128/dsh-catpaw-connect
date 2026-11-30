#!/usr/bin/env node
/**
 * Verify runtime tool filtering: does `server.configure` patch the tool
 * surface of an already-running CLI, and does `agent.getAvailableTools`
 * track the patch?
 *
 *   node scripts/probe-configure.mjs [path-to-catpaw-cli]
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

const EXCLUDE_19 = [
  "bash", "read_file", "write", "edit", "grep", "glob_file_search", "list_dir",
  "multi_edit", "string_replace", "delete_file", "read_lints", "fetch_rules",
  "web_fetch", "web_search", "todo_write", "get_goal", "create_goal", "update_goal", "task_stop",
];
const EXTRA = ["docs_search", "fetch_docs", "km_search", "powershell"];
const EXCLUDE_ALL = [...EXCLUDE_19, ...EXTRA];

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

async function call(url, method, params, stream = false) {
  const body = { jsonrpc: "2.0", method, params, id: randomUUID() };
  if (stream) body.stream = true;
  const res = await fetch(url + "/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (stream) return res;
  const payload = await res.json().catch(() => ({}));
  return payload?.result ?? payload;
}

async function visibleTools(url) {
  const result = await call(url, "agent.getAvailableTools", {});
  const arr = Array.isArray(result) ? result : result?.tools ?? [];
  return arr.map((t) => t.toolUseName ?? t.name);
}

const { proc, url } = await startCli({ excludeTools: EXCLUDE_19 });
console.log("spawned with excludeTools = 19 static names");
console.log("visible now: " + (await visibleTools(url)).join(", "));

console.log("\npatching via server.configure: excludeTools = 23 (all known)");
const patch1 = await call(url, "server.configure", { config: { excludeTools: EXCLUDE_ALL } });
console.log("server.configure -> " + JSON.stringify(patch1));
console.log("visible now: [" + (await visibleTools(url)).join(", ") + "]");

console.log("\npatching via server.configure: includeTools = [read_file, grep]");
const patch2 = await call(url, "server.configure", { config: { includeTools: ["read_file", "grep"] } });
console.log("server.configure -> " + JSON.stringify(patch2));
console.log("visible now: [" + (await visibleTools(url)).join(", ") + "]");

proc.kill();
console.log("\ndone");
