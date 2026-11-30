/**
 * Shared fixtures for suites that mount the bridge but never spawn the real CLI.
 *
 * Two things keep those suites environment-dependent if left alone:
 *
 * 1. `cliPath: ""` makes the adapter fall back to the repo copy at `packages/cli-win32-x64/bin/catpaw-cli.exe`
 *    and then refuse to spawn it ("平台不匹配") — that binary is a Windows x64 PE, so the same
 *    trap appears on any non-Windows host (the repo ships no other build).
 * 2. `authPath: ""` makes `readAuth` look at `~/.meituan-catpaw/auth.json`, so on a
 *    machine without 妙手 the turn dies with `TRANSPORT: 找不到妙手登录态`.
 *
 * Importing this module fixes both: `FAKE_CLI` is the platform-appropriate fixture
 * (a `.cmd` shim on Windows), and `FAKE_AUTH` is a throwaway `auth.json` carrying
 * the only field `readAuth` needs (`auth.accessToken`). The temp dir is removed on
 * process exit.
 *
 * Only for suites that mock `server.request` (no real ipc). Anything that actually
 * drives the CLI has to keep using a real binary.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FAKE_CLI =
  process.platform === "win32"
    ? fileURLToPath(new URL("./fake-cli.cmd", import.meta.url))
    : fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));

const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-test-auth-"));

export const FAKE_AUTH = join(dir, "auth.json");

writeFileSync(FAKE_AUTH, JSON.stringify({ auth: { accessToken: "fake-token-for-tests" }, updatedAt: 1 }));

process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
