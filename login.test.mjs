import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserCommand, buildAuthorizeUrl, saveAuth, validateToken } from "./login.mjs";

test("the authorize URL carries the three parameters the login page expects", () => {
  const url = new URL(
    buildAuthorizeUrl("https://catpaw.meituan.com/login?from=catpaw", {
      state: "s".repeat(32),
      redirect: "http://127.0.0.1:12345/callback",
      sid: "i".repeat(32),
    }),
  );
  assert.equal(url.host, "catpaw.meituan.com");
  assert.equal(url.searchParams.get("from"), "catpaw", "existing query is preserved");
  assert.equal(url.searchParams.get("state"), "s".repeat(32));
  assert.equal(url.searchParams.get("redirect"), "http://127.0.0.1:12345/callback");
  assert.equal(url.searchParams.get("sid"), "i".repeat(32));
});

test("a re-used entry URL gets its parameters replaced, not duplicated", () => {
  const entry = "https://catpaw.meituan.com/login?state=old&redirect=old&sid=old";
  const url = new URL(buildAuthorizeUrl(entry, { state: "new", redirect: "http://x/cb", sid: "sid" }));
  assert.equal(url.searchParams.get("state"), "new");
  assert.equal(url.searchParams.get("redirect"), "http://x/cb");
  assert.equal(url.searchParams.getAll("sid").length, 1);
});

test("the credential file has the shape the reader expects, is private, and leaves no temp file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authPath = join(dir, "nested", "auth.json");
  const record = saveAuth(authPath, {
    accessToken: "tok",
    account: { uid: 42, name: "mt测试", loginName: "mt测试" },
  });

  const written = JSON.parse(readFileSync(authPath, "utf8"));
  assert.deepEqual(written.auth, { loginType: "passport", accessToken: "tok", tokenType: "Bearer" });
  assert.equal(written.account.uid, "42", "uid is stored as a string");
  assert.equal(written.account.name, "mt测试");
  assert.equal(written.scopeSuffix, "-42");
  assert.equal(typeof written.updatedAt, "number");
  assert.deepEqual(written, record);

  // the harness re-reads this file on every call; it must not be world
  // readable. Windows has no meaningful permission bits, so the check is
  // POSIX-only.
  if (process.platform !== "win32") {
    assert.equal(statSync(authPath).mode & 0o077, 0, "credential file should be private");
  }
  assert.deepEqual(readdirSync(join(dir, "nested")), ["auth.json"], "atomic writer cleans up its temp file");
});

test("an account without uid still produces a usable record", () => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-auth-"));
  const authPath = join(dir, "auth.json");
  const record = saveAuth(authPath, { accessToken: "tok", account: {} });
  assert.equal(record.scopeSuffix, "");
  assert.equal(record.account.uid, "");
});

test("win32 opens the authorize URL with explorer, not cmd, so & in the query survives", () => {
  // The authorize URL's query carries `&` between its parameters; the old
  // `cmd /c start "" <url>` let cmd parse those as command separators,
  // dropping the redirect/sid parameters and both login channels.
  const url = "https://catpaw.meituan.com/login?state=abc&redirect=http%3A%2F%2F127.0.0.1%3A1%2Fcallback&sid=xyz";
  const [command, args] = browserCommand(url, "win32");
  assert.equal(command, "explorer", "explorer hands the URL to CreateProcess as argv — no shell parsing");
  assert.deepEqual(args, [url], "the URL is passed verbatim, & intact");
});

test("darwin and linux keep their own openers; the default resolves against this host", () => {
  assert.deepEqual(browserCommand("https://catpaw/login", "darwin"), ["open", ["https://catpaw/login"]]);
  assert.deepEqual(browserCommand("https://catpaw/login", "linux"), ["xdg-open", ["https://catpaw/login"]]);
  const [command] = browserCommand("https://catpaw/login");
  assert.ok(
    ["explorer", "open", "xdg-open"].includes(command),
    "the uninjected platform must pick a real opener",
  );
});

test("a failed saveAuth rethrows a message that names the credential path, not a bare errno", () => {
  // Point the writer at a location where a directory cannot exist: a regular
  // file where the parent must be. Whichever errno that raises on this host,
  // the rethrown error must be a named, path-carrying message the tool result
  // can show verbatim.
  const dir = mkdtempSync(join(tmpdir(), "catpaw-auth-fail-"));
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "not a directory");
  const authPath = join(blocker, "auth.json");
  let caught = null;
  try {
    saveAuth(authPath, { accessToken: "tok" });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, "the write must fail, not succeed");
  assert.match(caught.message, /auth\.json/, "the friendly message names the credential path");
});

async function localGateway(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { server, baseURL: `http://127.0.0.1:${server.address().port}` };
}

test("validateToken treats a definite 401 as expired and non-retryable", async (t) => {
  const { baseURL } = await localGateway(t, (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 401, message: "token expired" }));
  });
  const check = await validateToken("secret-token", { baseURL });
  assert.equal(check.valid, false);
  assert.equal(check.expired, true);
  assert.equal(check.retryable, false);
  assert.equal(check.status, 401);
  assert.doesNotMatch(check.message, /secret-token/, "validation errors never echo the token");
});

test("validateToken keeps HTTP 500 retryable without calling the token invalid", async (t) => {
  const { baseURL } = await localGateway(t, (_req, res) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 500, message: "upstream unavailable" }));
  });
  const check = await validateToken("secret-token", { baseURL });
  assert.equal(check.valid, false);
  assert.equal(check.expired, false);
  assert.equal(check.retryable, true);
  assert.equal(check.status, 500);
});

test("validateToken treats a non-JSON gateway response as retryable", async (t) => {
  const { baseURL } = await localGateway(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html>gateway login</html>");
  });
  const check = await validateToken("secret-token", { baseURL });
  assert.equal(check.valid, false);
  assert.equal(check.expired, false);
  assert.equal(check.retryable, true);
  assert.equal(check.status, 200);
  assert.match(check.message, /非 JSON/);
});

test("validateToken treats a refused connection as retryable transport failure", async () => {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  await new Promise((resolve) => server.close(resolve));

  const check = await validateToken("secret-token", { baseURL });
  assert.equal(check.valid, false);
  assert.equal(check.expired, false);
  assert.equal(check.retryable, true);
  assert.equal(check.status, undefined);
});

test("a serialization failure preserves the existing credential and leaves no temp file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-auth-preserve-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authPath = join(dir, "auth.json");
  saveAuth(authPath, { accessToken: "old-token", account: { uid: "42" } });
  const before = readFileSync(authPath, "utf8");

  assert.throws(
    () => saveAuth(authPath, { accessToken: "new-token", extra: { unserializable: 1n } }),
    (error) => {
      assert.match(error.message, /auth\.json/);
      assert.doesNotMatch(error.message, /new-token/, "the token is never part of the error");
      return true;
    },
  );
  assert.equal(readFileSync(authPath, "utf8"), before, "the previous valid credential survives");
  assert.deepEqual(readdirSync(dir), ["auth.json"], "no partial credential is left behind");
});

test("a failed atomic replace preserves the old credential and cleans its temp file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "catpaw-auth-rename-"));
  const authPath = join(dir, "auth.json");
  saveAuth(authPath, { accessToken: "old-token", account: { uid: "42" } });
  const before = readFileSync(authPath, "utf8");
  t.after(() => {
    if (process.platform === "win32") chmodSync(authPath, 0o600);
    else chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  // POSIX denies creating the temp entry; Windows denies replacing a read-only
  // target. Both failures happen without touching the previous valid file.
  if (process.platform === "win32") chmodSync(authPath, 0o444);
  else chmodSync(dir, 0o555);

  assert.throws(() => saveAuth(authPath, { accessToken: "new-token" }), /auth\.json/);
  assert.equal(readFileSync(authPath, "utf8"), before, "rename failure is non-destructive");
  assert.deepEqual(readdirSync(dir), ["auth.json"], "the same-directory temp entry is removed");
});
