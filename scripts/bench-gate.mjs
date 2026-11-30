// Dev-only benchmark for the gate hot path (NOT part of the package; delete
// after use). Measures per-frame drain cost of the refactored
// TextChannel + MarkerGate on representative workloads, in the same shape as
// the pre-refactor prototype numbers in the design notes:
//   W1 plain prose 100KB, 2-char frames      (was 1844ms CPU pre-refactor)
//   W2 mixed 100KB prose + JSON data + 2 marker blocks
//   W3 32KB undetermined raw span            (was ~922ms CPU pre-refactor)
// Per-frame cost is reported as TOTAL wall time over the whole workload
// (process.cpuUsage() quantises coarsely on this Windows box, and wall
// noise matters less at the 50k-frame scale than at single frames).
import { MarkerGate, TextChannel, TOOL_CALL_OPEN, TOOL_CALL_CLOSE, callStreamState, extractStreamingCalls } from "../stream-text.mjs";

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

// NOTE on measurement: process.cpuUsage() on this Windows box quantises to
// ~1ms, so per-frame deltas come out zero. performance.now() has ~µs
// resolution and is what we use; numbers are wall (noisier on a shared
// machine than CPU would be, but the ORDER OF MAGNITUDE is the point: the
// pre-refactor prototype measured 1844ms / 922ms TOTAL CPU for W1 / W3).
/** Feed `text` 2 chars at a time; return per-frame wall times (ms). */
function timedFrames(text) {
  const ch = new TextChannel();
  const gate = new MarkerGate(ch);
  const times = [];
  for (let i = 0; i < text.length; i += 2) {
    const t0 = performance.now();
    gate.push(text.slice(i, i + 2));
    times.push(performance.now() - t0);
  }
  gate.flush();
  return times;
}

function bench(name, text) {
  timedFrames(text); // warm run: JIT + steady-state allocations
  const runs = [timedFrames(text), timedFrames(text)];
  const times = runs.map((t) => t.sort((a, b) => a - b)).sort((a, b) => a[0] - b[0]);
  const best = times[0]; // quietest of the two runs
  const avg = best.reduce((a, b) => a + b, 0) / best.length;
  const p50 = best[Math.floor(best.length * 0.5)];
  const p99 = best[Math.floor(best.length * 0.99)];
  const total = best.reduce((a, b) => a + b, 0);
  console.log(
    `${name}: frames=${best.length} total=${total.toFixed(0)}ms min=${(best[0] * 1e3).toFixed(1)}us p50=${(p50 * 1e3).toFixed(1)}us p99=${(p99 * 1e3).toFixed(1)}us avg=${(avg * 1e3).toFixed(1)}us`,
  );
}

// W1: plain CJK prose, 100KB, 2-char frames (the pure-prose dead-air case).
{
  const rand = mulberry32(1);
  const alphabet = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳未申酉戌亥".split("");
  let prose = "";
  while (prose.length < 100_000) prose += alphabet[Math.floor(rand() * alphabet.length)];
  bench("W1 prose-100K", prose);
}

// W2: mixed 100KB: prose + not-call JSON data segments + two marker blocks.
{
  const rand = mulberry32(2);
  const alphabet = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳未申酉戌亥".split("");
  const parts = [];
  while (parts.join("").length < 100_000) {
    let p = "";
    for (let i = 0; i < 4000; i += 1) p += alphabet[Math.floor(rand() * alphabet.length)];
    parts.push(p);
    if (parts.length % 4 === 3) parts.push(` 数据是 [{"id":${parts.length},"seq":"s${parts.length}"}]，`);
  }
  const text = parts.join("") +
    "\n<<<catpaw_tool_call>>>[{\"name\":\"dsh_read\",\"arguments\":{\"file_path\":\"/a.js\"}}]<<<end_catpaw_tool_call>>>\n" +
    "<<<catpaw_tool_call>>>[{\"name\":\"dsh_bash\",\"arguments\":{\"command\":\"ls -la\"}}]<<<end_catpaw_tool_call>>>\n";
  bench("W2 mixed-100K", text);
}

// W3: prose + a 32KB OPEN raw span (`[{"id": …` with the first element never
// closing) — the undetermined-candidate clamp case, the old O(span)/frame
// re-scan + slice-allocate hotspot.
{
  const prose = "悬置段前文。".repeat(400); // 3.2KB
  const text = prose + `[{"id":` + "x".repeat(32_768 - 7);
  bench("W3 held-span-32K", text);
}

// W4 (H2): tool-mode marker body, per-frame `gate.push` + `payload()` +
// `extractStreamingCalls` — the adapter's live-card shape (emitLiveToolCalls).
// The body string grows the whole turn; the cost must stay FLAT in the body
// length (the 128K/16K p50 ratio is the monotonicity check that guards the
// deep-cons regression). Targets: p50 < 2µs at 128K, ratio < 1.5.
function toolModeBench(name, targetChars, K) {
  const body = `[{"name":"dsh_bash","arguments":{"command":"${"x".repeat(targetChars)}"}}]`;
  const text = "前文。" + TOOL_CALL_OPEN + body;
  const frame = () => {
    const ch = new TextChannel();
    const gate = new MarkerGate(ch);
    gate.bodyRefoldEvery = K;
    const times = [];
    gate.push("前文。" + TOOL_CALL_OPEN); // commit to tool mode
    const state = callStreamState();
    let pos = "前文。".length + TOOL_CALL_OPEN.length;
    for (let i = pos + 2; i < text.length; i += 2) {
      const t0 = performance.now();
      gate.push(text.slice(pos, i));
      extractStreamingCalls(gate.payload().body, state);
      times.push(performance.now() - t0);
      pos = i;
    }
    return times;
  };
  const run = () => {
    const warm = frame();
    const a = frame().sort((x, y) => x - y);
    const b = frame().sort((x, y) => x - y);
    void warm;
    return a[0] <= b[0] ? a : b; // quietest run
  };
  const t = run();
  const p50 = t[Math.floor(t.length * 0.5)];
  const p99 = t[Math.floor(t.length * 0.99)];
  console.log(
    `${name}: body=${targetChars} frames=${t.length} p50=${(p50 * 1e3).toFixed(2)}us p99=${(p99 * 1e3).toFixed(2)}us`,
  );
  return p50;
}
{
  const K = 512; // matches BODY_REFOLD_EVERY (the chosen default)
  const p16 = toolModeBench("W4 tool-mode 16K", 16_384, K);
  const p128 = toolModeBench("W4 tool-mode 128K", 131_072, K);
  const ratio = p128 / Math.max(p16, 1e-9);
  console.log(
    `W4 ratio 128K/16K p50=${ratio.toFixed(2)} (target < 1.5: ${ratio < 1.5 ? "OK" : "FAIL"}; 128K p50 target < 2us: ${p128 * 1e3 < 2 ? "OK" : "FAIL"})`,
  );
}

// W5 (H1): pure SNAPSHOT-shaped stream, 100K cumulative frames (the
// documented compat form the older builds send; every frame extends the
// last one). The old shape materialised `#flat + #chunks.join("")` per
// frame and took 6.2s CPU / p50 124.6µs here; the H1 fast path targets
// p50 < 20µs.
function snapshotBench(name, fullText) {
  const frame = () => {
    const ch = new TextChannel();
    const gate = new MarkerGate(ch);
    const times = [];
    for (let pos = 0; pos < fullText.length; pos += 2) {
      const snap = fullText.slice(0, pos + 2); // frame construction (untimed, like a wire frame)
      const t0 = performance.now();
      gate.push(snap);
      times.push(performance.now() - t0);
    }
    gate.flush();
    return times;
  };
  frame(); // warm
  const a = frame().sort((x, y) => x - y);
  const b = frame().sort((x, y) => x - y);
  const t = a[0] <= b[0] ? a : b;
  const p50 = t[Math.floor(t.length * 0.5)];
  const p99 = t[Math.floor(t.length * 0.99)];
  const total = t.reduce((x, y) => x + y, 0);
  console.log(
    `${name}: frames=${t.length} total=${total.toFixed(0)}ms p50=${(p50 * 1e3).toFixed(1)}us p99=${(p99 * 1e3).toFixed(1)}us (p50 target < 20us: ${p50 * 1e3 < 20 ? "OK" : "FAIL"})`,
  );
}
{
  const body = `[{"name":"dsh_bash","arguments":{"command":"${"x".repeat(98_000)}"}}]`;
  const text = "前文。" + TOOL_CALL_OPEN + body + TOOL_CALL_CLOSE;
  snapshotBench("W5 pure-snapshot-100K", text);
}

console.log("done");
