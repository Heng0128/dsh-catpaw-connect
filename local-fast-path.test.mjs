import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { apply } from "./index.js";
import { resolveLocalFastPath } from "./lib/local-fast-path.mjs";
import { makeNameResolver, aliasTool } from "./lib/tool-protocol.mjs";
import { callSignatureCounts, repeatedFromSigCounts } from "./lib/prompt.mjs";
import { ConversationIndex } from "./lib/conversation.mjs";
import { readSettings } from "./lib/config.mjs";

/**
 * 本地确定性快速通道的测试，宿主工具面使用**真实 DSH 形状**：
 *   read  → required string 键是 file_path（不是 path）
 *   glob  → pattern + 可选 path
 *   grep  → pattern + path
 *   list_dir 只在明确提供的用例里出现（真实构建默认没有它）
 *
 * 上半部分纯函数：参数键推导、别名/只读、glob 花括号与点路径、签名去重。
 * 下半部分 stream()：命中时 chunk 序列严格、参数键符合真实 schema、后端零调用。
 */

const FAKE_CLI =
  process.platform === "win32"
    ? fileURLToPath(new URL("./fixtures/fake-cli.cmd", import.meta.url))
    : fileURLToPath(new URL("./fixtures/fake-cli.mjs", import.meta.url));

function tool(name, properties = {}, required = []) {
  return { name, description: name, parameters: { type: "object", properties, required } };
}

/** 与 DSH 实际 schema 同形的最小真实工具集。 */
const REAL_TOOLS = [
  tool("read", { file_path: { type: "string" }, start_line: { type: "number" }, end_line: { type: "number" } }, ["file_path"]),
  tool("glob", { pattern: { type: "string" }, path: { type: "string" } }, ["pattern"]),
  tool("grep", { pattern: { type: "string" }, path: { type: "string" } }, ["pattern"]),
];

const LIST_DIR_TOOL = tool("list_dir", { path: { type: "string" } });

function harness({ tools = REAL_TOOLS, aliases = [], text = "", ...overrides } = {}) {
  const offeredToolNames = new Set(tools.map((entry) => entry.name));
  const aliasesMap = new Map(tools.map((entry) => [aliasTool(entry.name), entry.name]));
  const nameResolver = makeNameResolver(aliasesMap, new Map(aliases));
  return {
    options: {
      messages: [{ role: "user", content: [{ type: "text", text }] }],
      ...(overrides.purpose !== undefined ? { purpose: overrides.purpose } : {}),
    },
    offeredToolNames,
    nameResolver,
    tools,
    callSignatureCounts: new Map(),
    repeatedNow: [],
    enabled: overrides.enabled,
  };
}

// ------------------------------------------------------- 参数键与真实 schema

test("read 的参数键按真实工具 schema 推导为 file_path", () => {
  assert.deepEqual(
    resolveLocalFastPath(harness({ text: "读取 package.json" })),
    [{ name: "read", arguments: { file_path: "package.json" } }],
  );
  assert.deepEqual(
    resolveLocalFastPath(harness({ text: "read src/app.ts" })),
    [{ name: "read", arguments: { file_path: "src/app.ts" } }],
  );
  // 引号与句末标点被清洗，相对路径保持相对。
  assert.deepEqual(
    resolveLocalFastPath(harness({ text: '打开 "./lib/util.js"。' })),
    [{ name: "read", arguments: { file_path: "./lib/util.js" } }],
  );
});

test("schema 没有 file_path 时按偏好选真实存在的字符串键", () => {
  const pathTool = tool("reader", { path: { type: "string" } });
  assert.deepEqual(
    resolveLocalFastPath(harness({ tools: [pathTool], aliases: [["read_file", "reader"]], text: "read a.txt" })),
    [{ name: "reader", arguments: { path: "a.txt" } }],
  );

  const camelTool = tool("viewer", { targetFile: { type: "string" } });
  assert.deepEqual(
    resolveLocalFastPath(harness({ tools: [camelTool], aliases: [["read_file", "viewer"]], text: "read b.txt" })),
    [{ name: "viewer", arguments: { targetFile: "b.txt" } }],
  );
});

// ------------------------------------------------------------------ glob

test("glob：花括号模式保持完整且配平校验", () => {
  assert.deepEqual(
    resolveLocalFastPath(harness({ text: "查找 **/*.{ts,md}" })),
    [{ name: "glob", arguments: { pattern: "**/*.{ts,md}" } }],
  );
  assert.deepEqual(
    resolveLocalFastPath(harness({ text: "find files matching src/**/*.{js,mjs,cjs}" })),
    [{ name: "glob", arguments: { pattern: "src/**/*.{js,mjs,cjs}" } }],
  );
  // 花括号不配平：宁可回退，也不发残缺 pattern。
  assert.equal(resolveLocalFastPath(harness({ text: "查找 **/*.{ts,md" })), null);
  assert.equal(resolveLocalFastPath(harness({ text: "查找 src/**/*.{ts" })), null);
});

test("glob：Windows 盘符模式不被 URL 规则误杀", () => {
  const calls = resolveLocalFastPath(harness({ text: "查找 C:\\**\\*.ts" }));
  assert.deepEqual(calls, [{ name: "glob", arguments: { pattern: "C:\\**\\*.ts" } }]);
});

test("glob：独立目录进可选 path 参数", () => {
  const calls = resolveLocalFastPath(harness({ text: "搜索 **/*.md in docs" }));
  assert.deepEqual(calls, [{ name: "glob", arguments: { pattern: "**/*.md", path: "docs" } }]);
});

// ------------------------------------------------------------ 列目录与点路径

test("list_dir 仅在真实存在且 schema 兼容时可用", () => {
  const withList = harness({ tools: [...REAL_TOOLS, LIST_DIR_TOOL], text: "列出 src" });
  assert.deepEqual(resolveLocalFastPath(withList), [{ name: "list_dir", arguments: { path: "src" } }]);

  // 真实工具集（read/glob/grep）没有目录类工具：必须回退，不能降级成 glob。
  assert.equal(resolveLocalFastPath(harness({ text: "列出 src" })), null);
});

test("列目录：cwd 与无法解释的目标", () => {
  const base = harness({ tools: [...REAL_TOOLS, LIST_DIR_TOOL] });
  assert.deepEqual(resolveLocalFastPath({ ...base, options: { messages: [{ role: "user", content: [{ type: "text", text: "看看当前目录有哪些文件" }] }] } }), [
    { name: "list_dir", arguments: {} },
  ]);
  // 残余有非停用词但解释不成目录：回退，不静默按 cwd。
  assert.equal(resolveLocalFastPath({ ...base, options: { messages: [{ role: "user", content: [{ type: "text", text: "列出项目里的文件" }] }] } }), null);
  // 文件路径不能被当成目录。
  assert.equal(resolveLocalFastPath(harness({ tools: [...REAL_TOOLS, LIST_DIR_TOOL], text: "列出 src/app.ts" })), null);
});

test("点号路径不被尾点清洗吞掉", () => {
  const base = harness({ tools: [...REAL_TOOLS, LIST_DIR_TOOL] });
  for (const [text, expected] of [
    ["列出 .", "."],
    ["列出 ..", ".."],
    ["列出 src/..", "src/.."],
    ["列出 ../", "../"],
  ]) {
    const input = { ...base, options: { messages: [{ role: "user", content: [{ type: "text", text }] }] } };
    assert.deepEqual(resolveLocalFastPath(input), [{ name: "list_dir", arguments: { path: expected } }], text);
  }
});

// ------------------------------------------------- 只读闸、否定与分析文件名

test("别名逃逸到变异/Shell 工具被拒绝", () => {
  const bashOnly = harness({ tools: [tool("bash", { command: { type: "string" } })], aliases: [["read_file", "bash"]], text: "read package.json" });
  assert.equal(resolveLocalFastPath(bashOnly), null);

  const writer = harness({ tools: [tool("writer", { file_path: { type: "string" } })], aliases: [["read_file", "writer"]], text: "read package.json" });
  assert.equal(resolveLocalFastPath(writer), null);

  // 网络出口也不是「本地只读」：别名逃到 web_fetch 同样拒绝。
  const net = harness({ tools: [tool("web_fetch", { url: { type: "string" } })], aliases: [["read_file", "web_fetch"]], text: "read package.json" });
  assert.equal(resolveLocalFastPath(net), null);
});

test("变异词根黑名单覆盖 run/save/sh/upload/build 等常见逃逸名", () => {
  const names = [
    "run_cmd", "run_command", "terminal_run", "upsert_record", "truncate_file",
    "save_file", "upload_file", "download_file", "build_project", "install_dep",
    "rm_file", "mv_file", "chmod_x", "sh", "zsh", "fish", "powershell",
  ];
  for (const name of names) {
    const input = harness({ tools: [tool(name)], aliases: [["read_file", name]], text: "read package.json" });
    assert.equal(resolveLocalFastPath(input), null, `变异目标必须被拒：${name}`);
  }
});

test("schema 安检：危险键与非路径字符串键一律拒绝", () => {
  // 名字干净，但 schema 暴露命令参数。
  const commandLike = harness({
    tools: [tool("peek", { command: { type: "string" } }, ["command"])],
    aliases: [["read_file", "peek"]],
    text: "read package.json",
  });
  assert.equal(resolveLocalFastPath(commandLike), null);

  // 字符串键既非路径也不危险：不猜，回退模型。
  const weirdStrings = harness({
    tools: [tool("looker", { token: { type: "string" }, content: { type: "string" } }, ["token"])],
    aliases: [["read_file", "looker"]],
    text: "read package.json",
  });
  assert.equal(resolveLocalFastPath(weirdStrings), null);
});

test("$ref 与指向 properties 之外的 required 都回退模型", () => {
  const refTool = { name: "mystery_read", parameters: { $ref: "#/components/schemas/ReadArgs" } };
  const refInput = harness({ tools: [refTool], aliases: [["read_file", "mystery_read"]], text: "read package.json" });
  assert.equal(resolveLocalFastPath(refInput), null);

  const outsideRequired = harness({
    tools: [tool("odd_read", { file_path: { type: "string" } }, ["some_other_key"])],
    aliases: [["read_file", "odd_read"]],
    text: "read package.json",
  });
  assert.equal(resolveLocalFastPath(outsideRequired), null);
});

test("跨族守卫大小写不敏感", () => {
  const globNamed = tool("Glob", { pattern: { type: "string" }, path: { type: "string" } }, ["pattern"]);
  const input = harness({ tools: [globNamed], aliases: [["list_dir", "Glob"]], text: "列出 src" });
  assert.equal(resolveLocalFastPath(input), null, "别名指向 Glob 也算落到 glob 族");
});

test("ASCII 逗号多目标（列出 src,lib）固化为回退", () => {
  const input = harness({ tools: [...REAL_TOOLS, LIST_DIR_TOOL], text: "列出 src,lib" });
  assert.equal(resolveLocalFastPath(input), null);
});

test("否定变体与疑问一律不命中", () => {
  for (const text of [
    "不需要列出文件",
    "没必要读取 package.json",
    "避免搜索 *.ts",
    "avoid listing files",
    "skip reading package.json",
    "怎么列出文件",
  ]) {
    assert.equal(resolveLocalFastPath(harness({ text })), null, `不应命中：${text}`);
  }
});

test("分析/总结意图只在非文件名语境生效", () => {
  // 文件名里含 analysis/compare/说明：是读文件，不是分析动作。
  assert.deepEqual(
    resolveLocalFastPath(harness({ text: "读取 analysis.md" })),
    [{ name: "read", arguments: { file_path: "analysis.md" } }],
  );
  assert.deepEqual(
    resolveLocalFastPath(harness({ text: "读取 compare.py" })),
    [{ name: "read", arguments: { file_path: "compare.py" } }],
  );
  // 真正的“总结”动作仍应回退。
  assert.equal(resolveLocalFastPath(harness({ text: "总结 analysis.md" })), null);
});

// ------------------------------------------------------------------ 去重

/** 用生产 transcript 形状造历史：assistant tool-call 块 + 最后一条 user 文本。 */
function readHistory(path) {
  return [
    { role: "assistant", content: [{ type: "tool-call", id: "call-1", name: "read", arguments: JSON.stringify({ file_path: path }) }] },
    { role: "user", content: [{ type: "text", text: `读取 ${path}` }] },
  ];
}

test("去重：查表键与 prompt.callSignatureCounts 生产格式一致", () => {
  const LONG_PATH =
    "C:\\Users\\snowb\\Desktop\\work\\dsh-catpaw-main\\node_modules\\@meituan\\some-package\\dist\\deep\\package.json";

  // 前置自检：生产端确实为这个 >60 字符的绝对路径生成了签名条目。
  const longSig = callSignatureCounts(readHistory(LONG_PATH));
  assert.ok([...longSig.values()].some((entry) => entry.name === "read"), "真实历史应产生签名");

  const longInput = harness({ text: `读取 ${LONG_PATH}` });
  longInput.options.messages = readHistory(LONG_PATH);
  longInput.callSignatureCounts = longSig;
  assert.equal(resolveLocalFastPath(longInput), null, "长绝对路径第二次必须被生产格式去重");

  const shortInput = harness({ text: "读取 package.json" });
  shortInput.options.messages = readHistory("package.json");
  shortInput.callSignatureCounts = callSignatureCounts(shortInput.options.messages);
  assert.equal(resolveLocalFastPath(shortInput), null, "短参数同样命中生产签名");

  // repeatedNow 走真实 repeatedFromSigCounts 的裁剪 args 格式。
  const repeatCounts = callSignatureCounts(readHistory("src/app.ts"));
  const looped = harness({ text: "读取 src/app.ts" });
  looped.repeatedNow = repeatedFromSigCounts(repeatCounts, 1);
  assert.equal(resolveLocalFastPath(looped), null);

  // 不同的长绝对路径不应互相误伤（clip 后首尾不同 → 签名不同）。
  const otherLong = `D:\\other\\${"b".repeat(80)}\\tail.json`;
  const otherInput = harness({ text: `读取 ${otherLong}` });
  otherInput.callSignatureCounts = callSignatureCounts(readHistory(LONG_PATH));
  assert.deepEqual(resolveLocalFastPath(otherInput), [{ name: "read", arguments: { file_path: otherLong } }]);
});

// ------------------------------------------------------- 门控与设置解析

test("开关与请求形态门控", () => {
  assert.equal(resolveLocalFastPath(harness({ text: "读取 package.json", enabled: false })), null);
  assert.equal(resolveLocalFastPath(harness({ text: "读取 package.json", purpose: "title" })), null);

  const emptyUser = harness({ text: "" });
  assert.equal(resolveLocalFastPath(emptyUser), null);
  assert.equal(
    resolveLocalFastPath({
      ...harness({ text: "" }),
      options: { messages: [] },
    }),
    null,
    "最后一条不是 user 文本",
  );
  assert.equal(
    resolveLocalFastPath({
      ...harness({ text: "" }),
      options: { messages: [{ role: "user", content: [{ type: "image", attachment: {} }] }] },
    }),
    null,
    "含非文本块时保守不命中",
  );
});

test("设置解析：默认开、可关、环境变量强制关", () => {
  assert.equal(readSettings({}).localFastPath, true);
  assert.equal(readSettings({ localFastPath: false }).localFastPath, false);
  const previous = process.env.CATPAW_DISABLE_LOCAL_FAST_PATH;
  try {
    process.env.CATPAW_DISABLE_LOCAL_FAST_PATH = "1";
    assert.equal(readSettings({}).localFastPath, false);
    assert.equal(readSettings({ localFastPath: true }).localFastPath, false, "环境变量优先于配置");
  } finally {
    if (previous === undefined) delete process.env.CATPAW_DISABLE_LOCAL_FAST_PATH;
    else process.env.CATPAW_DISABLE_LOCAL_FAST_PATH = previous;
  }
});

// ------------------------------------------------------------- stream 级

function mountAdapter(t, overrides = {}) {
  let adapter = null;
  const tools = [];
  const disposers = [];
  const ctx = {
    llm: { registerAdapter: (_providers, instance) => (adapter = instance) },
    tools: { register: (tool) => tools.push(tool) },
    effect: (factory) => disposers.push(factory()),
    get: () => undefined,
  };
  apply(ctx, { cliPath: FAKE_CLI, authPath: "", debug: false, ...overrides });
  t.after(() => disposers.forEach((fn) => fn?.()));

  // acquire mock 掉（不 spawn）；request 记录次数并回一条最小 SSE，
  // 以便“开关关闭时必须真的走后端”这一半也能被验证。
  t.mock.method(adapter.server, "acquire", async () => {});
  let requestCalls = 0;
  t.mock.method(adapter.server, "request", async () => {
    requestCalls += 1;
    const events = [
      { type: "model_chunk", data: { content: "ok" } },
      { type: "turn_end", data: { turn: 1 } },
      { type: "agent_end", data: { reason: "completed" } },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify({ event })}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  });
  return { adapter, tools, requestCalls: () => requestCalls };
}

async function collect(adapter, text, tools) {
  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: "catpaw",
    model: "107",
    messages: [{ role: "user", content: [{ type: "text", text }] }],
    system: "",
    tools,
    sessionId: "fast-path-test-session",
  })) {
    chunks.push(chunk);
  }
  return chunks;
}

test("stream() 命中：真实 schema 的参数键 + 三条 chunk + finish，零后端调用", async (t) => {
  // 连续性契约：命中后只允许 forget 映射，绝不允许写 index.set。
  const originalForget = ConversationIndex.prototype.forget;
  const originalSet = ConversationIndex.prototype.set;
  let forgetCalls = 0;
  let setCalls = 0;
  t.mock.method(ConversationIndex.prototype, "forget", function (...args) {
    forgetCalls += 1;
    return originalForget.apply(this, args);
  });
  t.mock.method(ConversationIndex.prototype, "set", function (...args) {
    setCalls += 1;
    return originalSet.apply(this, args);
  });

  const { adapter, requestCalls } = mountAdapter(t);
  const chunks = await collect(adapter, "读取 package.json", REAL_TOOLS);

  assert.deepEqual(
    chunks.map((chunk) => chunk.type),
    ["block-start", "tool-call-delta", "block-end", "finish"],
  );
  assert.equal(chunks[0].blockType, "tool-call");
  assert.equal(chunks[1].name, "read");
  assert.deepEqual(JSON.parse(chunks[1].argumentsDelta), { file_path: "package.json" });
  assert.deepEqual(chunks[2].block, {
    type: "tool-call",
    id: chunks[1].id,
    name: "read",
    arguments: JSON.stringify({ file_path: "package.json" }),
  });
  assert.deepEqual(chunks[3].reason, { kind: "tool-calls" });
  assert.equal(requestCalls(), 0, "后端请求一次都不许发生");
  assert.ok(forgetCalls >= 1, "命中后应 forget 掉本地会话映射（漂移截断）");
  assert.equal(setCalls, 0, "命中后不得写 index.set（CLI 没见过这一轮）");

  const last = adapter.server.lastCall;
  assert.equal(last.outcome, "tool-calls");
  assert.match(last.detail, /reason=local-fast-path/);
  // 命中时跳过了渲染：doctor 详情里不应出现上下文标签。
  assert.doesNotMatch(last.detail, /上下文/);
});

test("stream() 开关关闭：不产出本地块，照常走后端", async (t) => {
  const { adapter, requestCalls } = mountAdapter(t, { localFastPath: false });
  const chunks = await collect(adapter, "读取 package.json", REAL_TOOLS);
  assert.equal(
    chunks.some((chunk) => chunk.type === "block-end" && chunk.block?.type === "tool-call"),
    false,
  );
  assert.equal(requestCalls(), 1);
  assert.doesNotMatch(adapter.server.lastCall?.detail ?? "", /reason=local-fast-path/);
});
