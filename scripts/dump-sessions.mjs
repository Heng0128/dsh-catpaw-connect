import { readFileSync } from "node:fs";
import { readdirSync, statSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import process from "node:process";

// DSH session logs: one zstd frame per appended event, frames concatenated.
// Node's zstdDecompressSync stops at the first frame and does NOT throw on
// truncation, so walk the 4-byte frame magic and accept a slice only when its
// decoded output is well-formed JSONL.
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function frameStarts(buf) {
  const starts = [];
  let off = 0;
  while (true) {
    const i = buf.indexOf(MAGIC, off);
    if (i < 0) break;
    starts.push(i);
    off = i + 4;
  }
  return starts;
}

function decodeAllFrames(buf) {
  const starts = frameStarts(buf);
  const out = [];
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : buf.length;
    let text = "";
    try {
      text = zstdDecompressSync(buf.subarray(from, to)).toString("utf8");
    } catch {
      // intentional: an unreadable session blob is skipped; the dump continues
    }
    // A genuine event frame decodes to a JSONL line (possibly continuing the
    // previous line, but always ending a complete object on \n).
    const complete = text
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      });
    const valid = complete.length > 0 && complete.every((x) => x !== null) && text.trimEnd().endsWith("}");
    if (!valid) {
      process.stderr.write("frame " + k + " at " + from + " rejected (magic-in-payload?)\n");
      continue;
    }
    out.push(...complete);
  }
  return out;
}

function* walk(p) {
  for (const name of readdirSync(p)) {
    const full = p + "/" + name;
    const st = statSync(full);
    if (st.isDirectory()) yield* walk(full);
    else if (name.endsWith(".zstd")) yield full;
  }
}

const dir = process.env.USERPROFILE + "\\.dsh\\sessions".replace(/\\/g, "/");
const want = process.argv.slice(2);
const files = [...walk(dir)].filter((f) => want.some((w) => f.includes(w)));
for (const file of files) {
  const lines = decodeAllFrames(readFileSync(file));
  console.log("=== " + file.split("/").pop() + " (" + lines.length + " events)");
  let n = 0;
  for (const line of lines) {
    if (!line || typeof line !== "object") continue;
    const payload = line.payload ?? line.data ?? line.event ?? line;
    const msg = payload?.message ?? payload;
    if (msg?.role !== "assistant") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    n++;
    const shapes = content.map((b) => {
      if (b?.type === "reasoning") {
        const t = String(b.text ?? b.rawText ?? "");
        return "reasoning[" + t.length + (t.length === 0 ? "(空!)" : "") + "]";
      }
      if (b?.type === "text") {
        const t = String(b.text ?? "");
        return "text[" + t.length + (t.length === 0 ? "(空!)" : "") + "]";
      }
      if (b?.type === "tool-call") return "call(" + (b.name ?? b.id) + ")";
      return b?.type ?? "unknown(" + JSON.stringify(b).slice(0, 50) + ")";
    });
    const src = JSON.stringify(msg.source ?? msg.model ?? {}).slice(0, 70);
    console.log("  助手#" + n + " " + src + "\n    " + shapes.join(" → "));
  }
  if (n === 0) console.log("  (无助手块); 首事件: " + JSON.stringify(lines[0]).slice(0, 160));
}
