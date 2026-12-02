/**
 * Streaming text normalisation for the CatPaw bridge.
 *
 * `catpaw-cli` streams `model_chunk` frames whose `content` is a *delta*
 * (measured: 1-4 characters per frame, and the concatenation of every frame in
 * a turn is byte-identical to the `model_end` text). Older notes in this
 * repository claimed the field was a cumulative snapshot; treating deltas as
 * snapshots discarded every piece shorter than the marker hold-back window,
 * which is what truncated and duplicated answers.
 *
 * Because the two shapes are indistinguishable from a single frame, both are
 * accepted: a frame that extends the text we already hold is a snapshot, and
 * anything else is appended as a delta. A repeated identical frame is ignored,
 * which is the one retransmit shape that cannot be confused with real content
 * (`的` arriving twice is legitimate; a whole-frame repeat is not).
 *
 * Storage: deltas are kept as an array of chunks and coalesced lazily (`text`
 * materialises once, on demand). A 50k-frame turn would otherwise grow a
 * deeply nested V8 tree string, on which even a single full-length
 * `indexOf` costs ~50ms; the coalesced form plus the incremental tail window
 * keep the hot path (the gate's per-frame decisions) on flat strings.
 */

/** The bridge's own tool-call block. */
export const TOOL_CALL_OPEN = "<<<catpaw_tool_call>>>";
export const TOOL_CALL_CLOSE = "<<<end_catpaw_tool_call>>>";

/**
 * LongCat answers with its own tool-call XML when it has no native tools to
 * call — observed verbatim as:
 *
 *   <longcat_tool_call>bash
 *   <longcat_arg_key>command</longcat_arg_key>
 *   <longcat_arg_value>ls -la</longcat_arg_value>
 *   </longcat_tool_call>
 *
 * It reaches us as ordinary text, so it is treated as a second marker: parsed
 * into real calls instead of being shown to the user as markup.
 */
export const LONGCAT_OPEN = "<longcat_tool_call>";
export const LONGCAT_CLOSE = "</longcat_tool_call>";
// Measured 2026-12-03: models usually write the native call as a markdown fence
// (three backticks + longcat_tool_call), not the tag form. Both shapes must be
// swallowed by the gate or the whole block leaks into prose.
export const LONGCAT_FENCE_OPEN = "```longcat_tool_call";
export const LONGCAT_FENCE_CLOSE = "```";

/** DeepSeek ships its own markup, again as plain text when it has no tools. */
export const DSML_OPEN = "<\uFF5C\uFF5CDSML\uFF5C\uFF5C calls>";
export const DSML_CLOSE = "</\uFF5C\uFF5CDSML\uFF5C\uFF5C calls>";

/**
 * The form this bridge used to render history tool calls in. Models read that
 * transcript and imitate it verbatim, so a real session produced
 * `[tool call: dsh_read {...}]` as plain prose and nothing executed. It is a
 * marker now: parsed into a call instead of shown, and no longer emitted.
 */
export const BRACKET_OPEN = "[tool call: ";

/** Default marker set: our block plus the two native formats seen in the wild. */
/**
 * Measured on live traffic (2026-12-01): the model sometimes drops the final
 * `>` of our open marker — `<<<catpaw_tool_call>>` (21 chars) instead of 23. In
 * one six-hour window that was 11 of 145 marker-bearing assistant texts, and
 * those carried no structured `tool_use` alongside, so pairing failed twice
 * over: the fragment printed as prose AND the call was lost. The exact marker
 * still wins when both match at the same offset (longest-open tie-break in the
 * drain), and a near-miss that never finds its close falls back to prose at
 * `RAW_CALL_CAP` instead of holding the text forever.
 */
export const TOOL_CALL_OPEN_NEAR_MISS = "<<<catpaw_tool_call>>";

export const DEFAULT_MARKERS = [
  { open: TOOL_CALL_OPEN, close: TOOL_CALL_CLOSE },
  { open: TOOL_CALL_OPEN_NEAR_MISS, close: TOOL_CALL_CLOSE },
  { open: LONGCAT_OPEN, close: LONGCAT_CLOSE },
  { open: LONGCAT_FENCE_OPEN, close: LONGCAT_FENCE_CLOSE },
  { open: DSML_OPEN, close: DSML_CLOSE },
  // no closing sequence exists: a NUL can never appear in the text, which
  // keeps the gate from inventing an empty body at offset zero
  { open: BRACKET_OPEN, close: "\u0000" },
];

/**
 * The tolerance cap for a marker-less call candidate: a raw JSON span held
 * back this long is prose, not a call (a call list is short; a file-write's
 * arguments live inside one element, which the cap comfortably covers).
 */
export const RAW_CALL_CAP = 32768;

/**
 * The channel's flat tail window: the last N characters kept coalesced so the
 * gate's per-frame decisions (marker scan, pending-tail, candidate search,
 * sliceRange) run on a small flat string instead of the coalesced full text.
 * It comfortably covers the longest marker open (26) plus a full frame, and
 * `sliceRange` / `tail` fall back to the coalesced text for anything wider.
 */
export const TAIL_WINDOW = 128;

/**
 * H2: how many tool-mode frames the running marker-body string may
 * accumulate before it is refolded to a flat string. V8's `+` builds a
 * cons tree one level deeper per frame; capping the depth at K bounds the
 * per-character cost of the streaming scanner running on the body.
 *
 * K sensitivity measured on this machine (Node v22.18.0, Windows, 2-char
 * frames, the W4 shape `gate.push + payload + extractStreamingCalls`,
 * K ∈ {256, 512, 1024} × 16K/64K/128K body): p50 is essentially FLAT in K
 * (OneByte body: 16K 0.8 / 64K 2.5 / 128K 4.5–4.7µs at every K; TwoByte:
 * 128K 34–37µs at every K). The reason: on this V8 the dominant per-frame
 * cost is the lazy full-body flatten that the first access to each fresh
 * `body += added` node triggers — O(body), independent of the tree depth —
 * so no K removes it (the close search is KMP-based, off the string; the
 * refold's own O(body) copy is p99-only). 512 is kept: it bounds depth for
 * any future per-character consumer of the body, its p99 refold spike is
 * the smallest of the three at 128K, and it does not degrade 16K.
 *
 * The refold is a content-preserving flatten
 * (`slice(0, −1) + slice(−1)` — a full-range slice may come back as the
 * same string, so one character is cut and re-appended to force the copy
 * without allocating a character array).
 */
export const BODY_REFOLD_EVERY = 512;

/** The keys under which the model names the tool in a bare call list. */
// 同批同步 parse 侧（lib/tool-protocol.mjs）：`tool_name` 是 OpenAI
// chat-completion 的先验名键；门控侧不带上它会把只写这个键的裸 JSON 早判 not-call。
const RAW_CALL_KEYS = new Set(["name", "tool", "toolName", "tool_name"]);

/** The keys under which the model carries the call's arguments in a bare call. */
// 同批同步 parse 侧（lib/tool-protocol.mjs）：`params` 是解析器理解的
// 最后一个参数容器键。
const RAW_CALL_ARGS_KEYS = new Set(["arguments", "args", "parameters", "input", "params"]);

/**
 * Incremental verdict on whether `span` — text starting at a candidate's `[`
 * that the gate is holding back — still *could* be the model's bare tool-call
 * JSON list (the format it writes when it forgets the marker block):
 *
 * - `"undetermined"`: more text could still make it a call list (or the first
 *   element is still open). Keep holding the span back.
 * - `"not-call"`: it cannot be one — the first element is not an object, or
 *   the object closes without a `name`/`tool`/`toolName` key, or the cap was
 *   hit. Release the span as prose.
 * - `"call"`: the top-level array balanced; `end` indexes just past the `]`.
 *   Parse it (with the normal `{name, arguments}` semantics) and emit its
 *   calls, or release it when nothing in it names a tool.
 *
 * Only the FIRST element is examined for a name-like key: a call list is a
 * uniform shape, so one non-call element settles the whole span. Nested
 * keys can over-confirm (holding a little longer); the parse decides.
 */
export function rawCallVerdict(span) {
  const source = String(span ?? "");
  if (source.length > RAW_CALL_CAP) return { kind: "not-call" };
  let inString = false;
  let escaped = false;
  let keyBuf = "";
  let inKey = false; // inside a key-position string
  let keyPosition = false; // previous significant token was { or ,
  let elOpen = false; // inside an element's object/array
  let elDepth = 0;
  let firstEl = false; // the open element is the first one
  let sawKey = false; // a name-like key literal in the first element
  let firstElClosed = false;
  // `i` starts at 1: the candidate's opening `[` sits at index 0 by
  // construction and is what the gate found when it raised the candidate.
  for (let i = 1; i < source.length; i += 1) {
    const c = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        continue;
      }
      if (c === '"') {
        inString = false;
        if (inKey && firstEl && RAW_CALL_KEYS.has(keyBuf)) sawKey = true;
        inKey = false;
        keyBuf = "";
        keyPosition = false;
      } else if (inKey) keyBuf += c;
      continue;
    }
    if (c === '"') {
      inString = true;
      inKey = firstEl && keyPosition;
      keyBuf = "";
      continue;
    }
    if (/\s/.test(c)) continue;
    if (elOpen) {
      if (c === "{" || c === "[") {
        elDepth += 1;
        keyPosition = c === "{";
        continue;
      }
      if (c === "}" || c === "]") {
        elDepth -= 1;
        keyPosition = false;
        if (elDepth === 0) {
          if (firstEl && !sawKey) return { kind: "not-call" };
          elOpen = false;
          if (firstEl) {
            firstEl = false;
            firstElClosed = true;
          }
        }
        continue;
      }
      keyPosition = c === ",";
      continue;
    }
    // top level, between elements
    if (c === "{" || c === "[") {
      elOpen = true;
      elDepth = 1;
      firstEl = !firstElClosed;
      keyPosition = c === "{";
      continue;
    }
    if (c === "]") {
      // The array closes: a call only when the first element confirmed the
      // shape; an empty array (or one that never held an object element) is
      // not a call.
      if (firstElClosed && sawKey) return { kind: "call", end: i + 1 };
      return { kind: "not-call" };
    }
    // A significant top-level character that is not an element start: a
    // literal between elements, reachable only after the first element
    // closed. The verdict stays open — parsing decides, not the shape scan.
  }
  return { kind: "undetermined" };
}

/**
 * Incremental verdict on whether `span` — text starting at a candidate's `{`
 * that the gate is holding back — still *could* be the model's bare tool-call
 * object (the single-object form it writes when it forgets the array wrapper):
 *
 *   {"name":"dsh_bash","arguments":{"command":"ls"}}
 *
 * Mirrors `rawCallVerdict`'s result shape:
 *
 * - `"undetermined"`: the object is still open; more text could settle it.
 *   Keep holding the span back.
 * - `"not-call"`: `span[0]` is not `{`, the cap was hit, a significant
 *   non-JSON character appeared, or the object balanced without both a
 *   name-like key and an arguments key. Release the span as prose.
 * - `"call"`: the object balanced; `end` indexes just past the closing `}`.
 *   Parse it (with the normal `{name, arguments}` semantics) and emit its
 *   calls, or release it when nothing in it names a tool.
 *
 * A top-level (depth-one) quoted key literal in `RAW_CALL_KEYS` confirms the
 * name; one in `RAW_CALL_ARGS_KEYS` confirms the arguments. Keys nested deeper
 * never count (conservative): the shape scan only narrows, `parseToolCalls`
 * decides. Braces and quotes inside string values are ignored by the depth
 * scan; a significant character that is not part of any JSON value settles the
 * span as not-call immediately.
 */
export function rawObjectCallVerdict(span) {
  const source = String(span ?? "");
  if (source[0] !== "{") return { kind: "not-call" };
  if (source.length > RAW_CALL_CAP) return { kind: "not-call" };
  let depth = 0;
  let inString = false;
  let escaped = false;
  let keyBuf = "";
  let inKey = false; // inside a key-position string
  let keyPosition = false; // previous significant token was { or ,
  let sawNameKey = false; // a top-level key literal in RAW_CALL_KEYS
  let sawArgsKey = false; // a top-level key literal in RAW_CALL_ARGS_KEYS
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        continue;
      }
      if (c === '"') {
        inString = false;
        if (inKey && depth === 1) {
          if (RAW_CALL_KEYS.has(keyBuf)) sawNameKey = true;
          else if (RAW_CALL_ARGS_KEYS.has(keyBuf)) sawArgsKey = true;
        }
        inKey = false;
        keyBuf = "";
        keyPosition = false;
      } else if (inKey) keyBuf += c;
      continue;
    }
    if (c === '"') {
      inString = true;
      inKey = keyPosition;
      keyBuf = "";
      continue;
    }
    if (/\s/.test(c)) continue;
    if (c === "{") {
      depth += 1;
      keyPosition = true;
      continue;
    }
    if (c === "[") {
      depth += 1;
      keyPosition = false;
      continue;
    }
    if (c === "}") {
      depth -= 1;
      keyPosition = false;
      if (depth === 0) return sawNameKey && sawArgsKey ? { kind: "call", end: i + 1 } : { kind: "not-call" };
      if (depth < 0) return { kind: "not-call" };
      continue;
    }
    if (c === "]") {
      depth -= 1;
      keyPosition = false;
      if (depth < 0) return { kind: "not-call" };
      continue;
    }
    if (c === ",") {
      keyPosition = true;
      continue;
    }
    // `:` and number/boolean/null literal characters: a value, never a key.
    if (c === ":" || /[-.0-9eEtfn]/.test(c)) {
      keyPosition = false;
      continue;
    }
    // A significant character that belongs to no JSON value is not a call.
    return { kind: "not-call" };
  }
  return { kind: "undetermined" };
}

/**
 * One streamed channel (text or reasoning), delta- or snapshot-shaped.
 *
 * Deltas are kept as chunks and coalesced lazily instead of `previous + part`
 * on every frame: at the 1-4-char-per-frame rate a long turn is thousands of
 * frames, and the running concatenation would become a deeply nested V8 tree
 * string. A full-length `indexOf` on such a string costs ~50ms (measured),
 * while the gate's per-frame decisions only ever need the last ~30
 * characters — so the tail is kept flat and incremental in `tailBuf`, and
 * `text` materialises once, on demand, when something (settle, payload, a
 * full-text scan) really wants the whole channel.
 */
export class TextChannel {
  #flat = ""; // coalesced prefix
  #chunks = []; // un-coalesced delta frames
  #len = 0; // total length = flat.length + sum(chunks)
  #tail = ""; // last TAIL_WINDOW characters, kept incrementally (flat, small)
  // Retransmit and snapshot tracking is response-local; the channel above
  // still accumulates every response for settle and marker parsing.
  #rFlat = "";
  #rChunks = [];
  #rLen = 0;
  #rLastFrame = "";
  #rEqualsLastFrame = false;

  constructor() {}

  /** Start a fresh retransmit/snapshot window without discarding prior text. */
  beginResponse() {
    this.#rFlat = "";
    this.#rChunks = [];
    this.#rLen = 0;
    this.#rLastFrame = "";
    this.#rEqualsLastFrame = false;
  }

  /** The full text, coalesced (materialises pending chunks, cheap to re-read). */
  get text() {
    if (this.#chunks.length > 0) {
      this.#flat = this.#flat + this.#chunks.join("");
      this.#chunks = [];
    }
    return this.#flat;
  }

  /** The current response's accepted text, coalesced on demand. */
  get responseText() {
    if (this.#rChunks.length > 0) {
      this.#rFlat = this.#rFlat + this.#rChunks.join("");
      this.#rChunks = [];
    }
    return this.#rFlat;
  }

  /** Total length without materialising the chunks. */
  get length() {
    return this.#len;
  }

  /**
   * Feed one frame's payload.
   * @returns {string} the characters appended by this frame ("" for empty and
   *   repeated frames).
   */
  push(part) {
    if (typeof part !== "string" || part.length === 0) return "";
    const added = this.#pushResponse(part);
    if (!added) return "";
    this.#chunks.push(added);
    this.#len += added.length;
    this.#tailUpdate(added);
    return added;
  }

  #pushResponse(part) {
    if (this.#rEqualsLastFrame) {
      if (part.length === this.#rLen && part === this.#rLastFrame) return "";
      if (part.length > this.#rLen && part.indexOf(this.#rLastFrame) === 0) {
        const previous = this.#rLen;
        this.#rFlat = part;
        this.#rChunks = [];
        this.#rLen = part.length;
        this.#rLastFrame = part;
        this.#rEqualsLastFrame = true;
        return part.slice(previous);
      }
      const previous = this.#rLen;
      this.#rChunks.push(part);
      this.#rLen = previous + part.length;
      this.#rLastFrame = part;
      this.#rEqualsLastFrame = previous === 0;
      return part;
    }
    if (part.length === this.#rLen && part === this.#rFlat + this.#rChunks.join("")) return "";
    if (part.length > this.#rLen && part.indexOf(this.#rFlat + this.#rChunks.join(""), 0) === 0) {
      const previous = this.#rLen;
      this.#rFlat = part;
      this.#rChunks = [];
      this.#rLen = part.length;
      this.#rLastFrame = part;
      this.#rEqualsLastFrame = true;
      return part.slice(previous);
    }
    const previous = this.#rLen;
    this.#rChunks.push(part);
    this.#rLen = previous + part.length;
    this.#rLastFrame = part;
    this.#rEqualsLastFrame = previous === 0;
    return part;
  }

  /**
   * K4: keep the 128-character tail window with the smallest allocation:
   * a window that is already full trims its own front (and concatenates the
   * new characters, at most `added.length` of them) instead of building
   * `tail + added` and slicing the 128+δ result; an oversized extension
   * keeps only its own tail. The window's meaning is unchanged: it is
   * always the last min(TAIL_WINDOW, channel length) characters.
   */
  #tailUpdate(added) {
    const n = added.length;
    if (n >= TAIL_WINDOW) {
      this.#tail = added.slice(-TAIL_WINDOW);
    } else if (this.#tail.length >= TAIL_WINDOW) {
      // A full window + n new characters: the new window is the old
      // window without its first n characters, plus the new characters —
      // the same last-128 result the old `(tail + added).slice(-128)`
      // computed, minus the 128+n build.
      this.#tail = this.#tail.slice(n) + added;
    } else {
      this.#tail += added;
      if (this.#tail.length > TAIL_WINDOW) this.#tail = this.#tail.slice(-TAIL_WINDOW);
    }
  }

  /**
   * The last `n` characters without materialising the channel when the range
   * fits the incremental tail window (128 characters, kept flat): that is the
   * O(1) path the gate's per-frame decisions run on. `n` beyond the window
   * falls back to the coalesced full text, so a caller asking for more still
   * gets the right answer — just at the event-level cost.
   */
  tail(n) {
    const need = Math.max(0, Math.floor(n));
    if (need === 0) return "";
    if (need <= this.#tail.length) return this.#tail.slice(-need);
    return this.text.slice(-need);
  }

  /**
   * `text.slice(from, to)` with the same two-tier cost model: a range that
   * fits the tail window is served from the flat tail, anything larger
   * coalesces the whole channel once.
   */
  sliceRange(from, to) {
    const length = to - from;
    if (length <= 0) return "";
    // K6: the tail-windowed path is ONE slice. The tail holds the channel's
    // last `tailLen` characters, channel[L − tailLen, L), so channel[from,
    // to) maps onto the window at
    // [tailLen − (L − from), tailLen − (L − to))
    // — the old two-step `tail(L − from).slice(0, length)` allocated twice.
    const tailLen = this.#tail.length;
    if (to <= this.#len && this.#len - from <= tailLen) {
      return this.#tail.slice(tailLen - (this.#len - from), tailLen - (this.#len - to));
    }
    return this.text.slice(from, to);
  }
}

/**
 * KMP prefix tracks, one per marker opening. The hold-back decision needs only
 * "how much of the tail can still be the start of a marker" — per marker, the
 * longest prefix of its `open` that is a suffix of the text so far, capped at
 * `open.length − 1` (a fully arrived open was caught by the frontier scan and
 * switched the gate to tool mode, so it can never BE the pending tail). The
 * KMP prefix function tracks that in O(1) amortised per character, replacing
 * the old per-frame `endsWith` loop that did up to 84 small allocations per
 * drain. The state is a pure function of the text consumed so far, and only
 * the last `maxOpen − 1` characters carry information for the pending
 * decision. K1: instead of re-seeding from the flat tail window on every
 * drain (21 chars × 4 tracks ≈ 220ns/frame, ~40% of the old frame cost),
 * each drain advances the tracks on the frame's NEW characters only — the
 * same transition function, so the state stays exact across snapshot /
 * repeat / re-entry frames (only what the channel ACCEPTED is ever fed).
 * The one-shot `reseed` is kept for the two cases where the automaton was
 * NOT fed: a gate constructed over a channel that already holds text, and
 * the first drain after a `discardMarker` re-entry (the marker's body
 * flowed while the gate was in tool mode, where the drain returns before
 * feeding the tracks).
 */
function makeKmpTracks(markers) {
  const tracks = markers.map(({ open }) => {
    const pi = new Array(open.length).fill(0);
    for (let i = 1, j = 0; i < open.length; i += 1) {
      while (j > 0 && open[i] !== open[j]) j = pi[j - 1];
      if (open[i] === open[j]) j += 1;
      pi[i] = j;
    }
    return { pattern: open, pi, state: 0 };
  });
  return {
    /** Re-derive every track's state from the last `pattern−1` chars seen. */
    reseed(recent) {
      for (const track of tracks) {
        track.state = 0;
        const pattern = track.pattern;
        const pi = track.pi;
        for (let i = 0; i < recent.length; i += 1) {
          const c = recent[i];
          while (track.state > 0 && pattern[track.state] !== c) track.state = pi[track.state - 1];
          if (pattern[track.state] === c) track.state += 1;
        }
      }
    },
    /**
     * K1: feed the frame's NEW characters to every track (amortised O(4·δ)).
     * The steady-state guard: a track sitting at state 0 can only leave 0
     * on a character equal to its pattern's FIRST character — the four
     * DEFAULT opens start with `<` (catpaw / longcat / DSML) or `[`
     * (bracket) only (verified against the marker table above), so prose
     * characters cost one comparison per track and the KMP fallback walk
     * is skipped entirely. R1b info (b): this guard and the K3 skip-region
     * below can only shift per-frame PUBLISH timing in the theoretical
     * corner where a USER-DEFINED open carries a non-glued `{`/`[` and the
     * pending suffix holds a bracket; production always builds the gate
     * over DEFAULT_MARKERS (lib/adapter.mjs:695), where the default set is
     * per-frame equivalent.
     */
    advance(chars) {
      for (const track of tracks) {
        const pattern = track.pattern;
        const pi = track.pi;
        const first = pattern[0];
        for (let i = 0; i < chars.length; i += 1) {
          const c = chars[i];
          const state = track.state;
          if (state === 0) {
            if (first === c) track.state = 1;
            continue;
          }
          let s = state;
          while (s > 0 && pattern[s] !== c) s = pi[s - 1];
          if (pattern[s] === c) s += 1;
          track.state = s;
        }
      }
    },
    /** Longest marker-opening prefix that is a suffix of the text so far. */
    pending() {
      let longest = 0;
      for (const track of tracks) {
        const hold = Math.min(track.state, track.pattern.length - 1);
        if (hold > longest) longest = hold;
      }
      return longest;
    },
  };
}

/**
 * The incremental form of `rawCallVerdict` / `rawObjectCallVerdict`: the same
 * character-by-character machine, but with its state carried across frames
 * instead of re-scanning the whole held span (plus allocating the span slice)
 * on every drain. The verdict is monotone — `undetermined` until it settles
 * `not-call` permanently, or settles `call` at the balancing character —
 * and the two settle points are exactly the ones the reference verdicts
 * report, which the per-prefix differential test in `stream-text.test.mjs`
 * proves over hundreds of seeded spans. The one thing the machine does NOT
 * own is the `RAW_CALL_CAP` flip: a held span whose live length (rawStart →
 * channel end) outgrows the cap settles back to prose, which the gate
 * re-checks on every drain against the live channel length (O(1)), keeping
 * the published stream byte-identical to the reference implementation —
 * including the release FRAME for open spans that cross the cap while still
 * undetermined.
 */
export class RawVerdictState {
  constructor(kind) {
    this.kind = kind; // "array" (span starts at `[`) | "object" (starts at `{`)
    this.final = null; // null | "call" | "not-call" — terminal, set once
    this.inString = false;
    this.escaped = false;
    this.keyBuf = "";
    this.inKey = false;
    this.keyPosition = false;
    if (kind === "array") {
      this.elOpen = false;
      this.elDepth = 0;
      this.firstEl = false;
      this.sawKey = false;
      this.firstElClosed = false;
    } else {
      this.depth = 0;
      this.sawNameKey = false;
      this.sawArgsKey = false;
    }
  }

  /**
   * Feed one NEW character. Returns the verdict for the span so far:
   * "undetermined", or the terminal "call" / "not-call" (terminal outcomes
   * are sticky, exactly as the reference verdicts return immediately).
   */
  feed(c) {
    if (this.final !== null) return this.final;
    let verdict = this.kind === "array" ? this.#arrayStep(c) : this.#objectStep(c);
    if (verdict !== "undetermined") this.final = verdict;
    return verdict;
  }

  #arrayStep(c) {
    if (this.inString) {
      if (this.escaped) {
        this.escaped = false;
        return "undetermined";
      }
      if (c === "\\") {
        this.escaped = true;
        return "undetermined";
      }
      if (c === '"') {
        this.inString = false;
        if (this.inKey && this.firstEl && RAW_CALL_KEYS.has(this.keyBuf)) this.sawKey = true;
        this.inKey = false;
        this.keyBuf = "";
        this.keyPosition = false;
        return "undetermined";
      }
      // Keys longer than 11 characters are in no key set: stop accumulating.
      if (this.inKey && this.keyBuf.length < 11) this.keyBuf += c;
      return "undetermined";
    }
    if (c === '"') {
      this.inString = true;
      this.inKey = this.firstEl && this.keyPosition;
      this.keyBuf = "";
      return "undetermined";
    }
    if (/\s/.test(c)) return "undetermined";
    if (this.elOpen) {
      if (c === "{" || c === "[") {
        this.elDepth += 1;
        this.keyPosition = c === "{";
        return "undetermined";
      }
      if (c === "}" || c === "]") {
        this.elDepth -= 1;
        this.keyPosition = false;
        if (this.elDepth === 0) {
          if (this.firstEl && !this.sawKey) return "not-call";
          this.elOpen = false;
          if (this.firstEl) {
            this.firstEl = false;
            this.firstElClosed = true;
          }
        }
        return "undetermined";
      }
      this.keyPosition = c === ",";
      return "undetermined";
    }
    // Top level, between elements.
    if (c === "{" || c === "[") {
      this.elOpen = true;
      this.elDepth = 1;
      this.firstEl = !this.firstElClosed;
      this.keyPosition = c === "{";
      return "undetermined";
    }
    if (c === "]") {
      // The array closes: a call only when the first element confirmed the
      // shape; an empty array (or one that never held an object element) is
      // not a call.
      return this.firstElClosed && this.sawKey ? "call" : "not-call";
    }
    // A significant top-level character that is not an element start: a
    // literal between elements, reachable only after the first element
    // closed. The verdict stays open — parsing decides, not the shape scan.
    return "undetermined";
  }

  #objectStep(c) {
    if (this.inString) {
      if (this.escaped) {
        this.escaped = false;
        return "undetermined";
      }
      if (c === "\\") {
        this.escaped = true;
        return "undetermined";
      }
      if (c === '"') {
        this.inString = false;
        if (this.inKey && this.keyBuf.length <= 10) {
          // Keys longer than 10 characters are in neither set; checking the
          // set with the capped buffer is exact.
          if (RAW_CALL_KEYS.has(this.keyBuf)) this.sawNameKey = true;
          else if (RAW_CALL_ARGS_KEYS.has(this.keyBuf)) this.sawArgsKey = true;
        }
        this.inKey = false;
        this.keyBuf = "";
        this.keyPosition = false;
        return "undetermined";
      }
      if (this.inKey && this.keyBuf.length < 11) this.keyBuf += c;
      return "undetermined";
    }
    if (c === '"') {
      this.inString = true;
      this.inKey = this.keyPosition;
      this.keyBuf = "";
      return "undetermined";
    }
    if (/\s/.test(c)) return "undetermined";
    if (c === "{") {
      this.depth += 1;
      this.keyPosition = true;
      return "undetermined";
    }
    if (c === "[") {
      this.depth += 1;
      this.keyPosition = false;
      return "undetermined";
    }
    if (c === "}") {
      this.depth -= 1;
      this.keyPosition = false;
      if (this.depth === 0) {
        return this.sawNameKey && this.sawArgsKey ? "call" : "not-call";
      }
      if (this.depth < 0) return "not-call";
      return "undetermined";
    }
    if (c === "]") {
      this.depth -= 1;
      this.keyPosition = false;
      if (this.depth < 0) return "not-call";
      return "undetermined";
    }
    if (c === ",") {
      this.keyPosition = true;
      return "undetermined";
    }
    // `:` and number/boolean/null literal characters: a value, never a key.
    if (c === ":" || /[-.0-9eEtfn]/.test(c)) {
      this.keyPosition = false;
      return "undetermined";
    }
    // A significant character that belongs to no JSON value is not a call.
    return "not-call";
  }
}

/**
 * Splits a channel into ordinary text and a tool-call payload.
 *
 * Text is emitted as it arrives except for a short tail, so a marker split
 * across frames is never half-printed. Once a marker is seen, the rest of the
 * channel becomes payload and nothing more is emitted as text.
 *
 * Per-frame cost model: every decision the drain makes each frame runs on
 * the channel's flat tail window (≤128 chars), never on the coalesced full
 * text. A full-text pass happens only at event level — a large settle
 * extension whose scan region outgrows the window, a raw span slice, or the
 * end-of-stream `flush` — so a 50k-frame turn costs O(1) per frame plus one
 * coalesce at settle, instead of the old O(n) full-text indexOf × 4 and a
 * tree-string concatenation on every frame.
 *
 * H2 covers the one case the drain model did not: the adapter's marker-body
 * extraction (`emitLiveToolCalls` → `gate.payload()`) runs in tool mode,
 * where the old shape materialised the channel and sliced the whole marker
 * body per frame — O(body) with a super-linear twist, because each
 * materialisation wrapped a new cons level on the V8 string tree
 * (measured: p50 1.4µs @ 16K body → 5.8µs @ 64K → 37.7µs / p99 105µs
 * @ 128K, the deep-tree degradation). Now the gate maintains the running
 * body string itself: a single cons wrap per tool-mode frame, refolded
 * flat every `BODY_REFOLD_EVERY` frames (the depth K bounds the
 * per-character cost of the streaming scanner running on the body), and
 * the close marker is detected by a KMP automaton advanced on each frame's
 * new characters — O(δ) in body length AND depth, which the old per-frame
 * `indexOf` on the tree was not (on this V8 the search cost scaled with
 * body length, not with K). The per-frame cost is FLAT in the body length
 * (bench-gate W4 keeps the 128K/16K p50 ratio under 1.5), byte-identical
 * to the reference `channel.text` slice shape.
 */
export class MarkerGate {
  constructor(channel, markers = DEFAULT_MARKERS) {
    this.channel = channel;
    this.markers = markers;
    this.emitted = 0;
    this.mode = "text"; // "text" | "tool"
    this.marker = null;
    this.markerIndex = -1;
    // The marker-less call candidate the model is writing as bare JSON:
    // `rawStart` is the candidate's `[` in the channel, `rawEnd` the index
    // just past its balancing `]` (-1 while still open), and `rawDiscard`
    // means structured calls arrived so the raw span is an echo to swallow.
    this.rawStart = -1;
    this.rawEnd = -1;
    this.rawDiscard = false;
    // The incremental verdict machine for the open raw span, and how far its
    // feed has reached: a raised candidate's span is already partly in the
    // channel, and every drain feeds only the NEW characters. `rawSpanText`
    // caches the settled span's text so a settled candidate costs O(1) per
    // drain instead of a fresh slice.
    this.rawMachine = null;
    this.rawMachinePos = 0;
    this.rawSpanText = null;
    // Proven-free frontier: no marker OPENING starts before `frontier`. It
    // advances to `L − (maxOpen − 1)` on every marker-free drain (any
    // opening that old would have completed and been found), and `discardMarker`
    // rolls it past the consumed span so a dropped marker is never re-found —
    // which would loop the discard path forever. It is independent of
    // `emitted`: the raw candidate clamps `emitted` while it is held, but a
    // marker arriving behind a held span must still be found.
    this.frontier = 0;
    this.maxOpen = 0;
    this.kmp = makeKmpTracks(markers);
    for (const marker of markers) this.maxOpen = Math.max(this.maxOpen, marker.open.length);
    // K1: the tracks ADVANCE on each frame's new characters (the
    // `advance` above); the one-shot `reseed` runs only while `kmpStale`:
    // at the very first drain (the gate may sit over a channel that
    // already holds text) and after a `discardMarker` re-entry (the
    // marker's body flowed in tool mode, unfed).
    this.kmpStale = true;
    // H2: the running tool-mode body string, kept bounded-depth. A tool-mode
    // frame wraps it with one cons level; every `bodyRefoldEvery` frames it
    // is refolded flat, capping the tree depth at K (the depth bounds the
    // per-character cost of the streaming scanner's `charAt` on it). The
    // close-marker search does NOT run on the tree at all: it is a KMP
    // automaton (`closeKmp`) advanced on each frame's NEW characters —
    // O(δ) in both body length and depth, which is what a per-frame
    // `indexOf` on the K-deep tree is NOT on this V8 (measured: the close
    // search cost scaled with body length, not with K, because V8
    // linearises the cons tree before the search). `closeEnd` /
    // `bodyAtClose` freeze the split on the frame the close completed.
    this.bodyText = "";
    this.bodyFrames = 0;
    this.bodyRefoldEvery = BODY_REFOLD_EVERY;
    this.closeKmp = null;
    this.closeEnd = -1;
    this.bodyAtClose = "";
    // K3: the channel length up to which the "no open bare-call candidate"
    // proof holds; the drain skips the candidate scan while the unproven
    // region [max(candScanUpTo, emitted), L) holds no `{` or `[` at all.
    this.candScanUpTo = 0;
    // K5: the cached open-form candidate object (re-invalidated in
    // `#clearRawState`, the only thing that moves a held rawStart).
    this.rawOpenForm = null;
  }

  /** Feed a frame; returns the text that became safe to publish. */
  push(part) {
    let added = this.channel.push(part);
    if (added.length === 0) return "";
    if (this.mode === "tool") {
      // A near-miss open can be recognised one character early: the frame that
      // completes `<<<catpaw_tool_call>>` has not delivered the final `>` yet.
      // If that `>` arrives as the body's first character, fold it back into the
      // marker (the block really was well-formed) instead of publishing it.
      if (
        this.marker !== null &&
        this.marker.open === TOOL_CALL_OPEN_NEAR_MISS &&
        this.bodyText.length === 0 &&
        added.startsWith(">")
      ) {
        added = added.slice(1);
        this.marker = { open: TOOL_CALL_OPEN, close: TOOL_CALL_CLOSE };
      }
      // H2: the channel only ever EXTENDS (a snapshot frame hands over its
      // extension, a delta appends), and the open marker was captured with
      // everything up to its close of the open already in the channel, so
      // the WHOLE of `added` lands after the marker: one cons wrap per
      // frame, refolded flat every K frames (see `BODY_REFOLD_EVERY`), and
      // the close KMP automaton advances on the same characters.
      this.bodyText += added;
      if (++this.bodyFrames >= this.bodyRefoldEvery) {
        this.#refoldBody();
        this.bodyFrames = 0;
      }
      this.#advanceClose(added);
      return this.#nearMissCapFallback();
    }
    return this.#drain(added);
  }

  /**
   * A near-miss open that never meets its close is prose that merely resembles
   * a block. Past `RAW_CALL_CAP` of body it hands the held span back as text,
   * so the characters are neither dropped nor buffered without bound. Called
   * both here (later frames) and straight after the marker was recognised (the
   * detecting frame can already exceed the cap).
   */
  #nearMissCapFallback() {
    if (
      this.mode !== "tool" ||
      this.marker === null ||
      this.marker.open !== TOOL_CALL_OPEN_NEAR_MISS ||
      this.closeEnd >= 0 ||
      this.bodyText.length <= RAW_CALL_CAP
    ) {
      return "";
    }
    const start = this.markerIndex;
    this.mode = "text";
    this.marker = null;
    this.closeKmp = null;
    this.bodyText = "";
    this.#clearRawState();
    const end = this.channel.length;
    this.emitted = end;
    this.frontier = end;
    return this.channel.sliceRange(start, end);
  }

  /** H2 refold: flatten the running body string, content unchanged. */
  #refoldBody() {
    // A full-range slice may come back as the SAME string (V8's identity
    // shortcut), so cut one character and re-append it: the non-full slice
    // forces the copy, and the one-character tail leaves a depth-1 cons
    // without allocating a character array (a `split("")` does).
    this.bodyText = this.bodyText.slice(0, -1) + this.bodyText.slice(-1);
  }

  /** The KMP automaton for one close string (the marker's own close). */
  #makeCloseKmp(close) {
    const pi = new Array(close.length).fill(0);
    for (let i = 1, j = 0; i < close.length; i += 1) {
      while (j > 0 && close[i] !== close[j]) j = pi[j - 1];
      if (close[i] === close[j]) j += 1;
      pi[i] = j;
    }
    return { pattern: close, pi, state: 0 };
  }

  /**
   * H2 close search: advance the close automaton over the frame's NEW
   * characters. The body only ever grows at its tail, so a close
   * occurrence COMPLETES (its last character lands) on exactly the frame
   * that first reaches its end — the automaton's full-match state reports
   * that frame, and the index is `bodyText.length − close.length`. This is
   * byte-equivalent to the first-`indexOf`(close) on the body: any close
   * that is found buried was necessarily completed at the tail on an
   * earlier frame, where the automaton recorded it (and `closeEnd` is
   * sticky — a second close belongs to the next marker block, which the
   * trailing / `splitTrailingBlocks` pass owns).
   */
  #advanceClose(added) {
    const ck = this.closeKmp;
    if (ck === null) return;
    const { pattern, pi } = ck;
    // `added` sits at the tail of the (already extended) body string: its
    // first character is at body index `base`. The close index must be
    // computed against that per-character position — not against the
    // frame's final body length (a close completing mid-frame would be
    // recorded one or two characters late).
    const base = this.bodyText.length - added.length;
    for (let i = 0; i < added.length; i += 1) {
      const c = added[i];
      let s = ck.state;
      while (s > 0 && pattern[s] !== c) s = pi[s - 1];
      if (pattern[s] === c) s += 1;
      if (s === pattern.length) {
        if (this.closeEnd < 0) {
          this.closeEnd = base + i + 1 - pattern.length;
          this.bodyAtClose = this.bodyText.slice(0, this.closeEnd);
        }
        s = pi[s - 1]; // fall through: a following close may still track
      }
      ck.state = s;
    }
  }

  /**
   * Seed the close automaton over the body that was already in the channel
   * at capture time (a settle-extension capture can land with the close
   * fully written): one O(body) pass, event-level, exactly the reference
   * `indexOf(close)` result.
   */
  #seedCloseKmp() {
    const ck = this.closeKmp;
    if (ck === null) return;
    const { pattern, pi } = ck;
    const body = this.bodyText;
    for (let i = 0; i < body.length; i += 1) {
      const c = body[i];
      let s = ck.state;
      while (s > 0 && pattern[s] !== c) s = pi[s - 1];
      if (pattern[s] === c) s += 1;
      if (s === pattern.length) {
        if (this.closeEnd < 0) {
          this.closeEnd = i + 1 - pattern.length;
          this.bodyAtClose = body.slice(0, this.closeEnd);
        }
        s = pi[s - 1];
      }
      ck.state = s;
    }
  }

  #drain(added) {
    const ch = this.channel;
    const L = ch.length;
    // K1: feed only this frame's NEW characters (O(4·δ)); the one-shot
    // reseed covers the two stale-automaton cases (first drain, the
    // discardMarker re-entry) where the tracks were not fed.
    if (this.kmpStale) {
      this.kmp.reseed(ch.tail(this.maxOpen - 1));
      this.kmpStale = false;
    } else {
      this.kmp.advance(added);
    }
    // Scan only where a marker could still start: the frontier's proven-free
    // region is skipped, and the scan region [frontier, L] is ≤ maxOpen − 1
    // characters older than the newest frame — it fits the tail window in
    // steady state. A large settle extension (frontier far behind) falls back
    // to one coalesced full-text pass, which is event-level, not per-frame.
    const winLen = Math.min(L, this.maxOpen + 8);
    const winStart = L - winLen;
    const fullScan = this.frontier < winStart;
    const source = fullScan ? ch.text : ch.tail(winLen);
    const from = fullScan ? this.frontier : this.frontier - winStart;
    let index = -1;
    let found = null;
    for (const marker of this.markers) {
      const at = source.indexOf(marker.open, from);
      if (at >= 0) {
        const abs = fullScan ? at : winStart + at;
        // The near-miss open (`<<<catpaw_tool_call>>`) is a PREFIX of the exact
        // one, so both can match at the same offset; the longer marker wins,
        // otherwise every well-formed block would be read as the short form.
        if (
          index < 0 ||
          abs < index ||
          (abs === index && found !== null && marker.open.length > found.open.length)
        ) {
          index = abs;
          found = marker;
        }
      }
    }
    if (found) {
      const head = ch.sliceRange(this.emitted, index);
      this.emitted = Math.max(this.emitted, index);
      this.frontier = Math.max(this.frontier, index);
      this.mode = "tool";
      this.marker = found;
      this.markerIndex = index;
      this.#clearRawState();
      // H2: start the running body tracking from the marker's close-of-open
      // (whatever of the body already arrived rides on this same frame).
      // A settle-extension capture can land with the close marker fully
      // written, so the close automaton is seeded over that body once
      // (event-level), not assumed cold.
      this.bodyText = ch.sliceRange(index + found.open.length, L);
      this.bodyFrames = 0;
      this.closeKmp = this.#makeCloseKmp(found.close);
      this.closeEnd = -1;
      this.bodyAtClose = "";
      this.#seedCloseKmp();
      // The recognising frame itself can already hold more than the cap.
      return head + this.#nearMissCapFallback();
    }
    this.frontier = Math.max(this.frontier, L - (this.maxOpen - 1));
    this.#rawState(added, L);
    let safe = L - this.kmp.pending();
    // An active raw-call candidate (undetermined, open, or balanced and not
    // yet consumed) holds its whole span back: the live pass either parses
    // it into call blocks or releases it as prose; it must never print half.
    if (this.rawStart >= 0) safe = Math.min(safe, this.rawStart);
    if (safe <= this.emitted) return "";
    const piece = ch.sliceRange(this.emitted, safe);
    this.emitted = safe;
    return piece;
  }

  /**
   * The earliest `[` or `{` in the unpublished tail that *could* open a bare
   * call: one not glued to an identifier (an `arr[0]` / `obj.key` subscript or
   * a `x[1]` in code is not a forgotten call block), the way a marker would
   * not start mid-word. `[` is the array form (a call list); `{` is the
   * single-object form (a forgotten wrapper around one call).
   *
   * The search region is [emitted, L]: when a candidate settles, `emitted`
   * has just advanced to within the pending tail of L, so the region is at
   * most a few dozen characters — served from the flat tail window; a
   * region that outgrows it (right after releasing a long span) takes one
   * coalesced pass instead.
   */
  #nextCandidate() {
    const ch = this.channel;
    const L = ch.length;
    const region = L - this.emitted;
    // +2 covers the one character before the region start (the "not glued to
    // an identifier" check at a candidate on the very first character).
    const need = region + 2;
    const inWindow = need <= TAIL_WINDOW;
    const window = inWindow ? ch.tail(need) : ch.text;
    // The tail can be SHORTER than `need` on early frames (the channel holds
    // fewer characters than the window asks for), so base off the window's
    // actual length, not `need` — a negative base would mis-coordinate every
    // candidate found and miss the very first `[`.
    const base = inWindow ? L - window.length : 0;
    let i = this.emitted - base;
    for (;;) {
      const atObj = window.indexOf("{", i);
      const atArr = window.indexOf("[", i);
      let at;
      if (atObj < 0) at = atArr;
      else if (atArr < 0) at = atObj;
      else at = atObj < atArr ? atObj : atArr;
      if (at < 0) return -1;
      const abs = base + at;
      const prev = at > 0 ? window[at - 1] : "\n";
      if (!/[A-Za-z0-9_]/.test(prev)) return abs;
      i = at + 1;
    }
  }

  /**
   * Raise or refresh the marker-less call candidate: a candidate whose verdict
   * is still open holds its span back; a verdict that settled "not a call"
   * releases it so the drain publishes it as the prose it is, and the next
   * drain looks for the following bracket group.
   *
   * The verdict runs on the incremental `RawVerdictState` machine, fed only
   * the characters that arrived since the last drain — no span re-scan, no
   * per-frame span allocation. One deliberate re-check stays per-frame: a
   * settled *call* whose span outgrows `RAW_CALL_CAP` flips back to prose
   * (the reference verdicts re-run over the growing span and report
   * not-call), which is exactly the live channel length against the cap.
   */
  #rawState(added, L) {
    const ch = this.channel;
    if (this.rawStart < 0) {
      // K3: skip the candidate scan when the unproven region holds no
      // bracket at all. `candScanUpTo` is the channel length the previous
      // drains proved candidate-free up to (a full walk, or a bracket-free
      // skip), and `emitted` only ever advances, so the region still
      // unproven is exactly [max(candScanUpTo, emitted), L) — and when it
      // starts at the previous drain's length it is precisely this frame's
      // `added`, which needs no slice at all. A candidate requires a `{`
      // or `[`; the published and the proved-free regions carry no OPEN
      // candidate by construction (a cap-release / consume / discard frame
      // publishes its span, and a published bracket can no longer be held),
      // so a bracket-free new region means a bracket-free whole region.
      // R1b info (b): this K3 skip can only shift per-frame PUBLISH timing in
      // the theoretical corner where a USER-DEFINED open carries a non-glued
      // { or [ and the pending suffix holds a bracket; production always builds
      // the gate over DEFAULT_MARKERS (lib/adapter.mjs:695), where the default
      // set is per-frame equivalent.
      const regionStart = Math.max(this.candScanUpTo, this.emitted);
      if (regionStart < L) {
        const region =
          regionStart === L - added.length
            ? added
            : ch.sliceRange(regionStart, L);
        if (region.indexOf("{") < 0 && region.indexOf("[") < 0) {
          this.candScanUpTo = L;
          return;
        }
      }
      const at = this.#nextCandidate();
      if (at < 0) {
        this.candScanUpTo = L; // the full walk proved the region candidate-free
        return;
      }
      this.candScanUpTo = L; // the raised candidate owns the region up to L
      this.rawStart = at;
      const kind = ch.sliceRange(at, at + 1) === "{" ? "object" : "array";
      // A candidate raised at a `{` is the single-object form; everything
      // else is the array form. Both machines share the result shape, so the
      // rest of the drain (the `safe` clamp, rawCandidate, consume/release,
      // flush) is kind-agnostic.
      this.rawMachine = new RawVerdictState(kind);
      // The array form's own `[` sits at index 0 of the reference span, so
      // the machine starts feeding at `at + 1`; the object form starts at `at`.
      this.rawMachinePos = kind === "object" ? at : at + 1;
      this.#feedRawMachine();
      return;
    }
    this.#feedRawMachine();
  }

  /**
   * Feed the open machine the new characters; act on a terminal verdict.
   *
   * The reference verdicts re-run on the WHOLE held span (rawStart → channel
   * end) on every drain, and their first line is a cap check: a span longer
   * than `RAW_CALL_CAP` is prose, full stop. The machine only owns the
   * character-by-character shape verdict, so the gate re-checks the cap here
   * against the LIVE channel length on every drain — covering both an OPEN
   * (undetermined) span that outgrows the cap and a settled CALL whose span
   * has since grown past it. That single check is what keeps the published
   * stream byte-identical to the reference implementation (including the
   * release FRAME: the span is handed to prose the drain it crosses the cap).
   */
  #feedRawMachine() {
    const ch = this.channel;
    if (ch.length - this.rawStart > RAW_CALL_CAP) {
      this.#clearRawState(); // span outgrew the cap: it is prose, release now
      return;
    }
    const m = this.rawMachine;
    if (m.final !== null) return; // settled as a call; the cap check above guards it
    if (this.rawMachinePos >= ch.length) return;
    const tail = ch.sliceRange(this.rawMachinePos, ch.length);
    for (let i = 0; i < tail.length; i += 1) {
      m.feed(tail[i]);
      this.rawMachinePos += 1;
      if (m.final !== null) {
        if (m.final === "call") {
          this.rawEnd = this.rawMachinePos; // just past the settling character
          this.rawSpanText = ch.sliceRange(this.rawStart, this.rawEnd);
        } else {
          this.#clearRawState(); // not-call is final: release to prose now
        }
        return;
      }
    }
  }

  /** Clear the candidate; its span (if any) becomes publishable prose. */
  #clearRawState() {
    this.rawStart = -1;
    this.rawEnd = -1;
    this.rawDiscard = false;
    this.rawMachine = null;
    this.rawMachinePos = 0;
    this.rawSpanText = null;
    // K5: the cached open form is invalid the moment rawStart moves.
    this.rawOpenForm = null;
  }

  /**
   * The active marker-less candidate, or null.
   *
   * - balanced: `{ text, balanced: true }` — `text` is the complete span
   *   (cached, allocated once at the settling frame). The caller parses it
   *   and either `consumeRaw()`s it (emitted as call blocks) or
   *   `releaseRaw()`s it (shown as the prose it is).
   * - open: `{ start, balanced: false }` — no span text is exposed while the
   *   candidate is still writing, so a 32KB in-flight span costs O(1) per
   *   frame instead of a per-frame slice. Nothing reads `.text` on an open
   *   candidate (the adapter gates on `.balanced`; tests assert the shape).
   *   K5: while the candidate stays held, its open form is a fixed shape
   *   (`start` never changes — only `#clearRawState` moves it), so the
   *   object is allocated ONCE and re-handed; the shape, not the identity,
   *   is what the contract pins.
   */
  rawCandidate() {
    if (this.rawStart < 0) return null;
    if (this.rawEnd >= 0) return { text: this.rawSpanText, balanced: true };
    if (this.rawOpenForm === null) {
      this.rawOpenForm = { start: this.rawStart, balanced: false };
    }
    return this.rawOpenForm;
  }

  /** The candidate parsed into calls: advance the cursor past its span. */
  consumeRaw() {
    if (this.rawStart < 0 || this.rawEnd < 0) return;
    this.emitted = Math.max(this.emitted, this.rawEnd);
    this.#clearRawState();
  }

  /** The candidate is not a call after all: let it publish as prose. */
  releaseRaw() {
    this.#clearRawState();
  }

  /** Structured calls arrived: the raw span is an echo to swallow at flush. */
  markRawDiscard() {
    if (this.rawStart >= 0) this.rawDiscard = true;
  }

  /**
   * Everything still unpublished, once the stream has ended. With
   * `dropRaw`, a raw candidate that was marked as a structured-call echo
   * (`markRawDiscard`) is swallowed instead of published: the calls already
   * streamed as native blocks, and printing the model's bare JSON again would
   * show the call twice.
   */
  flush(dropRaw = false) {
    if (this.mode !== "text") return "";
    const start = this.emitted;
    const rest = this.channel.text.slice(start);
    this.emitted = this.channel.text.length;
    const drop = dropRaw && this.rawStart >= 0 && this.rawDiscard;
    const result = drop
      ? rest.slice(0, this.rawStart - start) + (this.rawEnd >= 0 ? rest.slice(this.rawEnd - start) : "")
      : rest;
    this.#clearRawState();
    return result;
  }

  /** Everything after the opening marker, before any close-tag handling. */
  remainder() {
    if (this.mode !== "tool" || this.markerIndex < 0 || !this.marker) return "";
    return this.channel.text.slice(this.markerIndex + this.marker.open.length);
  }

  /**
   * Drop a captured marker block and hand back its body as plain text.
   *
   * The CLI can emit a tool call both as prose (a marker block in `content`)
   * and as structured data (`toolCalls` on the same or a later frame). When
   * the structured form arrives after the gate has already committed to the
   * prose marker, the prose block must not be parsed into a second call — and
   * its text must not be shown either, because the model was quoting the
   * protocol, not writing prose. This resets the gate to text mode with the
   * marker's span removed from the published range, so nothing downstream
   * re-emits it.
   *
   * @returns {string} the marker's body (between open and close), or "" when
   *   the gate is not in tool mode.
   */
  discardMarker() {
    if (this.mode !== "tool" || this.markerIndex < 0 || !this.marker) return "";
    const { open, close } = this.marker;
    const start = this.markerIndex;
    const rest = this.channel.text.slice(start + open.length);
    const end = rest.indexOf(close);
    const body = end < 0 ? rest : rest.slice(0, end);
    // Everything from the marker onward is still unpublished (the gate holds
    // it back), so just roll the published cursor forward past the whole
    // marker span and clear the tool state. Any text after the close marker
    // stays in the channel and will be drained normally on the next push.
    const consumed = end < 0 ? this.channel.text.length : start + open.length + end + close.length;
    this.emitted = Math.max(this.emitted, consumed);
    // The dropped marker's span is consumed, not marker-free: roll the
    // proven-free frontier past it too, or the next drain would re-find this
    // very marker and the discard path would loop forever.
    this.frontier = Math.max(this.frontier, consumed);
    this.mode = "text";
    this.marker = null;
    this.markerIndex = -1;
    // K1: the marker's body flowed while the gate was in tool mode (the
    // drain returned before feeding the KMP tracks) — the next drain's
    // one-shot reseed re-derives their exact state from the flat tail.
    this.kmpStale = true;
    // H2: the dropped marker's body string and close automaton are stale
    // with the marker; the next capture re-initialises them.
    this.bodyText = "";
    this.bodyFrames = 0;
    this.closeKmp = null;
    this.closeEnd = -1;
    this.bodyAtClose = "";
    return body;
  }

  /**
   * The characters after the opening marker, split at the closing marker.
   *
   * H2: the split runs on the gate's running body string (`bodyText`, the
   * channel text from the open marker on — maintained incrementally, kept
   * bounded-depth by the K-frame refold), never on a fresh per-call
   * materialisation of the channel. The close is detected by a KMP
   * automaton advanced on each frame's new characters (`#advanceClose`),
   * not by a per-call `indexOf` on the body: the body only grows at its
   * tail, so the FIRST close occurrence necessarily completes at the tail
   * on a single frame, and the automaton's full-match state reports
   * exactly that frame with index `bodyText.length − close.length`. The
   * split is frozen when found (`closeEnd` / `bodyAtClose` are sticky; a
   * second close belongs to the next marker block, which the trailing /
   * `splitTrailingBlocks` pass owns), so `payload()` is O(δ) work — the
   * frozen body slice, a small trailing slice, or nothing.
   */
  payload() {
    if (this.mode !== "tool" || this.markerIndex < 0 || !this.marker) {
      return { body: "", trailing: "", open: null, close: null };
    }
    const { open, close } = this.marker;
    if (this.closeEnd >= 0) {
      // The close completed on an earlier frame: the body part is frozen
      // (cached at the completing frame), only the trailing keeps growing —
      // and it stays small (a few characters before the model_end tail).
      return {
        body: this.bodyAtClose,
        trailing: this.bodyText.slice(this.closeEnd + close.length).trim(),
        open,
        close,
      };
    }
    return { body: this.bodyText, trailing: "", open, close };
  }
}

/**
 * Split a text segment into plain-text and TOOL_CALL marker-block segments,
 * in order. The MarkerGate captures only the first marker it sees; any
 * additional marker blocks the model emitted in the same stream stay in the
 * trailing text and would otherwise be published to the user as raw markup.
 *
 * @param {string} trailing  the text after the first block's close marker
 * @returns {{kind: "text"|"block", content: string, truncated?: boolean}[]}
 */
export function splitTrailingBlocks(trailing) {
  const segments = [];
  let remaining = String(trailing ?? "");
  while (remaining.length > 0) {
    const nextOpen = remaining.indexOf(TOOL_CALL_OPEN);
    if (nextOpen < 0) {
      if (remaining) segments.push({ kind: "text", content: remaining });
      break;
    }
    const before = remaining.slice(0, nextOpen);
    if (before) segments.push({ kind: "text", content: before });
    const afterOpen = remaining.slice(nextOpen + TOOL_CALL_OPEN.length);
    const closeIdx = afterOpen.indexOf(TOOL_CALL_CLOSE);
    if (closeIdx >= 0) {
      segments.push({ kind: "block", content: afterOpen.slice(0, closeIdx) });
      remaining = afterOpen.slice(closeIdx + TOOL_CALL_CLOSE.length);
    } else {
      // A marker opened but never closed (truncated at the stream limit).
      segments.push({ kind: "block", content: afterOpen, truncated: true });
      remaining = "";
    }
  }
  return segments;
}

/**
 * The top-level call objects in a native `catpaw_tool_call` array that have
 * already *finished*, so the bridge can show them to the user live instead of
 * holding the whole block until the stream ends — the way an OpenAI-style tool
 * stream (the shape `dsh-agnes-connect` rides on) reveals each call as its
 * arguments fill in.
 *
 * `body` is the array text after the opening marker; the model is instructed to
 * write one or more objects, possibly with a fenced wrapper and nesting. A call
 * is finished once its object's braces balance outside of strings, so the
 * scanner never reports a partial object and never double-reports a finished
 * one. `cursor` is where the caller has already consumed, making each pass
 * resumable; a trailing object that is not yet balanced is left for the next
 * batch and the answer's authoritative `model_end` text settles it.
 *
 * @returns {{calls: {raw:string,start:number,end:number}[], nextCursor: number}}
 *   the finished objects in order, and the position to resume from (the start
 *   of the first still-incomplete object, or past the last finished one).
 */
export function extractCompletedCalls(body, cursor = 0) {
  const source = String(body ?? "");
  let i = Math.max(0, cursor);
  const calls = [];
  while (i < source.length) {
    while (i < source.length && source[i] !== "{") i += 1;
    if (i >= source.length) break;
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < source.length; j += 1) {
      const c = source[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === "{" || c === "[") depth += 1;
      else if (c === "}" || c === "]") {
        depth -= 1;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }
    if (end < 0) break;
    calls.push({ raw: source.slice(start, end), start, end });
    i = end;
  }
  return { calls, nextCursor: i };
}

/* ------------------------------------------------------------------ *
 * The streaming twin of `extractCompletedCalls` for the marker-block
 * path. That function only reports a call once its object has fully
 * balanced, so a card first appears after the model has already
 * written the whole call out. The scanner below reports the object's
 * lifecycle WHILE it is being written, so the card can open the moment
 * the name value closes, stream the arguments as they arrive, and
 * close on the balancing frame — with the settle path's
 * `extractCompletedCalls` + `parseToolCalls` still the final
 * authority on what each span means.
 * ------------------------------------------------------------------ */

/**
 * Fresh state for one marker block's streaming scan: `cursor` is where the
 * previous pass stopped (the body only grows between passes, so each pass
 * reads only the new characters — the same turn-long accumulation as the
 * adapter's `toolCursor`: it never resets across responses, and retransmit
 * protection is the caller's job); `live` carries the one object that is
 * still being written — at most one can be mid-write, because a next
 * object's opening brace only becomes visible after the previous one
 * balanced.
 *
 * @returns {{cursor: number, live: object|null}}
 */
export function callStreamState() {
  return { cursor: 0, live: null };
}

/** Fresh per-object tracking state; the object's own `{` is pre-processed. */
function newCallObjectState(start) {
  return {
    start,
    depth: 1,
    inString: false,
    escaped: false,
    // Key-position tracking, the `rawObjectCallVerdict` three-piece set
    // (`keyPos` / `inKey` / `keyBuf`). Keys matter only at this object's
    // own level, so `keyPos` is only ever set at depth 1.
    keyPos: true,
    inKey: false,
    // The buffer is capped at 11 characters: the longest key in either set
    // is 10 ("parameters"), so a longer key can never confirm anything and
    // no longer needs to be kept.
    keyBuf: "",
    nameCaptured: false, // the first name-like key's value has been consumed
    argsCaptured: false, // the first arguments-like key's value has been consumed
    valueKind: null, // "name" | "args" | null: which value the next literal starts
    nameForm: null, // "string": the name value's string literal is in progress
    nameBuf: "", // the raw (still-escaped) name value text
    openEmitted: false, // the open event fired: at most once per object
    argsForm: null, // "string" | "nested" | "bare": the arguments value in progress
    argsStart: -1, // first character of the value span (bracket/quote included)
    argsEnd: -1, // index just past the value's last character, -1 while open
    argsReported: 0, // value characters already reported (args events + the open's argsText)
  };
}

/**
 * The new part of the open object's arguments value since the last report,
 * emitted as one `args` event when non-empty. Only fires after the object's
 * open event (before that, the written prefix travels on the open's
 * `argsText` instead, so the value is never reported twice), and only when
 * there is actually new text.
 */
function emitArgsIncrement(source, upTo, obj, events) {
  if (!obj.openEmitted || obj.argsStart < 0) return;
  const end = obj.argsEnd >= 0 ? Math.min(obj.argsEnd, upTo) : upTo;
  const reported = end - obj.argsStart;
  if (reported <= obj.argsReported) return;
  events.push({ kind: "args", start: obj.start, raw: source.slice(obj.argsStart + obj.argsReported, end) });
  obj.argsReported = reported;
}

/**
 * Feed one open call object the characters in `source[from .. )`. Returns
 * the index just past the object's balancing brace, or -1 while it is
 * still open. Emits the object's open / args / close events in position
 * order. The bracket-and-string state machine is the
 * `extractCompletedCalls` one (braces and quotes inside strings, escape
 * sequences, and nested arrays are all ignored by the depth count), so the
 * fenced-```-wrapper tolerance and the inter-object noise skipping are
 * inherited unchanged.
 */
function feedCallObject(source, from, obj, events) {
  for (let i = from; i < source.length; i += 1) {
    const c = source[i];
    if (obj.inString) {
      if (obj.escaped) {
        obj.escaped = false;
        if (obj.nameForm === "string") obj.nameBuf += c; // a raw value keeps its escape character
        continue;
      }
      if (c === "\\") {
        obj.escaped = true;
        if (obj.nameForm === "string") obj.nameBuf += c;
        continue;
      }
      if (c === '"') {
        obj.inString = false;
        if (obj.inKey) {
          // A top-level key literal closed: classify the value it carries.
          // First name-like key decides the open; first arguments-like key
          // decides the args value; everything else is untracked.
          const key = obj.keyBuf;
          obj.inKey = false;
          obj.keyBuf = "";
          obj.keyPos = false;
          if (!obj.nameCaptured && RAW_CALL_KEYS.has(key)) {
            obj.nameCaptured = true;
            obj.valueKind = "name";
          } else if (!obj.argsCaptured && RAW_CALL_ARGS_KEYS.has(key)) {
            obj.argsCaptured = true;
            obj.valueKind = "args";
          } else {
            obj.valueKind = null;
          }
        } else if (obj.nameForm === "string") {
          obj.nameForm = null;
          if (obj.nameBuf.length > 0 && !obj.openEmitted) {
            // The first name-like key's value just closed, non-empty: the
            // moment the card may open.
            obj.openEmitted = true;
            let name = obj.nameBuf;
            try {
              // The raw value's escape sequences restored to the name the
              // model meant.
              name = JSON.parse('"' + obj.nameBuf + '"');
            } catch {
              // intentional: a broken escape in the name; keep the raw text
              // A broken escape sequence: fall back to the raw value text.
            }
            // The arguments value written before this moment ("" in the
            // regular key order, the whole or part of it when the model
            // wrote the arguments key first).
            const upTo = obj.argsEnd >= 0 ? Math.min(obj.argsEnd, i) : i;
            const argsText = obj.argsStart >= 0 ? source.slice(obj.argsStart, upTo) : "";
            events.push({ kind: "open", start: obj.start, name, argsText });
            // The open event already reported this prefix; later args
            // events resume where it left off.
            obj.argsReported = obj.argsStart >= 0 ? upTo - obj.argsStart : 0;
          }
        } else if (obj.argsForm === "string") {
          obj.argsEnd = i + 1; // the value span includes the closing quote
          obj.argsForm = null;
        }
        continue;
      }
      if (obj.inKey && obj.keyBuf.length < 11) obj.keyBuf += c;
      if (obj.nameForm === "string") obj.nameBuf += c;
      continue;
    }
    if (c === '"') {
      obj.inString = true;
      obj.inKey = obj.keyPos;
      obj.keyBuf = "";
      if (obj.inKey) {
        // A key literal: classified on close.
      } else if (obj.valueKind === "name") {
        obj.nameForm = "string";
        obj.nameBuf = "";
      } else if (obj.valueKind === "args") {
        obj.argsStart = i; // the span includes the opening quote
        obj.argsEnd = -1;
        obj.argsForm = "string";
        obj.argsReported = 0;
      }
      obj.valueKind = null;
      continue;
    }
    if (/\s/.test(c)) continue;
    if (c === "{" || c === "[") {
      obj.depth += 1;
      obj.keyPos = false; // nested keys never count: depth one only
      if (obj.depth === 2 && obj.valueKind === "args") {
        obj.argsStart = i; // the span includes the opening bracket
        obj.argsEnd = -1;
        obj.argsForm = "nested";
        obj.argsReported = 0;
      }
      obj.valueKind = null;
      continue;
    }
    if (c === "}" || c === "]") {
      if (obj.depth === 1 && obj.argsForm === "bare") {
        obj.argsEnd = i; // a bare value ends just before the boundary
        obj.argsForm = null;
      }
      obj.depth -= 1;
      if (obj.depth === 0) {
        // The object balanced: settle its open events. An object that
        // never opened (no name-like key, or an empty name value) is
        // consumed silently: the settle path's parse decides what it
        // meant, the streaming path only opens cards for name-bearing
        // objects.
        if (obj.argsForm !== null) {
          obj.argsEnd = i; // a value that never closed on its own
          obj.argsForm = null;
        }
        if (obj.openEmitted) {
          emitArgsIncrement(source, i, obj, events);
          events.push({ kind: "close", start: obj.start, end: i + 1, raw: source.slice(obj.start, i + 1) });
        }
        return i + 1;
      }
      obj.keyPos = false;
      if (obj.depth === 1 && obj.argsForm === "nested") {
        obj.argsEnd = i + 1; // the nested value span is complete
        obj.argsForm = null;
      }
      continue;
    }
    if (c === ",") {
      if (obj.depth === 1) {
        if (obj.argsForm === "bare") {
          obj.argsEnd = i;
          obj.argsForm = null;
        }
        obj.keyPos = true;
        obj.valueKind = null; // a fresh key follows: classified on its close
      }
      continue;
    }
    if (c === ":") {
      obj.keyPos = false;
      continue;
    }
    // A significant value character that is not a string or a structural
    // start: the first bare-literal character, if the pending value is the
    // arguments' (its span runs to the next depth-one boundary).
    if (obj.depth === 1 && obj.valueKind === "args" && obj.argsStart < 0) {
      obj.argsStart = i;
      obj.argsEnd = -1;
      obj.argsForm = "bare";
      obj.argsReported = 0;
      obj.valueKind = null;
    }
  }
  return -1; // still open
}

/**
 * One pass of the streaming scan over the marker block's body so far. Each
 * frame calls it once with the accumulated body; it walks the NEW
 * characters only (resuming `state.live` mid-object, or jumping from
 * `state.cursor` to the next `{`) and returns this frame's events, in
 * object position order (a frame may carry a whole close plus the next
 * object's open and first args):
 *
 * - `{kind:"open", start, name, argsText}` — the first name-like key's
 *   (RAW_CALL_KEYS) string value just closed, non-empty: the card may open
 *   now. `name` is the RAW value with its escape sequences restored (a
 *   broken escape falls back to the raw text); `argsText` is the arguments
 *   value already written before that moment.
 * - `{kind:"args", start, raw}` — the part of the arguments value written
 *   since the last report; the value's span is one contiguous run (an
 *   object/array to its balancing bracket, a string to its closing quote,
 *   a bare literal to the next depth-one comma or the object's brace).
 * - `{kind:"close", start, end, raw}` — the object's braces balanced;
 *   `raw` is the whole span, byte-identical to what
 *   `extractCompletedCalls` reports for the same text.
 *
 * An object with no name-like key is consumed silently (zero events);
 * `open` fires at most once per object, `args` events are increments only,
 * and `close` fires once. `extractCompletedCalls` stays untouched as the
 * settle/end path's authority.
 *
 * @param {string} body  the block's body so far (accumulated channel text;
 *   it only grows between calls — the same semantics as `toolCursor`).
 * @param {object} state  from `callStreamState()`.
 * @returns {{kind:string, start:number, name?:string, argsText?:string, raw?:string, end?:number}[]}
 */
export function extractStreamingCalls(body, state) {
  const source = String(body ?? "");
  const events = [];
  if (source.length < state.cursor) {
    // The body shrank (a caller retransmit of a shorter span): the open
    // object's coordinates no longer exist, so drop it and rescan from the
    // new tail instead of slicing stale indexes.
    state.live = null;
    state.cursor = source.length;
    return events;
  }
  let i = state.cursor;
  while (i < source.length) {
    if (state.live === null) {
      // Inter-object noise (fence markers, commas, prose) is skipped
      // straight to the next object opener, exactly as the settle path
      // skips to its next `{`.
      while (i < source.length && source[i] !== "{") i += 1;
      if (i >= source.length) break;
      state.live = newCallObjectState(i);
      i += 1; // the object's own `{` is pre-processed in the state
    }
    const closedAt = feedCallObject(source, i, state.live, events);
    if (closedAt < 0) {
      emitArgsIncrement(source, source.length, state.live, events);
      i = source.length;
      break;
    }
    state.live = null;
    i = closedAt; // past the balancing brace: noise, or the next object
  }
  state.cursor = i;
  return events;
}
