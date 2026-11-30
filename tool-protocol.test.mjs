import assert from "node:assert/strict";
import test from "node:test";
import { callSig, canonicalArgsText, canonicalJson, makeNameResolver, resolveToolName, splitOrphanCloseBlocks } from "./lib/tool-protocol.mjs";

/**
 * The per-turn `makeNameResolver` (lib/tool-protocol.mjs): the hot-path
 * replacement for calling the standalone `resolveToolName` on every frame of
 * the structured native stream. Tail frames carry no `toolName`, so the old
 * code resolved `""` through the full pipeline (table rebuild + two O(N)
 * Levenshtein passes) on every tail frame. These tests pin that the memoized
 * resolver is name-for-name EQUIVALENT to the standalone version (result AND
 * the doctor's `onResolve` side-effect), that the `emptyInert` shortcut is
 * exactly the condition under which `""` can hit in no layer, and that the
 * dormant empty-name fuzzy edge (a 1–2-char tool name) is PRESERVED, not
 * quietly fixed.
 */

// A realistic "host offers these tools this turn" table, keyed by the `dsh_`
// alias the prompt catalogue shows the model (values are the host's real
// names). No name normalizes to ≤ 2 chars, so `emptyInert` is true.
const richAliases = new Map([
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
  ["dsh_subagent", "subagent"],
  ["dsh_team_task_create", "team_task_create"],
  ["dsh_update_goal", "update_goal"],
  ["dsh_ask_user_question", "ask_user_question"],
]);

// Run one raw name through BOTH resolvers and require byte-identical result
// plus side-effect log. The resolver is fresh, so its first call is a full
// computation — it must fire `onResolve` exactly like the standalone version.
function equivalent(raw, aliases = richAliases, extraAliases) {
  const resolverFired = [];
  const resolverOut = makeNameResolver(aliases, extraAliases, (from, to) => resolverFired.push([from, to])).resolve(raw);
  const standaloneFired = [];
  const standaloneOut = resolveToolName(raw, aliases, (from, to) => standaloneFired.push([from, to]), extraAliases);
  assert.equal(resolverOut, standaloneOut, `${JSON.stringify(raw)}: result diverges`);
  assert.deepEqual(resolverFired, standaloneFired, `${JSON.stringify(raw)}: onResolve log diverges`);
  return standaloneOut;
}

test("resolver and standalone agree name for name on the rich table", () => {
  // Every layer of the standalone version, one probe each: exact, dsh_
  // prefix, alias table, case/separator-insensitive fuzzy, Levenshtein-1
  // fuzzy, miss, multi-target entries.
  assert.equal(equivalent("bash"), "bash");
  assert.equal(equivalent("dsh_bash"), "bash");
  assert.equal(equivalent("read_file"), "read");
  assert.equal(equivalent("dsh_read_file"), "read");
  assert.equal(equivalent("TodoWrite"), "todo_write");
  assert.equal(equivalent("web_fetc"), "web_fetch");
  assert.equal(equivalent("zzz_no_such_tool_xyz"), "zzz_no_such_tool_xyz");
  assert.equal(equivalent("shell"), "bash", "multi-target: first OFFERED target of the list wins");
  assert.equal(equivalent("task"), "subagent", "the bare-rescue multi-target entry");
});

test("user pairs beat the built-in table; an absent user target falls back", () => {
  assert.equal(equivalent("read_file", richAliases, new Map([["read_file", "write"]])), "write", "the user pair outranks the built-in entry");
  assert.equal(equivalent("read_file", richAliases, new Map([["read_file", "ghost_tool"]])), "read", "an absent user target falls back to the built-in entry");
  assert.equal(equivalent("shell", richAliases, new Map([["shell", ["pwsh", "bash"]]])), "pwsh", "a multi-target USER value also reduces to the first offered target");
});

test("the doctor count is preserved: a remap fires onResolve on EVERY call, misses stay quiet", () => {
  const fired = [];
  const { resolve, emptyInert } = makeNameResolver(richAliases, undefined, (from, to) => fired.push([from, to]));
  assert.equal(emptyInert, true, "no name in the rich table normalizes to ≤ 2 chars");
  assert.equal(resolve(""), "", "the empty tail frame is inert on the rich table");
  assert.equal(fired.length, 0, "the inert empty frame takes no notice");
  for (let i = 0; i < 5; i += 1) assert.equal(resolve("read_file"), "read");
  for (let i = 0; i < 5; i += 1) {
    assert.equal(resolve("bash"), "bash");
    assert.equal(resolve("zzz_no_such_tool_xyz"), "zzz_no_such_tool_xyz");
  }
  assert.deepEqual(fired, Array.from({ length: 5 }, () => ["read_file", "read"]), "5 calls of the remap → 5 notices; the non-remaps add none");
});

test("repeated same-input resolution is stable within a turn", () => {
  const { resolve } = makeNameResolver(richAliases);
  const first = resolve("web_fetc");
  assert.equal(first, "web_fetch");
  for (let i = 0; i < 10; i += 1) assert.equal(resolve("web_fetc"), first, "the memo never wobbles");
  for (let i = 0; i < 10; i += 1) assert.equal(resolve(""), "", "the empty tail frame stays inert");
});

test("an empty aliases table is fully inert", () => {
  const empty = new Map();
  assert.equal(equivalent("anything", empty), "anything");
  assert.equal(equivalent("dsh_read", empty), "read", "the prefix strip still happens");
  assert.equal(equivalent("", empty), "");
  assert.equal(makeNameResolver(empty).emptyInert, true, "vacuously inert: no name at all is within 2 edits of \"\"");
  const defaulted = makeNameResolver();
  assert.equal(defaulted.emptyInert, true);
  assert.equal(defaulted.resolve("dsh_write"), "write");
});

test("a 2-char tool name keeps the empty-name fuzzy landmine alive, byte-identical to the standalone version", () => {
  const twoChar = new Map([["dsh_ai", "ai"], ["dsh_read", "read"]]);
  const fired = [];
  const { resolve, emptyInert } = makeNameResolver(twoChar, undefined, (from, to) => fired.push([from, to]));
  assert.equal(emptyInert, false, "`ai` (normalized length 2) is within Levenshtein-2 of \"\"");
  // The landmine: an empty base fuzzily lands on `ai` (distance 2, unique).
  // Neither version is fixed by this change — the test pins the dormant
  // behavior so a "repair" would have to touch these assertions on purpose.
  assert.equal(resolve(""), "ai");
  const standaloneFired = [];
  assert.equal(resolveToolName("", twoChar, (from, to) => standaloneFired.push([from, to]), undefined), "ai");
  assert.deepEqual(fired, standaloneFired, [
    [
      "",
      "ai",
    ],
  ], "the same doctor notice, no more, no less");
  assert.equal(resolve(""), "ai", "the cached empty-base resolution stays stable");
  assert.equal(fired.length, 2, "and it keeps counting, one notice per call");
});

test("emptyInert is computed on the NORMALIZED length, not the raw one", () => {
  const sep = new Map([["dsh_a-b", "a-b"]]);
  const { resolve, emptyInert } = makeNameResolver(sep);
  assert.equal(emptyInert, false, "raw length 3, normalized `ab` (length 2) IS within reach of \"\"");
  assert.equal(resolve(""), equivalent("", sep), "the resolver and the standalone version agree on the remap");
});

test("standalone regression: a non-unique fuzzy hit keeps the original name", () => {
  const tied = new Map([["dsh_read", "read"], ["dsh_red", "red"]]);
  // `reed` is distance-1 from BOTH `read` and `red`: the unique-hit rule
  // must not guess.
  assert.equal(resolveToolName("reed", tied), "reed");
});

test("standalone regression: the Levenshtein-2 boundary is exact", () => {
  const bash = new Map([["dsh_bash", "bash"]]);
  assert.equal(resolveToolName("bs", bash), "bash", "distance 2 still reaches `bash`");
  assert.equal(resolveToolName("b", bash), "b", "distance 3 does not");
});

test("standalone regression: the dsh_ prefix is stripped BEFORE the alias table", () => {
  const fired = [];
  assert.equal(resolveToolName("dsh_read_file", richAliases, (from, to) => fired.push([from, to])), "read");
  assert.deepEqual(fired, [
    [
      "read_file",
      "read",
    ],
  ], "the notice carries the UNPREFIXED base");
  const quiet = [];
  assert.equal(resolveToolName("dsh_web_fetch", richAliases, (from, to) => quiet.push([from, to])), "web_fetch");
  assert.deepEqual(quiet, [], "an exact dsh_-alias of an offered name is silent");
});

test("the resolver returns { resolve, emptyInert }", () => {
  const r = makeNameResolver(richAliases);
  assert.equal(typeof r.resolve, "function");
  assert.equal(typeof r.emptyInert, "boolean");
  assert.equal(r.emptyInert, true);
});

/**
 * `splitOrphanCloseBlocks` — the backward-looking half of the 1.15.3 orphan
 * repair. The model sometimes writes a call as JSON plus ONLY the closing
 * marker; no opening marker means no block, so the call was dropped while its
 * JSON printed as prose. The splitter must find the structure that sits
 * ADJACENT to the marker (prose ending in an unrelated bracket stays prose),
 * tolerate the code fence models habitually wrap calls in, and never lose a
 * closing marker that carries no structure at all.
 */
const CLOSE = "<<<end_catpaw_tool_call>>>";

test("splitOrphanCloseBlocks lifts the JSON adjacent to a closing marker", () => {
  const parts = splitOrphanCloseBlocks(`先看一下。\n[{"name":"glob","arguments":{"pattern":"**/*.mjs"}}]${CLOSE}`);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].kind, "text");
  assert.equal(parts[0].content, "先看一下。\n");
  assert.equal(parts[1].kind, "json");
  assert.deepEqual(JSON.parse(parts[1].content), [{ name: "glob", arguments: { pattern: "**/*.mjs" } }]);
});

test("splitOrphanCloseBlocks tolerates a code fence before the marker", () => {
  const parts = splitOrphanCloseBlocks("先看。\n```json\n" + `[{"name":"glob"}]` + "\n```\n" + CLOSE);
  const json = parts.filter((p) => p.kind === "json");
  assert.equal(json.length, 1);
  assert.deepEqual(JSON.parse(json[0].content), [{ name: "glob" }]);
});

test("splitOrphanCloseBlocks leaves unrelated brackets alone", () => {
  // The bracket two paragraphs earlier is NOT adjacent: it must stay prose,
  // or every philosophical aside ending in `]` would be parsed as a call.
  const parts = splitOrphanCloseBlocks(`说明[注]结束。\n\n然后是一段话。\n${CLOSE}`);
  assert.equal(parts.filter((p) => p.kind === "json").length, 0);
  assert.ok(parts.every((p) => p.kind === "text"));
  assert.ok(parts.map((p) => p.content).join("").includes("说明[注]结束。"));
});

test("splitOrphanCloseBlocks breaks JSON strings on quote state, not brackets", () => {
  // A `]` inside a string argument is not a structure boundary. A naive
  // bracket counter would cut the call short and lose the real arguments.
  const parts = splitOrphanCloseBlocks(`[{"name":"glob","arguments":{"pattern":"a]b"}}]${CLOSE}`);
  const json = parts.filter((p) => p.kind === "json");
  assert.equal(json.length, 1);
  assert.deepEqual(JSON.parse(json[0].content), [{ name: "glob", arguments: { pattern: "a]b" } }]);
});

test("canonicalArgsText keeps ordinary arguments equivalent across key order", () => {
  assert.equal(canonicalArgsText('{"a":1,"b":{"d":2,"c":3}}'), '{"a":1,"b":{"c":3,"d":2}}');
  assert.equal(
    canonicalArgsText('{"a":1,"b":{"d":2,"c":3}}'),
    canonicalArgsText('{"b":{"c":3,"d":2},"a":1}'),
  );
});

test("canonicalArgsText distinguishes prototype-like argument keys", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const first = `{"${key}":{"x":1}}`;
    const second = `{"${key}":{"x":2}}`;
    assert.equal(canonicalArgsText(first), first, `${key}: first value must be preserved`);
    assert.equal(canonicalArgsText(second), second, `${key}: second value must be preserved`);
    assert.notEqual(canonicalArgsText(first), canonicalArgsText(second), `${key}: values must not collide`);
  }
});

test("canonicalJson and callSig preserve nested prototype-like keys without changing key-order equivalence", () => {
  const first = JSON.parse('{"z":[{"__proto__":{"x":1},"constructor":1,"prototype":2}],"a":1}');
  const reordered = JSON.parse('{"a":1,"z":[{"prototype":2,"constructor":1,"__proto__":{"x":1}}]}');
  const different = JSON.parse('{"a":1,"z":[{"prototype":2,"constructor":1,"__proto__":{"x":2}}]}');
  const expected = '{"a":1,"z":[{"__proto__":{"x":1},"constructor":1,"prototype":2}]}';
  assert.equal(canonicalJson(first), expected);
  assert.equal(canonicalJson(reordered), expected);
  assert.notEqual(canonicalJson(first), canonicalJson(different));
  assert.equal(callSig({ name: "tool", arguments: first }), callSig({ name: "tool", arguments: reordered }));
  assert.notEqual(callSig({ name: "tool", arguments: first }), callSig({ name: "tool", arguments: different }));
});
