import assert from "node:assert/strict";
import test from "node:test";
import {
  BRACKET_OPEN,
  DEFAULT_MARKERS,
  DSML_CLOSE,
  DSML_OPEN,
  LONGCAT_CLOSE,
  LONGCAT_OPEN,
  MarkerGate,
  RAW_CALL_CAP,
  RawVerdictState,
  TextChannel,
  TOOL_CALL_CLOSE,
  TOOL_CALL_OPEN,
  TOOL_CALL_OPEN_NEAR_MISS,
  callStreamState,
  extractCompletedCalls,
  extractStreamingCalls,
  rawCallVerdict,
  rawObjectCallVerdict,
  splitTrailingBlocks,
} from "./stream-text.mjs";

/** Feed a list of frames and collect everything the gate published as text. */
function run(frames) {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  let shown = "";
  for (const frame of frames) shown += gate.push(frame);
  return { gate, channel, shown, flushed: gate.flush() };
}

test("plain deltas are published in full (the shape catpaw-cli actually sends)", () => {
  const pieces = ["你", "好", "，", "世界", "。", "这是一段", "被拆成", "很多帧的", "回答。"];
  const { shown, flushed } = run(pieces);
  assert.equal(shown + flushed, pieces.join(""));
});

test("a short answer below the hold-back window is not swallowed", () => {
  const { shown, flushed } = run(["你好"]);
  assert.equal(shown + flushed, "你好");
});

test("cumulative snapshots produce no duplication", () => {
  const frames = ["你", "你好", "你好，", "你好，世界"];
  const { shown, flushed } = run(frames);
  assert.equal(shown + flushed, "你好，世界");
});

test("a repeated frame is ignored instead of duplicated", () => {
  const { shown, flushed } = run(["回答", "回答", "继续"]);
  assert.equal(shown + flushed, "回答继续");
});

test("a new response may repeat the previous response's entire frame", () => {
  const channel = new TextChannel();
  assert.equal(channel.push("回答"), "回答");
  channel.beginResponse();
  assert.equal(channel.responseText, "");
  assert.equal(channel.push("回答"), "回答");
  assert.equal(channel.responseText, "回答");
  assert.equal(channel.text, "回答回答");
  assert.equal(channel.push("回答"), "", "retransmit filtering still applies inside the response");
});

test("deltas followed by the authoritative model_end text emit only the tail", () => {
  const full = "第一段内容。第二段内容。第三段内容。";
  const frames = [full.slice(0, 7), full.slice(7, 20), full];
  const { shown, flushed } = run(frames);
  assert.equal(shown + flushed, full);
});

test("the model_end text also rescues a stream that ended mid-sentence", () => {
  const full = "前缀已经到达。";
  const { shown, flushed } = run([full.slice(0, 3), full]);
  assert.equal(shown + flushed, full);
});

test("a marker split across frames never leaks into the text channel", () => {
  const call = `${TOOL_CALL_OPEN}[{"name":"bash","arguments":{"command":"uuidgen"}}]${TOOL_CALL_CLOSE}`;
  const frames = ["先看一下。", ...call.match(/.{1,5}/gs)];
  const { gate, shown, flushed } = run(frames);
  assert.equal(shown + flushed, "先看一下。");
  assert.equal(gate.mode, "tool");
  const { body } = gate.payload();
  assert.deepEqual(JSON.parse(body), [{ name: "bash", arguments: { command: "uuidgen" } }]);
});

test("a near-miss open marker (missing the final '>') still pairs", () => {
  // Live traffic, 2026-12-01: the model emitted `<<<catpaw_tool_call>>`
  // (21 chars) — measured 11 times in ~145 marker-bearing assistant texts over
  // six hours, and none of them carried a structured tool_use alongside, so a
  // failed pairing both printed the fragment and lost the call.
  const call =
    `${TOOL_CALL_OPEN_NEAR_MISS}[{"name":"bash","arguments":{"command":"uuidgen"}}]${TOOL_CALL_CLOSE}`;
  const frames = ["执行：\n", ...call.match(/.{1,4}/gs)];
  const { gate, shown, flushed } = run(frames);
  assert.equal(shown + flushed, "执行：\n");
  assert.equal(gate.mode, "tool");
  const { body } = gate.payload();
  assert.deepEqual(JSON.parse(body), [{ name: "bash", arguments: { command: "uuidgen" } }]);
});

test("a fenced longcat_tool_call block is swallowed like the tag form", () => {
  // Measured 2026-12-03: models write the native call as a markdown fence
  // (three backticks + longcat_tool_call), not the tag form — and the fence
  // used to leak into prose wholesale.
  const fence = String.fromCharCode(96).repeat(3);
  const call =
    `${fence}longcat_tool_call\n<invoke name="dsh_pwsh">\n` +
    `<parameter name="command">Get-Location</parameter>\n</invoke>\n${fence}`;
  const frames = ["执行：\n", ...call.match(/.{1,4}/gs), "完成。"];
  const { gate, shown } = run(frames);
  assert.equal(shown, "执行：\n", "only the prose around the call survives");
  assert.equal(gate.mode, "tool");
});

test("the exact marker still wins when both forms match at the same offset", () => {
  const call = `${TOOL_CALL_OPEN}[{"name":"bash","arguments":{"command":"id"}}]${TOOL_CALL_CLOSE}`;
  const { gate } = run([call]);
  assert.equal(gate.marker.open, TOOL_CALL_OPEN, "the longer open owns the offset");
  assert.ok(gate.payload().body.startsWith('[{"name"'));
});

test("a near-miss open that never closes returns its span as prose", () => {
  const gate = new MarkerGate(new TextChannel());
  let out = gate.push("前文。");
  out += gate.push(TOOL_CALL_OPEN_NEAR_MISS + "x".repeat(RAW_CALL_CAP + 10));
  assert.equal(gate.mode, "text", "past the cap the gate is back in text mode");
  assert.ok(out.includes("前文。"));
  assert.ok(out.includes("x"), "the held span is handed back rather than dropped");
});

test("text after the closing marker is reported instead of dropped", () => {
  const frames = [`${TOOL_CALL_OPEN}[{"name":"bash","arguments":{"command":"ls"}}]${TOOL_CALL_CLOSE}`, "完成。"];
  const { gate } = run(frames);
  assert.equal(gate.payload().trailing, "完成。");
});

test("a long stream is reproduced byte for byte", () => {
  const full = Array.from({ length: 4000 }, (_, i) => `第${i}句。`).join("");
  const frames = full.match(/[\s\S]{1,3}/g);
  const { shown, flushed, channel } = run(frames);
  assert.equal(channel.text, full);
  assert.equal(shown + flushed, full);
});

test("snapshots and deltas mixed in one stream still add up", () => {
  const frames = ["甲", "乙", "甲乙丙", "丁", "甲乙丙丁戊"];
  const { channel, shown, flushed } = run(frames);
  assert.equal(channel.text, "甲乙丙丁戊");
  assert.equal(shown + flushed, "甲乙丙丁戊");
});

test("LongCat's own XML block is captured, not printed as text", () => {
  const block = `${LONGCAT_OPEN}bash\n<longcat_arg_key>command</longcat_arg_key>\n<longcat_arg_value>ls -la</longcat_arg_value>\n${LONGCAT_CLOSE}`;
  const frames = ["看一眼目录。", ...block.match(/[\s\S]{1,3}/g)];
  const { gate, shown, flushed } = run(frames);
  assert.equal(shown + flushed, "看一眼目录。");
  assert.equal(gate.mode, "tool");
  const { open, body } = gate.payload();
  assert.equal(open, LONGCAT_OPEN);
  assert.match(body, /ls -la/);
});

test("the earliest marker wins when both are present", () => {
  const text = `${LONGCAT_OPEN}bash\n<longcat_arg_value>x</longcat_arg_value>${LONGCAT_CLOSE}`;
  const { gate } = run([text, TOOL_CALL_OPEN]);
  assert.equal(gate.payload().open, LONGCAT_OPEN);
});

test("DeepSeek's DSML block is captured too", () => {
  const block = `${DSML_OPEN}\n${"<\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke name=\"dsh_bash\">"}\n${DSML_CLOSE}`;
  const frames = ["先执行。", ...block.match(/[\s\S]{1,4}/g)];
  const { gate, shown, flushed } = run(frames);
  assert.equal(shown + flushed, "先执行。");
  assert.equal(gate.payload().open, DSML_OPEN);
});

test("text that cannot be the start of a marker is published at once", () => {
  const { gate } = run([]);  // fresh channel for direct pushes
  const first = gate.push("第一句话。");
  assert.equal(first, "第一句话。", "nothing is held back when no marker is possible");
  assert.equal(gate.push("第二句"), "第二句");
});

test("only the ambiguous tail waits", () => {
  const gate = new MarkerGate(new TextChannel());
  assert.equal(gate.push("看这里 <<<catpaw"), "看这里 ", "the partial marker stays back");
  assert.equal(gate.push("X"), "<<<catpawX", "a character that breaks the prefix releases it");
});

test("a marker still split across frames is caught after the adaptive hold", () => {
  const call = `${TOOL_CALL_OPEN}[{"name":"bash","arguments":{"command":"ls"}}]${TOOL_CALL_CLOSE}`;
  const frames = ["先说一句。", ...call.match(/[\s\S]{1,2}/g)];
  const { gate, shown, flushed } = run(frames);
  assert.equal(shown + flushed, "先说一句。");
  assert.equal(gate.mode, "tool");
  assert.equal(JSON.parse(gate.payload().body)[0].name, "bash");
});

test("extractCompletedCalls reports each finished call object once, in order", () => {
  const body = '[{"name":"bash","arguments":{"command":"ls"}},{"name":"read","arguments":{"file_path":"/a"}}]';
  const { calls, nextCursor } = extractCompletedCalls(body);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].raw, '{"name":"bash","arguments":{"command":"ls"}}');
  assert.equal(calls[1].raw, '{"name":"read","arguments":{"file_path":"/a"}}');
  // nothing is left unfinished past the finished objects
  assert.equal(extractCompletedCalls(body, nextCursor).calls.length, 0);
});

test("extractCompletedCalls holds back an unbalanced object for the next batch", () => {
  const object = '{"name":"bash","arguments":{"command":"ls"}}';
  const full = `[${object}]`;
  // the object has not balanced yet: its final brace is still to come
  const partial = `[${object.slice(0, object.length - 1)}`;
  const step1 = extractCompletedCalls(partial);
  assert.equal(step1.calls.length, 0, "an object that has not balanced yet is not finished");
  // resume from where the first pass stopped; the now-completed object is found
  const step2 = extractCompletedCalls(full, step1.nextCursor);
  assert.equal(step2.calls.length, 1);
  assert.equal(step2.calls[0].raw, object);
});

test("extractCompletedCalls ignores a brace inside a string and nested arrays", () => {
  const body = '[{"name":"bash","arguments":{"command":"echo }","todos":[1,2,{"k":"v"}]}}]';
  const { calls } = extractCompletedCalls(body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].raw, body.slice(1, body.length - 1));
  assert.match(calls[0].raw, /todos/);
});

test("extractCompletedCalls tolerates a fenced wrapper around the array", () => {
  const body = "```json\n[{\"name\":\"bash\",\"arguments\":{\"command\":\"pwd\"}}]\n```";
  const { calls } = extractCompletedCalls(body);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].raw), { name: "bash", arguments: { command: "pwd" } });
});

/* ------------------------------------------------------------------ *
 * splitTrailingBlocks
 * ------------------------------------------------------------------ */

test("splitTrailingBlocks returns a single text segment when no marker is present", () => {
  const segs = splitTrailingBlocks("just some plain text");
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, "text");
  assert.equal(segs[0].content, "just some plain text");
});

test("splitTrailingBlocks returns an empty array for empty or undefined input", () => {
  assert.deepEqual(splitTrailingBlocks(""), []);
  assert.deepEqual(splitTrailingBlocks(undefined), []);
  assert.deepEqual(splitTrailingBlocks(null), []);
});

test("splitTrailingBlocks extracts one complete marker block with text before and after", () => {
  const blockBody = '[{"name":"bash","arguments":{"command":"ls"}}]';
  const input = `before${TOOL_CALL_OPEN}${blockBody}${TOOL_CALL_CLOSE}after`;
  const segs = splitTrailingBlocks(input);
  assert.equal(segs.length, 3);
  assert.deepEqual({ kind: segs[0].kind, content: segs[0].content }, { kind: "text", content: "before" });
  assert.equal(segs[1].kind, "block");
  assert.equal(segs[1].content, blockBody);
  assert.equal(segs[2].kind, "text");
  assert.equal(segs[2].content, "after");
});

test("splitTrailingBlocks extracts multiple consecutive marker blocks", () => {
  const b1 = '[{"name":"read","arguments":{"file_path":"/a"}}]';
  const b2 = '[{"name":"grep","arguments":{"pattern":"x"}}]';
  const b3 = '[{"name":"write","arguments":{"file_path":"/b"}}]';
  const input = `t1${TOOL_CALL_OPEN}${b1}${TOOL_CALL_CLOSE}t2${TOOL_CALL_OPEN}${b2}${TOOL_CALL_CLOSE}t3${TOOL_CALL_OPEN}${b3}${TOOL_CALL_CLOSE}t4`;
  const segs = splitTrailingBlocks(input);
  // text + 3 blocks + text
  assert.equal(segs.length, 7);
  assert.equal(segs[0].content, "t1");
  assert.equal(segs[1].kind, "block");
  assert.equal(segs[1].content, b1);
  assert.equal(segs[2].content, "t2");
  assert.equal(segs[3].kind, "block");
  assert.equal(segs[3].content, b2);
  assert.equal(segs[4].content, "t3");
  assert.equal(segs[5].kind, "block");
  assert.equal(segs[5].content, b3);
  assert.equal(segs[6].content, "t4");
});

test("splitTrailingBlocks marks a trailing block without close as truncated", () => {
  const blockBody = '[{"name":"bash","arguments":{"command":"echo hi"}';
  const input = `pre${TOOL_CALL_OPEN}${blockBody}`;
  const segs = splitTrailingBlocks(input);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].content, "pre");
  assert.equal(segs[1].kind, "block");
  assert.equal(segs[1].truncated, true);
  assert.equal(segs[1].content, blockBody);
});

test("splitTrailingBlocks ignores text that merely contains the marker as a substring inside a block", () => {
  // A marker inside a JSON string value is not a real block boundary;
  // the scanner treats it as part of the block body.
  const blockBody = `[{"name":"bash","arguments":{"command":"echo ${TOOL_CALL_OPEN}"}}]`;
  const input = `${TOOL_CALL_OPEN}${blockBody}${TOOL_CALL_CLOSE}`;
  const segs = splitTrailingBlocks(input);
  // The whole thing is one block (the inner marker is inside the outer block's body)
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, "block");
});

test("rawCallVerdict: a balanced call list is a call, open spans are not settled", () => {
  const list = '[{"name":"dsh_bash","arguments":{"command":"ls"}}]';
  assert.deepEqual(rawCallVerdict(list), { kind: "call", end: list.length });
  assert.equal(rawCallVerdict(list.slice(0, list.length - 1)).kind, "undetermined");
  assert.equal(rawCallVerdict('[{"na').kind, "undetermined");
});

test("rawCallVerdict: non-call shapes settle as not-call", () => {
  assert.equal(rawCallVerdict("[]").kind, "not-call", "empty array");
  assert.equal(rawCallVerdict("[1, 2, 3]").kind, "not-call", "primitives");
  assert.equal(rawCallVerdict("[[\"a\"]]").kind, "not-call", "nested array first element");
  assert.equal(rawCallVerdict('[{"id":1,"seq":"x"}]').kind, "not-call", "no name-like key");
  assert.equal(rawCallVerdict('[{"id":1}]').kind, "not-call", "key set without a name-like key");
  // a name-like key deeper than the first element still confirms the shape
  assert.deepEqual(rawCallVerdict('[{"a":{"name":"x"}}]').kind, "call");
  // the tool/toolName spellings count too
  assert.equal(rawCallVerdict('[{"tool":"dsh_read"}]').kind, "call");
});

test("the gate holds a bare call list back until it balances, then hands it over", () => {
  const call = '[{"name":"dsh_bash","arguments":{"command":"ls"}}]';
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  let shown = gate.push("我来运行");
  shown += gate.push("命令。");
  assert.equal(shown, "我来运行命令。", "prose before the list publishes as it arrives");
  const frames = call.match(/.{1,4}/gs) ?? [];
  for (const frame of frames.slice(0, -1)) {
    shown += gate.push(frame);
    assert.equal(gate.rawCandidate()?.balanced, false, "the open list is not settled yet");
  }
  shown += gate.push(frames.at(-1));
  const cand = gate.rawCandidate();
  assert.equal(cand?.balanced, true);
  assert.equal(cand?.text, call, "the balanced span is the whole list, nothing more");
  assert.equal(shown, "我来运行命令。", "the list itself never printed");
  gate.consumeRaw();
  shown += gate.push(" 完成。");
  shown += gate.flush();
  assert.equal(shown, "我来运行命令。 完成。", "text after the consumed list resumes");
});

test("a bare list that is not a call releases back to prose", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  let shown = gate.push("数据是 [1, 2, 3]，");
  assert.equal(shown, "数据是 [1, 2, 3]，", "a primitive list settles not-call and publishes");
  shown += gate.push("还有 [\"a\", \"b\"]。");
  assert.equal(shown + gate.flush(), "数据是 [1, 2, 3]，还有 [\"a\", \"b\"]。");
  assert.equal(gate.rawCandidate(), null, "no call candidate survives");
});

test("a call-shaped list whose name resolves to nothing stays prose", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  const data = '[{"id":1,"name":"some-record"}]';
  let shown = "";
  for (const frame of data.match(/.{1,5}/gs) ?? []) shown += gate.push(frame);
  const cand = gate.rawCandidate();
  assert.equal(cand?.balanced, true, "the shape scan confirms on the name key");
  // the bridge (parse + tool-availability filter) is what releases this; the
  // gate alone only exposes the span
  gate.releaseRaw();
  shown += gate.flush();
  assert.equal(shown, data);
});

test("a structured-call echo is swallowed by the flush, not printed", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  const raw = '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]';
  let shown = "";
  for (const frame of raw.match(/.{1,4}/gs) ?? []) shown += gate.push(frame);
  gate.markRawDiscard();
  assert.equal(shown, "", "the echo stays held while the discard is pending");
  assert.equal(gate.flush(true), "", "the echo is dropped");
  assert.equal(gate.flush(false), "", "nothing else remained");
});

test("a raw-discard flush keeps the prose around the JSON span, not just empty", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  const json = '[{"name":"dsh_bash","arguments":{"command":"ls"}}]';
  let shown = gate.push("Now I check the logs.");
  assert.equal(shown, "Now I check the logs.", "prose before the list publishes as it arrives");
  for (const frame of json.match(/.{1,4}/gs) ?? []) shown += gate.push(frame);
  assert.equal(shown, "Now I check the logs.", "the balanced list stays held back");
  const post = " Done.";
  shown += gate.push(post);
  assert.equal(shown, "Now I check the logs.", "the prose after the list stays unpublished");
  gate.markRawDiscard();
  const out = gate.flush(true);
  assert.equal(out, post, "the flush drops only the JSON span, keeping the prose after it");
  assert.notEqual(out, "", "the old bug dropped the whole tail and returned empty");
});

test("without a raw discard, flush still publishes the full unpublished tail", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  const json = '[{"name":"dsh_bash","arguments":{"command":"ls"}}]';
  gate.push("Now I check the logs.");
  for (const frame of json.match(/.{1,4}/gs) ?? []) gate.push(frame);
  gate.push(" Done.");
  const out = gate.flush(false);
  assert.equal(out, json + " Done.", "the non-drop path returns the whole unpublished tail");
});

test("a raw call span past the 32KB cap settles not-call and publishes as prose", () => {
  // The shape is a genuine call list (first element carries a name key); the
  // only thing that can rule it out is the RAW_CALL_CAP.
  const skeleton = `[{"name":"dsh_bash","arguments":{"command":""}}]`;
  const json = `[{"name":"dsh_bash","arguments":{"command":"${"a".repeat(RAW_CALL_CAP + 1 - skeleton.length)}"}}]`;
  assert.equal(json.length, RAW_CALL_CAP + 1, "the span is exactly one character past the cap");
  // Exactly at the cap the span is still open: the first element confirmed
  // the name shape and is waiting for the `]`
  assert.equal(rawCallVerdict(json.slice(0, RAW_CALL_CAP)).kind, "undetermined", "exactly at the cap it is still held");
  assert.deepEqual(rawCallVerdict(json), { kind: "not-call" }, "past the cap the span is prose");

  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  let shown = gate.push("我来运行。");
  const frames = json.match(/.{1,500}/gs) ?? [];
  for (const frame of frames.slice(0, -1)) {
    shown += gate.push(frame);
    assert.equal(shown, "我来运行。", "the open span stays held back");
  }
  shown += gate.push(frames.at(-1));
  assert.equal(shown, "我来运行。" + json, "past the cap the whole span publishes as prose");
  assert.equal(gate.rawCandidate(), null, "no call candidate survives the cap");
});

test("rawObjectCallVerdict: a single-object bare call and its not-call shapes", () => {
  const call = '{"name":"x","arguments":{}}';
  assert.deepEqual(rawObjectCallVerdict(call), { kind: "call", end: call.length }, "name + arguments confirm the object");
  assert.equal(rawObjectCallVerdict('{"name":"x"}').kind, "not-call", "no arguments key");
  assert.equal(rawObjectCallVerdict('{"arguments":{}}').kind, "not-call", "no name key");
  assert.equal(rawObjectCallVerdict('{"id":1,"name":"x"}').kind, "not-call", "a top-level name key but no arguments key");
  assert.equal(rawObjectCallVerdict('{"na').kind, "undetermined", "an open object is not settled");
  assert.equal(rawObjectCallVerdict("{x:1}").kind, "not-call", "an unquoted key is not JSON");
  const tool = '{"tool":"dsh_read","input":{"a":1}}';
  assert.equal(rawObjectCallVerdict(tool).kind, "call", "the tool + input spellings confirm it too");
  assert.equal(rawObjectCallVerdict("[]").kind, "not-call", "the root is not an object");
  assert.equal(rawObjectCallVerdict("42").kind, "not-call", "the root is not an object");
  // an arguments key nested deeper than the root never confirms the shape
  assert.equal(rawObjectCallVerdict('{"name":"x","wrap":{"args":1}}').kind, "not-call", "inner-depth keys do not count");
  // braces inside a string value do not disturb the depth scan; the stray
  // unquoted character that follows settles not-call (the inner braces are ignored)
  assert.equal(rawObjectCallVerdict('{"a":"{"b":"}"c"}').kind, "not-call", "string braces ignored, unquoted char settles");
});

test("the gate holds a bare object call back until it balances, then hands it over", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  let shown = gate.push("我先运行。");
  assert.equal(shown, "我先运行。", "prose before the object publishes as it arrives");
  const object = '{"name":"dsh_bash","arguments":{"command":"ls"}}';
  const frames = object.match(/.{1,4}/gs) ?? [];
  for (const frame of frames.slice(0, -1)) {
    shown += gate.push(frame);
    const cand = gate.rawCandidate();
    assert.ok(cand, "an object candidate is raised while the span is open");
    assert.equal(cand.balanced, false, "the open object is not settled yet");
  }
  shown += gate.push(frames.at(-1));
  const cand = gate.rawCandidate();
  assert.equal(cand.balanced, true, "the closed object balances");
  assert.equal(cand.text, object, "the balanced span is the whole object, nothing more");
  assert.equal(shown, "我先运行。", "the object itself never printed");
  gate.consumeRaw();
  shown += gate.push(" 完成。");
  shown += gate.flush();
  assert.equal(shown, "我先运行。 完成。", "text after the consumed object resumes");
});

test("a bare object that is not a call releases back to prose", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  let shown = gate.push("数据是 {id: 1}，");
  assert.equal(shown, "数据是 {id: 1}，", "a not-call object settles and publishes");
  shown += gate.push("还有 {a, b}。");
  assert.equal(shown + gate.flush(), "数据是 {id: 1}，还有 {a, b}。");
  assert.equal(gate.rawCandidate(), null, "no call candidate survives");
});

/* ------------------------------------------------------------------ *
 * The hot-path refactor: frontier-limited marker scan, KMP pending
 * tail, tail-windowed slicing. These pin the BEHAVIOR the old whole-
 * text implementations guaranteed (byte-exact publishes, exact hold
 * lengths) on the new code paths, plus the two regressions the
 * refactor had to avoid: a marker arriving behind a held raw span, and
 * a discarded marker being re-found forever.
 * ------------------------------------------------------------------ */

/** The old adaptive hold, kept as the reference oracle. */
function referencePending(text, markers) {
  let waiting = 0;
  for (const marker of markers) {
    const open = marker.open;
    const longest = Math.min(open.length - 1, text.length);
    for (let length = longest; length > waiting; length -= 1) {
      if (text.endsWith(open.slice(0, length))) {
        waiting = length;
        break;
      }
    }
  }
  return waiting;
}

const MARKER_SET = [
  { open: TOOL_CALL_OPEN, close: TOOL_CALL_CLOSE },
  { open: LONGCAT_OPEN, close: LONGCAT_CLOSE },
  { open: DSML_OPEN, close: DSML_CLOSE },
];

/** Deterministic PRNG so the big regression streams are reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("the frontier scan catches a marker that arrives far past a published region", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  // 3.5KB of prose in 2-char frames: the published region is kilobytes long
  // when the marker starts, so a scan that only looked at a fixed window
  // behind the publish cursor would miss a marker start up to the window
  // size behind the frontier.
  const prose = "这是用于测试的前沿扫描散文。".repeat(250); // 3500 chars
  for (let i = 0; i < prose.length; i += 2) gate.push(prose.slice(i, i + 2));
  const call = `[{"name":"dsh_bash","arguments":{"command":"${"x".repeat(4000)}"}}]`;
  const full = TOOL_CALL_OPEN + call + TOOL_CALL_CLOSE;
  for (const ch of full) gate.push(ch); // one character at a time
  assert.equal(gate.mode, "tool", "the marker committed despite the long published region");
  assert.equal(gate.markerIndex, prose.length, "committed at the marker's true start");
  assert.equal(gate.channel.text.slice(0, prose.length), prose, "the prose region is intact");
});

test("a marker behind a held raw span is still found (frontier is independent of emitted)", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  gate.push("[{\"id\":"); // open array, first element still open: held, emitted clamped at 0
  assert.ok(gate.rawStart === 0, "the raw candidate is raised and held");
  const full = TOOL_CALL_OPEN + '[{"name":"dsh_read","arguments":{}}]' + TOOL_CALL_CLOSE;
  let head = null;
  for (const ch of full) {
    const piece = gate.push(ch);
    if (piece) head = piece; // tool-mode drains return ""; exactly one drain publishes
  }
  // The moment the marker completes, everything held before it (the open raw
  // span) publishes as the head, and the gate commits to the marker.
  assert.equal(gate.mode, "tool");
  assert.equal(gate.markerIndex, 7, "the marker behind the held span was found at its start ([{\"id\": is 7 chars)");
  assert.equal(head, "[{\"id\":", "the held span is handed over as the head, not lost");
  const { body } = gate.payload();
  assert.deepEqual(JSON.parse(body), [{ name: "dsh_read", arguments: {} }]);
});

test("discardMarker advances the frontier so a dropped marker is not re-found", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  const blockA = TOOL_CALL_OPEN + '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' + TOOL_CALL_CLOSE;
  const blockB = TOOL_CALL_OPEN + '[{"name":"dsh_read","arguments":{"file_path":"/b"}}]' + TOOL_CALL_CLOSE;
  gate.push("前文。" + blockA);
  assert.equal(gate.mode, "tool");
  gate.discardMarker(); // the structured-echo path: the prose marker is dropped
  assert.equal(gate.mode, "text");
  gate.push(blockB + "后文。");
  assert.equal(gate.mode, "tool", "the second marker committed");
  const { body } = gate.payload();
  assert.deepEqual(JSON.parse(body), [{ name: "dsh_read", arguments: { file_path: "/b" } }],
    "the payload is the SECOND block: a dropped marker is never re-found (no discard loop)");
});

test("the KMP pending tail equals the reference hold on every marker-prefix tail", () => {
  // NOTE: every stream is prefixed with "甲乙" and fed char-by-char: a
  // single-character frame that EQUALS the whole channel is a documented
  // retransmit (dropped), so the first frames of a bare marker prefix
  // ("<", "<", …) would never enter the channel. The prefix keeps the
  // channel ≥ 2 chars, so every following 1-char frame is a real delta.
  const feedCharwise = (s, markers) => {
    const probe = new TextChannel();
    const g = new MarkerGate(probe, markers);
    let shown = "";
    for (const ch of s) shown += g.push(ch);
    return shown;
  };
  // Every prefix of every marker open, plus pseudo-prefixes that break one
  // character before the end: the hold must be exactly the reference value.
  const cases = [];
  for (const marker of MARKER_SET) {
    for (let k = 1; k < marker.open.length; k += 1) cases.push(marker.open.slice(0, k));
    cases.push(marker.open.slice(0, marker.open.length - 1) + "Z");
  }
  cases.push("<<<catpaw_tool_ca", "甲乙丙丁戊己庚辛壬癸");
  for (const tail of cases) {
    const s = "甲乙" + tail;
    const shown = feedCharwise(s, MARKER_SET);
    const expect = referencePending(s, MARKER_SET);
    assert.equal(s.length - shown.length, expect, `hold for …${tail}`);
  }
  // A COMPLETE marker open at the tail is not a pending hold — it commits to
  // tool mode and everything from its start stays unpublished. Pin that too
  // (the bracket open's `[` also raises the raw-candidate path, so use the
  // default marker set where the clamp and the KMP pending compose).
  {
    const s = "甲乙" + BRACKET_OPEN;
    const probe = new TextChannel();
    const g = new MarkerGate(probe, DEFAULT_MARKERS);
    let shown = "";
    for (const ch of s) shown += g.push(ch);
    assert.equal(g.mode, "tool", "a complete bracket open commits, it is not a hold");
    assert.equal(g.markerIndex, 2, "committed at the bracket's start");
    assert.equal(shown, "甲乙", "nothing after the marker start is published as text");
  }
  // And a randomized sweep: 400 deterministic tails over an alphabet that
  // can spell any marker prefix fragment (no brackets, so no raw clamp).
  const rand = mulberry32(0xC0FFEE);
  const alphabet = "甲乙丙丁xyz019<>==+-《。、，";
  for (let n = 0; n < 400; n += 1) {
    let s = "甲乙";
    const len = 1 + Math.floor(rand() * 40);
    for (let i = 0; i < len; i += 1) s += alphabet[Math.floor(rand() * alphabet.length)];
    const shown = feedCharwise(s, MARKER_SET);
    assert.equal(s.length - shown.length, referencePending(s, MARKER_SET), `random hold #${n}`);
  }
});

test("a repeated frame never advances the frontier or the KMP state", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  const t = "甲乙丙丁" + TOOL_CALL_OPEN.slice(0, 5); // ends mid-marker-prefix
  let shown = gate.push(t);
  assert.equal(shown, "甲乙丙丁", "the 5-char marker prefix tail is held back, prose publishes");
  assert.equal(gate.push(t), "", "a full retransmit of what the channel already holds adds nothing");
  shown += gate.push(TOOL_CALL_OPEN.slice(5)); // the rest of the open marker
  assert.equal(gate.mode, "tool", "the marker that kept arriving still commits after the repeat");
  assert.equal(gate.markerIndex, 4, "committed at the true start, not drifted by the repeat");
  assert.equal(shown, "甲乙丙丁", "nothing of the marker prefix leaked into the text");
});

test("a snapshot frame after a long delta stream publishes exactly the extension", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  const head = "流式增量文本。".repeat(1250); // 12,500 chars of deltas
  for (let i = 0; i < head.length; i += 4) gate.push(head.slice(i, i + 4));
  const extension = "快照扩展段。" + TOOL_CALL_OPEN + '[{"name":"dsh_bash","arguments":{}}]' + TOOL_CALL_CLOSE;
  const full = head + extension;
  gate.push(full); // one cumulative snapshot carrying the extension
  assert.equal(channel.text, full, "the channel holds the full text byte-exactly");
  assert.equal(gate.mode, "tool", "a marker inside the snapshot extension commits at its position");
  assert.equal(gate.markerIndex, head.length + "快照扩展段。".length);
});

test("a 200K-character mixed stream publishes byte-exactly", () => {
  const rand = mulberry32(0x5EED);
  const alphabet = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳未申酉戌亥".split("");
  const parts = [];
  for (let segment = 0; segment < 25; segment += 1) {
    let prose = "";
    const n = 7000 + Math.floor(rand() * 2000);
    for (let i = 0; i < n; i += 1) prose += alphabet[Math.floor(rand() * alphabet.length)];
    parts.push(prose);
    if (segment % 5 === 2) {
      // a not-call JSON data segment: settles and releases back to prose
      parts.push(` 数据是 [{"id":${segment},"seq":"s${segment}"}]，`);
    }
  }
  const full = parts.join("");
  assert.ok(full.length >= 100000, "the regression stream is at least 100K characters");
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  let shown = "";
  for (let i = 0; i < full.length; i += 1) shown += gate.push(full[i]); // 1-char frames
  shown += gate.flush();
  assert.equal(channel.text, full, "the channel is byte-exact");
  assert.equal(shown, full, "shown + flushed reproduces the whole stream (not-call spans release back to prose)");
});

/* ------------------------------------------------------------------ *
 * The streaming marker-block scanner (extractStreamingCalls): a call
 * object reports open / args / close while it is being written, instead
 * of waiting for its braces to balance (the B1 half of the live
 * tool-card work; the settle path keeps extractCompletedCalls).
 * ------------------------------------------------------------------ */

/** Feed a body in `step`-character frames, collecting every frame's events. */
function feedFrames(body, state, step = 3) {
  const events = [];
  for (let i = step; i < body.length; i += step) {
    events.push(...extractStreamingCalls(body.slice(0, i), state));
  }
  events.push(...extractStreamingCalls(body, state));
  return events;
}

test("extractStreamingCalls: a single call object streams open, args, close in 3-char frames", () => {
  const body = `[{"name":"dsh_bash","arguments":{"command":"ls"}}]`;
  const state = callStreamState();
  const events = feedFrames(body, state, 3);
  const opens = events.filter((e) => e.kind === "open");
  const args = events.filter((e) => e.kind === "args");
  const closes = events.filter((e) => e.kind === "close");
  assert.equal(opens.length, 1);
  assert.equal(opens[0].name, "dsh_bash");
  assert.equal(opens[0].argsText, "", "the regular key order opens the card before the arguments value is written");
  assert.ok(events.indexOf(opens[0]) < events.indexOf(args[0]), "the open event leads the stream");
  assert.ok(events.indexOf(closes[0]) > events.indexOf(args.at(-1)), "the close event ends it");
  assert.ok(args.length >= 1, "the arguments value streams in as it is written");
  for (const e of args) assert.ok(e.raw.length > 0, "an args event is always a non-empty increment");
  assert.equal(args.map((e) => e.raw).join(""), `{"command":"ls"}`, "the args increments reconstruct the value verbatim");
  assert.equal(closes.length, 1);
  const ref = extractCompletedCalls(body).calls[0];
  assert.equal(closes[0].start, ref.start);
  assert.equal(closes[0].end, ref.end);
  assert.equal(closes[0].raw, ref.raw, "the close span is the whole object, byte-identical to the settle path");
  for (const e of events) assert.equal(e.start, ref.start, "every event carries the object's start coordinate");
});

test("extractStreamingCalls: two call objects — the first close precedes the second open", () => {
  const body = `[{"name":"dsh_read","arguments":{"file_path":"/a"}},{"name":"dsh_bash","arguments":{"command":"ls"}}]`;
  const state = callStreamState();
  const events = feedFrames(body, state, 3);
  const ref = extractCompletedCalls(body).calls;
  const close1 = events.find((e) => e.kind === "close" && e.start === ref[0].start);
  const open2 = events.find((e) => e.kind === "open" && e.start === ref[1].start);
  assert.ok(close1 && open2, "both objects report their events");
  assert.ok(events.indexOf(close1) < events.indexOf(open2), "card 1's close frame comes before card 2's open frame");
  assert.equal(close1.end, ref[0].end);
  assert.equal(close1.raw, ref[0].raw, "card 1's span is its own object");
  const close2 = events.find((e) => e.kind === "close" && e.start === ref[1].start);
  assert.equal(close2.end, ref[1].end);
  assert.equal(close2.raw, ref[1].raw, "card 2's span is its own object");
});

test("extractStreamingCalls: a fenced wrapper changes nothing about the events", () => {
  const inner = `[{"name":"dsh_bash","arguments":{"command":"pwd"}}]`;
  const off = "```json\n".length;
  const plain = feedFrames(inner, callStreamState(), 3);
  const fenced = feedFrames("```json\n" + inner + "\n```", callStreamState(), 3);
  // The fence is skipped as inter-object noise: same event kinds in the
  // same order, byte-identical raws, coordinates shifted by the fence
  // prefix. Only the args chunk count may differ — the 3-char frame grid
  // is not fence-aligned, so the same value text splits into a different
  // number of frames.
  // Collapse the args chunks: how the value text splits across frames is a
  // frame-boundary artifact, not a semantic difference.
  const shape = (evts) =>
    evts.map((e) => e.kind).reduce((acc, k) => (acc[acc.length - 1] === k ? acc : acc.concat(k)), []).join(" ");
  assert.equal(shape(plain), "open args close", "the plain body shapes as open, args, close");
  assert.equal(shape(fenced), shape(plain), "the fenced body shapes identically (the fence is skipped as noise)");
  const openP = plain.find((e) => e.kind === "open");
  const openF = fenced.find((e) => e.kind === "open");
  assert.equal(openF.name, openP.name);
  assert.equal(openF.argsText, openP.argsText);
  assert.equal(openF.start, openP.start + off, "the coordinates shift by the fence offset");
  assert.equal(fenced.filter((e) => e.kind === "args").map((e) => e.raw).join(""),
    plain.filter((e) => e.kind === "args").map((e) => e.raw).join(""), "the args value reconstructs identically");
  const closeP = plain.find((e) => e.kind === "close");
  const closeF = fenced.find((e) => e.kind === "close");
  assert.equal(closeF.raw, closeP.raw, "the close span is byte-identical, only the coordinates shift");
  assert.equal(closeF.start, closeP.start + off);
  assert.equal(closeF.end, closeP.end + off);
  for (const e of fenced.filter((ev) => ev.kind === "args")) assert.equal(e.start, closeP.start + off);
});

test("extractStreamingCalls: an arguments-before-name key order hands the written value to the open event", () => {
  const value = `{"a":1}`;
  const body = `[{"arguments":${value},"name":"dsh_bash"}]`;
  const state = callStreamState();
  const events = feedFrames(body, state, 3);
  const openIdx = events.findIndex((e) => e.kind === "open");
  assert.ok(openIdx >= 0, "the name still opens the card");
  const open = events[openIdx];
  assert.equal(open.name, "dsh_bash");
  assert.equal(open.argsText, value, "the value already written before the name closed rides the open event");
  assert.equal(events.slice(0, openIdx).filter((e) => e.kind === "args").length, 0,
    "no args event may fire before the open, or it would duplicate argsText");
  const postArgs = events.slice(openIdx + 1).filter((e) => e.kind === "args").map((e) => e.raw).join("");
  assert.equal(open.argsText + postArgs, value, "argsText plus the later args events cover the value exactly once");
  const close = events.find((e) => e.kind === "close");
  assert.equal(close.raw, `{"arguments":${value},"name":"dsh_bash"}`, "the close span is still the whole object");
});

test("extractStreamingCalls: an object without a name-like key is consumed silently, later calls still stream", () => {
  const body = `[{"id":1},{"name":"dsh_read","arguments":{"file_path":"/a"}}]`;
  const state = callStreamState();
  const events = feedFrames(body, state, 3);
  assert.equal(state.cursor, body.length, "the cursor advanced past the silently consumed object");
  assert.equal(events.filter((e) => e.start === 1).length, 0, "the prose object reports zero events");
  const open = events.find((e) => e.kind === "open");
  assert.equal(open.name, "dsh_read", "a real call after the prose object still streams");
  const close = events.find((e) => e.kind === "close");
  assert.equal(close.raw, `{"name":"dsh_read","arguments":{"file_path":"/a"}}`);
});

test("extractStreamingCalls: braces and escaped quotes inside string values do not disturb the balance", () => {
  const argsValue = JSON.stringify({ command: 'a}b"c[d]' });
  const obj = `{"name":"dsh_bash","arguments":${argsValue}}`;
  const body = `[${obj}]`;
  const state = callStreamState();
  const events = feedFrames(body, state, 3);
  const open = events.find((e) => e.kind === "open");
  assert.equal(open.name, "dsh_bash");
  const close = events.find((e) => e.kind === "close");
  assert.equal(close.raw, obj, "the span is intact despite the braces, brackets and the escaped quote inside the string");
  assert.equal(close.end, 1 + obj.length);
  assert.equal(events.filter((e) => e.kind === "args").map((e) => e.raw).join(""), argsValue,
    "the args increments still reconstruct the value verbatim");
  assert.deepEqual(extractCompletedCalls(body).calls.map((c) => c.raw), [obj], "the settle path agrees on the same span");
});

test("extractStreamingCalls: a resumed object never re-opens, and its close carries the full span", () => {
  const obj = `{"name":"dsh_grep","arguments":{"pattern":"acme"}}`;
  const body = `[${obj}]`;
  const state = callStreamState();
  const events = [];
  const cut = 19; // ends just past the name value's closing quote (body index 18)
  events.push(...extractStreamingCalls(body.slice(0, cut), state));
  assert.equal(events.filter((e) => e.kind === "open").length, 1, "the open fired in the first frames");
  for (let stall = 0; stall < 3; stall += 1) {
    events.push(...extractStreamingCalls(body.slice(0, cut), state)); // a repeated, non-growing frame
  }
  assert.equal(events.filter((e) => e.kind === "open").length, 1, "a resumed object never re-opens");
  events.push(...extractStreamingCalls(body.slice(0, 35), state));
  assert.equal(events.filter((e) => e.kind === "close").length, 0, "still open at 35 characters");
  events.push(...extractStreamingCalls(body, state));
  const close = events.find((e) => e.kind === "close");
  assert.equal(close.raw, obj, "the resumed close span is the whole object");
  assert.equal(close.end, 1 + obj.length);
  assert.equal(events.filter((e) => e.kind === "args").map((e) => e.raw).join(""), `{"pattern":"acme"}`,
    "the args increments across the resume still reconstruct the value verbatim");
});

test("extractStreamingCalls: balanced close spans equal extractCompletedCalls' spans byte-for-byte", () => {
  const rand = mulberry32(0x51A7); // fixed seed: the differential is reproducible
  const noise = [",", " , ", ",\n"];
  const stringForm = () => {
    switch (Math.floor(rand() * 3)) {
      case 0:
        return JSON.stringify(`v${Math.floor(rand() * 999)}`);
      case 1:
        return JSON.stringify(`a}b[${Math.floor(rand() * 10)}]c`); // braces and brackets inside the string
      default:
        return JSON.stringify(`x\\y${String.fromCharCode(65 + Math.floor(rand() * 26))}"`); // an escaped backslash and quote
    }
  };
  const argForm = () => {
    switch (Math.floor(rand() * 5)) {
      case 0:
        return `{${Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, k) => `"k${k}":${stringForm()}`).join(",")}}`;
      case 1:
        return `[${Array.from({ length: Math.floor(rand() * 4) }, () => Math.floor(rand() * 100)).join(",")}]`;
      case 2:
        return stringForm();
      case 3:
        return String(Math.floor(rand() * 1000));
      default:
        return rand() < 0.5 ? "true" : "null";
    }
  };
  for (let n = 0; n < 24; n += 1) {
    const count = 1 + Math.floor(rand() * 4);
    let inner = "";
    for (let k = 0; k < count; k += 1) {
      inner += `{"name":"dsh_t${k}","arguments":${argForm()}}`;
      if (k < count - 1) inner += noise[Math.floor(rand() * noise.length)];
    }
    let body = `[${inner}]`;
    if (rand() < 0.4) body = "```json\n" + body + "\n```";
    const state = callStreamState();
    const closes = [];
    let i = 0;
    while (i < body.length) {
      i = Math.min(body.length, i + 1 + Math.floor(rand() * 5)); // random frame sizes, growth-only
      for (const e of extractStreamingCalls(body.slice(0, i), state)) {
        if (e.kind === "close") closes.push(e.raw);
      }
    }
    const ref = extractCompletedCalls(body).calls.map((c) => c.raw);
    assert.deepEqual(closes, ref, `differential body #${n} (fenced: ${body.startsWith("```")})`);
  }
});

test("RawVerdictState matches the reference verdicts on every prefix (differential)", () => {
  // The machine only owns the character-by-character shape verdict; the cap
  // flip is the gate's job. So this pins shape-equivalence only, on spans
  // well under the cap (the cap's own timing has its own tests below).
  const cases = [
    // array form
    '[{"name":"dsh_bash","arguments":{"command":"ls"}}]',
    '[{"name":"dsh_bash","arguments":{"command":"ls"}}] trailing',
    '[{"id":1,"seq":"x"}]',
    '[]',
    '[{"name":"a"},{"name":"b"}]',
    '[{"name":"a","arguments":"{\\"x\\":1}"}]',
    '[{',
    '[{"name":',
    // object form
    '{"name":"dsh_read","arguments":{"file_path":"/a"}}',
    '{"name":"dsh_read","arguments":{"file_path":"/a"},}',
    '{"id":1}',
    '{',
    '{"name":',
  ];
  // Plus a deterministic random sweep over both shapes.
  const rand = mulberry32(0xC0FFEE);
  const alpha = 'abc"\\{}[],:019 \n';
  for (let n = 0; n < 200; n += 1) {
    const object = n % 2 === 0;
    let s = object ? "{" : "[";
    const len = 4 + Math.floor(rand() * 40);
    for (let i = 0; i < len; i += 1) s += alpha[Math.floor(rand() * alpha.length)];
    if (rand() < 0.5) s += object ? "}" : "]";
    cases.push(s);
  }
  for (const [n, span] of cases.entries()) {
    const kind = span[0] === "{" ? "object" : "array";
    const machine = new RawVerdictState(kind);
    const ref = kind === "array" ? rawCallVerdict : rawObjectCallVerdict;
    const start = kind === "array" ? 1 : 0; // the array form's leading `[` is index 0 of the reference span, which both sides skip
    for (let k = start; k < span.length; k += 1) {
      machine.feed(span[k]);
      const machineVerdict = machine.final !== null ? machine.final : "undetermined";
      const refVerdict = ref(span.slice(0, k + 1)).kind;
      assert.equal(machineVerdict, refVerdict, `case #${n} prefix ${k + 1}: machine=${machineVerdict} ref=${refVerdict}`);
    }
  }
});

test("an open raw span that outgrows the cap releases to prose at the cap frame", () => {
  // The regression the reference verdicts' per-drain cap check guards: an
  // undetermined candidate whose held span (rawStart → channel end) crosses
  // RAW_CALL_CAP is prose, not a call — released the drain it crosses, not
  // held until it finally balances.
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  const prefix = '[{"id":"'; // array form, first element's value never closes → undetermined
  let shown = gate.push(prefix);
  assert.ok(gate.rawStart >= 0, "the candidate is raised and held");
  // rawStart is the `[` at channel position 0; the span length is therefore
  // channel.length. The cap is crossed when channel.length > RAW_CALL_CAP,
  // i.e. after (RAW_CALL_CAP + 1 - prefix.length) x's.
  let releasedAt = -1;
  for (let i = 1; ; i += 1) {
    shown += gate.push("x");
    if (gate.rawStart < 0 && releasedAt < 0) releasedAt = i;
    if (i > RAW_CALL_CAP + 8 - prefix.length) break;
  }
  assert.equal(releasedAt, RAW_CALL_CAP + 1 - prefix.length, "released the frame the span crossed the cap");
  // The released span publishes as prose from here on: by the time the cap
  // frame drains, the held span (and any following text) is out, so nothing
  // but the KMP tail is still unpublished.
  shown += gate.push(" 尾文。");
  shown += gate.flush();
  assert.ok(shown.endsWith(" 尾文。"), "the released span and the tail text publish as prose");
});

test("a snapshot frame that lands mid-marker-prefix re-seeds the pending tail correctly", () => {
  // A snapshot frame swaps the channel's coalesced prefix wholesale. The KMP
  // tracks still report the right pending hold afterwards: K1 reseeds the
  // tracks ONCE from the flat tail (the gate's one-shot `kmpStale`, set at
  // construction), then every later drain just ADVANCES the tracks on that
  // frame's new characters only (advance-on-added) — the shared transition
  // function keeps the state exact across snapshot / repeat / re-entry frames.
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  const prefix = "前文。";
  const head = prefix + TOOL_CALL_OPEN.slice(0, 8); // ends mid-marker-prefix
  gate.push(head);
  // A cumulative snapshot that extends mid-way into the marker open. The KMP
  // tracks were reseeded once on the gate's very first drain (its one-shot
  // `kmpStale`), then advance on this frame's NEW extension characters only,
  // so the marker must still commit at its true position — not drift with the
  // snapshot's arrival.
  const full = head + TOOL_CALL_OPEN.slice(8); // the complete open marker
  gate.push(full);
  assert.equal(gate.mode, "tool", "the marker that completed inside the snapshot commits");
  assert.equal(gate.markerIndex, prefix.length, "committed at the marker's true start (right after the prose)");
});

test("a settled call whose span outgrows the cap on a later frame flips to prose", () => {
  // Distinct from the open-span case: the call BALANCES inside the cap (so it
  // is held, not released), then the channel keeps growing and the span
  // (rawStart → channel end) crosses the cap. The reference re-scans and
  // reports not-call at the cap; the gate must clear the candidate then.
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  const call = `[{"name":"dsh_bash","arguments":{"command":"${"y".repeat(100)}"}}]`; // balanced, under the cap
  gate.push(call);
  assert.equal(gate.rawCandidate()?.balanced, true, "the call balanced and is held");
  const heldStart = gate.rawStart;
  assert.ok(heldStart >= 0);
  // Grow the channel with plain prose until the span (heldStart → channel
  // end) crosses the cap.
  for (; channel.length - heldStart <= RAW_CALL_CAP; gate.push("p")) {}
  gate.push("p"); // this frame crosses it
  assert.equal(gate.rawCandidate(), null, "the settled call flipped to prose when its span outgrew the cap");
});

/* ------------------------------------------------------------------ *
 * The I-D hot-path hardening (H1 / H2 / K1 / K3 / K5): the BEHAVIOR
 * these optimizations must keep byte-identical, pinned against the
 * reference (channel-text) computation frame by frame.
 * ------------------------------------------------------------------ */

/** The reference payload: the split computed from the channel's own text. */
function referencePayload(gate) {
  if (gate.mode !== "tool" || gate.markerIndex < 0 || !gate.marker) {
    return { body: "", trailing: "", open: null, close: null };
  }
  const { open, close } = gate.marker;
  const rest = gate.channel.text.slice(gate.markerIndex + open.length);
  const end = rest.indexOf(close);
  if (end < 0) return { body: rest, trailing: "", open, close };
  return { body: rest.slice(0, end), trailing: rest.slice(end + close.length).trim(), open, close };
}

test("H2: payload() is byte-identical to the reference channel-text split on every frame", () => {
  // The marker block streams in 1-char frames so the close marker itself
  // lands split across frames, the trailing grows, and the KMP close
  // automaton + running body are checked against the reference on EVERY
  // drain.
  const block =
    TOOL_CALL_OPEN +
    '[{"name":"dsh_bash","arguments":{"command":"ls"}}]' +
    TOOL_CALL_CLOSE +
    " 完成，还有正文。";
  const full = "前文。" + block;
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  for (let i = 0; i < full.length; i += 1) {
    gate.push(full[i]);
    assert.deepEqual(gate.payload(), referencePayload(gate), `frame ${i}`);
  }
  assert.equal(gate.mode, "tool");
  const { body, trailing } = gate.payload();
  assert.deepEqual(JSON.parse(body), [{ name: "dsh_bash", arguments: { command: "ls" } }]);
  assert.equal(trailing, "完成，还有正文。", "the trailing is the text after the close, trimmed");
});

test("H2: a settle capture that lands with the close already written is split correctly", () => {
  // The authoritative model_end shape: one frame carries open + body +
  // close. The capture seeds the close automaton over that body, so the
  // very first payload() must already report the frozen split.
  const block =
    TOOL_CALL_OPEN +
    '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' +
    TOOL_CALL_CLOSE +
    " 尾文";
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  gate.push("前文。");
  gate.push(block); // one frame: the marker commits AND the close is inside
  assert.equal(gate.mode, "tool");
  assert.deepEqual(gate.payload(), referencePayload(gate));
  assert.equal(gate.payload().trailing, "尾文");
});

test("H2: the bracket marker (no close in the wild) keeps the whole rest as body", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel); // the DEFAULT markers, bracket last
  gate.push("旧格式 [tool call: " + '{"name":"dsh_bash","arguments":{}}');
  assert.equal(gate.mode, "tool");
  assert.equal(gate.payload().open, BRACKET_OPEN);
  assert.deepEqual(gate.payload(), referencePayload(gate));
  assert.equal(gate.payload().trailing, "", "a NUL close never appears: no trailing split");
  assert.equal(gate.payload().body, '{"name":"dsh_bash","arguments":{}}');
});

test("H1: a 100K pure-snapshot stream publishes byte-exactly", () => {
  // The documented compat shape (older builds send cumulative snapshots),
  // CJK content — the two-byte charset that costs the prefix check the
  // most on this V8. Every frame is the whole text so far; the fast path
  // must keep the channel and the publishes byte-exact.
  const alphabet = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳未申酉戌亥".split("");
  let full = "";
  while (full.length < 100_000) full += alphabet[full.length % alphabet.length];
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  let shown = "";
  for (let pos = 4; pos <= full.length; pos += 4) {
    shown += gate.push(full.slice(0, pos));
  }
  shown += gate.flush();
  assert.equal(channel.text, full, "the channel is byte-exact");
  assert.equal(shown, full, "shown + flushed reproduces the whole stream");
});

test("H1: a snapshot stream that carries a marker block keeps channel and payload byte-exact", () => {
  const block =
    "前文。" +
    TOOL_CALL_OPEN +
    '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' +
    TOOL_CALL_CLOSE +
    "尾。";
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  let shown = "";
  for (let pos = 2; pos < block.length; pos += 2) {
    shown += gate.push(block.slice(0, pos));
  }
  shown += gate.push(block); // the final cumulative snapshot (byte-exact, whatever parity)
  assert.equal(channel.text, block, "the channel is byte-exact");
  assert.equal(gate.mode, "tool", "the marker inside the snapshot extension commits");
  assert.deepEqual(gate.payload(), referencePayload(gate));
  assert.equal(gate.payload().body, '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]');
});

test("K1: the discardMarker re-entry hold equals the reference on every prefix", () => {
  // 400 deterministic tails after a discarded marker block: the first drain
  // after the re-entry takes the one-shot reseed (the marker's body flowed
  // unfed), and every later drain advances on the new characters only —
  // the hold must match the reference oracle at every frame.
  const rand = mulberry32(0xD15C);
  const alphabet = "甲乙丙丁xyz019<>==+-《。、，"; // no brackets: no raw clamp
  const block = TOOL_CALL_OPEN + '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' + TOOL_CALL_CLOSE;
  for (let n = 0; n < 400; n += 1) {
    let tail = "";
    const len = 1 + Math.floor(rand() * 40);
    for (let i = 0; i < len; i += 1) tail += alphabet[Math.floor(rand() * alphabet.length)];
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, MARKER_SET);
    for (const c of "前文。" + block) gate.push(c); // the marker commits (tool mode)
    assert.equal(gate.mode, "tool");
    gate.discardMarker(); // re-entry: the KMP tracks go stale on purpose
    assert.equal(gate.mode, "text");
    for (const c of tail) {
      gate.push(c);
      if (gate.mode !== "text") continue; // a new marker committed: out of scope
      const held = channel.length - gate.emitted;
      assert.equal(held, referencePending(channel.text, MARKER_SET), `tail #${n} @ ${channel.length}`);
    }
  }
});

test("K1: a gate over a pre-populated channel reseeds on its very first drain", () => {
  const channel = new TextChannel();
  channel.push("甲乙丙丁" + TOOL_CALL_OPEN.slice(0, 4)); // ends mid-marker-prefix
  const gate = new MarkerGate(channel, MARKER_SET);
  // The gate has never drained: its one-shot reseed must recover the hold
  // from the channel's existing text, not assume a cold start.
  const shown = gate.push("a"); // "甲乙丙丁<<<c" + "a" — still mid-prefix
  assert.equal(gate.mode, "text");
  const held = channel.length - gate.emitted;
  assert.equal(held, referencePending(channel.text, MARKER_SET));
  assert.equal(shown, "甲乙丙丁");
});

test("K3: a bracket landing exactly on a 30-char frame boundary is raised, or glued", () => {
  // (a) not glued: a `[` as the first character of a fresh frame, after a
  // bracket-free frame — the skip must NOT fire (the new region holds a
  // bracket), and the call-shaped span is held until it balances.
  {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, MARKER_SET);
    const call = '[{"name":"dsh_bash","arguments":{"command":"ls"}}]'; // 44 chars
    assert.equal(gate.push("甲".repeat(30)), "甲".repeat(30), "the bracket-free frame publishes");
    gate.push(call.slice(0, 30));
    assert.equal(gate.rawStart, 30, "the boundary `[` raises the candidate");
    assert.equal(gate.rawCandidate()?.balanced, false, "still open across the boundary");
    gate.push(call.slice(30));
    const cand = gate.rawCandidate();
    assert.equal(cand?.balanced, true, "the span balances inside the cap");
    assert.equal(cand?.text, call);
  }
  // (b) glued: the previous frame ends in an identifier, so `x[` is a
  // subscript, not a forgotten call block — no candidate.
  {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, MARKER_SET);
    gate.push("甲".repeat(29) + "b");
    gate.push("[1]");
    assert.equal(gate.rawCandidate(), null, "`b[` is glued: not a candidate");
  }
  // (c) the object form at the boundary: a not-call object that balances
  // WITHIN the frame — raised at the boundary `{`, settled on its own
  // frame, released (nothing survives).
  {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, MARKER_SET);
    gate.push("甲".repeat(30));
    const frame = `{"id":1}` + "乙".repeat(22); // 30 chars, `{` at the boundary
    assert.equal(gate.push(frame), frame, "the not-call object publishes as prose on its own frame");
    assert.equal(gate.rawCandidate(), null, "nothing survives the release");
    assert.equal(gate.push("丙") + gate.flush(), "丙", "prose resumes after the released span");
  }
});

test("K5: the open raw candidate hands back one cached object while held", () => {
  const channel = new TextChannel();
  const gate = new MarkerGate(channel);
  gate.push("我来运行。");
  gate.push('[{"id":"'); // an open, undetermined span
  const c1 = gate.rawCandidate();
  assert.ok(c1 && c1.balanced === false, "the open candidate has its shape");
  assert.equal(gate.rawCandidate(), c1, "the same object while rawStart is unchanged");
  gate.push("x".repeat(50)); // still held (the string value is still open)
  assert.equal(gate.rawCandidate(), c1, "still the cached object while the span is open");
  gate.push('"}'); // close the string value, close the first element: no name-like key
  assert.equal(gate.rawCandidate(), null, "released: no candidate survives the not-call settle");
});

/* ------------------------------------------------------------------ *
 * I-F: the R1a (H1/H2) and R1b (K1–K6) behaviour boundaries the
 * 1.13.0 review flagged as unpinned, each translated into a
 * frame-by-frame pin against the reference (channel-text) oracle.
 * The reference scripts (.tmp-audit/h-verify.mjs, r1b-k-audit.mjs)
 * proved these equivalent; these tests keep them in the suite.
 * ------------------------------------------------------------------ */

/** A4-shaped custom markers: a self-overlapping open + a non-<,non-[ first char. */
const CUSTOM_MARKERS = [
  { open: "aaaaa<b>", close: "z" },
  { open: "9\u00A7call\u00A79", close: "w" },
];

test("H2: the close marker straddling 4-char frame boundaries stays byte-identical to the reference", () => {
  // The 26-char close tag lands split across the 4-char frame edges; on EVERY
  // frame the gate's payload must match the reference split of the channel
  // text (the KMP close automaton + running body, not a per-frame indexOf).
  const block =
    TOOL_CALL_OPEN +
    '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' +
    TOOL_CALL_CLOSE +
    " 尾";
  const full = "前文。" + block;
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  for (let i = 0; i < full.length; i += 4) {
    gate.push(full.slice(i, i + 4));
    assert.deepEqual(gate.payload(), referencePayload(gate), `payload @frame ${i}`);
  }
  assert.equal(gate.payload().body, '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]');
});

test("H2: cumulative snapshot extensions interleaved in tool mode stay reference-exact", () => {
  // Each frame is the whole cumulative text so far (a 4-char extension per
  // frame); the marker commits mid-way, and from that capture frame on the
  // snapshots keep extending while the gate is already in tool mode.
  const block =
    "前文。" +
    TOOL_CALL_OPEN +
    '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' +
    TOOL_CALL_CLOSE +
    "尾。";
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  let committed = false;
  for (let pos = 4; pos < block.length; pos += 4) {
    gate.push(block.slice(0, pos));
    if (gate.mode === "tool") {
      committed = true;
      assert.deepEqual(gate.payload(), referencePayload(gate), `snapshot-ext frame @${pos}`);
    }
  }
  gate.push(block); // the final cumulative snapshot
  assert.ok(committed, "the marker committed inside the snapshot extension");
  assert.equal(channel.text, block, "the channel is byte-exact");
  assert.deepEqual(gate.payload(), referencePayload(gate));
  assert.equal(gate.payload().body, '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]');
  assert.equal(gate.payload().trailing, "尾。");
});

test("H2: the frozen body stays constant through the tail's 512-frame refold", () => {
  // After the close has frozen the split, 600 one-char tail frames cross at
  // least one 512-frame body refold; the body must stay byte-identical to its
  // close-time value while only the trailing keeps growing (reference-exact).
  const block =
    "前文。" +
    TOOL_CALL_OPEN +
    '[{"name":"dsh_bash","arguments":{"command":"ls"}}]' +
    TOOL_CALL_CLOSE;
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  for (let i = 0; i < block.length; i += 1) gate.push(block[i]);
  const frozenBody = gate.payload().body;
  let prevFrames = gate.bodyFrames;
  let sawRefold = false;
  for (let k = 1; k <= 600; k += 1) {
    gate.push("x");
    if (gate.bodyFrames < prevFrames) sawRefold = true; // bodyFrames wrapped: a refold fired
    prevFrames = gate.bodyFrames;
    assert.equal(gate.payload().body, frozenBody, "the body stays frozen @tail " + k);
    assert.deepEqual(gate.payload(), referencePayload(gate), `trailing @${k}`);
  }
  assert.ok(sawRefold, "a body refold fired during the tail (the 512-frame boundary was crossed)");
  assert.equal(gate.payload().trailing, "x".repeat(600));
});

test("H2: a ~1300-frame tool body crossing two refolds stays reference-exact, cursor stable", () => {
  // ~1300 one-char tool-mode frames cross the 512-frame refold boundary TWICE;
  // the payload stays byte-identical to the reference on every frame, and the
  // streaming-scan cursor (extractStreamingCalls' state) never re-opens the
  // card across a refold (the body string is flattened but content-preserving,
  // so the cursor index stays valid).
  const open = TOOL_CALL_OPEN;
  const close = TOOL_CALL_CLOSE;
  const body =
    '[{"name":"dsh_read","arguments":{"file_path":"' +
    "a".repeat(1240) +
    '"}}]';
  const full = "前文。" + open + body + close + " 尾";
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  let sawRefold = 0;
  let prevFrames = 0;
  for (let i = 0; i < full.length; i += 1) {
    gate.push(full[i]);
    if (gate.mode === "tool") {
      assert.deepEqual(gate.payload(), referencePayload(gate), `frame ${i}`);
      if (gate.bodyFrames < prevFrames) sawRefold += 1; // the 512 boundary was crossed
      prevFrames = gate.bodyFrames;
    }
  }
  assert.ok(sawRefold >= 2, `the body crossed the 512-frame refold boundary at least twice (saw ${sawRefold})`);
  const p = gate.payload();
  assert.equal(p.body, body, "the body is the full JSON array, byte-exact");
  // The streaming-scan cursor: one pass over the frozen body yields the close
  // span; a second pass with the carried state adds nothing (no re-open).
  const state = callStreamState();
  const events = extractStreamingCalls(p.body, state);
  assert.ok(events.some((e) => e.kind === "close"), "the object closed exactly once");
  const again = extractStreamingCalls(p.body, state);
  assert.equal(again.length, 0, "the carried cursor reopens nothing across the refold");
});

test("H2: a spurious <<< prefix before the real close is rejected (KMP lands at indexOf)", () => {
  // A `<<<x` (NOT a close prefix) sits just before the real close marker; the
  // close KMP automaton must reject the spurious prefix and land the real
  // close at exactly the reference indexOf position, not one early.
  const close = TOOL_CALL_CLOSE;
  const stream = "<<<x " + close + "B";
  const refIdx = stream.indexOf(close); // the spurious <<< does NOT match; the real close is first
  const prefix = "前文。" + TOOL_CALL_OPEN;
  for (const cut of [stream.length, 1, 4, 5, 6, close.length + 2]) {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, MARKER_SET);
    for (const c of prefix) gate.push(c);
    assert.equal(gate.mode, "tool", "entered tool mode");
    const cutPos = Math.max(0, Math.min(cut, stream.length - 1));
    gate.push(stream.slice(0, cutPos));
    assert.deepEqual(gate.payload(), referencePayload(gate), `spurious part @cut ${cut}`);
    gate.push(stream.slice(cutPos));
    assert.deepEqual(gate.payload(), referencePayload(gate), `spurious part2 @cut ${cut}`);
    assert.equal(gate.payload().body, stream.slice(0, refIdx), "body == the reference indexOf split");
    assert.equal(gate.payload().trailing, stream.slice(refIdx + close.length).trim());
    assert.equal(gate.closeEnd, refIdx, "the close lands at the reference indexOf index (KMP rejected the spurious <<<)");
  }
});

test("H2: a close completing mid-frame freezes at the close position, not the frame end", () => {
  // The off-by-one regression: one frame carries filler + the FULL close +
  // trailing text together. closeEnd must be the MID-frame close position
  // (strictly before the frame end), and the payload split must match the
  // reference (the filler lands in the body, the true trailing after the close).
  const close = TOOL_CALL_CLOSE;
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  const body = '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]';
  gate.push("前文。" + TOOL_CALL_OPEN + body);
  assert.equal(gate.mode, "tool");
  assert.equal(gate.closeEnd, -1, "still unfrozen before the close frame");
  const tail = "ZZ" + close + " 尾巴尾巴";
  gate.push(tail);
  assert.ok(gate.closeEnd >= 0, "the close landed");
  const expectedCloseStart = body.length + "ZZ".length;
  assert.equal(gate.closeEnd, expectedCloseStart, "closeEnd is the mid-frame position, not the frame end");
  assert.ok(gate.bodyText.length > gate.closeEnd, "the frame carried trailing after the close");
  assert.deepEqual(gate.payload(), referencePayload(gate));
  assert.equal(gate.payload().body, body + "ZZ", "body is everything up to the close (incl. the ZZ filler)");
  assert.equal(gate.payload().trailing, "尾巴尾巴", "trailing is the text after the close, trimmed");
});

test("H2: discardMarker re-entry re-captures both the close-in-body and the partial-close-seeded states", () => {
  // After a discard, re-capturing the marker has two close states, each
  // reference-exact: (a) the close is already in the body at re-capture (the
  // seed freezes it immediately), and (b) the body tail carries the close's
  // leading <<< (a partial KMP state that seeds at capture and advances across
  // the following frames to land the close at the indexOf index).
  // (a) re-capture with the close ALREADY in the body (frozen at capture)
  {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, MARKER_SET);
    gate.push("甲" + TOOL_CALL_OPEN + '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' + TOOL_CALL_CLOSE);
    assert.equal(gate.mode, "tool");
    gate.discardMarker();
    assert.equal(gate.mode, "text");
    assert.equal(gate.closeKmp, null, "the close automaton is cleared on discard");
    gate.push("乙" + TOOL_CALL_OPEN + '[{"name":"dsh_bash","arguments":{"command":"ls"}}]' + TOOL_CALL_CLOSE);
    assert.equal(gate.mode, "tool");
    assert.ok(gate.closeEnd >= 0, "the close already in the body freezes it at re-capture");
    assert.deepEqual(gate.payload(), referencePayload(gate));
    assert.equal(gate.payload().body, '[{"name":"dsh_bash","arguments":{"command":"ls"}}]');
  }
  // (b) re-capture whose body tail carries the close's leading <<<
  {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, MARKER_SET);
    const body2 = '[{"name":"dsh_bash","arguments":{"command":"ls"}}]';
    gate.push("甲" + TOOL_CALL_OPEN + body2 + "<<<");
    assert.equal(gate.mode, "tool");
    assert.equal(gate.closeEnd, -1, "a partial <<< at the body tail -> unfrozen");
    gate.discardMarker();
    assert.equal(gate.mode, "text");
    gate.push("乙" + TOOL_CALL_OPEN + body2 + "<<<");
    assert.equal(gate.mode, "tool");
    assert.equal(gate.closeEnd, -1, "the second marker: the partial state is seeded, no close yet");
    assert.deepEqual(gate.payload(), referencePayload(gate));
    const rest = TOOL_CALL_CLOSE.slice("<<<".length); // the close remainder
    gate.push(rest);
    assert.ok(gate.closeEnd >= 0, "the close completed from the carried partial state");
    assert.equal(gate.closeEnd, (body2 + "<<<" + rest).indexOf(TOOL_CALL_CLOSE), "closeEnd == the indexOf of the close in the re-seeded body");
    assert.deepEqual(gate.payload(), referencePayload(gate));
    assert.equal(gate.payload().body, body2, "the body excludes the close's leading <<<");
  }
});

test("K4: a single 300-char frame (added>=128) keeps the tail window exact", () => {
  // The one K4 branch the suite never exercised: an appended frame of >=128
  // chars takes the "keep the frame's own tail" path (#tail =
  // added.slice(-128)) instead of the trim-the-full-window path. tail(n) must
  // equal text.slice(-n) on the boundary grid, then again on a 1-char delta
  // on top (a full window + 1 takes the trim-own-front path).
  const channel = new TextChannel();
  let text = "";
  for (let i = 0; i < 300; i += 1) text += String.fromCharCode(0x4e00 + (i % 85));
  channel.push(text); // one 300-char frame: branch 1 (n >= 128 keeps the frame's tail)
  for (const n of [127, 128, 200, 300]) {
    assert.equal(channel.tail(n), text.slice(-n), `tail(${n}) after the 300-char frame`);
  }
  channel.push("Z"); // a 1-char delta on top (full window + 1: branch 2)
  text += "Z";
  for (const n of [127, 128, 200, 301]) {
    assert.equal(channel.tail(n), text.slice(-n), `tail(${n}) after the append`);
  }
});

test("K1: a marker open straddling the snapshot-extension boundary keeps the reference hold per frame", () => {
  // 15 chars of the open are in the OLD tail (pushed delta-by-delta), the rest
  // arrive as cumulative SNAPSHOT extensions (4 chars/frame). advance() feeds
  // only the extension's new characters; the hold must equal the reference
  // pending oracle on every text-mode drain, and the marker must commit at its
  // true start, not drift with the snapshot's arrival.
  const open = TOOL_CALL_OPEN; // 22 chars: 15 in the old tail + up to 10 in the extension
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  const prefixText = "甲乙" + open.slice(0, 15);
  for (const c of prefixText) {
    gate.push(c);
    if (gate.mode !== "text") break;
  }
  assert.equal(gate.mode, "text", "15 of the open's " + open.length + " chars: still text mode");
  assert.equal(channel.length - gate.emitted, referencePending(channel.text, MARKER_SET), "the old-tail hold");
  let committedAt = -1;
  for (let k = 1; k <= 10; k += 1) {
    if (gate.mode !== "text") break;
    const fullText = prefixText + open.slice(15, 15 + k);
    gate.push(fullText); // a cumulative snapshot, a k-char extension
    if (gate.mode === "text") {
      assert.equal(channel.length - gate.emitted, referencePending(channel.text, MARKER_SET), `hold @ext${k}`);
    } else {
      committedAt = k;
      assert.equal(gate.markerIndex, 2, "committed at the open's true start (right after 甲乙)");
      break;
    }
  }
  assert.equal(committedAt, open.length - 15, "the open completes on the (open.length - 15)th extension char");
  assert.equal(gate.mode, "tool");
});

test("K1: a discardMarker re-entry followed by a snapshot-extension straddle stays reference-exact", () => {
  // The unpinned combination: discard the marker block, re-enter text mode,
  // then feed the NEXT open marker as cumulative SNAPSHOT extensions
  // (1 char/frame) straddling the re-entry boundary. The one-shot reseed (the
  // discard set kmpStale) plus the extension advances must keep the hold equal
  // to the reference on every frame, and the second marker must commit at the
  // block boundary.
  const block =
    "前文。" +
    TOOL_CALL_OPEN +
    '[{"name":"dsh_read","arguments":{"file_path":"/a"}}]' +
    TOOL_CALL_CLOSE;
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, MARKER_SET);
  for (const c of block) gate.push(c);
  assert.equal(gate.mode, "tool", "the first block committed");
  gate.discardMarker();
  assert.equal(gate.mode, "text", "discard returned to text mode");
  let committed = false;
  for (let k = 1; k <= TOOL_CALL_OPEN.length; k += 1) {
    if (gate.mode !== "text") break;
    const full = channel.text + TOOL_CALL_OPEN.slice(k - 1, k);
    gate.push(full); // a cumulative snapshot, 1-char extension per frame
    if (gate.mode === "text") {
      assert.equal(channel.length - gate.emitted, referencePending(channel.text, MARKER_SET), `A5 @ext${k}`);
    } else {
      assert.equal(gate.markerIndex, block.length, "the second marker committed at the block boundary");
      committed = true;
      break;
    }
  }
  assert.ok(committed, "the re-captured marker committed through the snapshot extension");
});

test("K1: user-defined markers (self-overlapping open + non-<,non-[ first char) keep the reference hold", () => {
  // A marker set the K1 steady-state guard does NOT know: (i) a
  // self-overlapping open (aaaaa<b>) that forces the KMP fallback walk from a
  // state>0 track ACROSS the snapshot-extension boundary; and (ii) a marker
  // whose first char is neither < nor [ (9§call§9) — the guard must key off
  // the pattern's OWN first char, not a hardcoded {<,[} set.
  // (i) self-overlap: the aaaa run climbs the KMP state, a snapshot extension
  // crosses the boundary, and the open commits at its true start.
  {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, CUSTOM_MARKERS);
    for (const c of "甲乙aaaa") gate.push(c); // the aaaa run: state 4 of the 5-a run
    assert.equal(channel.length - gate.emitted, referencePending(channel.text, CUSTOM_MARKERS), "pre-extension hold");
    gate.push("甲乙aaaab"); // snapshot: extension "b" — the fallback walk from state 4
    assert.equal(channel.length - gate.emitted, referencePending(channel.text, CUSTOM_MARKERS), "hold after the boundary-crossing b");
    gate.push("甲乙aaaabaaaa"); // extension "aaaa": climbs 0 -> 4 again
    assert.equal(channel.length - gate.emitted, referencePending(channel.text, CUSTOM_MARKERS), "hold after the climb");
    gate.push("甲乙aaaabaaaaa<b>"); // completes
    assert.equal(gate.mode, "tool", "the self-overlapping open committed");
    assert.equal(gate.markerIndex, 7, "committed at the open's true start (the 5-a run after the b)");
  }
  // (ii) a non-<, non-[ first char commits through advance()
  {
    const channel = new TextChannel();
    const gate = new MarkerGate(channel, CUSTOM_MARKERS);
    for (const c of "甲乙9\u00A7ca") gate.push(c);
    assert.equal(channel.length - gate.emitted, referencePending(channel.text, CUSTOM_MARKERS));
    gate.push("甲乙9\u00A7call\u00A79"); // a snapshot extension completes it
    assert.equal(gate.mode, "tool", "the 9§call§9 open committed");
    assert.equal(gate.marker.open, "9\u00A7call\u00A79", "the right marker committed");
    // and a prose break (a char that derails the pattern) keeps the hold exact
    const ch2 = new TextChannel();
    const g2 = new MarkerGate(ch2, CUSTOM_MARKERS);
    for (const c of "甲乙9\u00A7xyz") g2.push(c); // 'x' breaks the § expectation (fallback)
    g2.push("甲乙9\u00A7xyz丙丁");
    assert.equal(ch2.length - g2.emitted, referencePending(ch2.text, CUSTOM_MARKERS), "the prose-break hold");
  }
});

test("K3: a 40KB held span that crosses the 32KB cap releases, and the next call-shaped bracket re-raises", () => {
  // A held raw candidate (40KB of undetermined prose) outgrows RAW_CALL_CAP
  // and is released as prose on the cap-crossing drain; the VERY NEXT frame
  // carries a fresh call-shaped bracket that K3 must NOT skip (the unproven
  // region holds a `[`), and the raised candidate must balance to the new
  // call span byte-for-byte.
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, DEFAULT_MARKERS);
  gate.push("散文开始。"); // 5 chars
  gate.push('[{"id":'); // candidate raised at 5, held (first element open)
  assert.equal(gate.rawStart, 5, "the candidate is raised");
  let x = "";
  let releasedDrain = -1;
  for (let f = 0; f < 10; f += 1) {
    x += "。".repeat(4000);
    const before = gate.rawStart;
    gate.push(x.slice(f * 4000, (f + 1) * 4000));
    if (before >= 0 && gate.rawStart < 0 && releasedDrain < 0) releasedDrain = f;
  }
  assert.ok(releasedDrain >= 0, "the cap release fired within 10 frames");
  assert.equal(gate.emitted, channel.length, "the released span published as prose");
  const newCall = '[{"name":"dsh_read","arguments":{"file_path":"/a.js"}}]';
  gate.push(newCall + "散文继续。");
  const cand = gate.rawCandidate();
  assert.ok(cand && cand.balanced === true, "the new call-shaped bracket re-raised a balanced candidate");
  assert.equal(cand.text, newCall, "the candidate span is the new call, byte-for-byte");
  assert.equal(gate.rawStart, channel.length - newCall.length - "散文继续。".length, "rawStart is the new call's `[`");
});

test("K5: a not-call settle releases the candidate, and the immediate re-raise yields a NEW object", () => {
  // While held, the open candidate is one cached object (K5). A not-call
  // settle clears it (nothing survives); the very next frame re-raises a
  // DIFFERENT candidate object (not the stale one), and the balanced form
  // hands back a fresh wrapper per call whose .text is the cached span.
  const channel = new TextChannel();
  const gate = new MarkerGate(channel, DEFAULT_MARKERS);
  gate.push("我来运行。");
  gate.push('[{"id":"'); // an open, undetermined span
  const c1 = gate.rawCandidate();
  assert.ok(c1 && c1.balanced === false, "the open candidate has its shape");
  gate.push("x".repeat(40)); // still held (the string value is still open)
  assert.equal(gate.rawCandidate(), c1, "still the cached object while the span is open");
  gate.push('"}'); // close the string, close the first element: no name-like key -> not-call
  assert.equal(gate.rawCandidate(), null, "nothing survives a not-call settle");
  const newCall = '[{"name":"dsh_bash","arguments":{"command":"ls"}}]';
  gate.push("再跑 " + newCall); // immediately re-raise a new candidate
  const c2 = gate.rawCandidate();
  assert.ok(c2 && c2.balanced === true, "a balanced candidate was re-raised");
  assert.notEqual(c2, c1, "the new candidate is a DIFFERENT object than the stale open form");
  assert.equal(c2.text, newCall, "the balanced candidate's .text is the new call");
  const w1 = gate.rawCandidate();
  const w2 = gate.rawCandidate();
  assert.notEqual(w1, w2, "the balanced wrapper is fresh per call");
  assert.equal(w1.text, w2.text, "the .text is the same cached span string");
});

test("K6: sliceRange at the exact 128-boundary with a to-past-the-end falls back byte-exactly", () => {
  // The K6 single-slice path: sliceRange(L-128, L+5) sits exactly on the
  // 128-char tail-window boundary (L-from = 128 = tailLen) while `to` runs
  // PAST the channel end (L+5 > L) — so the windowed condition fails on the
  // `to <= len` conjunct and the coalesced text.slice is taken; the result
  // must be byte-identical to text.slice on the same range.
  const channel = new TextChannel();
  const full = "甲乙丙丁".repeat(40) + "尾"; // 161 chars
  channel.push(full.slice(0, 100));
  channel.push(full); // a snapshot extension of 61 -> the channel is `full`
  const T = channel.text;
  const L = T.length;
  assert.equal(channel.sliceRange(L - 128, L + 5), T.slice(L - 128, L + 5), "the 128-boundary + to-overflow range is byte-exact");
  for (const [from, to] of [
    [L - 129, L + 5], // just inside the window on `from`, still a to-overflow
    [L - 128, L], // exactly the window, to AT the end (the windowed path is taken)
    [L - 127, L + 5], // just past the boundary on `from`
    [L - 128, L + 1], // the minimal to-overflow
  ]) {
    assert.equal(channel.sliceRange(from, to), T.slice(from, to), `sliceRange(${from - L + L}, ${to - L + L})`);
  }
});
