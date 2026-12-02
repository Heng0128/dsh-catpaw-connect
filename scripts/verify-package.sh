#!/usr/bin/env bash
#
# Check the packed package on its own — no DSH profile, no model call, no
# network. `scripts/verify-bundle.sh` proves the whole install path but needs a
# local DSH; this one is what CI can run on every push.
#
# It catches the mistakes that have actually happened here: a module imported by
# index.js but missing from `files`, test fixtures leaking into the tarball, and
# the CLI sub-package losing its platform guard or shipping the wrong binary.
# The sub-package itself is `cli-win32-x64` only, so the live run of that PE
# happens on Windows (`scripts/verify-package-win.mjs`), not here.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

say "packing"
TARBALL="$(cd "$TMP" && npm pack --silent "$REPO" | tail -1)"
[ -f "$TMP/$TARBALL" ] || { echo "npm pack produced nothing" >&2; exit 1; }

say "inspecting the tarball"
FILES="$(tar -tzf "$TMP/$TARBALL" | sed 's|^package/||' | sort)"
for required in package.json index.js client.js stream-text.mjs login.mjs cordis.patch.yml \
  lib/config.mjs lib/models.mjs lib/catalog.mjs lib/server.mjs lib/tool-protocol.mjs \
  lib/prompt.mjs lib/adapter.mjs lib/adapter/failure.mjs lib/register-tools.mjs \
  lib/conversation.mjs lib/panel-api.mjs lib/local-fast-path.mjs lib/settings-schema.mjs; do
  echo "$FILES" | grep -qx "$required" || { echo "missing from the tarball: $required" >&2; exit 1; }
  echo "  ok  $required"
done
for forbidden in '.*\.test\.mjs$' '^fixtures/' '^examples/' '^scripts/' 'auth\.json' '^bin/' '^packages/'; do
  if echo "$FILES" | grep -Eq "$forbidden"; then
    echo "must not ship: $(echo "$FILES" | grep -E "$forbidden" | tr '\n' ' ')" >&2
    exit 1
  fi
done
echo "  ok  no tests, fixtures, examples, credentials or bundled CLI"

# 方向 B 的唯一目的就是主包瘦身：catpaw-cli 那 73 MB 二进制只走平台子包。
# 钉住体积上限，谁把它塞回主包就在这里红。
TARBALL_BYTES="$(wc -c < "$TMP/$TARBALL")"
[ "$TARBALL_BYTES" -le 2097152 ] || { echo "tarball is $((TARBALL_BYTES / 1048576)) MB — the 2 MB ceiling means the CLI crept back in" >&2; exit 1; }
echo "  ok  tarball size $((TARBALL_BYTES / 1024)) KB"

say "installing the tarball into a throwaway project"
mkdir -p "$TMP/app"
( cd "$TMP/app" && npm init -y >/dev/null 2>&1 && npm install --silent --no-audit --no-fund "$TMP/$TARBALL" >/dev/null )

say "loading it the way the harness does"
( cd "$TMP/app" && node -e "
import('dsh-catpaw').then(async (m) => {
  const assert = (await import('node:assert/strict')).default;
  const { dirname, join } = await import('node:path');
  const missing = ['apply', 'inject', 'name'].filter((key) => !(key in m));
  if (missing.length) throw new Error('module is missing ' + missing.join(', '));
  const helpers = ['parseToolCalls', 'parseLongcatCalls', 'parseDsmlCalls', 'renderPrompt', 'readSettings'];
  const absent = helpers.filter((key) => !(key in m));
  if (absent.length) throw new Error('helpers missing: ' + absent.join(', '));
  delete process.env.CATPAW_CLI;
  // 方向 B 之后主包不再带二进制：runner 上既没有本平台子包、也没有
  // ~/.catpaw-dsh 与妙手，解析结果必须是空串——而不是指向一个包里早已不放的路径。
  assert.equal(m.readSettings({}).cliPath, '');
  assert.equal(m.name, 'dsh-catpaw');
  assert.deepEqual(m.inject, ['llm', 'tools']);
  let adapter;
  const tools = [];
  const disposers = [];
  m.apply({
    llm: { registerAdapter: (providers, instance) => {
      assert.deepEqual(providers, ['catpaw']);
      adapter = instance;
    } },
    tools: { register: (tool) => tools.push(tool) },
    effect: (factory) => disposers.push(factory()),
  }, { authPath: '', hidePaidModels: false });
  try {
    const models = await adapter.listModels('catpaw');
    assert.equal(models.length, 11);
    assert.deepEqual(tools.map((tool) => tool.name), ['catpaw_login', 'catpaw_doctor', 'catpaw_config', 'catpaw_auth_status']);
    assert.equal((await tools.find((tool) => tool.name === 'catpaw_config').execute({})).shownCount, 11);
    assert.equal((await tools.find((tool) => tool.name === 'catpaw_auth_status').execute({})).loggedIn, false);
    assert.equal(adapter.server.url, null);
    console.log('loaded:', Object.keys(m).length, 'exports,', models.length, 'models,', tools.length, 'tools');
  } finally {
    for (const dispose of disposers) dispose?.();
  }
}).catch((error) => { console.error(error.message); process.exit(1); });
" )

say "checking the CLI sub-package"
# 二进制现在住在平台子包里：主包瘦身了，但"打包后仍可执行"这条检查不能丢，
# 只是检查对象从 node_modules/dsh-catpaw/bin 换成子包 tarball。
# 本仓库只维护 win32-x64 一个子包（只在 Windows 上开发与验证），所以这个 POSIX
# 脚本对子包只做静态检查：包里必须带那个 .exe，且 os/cpu 限定不可缺——真跑一遍
# 由 scripts/verify-package-win.mjs 在本机 Windows 上完成。
SUBPKG="cli-win32-x64"
SUB_BIN="bin/catpaw-cli.exe"
SUB_TARBALL="$(cd "$TMP" && npm pack --silent "$REPO/packages/$SUBPKG" | tail -1)"
[ -f "$TMP/$SUB_TARBALL" ] || { echo "npm pack produced no CLI sub-package" >&2; exit 1; }
if ! tar -tzf "$TMP/$SUB_TARBALL" | sed 's|^package/||' | grep -qx "$SUB_BIN"; then
  echo "the sub-package does not carry $SUB_BIN" >&2
  exit 1
fi
mkdir -p "$TMP/sub"
tar -xzf "$TMP/$SUB_TARBALL" -C "$TMP/sub"
node -e '
const m = require(process.argv[1]);
if (JSON.stringify(m.os) !== "[\"win32\"]") { console.error("os must be [\"win32\"], got " + JSON.stringify(m.os)); process.exit(1); }
if (JSON.stringify(m.cpu) !== "[\"x64\"]") { console.error("cpu must be [\"x64\"], got " + JSON.stringify(m.cpu)); process.exit(1); }
' "$TMP/sub/package/package.json" || exit 1
CLI="$TMP/sub/package/$SUB_BIN"
[ -f "$CLI" ] || { echo "$SUB_BIN missing from the packed sub-package" >&2; exit 1; }
# PE magic: 4D 5A ("MZ"). A sub-package that ships anything else is the wrong build.
[ "$(od -An -tx1 -N2 "$CLI" | tr -d ' \n')" = "4d5a" ] || { echo "$SUB_BIN is not a PE binary" >&2; exit 1; }
echo "  ok  win32-x64 PE, os/cpu guarded"

say "ok"
