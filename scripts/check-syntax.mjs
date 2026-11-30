/**
 * Syntax gate: every JavaScript module in this repository must parse.
 *
 * Runs `node --check` per file instead of a single pass so a failure names the
 * exact file. Generated and vendored trees (build output, the host source dump,
 * the packed CLI binary) are skipped - they are not ours to fix.
 */
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const EXTENSIONS = [".js", ".mjs"];
const SKIP_DIRS = new Set(["node_modules", ".git", ".asar-src", ".out", "bench-scratch", "temp"]);
const SKIP_PREFIXES = ["packages/cli-win32-x64/bin/", "host-guard-hard/.verify/"];

function walk(dir, out) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // Unreadable directory: nothing to check inside it.
    entries = [];
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = relative(ROOT, full).split(sep).join("/");
    const probe = rel + "/";
    if (SKIP_PREFIXES.some((prefix) => probe.startsWith(prefix))) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    if (entry.isFile() && EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(rel);
  }
  return out;
}

const files = walk(ROOT, []).sort();
const failures = [];

for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { cwd: ROOT, encoding: "utf8" });
  if (result.status === 0) continue;
  const detail = (result.stderr || "") + (result.stdout || "");
  failures.push({ file, detail: detail.trim() });
}

if (failures.length === 0) {
  console.log("syntax OK: " + files.length + " files");
  process.exit(0);
}

for (const item of failures) {
  console.error("FAIL " + item.file);
  for (const line of item.detail.split("\n").slice(0, 6)) console.error("  " + line);
}
console.error("syntax FAILED: " + failures.length + " of " + files.length + " files");
process.exit(1);
