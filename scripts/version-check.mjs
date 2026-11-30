/**
 * Keep the three places that spell out this package's version in step.
 *
 * The main manifest, the platform sub-package and the `optionalDependencies`
 * row that pulls it in must all agree: a mismatch publishes a tarball whose
 * optional CLI dependency resolves to a version that does not exist.
 *
 * Usage:
 *   node scripts/version-check.mjs
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const CHILD_PACKAGE = "packages/cli-win32-x64/package.json";
const CHILD_NAME = "@dsh-catpaw/cli-win32-x64";
const CHANGELOG = "CHANGELOG.md";

function readJson(path) {
  return JSON.parse(readFileSync(join(ROOT, path), "utf8"));
}

let failed = false;
const fail = (message) => {
  failed = true;
  console.error("MISMATCH " + message);
};

const main = readJson("package.json");
const mainVersion = String(main.version || "");
console.log("main package    : " + mainVersion);

let childVersion = null;
try {
  const child = readJson(CHILD_PACKAGE);
  childVersion = String(child.version || "");
  console.log("platform package: " + childVersion + "  (" + child.name + ")");
  if (child.name !== CHILD_NAME) fail("platform package is named " + child.name + ", expected " + CHILD_NAME);
  if (childVersion !== mainVersion) fail(CHILD_PACKAGE + " is " + childVersion + ", main package is " + mainVersion);
} catch (error) {
  fail("cannot read " + CHILD_PACKAGE + ": " + error.message);
}

const optional = (main.optionalDependencies || {})[CHILD_NAME];
if (optional === undefined) {
  console.log("optional dep    : (absent)");
} else {
  console.log("optional dep    : " + optional);
  if (optional !== mainVersion) {
    fail("optionalDependencies[\"" + CHILD_NAME + "\"] is " + optional + ", main package is " + mainVersion);
  }
  if (childVersion !== null && optional !== childVersion) {
    fail("optionalDependencies[\"" + CHILD_NAME + "\"] is " + optional + ", platform package is " + childVersion);
  }
}

let changelog = null;
try {
  changelog = readFileSync(join(ROOT, CHANGELOG), "utf8");
} catch {
  changelog = null;
}
if (changelog === null) {
  console.warn("WARN " + CHANGELOG + " not found; skipping the release-note check");
} else if (!changelog.includes(mainVersion)) {
  console.warn("WARN " + CHANGELOG + " has no entry mentioning " + mainVersion);
}

if (failed) {
  console.error("version-check: FAILED");
  process.exit(1);
}
console.log("version-check: OK (" + mainVersion + ")");
process.exit(0);
