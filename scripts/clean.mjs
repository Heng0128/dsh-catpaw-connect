/**
 * Reclaim disk space taken by local build and probe output.
 *
 * Every target below is already listed in .gitignore, so deleting them never
 * touches tracked work. Printing what would go (the default) keeps the command
 * safe to run by reflex; `--yes` is the only way to actually remove anything.
 *
 * Usage:
 *   node scripts/clean.mjs          show targets and sizes (dry run)
 *   node scripts/clean.mjs --yes    delete them
 */
import { readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const APPLY = process.argv.includes("--yes");
const DIR_TARGETS = [".out", "bench-scratch", ".tmp-probe", ".tmp-sessions", ".tmp-asar-probe", ".tmp-audit"];
const FILE_PATTERNS = [/\.log$/, /^baseline-fail-.*\.txt$/, /^\.probe-prompt\.txt$/, /^\.t-.*\.txt$/];

function sizeOf(path) {
  let total = 0;
  let stat = null;
  try {
    stat = statSync(path);
  } catch {
    return 0;
  }
  if (stat.isFile()) return stat.size;
  let entries = [];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) total += sizeOf(join(path, entry.name));
  return total;
}

function human(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

const targets = [];
for (const name of DIR_TARGETS) {
  const full = join(ROOT, name);
  const size = sizeOf(full);
  if (size > 0) targets.push({ path: name, size });
}

let rootEntries = [];
try {
  rootEntries = readdirSync(ROOT, { withFileTypes: true });
} catch {
  rootEntries = [];
}
for (const entry of rootEntries) {
  if (!entry.isFile()) continue;
  if (!FILE_PATTERNS.some((pattern) => pattern.test(entry.name))) continue;
  const size = sizeOf(join(ROOT, entry.name));
  targets.push({ path: entry.name, size });
}

if (targets.length === 0) {
  console.log("clean: nothing to remove");
  process.exit(0);
}

let total = 0;
for (const target of targets) {
  total += target.size;
  console.log((APPLY ? "REMOVE " : "WOULD REMOVE ") + target.path + "  " + human(target.size));
}
console.log("clean: " + targets.length + " targets, " + human(total) + (APPLY ? " freed" : " reclaimable"));

if (!APPLY) {
  console.log("re-run with --yes to delete");
  process.exit(0);
}

for (const target of targets) {
  try {
    rmSync(join(ROOT, target.path), { recursive: true, force: true });
  } catch (error) {
    console.error("failed to remove " + target.path + ": " + error.message);
    process.exit(1);
  }
}
process.exit(0);
