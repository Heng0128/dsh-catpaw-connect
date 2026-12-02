import assert from "node:assert/strict";
import test from "node:test";
import {
  TOOL_NAME_ALIASES,
  callSig,
  parseBracketCalls,
  parseDsmlCalls,
  parseLongcatCalls,
  parseToolCalls,
  resolveToolName,
  safeAlias,
} from "./lib/tool-protocol.mjs";
import {
  assembleTranscript,
  callSignatureCounts,
  clipText,
  compactSchema,
  isAnchorMessage,
  needsToolProtocolReminder,
  omittedBreakdown,
  repeatedCallHint,
  repeatedCallSignatures,
  repeatedFromSigCounts,
  renderBlocks,
  renderDeltaContent,
  renderMessage,
  renderPrompt,
  renderReminder,
  renderToolSection,
  stalledToolHint,
  stalledToolStreak,
  toolErrorHint,
  truncatedResultNote,
} from "./lib/prompt.mjs";
import { CONTINUATION_NOTE } from "./lib/conversation.mjs";
import { TOOL_CALL_CLOSE, TOOL_CALL_OPEN, extractCompletedCalls } from "./stream-text.mjs";

const aliases = new Map([
  ["dsh_bash", "bash"],
  ["dsh_read", "read"],
]);

test("the tool section advertises the dsh_ alias and a worked example", () => {
  const section = renderToolSection([
    { name: "bash", description: "Run a shell command.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  ]);
  assert.match(section, /- dsh_bash: Run a shell command\./);
  assert.match(section, /参数: \{command:string\}/);
  // 原生通道优先：示例是 XML invoke/parameter，不是自定义标记块
  assert.match(section, /<invoke name="dsh_bash">/);
  assert.match(section, /<parameter name="command">ls<\/parameter>/);
  assert.match(section, /自带的工具[\s\S]*全部被禁用/);
  assert.match(section, /dsh_ 前缀/);
});

test("an aliased call is mapped back to the real harness name", () => {
  const calls = parseToolCalls('[{"name":"dsh_bash","arguments":{"command":"ls"}}]', aliases);
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }]);
});

test("a call written with the plain harness name still works", () => {
  const calls = parseToolCalls('[{"name":"bash","arguments":{"command":"ls"}}]', aliases);
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }]);
});

test("an alias absent from this call's tool list is still stripped to its real name", () => {
  const calls = parseToolCalls('[{"name":"dsh_nope","arguments":{}}]', aliases);
  assert.deepEqual(calls, [{ name: "nope", arguments: {} }]);
});

test("a call for a tool this turn's list omits still resolves to the harness name", () => {
  // `aliases` only knows dsh_bash / dsh_read; the model nonetheless calls
  // dsh_grep (a habit from an earlier, wider tool set). It must land on "grep",
  // not the literal "dsh_grep" the host would reject as "Tool not found".
  const calls = parseToolCalls('[{"name":"dsh_grep","arguments":{"pattern":"x"}}]', aliases);
  assert.deepEqual(calls, [{ name: "grep", arguments: { pattern: "x" } }]);
});

test("calls survive a fenced block and a single object", () => {
  const fenced = parseToolCalls('```json\n[{"name":"dsh_read","arguments":{"file_path":"/tmp/a"}}]\n```', aliases);
  assert.deepEqual(fenced, [{ name: "read", arguments: { file_path: "/tmp/a" } }]);
  const single = parseToolCalls('{"name":"dsh_read","arguments":{"file_path":"/tmp/b"}}', aliases);
  assert.deepEqual(single, [{ name: "read", arguments: { file_path: "/tmp/b" } }]);
});

test("argument-bearing and argument-less entries both parse", () => {
  const calls = parseToolCalls(
    '[{"name":"dsh_bash","arguments":{"command":"cat /tmp/a.txt"}},{"name":"dsh_read","arguments":"{\\"file_path\\":\\"/tmp/b\\"}"}]',
    aliases,
  );
  assert.deepEqual(calls, [
    { name: "bash", arguments: { command: "cat /tmp/a.txt" } },
    { name: "read", arguments: { file_path: "/tmp/b" } },
  ]);
});

test("a truncated payload yields whatever complete calls it can", () => {
  const calls = parseToolCalls('[{"name":"dsh_bash","arguments":{"command":"ls"}},{"name":"dsh_re', aliases);
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }]);
});

test("garbage yields no calls instead of throwing", () => {
  assert.deepEqual(parseToolCalls("我做不到。", aliases), []);
  assert.deepEqual(parseToolCalls("", aliases), []);
});

test("a duplicated closing sequence after the array is dropped, calls still parse", () => {
  // observed in the wild: `...}] }]` — the model repeated the array's closing
  const payload =
    '[{"name":"dsh_bash","arguments":{"command":"ls"}},{"name":"dsh_read","arguments":{"file_path":"/a.js"}}] }]';
  const calls = parseToolCalls(payload, aliases);
  assert.deepEqual(calls, [
    { name: "bash", arguments: { command: "ls" } },
    { name: "read", arguments: { file_path: "/a.js" } },
  ]);
});

test("prose left after a balanced array is ignored", () => {
  const calls = parseToolCalls('[{"name":"dsh_read","arguments":{}}] 就是这样。', aliases);
  assert.deepEqual(calls, [{ name: "read", arguments: {} }]);
});

test("calls repeated three or more times get a stop-repeating notice", () => {
  const calls = Array.from({ length: 4 }, () => ({
    role: "assistant",
    content: [{ type: "tool-call", name: "read", arguments: JSON.stringify({ file_path: "/tmp/a.js" }) }],
  }));
  const prompt = renderPrompt({ system: "", tools: [TOOL], messages: calls }, settingsFor(120000));
  assert.match(prompt, /以下调用本会话已同名同参执行过多次/);
  assert.match(prompt, /dsh_read/);
  assert.match(prompt, /×4/);
  assert.match(prompt, /不要重复执行相同调用/);
});

test("two identical calls stay below the notice threshold", () => {
  const calls = Array.from({ length: 2 }, () => ({
    role: "assistant",
    content: [{ type: "tool-call", name: "read", arguments: JSON.stringify({ file_path: "/tmp/a.js" }) }],
  }));
  const prompt = renderPrompt({ system: "", tools: [TOOL], messages: calls }, settingsFor(120000));
  assert.doesNotMatch(prompt, /不要重复执行相同调用/);
});

test("repeatedCallSignatures counts same-name-same-args calls across the transcript", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    // object args, string args, and object args again: all normalize to one call
    { role: "assistant", content: [{ type: "tool-call", name: "read", arguments: { file_path: "/a.js" } }] },
    { role: "assistant", content: [{ type: "tool-call", name: "read", arguments: JSON.stringify({ file_path: "/a.js" }) }] },
    { role: "assistant", content: [{ type: "tool-call", name: "read", arguments: { file_path: "/a.js" } }] },
    { role: "assistant", content: [{ type: "tool-call", name: "bash", arguments: { command: "ls" } }] },
  ];
  assert.deepEqual(repeatedCallSignatures(messages), [
    { name: "read", args: JSON.stringify({ file_path: "/a.js" }), count: 3 },
  ]);
});

test("long tool output keeps both ends and stays inside the limit", () => {
  const text = `${"头".repeat(3000)}${"中".repeat(3000)}${"尾".repeat(3000)}`;
  const clipped = clipText(text, 4000);
  assert.ok(clipped.length <= 4000, `got ${clipped.length}`);
  assert.ok(clipped.startsWith("头头头"));
  assert.ok(clipped.endsWith("尾尾尾"));
  assert.match(clipped, /中间省略 \d+ 字符/);
});

test("short text passes through untouched", () => {
  assert.equal(clipText("abc", 10), "abc");
  assert.equal(clipText("abc", 0), "abc");
  assert.equal(clipText(undefined, 10), "");
});

test("LongCat's XML calls parse, including several blocks and aliases", () => {
  const text = [
    "<longcat_tool_call>bash",
    "<longcat_arg_key>command</longcat_arg_key>",
    "<longcat_arg_value>cat /tmp/a.txt</longcat_arg_value>",
    "</longcat_tool_call>",
    "<longcat_tool_call>dsh_read",
    "<longcat_arg_key>file_path</longcat_arg_key>",
    "<longcat_arg_value>/tmp/b.txt</longcat_arg_value>",
    "</longcat_tool_call>",
  ].join("\n");
  assert.deepEqual(parseLongcatCalls(text, new Map([["dsh_read", "read"]])), [
    { name: "bash", arguments: { command: "cat /tmp/a.txt" } },
    { name: "read", arguments: { file_path: "/tmp/b.txt" } },
  ]);
});

test("a named-tool variant and a nameless block are handled", () => {
  const text = [
    "<longcat_tool_call><longcat_tool_name>bash</longcat_tool_name>",
    "<longcat_arg_key>command</longcat_arg_key><longcat_arg_value>ls</longcat_arg_value>",
    "</longcat_tool_call>",
    "<longcat_tool_call></longcat_tool_call>",
  ].join("\n");
  assert.deepEqual(parseLongcatCalls(text), [{ name: "bash", arguments: { command: "ls" } }]);
});

test("DeepSeek's DSML markup parses, with aliases and several parameters", () => {
  const text = [
    "<\uFF5C\uFF5CDSML\uFF5C\uFF5C calls>",
    '<\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke name="dsh_bash">',
    '<\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter name="command" string="true">cat /tmp/x</\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter>',
    '<\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter name="description" string="true">读取</\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter>',
    "</\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke>",
    "</\uFF5C\uFF5CDSML\uFF5C\uFF5C calls>",
  ].join("\n");
  assert.deepEqual(parseDsmlCalls(text, new Map([["dsh_bash", "bash"]])), [
    { name: "bash", arguments: { command: "cat /tmp/x", description: "读取" } },
  ]);
});

test("DSML without a closing tag yields nothing instead of throwing", () => {
  assert.deepEqual(parseDsmlCalls("<\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke name=\"dsh_bash\">"), []);
});

const TOOL = {
  name: "bash",
  description: "Run a command.",
  parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};
const settingsFor = (maxPromptChars) => ({
  messageChars: 20000,
  toolResultChars: 4000,
  maxPromptChars,
  systemPrompt: "transcript",
});
const many = (count) =>
  Array.from({ length: count }, (_, i) => ({ role: "user", content: [{ type: "text", text: `第 ${i} 条：${"内容".repeat(60)}` }] }));

test("the prompt stays inside its budget even when it is tiny", () => {
  const prompt = renderPrompt(
    { system: "系统提示".repeat(2000), tools: [TOOL], messages: many(30) },
    settingsFor(3000),
  );
  assert.ok(prompt.length <= 3000, `prompt was ${prompt.length}`);
});

test("dropping history is announced instead of hidden", () => {
  const prompt = renderPrompt({ tools: [TOOL], messages: many(40) }, settingsFor(4000));
  assert.match(prompt, /<omitted messages="\d+">/);
});

test("the omission notice and the doctor telemetry are the same numbers", () => {
  const telemetry = {};
  const prompt = renderPrompt({ tools: [TOOL], messages: many(40) }, settingsFor(4000), { telemetry });
  const match = prompt.match(/<omitted messages="(\d+)">/);
  assert.ok(match, "a tight budget announces what it dropped");
  assert.equal(telemetry.omitted, Number(match[1]), "the sink carries the very count the notice printed");
  assert.equal(telemetry.budget, 4000);

  const quiet = {};
  const full = renderPrompt({ tools: [TOOL], messages: many(2) }, settingsFor(120000), { telemetry: quiet });
  assert.equal(quiet.omitted, 0);
  assert.doesNotMatch(full, /<omitted/);
});

test("the telemetry sink is byte-inert for both render paths", () => {
  const options = { system: "系统提示".repeat(500), tools: [TOOL], messages: many(30) };
  const settings = settingsFor(3000);
  const sink = {};
  assert.equal(renderPrompt(options, settings, { telemetry: sink }), renderPrompt(options, settings));
  assert.ok(sink.omitted > 0, "the tight-budget case actually omitted something");

  const deltaOptions = { tools: [TOOL], messages: many(10) };
  const deltaSink = {};
  const withSink = renderDeltaContent(deltaOptions, settingsFor(4000), { sentCount: 1 }, { catalogChanged: false, telemetry: deltaSink });
  const without = renderDeltaContent(deltaOptions, settingsFor(4000), { sentCount: 1 }, { catalogChanged: false });
  assert.equal(withSink, without, "the delta body is unchanged by the sink");
  assert.equal(deltaSink.budget, 4000);
});

test("omittedBreakdown names only the kinds that were dropped", () => {
  assert.equal(omittedBreakdown({ omitted: 0, clipped: 0, kinds: {} }), "");
  assert.equal(
    omittedBreakdown({ omitted: 3, clipped: 0, kinds: { user: 1, tool: 2 } }),
    "用户消息 1、工具结果 2",
  );
});

test("a transcript that fits is left alone", () => {
  const messages = many(2);
  const prompt = renderPrompt({ tools: [TOOL], messages }, settingsFor(120000));
  assert.doesNotMatch(prompt, /omitted messages/);
  assert.match(prompt, /第 0 条/);
  assert.match(prompt, /第 1 条/);
});

test("the tool protocol is restated even when the budget is tight", () => {
  const prompt = renderPrompt({ tools: [TOOL], messages: many(30) }, settingsFor(2500));
  assert.match(prompt, /<tool_protocol>/);
  assert.match(prompt, /dsh_bash/);
});

test("a big tool catalogue plus a tight budget fits, cut by WHOLE tools (no half-printed schema)", () => {
  const fakeTools = Array.from({ length: 60 }, (_, i) => ({
    name: `tool${i}`,
    description: `第 ${i} 个工具，用于占位并撑大工具列表。`,
    parameters: { type: "object", properties: { arg: { type: "string" } }, required: ["arg"] },
  }));
  const prompt = renderPrompt(
    { system: "系统提示".repeat(800), tools: fakeTools, messages: many(40) },
    settingsFor(6000),
  );
  assert.ok(prompt.length <= 6000, `prompt was ${prompt.length}`);
  // Root cause 2: the catalogue is fitted by whole tools and says how many it
  // could not list, instead of being sliced through a `参数:` line.
  assert.match(prompt, /本表因预算只列出 \d+ 个工具；另有 \d+ 个工具未列出/);
  assert.match(prompt, /<\/tools>/, "the closer must survive, or the protocol block is left open");
  // Every tool line that IS shown carries its whole schema line: 60 tools with
  // 1-char index take at most 3, so a schema line can never end mid-value.
  for (const line of prompt.split("\n")) {
    if (!line.startsWith("  参数: ")) continue;
    const schema = line.slice("  参数: ".length);
    assert.ok(schema.endsWith("}"), `a schema line was cut mid-way: ${JSON.stringify(line)}`);
  }
});

test("an omitted-transcript notice always survives whole, even in the tightest corner", () => {
  // A big tool catalogue + a small budget lets the prefix (system + tools) nearly
  // eat the budget. The old last-resort clip sliced the notice down to nothing in
  // that corner (a silently-dropped transcript). Now a floor is reserved for the
  // notice, so when anything is dropped the notice is whole AND the total still
  // respects the (floored) budget.
  const fakeTools = Array.from({ length: 100 }, (_, i) => ({
    name: `tool${i}`,
    description: `第 ${i} 个工具，用于占位并撑大工具列表。`,
    parameters: { type: "object", properties: { arg: { type: "string" } }, required: ["arg"] },
  }));
  const prompt = renderPrompt(
    { system: "系统提示".repeat(500), tools: fakeTools, messages: many(20) },
    settingsFor(1000), // the budget floors to 2000
  );
  assert.ok(prompt.length <= 2000, `prompt was ${prompt.length}`);
  assert.match(prompt, /<omitted messages="\d+">/);
  assert.match(prompt, /<\/omitted>/, "the notice must not be sliced open-ended in a tight corner");
});

test("a system message is a prefix section, so a tight budget never drops it", () => {
  // The host builds loop requests with the system prompt in `messages[0]` and
  // leaves `options.system` empty. Treating it as transcript text made it the
  // first casualty of the budget (keep() drops from the tail).
  const rules = "规则甲：只读。规则乙：改前先备份。";
  const messages = [{ role: "system", content: [{ type: "text", text: rules }] }, ...many(40)];
  const prompt = renderPrompt({ messages }, settingsFor(2500));

  assert.match(
    prompt,
    /<system>\n[\s\S]*规则乙：改前先备份。[\s\S]*<\/system>/,
    "the system text opens the prompt as its own section",
  );
  assert.equal(prompt.split("规则乙：改前先备份。").length - 1, 1, "stated once, not copied into the transcript");
  assert.match(prompt, /<omitted messages="\d+">/, "the transcript is what gets dropped, not the rules");
  assert.ok(prompt.length <= 2500, `prompt was ${prompt.length}`);
});

test("the first non-system message is anchored: a tight budget drops history, not the goal", () => {
  // Long-task failure mode: keep() filled from the tail, so the OLDEST message
  // — the one carrying the task objective and the standing constraints — was the
  // first thing to go, while the UI still reported context to spare.
  const messages = [{ role: "system", content: [{ type: "text", text: "规则甲：只读。" }] }, ...many(40)];
  const prompt = renderPrompt({ messages }, settingsFor(2500));
  assert.match(prompt, /第 0 条/, "the objective message must survive the fill");
  assert.match(prompt, /<omitted messages="\d+">/, "and the omitted history is still announced");
  assert.ok(
    prompt.indexOf("第 0 条") < prompt.indexOf("第 39 条"),
    "the anchor keeps its place before the recent tail",
  );
});

test("an anchor larger than the whole transcript room is clipped, never dropped", () => {
  const goal = { role: "user", content: [{ type: "text", text: `目标锚点：${"甲".repeat(5000)}` }] };
  const prompt = renderPrompt({ messages: [goal] }, settingsFor(2000));
  assert.match(prompt, /目标锚点/, "the head of the objective survives");
  assert.match(prompt, /中间省略 \d+ 字符/, "and the cut is declared instead of silent");
  assert.ok(prompt.length <= 2000, `prompt was ${prompt.length}`);
});

test("an anchor outranks the omitted history it sits beside", () => {
  const fakeTools = Array.from({ length: 25 }, (_, i) => ({
    name: `tool${i}`,
    description: `第 ${i} 个工具，用于占位并撑大工具列表。`,
    parameters: { type: "object", properties: { arg: { type: "string" } }, required: ["arg"] },
  }));
  const prompt = renderPrompt({ tools: fakeTools, messages: many(40) }, settingsFor(4000));
  assert.match(prompt, /第 0 条/, "the goal survives beside the notice that replaces the history");
  assert.match(prompt, /<\/omitted>/);
  assert.ok(prompt.length <= 4000, `prompt was ${prompt.length}`);
});

// ---------------------------------------------------------------------------
// P0-1 early-context anchoring: the transcript budget keeps anchors and the
// newest instruction, clips boundary pieces instead of dropping them whole,
// and announces what was lost. `assembleTranscript` is the one policy shared
// by renderPrompt and renderDeltaContent.
// ---------------------------------------------------------------------------

test("P0-1: isAnchorMessage marks the first user, system, and plan/todo traffic", () => {
  const names = new Map([["c1", "dsh_todo_write"], ["c2", "read"]]);
  assert.equal(isAnchorMessage({ role: "user", content: "随便一句" }, names, true), true);
  assert.equal(isAnchorMessage({ role: "user", content: "随便一句" }, names, false), false);
  assert.equal(isAnchorMessage({ role: "system", content: "规则" }, names), true);
  assert.equal(
    isAnchorMessage({ role: "assistant", content: [{ type: "tool-call", name: "todo_write", arguments: {} }] }, names),
    true,
  );
  assert.equal(
    isAnchorMessage({ role: "assistant", content: [{ type: "text", text: "<todo>第一步</todo>" }] }, names),
    true,
  );
  assert.equal(isAnchorMessage({ role: "tool", toolCallId: "c1", content: "已更新" }, names), true);
  assert.equal(isAnchorMessage({ role: "tool", toolCallId: "c2", content: "文件内容" }, names), false);
});

test("P0-1: a passing prose mention of <plan>/todo_write is not an anchor", () => {
  const names = new Map([["c1", "read"]]);
  assert.equal(
    isAnchorMessage({ role: "user", content: [{ type: "text", text: "看看 <plan> 标签怎么用，先读文档" }] }, names),
    false,
  );
  assert.equal(
    isAnchorMessage({ role: "assistant", content: [{ type: "text", text: "我用 todo_write 更新一下待办" }] }, names),
    false,
  );
  assert.equal(
    isAnchorMessage({ role: "tool", toolCallId: "c1", content: [{ type: "text", text: "结果里出现了 <goal> 字样" }] }, names),
    false,
  );
});

test("P0-1: a paired plan block and a plan heading stay anchors", () => {
  const names = new Map();
  assert.equal(
    isAnchorMessage({ role: "user", content: [{ type: "text", text: "任务分解：\n<todo>甲</todo>\n继续" }] }, names),
    true,
  );
  assert.equal(
    isAnchorMessage({ role: "user", content: [{ type: "text", text: "目标：把锚定做完\n正文" }] }, names),
    true,
  );
  assert.equal(
    isAnchorMessage({ role: "user", content: "<plan>\n第一步" }, names),
    true,
  );
});

test("P0-1: assembleTranscript leaves a fitting list byte-identical", () => {
  const pieces = [
    { text: "<user>\n甲\n</user>", kind: "user", anchor: true },
    { text: "<user>\n乙\n</user>", kind: "user", anchor: false },
  ];
  const out = assembleTranscript(pieces, 100);
  assert.equal(out.text, `${pieces[0].text}\n\n${pieces[1].text}`);
  assert.equal(out.omitted, 0);
  assert.equal(out.clipped, 0);
});

test("P0-1: assembleTranscript keeps the anchor and newest piece, clips the boundary", () => {
  const pieces = [{ text: "目标：锚定", kind: "user", anchor: true }];
  for (let i = 0; i < 12; i += 1) {
    pieces.push({ text: `填充 ${i}：${"字".repeat(160)}`, kind: "user", anchor: false });
  }
  const out = assembleTranscript(pieces, 900);
  assert.match(out.text, /目标：锚定/);
  assert.match(out.text, /填充 11/, "the newest piece stays");
  assert.ok(out.omitted > 0, "middle history is dropped");
  assert.ok(out.clipped >= 1, "the piece straddling the room is clipped");
  assert.match(
    out.text,
    /<omitted messages="\d+">更早的内容（用户消息 \d+ 条）因长度上限被省略；另有 \d+ 条被裁剪保留首尾。<\/omitted>/,
  );
  assert.ok(out.text.indexOf("目标：锚定") < out.text.indexOf("填充 11"), "stable message order");
  assert.ok(out.text.length <= 900, `area was ${out.text.length}`);
});

test("P0-1: an oversized piece alone is clipped and declared inline, not dropped", () => {
  const big = `${"头".repeat(600)}${"中".repeat(1200)}${"尾".repeat(600)}`;
  const out = assembleTranscript([{ text: big, kind: "tool", anchor: false }], 500);
  assert.match(out.text, /^头头头/);
  assert.match(out.text, /尾尾尾$/);
  assert.match(out.text, /中间省略 \d+ 字符/);
  assert.doesNotMatch(out.text, /中中中/);
  assert.equal(out.omitted, 0);
  assert.equal(out.clipped, 1);
  assert.doesNotMatch(out.text, /<omitted/, "a pure clip needs no omission wrapper");
});

test("P0-1: the prompt keeps the opening goal and clips the middle overflow", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "总目标：先审计再改动。" }] }];
  for (let i = 0; i < 18; i += 1) {
    messages.push({ role: "user", content: [{ type: "text", text: `第 ${i} 轮：${"内".repeat(140)}` }] });
  }
  const prompt = renderPrompt({ messages }, settingsFor(2400));
  assert.match(prompt, /总目标：先审计再改动。/);
  assert.match(prompt, /第 17 轮/, "the newest turn survives");
  assert.match(prompt, /<omitted messages="\d+">/);
  assert.ok(prompt.indexOf("总目标") < prompt.indexOf("第 17 轮"), "stable order");
  assert.ok(prompt.length <= 2400, `prompt was ${prompt.length}`);
});

test("P0-1: a plan block and its todo_write result are anchors that outrank filler", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "任务：落地早期锚定。" }] }];
  for (let i = 0; i < 8; i += 1) {
    messages.push({ role: "user", content: [{ type: "text", text: `前置 ${i}：${"甲".repeat(180)}` }] });
  }
  messages.push({
    role: "assistant",
    content: [
      { type: "tool-call", id: "t1", name: "dsh_todo_write", arguments: { todos: [{ content: "实现锚定", status: "in_progress" }] } },
    ],
  });
  messages.push({ role: "tool", toolCallId: "t1", content: [{ type: "text", text: "待办已更新" }] });
  for (let i = 0; i < 8; i += 1) {
    messages.push({ role: "user", content: [{ type: "text", text: `收尾 ${i}：${"乙".repeat(180)}` }] });
  }
  const prompt = renderPrompt({ tools: [TOOL], messages }, settingsFor(2800));
  assert.match(prompt, /任务：落地早期锚定。/);
  assert.match(prompt, /实现锚定/);
  assert.match(prompt, /待办已更新/);
  assert.match(prompt, /<omitted messages="\d+">/);
  assert.ok(prompt.length <= 2800, `prompt was ${prompt.length}`);
});

test("P0-1: the omission notice names the dropped categories and the clipped count", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "目标：分类统计。" }] }];
  for (let i = 0; i < 8; i += 1) {
    messages.push({ role: "user", content: [{ type: "text", text: `用户 ${i}：${"丙".repeat(160)}` }] });
    messages.push({ role: "tool", toolCallId: `c${i}`, content: [{ type: "text", text: `结果 ${i}：${"丁".repeat(220)}` }] });
  }
  const prompt = renderPrompt({ tools: [TOOL], messages }, settingsFor(2600));
  assert.match(
    prompt,
    /更早的内容（用户消息 \d+ 条、工具结果 \d+ 条）因长度上限被省略；另有 \d+ 条被裁剪保留首尾。/,
  );
  assert.ok(prompt.length <= 2600, `prompt was ${prompt.length}`);
});

test("P0-1: a delta applies the same policy to its suffix", () => {
  const big = `${"头".repeat(1200)}${"中".repeat(2000)}${"尾".repeat(1200)}`;
  const options = {
    tools: [TOOL],
    messages: [
      { role: "user", content: [{ type: "text", text: "上一轮：略。" }] },
      { role: "user", content: [{ type: "text", text: "新一轮指令：继续完成。" }] },
      { role: "tool", toolCallId: "d1", content: [{ type: "text", text: big }] },
    ],
  };
  const delta = renderDeltaContent(options, settingsFor(2000), { sentCount: 1 }, { catalogChanged: false });
  assert.match(delta, /新一轮指令：继续完成。/, "the newest instruction survives");
  assert.match(delta, /头头头/);
  assert.match(delta, /尾尾尾/);
  assert.match(delta, /中间省略 \d+ 字符/);
  assert.ok(delta.length <= 2000, `delta was ${delta.length}`);
});

test("P0-1: a delta without a configured budget falls back to the documented default", () => {
  // A caller may hand over settings that never set `maxPromptChars` (the
  // continuity tests build their own settings object): the delta must use the
  // documented 120000 default instead of reading NaN as "no room at all".
  const noBudget = { ...settingsFor(2000) };
  delete noBudget.maxPromptChars;
  const options = {
    tools: [TOOL],
    messages: [
      { role: "user", content: [{ type: "text", text: "上一轮：略。" }] },
      { role: "tool", toolCallId: "d1", content: [{ type: "text", text: "工具结果：在。" }] },
      { role: "user", content: [{ type: "text", text: "新一轮指令：继续。" }] },
    ],
  };
  const delta = renderDeltaContent(options, noBudget, { sentCount: 1 }, { catalogChanged: false });
  assert.ok(delta.includes("工具结果：在。"), "the tool result survives");
  assert.ok(
    delta.indexOf("工具结果：在。") < delta.indexOf("新一轮指令：继续。"),
    "the original order is preserved",
  );
});

test("options.system and a system message are both carried into the prefix", () => {
  const prompt = renderPrompt(
    {
      system: "字段里的规则",
      messages: [
        { role: "system", content: "消息里的规则" },
        { role: "user", content: [{ type: "text", text: "你好" }] },
      ],
    },
    settingsFor(120000),
  );
  assert.match(prompt, /<system>\n字段里的规则\n\n消息里的规则\n<\/system>/);
  assert.equal(prompt.split("消息里的规则").length - 1, 1, "the message form is not repeated below the prefix");
});

test("the transcript itself never renders a system message", () => {
  const prompt = renderPrompt(
    {
      messages: [
        { role: "system", content: "只有前缀才有的一段话" },
        { role: "user", content: [{ type: "text", text: "你好" }] },
      ],
    },
    settingsFor(120000),
  );
  const [, afterSystem] = prompt.split("</system>");
  assert.ok(afterSystem, "the prefix section exists");
  assert.doesNotMatch(afterSystem, /只有前缀才有的一段话/);
});

test("an empty conversation still renders something usable", () => {
  assert.equal(renderPrompt({ messages: [] }, settingsFor(120000)), "（空对话）");
});

test("a tool call whose arguments arrived as an object is still readable", async () => {
  const { renderMessage } = await import("./lib/prompt.mjs");
  const rendered = renderMessage(
    { role: "assistant", content: [{ type: "tool-call", name: "bash", arguments: { command: "ls" } }] },
    { messageChars: 20000, toolResultChars: 4000 },
  );
  // the transcript now shows the protocol itself, not a look-alike
  assert.match(rendered, /<<<catpaw_tool_call>>>\[\{"name":"dsh_bash","arguments":\{"command":"ls"\}\}\]<<<end_catpaw_tool_call>>>/);
  assert.doesNotMatch(rendered, /object Object/);
});

test("assistant prose is scrubbed of protocol fragments; tool results are not", async () => {
  const { renderMessage } = await import("./lib/prompt.mjs");
  const limits = { messageChars: 20000, toolResultChars: 4000 };
  const dirty = "先看这里。\n<<<catpaw_tool_call>>\n<<<end_catpaw_tool_call>>>\n然后继续。";
  const assistant = renderMessage({ role: "assistant", content: [{ type: "text", text: dirty }] }, limits);
  assert.doesNotMatch(assistant, /<<<|>>>/, "fragments never reach the next prompt as examples");
  assert.match(assistant, /先看这里/);
  assert.match(assistant, /然后继续/);

  // Tool results may legitimately quote the protocol (a file that contains it),
  // so they keep their bytes.
  const quoted = renderMessage(
    { role: "tool", toolCallId: "c-1", content: [{ type: "text", text: `读到 <<<catpaw_tool_call>>> 字样` }] },
    limits,
  );
  assert.match(quoted, /<<<catpaw_tool_call>>>/);
});

test("a tool result keeps its error flag and its call id", async () => {
  const { renderMessage } = await import("./lib/prompt.mjs");
  const rendered = renderMessage(
    { role: "tool", toolCallId: "call-1", isError: true, content: [{ type: "text", text: "boom" }] },
    { messageChars: 20000, toolResultChars: 4000 },
  );
  assert.match(rendered, /^<tool_result call_id="call-1" error="true">/);
  assert.match(rendered, /boom/);
});

test("a clipped tool result gets an actionable re-read note; a fitting one does not", () => {
  const limits = { messageChars: 20000, toolResultChars: 4000 };
  const long = renderMessage(
    { role: "tool", toolCallId: "c-1", content: [{ type: "text", text: "Z".repeat(12000) }] },
    limits,
  );
  assert.match(long, /中间省略 \d+ 字符/);
  assert.match(long, /dsh_read/);
  assert.match(long, /offset/);
  const short = renderMessage(
    { role: "tool", toolCallId: "c-1", content: [{ type: "text", text: "ok" }] },
    limits,
  );
  assert.doesNotMatch(short, /截断|dsh_read offset/);
});

test("attachments and unknown blocks render as placeholders, not crashes", async () => {
  const { renderMessage } = await import("./lib/prompt.mjs");
  const rendered = renderMessage(
    {
      role: "user",
      content: [
        { type: "image", attachment: { name: "shot.png" } },
        { type: "file", attachment: { name: "report.pdf" } },
        { type: "mystery" },
      ],
    },
    { messageChars: 20000, toolResultChars: 4000 },
  );
  assert.match(rendered, /\[image: shot\.png\]/);
  assert.match(rendered, /\[file: report\.pdf\]/);
});

/**
 * Replays the bridge's live → end tool-call flow on one marker body and returns
 * the calls emitted live plus the ones the end pass adds. No spawn: this is
 * the exact dedup the adapter relies on, checked where a regression would
 * otherwise only show up (as doubled tool blocks) on the POSIX CI.
 */
function replayLiveAndEnd(body, aliases) {
  const liveSig = new Set();
  let toolCursor = 0;
  const live = [];
  for (let i = 7; i < body.length; i += 7) {
    const upTo = body.slice(0, i);
    const { calls, nextCursor } = extractCompletedCalls(upTo, toolCursor);
    toolCursor = nextCursor;
    for (const item of calls) {
      for (const call of parseToolCalls(item.raw, aliases)) {
        const sig = callSig(call);
        if (liveSig.has(sig)) continue;
        liveSig.add(sig);
        live.push(call);
      }
    }
  }
  const allCalls = parseToolCalls(body, aliases);
  const atEnd = allCalls.filter((call) => !liveSig.has(callSig(call)));
  return { live, atEnd, allCalls };
}

test("the live + end tool-call passes never emit a call twice", () => {
  const body =
    '[{"name":"dsh_read","arguments":{"file_path":"/a.js"}},{"name":"dsh_bash","arguments":{"command":"ls"}}]';
  const { live, atEnd, allCalls } = replayLiveAndEnd(body, aliases);
  assert.equal(allCalls.length, 2);
  // Every call is shown exactly once across the two passes, and a call the live
  // pass revealed is not repeated by the end pass.
  assert.equal(live.length + atEnd.length, 2, "every call is shown exactly once across both passes");
  const shownSig = new Set([...live, ...atEnd].map((call) => callSig(call)));
  assert.equal(shownSig.size, 2, "the live and end passes never show the same call");
  assert.deepEqual(
    [...shownSig].map((sig) => sig.slice(0, sig.indexOf("\u0000"))).sort(),
    ["bash", "read"],
  );
});

test("a truncated final object is completed by the end pass, not dropped", () => {
  // the last call is cut off mid-object, so the live pass can only reveal the first
  const body = '[{"name":"dsh_bash","arguments":{"command":"ls"}},{"name":"dsh_read","arguments":{"file_pat';
  const { live, atEnd, allCalls } = replayLiveAndEnd(body, aliases);
  assert.equal(live.length, 1, "only the balanced first call is revealed live");
  assert.equal(live[0].name, "bash");
  // the end pass recovers what the live pass could not, with no overlap
  assert.equal(atEnd.length, allCalls.length - live.length, "recovered calls do not repeat live ones");
});

// The tool that keeps failing in the field: the host wants `todos` items with
// `content`/`status`, and a flat schema view (`{todos:array}`) left the item
// shape to the model's training priors — which is how `subject`/`activeForm`
// items got invented and rejected.
const NESTED = {
  name: "todo_write",
  description: "Track a task list.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["todos"],
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["content", "status"],
          properties: {
            content: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
        },
      },
    },
  },
};

// A flat-schema tool: no array-of-objects parameter, so an invented key cannot
// be paired against a known item shape — the hint falls back to the generic line.
const FLAT_TOOL = {
  name: "search",
  description: "A flat-schema tool with no array-of-objects parameter.",
  parameters: {
    type: "object",
    properties: { pattern: { type: "string" } },
    required: ["pattern"],
  },
};

test("the item shape of an array parameter is rendered, not lost", () => {
  const section = renderToolSection([NESTED]);
  assert.match(section, /dsh_todo_write/);
  assert.match(section, /todos:array<\{content:string,status:string\[pending\|in_progress\|completed\]}†\>/);
  assert.match(section, /不要发明 schema 里没有的属性/);
});

test("flat schemas keep their old one-line shape", () => {
  assert.equal(
    compactSchema({ type: "object", properties: { command: { type: "string" } }, required: ["command"] }),
    "{command:string}",
  );
  assert.equal(
    compactSchema({ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } }),
    "{a?:string,b?:number}",
  );
  assert.equal(
    compactSchema({ type: "object", properties: { files: { type: "array", items: { type: "string" } } }, required: ["files"] }),
    "{files:array<string>}",
  );
});

// Real host schemas reach the prompt through `defineTool`'s DSL projection, and
// that projection uses constructs the flat renderer used to drop: nullable slots
// are `oneOf: [{...}, {type:'null'}]` (dsh-tool-str-replace-editor), a fixed value
// is `const` (dsh-tool-* output kinds), and a key-free map is a bare object node
// with `additionalProperties: true` (dsh-tool-workflow's `args`).
test("nullable oneOf branches keep both halves instead of collapsing to `oneof`", () => {
  const schema = {
    type: "object",
    required: ["command", "path"],
    properties: {
      command: { type: "string", enum: ["view", "create", "str_replace", "insert"] },
      path: { type: "string" },
      file_text: { oneOf: [{ type: "string" }, { type: "null" }] },
      view_range: { oneOf: [{ type: "array", items: { type: "integer" } }, { type: "null" }] },
    },
  };
  const rendered = compactSchema(schema);
  assert.equal(
    rendered,
    "{command:string[view|create|str_replace|insert],path:string,"
      + "file_text?:string|null,view_range?:array<integer>|null}",
  );
  assert.ok(!rendered.includes("oneof"), "the opaque `oneof` token is gone");
});

test("a type array renders as a union, not as `string,null`", () => {
  assert.equal(compactSchema({ type: "object", properties: { note: { type: ["string", "null"] } } }), "{note?:string|null}");
});

test("a `const` parameter keeps its single allowed value", () => {
  assert.equal(
    compactSchema({ type: "object", properties: { kind: { type: "string", const: "background" } } }),
    "{kind?:string=background}",
  );
});

test("an open object with no listed properties renders as `object`, not `{}`", () => {
  assert.equal(
    compactSchema({ type: "object", properties: { args: { type: "object", additionalProperties: true } } }),
    "{args?:object}",
  );
});

test("a tool with no parameters renders `{}` so the model writes an empty object", () => {
  assert.equal(compactSchema({}), "{}");
  assert.equal(compactSchema({ type: "object", properties: {} }), "{}");
  assert.equal(compactSchema({ type: "object", properties: {}, additionalProperties: false }), "{}");
  assert.equal(compactSchema(undefined), "{}");
});

test("the author-side `type: 'json'` node renders as `any`", () => {
  assert.equal(compactSchema({ type: "object", properties: { payload: { type: "json" } } }), "{payload?:any}");
});

test("the tools section explains the union / const / object / {} notations it prints", () => {
  const section = renderToolSection([NESTED]);
  assert.match(section, /`a\|b` 表示二者之一/);
  assert.match(section, /`string=值` 表示该参数只能写这个固定值/);
  assert.match(section, /单独的 `object` 表示键名自由的 JSON 对象/);
});

// The depth guard: layer 4 (depth 3) keeps its own keys, but its children
// flatten to type names, a layer-4 array loses its item shape, and the †
// strict marker must survive the cap.
const DEEP_SCHEMA = {
  type: "object",
  properties: {
    l2: {
      type: "object",
      properties: {
        l3: {
          type: "object",
          properties: {
            l4: {
              type: "object",
              additionalProperties: false,
              required: ["leaf"],
              properties: {
                leaf: { type: "string" },
                deep: { type: "object", properties: { note: { type: "string" } } },
              },
            },
            rows: {
              type: "array",
              items: { type: "object", properties: { cell: { type: "string" } } },
            },
          },
        },
      },
    },
  },
};

test("compactSchema flattens layer 4 to type names and keeps the † marker", () => {
  const rendered = compactSchema(DEEP_SCHEMA);
  // layers 1-3 expand fully; at layer 4 (depth 3) the object keeps its keys
  // but the children are bare type names, and the array drops the item shape
  assert.equal(rendered, "{l2?:{l3?:{l4?:{leaf:string,deep?:object}†,rows?:array}}}");
  assert.ok(!rendered.includes("note"), "nothing at or below layer 5 leaks in");
  assert.ok(!/array</.test(rendered), "the layer-4 array drops its element shape");
  assert.ok(rendered.includes("}†"), "the strict marker is not lost to the depth cap");
});

const richAliases = new Map([
  ["dsh_read", "read"],
  ["dsh_write", "write"],
  ["dsh_edit", "edit"],
  ["dsh_todo_write", "todo_write"],
  ["dsh_glob", "glob"],
  ["dsh_bash", "bash"],
]);

test("a training-time tool name lands on the real one when the host offers it", () => {
  assert.equal(resolveToolName("read_file", richAliases), "read");
  assert.equal(resolveToolName("dsh_read_file", richAliases), "read");
  assert.equal(resolveToolName("TodoWrite", richAliases), "todo_write");
  assert.equal(resolveToolName("update_plan", richAliases), "todo_write");
  assert.equal(resolveToolName("dsh_read", richAliases), "read", "the plain alias path still works");
});

test("a name remap only fires when the target exists this turn", () => {
  const narrow = new Map([["dsh_bash", "bash"]]);
  assert.equal(resolveToolName("read_file", narrow), "read_file");
  assert.equal(resolveToolName("update_plan", narrow), "update_plan");
});

test("a fuzzy hit needs a unique closest name; a tie keeps the original", () => {
  assert.equal(resolveToolName("readf", richAliases), "read");
  const tied = new Map([["dsh_read", "read"], ["dsh_readx", "readx"]]);
  assert.equal(resolveToolName("readz", tied), "readz");
});

test("a Levenshtein-2 miss still normalizes when the closest name is unique", () => {
  // "readdd" is exactly 2 edits from "read" (two insertions) and 3+ from
  // every other name in the table (write=6, edit=4, glob=6, bash=5,
  // todowrite=9), so the fuzzy pass must rescue it
  assert.equal(resolveToolName("readdd", richAliases), "read");
  assert.equal(resolveToolName("dsh_readdd", richAliases), "read", "the alias prefix is stripped first");
});

test("a Levenshtein-2 tie between two names keeps the original", () => {
  // "readdd" is exactly 2 edits from both "read" and "readx": the hit is not
  // unique, so the original name is kept and the host's "no such tool" answers
  const tied = new Map([["dsh_read", "read"], ["dsh_readx", "readx"]]);
  assert.equal(resolveToolName("readdd", tied), "readdd");
});

test("a marker-block call with a wrong name is normalized before execution", () => {
  const events = [];
  const calls = parseToolCalls(
    '[{"name":"dsh_read_file","arguments":{"file_path":"/a.js"}}]',
    new Map([["dsh_read", "read"]]),
    (from, to) => events.push([from, to]),
  );
  assert.deepEqual(calls, [{ name: "read", arguments: { file_path: "/a.js" } }]);
  assert.deepEqual(events, [["read_file", "read"]]);
});

test("an invalid-arguments result gets the tool's own schema attached", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "catpaw-call-1",
      isError: true,
      content: [{ type: "text", text: 'Error: invalid arguments: missing required property "todos[0].content"' }],
    },
    [NESTED],
    new Map([["catpaw-call-1", "todo_write"]]),
  );
  assert.match(hint, /⚠ 参数修正/);
  assert.match(hint, /todos:array/);
});

test("a 'must be an object' error gets a concrete object-vs-string example", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "catpaw-call-4",
      isError: true,
      content: [{ type: "text", text: 'Error: invalid arguments: "questions[0].options[0]" must be an object' }],
    },
    [NESTED],
    new Map([["catpaw-call-4", "todo_write"]]),
  );
  assert.match(hint, /⚠ 参数修正/);
  assert.match(hint, /JSON 对象/);
  assert.match(hint, /\[{"label":"选项A"}/);
  assert.match(hint, /\["选项A","选项B"\]/);
});

test("an invented array-item key gets a concrete correct/wrong pair from the schema", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-invent",
      isError: true,
      content: [{ type: "text", text: 'Error: invalid arguments: "todos[0].subject" is not a declared property' }],
    },
    [NESTED],
    new Map([["c-invent", "todo_write"]]),
  );
  assert.match(hint, /^⚠ 参数修正/);
  assert.match(hint, /正确 todos:\[/);
  assert.match(hint, /subject 不在该工具/);
});

test("a flat tool without an object-item array keeps the generic fallback", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-flat",
      isError: true,
      content: [{ type: "text", text: 'Error: invalid arguments: "pattern2" is not a declared property' }],
    },
    [FLAT_TOOL],
    new Map([["c-flat", "search"]]),
  );
  assert.match(hint, /^⚠ 参数修正/);
  assert.match(hint, /数组元素只写 schema 列出的属性/);
});

test("an unknown-tool result gets the list of names that do exist", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "catpaw-call-2",
      isError: true,
      content: [{ type: "text", text: "Error: tool not found: doThing" }],
    },
    [NESTED, TOOL],
    new Map([["catpaw-call-2", "doThing"]]),
  );
  assert.match(hint, /⚠ 工具名修正/);
  assert.match(hint, /dsh_todo_write/);
  assert.match(hint, /dsh_bash/);
});

test("a plain execution failure gets no schema lecture", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "catpaw-call-3",
      isError: true,
      content: [{ type: "text", text: 'Error: cannot read "C:\\nope.txt"' }],
    },
    [NESTED],
    new Map([["catpaw-call-3", "todo_write"]]),
  );
  assert.equal(hint, "");
});

test("renderPrompt attaches the schema fix under a failed argument call", () => {
  const messages = [
    {
      role: "assistant",
      content: [{ type: "tool-call", id: "catpaw-call-9", name: "todo_write", arguments: '{"todos":[{"subject":"x"}]}' }],
    },
    {
      role: "tool",
      toolCallId: "catpaw-call-9",
      isError: true,
      content: [
        { type: "text", text: 'Error: invalid arguments: "todos[0].subject" is not a declared property (additionalProperties: false)' },
      ],
    },
  ];
  const prompt = renderPrompt({ tools: [NESTED], messages }, settingsFor(120000));
  assert.match(prompt, /⚠ 参数修正/);
  assert.match(prompt, /content:string/);
  assert.match(prompt, /补齐未带 \? 的必填项/);
});

test("a retried tool-bearing turn carries the no-new-content note alongside the reminder", () => {
  // A harness retry of a just-answered turn: everything in `messages` was
  // already sent (sentCount == length), so the suffix is empty. With tools
  // present the <tool_protocol> reminder used to mask CONTINUATION_NOTE and
  // the model re-ran finished steps on the bare-reminder retry.
  const options = { tools: [TOOL], messages: many(2) };
  const delta = renderDeltaContent(options, settingsFor(120000), { sentCount: 2 }, { catalogChanged: false });
  assert.ok(delta.includes(CONTINUATION_NOTE), "the continuation note is in the delta");
  assert.match(delta, /<tool_protocol>/, "the recency reminder is still there");
});

test("a delta with a genuinely new message does not carry the no-new-content note", () => {
  // Same options, but only the first message was sent: the second user
  // message is new and rendered as a delta piece, not flagged as a retry.
  const options = { tools: [TOOL], messages: many(2) };
  const delta = renderDeltaContent(options, settingsFor(120000), { sentCount: 1 }, { catalogChanged: false });
  assert.ok(!delta.includes(CONTINUATION_NOTE), "no continuation note for a turn with new content");
  assert.doesNotMatch(delta, /没有新增内容/);
  assert.match(delta, /第 1 条/, "the new message is rendered instead");
});

// ---------------------------------------------------------------------------
// C1 compatibility hardening: the multi-target alias table, the extra
// parse shapes (`tool_name` / `params` / trailing comma), and the hint
// completion (enum values, alias-mapping line, dynamic shell name).
// ---------------------------------------------------------------------------
// This turn's tool table: both shells plus every target the new table
// entries point at, so each entry resolves where its target is offered.
// 1.11.0: the Tier-2 targets join in, so the new entries have real parser-
// side coverage (without them the gate is a no-op and the table rows are
// untested in resolve/parse).
const fullTable = new Map([
  ["dsh_bash", "bash"],
  ["dsh_pwsh", "pwsh"],
  ["dsh_read", "read"],
  ["dsh_write", "write"],
  ["dsh_edit", "edit"],
  ["dsh_glob", "glob"],
  ["dsh_grep", "grep"],
  ["dsh_present", "present"],
  ["dsh_web_search", "web_search"],
  ["dsh_web_fetch", "web_fetch"],
  ["dsh_todo_write", "todo_write"],
  ["dsh_job_output", "job_output"],
  ["dsh_job_kill", "job_kill"],
  ["dsh_job_list", "job_list"],
  ["dsh_working_directory", "working_directory"],
  ["dsh_read_image", "read_image"],
  ["dsh_subagent", "subagent"],
  ["dsh_update_goal", "update_goal"],
  ["dsh_ask_user_question", "ask_user_question"],
  ["dsh_agnes_text_to_image", "agnes_text_to_image"],
  ["dsh_agnes_text_to_video", "agnes_text_to_video"],
]);

test("a multi-target alias picks the first target the host offers this turn", () => {
  // `terminal` is the generic shell prior (["bash","pwsh"]): a dual-shell
  // host takes `bash` by list order, a pwsh-only host takes `pwsh`.
  assert.equal(resolveToolName("terminal", fullTable), "bash");
  assert.equal(resolveToolName("terminal", new Map([["dsh_pwsh", "pwsh"]])), "pwsh");
  // the six legacy shell entries follow the same multi-target rule
  assert.equal(resolveToolName("run", new Map([["dsh_pwsh", "pwsh"]])), "pwsh");
});

test("`bash` is rescued on a pwsh-only host and stays silent on a bash host", () => {
  const events = [];
  assert.equal(
    resolveToolName("bash", new Map([["dsh_pwsh", "pwsh"]]), (from, to) => events.push([from, to])),
    "pwsh",
    "the built-in multi-target entry rescues the absent target",
  );
  assert.deepEqual(events, [["bash", "pwsh"]], "a real remap fires onResolve");
  const quiet = [];
  assert.equal(
    resolveToolName("bash", new Map([["dsh_bash", "bash"]]), (from, to) => quiet.push([from, to])),
    "bash",
  );
  assert.deepEqual(quiet, [], "the exact name short-circuits: no remap, no doctor count");
});

test("the new Tier-1 table entries resolve when their target is offered", () => {
  for (const [from, to] of [
    ["str_replace_editor", "edit"],
    ["search_web", "web_search"],
    ["write_todos", "todo_write"],
    ["set_todos", "todo_write"],
    ["list_directory", "glob"],
    ["ripgrep", "grep"],
    ["present_file", "present"],
    ["file_read", "read"],
    ["file_write", "write"],
    ["cmd", "pwsh"],
    // 1.11.0 Tier-2 representatives: the expanded families need their targets
    // in the turn's table to fire (job family, cwd, subagent, image, goal)
    ["bashoutput", "job_output"],
    ["set_goal", "update_goal"],
    ["get_cwd", "working_directory"],
    ["spawn_subagent", "subagent"],
    ["read_image_file", "read_image"],
  ]) {
    assert.equal(resolveToolName(from, fullTable), to, `${from} → ${to}`);
  }
});

test("ambiguous or downgrade-unsafe names are deliberately absent from the table", () => {
  // The negative discipline pins the TABLE: a hit there would silently
  // reroute intent (search→grep) or downgrade the HTTP verb
  // (http_post→web_fetch is a GET).
  for (const raw of [
    "search", "ls", "rg", "get", "query", "list", "browse",
    "http_post", "http_put", "http_delete", "fetch", "http_request", "find",
  ]) {
    assert.equal(TOOL_NAME_ALIASES.has(raw), false, `${raw} is not a table entry`);
  }
  // Every one of them that the fuzzy layer ALSO cannot reach (no unique
  // closest name within 2 edits of any target this turn) keeps its name end
  // to end. `get` is deliberately excluded: it lands on `grep` through the
  // designed fuzzy pass (a unique distance-2 hit) — that is the second
  // safety layer working, not the table acting, and the fuzzy layer is out
  // of scope for this guard.
  // 1.11.0 negative-discipline batch: cron / python / screenshot / remind are
  // all table-absent AND beyond fuzzy reach of the expanded candidate set.
  // `task` is NOT on this list: it is now a RESCUE table entry
  // (`task` → [subagent, team_task_create]) precisely BECAUSE, with the
  // Tier-2 targets offered, the bare name was a unique Levenshtein-2 hit on
  // `bash` and the fuzzy layer would have hijacked delegation intent onto
  // the shell. The table layer now outranks it — see the assertion below.
  for (const raw of [
    "search", "ls", "rg", "query", "list", "browse",
    "http_post", "http_put", "http_delete", "fetch", "http_request", "find",
    "cron", "python", "screenshot", "remind",
  ]) {
    assert.equal(resolveToolName(raw, fullTable), raw, `${raw} keeps its name`);
  }
  // the rescue: `task` no longer falls through to the fuzzy `bash` hijack —
  // it lands on `subagent` (the first offered target of the multi-target entry)
  assert.equal(resolveToolName("task", fullTable), "subagent", "`task` is rescued onto the delegation tool");
  // pin the DESIGNED fuzzy-layer behaviour the comment above describes: `get`
  // is a unique distance-2 hit on `grep`, so the second safety layer routes it
  // there. Without this assertion a future fuzzy change that makes `get` keep
  // its name (or route elsewhere) would go unnoticed.
  assert.equal(resolveToolName("get", fullTable), "grep", "`get` lands on `grep` via the unique distance-2 fuzzy hit");
});

test("a `tool_name` key and a `params` container are read; a `data` container is not", () => {
  const calls = parseToolCalls('[{"tool_name":"dsh_bash","params":{"command":"ls"}}]', aliases);
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }]);
  // `data` is not an args container on the parse side: the call still runs,
  // but with an empty object the host can reject instead of a silent mis-run
  const stray = parseToolCalls('[{"name":"dsh_bash","data":{"command":"ls"}}]', aliases);
  assert.deepEqual(stray, [{ name: "bash", arguments: {} }]);
});

test("a trailing comma before a closing token is repaired, not fatal", () => {
  // observed JSON5 slip: `{"command":"ls"},]` — the balanced pass must absorb
  // it without touching the truncation repair
  const calls = parseToolCalls('[{"name":"dsh_bash","arguments":{"command":"ls"},}]', aliases);
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }]);
});

test("the trailing-comma repair is string-aware: a comma inside a value survives", () => {
  // The regression a global `/,(\s*[}\]])/g` would cause: it eats the comma
  // INSIDE the string value `"v,}"` (which also sits before a `}`), corrupting
  // the arguments the host runs. Each payload carries a REAL trailing comma
  // (before the object's `}`) so the strict parse fails and the 1.5-tier
  // string-aware repair is the path under test — the comma INSIDE the string
  // must survive while the outer one is stripped.
  const calls = parseToolCalls('[{"name":"dsh_write","arguments":{"note":"v,}"},}]', aliases);
  assert.deepEqual(calls, [{ name: "write", arguments: { note: "v,}" } }]);
  // a `]` inside a string value survives both the balance scan and the strip
  const calls2 = parseToolCalls('[{"name":"dsh_grep","arguments":{"s":"a]"},},]', aliases);
  assert.deepEqual(calls2, [{ name: "grep", arguments: { s: "a]" } }]);
});

test("a cut-off payload with a trailing comma still salvages the complete call", () => {
  // m1: the truncation repair path must also strip a trailing comma before its
  // closing token, or a complete first call followed by a cut-off second one
  // would be lost entirely.
  const calls = parseToolCalls(
    '[{"name":"dsh_bash","arguments":{"command":"ls"},},{"name":"dsh_read","arguments":{"file_path":"/a',
    aliases,
  );
  assert.deepEqual(calls, [{ name: "bash", arguments: { command: "ls" } }], "the complete first call survives the cut-off tail");
  // and the cut point itself is string-aware: a `]` inside a string value is
  // not a structure closer, so the salvage cuts at the LAST REAL closer, not
  // at the bracket buried in the first call's arguments.
  const calls2 = parseToolCalls(
    '[{"name":"dsh_grep","arguments":{"s":"a]"}},{"name":"dsh_read","arg',
    aliases,
  );
  assert.deepEqual(calls2, [{ name: "grep", arguments: { s: "a]" } }], "a bracket inside a string value does not move the cut point");
});

test("a top-level `tool_name` wins over a nested `function` object", () => {
  // m2: when the item carries a top-level name key (`tool_name`), the parser
  // must read the name off the item — not off the nested `function` object —
  // exactly as the gate-side raw object verdict (`rawObjectCallVerdict` /
  // `RawVerdictState`, which replaced the old `salvageNamelessArgs` in the
  // 1.10.0 gate rewrite) keys the same condition off the full name-key set.
  const calls = parseToolCalls(
    '[{"tool_name":"dsh_read","function":{"name":"dsh_write","arguments":{"file_path":"/a"}}}]',
    aliases,
  );
  assert.equal(calls[0].name, "read", "the top-level tool_name takes precedence");
  // a pure function-wrapped shape (no top-level name key) still reads off `function`
  const wrapped = parseToolCalls('[{"function":{"name":"dsh_write","arguments":{"file_path":"/a"}}}]', aliases);
  assert.equal(wrapped[0].name, "write", "a name-key-free function wrap keeps its nested name");
});

test("an out-of-enum error names the parameter and the values the schema allows", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-enum",
      isError: true,
      content: [{ type: "text", text: 'Error: invalid arguments: "todos[0].status" must be one of [pending, in_progress, completed]' }],
    },
    [NESTED],
    new Map([["c-enum", "todo_write"]]),
  );
  assert.match(hint, /⚠ 参数修正/);
  assert.match(hint, /参数 "todos\[0\]\.status" 的取值只能是/);
  assert.match(hint, /pending, in_progress, completed/);
  assert.match(hint, /从允许值里选/);
});

test("an unknown-tool hint carries the alias pairs whose target exists this turn", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-unknown",
      isError: true,
      content: [{ type: "text", text: "Error: tool not found: run_shell" }],
    },
    [NESTED, TOOL],
    new Map([["c-unknown", "run_shell"]]),
  );
  assert.match(hint, /⚠ 工具名修正/);
  assert.match(hint, /若你写的是训练惯用名，常见映射：/);
  assert.match(hint, /shell→dsh_bash/);
  // a host that offers none of the table's targets gets no mapping line at
  // all — pointing at tools that are not there would only mislead
  const narrow = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-unknown2",
      isError: true,
      content: [{ type: "text", text: "Error: tool not found: run_shell" }],
    },
    [{ name: "custom_only", description: "", parameters: { type: "object" } }],
    new Map([["c-unknown2", "run_shell"]]),
  );
  assert.match(narrow, /⚠ 工具名修正/);
  assert.doesNotMatch(narrow, /常见映射/);
});

test("a non-shape execution failure still gets no hint", () => {
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-fail",
      isError: true,
      content: [{ type: "text", text: "Error: command exited with code 1 (network unreachable)" }],
    },
    [NESTED, TOOL],
    new Map([["c-fail", "bash"]]),
  );
  assert.equal(hint, "");
});

test("the reminder names the shell tool the host actually offers", () => {
  const withBash = renderReminder([TOOL]); // TOOL is the `bash` tool
  assert.match(withBash, /执行命令用 dsh_bash/);
  assert.doesNotMatch(withBash, /dsh_pwsh/);
  const withPwsh = renderReminder([{ name: "pwsh", description: "Run a PowerShell command.", parameters: { type: "object" } }]);
  assert.match(withPwsh, /执行命令用 dsh_pwsh/);
  const noShell = renderReminder([{ name: "read", description: "", parameters: { type: "object" } }]);
  assert.doesNotMatch(noShell, /执行命令用 dsh_/, "no shell tool: the command hint is omitted, not a fallback name");
});

// ---------------------------------------------------------------------------
// C2 recency nudge: structured per-round signals (rescued bare-JSON calls,
// a malformed marker block) re-announced in the next prompt's <tool_protocol>.
// ---------------------------------------------------------------------------

test("a rescued bare-JSON round earns a raw-JSON nudge line in the reminder", () => {
  const two = renderReminder([TOOL], [], [{ id: "raw_json", count: 2 }]);
  assert.match(two, /上一轮工具调用以裸 JSON 出现/);
  assert.match(two, /桥已代为执行 ×2/);
  assert.ok(
    two.includes(`工具调用必须写在 ${TOOL_CALL_OPEN}…${TOOL_CALL_CLOSE} 标记块内`),
    "the nudge names the marker block",
  );
  // a single rescue says nothing about multiplicity
  const one = renderReminder([TOOL], [], [{ id: "raw_json", count: 1 }]);
  assert.match(one, /桥已代为执行/);
  assert.doesNotMatch(one, /×1/);
});

test("a malformed marker block earns its own nudge line", () => {
  const reminder = renderReminder([TOOL], [], [{ id: "malformed_block" }]);
  assert.match(reminder, /标记块解析失败或被截断/);
  assert.match(reminder, /调用没有执行/);
  assert.match(reminder, /数组只用一个 \] 收尾/);
  assert.match(reminder, /重发完整标记块/);
});

test("no signals: the reminder is unchanged and an unknown id adds nothing", () => {
  assert.equal(renderReminder([TOOL], [], []), renderReminder([TOOL]));
  // forward compatibility: a signal a newer adapter records but this lib
  // does not phrase is dropped, not fatal
  assert.equal(renderReminder([TOOL], [], [{ id: "future_signal", count: 9 }]), renderReminder([TOOL]));
});

test("signal lines sit before the repeated-call line in the reminder", () => {
  const repeated = [{ name: "bash", args: '{"command":"ls"}', count: 3 }];
  const reminder = renderReminder([TOOL], repeated, [{ id: "raw_json", count: 1 }]);
  const signalPos = reminder.indexOf("上一轮工具调用以裸 JSON 出现");
  const repeatedPos = reminder.indexOf("注意：以下调用本会话已同名同参执行过多次");
  assert.ok(signalPos >= 0, "the signal line is present");
  assert.ok(repeatedPos >= 0, "the repeated-call line is present");
  assert.ok(signalPos < repeatedPos, "the format fix comes before the content fix");
});

test("renderPrompt passes the round's signals into the recency section", () => {
  const options = { tools: [TOOL], messages: many(1) };
  const prompt = renderPrompt(options, settingsFor(120000), {
    signals: [{ id: "raw_json", count: 1 }, { id: "malformed_block" }],
  });
  assert.match(prompt, /<tool_protocol>/);
  assert.match(prompt, /上一轮工具调用以裸 JSON 出现/);
  assert.match(prompt, /标记块解析失败或被截断/);
  // and without the third argument the reminder is exactly the old one
  assert.doesNotMatch(renderPrompt(options, settingsFor(120000)), /⚠/);
});

test("the signal lines survive a tight budget whole", () => {
  // the same tight corner "the tool protocol is restated even when the budget
  // is tight" uses: the reminder is structural — appended whole AFTER the
  // budget math pays for it — so its signal lines cannot be clipped out.
  const prompt = renderPrompt(
    { system: "系统提示".repeat(50), tools: [TOOL], messages: many(30) },
    settingsFor(2500),
    { signals: [{ id: "raw_json", count: 2 }] },
  );
  const line =
    `⚠ 上一轮工具调用以裸 JSON 出现（没写标记块，桥已代为执行 ×2）。裸 JSON 不保证被识别：` +
    `工具调用必须写在 ${TOOL_CALL_OPEN}…${TOOL_CALL_CLOSE} 标记块内，块外的 JSON 只是正文。`;
  assert.ok(prompt.includes(line), "the whole signal line is present, unclipped");
});

test("a delta with round signals carries the nudge line", () => {
  const options = { tools: [TOOL], messages: many(2) };
  const delta = renderDeltaContent(options, settingsFor(120000), { sentCount: 1 }, {
    catalogChanged: false,
    signals: [{ id: "raw_json", count: 1 }],
  });
  assert.match(delta, /上一轮工具调用以裸 JSON 出现/);
  assert.match(delta, /<tool_protocol>/);
  assert.match(delta, /第 1 条/, "the new message is still rendered");
  // same options without signals: no nudge
  const quiet = renderDeltaContent(options, settingsFor(120000), { sentCount: 1 }, { catalogChanged: false });
  assert.doesNotMatch(quiet, /裸 JSON/);
});

// ---------------------------------------------------------------------------
// 1.11.0 tool-call completion: the example / truncated note / action hints
// are assembled against THIS turn's tool table, the `safeAlias` guard keeps
// history names single-prefixed, and the Tier-2 alias entries have parser-side
// coverage.
// ---------------------------------------------------------------------------

test("the worked example prefers the shell and carries pwsh's required args", () => {
  const pwshOnly = [
    {
      name: "pwsh",
      description: "Run a PowerShell command.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" }, description: { type: "string" } },
        required: ["description", "command"],
      },
    },
  ];
  const section = renderToolSection(pwshOnly);
  // a bare `{"command":"dir"}` would be an INVALID_ARGS on the host's pwsh
  // schema: the XML example must carry `description`
  assert.match(section, /<invoke name="dsh_pwsh">/);
  assert.match(section, /<parameter name="description">List files<\/parameter>/);
  assert.match(section, /<parameter name="command">dir<\/parameter>/);
  assert.match(section, /示例（要调用时，输出且只输出这一段）/);
  // bash still gets the command-only example, and its line says `dsh_bash`
  const bashSection = renderToolSection([TOOL]);
  assert.match(bashSection, /<invoke name="dsh_bash">/);
  assert.match(bashSection, /<parameter name="command">ls<\/parameter>/);
});

test("a table without any shell examples a no-required-arg tool with {} args", () => {
  const section = renderToolSection([
    {
      name: "todo_write",
      description: "Track a task list.",
      parameters: { type: "object", properties: { todos: { type: "array", items: { type: "string" } } } },
    },
    {
      name: "web_search",
      description: "Search.",
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    },
  ]);
  // no-required-arg `todo_write` wins over the required-arg `web_search`;
  // {} args means the XML example simply carries no parameter lines
  assert.match(section, /<invoke name="dsh_todo_write">/);
  assert.match(section, /示例（要调用时，输出且只输出这一段）/);
  assert.doesNotMatch(section, /要执行 ls 时/);
});

test("the truncated-result note is built against this turn's tools", () => {
  const readOnly = [{ name: "read", description: "", parameters: { type: "object", properties: {} } }];
  const note = truncatedResultNote(readOnly);
  assert.match(note, /再用 dsh_read 带 offset\/limit 分段读/);
  assert.doesNotMatch(note, /dsh_grep/, "the absent tool's advice is dropped, not kept");
  // a table with neither read nor grep: the generic re-read phrasing, no
  // `dsh_` names at all
  const minimal = [{ name: "todo_write", description: "", parameters: { type: "object", properties: {} } }];
  assert.match(truncatedResultNote(minimal), /再分段读取该文件/);
  assert.doesNotMatch(truncatedResultNote(minimal), /dsh_read|dsh_grep/);
  // grep-only table: the advice carries dsh_grep and drops dsh_read
  const grepOnly = [{ name: "grep", description: "", parameters: { type: "object", properties: {} } }];
  const grepNote = truncatedResultNote(grepOnly);
  assert.match(grepNote, /或先 dsh_grep 定位行号/);
  assert.doesNotMatch(grepNote, /dsh_read/, "the absent read advice is dropped, not kept");
  // the two-arg renderMessage (tests / external callers) keeps the legacy
  // wording with BOTH dsh_read and dsh_grep advice — behaviour unchanged
  const legacy = renderMessage(
    { role: "tool", toolCallId: "c-x", content: [{ type: "text", text: "Z".repeat(12000) }] },
    { messageChars: 20000, toolResultChars: 4000 },
  );
  assert.match(legacy, /dsh_read/);
  assert.match(legacy, /dsh_grep/);
  // the four-arg form with the turn's table swaps in the conditional note
  const withTable = renderMessage(
    { role: "tool", toolCallId: "c-y", content: [{ type: "text", text: "Z".repeat(12000) }] },
    { messageChars: 20000, toolResultChars: 4000 },
    "",
    minimal,
  );
  assert.match(withTable, /再分段读取该文件/);
  assert.doesNotMatch(withTable, /dsh_grep/);
});

test("the reminder's action hints name only the tools this turn offers", () => {
  const noWriteEdit = renderReminder([
    { name: "bash", description: "", parameters: { type: "object", properties: {} } },
    { name: "read", description: "", parameters: { type: "object", properties: {} } },
  ]);
  assert.match(noWriteEdit, /执行命令用 dsh_bash/);
  assert.match(noWriteEdit, /读文件用 dsh_read/);
  assert.doesNotMatch(noWriteEdit, /dsh_write/, "absent tools' hints are omitted");
  assert.doesNotMatch(noWriteEdit, /dsh_edit/);
  // write + edit together: the FULL verb rule (both halves)
  const both = renderReminder([
    { name: "write", description: "", parameters: { type: "object", properties: {} } },
    { name: "edit", description: "", parameters: { type: "object", properties: {} } },
  ]);
  assert.match(both, /用户说「创建\/新建\/写一个」→ 用 dsh_write 写入完整内容（同名文件已存在就直接覆盖，不要改成 dsh_edit 在旧文件上打补丁）/);
  assert.match(both, /才用 dsh_edit 定位替换。判断依据是用户的动词/);
  // write only: just the create half, no patching half
  const writeOnly = renderReminder([{ name: "write", description: "", parameters: { type: "object", properties: {} } }]);
  assert.match(writeOnly, /用 dsh_write 写入完整内容/);
  assert.doesNotMatch(writeOnly, /dsh_edit/);
  // edit only: just the modify half
  const editOnly = renderReminder([{ name: "edit", description: "", parameters: { type: "object", properties: {} } }]);
  assert.match(editOnly, /修改已有文件用 dsh_edit 定位替换/);
  assert.doesNotMatch(editOnly, /dsh_write/);
  // a minimal table: no action hints at all — the generic line instead
  const minimal = renderReminder([{ name: "todo_write", description: "", parameters: { type: "object", properties: {} } }]);
  assert.match(minimal, /具体能做什么以上面 <tools> 列表为准/);
  assert.doesNotMatch(minimal, /执行命令用 dsh_/);
});

test("a history tool-call block that already carries the prefix is not double-prefixed", () => {
  const rendered = renderBlocks(
    [{ type: "tool-call", name: "dsh_read", arguments: '{"file_path":"/a"}' }],
    { messageChars: 20000, toolResultChars: 4000 },
  );
  assert.match(rendered, /\[\{"name":"dsh_read","arguments":/);
  assert.doesNotMatch(rendered, /dsh_dsh_read/);
  // a plain host real name still gets exactly one prefix
  const plain = renderBlocks(
    [{ type: "tool-call", name: "read", arguments: '{"file_path":"/a"}' }],
    { messageChars: 20000, toolResultChars: 4000 },
  );
  assert.match(plain, /\[\{"name":"dsh_read"/);
  assert.doesNotMatch(plain, /dsh_dsh_/);
});

test("tool-addition and tool-removal blocks are prefixed exactly once", () => {
  const rendered = renderBlocks(
    [
      { type: "tool-addition", toolName: "read" },
      { type: "tool-removal", toolName: "dsh_grep" },
    ],
    { messageChars: 20000, toolResultChars: 4000 },
  );
  assert.match(rendered, /tool available: dsh_read/);
  assert.match(rendered, /tool removed: dsh_grep/);
  assert.doesNotMatch(rendered, /dsh_dsh_/);
});

test("the unknown-tool hint's mapping line covers eight distinct tools", () => {
  const toolDef = (toolName) => ({ name: toolName, description: "", parameters: { type: "object", properties: {} } });
  const classic = [
    "read", "write", "edit", "glob", "grep", "bash", "todo_write", "web_fetch", "web_search", "present",
  ].map(toolDef);
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-z",
      isError: true,
      content: [{ type: "text", text: "Error: tool not found: frobnicate" }],
    },
    classic,
    new Map([["c-z", "frobnicate"]]),
  );
  assert.match(hint, /⚠ 工具名修正/);
  assert.match(hint, /若你写的是训练惯用名，常见映射：/);
  assert.match(hint, /shell→dsh_bash/, "the shell family is among the offered targets");
  const pairs = hint.split("常见映射：")[1].split("、");
  assert.equal(pairs.length, 8, "eight pairs, not six variants of one target");
  const targets = pairs.map((pair) => pair.split("→")[1]);
  assert.equal(new Set(targets).size, 8, "no two pairs point at the same tool");
  assert.doesNotMatch(hint, /…/, "a 10-name table fits the budget: the full list, no ellipsis");
});

test("the unknown-tool name list truncates only past the 900-char budget", () => {
  const long = Array.from({ length: 60 }, (_, i) => ({
    name: `very_long_tool_name_${i}`,
    description: "",
    parameters: { type: "object", properties: {} },
  }));
  const hint = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-big",
      isError: true,
      content: [{ type: "text", text: "Error: tool not found: whatever" }],
    },
    long,
    new Map([["c-big", "whatever"]]),
  );
  assert.match(hint, /dsh_very_long_tool_name_39/, "the 40th name is the last shown");
  assert.doesNotMatch(hint, /dsh_very_long_tool_name_49/, "past the slice, the names stop");
  assert.match(hint, /…/, "over budget: the ellipsis tail stays");
  // a short-name table fits the budget: the FULL list, no ellipsis
  const short = Array.from({ length: 20 }, (_, i) => ({
    name: `t${i}`,
    description: "",
    parameters: { type: "object", properties: {} },
  }));
  const hint2 = toolErrorHint(
    {
      role: "tool",
      toolCallId: "c-mid",
      isError: true,
      content: [{ type: "text", text: "Error: tool not found: whatever" }],
    },
    short,
    new Map([["c-mid", "whatever"]]),
  );
  assert.match(hint2, /dsh_t19/, "all 20 names are listed");
  assert.doesNotMatch(hint2, /…/, "within budget: no truncation");
  assert.doesNotMatch(hint2, /常见映射/, "none of the table's targets is offered");
});

test("a bracket call whose name is wrapped in quotes still parses", () => {
  const aliasTable = new Map([["dsh_read", "read"]]);
  const quoted = parseBracketCalls('[tool call: "dsh_read" {"file_path":"/a"}]', aliasTable);
  assert.deepEqual(quoted, [{ name: "read", arguments: { file_path: "/a" } }]);
  // the UNQUOTED shape keeps parsing byte-for-byte
  const unquoted = parseBracketCalls('[tool call: dsh_read {"file_path":"/b"}]', aliasTable);
  assert.deepEqual(unquoted, [{ name: "read", arguments: { file_path: "/b" } }]);
  // a name with a JSON escape round-trips through the re-parse: the escape is
  // restored, and the normalizer still lands on the offered target
  const escaped = parseBracketCalls('[tool call: "dsh_read\\u200b" {"file_path":"/c"}]', aliasTable);
  assert.deepEqual(escaped, [{ name: "read", arguments: { file_path: "/c" } }]);
});

test("safeAlias is idempotent on prefixed names and safe on odd input", () => {
  assert.equal(safeAlias("read"), "dsh_read");
  assert.equal(safeAlias("dsh_read"), "dsh_read", "an already-prefixed name stays single-prefixed");
  assert.equal(safeAlias("dsh_bash"), "dsh_bash");
  // empty / non-string input must not throw — the guard only short-circuits
  // prefixed strings, everything else falls through to the unconditional
  // template
  assert.equal(safeAlias(""), "dsh_");
  assert.equal(safeAlias(42), "dsh_42");
  assert.equal(safeAlias(undefined), "dsh_undefined");
});

// ---------------------------------------------------------------------------
// 1.12.0 repeated-call guard: the warning lands under the RESULTS (where a
// looping model actually looks), the reminder escalates at five repeats, and
// the drift loop (each retry corrupts the arguments a little more, so no two
// calls share a signature) is caught by the same-tool error streak with a
// copy-the-good-path rescue. Driven by the `重复调用 ×13` session: one read
// signature ×62 on the same file, plus path spellings that degraded from
// `C:\Users\snowb\...` to `Csh\...` to `C:\Users\sworld\...` in a row.
// ---------------------------------------------------------------------------

const READ_TOOL = {
  name: "read",
  description: "Read a file.",
  parameters: {
    type: "object",
    properties: { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
    required: ["file_path"],
  },
};
const repeatedReadTranscript = (count) => {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      role: "assistant",
      content: [{ type: "tool-call", id: `call-${i}`, name: "read", arguments: JSON.stringify({ file_path: "/tmp/main.js" }) }],
    });
    out.push({ role: "tool", toolCallId: `call-${i}`, content: [{ type: "text", text: `第 ${i + 1} 次读取结果` }] });
  }
  return out;
};

test("a repeated signature earns a warning under its most recent result only", () => {
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages: repeatedReadTranscript(3) }, settingsFor(120000));
  const warning = "已同名同参执行 3 次";
  assert.equal(prompt.indexOf(warning), prompt.lastIndexOf(warning), "exactly one result carries the warning");
  const lastResult = prompt.lastIndexOf("第 3 次读取结果");
  assert.ok(lastResult >= 0 && prompt.indexOf(warning) > lastResult, "the warning follows the most recent result");
  assert.match(prompt, /⚠/);
});

test("five repeats escalate the result warning to a stop order", () => {
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages: repeatedReadTranscript(5) }, settingsFor(120000));
  assert.match(prompt, /⛔ 停止：dsh_read/);
  assert.match(prompt, /禁止再原样输出这个调用/);
  assert.match(prompt, /已同名同参执行 5 次/);
  // the reminder escalated with it (hottest-first, so ×5 leads the list)
  assert.match(prompt, /最多 ×5/);
});

test("four repeats stay on the note tier, in reminder and result alike", () => {
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages: repeatedReadTranscript(4) }, settingsFor(120000));
  assert.match(prompt, /⚠/);
  assert.doesNotMatch(prompt, /⛔ 停止/);
  assert.match(prompt, /不要重复执行相同调用/);
});

test("two repeats earn neither the reminder line nor a result warning", () => {
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages: repeatedReadTranscript(2) }, settingsFor(120000));
  assert.doesNotMatch(prompt, /已同名同参执行/);
});

test("the reminder lists the hottest signature first", () => {
  const reminder = renderReminder(
    [READ_TOOL],
    [
      { name: "read", args: '{"file_path":"/a.js"}', count: 3 },
      { name: "read", args: '{"file_path":"/b.js"}', count: 7 },
      { name: "read", args: '{"file_path":"/c.js"}', count: 4 },
      { name: "read", args: '{"file_path":"/d.js"}', count: 5 },
    ],
  );
  const order = ["/b.js", "/d.js", "/c.js"].map((p) => reminder.indexOf(p));
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], "×7 leads, then ×5, then ×4");
  assert.match(reminder, /最多 ×7/);
});

test("callSignatureCounts normalizes string and object arguments to one signature", () => {
  const counts = callSignatureCounts([
    { role: "assistant", content: [{ type: "tool-call", name: "read", arguments: { file_path: "/a.js" } }] },
    { role: "assistant", content: [{ type: "tool-call", name: "read", arguments: JSON.stringify({ file_path: "/a.js" }) }] },
  ]);
  assert.equal(counts.size, 1);
  const [entry] = [...counts.values()];
  assert.deepEqual(entry, { name: "read", args: JSON.stringify({ file_path: "/a.js" }), count: 2 });
});

const driftTranscript = () => [
  { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "read", arguments: JSON.stringify({ file_path: "C:\\Users\\x\\main.js" }) }] },
  { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "(file content, ok)" }] },
  { role: "assistant", content: [{ type: "tool-call", id: "c2", name: "read", arguments: JSON.stringify({ file_path: "Csh:\\x\\main.js" }) }] },
  { role: "tool", toolCallId: "c2", isError: true, content: [{ type: "text", text: "file not found" }] },
  { role: "assistant", content: [{ type: "tool-call", id: "c3", name: "read", arguments: JSON.stringify({ file_path: "C:\\sworld\\main.js" }) }] },
  { role: "tool", toolCallId: "c3", isError: true, content: [{ type: "text", text: "file not found" }] },
  { role: "assistant", content: [{ type: "tool-call", id: "c4", name: "read", arguments: JSON.stringify({ file_path: "C:\\x\\sky_world\\main.js" }) }] },
  { role: "tool", toolCallId: "c4", isError: true, content: [{ type: "text", text: "file not found" }] },
];

test("a drifting-error streak of the same tool earns the stop-the-retry warning with the rescue path", () => {
  const messages = driftTranscript();
  const streak = stalledToolStreak(messages);
  // three consecutive read errors (the drifted spellings keep every call a
  // fresh signature), rescue = the one spelling that succeeded
  assert.deepEqual(streak, { index: 7, name: "read", count: 3, rescue: "C:\\Users\\x\\main.js" });
  assert.match(stalledToolHint(streak), /dsh_read 已连续失败 3 次/);
  assert.match(stalledToolHint(streak), /原样复制它，不要重新拼写/);
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages }, settingsFor(120000));
  assert.match(prompt, /dsh_read 已连续失败 3 次/);
  assert.match(prompt, /C:\\Users\\x\\main\.js/);
});

test("a success or a different tool breaks the streak, and two errors stay below it", () => {
  const err = (id, path) => [
    { role: "assistant", content: [{ type: "tool-call", id, name: "read", arguments: JSON.stringify({ file_path: path }) }] },
    { role: "tool", toolCallId: id, isError: true, content: [{ type: "text", text: "file not found" }] },
  ];
  assert.equal(stalledToolStreak([...err("a", "C:\\a\\x.js"), ...err("b", "C:\\b\\x.js")]), undefined, "two errors are below threshold");
  const successBetween = [
    ...err("a", "C:\\a\\x.js"),
    ...err("b", "C:\\b\\x.js"),
    { role: "assistant", content: [{ type: "tool-call", id: "c", name: "read", arguments: JSON.stringify({ file_path: "C:\\c\\x.js" }) }] },
    { role: "tool", toolCallId: "c", content: [{ type: "text", text: "ok" }] },
    ...err("d", "C:\\d\\x.js"),
    ...err("e", "C:\\e\\x.js"),
  ];
  assert.equal(stalledToolStreak(successBetween), undefined, "a success between breaks the streak to two");
  const otherTool = [
    ...err("a", "C:\\a\\x.js"),
    { role: "assistant", content: [{ type: "tool-call", id: "s", name: "bash", arguments: JSON.stringify({ command: "dir" }) }] },
    { role: "tool", toolCallId: "s", isError: true, content: [{ type: "text", text: "boom" }] },
    ...err("d", "C:\\d\\x.js"),
    ...err("e", "C:\\e\\x.js"),
  ];
  assert.equal(stalledToolStreak(otherTool), undefined, "a different tool in between resets the count below threshold");
});

test("a normalized-exact path (slash/backslash drift) is the rescue before any basename guess", () => {
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "a", name: "read", arguments: JSON.stringify({ file_path: "C:/Users/x/main.js" }) }] },
    { role: "tool", toolCallId: "a", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "b", name: "read", arguments: JSON.stringify({ file_path: "c:\\users\\x\\OTHER.js" }) }] },
    { role: "tool", toolCallId: "b", isError: true, content: [{ type: "text", text: "no" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "c", name: "read", arguments: JSON.stringify({ file_path: "c:\\users\\x\\other.JS" }) }] },
    { role: "tool", toolCallId: "c", isError: true, content: [{ type: "text", text: "no" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "d", name: "read", arguments: JSON.stringify({ file_path: "C:\\Users\\x\\main.js" }) }] },
    { role: "tool", toolCallId: "d", isError: true, content: [{ type: "text", text: "no" }] },
  ];
  const streak = stalledToolStreak(messages);
  assert.equal(streak?.count, 3);
  // `C:\Users\x\main.js` failed here, but the SUCCEEDED slash spelling of the
  // same path is the copy-the-good target
  assert.equal(streak?.rescue, "C:/Users/x/main.js");
});

test("the delta attaches the repeat warning to a suffix result, counted across the full transcript", () => {
  const prefix = repeatedReadTranscript(2); // below threshold on their own
  const suffix = [
    { role: "assistant", content: [{ type: "tool-call", id: "d1", name: "read", arguments: JSON.stringify({ file_path: "/tmp/main.js" }) }] },
    { role: "tool", toolCallId: "d1", content: [{ type: "text", text: "第三次读取结果" }] },
  ];
  const options = { system: "", tools: [READ_TOOL], messages: [...prefix, ...suffix] };
  // the adapter hands the reminder its own `repeatedNow` — mirror that: the
  // result-attached warning is computed from the full transcript internally,
  // the reminder line is fed as the parameter.
  const repeated = repeatedCallSignatures(options.messages);
  const delta = renderDeltaContent(options, settingsFor(120000), { sentCount: 4 }, { catalogChanged: false, repeated });
  assert.match(delta, /第三次读取结果/);
  const warning = "已同名同参执行 3 次";
  assert.ok(delta.indexOf(warning) > delta.indexOf("第三次读取结果"), "the warning follows the suffix result");
  assert.equal(delta.indexOf(warning), delta.lastIndexOf(warning), "exactly one result carries it");
  // a retried turn (everything already sent) has no results to carry the
  // warning — the reminder still names the repeat
  const retried = renderDeltaContent(options, settingsFor(120000), { sentCount: 6 }, { catalogChanged: false, repeated });
  assert.doesNotMatch(retried, /第三次读取结果/);
  assert.match(retried, /×3/);
});

test("a fresh prompt with no repeats and no streaks stays warning-free", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "k", name: "read", arguments: JSON.stringify({ file_path: "/tmp/a.js" }) }] },
    { role: "tool", toolCallId: "k", content: [{ type: "text", text: "ok" }] },
  ];
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages }, settingsFor(120000));
  assert.doesNotMatch(prompt, /⚠/);
  assert.doesNotMatch(prompt, /⛔/);
});

// ---------------------------------------------------------------------------
// I-C: the single-pass merge and the precomputed threading contract
// (repeatedFromSigCounts + precomputed.{repeated, sigCounts, streak})
// ---------------------------------------------------------------------------

test("repeatedFromSigCounts mirrors repeatedCallSignatures on every message table", () => {
  const cases = [
    [],
    repeatedReadTranscript(2), // only below-threshold signatures
    repeatedReadTranscript(4), // one ≥3 signature
    driftTranscript(), // all-distinct signatures, rescue-relevant shape
    [...repeatedReadTranscript(5), ...driftTranscript()], // mixed
  ];
  for (const messages of cases) {
    assert.deepEqual(
      repeatedFromSigCounts(callSignatureCounts(messages)),
      repeatedCallSignatures(messages),
      `deep-equal for ${messages.length}-message table`,
    );
  }
  // the threshold rides through, and degenerate tables stay empty
  const counts = callSignatureCounts(repeatedReadTranscript(4));
  assert.equal(repeatedFromSigCounts(counts).length, 1, "default threshold 3");
  assert.equal(repeatedFromSigCounts(counts, 5).length, 0, "threshold 5 clears it");
  assert.deepEqual(repeatedFromSigCounts(new Map()), []);
  assert.deepEqual(repeatedFromSigCounts(null), []);
});

test("precomputed repeated/sigCounts/streak stand in for the scans, byte-identical", () => {
  const messages = [...repeatedReadTranscript(3), ...driftTranscript()];
  const options = { system: "", tools: [READ_TOOL], messages };
  const settings = settingsFor(120000);
  const plain = renderPrompt(options, settings); // absent precomputed = the legacy self-computed path
  const precomputed = {
    repeated: repeatedCallSignatures(messages),
    sigCounts: callSignatureCounts(messages),
    streak: stalledToolStreak(messages),
  };
  assert.equal(renderPrompt(options, settings, { precomputed }), plain, "all three fields present");
  assert.equal(
    renderPrompt(options, settings, { precomputed: { repeated: precomputed.repeated, sigCounts: precomputed.sigCounts } }),
    plain,
    "repeated + sigCounts present: the streak self-computes",
  );
  assert.equal(
    renderPrompt(options, settings, { precomputed: { streak: precomputed.streak } }),
    plain,
    "streak present: repeated + sigCounts self-compute",
  );
  assert.equal(
    renderPrompt(options, settings, { precomputed: { repeated: undefined, sigCounts: undefined, streak: undefined } }),
    plain,
    "explicit-undefined fields fall back like absent ones",
  );
});

test("a passed-through streak is used as-is: rescue hit, rescue miss, and an inflated count", () => {
  const options = { system: "", tools: [READ_TOOL], messages: driftTranscript() };
  const settings = settingsFor(120000);
  const real = stalledToolStreak(driftTranscript());
  assert.equal(real.rescue, "C:\\Users\\x\\main.js", "fixture has a rescue (hit)");
  assert.equal(renderPrompt(options, settings, { precomputed: { streak: real } }), renderPrompt(options, settings));
  // rescue-miss shape: three same-name errors, no successful path anywhere
  const miss = [
    { role: "assistant", content: [{ type: "tool-call", id: "m1", name: "read", arguments: JSON.stringify({ file_path: "C:\\m\\a.js" }) }] },
    { role: "tool", toolCallId: "m1", isError: true, content: [{ type: "text", text: "no" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "m2", name: "read", arguments: JSON.stringify({ file_path: "C:\\m\\b.js" }) }] },
    { role: "tool", toolCallId: "m2", isError: true, content: [{ type: "text", text: "no" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "m3", name: "read", arguments: JSON.stringify({ file_path: "C:\\m\\c.js" }) }] },
    { role: "tool", toolCallId: "m3", isError: true, content: [{ type: "text", text: "no" }] },
  ];
  const missStreak = stalledToolStreak(miss);
  assert.deepEqual(missStreak, { index: 5, name: "read", count: 3, rescue: undefined });
  const missOptions = { system: "", tools: [READ_TOOL], messages: miss };
  assert.equal(
    renderPrompt(missOptions, settings, { precomputed: { streak: missStreak } }),
    renderPrompt(missOptions, settings),
  );
  // proof the passthrough is real (no re-scan): an inflated count reaches the
  // warning line, and a null streak suppresses it entirely
  assert.match(
    renderPrompt(options, settings, { precomputed: { streak: { ...real, count: 9 } } }),
    /dsh_read 已连续失败 9 次/,
  );
  assert.doesNotMatch(
    renderPrompt(options, settings, { precomputed: { streak: null } }),
    /已连续失败/,
  );
});

test("a passed-through sigCounts table stands in for the count scan", () => {
  const messages = repeatedReadTranscript(3);
  const options = { system: "", tools: [READ_TOOL], messages };
  const settings = settingsFor(120000);
  const plain = renderPrompt(options, settings);
  const counts = callSignatureCounts(messages);
  const [key] = [...counts.keys()];
  const inflated = new Map(counts);
  inflated.set(key, { name: "read", args: counts.get(key).args, count: 7 });
  assert.equal(renderPrompt(options, settings, { precomputed: { sigCounts: counts } }), plain, "identical table");
  assert.match(
    renderPrompt(options, settings, { precomputed: { sigCounts: inflated } }),
    /已同名同参执行 7 次/,
    "an inflated count reaches the result-attached warning",
  );
});

test("the merged walk keeps every old skip condition on a mixed junk fixture", () => {
  const fixture = [
    {
      role: "assistant",
      content: [
        { type: "tool-call", id: "e1", name: "", arguments: JSON.stringify({ file_path: "/e.js" }) }, // empty name: callId tables only, no signature
        { type: "tool-call", name: "read", arguments: { file_path: "/f.js" } }, // no call id: still a signature, no callId tables
        { type: "tool-call", id: "e3", name: "read", arguments: "not json {{{" }, // malformed JSON string: signature keeps the raw text
        { type: "text", text: "prose" }, // non-call block
        { type: "tool-call", id: "e5", name: 42, arguments: "{}" }, // non-string name: skipped everywhere
      ],
    },
    { role: "tool", toolCallId: "e1", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e6", name: "read", arguments: JSON.stringify({ file_path: "/g.js" }) }] },
    { role: "tool", toolCallId: "e6", isError: true, content: [{ type: "text", text: "no" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e7", name: "read", arguments: JSON.stringify({ file_path: "/h.js" }) }] },
    { role: "tool", toolCallId: "e7", isError: true, content: [{ type: "text", text: "no" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e8", name: "read", arguments: "broken {" }] },
    { role: "tool", toolCallId: "e8", isError: true, content: [{ type: "text", text: "no" }] },
  ];
  // signatures: every non-empty-named call counts — the no-id one included
  // (the old signature gate had no id requirement) — and the bad-JSON-string
  // argument is signed as its raw quoted string, exactly like the old
  // toolCallSignature
  const expected = new Map();
  for (const [key, entry] of [
    [`read\u0000${JSON.stringify({ file_path: "/f.js" })}`, { name: "read", args: JSON.stringify({ file_path: "/f.js" }), count: 1 }],
    [`read\u0000${JSON.stringify("not json {{{")}`, { name: "read", args: JSON.stringify("not json {{{"), count: 1 }],
    [`read\u0000${JSON.stringify({ file_path: "/g.js" })}`, { name: "read", args: JSON.stringify({ file_path: "/g.js" }), count: 1 }],
    [`read\u0000${JSON.stringify({ file_path: "/h.js" })}`, { name: "read", args: JSON.stringify({ file_path: "/h.js" }), count: 1 }],
    [`read\u0000${JSON.stringify("broken {")}`, { name: "read", args: JSON.stringify("broken {"), count: 1 }],
  ]) expected.set(key, entry);
  assert.deepEqual(callSignatureCounts(fixture), expected);
  // the streak: three same-name errors, but the last one's args-table entry
  // is undefined (bad JSON) → no failed path → no rescue
  assert.deepEqual(stalledToolStreak(fixture), { index: 7, name: "read", count: 3, rescue: undefined });
  // and the fresh prompt agrees with itself precomputed vs self-computed
  const options = { system: "", tools: [READ_TOOL], messages: fixture };
  const settings = settingsFor(120000);
  const precomputed = {
    repeated: repeatedCallSignatures(fixture),
    sigCounts: callSignatureCounts(fixture),
    streak: stalledToolStreak(fixture),
  };
  assert.equal(renderPrompt(options, settings, { precomputed }), renderPrompt(options, settings));
});

test("renderDeltaContent: precomputed fields stand in for the delta scans, byte-identical", () => {
  const messages = [
    ...repeatedReadTranscript(2), // below threshold on their own
    { role: "assistant", content: [{ type: "tool-call", id: "d9", name: "read", arguments: JSON.stringify({ file_path: "/tmp/main.js" }) }] },
    { role: "tool", toolCallId: "d9", content: [{ type: "text", text: "第三次读取结果" }] },
  ];
  const options = { system: "", tools: [READ_TOOL], messages };
  const settings = settingsFor(120000);
  const repeated = repeatedCallSignatures(messages);
  const precomputed = { repeated, sigCounts: callSignatureCounts(messages), streak: stalledToolStreak(messages) };
  const plain = renderDeltaContent(options, settings, { sentCount: 4 }, { catalogChanged: false, repeated });
  assert.equal(
    renderDeltaContent(options, settings, { sentCount: 4 }, { catalogChanged: false, repeated, precomputed }),
    plain,
    "all three fields present",
  );
  assert.equal(
    renderDeltaContent(options, settings, { sentCount: 4 }, { catalogChanged: false, repeated, precomputed: { streak: precomputed.streak } }),
    plain,
    "streak only",
  );
  assert.equal(
    renderDeltaContent(options, settings, { sentCount: 4 }, { catalogChanged: false, repeated, precomputed: {} }),
    plain,
    "an empty precomputed bag = the legacy self-computed path",
  );
});

// ---------------------------------------------------------------------------
// I-F: the R3 behaviour boundaries of the drift-capture rescue tiers and the
// equal-count reminder ordering, pinned directly on stalledToolStreak /
// stalledToolHint / renderReminder (not via repeatedFromSigCounts).
// ---------------------------------------------------------------------------

test("O1: when two succeeded spellings normalize to the same path, the level-1 rescue is the OLDEST", () => {
  // Two successful `read` calls whose path spellings normalize to the same
  // file (a/x.js earlier, A/X.js later). Three drifted failures follow. The
  // level-1 (normalized-exact) rescue walks `successPaths` in forward order
  // and takes the FIRST match, so it is the OLDEST spelling, not the newest.
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "s1", name: "read", arguments: JSON.stringify({ file_path: "a/x.js" }) }] },
    { role: "tool", toolCallId: "s1", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "s2", name: "read", arguments: JSON.stringify({ file_path: "A/X.js" }) }] },
    { role: "tool", toolCallId: "s2", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e1", name: "read", arguments: JSON.stringify({ file_path: "a/X.js" }) }] },
    { role: "tool", toolCallId: "e1", isError: true, content: [{ type: "text", text: "file not found" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e2", name: "read", arguments: JSON.stringify({ file_path: "A/x.js" }) }] },
    { role: "tool", toolCallId: "e2", isError: true, content: [{ type: "text", text: "file not found" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e3", name: "read", arguments: JSON.stringify({ file_path: "a\\x.js" }) }] },
    { role: "tool", toolCallId: "e3", isError: true, content: [{ type: "text", text: "file not found" }] },
  ];
  const streak = stalledToolStreak(messages);
  assert.equal(streak.count, 3, "three consecutive read failures");
  assert.equal(streak.rescue, "a/x.js", "the level-1 rescue is the OLDEST succeeded spelling (a/x.js), not the newer A/X.js");
  assert.match(stalledToolHint(streak), /之前成功用过的写法是 a\/x\.js/);
});

test("O1b: a level-2 same-basename tie on length takes the NEWEST success", () => {
  // Two succeeded results with the same basename and the SAME length
  // (/a/x/main.js earlier, /b/x/main.js later) + three drifted failures with
  // a third, different directory (/c/x/main.js). Level-1 (normalized-exact)
  // misses, so the level-2 same-basename tier applies: equal length-difference
  // is a tie, which prefers the most recent success.
  const messages = [
    { role: "assistant", content: [{ type: "tool-call", id: "s1", name: "read", arguments: JSON.stringify({ file_path: "/a/x/main.js" }) }] },
    { role: "tool", toolCallId: "s1", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "s2", name: "read", arguments: JSON.stringify({ file_path: "/b/x/main.js" }) }] },
    { role: "tool", toolCallId: "s2", content: [{ type: "text", text: "ok" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e1", name: "read", arguments: JSON.stringify({ file_path: "/c/x/main.js" }) }] },
    { role: "tool", toolCallId: "e1", isError: true, content: [{ type: "text", text: "file not found" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e2", name: "read", arguments: JSON.stringify({ file_path: "/c/x/main.js" }) }] },
    { role: "tool", toolCallId: "e2", isError: true, content: [{ type: "text", text: "file not found" }] },
    { role: "assistant", content: [{ type: "tool-call", id: "e3", name: "read", arguments: JSON.stringify({ file_path: "/c/x/main.js" }) }] },
    { role: "tool", toolCallId: "e3", isError: true, content: [{ type: "text", text: "file not found" }] },
  ];
  const streak = stalledToolStreak(messages);
  assert.equal(streak.count, 3, "three consecutive read failures");
  assert.equal(streak.rescue, "/b/x/main.js", "the level-2 tie (equal length) takes the NEWEST success");
  assert.match(stalledToolHint(streak), /\/b\/x\/main\.js/);
});

test("O3: a no-callId error result breaks the run; the streak counts only the trailing segment", () => {
  // A tool result whose call id was never recorded resolves to NO name, which
  // the walk treats as a run BREAK (the old backward-scan anchor point). So two
  // leading same-tool errors, a no-callId error in the middle, then the
  // trailing errors: the streak counts ONLY the trailing segment.
  const err = (id, path) => [
    { role: "assistant", content: [{ type: "tool-call", id, name: "read", arguments: JSON.stringify({ file_path: path }) }] },
    { role: "tool", toolCallId: id, isError: true, content: [{ type: "text", text: "file not found" }] },
  ];
  const messages = [
    ...err("l1", "C:\\a\\x.js"),
    ...err("l2", "C:\\a\\x.js"),
    // the break: an error result whose call id was never recorded -> no name
    { role: "tool", toolCallId: "ghost", isError: true, content: [{ type: "text", text: "file not found" }] },
    ...err("t1", "C:\\a\\x.js"),
    ...err("t2", "C:\\a\\x.js"),
    ...err("t3", "C:\\a\\x.js"),
  ];
  const streak = stalledToolStreak(messages);
  assert.equal(streak.count, 3, "only the trailing 3-error segment counts (the no-callId error broke the earlier run)");
  assert.equal(streak.name, "read");
  // the reported index is the LAST error of the transcript (the t3 result);
  // it sits AFTER the break, anchoring the count on the trailing segment.
  const lastErrorIndex = messages.findIndex((m) => m.role === "tool" && m.toolCallId === "t3");
  assert.equal(streak.index, lastErrorIndex, "the streak index is the last error (the t3 result)");
  const breakIndex = messages.findIndex((m) => m.role === "tool" && m.toolCallId === "ghost");
  assert.ok(streak.index > breakIndex, "the count is anchored past the no-callId break, on the trailing segment");
});

test("O4: two ≥3 signatures with equal counts keep the Map first-appearance (message) order in the reminder", () => {
  // /a.js ×3 arrives before /b.js ×3 in the transcript. Both clear the ≥3
  // threshold with EQUAL counts, so the reminder's repeated-call line (a
  // stable descending-count sort over the Map's insertion order) must list
  // /a.js before /b.js — the first-appearance order, not an arbitrary tie.
  const seq = [];
  for (const prefix of ["a", "b"]) {
    for (let i = 0; i < 3; i += 1) {
      const path = `/${prefix}.js`;
      seq.push({ role: "assistant", content: [{ type: "tool-call", id: `${prefix}-${i}`, name: "read", arguments: JSON.stringify({ file_path: path }) }] });
      seq.push({ role: "tool", toolCallId: `${prefix}-${i}`, content: [{ type: "text", text: "ok" }] });
    }
  }
  const repeated = repeatedCallSignatures(seq);
  assert.equal(repeated.length, 2, "both signatures clear the ≥3 threshold");
  assert.equal(repeated[0].args, JSON.stringify({ file_path: "/a.js" }), "Map first-appearance order = message order (/a.js first)");
  assert.equal(repeated[1].args, JSON.stringify({ file_path: "/b.js" }));
  assert.equal(repeated[0].count, 3);
  assert.equal(repeated[1].count, 3, "the two signatures have EQUAL counts");
  const reminder = renderReminder([READ_TOOL], repeated);
  const aPos = reminder.indexOf("/a.js");
  const bPos = reminder.indexOf("/b.js");
  assert.ok(aPos >= 0 && bPos >= 0, "both signatures are named in the repeated-call line");
  assert.ok(aPos < bPos, "equal counts keep the first-appearance order: /a.js before /b.js");
});

test("P2 gate: an established step with nothing to report gets no restatement at all", () => {
  // The noise-reduction half of the contract: the transcript already shows a
  // call the model made itself, so the static block teaches nothing.
  const messages = repeatedReadTranscript(1);
  assert.equal(needsToolProtocolReminder(messages, [], []), false, "no signal, no repeat → nothing to say");
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages }, settingsFor(120000));
  assert.doesNotMatch(prompt, /<tool_protocol>/, "the static block is omitted");
  assert.match(prompt, /第 1 次读取结果/, "the transcript itself is untouched");
});

test("P2 gate: a repeat notice earns the block back, and the block is byte-identical to the ungated render", () => {
  // The loop is a fact about THIS turn, not boilerplate, so it must never be
  // dropped by the gate — and it must read exactly as `renderReminder` words
  // it on its own (same lines, same order, same place).
  const messages = repeatedReadTranscript(3);
  const repeated = repeatedCallSignatures(messages);
  assert.equal(repeated.length, 1);
  assert.equal(needsToolProtocolReminder(messages, [], repeated), true, "a live repeat forces the injection");
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages }, settingsFor(120000));
  const block = renderReminder([READ_TOOL], repeated, []);
  assert.ok(prompt.includes(block), "the injected block is the ungated render, byte for byte");
  assert.ok(prompt.trimEnd().endsWith("</tool_protocol>"), "it sits at the end, where recency wants it");
});

test("P2 gate: a previous-round protocol signal earns the block back on an established step", () => {
  const messages = repeatedReadTranscript(2); // below the repeat threshold
  const signals = [{ id: "unknown_tool", count: 2 }];
  assert.equal(needsToolProtocolReminder(messages, signals, []), true, "a recorded protocol failure forces the injection");
  const prompt = renderPrompt({ system: "", tools: [READ_TOOL], messages }, settingsFor(120000), { signals });
  assert.match(prompt, /<tool_protocol>/);
  assert.match(prompt, /上一轮有 2 次工具名不在本轮 <tools> 表里/);
  assert.ok(prompt.includes(renderReminder([READ_TOOL], [], signals)), "byte-identical to the ungated render");
});

