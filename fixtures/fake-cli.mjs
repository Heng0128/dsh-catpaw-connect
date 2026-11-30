#!/usr/bin/env node
/**
 * A stand-in for `catpaw-cli server`, for tests that need the adapter's real
 * code path without a network or an account.
 *
 * It speaks just enough of the contract the plugin relies on:
 *   - prints one line containing `http://127.0.0.1:<port>` on stdout
 *   - answers `POST /api` with JSON-RPC, and streams SSE when `stream: true`
 *   - records every request it received into $FAKE_CLI_LOG for assertions
 *
 * The scripted answer comes from $FAKE_SCENARIO:
 *   text        — a few deltas, a `model_end`, `agent_end`, then the result
 *   tool        — prose, then a marker block split across frames
 *   toolWrite   — prose, then a dsh_write marker block (the model's file
 *                 writes only leave through the DSH tool set)
 *   toolQuoted  — prose that quotes the marker pair without any real call
 *   toolMalformed — the call list followed by a duplicated closing sequence
 *                 (`...}] }]`): the calls must still execute, no raw markers
 *   toolBroken  — a call list cut off mid-object: nothing executes, and the
 *                 answer carries a one-line note, not the raw block
 *   toolRawJson — the observed LongCat slip: the call list arrives as BARE
 *                 JSON with no marker block at all; the live raw-call path
 *                 must rescue it (the call executes, nothing raw prints)
 *   longcat     — prose, then LongCat's own XML block
 *   rich        — a two-turn run that compacted its own context: run-level
 *                 telemetry (model_start / compact_end / totalTurns) rides in
 *   pending     — a run that paused on a native tool's permission prompt
 *                 (interaction_pending + agent_end reason=interaction_pending)
 *   empty       — no content at all
 *   stalled     — keeps the socket open with comments and never sends content
 *   streamDeath — sends half the SSE, then destroys the socket mid-stream
 *                 (a backend that dies mid-answer; the read loop must finish
 *                 as a retryable TRANSPORT error, not a permanent one)
 */
import { createServer } from "node:http";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

// Read per request: one long-lived fake server has to serve several scripted
// calls in a row, and a test may want to change what the next one does.
const currentScenario = () =>
  process.env.FAKE_SCENARIO_FILE
    ? readFileSync(process.env.FAKE_SCENARIO_FILE, "utf8").trim() || "text"
    : process.env.FAKE_SCENARIO ?? "text";
const scenario = currentScenario();
const logPath = process.env.FAKE_CLI_LOG ?? "";

// The fake build's native-tool surface, and what the model currently sees of
// it. `FAKE_TOOLS` is the full offered set (a test points it at, say,
// ["bash","powershell","future_tool"] to stand in for a build the bridge's
// seed list never named); the launch config's excludeTools/includeTools
// compose exactly the way the real CLI's do, and `server.configure` re-applies
// them — so the bridge's discovery-and-patch path runs for real here.
const FAKE_OFFERED = process.env.FAKE_TOOLS
  ? JSON.parse(process.env.FAKE_TOOLS)
  : ["bash", "powershell"];
function fakeVisibleAfter(config = {}) {
  let set = [...FAKE_OFFERED];
  if (Array.isArray(config.includeTools) && config.includeTools.length > 0) {
    set = set.filter((name) => config.includeTools.includes(name));
  }
  if (Array.isArray(config.excludeTools) && config.excludeTools.length > 0) {
    set = set.filter((name) => !config.excludeTools.includes(name));
  }
  return set;
}
// What the model currently sees of the offered set. Seeded from the launch
// config (the same one the real CLI applies from CATPAW_CONFIG_CONTENT at
// spawn) and re-seeded by every `server.configure` the bridge sends.
let fakeVisible = null;

// One line per process, so a test can tell a restart from a reused server. The
// launch config rides along: tests assert which native tool surface the bridge
// handed the CLI (includeTools whitelist vs excludeTools list). The same
// config seeds what the model "sees" of FAKE_TOOLS — the fake's launch-time
// exclude/include composition, exactly what the real CLI does with
// CATPAW_CONFIG_CONTENT.
let launchConfig = null;
if (process.env.CATPAW_CONFIG_CONTENT) {
  try {
    launchConfig = JSON.parse(process.env.CATPAW_CONFIG_CONTENT);
  } catch {}
}
fakeVisible = fakeVisibleAfter(launchConfig ?? {});
if (logPath) {
  appendFileSync(logPath, `${JSON.stringify({ event: "server-start", pid: process.pid, config: launchConfig })}\n`);
}

const corpus = {
  text: "先说明一下，这是一段用于测试的连续文本，会被拆成很多帧送出去。",
  tool: "我来看一下。",
  toolMulti: "我来看两个。",
  toolWrite: "我写个文件。",
  toolMalformed: "我写个文件，只是收尾打重了。",
  toolBroken: "我写个文件，写到一半被截断了。",
  toolRawJson: "我来运行命令。",
  rich: "一段被 CLI 内部压缩过上下文的回答。",
  pending: "",
  // the markers QUOTED in prose (a summary of this repo's own docs contains
  // them verbatim): there is no real call, so the markers and the tail must
  // survive as text
  toolQuoted: "模型输出：`<<<catpaw_tool_call>>>` + JSON 数组 + `<<<end_catpaw_tool_call>>>`，工具名带 dsh_ 前缀。",
  longcat: "我先确认一下。",
  reasoning: "先想清楚再回答。",
  bracket: "我来读一下文件。",
  empty: "",
  stalled: "",
  streamDeath: "先说一半。",
};

const REASONING = "第一步，理解问题。第二步，给出结论。";

// The bare-JSON call list the `toolRawJson` scenario feeds: what the model
// writes when it forgets the marker block entirely (the observed LongCat
// slip). The live raw-call path must rescue it.
const BARE_JSON_CALL = '[{"name":"dsh_bash","arguments":{"command":"ls -la"}}]';

// What the real CLI reports on the last model_end and on agent_end: token
// stats ride `model_end.data.contextInfo.usage`, the points cost rides
// `agent_end.data.roundInfo.creditCost`. The adapter forwards both.
const USAGE = {
  promptTokens: 3130,
  completionTokens: 3862,
  totalTokens: 10960,
  cacheReadTokens: 3968,
  cacheWriteTokens: 0,
};
const CREDIT_COST = "0.06000000";

function frames(conversationId, answer) {
  const out = [];
  if (scenario === "stalled") {
    out.push(null); // no frames at all: the caller keeps the socket open
    return out;
  }
  if (scenario === "bracket") {
    // exactly what a real session produced when the model copied the old
    // transcript rendering instead of emitting the protocol
    const line = '[tool call: dsh_read {"file_path":"/tmp/a.js","todos":[1,2]}]';
    for (let i = 0; i < answer.length; i += 3) out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 3) } });
    for (let i = 0; i < line.length; i += 5) out.push({ type: "model_chunk", data: { content: line.slice(i, i + 5) } });
    out.push({ type: "turn_end", data: { turn: 1, conversationId } });
    out.push({ type: "agent_end", data: { reason: "completed", roundInfo: { creditCost: CREDIT_COST }, conversationId } });
    return out;
  }
  if (scenario === "reasoningNewline") {
    // The LongCat backend opens reasoning streams with a bare newline; the
    // bridge must not hand the host a thinking block that starts with one
    // (the host's settled row summarizes by the first line and would render
    // a blank strip).
    const NL = "\n" + REASONING;
    for (let i = 0; i < NL.length; i += 3) {
      out.push({ type: "model_chunk", data: { reasoningContent: NL.slice(i, i + 3) } });
    }
    for (let i = 0; i < answer.length; i += 3) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 3) } });
    }
    out.push({
      type: "model_end",
      data: {
        message: {
          content: [
            { type: "reasoning", text: NL },
            { type: "text", text: answer },
          ],
        },
        contextInfo: { usage: USAGE },
      },
    });
    out.push({ type: "turn_end", data: { turn: 1, conversationId } });
    out.push({
      type: "agent_end",
      data: { reason: "completed", roundInfo: { creditCost: CREDIT_COST }, conversationId },
    });
    return out;
  }
  if (scenario === "reasoning") {
    for (let i = 0; i < REASONING.length; i += 3) {
      out.push({ type: "model_chunk", data: { reasoningContent: REASONING.slice(i, i + 3) } });
    }
    for (let i = 0; i < answer.length; i += 3) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 3) } });
    }
    out.push({
      type: "model_end",
      data: {
        message: {
          content: [
            { type: "reasoning", text: REASONING },
            { type: "text", text: answer },
          ],
        },
        contextInfo: { usage: USAGE },
      },
    });
    out.push({ type: "turn_end", data: { turn: 1, conversationId } });
    out.push({ type: "agent_end", data: { reason: "completed", roundInfo: { creditCost: CREDIT_COST }, conversationId } });
    return out;
  }
  if (scenario === "rich") {
    // A two-turn run whose backend compacted its own context: the answer is
    // short, the run-level telemetry (model_start / compact_end / totalTurns)
    // is the point.
    out.push({ type: "model_start", data: { turn: 1 } });
    for (let i = 0; i < answer.length; i += 3) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 3) } });
    }
    out.push({
      type: "model_end",
      data: { message: { content: [{ type: "text", text: answer }] }, contextInfo: { usage: USAGE } },
    });
    out.push({ type: "compact_end", data: { from: 90000, to: 42000 } });
    out.push({ type: "turn_end", data: { turn: 2, conversationId } });
    out.push({
      type: "agent_end",
      data: {
        reason: "completed",
        totalTurns: 2,
        roundDurationMs: 8200,
        roundInfo: { creditCost: CREDIT_COST },
        conversationId,
      },
    });
    return out;
  }
  if (scenario === "pending") {
    // The run paused on a native tool's permission prompt. The bridge has no
    // approval UI, so it must say which tool was waiting instead of a generic
    // "stalled on a confirmation".
    out.push({ type: "model_chunk", data: { content: "我来写文件。" } });
    out.push({ type: "turn_end", data: { turn: 1, conversationId } });
    out.push({
      type: "interaction_pending",
      data: { toolName: "write", message: "需要权限：写入 /tmp/protected.txt" },
    });
    out.push({
      type: "agent_end",
      data: { reason: "interaction_pending", roundInfo: { creditCost: CREDIT_COST }, conversationId },
    });
    return out;
  }
  if (scenario === "tool") {
    for (let i = 0; i < answer.length; i += 2) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 2) } });
    }
    const block =
      "<<<catpaw_tool_call>>>[{\"name\":\"dsh_bash\",\"arguments\":{\"command\":\"cat /tmp/probe.txt\"}}]<<<end_catpaw_tool_call>>>";
    // split so the marker straddles several frames, which is the hard case
    for (let i = 0; i < block.length; i += 7) {
      out.push({ type: "model_chunk", data: { content: block.slice(i, i + 7) } });
    }
  } else if (scenario === "toolMulti") {
    // a native block carrying TWO calls, so the live path has to reveal each one
    // as it balances and the end pass must not repeat either. Split the way the
    // marker scenario does so both objects straddle frames.
    for (let i = 0; i < answer.length; i += 2) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 2) } });
    }
    const block =
      "<<<catpaw_tool_call>>>[{\"name\":\"dsh_read\",\"arguments\":{\"file_path\":\"/a.js\"}},{\"name\":\"dsh_bash\",\"arguments\":{\"command\":\"ls\"}}]<<<end_catpaw_tool_call>>>";
    for (let i = 0; i < block.length; i += 7) {
      out.push({ type: "model_chunk", data: { content: block.slice(i, i + 7) } });
    }
  } else if (scenario === "toolWrite") {
    // file writes only leave through the DSH tool set: the block names the
    // aliased dsh_write, and the bridge must hand the harness the real `write`
    for (let i = 0; i < answer.length; i += 2) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 2) } });
    }
    const block =
      "<<<catpaw_tool_call>>>[{\"name\":\"dsh_write\",\"arguments\":{\"file_path\":\"/tmp/out.txt\",\"content\":\"hello\"}}]<<<end_catpaw_tool_call>>>";
    for (let i = 0; i < block.length; i += 7) {
      out.push({ type: "model_chunk", data: { content: block.slice(i, i + 7) } });
    }
  } else if (scenario === "toolMalformed") {
    // the observed slip: the call list is complete, then the closing sequence
    // is repeated (`] }]`). The calls must still execute; the extras are
    // outside the first balanced array and belong nowhere.
    for (let i = 0; i < answer.length; i += 2) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 2) } });
    }
    const block =
      "<<<catpaw_tool_call>>>[{\"name\":\"dsh_write\",\"arguments\":{\"file_path\":\"/tmp/out.txt\",\"content\":\"hello\"}}] }]<<<end_catpaw_tool_call>>>";
    for (let i = 0; i < block.length; i += 7) {
      out.push({ type: "model_chunk", data: { content: block.slice(i, i + 7) } });
    }
  } else if (scenario === "toolBroken") {
    // the block is cut off mid-object: no call is complete, so nothing
    // executes and the end pass must say so in one line, not dump the raw block.
    for (let i = 0; i < answer.length; i += 2) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 2) } });
    }
    const block = "<<<catpaw_tool_call>>>[{\"name\":\"dsh_bas";
    for (let i = 0; i < block.length; i += 7) {
      out.push({ type: "model_chunk", data: { content: block.slice(i, i + 7) } });
    }
  } else if (scenario === "toolRawJson") {
    // no marker block at all: prose, then the bare-JSON call list split
    // across frames the way a real stream arrives. The rescue path has to
    // find the candidate, parse it, and emit the call.
    for (let i = 0; i < answer.length; i += 2) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 2) } });
    }
    for (let i = 0; i < BARE_JSON_CALL.length; i += 7) {
      out.push({ type: "model_chunk", data: { content: BARE_JSON_CALL.slice(i, i + 7) } });
    }
  } else if (scenario === "longcat") {
    for (let i = 0; i < answer.length; i += 2) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 2) } });
    }
    const block =
      "<longcat_tool_call>bash\n<longcat_arg_key>command</longcat_arg_key>\n<longcat_arg_value>ls</longcat_arg_value>\n</longcat_tool_call>";
    for (let i = 0; i < block.length; i += 5) {
      out.push({ type: "model_chunk", data: { content: block.slice(i, i + 5) } });
    }
  } else {
    for (let i = 0; i < answer.length; i += 3) {
      out.push({ type: "model_chunk", data: { content: answer.slice(i, i + 3) } });
    }
  }
  out.push({
    type: "model_end",
    data: {
      message: {
        content: [
          {
            type: "text",
            text:
              // toolRawJson: the settled text is the WHOLE turn (prose + the
              // rescued bare JSON), so the settle comparison matches; the tool
              // scenarios send "" because their marker blocks are not text.
              scenario === "toolRawJson"
                ? answer + BARE_JSON_CALL
                : ["tool", "toolMulti", "toolWrite", "toolMalformed", "toolBroken"].includes(scenario)
                  ? ""
                  : answer,
          },
        ],
      },
      contextInfo: { usage: USAGE },
    },
  });
  out.push({ type: "turn_end", data: { turn: 1, conversationId } });
  out.push({
    type: "agent_end",
    data: {
      reason: process.env.FAKE_END_REASON ?? "completed",
      roundInfo: { creditCost: CREDIT_COST },
      conversationId,
    },
  });
  return out;
}

const jsonReply = (res, id, result) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
};

const server = createServer((req, res) => {
  // The real CLI answers GET /ping with a bare JSON-RPC pong; the doctor's
  // health line and the server's liveness checks ride on it.
  if (req.method === "GET" && req.url === "/ping") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: null, result: "pong" }));
    return;
  }
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let message = {};
    try {
      message = JSON.parse(body || "{}");
    } catch {}
    if (logPath) appendFileSync(logPath, `${JSON.stringify(message)}\n`);

    // The fake build's conversation: the id a request names is the one the
    // frames carry back (the real CLI continues the same stored
    // conversation); a request that names none opens "fake-conversation".
    const convId =
      typeof message.params?.conversationId === "string" && message.params.conversationId
        ? message.params.conversationId
        : "fake-conversation";

    if (message.method === "agent.stop") {
      jsonReply(res, message.id, { status: "stopped", conversationId: convId });
      return;
    }

    if (message.method === "agent.getAvailableTools") {
      jsonReply(
        res,
        message.id,
        (fakeVisible ?? []).map((name) => ({ toolUseName: name, toolDescrption: "", enabled: true })),
      );
      return;
    }

    if (message.method === "server.configure") {
      // Re-apply the tool filters the way the real server does: the offered
      // set, through the new include/exclude composition.
      fakeVisible = fakeVisibleAfter(message.params?.config ?? {});
      jsonReply(res, message.id, { status: "configured", timestamp: Date.now() });
      return;
    }

    if (message.method === "agent.status") {
      jsonReply(res, message.id, { status: "completed", conversationId: convId, permissionMode: "dontAsk" });
      return;
    }

    if (message.method === "server.info") {
      jsonReply(res, message.id, { name: "Fake CatPaw Agent Server", version: "0.0.0-fake", architecture: "fake" });
      return;
    }

    if (!message.stream) {
      jsonReply(res, message.id, { status: "completed", conversationId: convId });
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const scenario = currentScenario();
    if (scenario === "stalled") {
      // Keep the socket open and send nothing: this is what a stalled backend
      // looks like to the adapter.
      res.write(": keep-alive\n\n");
      return;
    }
    if (scenario === "streamDeath") {
      // Send half the answer, then drop the socket: what a backend that dies
      // mid-answer looks like to the adapter's read loop (the connection
      // resets; undici surfaces it as `fetch failed` with an ECONNRESET).
      res.write(`data: ${JSON.stringify({ event: { type: "model_chunk", data: { content: corpus[scenario] } } })}\n\n`);
      setImmediate(() => req.socket.destroy());
      return;
    }
    for (const event of frames(convId, corpus[scenario] ?? "")) {
      if (event === null) continue;
      res.write(`data: ${JSON.stringify({ event })}\n\n`);
    }
    res.write(
      `data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { status: "completed", conversationId: convId } })}\n\n`,
    );
    res.end();
  });
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  // the plugin only needs to see the address somewhere on stdout
  process.stdout.write(`catpaw-cli server listening on http://127.0.0.1:${port}\n`);
  if (process.env.FAKE_CLI_READY) writeFileSync(process.env.FAKE_CLI_READY, String(port));
});
