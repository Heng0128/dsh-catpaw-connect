/**
 * The continuity guards without a CLI: `planContinuity`'s decision table,
 * `boundaryHash`'s prefix semantics, the on-disk index round-trip, and
 * `renderDeltaContent`'s body (what a delta message actually contains).
 * Persistence coverage includes real concurrent worker processes so the
 * cross-process read/merge/rename contract is exercised, not just mocked.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationIndex,
  boundaryHash,
  CONTINUATION_NOTE,
  conversationKey,
  planContinuity,
} from "./lib/conversation.mjs";
import { catalogFingerprint, renderDeltaContent, repeatedCallSignatures } from "./lib/prompt.mjs";

const SETTINGS = {
  conversationContinuity: true,
  messageChars: 20000,
  toolResultChars: 4000,
  systemPrompt: "transcript",
};

function entry(sentCount, extra = {}) {
  return {
    key: "k",
    conversationId: "conv-1",
    sentCount,
    boundaryHash: "h",
    catalogHash: "c1",
    ok: true,
    at: 1,
    ...extra,
  };
}

function indexedEntry(key, at, extra = {}) {
  return entry(1, { key, conversationId: `conv-${key}`, at, ...extra });
}

const TEST_WAIT = new Int32Array(new SharedArrayBuffer(4));

function indexWorkerSource(indexPath, releasePath, moduleUrl) {
  return `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const indexPath = ${JSON.stringify(indexPath)};
const releasePath = ${JSON.stringify(releasePath)};
const role = process.argv[3];
const wait = new Int32Array(new SharedArrayBuffer(4));
const send = (message) => new Promise((resolve, reject) => {
  process.send(message, (error) => error ? reject(error) : resolve());
});

if (role === "holder") {
  const originalReadFileSync = fs.readFileSync;
  let indexReads = 0;
  fs.readFileSync = (file, ...args) => {
    const result = originalReadFileSync(file, ...args);
    if (String(file) === indexPath && ++indexReads === 2) {
      process.send({ type: "paused" });
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(releasePath)) {
        if (Date.now() > deadline) throw new Error("holder release timed out");
        Atomics.wait(wait, 0, 0, 10);
      }
    }
    return result;
  };
  syncBuiltinESMExports();
}

try {
  const { ConversationIndex } = await import(${JSON.stringify(moduleUrl)});
  const index = new ConversationIndex(indexPath);
  if (role === "holder") {
    index.set(role, indexedEntryForWorker(role, 10));
    await send({ type: "written" });
    process.exit(0);
  }

  await send({ type: "ready" });
  process.on("message", async (message) => {
    if (message?.type !== "go") return;
    await send({ type: "writing" });
    index.set(role, indexedEntryForWorker(role, 20));
    await send({ type: "written" });
    process.exit(0);
  });
} catch (error) {
  try {
    await send({ type: "error", message: error?.stack || String(error) });
  } catch {}
  process.exit(1);
}

function indexedEntryForWorker(key, at) {
  return { key, conversationId: "conv-" + key, sentCount: 1, boundaryHash: "h", catalogHash: "c", ok: true, at };
}
`;
}

function startIndexWorker(indexPath, releasePath, moduleUrl, role) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", indexWorkerSource(indexPath, releasePath, moduleUrl), indexPath, releasePath, role],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  const messages = [];
  const pending = [];
  let stderr = "";
  let spawnError;
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.on("error", (error) => { spawnError = error; });
  child.on("message", (message) => {
    messages.push(message);
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      if (pending[i].type !== message.type) continue;
      const [waiter] = pending.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  const done = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal, stderr, spawnError }));
  });
  function waitFor(type, timeout = 5000) {
    const found = messages.find((message) => message.type === type);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { type, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        const index = pending.indexOf(waiter);
        if (index >= 0) pending.splice(index, 1);
        reject(new Error(`worker ${role} did not send ${type}; stderr: ${stderr}`));
      }, timeout);
      pending.push(waiter);
    });
  }
  return { child, messages, done, waitFor };
}

test("the key separates everything that must not mix", () => {
  const base = { uid: "1", sessionId: "s", model: "64", permissionMode: "dontAsk", directory: "/w" };
  const key = conversationKey(base);
  // deterministic for the same fields
  assert.equal(conversationKey(base), key);
  // and each field that must stay identical for a delta moves it
  assert.notEqual(key, conversationKey({ ...base, sessionId: "s2" }), "another DSH session is another conversation");
  assert.notEqual(key, conversationKey({ ...base, model: "65" }), "another model is a fresh conversation");
  assert.notEqual(key, conversationKey({ ...base, uid: "2" }), "another account stores in another place");
  assert.notEqual(key, conversationKey({ ...base, permissionMode: "default" }), "another mode is another contract");
  assert.notEqual(key, conversationKey({ ...base, directory: "/other" }), "another project folder is another store");
});

test("an unchanged prefix continues; any edit to it falls back to fresh", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "assistant", content: [{ type: "text", text: "answer one" }] },
  ];
  const stored = entry(2, { boundaryHash: boundaryHash(messages, 2) });

  // A strict extension: the new call carries the old prefix plus new messages.
  const extended = [...messages, { role: "user", content: [{ type: "text", text: "second" }] }];
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: stored, messages: extended, catalogHash: "c1" }).mode,
    "delta",
  );

  // The user reworded an old message: the prefix no longer matches.
  const edited = [...messages];
  edited[0] = { ...edited[0], content: [{ type: "text", text: "first, rewritten" }] };
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: stored, messages: [...edited, ...extended.slice(2)], catalogHash: "c1" })
      .reason,
    "edited",
  );

  // The transcript got shorter (messages deleted in DSH).
  assert.equal(planContinuity({ settings: SETTINGS, entry: stored, messages: [messages[0]], catalogHash: "c1" }).reason, "shorter");

  // The same call repeated (nothing new to send) is still a delta; the body
  // degrades to a plain continuation note instead of an empty user message.
  assert.equal(planContinuity({ settings: SETTINGS, entry: stored, messages, catalogHash: "c1" }).mode, "delta");
});

test("a mapping without a usable conversationId is fresh, not a delta into a blank session", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const hash = boundaryHash(messages, 1);
  const broken = { key: "k", sentCount: 1, boundaryHash: hash, catalogHash: "c1", ok: true, at: 1 };
  // a hand-mangled / truncated JSON entry that lost the field entirely
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: broken, messages, catalogHash: "c1" }).reason,
    "no-conversation-id",
  );
  // an empty string is just as unusable
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...broken, conversationId: "" }, messages, catalogHash: "c1" })
      .reason,
    "no-conversation-id",
  );
  // a number is not a conversation id either
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...broken, conversationId: 42 }, messages, catalogHash: "c1" })
      .reason,
    "no-conversation-id",
  );
  // a valid entry keeps the delta path untouched
  const good = entry(1, { boundaryHash: hash });
  const plan = planContinuity({ settings: SETTINGS, entry: good, messages, catalogHash: "c1" });
  assert.equal(plan.mode, "delta");
  assert.equal(plan.conversationId, "conv-1");
});

test("a dirty or missing mapping is fresh; a disabled setting never consults the index", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const stored = entry(1, { boundaryHash: boundaryHash(messages, 1) });
  assert.equal(planContinuity({ settings: SETTINGS, entry: { ...stored, ok: false }, messages, catalogHash: "c1" }).reason, "dirty");
  assert.equal(planContinuity({ settings: SETTINGS, entry: undefined, messages, catalogHash: "c1" }).reason, "no-mapping");
  assert.equal(
    planContinuity({ settings: { ...SETTINGS, conversationContinuity: false }, entry: stored, messages, catalogHash: "c1" }).reason,
    "disabled",
  );
});

test("a dirty marker resumes after side effects, continues after committed text, and stays fresh otherwise", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const stored = entry(1, { boundaryHash: boundaryHash(messages, 1) });
  const dirty = { ...stored, ok: false, backendSessionAlive: true, sideEffects: "none", partialCommitted: false };

  // Nothing durable happened on the backend: the old behavior stands.
  assert.equal(planContinuity({ settings: SETTINGS, entry: dirty, messages, catalogHash: "c1" }).reason, "dirty");

  // Text was already committed → let the model finish from the breakpoint.
  const continued = planContinuity({ settings: SETTINGS, entry: { ...dirty, partialCommitted: true }, messages, catalogHash: "c1" });
  assert.equal(continued.mode, "continue");
  assert.equal(continued.reason, "dirty-partial");
  assert.equal(continued.fromIndex, 1, "the suffix starts where the committed text ended");
  assert.equal(continued.conversationId, "conv-1");

  // A tool ran → replaying the transcript would run it twice, so resume; a tool
  // also outranks committed text, because only the live conversation holds both.
  const resumed = planContinuity({
    settings: SETTINGS,
    entry: { ...dirty, sideEffects: "tool", partialCommitted: true },
    messages,
    catalogHash: "c1",
  });
  assert.equal(resumed.mode, "resume");
  assert.equal(resumed.reason, "dirty-side-effects");
  assert.equal(resumed.conversationId, "conv-1");

  // Only the suffix is sent, so a longer transcript is still resumable.
  const extended = [...messages, { role: "user", content: [{ type: "text", text: "and then?" }] }];
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...dirty, sideEffects: "tool" }, messages: extended, catalogHash: "c1" }).mode,
    "resume",
  );

  // Guards: an unreachable conversation, a rewritten prefix, or a transcript
  // shorter than the marker all fall back to fresh — a dirty marker in front of
  // the wrong transcript is not a continuation.
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...dirty, sideEffects: "tool", backendSessionAlive: false }, messages, catalogHash: "c1" }).reason,
    "dirty",
  );
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...dirty, sideEffects: "tool", conversationId: "" }, messages, catalogHash: "c1" }).reason,
    "dirty",
  );
  const edited = [{ role: "user", content: [{ type: "text", text: "hi, rewritten" }] }];
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...dirty, sideEffects: "tool" }, messages: edited, catalogHash: "c1" }).reason,
    "dirty",
  );
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...dirty, sideEffects: "tool", sentCount: 5 }, messages: extended, catalogHash: "c1" }).reason,
    "dirty",
  );

  // An auxiliary request never rides a dirty live thread either.
  assert.equal(
    planContinuity({ settings: SETTINGS, entry: { ...dirty, sideEffects: "tool" }, messages, catalogHash: "c1", purpose: "summary" }).reason,
    "auxiliary",
  );
});

test("an auxiliary purpose never rides the live thread's delta", () => {
  // `GenerateOptions.purpose` marks a DSH request that is NOT the user's
  // conversation (summary / title / eval). It must not send a delta on the
  // live mapping even when that mapping is perfectly valid — its messages are
  // someone else's prefix, and appending them to the user's CLI conversation
  // would silently corrupt the thread.
  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const stored = entry(1, { boundaryHash: boundaryHash(messages, 1) });
  const plan = planContinuity({ settings: SETTINGS, entry: stored, messages, catalogHash: "c1", purpose: "summary" });
  assert.equal(plan.mode, "fresh");
  assert.equal(plan.reason, "auxiliary");
  // An empty string is not a purpose: ordinary calls keep the delta path.
  assert.equal(planContinuity({ settings: SETTINGS, entry: stored, messages, catalogHash: "c1", purpose: "" }).mode, "delta");
  // The "disabled" reason still wins the wording when continuity is off, so a
  // host that turns the feature off never sees an "auxiliary" that implies it.
  assert.equal(
    planContinuity({ settings: { ...SETTINGS, conversationContinuity: false }, entry: stored, messages, catalogHash: "c1", purpose: "summary" }).reason,
    "disabled",
  );
});

test("the delta body is the new messages only — never the assistant's own words", () => {
  const tools = [{ name: "read", description: "Read a file.", parameters: { type: "object", properties: { file_path: { type: "string" } } } }];
  const options = {
    system: "sys",
    tools,
    messages: [
      { role: "user", content: [{ type: "text", text: "read the file" }] },
      { role: "assistant", content: [{ type: "text", text: "let me read" }, { type: "tool-call", id: "c1", name: "read", arguments: '{"file_path":"/a.txt"}' }] },
      { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "FILE CONTENT" }] },
      { role: "user", content: [{ type: "text", text: "and now summarise" }] },
    ],
  };
  const stored = entry(1); // the first call sent message 0 only
  const body = renderDeltaContent(options, SETTINGS, stored, { catalogChanged: false });
  // The prefix message is not re-sent...
  assert.ok(!body.includes("read the file"));
  // ...the assistant's own answer is not re-sent (the CLI's store has it)...
  assert.ok(!body.includes("let me read"));
  // ...but its tool result and the new user message are, in order...
  assert.ok(body.indexOf("FILE CONTENT") < body.indexOf("and now summarise"));
  // ...and the static tool contract is NOT restated: this transcript already
  // shows a call the model made itself, so P2 drops the boilerplate (only a
  // repeated-signature notice or a previous-round signal earns it back).
  assert.doesNotMatch(body, /<tool_protocol>/, "no static restatement in an established conversation");
});

test("a stuck delta still restates the protocol — the repeat notice is not boilerplate", () => {
  // The other half of P2's contract: the block may only lose its STATIC text.
  // A repeated-signature notice describes this very turn, so the whole block
  // (wording unchanged) still rides the delta.
  const tools = [{ name: "read", description: "Read a file.", parameters: { type: "object", properties: { file_path: { type: "string" } } } }];
  const messages = [
    { role: "user", content: [{ type: "text", text: "read the file" }] },
    ...[0, 1, 2].flatMap((i) => [
      { role: "assistant", content: [{ type: "tool-call", id: `c${i}`, name: "read", arguments: '{"file_path":"/a.txt"}' }] },
      { role: "tool", toolCallId: `c${i}`, content: [{ type: "text", text: `read ${i}` }] },
    ]),
    { role: "user", content: [{ type: "text", text: "and now summarise" }] },
  ];
  const stored = entry(1);
  const body = renderDeltaContent({ system: "sys", tools, messages }, SETTINGS, stored, {
    catalogChanged: false,
    repeated: repeatedCallSignatures(messages),
  });
  assert.match(body, /<tool_protocol>/, "the earned block is injected");
  assert.match(body, /以下调用本会话已同名同参执行过多次：.*×3/, "and it names the ×3 signature");
});

test("a moved contract ships a context_update with the replacement sections", () => {
  const options = {
    system: "sys v2",
    tools: [
      { name: "read", description: "Read a file.", parameters: { type: "object", properties: { file_path: { type: "string" } } } },
      { name: "write", description: "Write a file.", parameters: { type: "object", properties: { file_path: { type: "string" }, content: { type: "string" } } } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };
  const stored = entry(0);
  const body = renderDeltaContent(options, SETTINGS, stored, { catalogChanged: true });
  assert.match(body, /<context_update>/);
  assert.match(body, /sys v2/);
  assert.match(body, /dsh_write/, "the fresh section names the aliased catalogue");
});

test("an empty delta falls back to the plain continuation note", () => {
  const options = {
    tools: [],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  };
  const stored = entry(1);
  assert.equal(renderDeltaContent(options, SETTINGS, stored, { catalogChanged: false }), CONTINUATION_NOTE);
});

test("the catalog fingerprint moves exactly when the contract moves", () => {
  const settings = { systemPrompt: "transcript" };
  const tools = [{ name: "read", description: "d", parameters: { type: "object", properties: {} } }];
  const stable = catalogFingerprint({ system: "s", tools, messages: [] }, settings);
  assert.equal(catalogFingerprint({ system: "s", tools, messages: [{ role: "user", content: [] }] }, settings), stable, "transcript movement is not a contract movement");
  assert.notEqual(catalogFingerprint({ system: "s changed", tools, messages: [] }, settings), stable, "a system-prompt edit is");
  assert.notEqual(catalogFingerprint({ system: "s", tools: [...tools, { name: "write", description: "d", parameters: {} }], messages: [] }, settings), stable, "a tool addition is");
  assert.notEqual(catalogFingerprint({ system: "s", tools, messages: [] }, { ...settings, systemPrompt: "none" }), stable, "a mode switch is");
});

test("the on-disk index round-trips and survives a process restart", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");

  const index = new ConversationIndex(path);
  const key = conversationKey({ uid: "1", sessionId: "s", model: "64", permissionMode: "dontAsk", directory: "/w" });
  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  index.set(key, {
    key,
    conversationId: "conv-42",
    sentCount: 1,
    boundaryHash: boundaryHash(messages, 1),
    catalogHash: "c1",
    ok: true,
    at: Date.now(),
  });

  // A second instance (a "restarted DSH") reads the same file back.
  const reloaded = new ConversationIndex(path);
  const back = reloaded.get(key);
  assert.equal(back.conversationId, "conv-42");
  assert.equal(back.sentCount, 1);

  // A dirty marker stays readable on purpose: it carries what the backend
  // already did before the turn broke (side effects, committed text, whether
  // the conversation is still addressable), and planContinuity needs exactly
  // that to choose resume / continue / fresh. Hiding it would make every crash
  // a `fresh` turn — and a fresh turn replays the tools that already ran.
  reloaded.set(key, {
    ...back,
    ok: false,
    sideEffects: "tool",
    backendSessionAlive: true,
    partialCommitted: true,
    dirtyCause: "error",
  });
  const again = new ConversationIndex(path);
  const marker = again.get(key);
  assert.equal(marker.ok, false, "the dirty marker survives a restart");
  assert.equal(marker.sideEffects, "tool");
  assert.equal(planContinuity({ settings: SETTINGS, entry: marker, messages, catalogHash: "c1" }).mode, "resume");

  // forget() drops the key for good.
  again.forget(key);
  assert.equal(new ConversationIndex(path).get(key), undefined);

  // A corrupt file degrades to an empty index, never a throw.
  writeFileSync(path, "{ not json");
  assert.equal(new ConversationIndex(path).get(key), undefined);
});

test("persist keeps only the most recent entries", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const index = new ConversationIndex(path);
  for (let i = 0; i < 150; i += 1) {
    index.set(`key-${i}`, { key: `key-${i}`, conversationId: `c${i}`, sentCount: 1, boundaryHash: "h", catalogHash: "c", ok: true, at: i });
  }
  const kept = JSON.parse(readFileSync(path, "utf8")).entries;
  assert.ok(Object.keys(kept).length <= 100, "the cap trims the old tail");
  assert.ok(kept["key-149"], "the newest entry survives");
  assert.equal(kept["key-0"], undefined, "the oldest is trimmed");
});

test("the in-memory index stays bounded to the newest 100 entries", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-mem-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const index = new ConversationIndex(path);
  for (let i = 0; i < 150; i += 1) {
    index.set(`key-${i}`, { key: `key-${i}`, conversationId: `c${i}`, sentCount: 1, boundaryHash: "h", catalogHash: "c", ok: true, at: i });
  }
  assert.equal(index.entries.size, 100, "persist() prunes the in-memory map to the cap");
  assert.ok(index.entries.has("key-149"), "the newest entry survives in memory");
  assert.equal(index.entries.has("key-0"), false, "the oldest falls out of memory");
});

test("sequential writes from two stale instances merge without losing mappings", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-merge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const first = new ConversationIndex(path);
  const second = new ConversationIndex(path);

  first.set("first", indexedEntry("first", 10));
  second.set("second", indexedEntry("second", 20));
  let stored = JSON.parse(readFileSync(path, "utf8")).entries;
  assert.deepEqual(Object.keys(stored).sort(), ["first", "second"], "the second writer keeps the first writer's row");

  // A later unrelated write must not resurrect a key another instance removed.
  first.forget("first");
  second.set("third", indexedEntry("third", 30));
  stored = JSON.parse(readFileSync(path, "utf8")).entries;
  assert.deepEqual(Object.keys(stored).sort(), ["second", "third"]);
  assert.equal(new ConversationIndex(path).get("first"), undefined);
});

test("concurrent worker processes serialize the full read/merge/rename transaction", { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-processes-"));
  const path = join(dir, "conversations.json");
  const releasePath = join(dir, "release-holder");
  const moduleUrl = new URL("./lib/conversation.mjs", import.meta.url).href;
  const workers = [];
  writeFileSync(path, JSON.stringify({ entries: {} }));
  t.after(() => {
    for (const worker of workers) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill();
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const holder = startIndexWorker(path, releasePath, moduleUrl, "holder");
  workers.push(holder);
  await holder.waitFor("paused");

  const writer = startIndexWorker(path, releasePath, moduleUrl, "writer");
  workers.push(writer);
  await writer.waitFor("ready");
  writer.child.send({ type: "go" });
  await writer.waitFor("writing");

  if (existsSync(`${path}.lock`)) {
    // The holder is inside persist with the lock held. The second process
    // must still be waiting rather than publishing a competing snapshot.
    Atomics.wait(TEST_WAIT, 0, 0, 100);
    assert.equal(writer.messages.some((message) => message.type === "written"), false);
  } else {
    // This branch makes the pre-lock implementation fail deterministically:
    // let the second writer finish before releasing the holder's stale read.
    await writer.waitFor("written");
  }

  writeFileSync(releasePath, "go");
  const [holderResult, writerResult] = await Promise.all([holder.done, writer.done]);
  assert.equal(holderResult.code, 0, holderResult.stderr || String(holderResult.spawnError || ""));
  assert.equal(writerResult.code, 0, writerResult.stderr || String(writerResult.spawnError || ""));
  const stored = JSON.parse(readFileSync(path, "utf8")).entries;
  assert.deepEqual(Object.keys(stored).sort(), ["holder", "writer"], "both processes' distinct keys survive");
  assert.equal(existsSync(`${path}.lock`), false, "the lock directory is cleaned up");
  rmSync(releasePath, { force: true });
  assert.deepEqual(readdirSync(dir), ["conversations.json"], "no lock or atomic-write temp files remain");
});

test("a crashed writer's lock is recovered without stealing a live owner", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-stale-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const exited = spawnSync(process.execPath, ["--eval", ""], { stdio: "ignore" });
  assert.equal(exited.status, 0);
  assert.throws(() => process.kill(exited.pid, 0), (error) => error.code === "ESRCH");

  const lockPath = `${path}.lock`;
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, "stale-token.owner"), JSON.stringify({ pid: exited.pid, token: "stale-token", createdAt: Date.now() }));
  const index = new ConversationIndex(path);
  index.set("recovered", indexedEntry("recovered", 1));

  assert.equal(new ConversationIndex(path).get("recovered").conversationId, "conv-recovered");
  assert.equal(existsSync(lockPath), false, "the dead owner's lock is removed");
});

test("a live lock times out best-effort and leaves local changes retryable", { timeout: 5000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-live-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const lockPath = `${path}.lock`;
  mkdirSync(lockPath);
  const ownerPath = join(lockPath, "live-token.owner");
  const ownerText = JSON.stringify({ pid: process.pid, token: "live-token", createdAt: Date.now() });
  writeFileSync(ownerPath, ownerText);

  const index = new ConversationIndex(path, { lockTimeoutMs: 25 });
  assert.doesNotThrow(() => index.set("pending", indexedEntry("pending", 1)));
  assert.equal(index.dirtyKeys.has("pending"), true, "a lock timeout does not acknowledge the write");
  assert.ok(index.lastWriteError, "the lock timeout is on the record instead of silent");
  assert.match(index.lastWriteError.reason, /锁超时/);
  assert.equal(index.writeFailureCount, 1);
  assert.equal(existsSync(path), false, "the live owner's lock is never bypassed");
  assert.equal(readFileSync(ownerPath, "utf8"), ownerText, "the live lock is not stolen or modified");

  rmSync(lockPath, { recursive: true, force: true });
  index.persist();
  assert.equal(new ConversationIndex(path).get("pending").conversationId, "conv-pending", "a later persist retries the pending row");
  assert.equal(index.lastWriteError, null, "a durable write clears the failure note");
  assert.equal(existsSync(lockPath), false);
});

test("duplicate keys keep the newest entry by at across stale instances", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-newest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const stale = new ConversationIndex(path);
  const writer = new ConversationIndex(path);

  stale.set("shared", indexedEntry("shared", 10, { conversationId: "old" }));
  writer.set("shared", indexedEntry("shared", 20, { conversationId: "new" }));
  stale.set("other", indexedEntry("other", 30));
  assert.equal(
    new ConversationIndex(path).get("shared").conversationId,
    "new",
    "a newer disk row beats the stale in-memory copy",
  );

  stale.set("shared", indexedEntry("shared", 40, { conversationId: "newest" }));
  assert.equal(
    new ConversationIndex(path).get("shared").conversationId,
    "newest",
    "a newer local row beats the disk copy",
  );
});

test("multi-instance merging happens before the 100-entry cap", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-merge-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const first = new ConversationIndex(path);
  const second = new ConversationIndex(path);

  for (let i = 0; i < 60; i += 1) first.set(`a-${i}`, indexedEntry(`a-${i}`, i + 1));
  for (let i = 0; i < 60; i += 1) second.set(`b-${i}`, indexedEntry(`b-${i}`, i + 101));

  const stored = JSON.parse(readFileSync(path, "utf8")).entries;
  assert.equal(Object.keys(stored).length, 100);
  assert.equal(second.entries.size, 100, "the merged in-memory snapshot is bounded too");
  assert.ok(stored["b-0"], "the newest 60 rows survive");
  assert.ok(stored["a-20"], "the boundary row survives");
  assert.equal(stored["a-0"], undefined, "the oldest row is pruned after merging");
});

test("a pre-existing legacy temp file cannot collide with an atomic write", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-temp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  const legacyTmp = `${path}.tmp`;
  writeFileSync(legacyTmp, "another process owns this");

  const index = new ConversationIndex(path);
  index.set("k", indexedEntry("k", 1));
  assert.equal(readFileSync(legacyTmp, "utf8"), "another process owns this", "the old fixed temp name is untouched");
  assert.equal(new ConversationIndex(path).get("k").conversationId, "conv-k");
  assert.deepEqual(readdirSync(dir).sort(), ["conversations.json", "conversations.json.tmp"]);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("malformed disk rows are ignored and never written back", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-shapes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");

  for (const data of [null, [], { entries: [] }, { entries: "nope" }]) {
    writeFileSync(path, JSON.stringify(data));
    assert.equal(new ConversationIndex(path).entries.size, 0);
  }

  writeFileSync(path, JSON.stringify({
    entries: {
      good: indexedEntry("good", 5),
      mismatch: indexedEntry("different-key", 6),
      bad_at: indexedEntry("bad_at", 7, { at: "7" }),
      bad_ok: indexedEntry("bad_ok", 8, { ok: "yes" }),
      bad_delta: indexedEntry("bad_delta", 9, { conversationId: "", sentCount: -1 }),
      array: [],
      nil: null,
    },
  }));
  const index = new ConversationIndex(path);
  assert.deepEqual([...index.entries.keys()], ["good"]);
  index.set("new", indexedEntry("new", 10));
  const stored = JSON.parse(readFileSync(path, "utf8")).entries;
  assert.deepEqual(Object.keys(stored).sort(), ["good", "new"]);
});

test("a failed atomic rename cleans its temp file and remains best-effort", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  mkdirSync(path); // renaming a file over a directory must fail

  const index = new ConversationIndex(path);
  assert.doesNotThrow(() => index.set("k", indexedEntry("k", 1)));
  assert.deepEqual(readdirSync(dir), ["conversations.json"], "the unique temp file and lock are cleaned up");
  assert.equal(index.dirtyKeys.has("k"), true, "a failed write remains pending");
  assert.ok(index.lastWriteError, "an IO fault is recorded too");
  assert.match(index.lastWriteError.reason, /^IO/);
  assert.equal(index.writeFailureCount, 1);
  const plan = planContinuity({ settings: SETTINGS, entry: new ConversationIndex(path).get("k"), messages: [] });
  assert.equal(plan.mode, "fresh", "a failed index write degrades to a full conversation");
  assert.equal(plan.reason, "no-mapping");

  rmSync(path, { recursive: true, force: true });
  index.persist();
  assert.equal(new ConversationIndex(path).get("k").conversationId, "conv-k", "the pending row survives a later retry");
  assert.equal(index.lastWriteError, null, "the successful retry clears the IO note");
  assert.deepEqual(readdirSync(dir), ["conversations.json"]);
});

test("a mapping write failure is observable without changing any continuity decision", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catpaw-index-observe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "conversations.json");
  mkdirSync(path); // every persist fails the same way

  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const index = new ConversationIndex(path);
  index.set("k", {
    key: "k",
    conversationId: "conv-k",
    sentCount: 1,
    boundaryHash: boundaryHash(messages, 1),
    catalogHash: "c",
    ok: true,
    at: 1,
  });

  // The in-memory row still serves this instance's plan...
  assert.equal(planContinuity({ settings: SETTINGS, entry: index.get("k"), messages }).mode, "delta");
  // ...while a fresh reader of the untouched disk degrades to fresh, exactly as
  // it did before the failure was recorded.
  const fromDisk = planContinuity({ settings: SETTINGS, entry: new ConversationIndex(path).get("k"), messages });
  assert.equal(fromDisk.mode, "fresh");
  assert.equal(fromDisk.reason, "no-mapping");
  assert.ok(index.lastWriteError, "the failure is recorded, not swallowed");
});
