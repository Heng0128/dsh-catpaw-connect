// The main package is source-only; catpaw-cli ships as a per-platform
// sub-package under `packages/`, pulled in through `optionalDependencies`
// with `os`/`cpu` guards. These cases pin the arrangement, because every way
// of getting it wrong fails silently at install time on someone else's machine
// and never here: a stray `files: ["bin/"]` puts 110 MB back in the tarball, a
// missing `os` field installs a Windows binary on a Mac, and a version skew
// between the two manifests leaves consumers on an old CLI.
//
// Scope: `win32-x64` is the only target this repository develops and verifies
// on, and it is the only sub-package allowed to exist here.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./", import.meta.url));
const readManifest = (path) => JSON.parse(readFileSync(path, "utf8"));
const main = readManifest(join(root, "package.json"));
const subPackages = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

test("the main package ships source only", () => {
  assert.equal(main.bin, undefined, "a `bin` entry would point at a file the package no longer carries");
  for (const entry of main.files) {
    assert.doesNotMatch(entry, /^bin\//, "bin/ would drag the CLI back into the tarball");
    assert.doesNotMatch(entry, /^packages\//, "packages/ holds the sub-packages; packing them here would ship the CLI twice");
  }
  assert.equal(existsSync(join(root, "bin")), false, "the in-repo bin/ directory is gone: the binary moved under packages/");
});

test("the main package pins a CLI sub-package for every target it builds", () => {
  const optional = main.optionalDependencies ?? {};
  const cliPackages = Object.entries(optional).filter(([name]) => name.startsWith("@dsh-catpaw/cli-"));
  assert.ok(cliPackages.length > 0, "at least one platform build must be declared");
  for (const [name, version] of cliPackages) {
    assert.equal(version, main.version, `${name} must track the main package version, otherwise installs keep an old CLI`);
    assert.ok(subPackages.includes(name.replace("@dsh-catpaw/", "")), `${name} is declared but packages/ has no such directory`);
  }
  for (const directory of subPackages) {
    assert.ok(
      Object.hasOwn(optional, `@dsh-catpaw/${directory}`),
      `packages/${directory} exists but is not an optionalDependency — nothing would ever install it`,
    );
  }
});

test("every sub-package is self-contained and target-guarded on its own", () => {
  assert.deepEqual(
    subPackages,
    ["cli-win32-x64"],
    "win32-x64 is the only maintained target; dropping a darwin/linux build here would mean shipping a binary no run in this repo ever exercises",
  );
  for (const directory of subPackages) {
    const manifest = readManifest(join(root, "packages", directory, "package.json"));
    const [, platform, arch] = directory.split("-");
    assert.equal(manifest.name, `@dsh-catpaw/${directory}`);
    assert.equal(manifest.version, main.version, `packages/${directory} drifts from the main package version`);
    // npm reads these two fields to decide whether to install the package at
    // all: without them a Windows binary lands in a macOS project and wins the
    // resolution order on nothing but file existence.
    assert.deepEqual(manifest.os, [platform], `packages/${directory} must declare os: ["${platform}"]`);
    assert.deepEqual(manifest.cpu, [arch], `packages/${directory} must declare cpu: ["${arch}"]`);
    assert.equal(manifest.private, undefined, "an installable sub-package cannot be private");
    const packsBin = manifest.files.some((entry) => /^bin(\/|$)/.test(entry));
    assert.ok(packsBin, `packages/${directory} must pack bin/`);
    // Windows launches by extension, so the PE sub-package must keep the .exe
    // suffix: npm pack preserves the name, and CreateProcess rejects a bare one.
    const binName = platform === "win32" ? "catpaw-cli.exe" : "catpaw-cli";
    assert.ok(
      manifest.files.includes(`bin/${binName}`),
      `packages/${directory} must list bin/${binName} — that is the name the resolver builds`,
    );
    assert.ok(
      existsSync(join(root, "packages", directory, "bin", binName)),
      `packages/${directory}/bin/${binName} is missing — the manifest promises it`,
    );
  }
});

test("the resolution order lists the in-repo sub-package before the fallback copy", async () => {
  const { REPO_CLI, packagedCliCandidates } = await import("./lib/config.mjs");
  const candidates = packagedCliCandidates();
  assert.ok(candidates.includes(REPO_CLI), "the maintained fallback must stay in the candidate list");
  assert.equal(candidates.at(-1), REPO_CLI, "the fallback comes last: an installed sub-package wins over it");
  for (const candidate of candidates) {
    assert.ok(isAbsolute(candidate), `${candidate} must be absolute`);
  }
  assert.equal(new Set(candidates).size, candidates.length, "candidates are de-duplicated");
  // Whatever this host is, the in-repo sub-package for its own target is listed
  // even though the directory only exists for win32-x64 — the existence filter
  // happens in pickCliCandidate.
  const { CLI_PACKAGE_TARGET } = await import("./lib/config.mjs");
  assert.ok(
    candidates.some((candidate) => candidate.replaceAll("\\", "/").includes(`packages/cli-${CLI_PACKAGE_TARGET}/bin/`)),
    `the ${CLI_PACKAGE_TARGET} sub-package path must be among the candidates`,
  );
});
