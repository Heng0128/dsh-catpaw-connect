import { execSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname } from "node:path";

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), "dsh-catpaw-pack-"));
try {
  // 1) pack
  // stdio "ignore": under the DSH Windows sandbox a piped child spawn dies
  // with EPERM, and nothing here needs npm's stdout — the tarball name is
  // read back from the (fresh) tmp directory instead of parsed from output.
  execSync(`npm pack --silent "${repo}"`, { cwd: tmp, timeout: 180000, stdio: "ignore" });
  const packed = readdirSync(tmp).filter((name) => name.endsWith(".tgz"));
  if (packed.length !== 1) throw new Error(`npm pack produced ${packed.length} tarballs in ${tmp}: ${packed.join(", ")}`);
  const tarball = packed[0];
  console.log("packed:", tarball);
  const tgz = join(tmp, tarball);
  if (!existsSync(tgz)) throw new Error("npm pack produced nothing");

  // 2) inspect the tarball
  // The one step that MUST capture a child's stdout (the listing itself is the
  // check): keep the pipe here, knowing that under the DSH Windows sandbox
  // this specific step is the one that can EPERM — run from a plain terminal
  // in that case.
  // `--force-local` is a GNU tar flag; Windows ships bsdtar (System32\tar.exe),
  // which rejects it outright. Try the plain form first and only fall back to
  // the GNU spelling, so the same script works on both tar flavours.
  const tarCandidates = process.platform === "win32"
    ? ["tar -tzf", "tar --force-local -tzf"]
    : ["tar -tzf"];
  let rawListing;
  const tarErrors = [];
  for (const tarCommand of tarCandidates) {
    try {
      rawListing = execSync(`${tarCommand} "${tgz}"`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      break;
    } catch (error) {
      tarErrors.push(`${tarCommand}: ${String(error?.message ?? error).split("\n")[0].slice(0, 120)}`);
    }
  }
  if (rawListing === undefined) {
    throw new Error("tar listing failed: " + tarErrors.join(" | "));
  }
  const listing = rawListing
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^package[\/\\]/, ""))
    .filter((line) => line.length > 0)
    .sort();
  if (process.env.DEBUGPACK) console.log("listing:", listing.join("\n"));
  const required = [
    "package.json", "index.js", "client.js", "stream-text.mjs", "login.mjs", "cordis.patch.yml",
    "lib/config.mjs", "lib/models.mjs", "lib/catalog.mjs", "lib/server.mjs", "lib/tool-protocol.mjs",
    "lib/prompt.mjs", "lib/adapter.mjs", "lib/adapter/failure.mjs", "lib/register-tools.mjs",
    "lib/conversation.mjs", "lib/panel-api.mjs", "lib/local-fast-path.mjs", "lib/settings-schema.mjs",
  ];
  for (const file of required) {
    if (!listing.includes(file)) throw new Error(`missing from the tarball: ${file}`);
    console.log("  ok  " + file);
  }
  const forbidden = [
    (line) => /\.test\.mjs$/.test(line),
    (line) => /^fixtures\//.test(line),
    (line) => /^examples\//.test(line),
    (line) => /^scripts\//.test(line),
    (line) => /(^|\/)auth\.json$/.test(line),
    (line) => /^\.tmp-probe\//.test(line) || /^\.tmp-sessions\//.test(line),
    // 方向 B：catpaw-cli 是 110 MB 的专有二进制，只走平台子包，主包不许再带。
    (line) => /^bin\//.test(line),
    (line) => /^packages\//.test(line),
  ];
  const leaks = listing.filter((line) => forbidden.some((check) => check(line)));
  if (leaks.length > 0) throw new Error("must not ship: " + leaks.join(" "));
  console.log("  ok  no tests, fixtures, examples, probes, credentials or bundled CLI");
  // 主包瘦身是这次拆分的唯一目的，钉住体积上限，防二进制被谁再塞回来。
  const tgzBytes = statSync(tgz).size;
  if (tgzBytes > 2 * 1024 * 1024) {
    throw new Error(`tarball is ${(tgzBytes / 1048576).toFixed(2)} MB — the 2 MB ceiling means the CLI crept back in`);
  }
  console.log(`  ok  tarball size ${(tgzBytes / 1024).toFixed(1)} KB`);
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  if (manifest.bin) throw new Error("package.json still declares a `bin` entry — it points at a file the package no longer ships");
  // 只维护 win32-x64 一个子包：多出别的平台条目说明范围又扩散了。
  const cliPins = Object.entries(manifest.optionalDependencies ?? {})
    .filter(([name]) => name.startsWith("@dsh-catpaw/cli-"));
  if (cliPins.length !== 1) {
    throw new Error(`exactly one CLI sub-package must be pinned, got ${cliPins.map(([name]) => name).join(", ") || "none"}`);
  }
  const [cliName, wanted] = cliPins[0];
  if (cliName !== "@dsh-catpaw/cli-win32-x64") {
    throw new Error(`this repository only maintains @dsh-catpaw/cli-win32-x64, got ${cliName}`);
  }
  if (wanted !== manifest.version) {
    throw new Error(`optionalDependencies must pin ${cliName} to ${manifest.version}, got ${wanted}`);
  }
  console.log(`  ok  manifest: no \`bin\`, ${cliName} pinned at ${wanted}`);

  // 3) install into a throwaway project and load it the way the harness does
  const app = join(tmp, "app");
  mkdirSync(app, { recursive: true });
  execSync("npm init -y", { cwd: app, encoding: "utf8", timeout: 120000, stdio: "ignore" });
  // Same sandbox reason as step 1: the install output is not used, so ignore.
  execSync(`npm install --no-audit --no-fund "${tgz}"`, { cwd: app, encoding: "utf8", timeout: 300000, stdio: "ignore" });
  // 子包还没发布到 registry，本机验证必须自己把它装进去：只有这样才是「装完即自带
  // Windows PE」，否则解析会退到妙手 App 里的同版本副本，子包这条链路等于没验。
  execSync(`npm pack --silent "${join(repo, "packages", "cli-win32-x64")}"`, {
    cwd: tmp, timeout: 300000, stdio: "ignore",
  });
  const subPacked = readdirSync(tmp).filter((name) => name.endsWith(".tgz") && name !== tarball);
  if (subPacked.length !== 1) throw new Error(`npm pack produced ${subPacked.length} CLI sub-package tarballs: ${subPacked.join(", ")}`);
  console.log("packed sub-package:", subPacked[0]);
  execSync(`npm install --no-audit --no-fund "${join(tmp, subPacked[0])}"`, {
    cwd: app, encoding: "utf8", timeout: 600000, stdio: "ignore",
  });
  const subBin = join(app, "node_modules", "@dsh-catpaw", "cli-win32-x64", "bin", "catpaw-cli.exe");
  if (!existsSync(subBin)) throw new Error("the CLI sub-package did not install its bin/catpaw-cli.exe");
  console.log(`  ok  sub-package payload ${(statSync(subBin).size / 1048576).toFixed(1)} MB, name kept through npm pack`);
  const mod = await import(pathToFileURL(join(app, "node_modules/dsh-catpaw/index.js")).href);
  const missing = ["apply", "inject", "name"].filter((key) => !(key in mod));
  if (missing.length) throw new Error("module is missing " + missing.join(", "));
  const helpers = ["parseToolCalls", "parseLongcatCalls", "parseDsmlCalls", "renderPrompt", "readSettings", "ConversationIndex", "planContinuity"];
  const absent = helpers.filter((key) => !(key in mod));
  if (absent.length) throw new Error("helpers missing: " + absent.join(", "));
  delete process.env.CATPAW_CLI;
  // win32-x64 上包内子包就是本机 PE，且在解析链里排在妙手 App 副本之前：
  // 实例化到子包路径才算这次拆分真的生效，落到 App 副本说明子包没被采用。
  const settings = mod.readSettings({});
  if (!settings.cliPath) throw new Error("no CLI resolved");
  console.log("  cli resolves to:", settings.cliPath);
  if (settings.cliPath !== subBin) {
    throw new Error(`the packaged sub-package must win the resolution, got ${settings.cliPath}`);
  }
  // index.js 不导出 classifyCliBinary，这里直接读魔数：MZ 就是 PE。
  const head = Buffer.alloc(2);
  const fd = openSync(settings.cliPath, "r");
  readSync(fd, head, 0, 2, 0);
  closeSync(fd);
  if (head.toString("latin1") !== "MZ") {
    throw new Error(`the resolved CLI must be a PE build, got magic ${head.toString("hex")}`);
  }
  console.log("  ok  resolved CLI is the packaged PE build");
  if (mod.name !== "dsh-catpaw") throw new Error("wrong name");
  const adapterExpect = [];
  const tools = [];
  const disposers = [];
  mod.apply(
    {
      llm: { registerAdapter: (providers, instance) => adapterExpect.push([providers, instance]) },
      tools: { register: (tool) => tools.push(tool) },
      effect: (factory) => disposers.push(factory()),
      get: () => undefined,
    },
    { authPath: "", hidePaidModels: false },
  );
  const adapter = adapterExpect[0]?.[1];
  const models = await adapter.listModels("catpaw");
  if (models.length !== 11) throw new Error(`expected 11 models, got ${models.length}`);
  const names = tools.map((tool) => tool.name).sort();
  const want = ["catpaw_auth_status", "catpaw_config", "catpaw_doctor", "catpaw_login"];
  if (JSON.stringify(names) !== JSON.stringify(want)) throw new Error("tool names: " + names.join(","));
  if (adapter.server.url !== null) throw new Error("the adapter must not start the CLI on load");
  console.log(`loaded: ${Object.keys(mod).length} exports, ${models.length} models, ${tools.length} tools`);
  for (const dispose of disposers) dispose?.();
  console.log("== package verification ok ==");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
