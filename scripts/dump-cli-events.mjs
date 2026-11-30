#!/usr/bin/env node
// Re-dig the CLI's event catalog out of packages/cli-win32-x64/bin/catpaw-cli.exe (a Bun single-file
// executable: the embedded JS keeps the protocol literals as plain strings).
//
// Usage:
//   node scripts/dump-cli-events.mjs            # the A5 event enum
//   node scripts/dump-cli-events.mjs --context  # plus ±80 chars around each value
//
// Run it after upgrading packages/cli-win32-x64/bin/catpaw-cli.exe, diff the output against PROTOCOL.md's
// event table, and promote any newly observed event from "catalog" to "observed".
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// Optional first non-flag argument: path to a specific CLI build. Defaults to
// the repo's only CLI sub-package, win32-x64.
// argv[0] is the node executable and argv[1] this script, so the optional
// path argument has to be searched from index 2 — `process.argv.find` would
// otherwise always resolve to node itself and read the wrong file.
const pathArg = process.argv.slice(2).find((a) => !a.startsWith("--"));
const repoCli = join(here, "..", "packages", "cli-win32-x64", "bin", "catpaw-cli.exe");
const binaryPath = pathArg ? resolve(pathArg) : repoCli;
if (!existsSync(binaryPath)) {
  console.error(`no CLI build at ${binaryPath} (pass one as an argument)`);
  process.exit(1);
}
const withContext = process.argv.includes("--context");

const s = readFileSync(binaryPath).toString("latin1");

// The catalog is a self-assigning enum: J.AGENT_START="agent_start",J....
// Find the run that starts at AGENT_START and print its values.
const anchor = s.indexOf('J.AGENT_START="agent_start"');
if (anchor < 0) {
  console.error("could not find the event enum anchor (J.AGENT_START=\"agent_start\") — the binary layout changed; adapt this script");
  process.exit(1);
}
// The run ends at the closing `})(...` of the IIFE that builds the enum.
const end = s.indexOf("})(A5||", anchor);
let run = s.slice(anchor, end > anchor ? end : anchor + 4000);
// Event names have grown beyond lowercase letters and underscores (dashes,
// dots and uppercase appear in newer builds), so the character class is
// wide: a missed value here would silently drop it from the catalog.
const values = [...run.matchAll(/="([A-Za-z0-9_.-]+)"/g)].map((m) => m[1]);
console.log(`# event enum: ${values.length} values`);
for (const value of values) console.log(`- ${value}`);

// The events that are yielded directly rather than enumed (each under a
// different key: type:, kind:, sessionUpdate:).
for (const extra of ["agent_event", "agent_stopping", "agent_stopped", "agent_message_chunk"]) {
  let at = s.indexOf(`"${extra}"`);
  let sites = [];
  while (at >= 0 && sites.length < 2) {
    sites.push(at);
    at = s.indexOf(`"${extra}"`, at + 1);
  }
  console.log(`# ${extra}: ${sites.length ? sites.join(" / ") : "not found"}`);
}

if (withContext) {
  // Print ±80 chars around every occurrence, so a new build's emit sites are
  // findable without re-deriving this script.
  for (const value of values) {
    let at = s.indexOf(`"${value}"`);
    let shown = 0;
    while (at >= 0 && shown < 3) {
      const ctx = s.slice(Math.max(0, at - 80), at + value.length + 80 + 1).replace(/[^\x20-\x7e\n]/g, "·");
      console.log(`\n===== ${value} @ ${at}`);
      console.log(ctx);
      at = s.indexOf(`"${value}"`, at + 1);
      shown += 1;
    }
  }
}
