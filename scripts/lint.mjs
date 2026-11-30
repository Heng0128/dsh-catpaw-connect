#!/usr/bin/env node
/**
 * Zero-dependency lint gate for dsh-catpaw.
 *
 * Scope: lib/, scripts/, test/ (when present) and the *.mjs / *.js files that live
 * at the repository root. No parser and no packages: only rules that are cheap to
 * state, cheap to run and hard to argue with.
 *
 * error   : empty catch, trailing whitespace, tab indentation, CRLF line endings
 * warning : console.* inside lib/ (the debugLog helper in config.mjs aside),
 *           `var` declarations, lines longer than 200 characters
 *
 * A line-level waiver: put `// intentional: <reason>` on the line above a
 * max-line or console-in-lib hit when the length is data (a regex literal, a
 * string constant) or the console call is the feature itself. Empty catch
 * blocks take the same marker inside the block.
 *
 * Usage: node scripts/lint.mjs [--json]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const EXTENSIONS = [".js", ".mjs"];
const SKIP_DIRS = new Set(["node_modules", ".git", ".asar-src", ".out", "bench-scratch", "temp"]);
const SCAN_DIRS = ["lib", "scripts", "test"];
const MAX_LINE = 200;
const INTENTIONAL = /intentional/i;
const FUNC_RE = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
const ASSIGN_FN_RE = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/g;
const CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
const CONSOLE_RE = /\bconsole\s*\.\s*(?:log|warn|error)\s*\(/;
const VAR_DECL_RE = /\bvar[ \t]+[A-Za-z_$]/;
const TRAILING_RE = /[ \t]+$/;
const TAB_INDENT_RE = /^[ \t]*\t/;

const asJson = process.argv.slice(2).includes("--json");

function walk(dir, out) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // unreadable directory: nothing inside to lint
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    if (entry.isFile() && EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function collectFiles() {
  const files = [];
  for (const name of SCAN_DIRS) {
    const full = join(ROOT, name);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue; // optional directory, absent on this checkout
    }
    walk(full, files);
  }
  for (const name of readdirSync(ROOT)) {
    if (!EXTENSIONS.some((ext) => name.endsWith(ext))) continue;
    const full = join(ROOT, name);
    if (statSync(full).isFile()) files.push(full);
  }
  return files.sort();
}

function matchBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function collectFunctions(text) {
  const found = [];
  for (const re of [FUNC_RE, ASSIGN_FN_RE]) {
    re.lastIndex = 0;
    let match = re.exec(text);
    while (match !== null) {
      const open = text.indexOf("{", match.index);
      const close = open < 0 ? -1 : matchBrace(text, open);
      if (close > open) found.push({ name: match[1], start: match.index, end: close });
      match = re.exec(text);
    }
  }
  return found;
}

function stripComments(body) {
  return body.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
}

function emptyCatchIndexes(text) {
  const hits = [];
  CATCH_RE.lastIndex = 0;
  let match = CATCH_RE.exec(text);
  while (match !== null) {
    const open = text.indexOf("{", match.index);
    const close = open < 0 ? -1 : matchBrace(text, open);
    if (close < 0) break;
    const body = text.slice(open + 1, close);
    if (stripComments(body).trim() === "" && !INTENTIONAL.test(body)) hits.push(open);
    CATCH_RE.lastIndex = close;
    match = CATCH_RE.exec(text);
  }
  return hits;
}

function lintFile(full) {
  const rel = relative(ROOT, full).split(sep).join("/");
  const text = readFileSync(full, "utf8");
  const issues = [];
  const add = (severity, rule, line, message) => issues.push({ file: rel, line, severity, rule, message });
  if (text.includes("\r\n")) add("error", "crlf", 0, "CRLF line endings");
  const funcs = rel === "lib/config.mjs" ? collectFunctions(text) : [];
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const waived = i > 0 && INTENTIONAL.test(lines[i - 1]);
    if (TRAILING_RE.test(line)) add("error", "trailing-whitespace", lineNo, "trailing whitespace");
    if (TAB_INDENT_RE.test(line)) add("error", "tab-indent", lineNo, "tab indentation");
    if (line.length > MAX_LINE && !waived) {
      add("warn", "max-line", lineNo, line.length + " chars (limit " + MAX_LINE + ")");
    }
    if (VAR_DECL_RE.test(line)) add("warn", "no-var", lineNo, "`var` declaration");
    if (rel.startsWith("lib/") && CONSOLE_RE.test(line)) {
      const inDebugLog = funcs.some((fn) => fn.name === "debugLog" && offset >= fn.start && offset <= fn.end);
      if (!inDebugLog && !waived) add("warn", "console-in-lib", lineNo, "console call inside lib/");
    }
    offset += line.length + 1;
  }
  for (const index of emptyCatchIndexes(text)) {
    const lineNo = text.slice(0, index).split("\n").length;
    add("error", "empty-catch", lineNo, "empty catch: add a statement or an intentional comment");
  }
  return issues;
}

const files = collectFiles();
const issues = [];
for (const file of files) issues.push(...lintFile(file));
const errors = issues.filter((issue) => issue.severity === "error").length;
const warnings = issues.filter((issue) => issue.severity === "warn").length;

if (asJson) {
  console.log(JSON.stringify({ scanned: files.length, errors, warnings, issues }, null, 2));
} else {
  for (const issue of issues) {
    const tag = issue.severity === "error" ? "ERROR" : "WARN ";
    const where = issue.line > 0 ? issue.file + ":" + issue.line : issue.file;
    console.log(tag + " " + where + " [" + issue.rule + "] " + issue.message);
  }
  console.log("lint: " + files.length + " files, " + errors + " errors, " + warnings + " warnings");
}
process.exit(errors > 0 ? 1 : 0);
