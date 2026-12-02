import { BRACKET_OPEN, LONGCAT_CLOSE, LONGCAT_OPEN } from "../stream-text.mjs";

/**
 * The CatPaw CLI's MCP relay shell. A real session (2026-11-26, `pelican-ride`)
 * called the harness tools through this ONE wrapper 15 times —
 * `{server:"catpaw", toolName:"dsh_pwsh", arguments:{…}}` — and every single
 * call died as `Error: unknown tool "CallMcpTool"` before the model gave up and
 * re-sent the identical call as a marker block. The wrapper exists on the MCP
 * surface the CLI advertises, but the CLI registers no native tool by that name,
 * so the envelope is never callable: it is a second layer of encoding around a
 * call the model already knows how to address (`dsh_*` in a marker block).
 *
 * These are the names the adapter must unwrap at the source and the names the
 * server must close off the advertised surface (see `discoverNativeTools`).
 */
export const RELAY_SHELL_TOOL_NAMES = ["CallMcpTool", "callMcpTool", "mcp_call_tool", "mcp__call_tool"];

const RELAY_SHELL_NAMES_LOWER = new Set(RELAY_SHELL_TOOL_NAMES.map((name) => name.toLowerCase()));

/** True for the CLI's MCP relay shell (case-insensitive); never for a harness tool. */
export function isRelayShellToolName(name) {
  return typeof name === "string" && RELAY_SHELL_NAMES_LOWER.has(name.trim().toLowerCase());
}

/**
 * Parse a relay envelope — `{server, toolName, arguments}` — out of an argument
 * slot that arrives either as the raw JSON text the model streamed or as an
 * already-parsed object.
 *
 * Returns `{server, toolName, argumentsText}` where `argumentsText` is the INNER
 * call's arguments re-serialised compactly (the form the marker path fingerprints
 * on, so an unwrapped call and its later text re-send collide), or `null` when
 * this is not an envelope at all. All three keys must be present and the inner
 * name non-empty: no harness tool's own parameters carry `toolName`, so the test
 * cannot mistake a real call for a wrapper.
 */
export function parseRelayShellEnvelope(args) {
  let value = args;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text.startsWith("{")) return null;
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!("server" in value) || !("toolName" in value) || !("arguments" in value)) return null;
  const toolName = typeof value.toolName === "string" ? value.toolName.trim() : "";
  if (!toolName) return null;
  const inner = value.arguments;
  // A wrapper whose inner arguments are empty/missing still addresses a real
  // tool (`dsh_read_image` needs only a path it already has); `{}` keeps the
  // host's own validation, which is the honest error for a call with no args.
  const argumentsText =
    inner === undefined || inner === null ? "{}" : typeof inner === "string" ? inner : canonicalJson(inner);
  let argumentsValue = {};
  try {
    const parsed = JSON.parse(argumentsText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) argumentsValue = parsed;
  } catch {
    argumentsValue = {};
  }
  return {
    server: typeof value.server === "string" ? value.server : "",
    toolName,
    argumentsText,
    argumentsValue,
  };
}

/**
 * CatPaw's own agent runtime ships tools that collide with ours by name
 * (`bash`, `grep`, `write`, `web_fetch`, …) and it keeps them in the model's
 * native tool list, where a name in a prompt reads as "call that tool". Prefix
 * every harness tool so the model can only see one `bash`: `dsh_bash`, which
 * exists nowhere except in the marker block. The prefix is stripped when the
 * call is turned back into a real harness tool call.
 */
export const TOOL_ALIAS_PREFIX = "dsh_";
export const aliasTool = (name) => `${TOOL_ALIAS_PREFIX}${name}`;

/**
 * Idempotent aliasing for names that may ALREADY carry the prefix: history
 * imported from another provider or a replayed CLI conversation can hold
 * `dsh_read` where a fresh assembly path holds `read`. `aliasTool` stays
 * unconditional (the catalogue input is always a host real name); `safeAlias`
 * guards the history-derived render sites so `dsh_read` renders as `dsh_read`,
 * not `dsh_dsh_read`.
 */
export const safeAlias = (name) =>
  typeof name === "string" && name.startsWith(TOOL_ALIAS_PREFIX) ? name : aliasTool(name);

/**
 * The inverse of `aliasTool`. An alias is always exactly `dsh_<real name>`, so
 * the prefix is stripped unconditionally rather than gated on a per-call
 * whitelist: a model that calls a tool this turn's `options.tools` did not
 * list (habit from an earlier, wider tool set, or a narrowed one) still lands
 * on the real harness name, and the host decides whether that tool exists.
 * Gating on the whitelist is what let the literal `dsh_read` reach the host —
 * which only ever knows `read` — producing "Tool not found" and a missing
 * tool card.
 */
const unaliasTool = (name) =>
  name.startsWith(TOOL_ALIAS_PREFIX) ? name.slice(TOOL_ALIAS_PREFIX.length) : name;

/**
 * Training-time names a model reaches for when the host tool is called
 * something else. Each target is honoured ONLY when the host actually offers
 * it this turn (checked against the alias map's values), so an entry whose
 * target is absent is a no-op and the host stays the authority on "no such
 * tool". Keep this table to high-confidence pairs; everything else goes to
 * the fuzzy pass.
 *
 * A target may be a LIST — the platform split `["bash","pwsh"]` means
 * "whichever shell the host offers; first one in the list wins". That is what
 * keeps a generic shell name alive on a Windows host whose only shell tool is
 * `pwsh`: the single-target entries of the old table were dead there and the
 * Levenshtein rescue (`bash` vs `pwsh`, distance 4) could never catch them.
 *
 * Deliberately NOT in this table (negative discipline — adding any of these
 * would silently reroute the model's intent or downgrade the action):
 * - ambiguous words: `search`, `ls`, `rg`, `get`, `query`, `list`, `browse` —
 *   no single correct target, a "hit" would mean guessing;
 * - `http_post` / `http_put` / `http_delete` — the host offers no
 *   POST/PUT/DELETE tool; mapping them onto `web_fetch` would quietly turn
 *   the verb into GET and return a wrong answer, which is worse than the
 *   host's honest "no such tool";
 * - `fetch` / `http_request` — same POST-downgrade caveat, withheld for now;
 * - `find` — its parameter shape does not match `glob`'.
 *
 * More negative entries (1.11.0 — each would silently reroute intent or point
 * at a tool that does not exist):
 * - `delegate` — a bare verb, no target; (the bare `task` was the first 1.11.0
 *   draft's exclusion, now a RESCUE entry in the subagent family: when
 *   `subagent` is offered, the bare name would otherwise fall into the fuzzy
 *   pass, where `task` is Levenshtein-2 of `bash` and gets hijacked into the
 *   shell — delegation intent silently downgraded. When neither target is
 *   offered the entry is a no-op and the fuzzy pass stays in charge.)
 * - `TaskCreate` / `TaskUpdate` / `TaskList` / `create_task` / `new_task` —
 *   per-item task shapes vs. `todo_write`'s whole-table-replace shape do not
 *   match (the `find`→`glob` precedent); `team_task_create`'s shape is
 *   unverified, do not bet;
 * - `clarify` — internal clarification vs. a user-facing question is
 *   ambiguous; mapping it would force user interaction;
 * - `cron` / `remind` / `remind_me` — cron expressions ≠ `rrule`, and there
 *   is no one-shot reminder tool;
 * - `request_url` — HTTP-verb ambiguity (the `http_request` precedent);
 * - `browse_url` — browser navigation ≠ GET (the `browse` precedent);
 * - `download_file` — binary-to-disk semantics ≠ `web_fetch`'s plain text;
 * - `open_image` — local file vs. URL ambiguity;
 * - `screenshot` / `NotebookEdit` — DSH has no screenshot/notebook tools, no
 *   target;
 * - `python` / `code_interpreter` — no REPL; mapping onto the shell would
 *   execute code as a command = a wrong execution;
 * - `delete_file` / `move_file` / `rename_file` / `copy_file` — no file-
 *   management tools, the shell is the honest channel;
 * - `git_status` / `git_commit` / `git_*` — no git tools, the shell channel;
 * - `lint` / `format` / `format_code` — no corresponding tools, the shell
 *   channel;
 * - `browser` / `web_browser` / `playwright` / `puppeteer` — no browser
 *   tools;
 * - `spawn` — process spawn vs. subagent ambiguity; `wait` — sleep habit vs.
 *   `wait_agent` ambiguity; `schedule` — `schedule_create` vs.
 *   `schedule_list` ambiguity;
 * - `cat` — usually a shell command string, file reading is already covered
 *   by the read family; `open` — file/URL/application ambiguity; `export` —
 *   which export is unclear;
 * - `tts` / `speak` / `text_to_speech` — `motion_voice` is project-scoped
 *   narration, not a general TTS, shape does not match;
 * - `email` / `send_email` / `calendar` / `query_database` / `sql` /
 *   `install_package` / `npm` / `pip` / `run_tests` / `build` — no target,
 *   or the shell is the honest channel.
 *
 * Exported at the lib level so the prompt's unknown-tool hint can offer the
 * pairs whose target exists this turn; it is intentionally NOT re-exported by
 * index.js (the package's public surface is the parsers, not the table).
 */
export const TOOL_NAME_ALIASES = new Map(
  [
    // file tools: OpenAI / Claude Code / generic-agent priors
    ["read_file", "read"],
    ["view_file", "read"],
    ["file_read", "read"],
    ["write_file", "write"],
    ["create_file", "write"],
    ["file_write", "write"],
    ["edit_file", "edit"],
    ["str_replace", "edit"],
    ["str_replace_editor", "edit"],
    ["search_replace", "edit"],
    ["apply_patch", "edit"],
    ["multi_edit", "edit"],
    ["list_dir", "glob"],
    ["list_files", "glob"],
    ["find_file", "glob"],
    ["find_files", "glob"],
    ["search_files", "glob"],
    ["list_directory", "glob"],
    ["grep_search", "grep"],
    ["search_code", "grep"],
    ["ripgrep", "grep"],
    // command tools: multi-target across the bash/pwsh platform split — the
    // first target the host offers this turn wins, so a model writing the
    // generic name is not lost on a host whose shell is called differently
    ["shell", ["bash", "pwsh"]],
    ["run", ["bash", "pwsh"]],
    ["execute", ["bash", "pwsh"]],
    ["exec", ["bash", "pwsh"]],
    ["run_command", ["bash", "pwsh"]],
    ["run_shell", ["bash", "pwsh"]],
    ["terminal", ["bash", "pwsh"]],
    ["command", ["bash", "pwsh"]],
    ["run_shell_command", ["bash", "pwsh"]],
    ["shell_command", ["bash", "pwsh"]],
    ["exec_command", ["bash", "pwsh"]],
    // The biggest gap: on a Windows host a model writing `bash` had no
    // fallback at all (the exact-name early return only fires when `bash` is
    // actually offered, so the entry was dead — and fuzzy was out of reach).
    // On a bash host the exact name short-circuits before the table, so the
    // entry is inert there.
    ["bash", ["bash", "pwsh"]],
    // Windows hosts name the shell tool `pwsh`; `powershell` is the name a
    // model reaches for from training, and the bridge has to land it on the
    // real one. `cmd` is the other Windows prior, same single target.
    // Single target on purpose: on a bash host, a model writing `powershell`
    // is a platform mix-up, so the name is kept and the host's "no such
    // tool" stays in charge.
    ["powershell", "pwsh"],
    ["cmd", "pwsh"],
    // planning tools
    ["todo", "todo_write"],
    ["todos", "todo_write"],
    ["update_plan", "todo_write"],
    ["update_todos", "todo_write"],
    ["write_todos", "todo_write"],
    ["set_todos", "todo_write"],
    // web tools
    ["fetch_url", "web_fetch"],
    ["http_get", "web_fetch"],
    ["websearch", "web_search"],
    ["search_web", "web_search"],
    // hand-off tools
    ["present_files", "present"],
    ["present_file", "present"],
    // Tier-2 batch (1.11.0, 35 entries: 34 family additions + the bare-`task`
    // rescue). Keys are LOWERCASE on purpose:
    // `resolveToolName` lowercases the incoming name before the table lookup,
    // so a capitalized key could never match. As with Tier-1, every target is
    // honoured ONLY when the host offers it this turn; an absent target is a
    // round-wide no-op and the fuzzy pass stays in charge.
    // subagent family → subagent
    ["spawn_subagent", "subagent"], // spawn a child agent to offload scoped work; no-op when subagent is absent
    ["spawn_agent", "subagent"], // same intent, alternate verb; no-op when subagent is absent
    ["delegate_task", "subagent"], // hand one task to a child agent; no-op when subagent is absent
    // Bare `task` is Claude Code's delegation tool name. Multi-target: when both
    // are offered, `subagent` wins (delegation is the dominant training prior);
    // a team preset offering only `team_task_create` lands the bare name on the
    // board. Rescue entry: without it, the bare name falls into the fuzzy pass
    // and is Levenshtein-2 of `bash` on shell presets (task→bash hijack).
    ["task", ["subagent", "team_task_create"]],
    // web retrieval family → web_search
    ["internet_search", "web_search"], // search the internet; no-op when web_search is absent
    ["search_the_web", "web_search"], // same intent, full-phrase prior; no-op when web_search is absent
    ["google_search", "web_search"], // provider-named prior; no-op when web_search is absent
    ["bing_search", "web_search"], // provider-named prior; no-op when web_search is absent
    // web grab family → web_fetch (GET semantics only)
    ["get_url", "web_fetch"], // fetch one URL's content as text; no-op when web_fetch is absent
    ["fetch_page", "web_fetch"], // grab a page, GET; no-op when web_fetch is absent
    ["read_url", "web_fetch"], // read remote content; no-op when web_fetch is absent
    ["download_url", "web_fetch"], // fetch a URL's content; no-op when web_fetch is absent
    // cwd family → working_directory
    ["get_cwd", "working_directory"], // report the current directory; no-op when working_directory is absent
    ["set_cwd", "working_directory"], // change the current directory; no-op when working_directory is absent
    ["pwd", "working_directory"], // print/resolve the current directory; no-op when working_directory is absent
    // image family
    ["read_image_file", "read_image"], // view an image file; no-op when read_image is absent
    ["view_image", "read_image"], // inspect an image; no-op when read_image is absent
    ["show_image", "read_image"], // display an image; no-op when read_image is absent
    ["text_to_image", "agnes_text_to_image"], // generate an image from a prompt; no-op when agnes_text_to_image is absent
    ["generate_image", "agnes_text_to_image"], // same intent, alternate verb; no-op when agnes_text_to_image is absent
    ["image_generation", "agnes_text_to_image"], // same intent, noun form; no-op when agnes_text_to_image is absent
    ["text_to_video", "agnes_text_to_video"], // generate a video from a prompt; no-op when agnes_text_to_video is absent
    ["generate_video", "agnes_text_to_video"], // same intent, alternate verb; no-op when agnes_text_to_video is absent
    // background-job family
    ["bashoutput", "job_output"], // read a background job's output; no-op when job_output is absent
    ["bashoutput2", "job_output"], // alternate spelling of the same prior; no-op when job_output is absent
    ["job_status", "job_output"], // query a job's state/output; no-op when job_output is absent
    ["killshell", "job_kill"], // cancel a running background job; no-op when job_kill is absent
    ["kill_job", "job_kill"], // same intent, generic verb; no-op when job_kill is absent
    ["cancel_job", "job_kill"], // same intent; no-op when job_kill is absent
    ["stop_job", "job_kill"], // same intent; no-op when job_kill is absent
    ["list_jobs", "job_list"], // enumerate background jobs; no-op when job_list is absent
    // user-interaction family
    ["ask_user", "ask_user_question"], // ask the user before proceeding; no-op when ask_user_question is absent
    ["request_user_input", "ask_user_question"], // same intent; no-op when ask_user_question is absent
    // goal family — repairs a standing mislabel: `set_goal` normalizes to
    // `setgoal`, Levenshtein-1 from `getgoal`, so before this entry the fuzzy
    // layer uniquely hijacked a WRITE intent onto the read tool. The table
    // pass now outranks the fuzzy pass. No-op when update_goal is absent
    ["set_goal", "update_goal"], // write intent: set/replace the goal
    // code search
    ["code_search", "grep"], // search file contents; no-op when grep is absent
    // 1.15.2 (root cause 3): the two priors a coding model reaches for FIRST
    // were unreachable by every layer — `codebase_search` normalizes to
    // `codebasesearch`, Levenshtein-4 from `grep` (the fuzzy cap is 2), and
    // `Agent` normalizes to `agent`, Levenshtein-3 from `subagent`. A live
    // session showed both being handed to the host verbatim, where the harness
    // answered "Auto review of tool '…' failed; pending native tool schema is
    // missing or ambiguous" instead of running anything. Named entries, not a
    // wider fuzzy cap: the cap stays exact at 2 so the fuzzy pass keeps its
    // "unique closest name only" promise.
    ["codebase_search", "grep"], // semantic code search prior → content search
    ["semantic_code_search", "grep"], // same intent, provider-named variant
    ["search_codebase", "grep"], // alternate word order of the same prior
    ["agent", "subagent"], // Claude Code's delegation tool, capitalized in the wild
    ["agent_task", "subagent"], // same intent, noun form
    ["file_search", "glob"], // path-pattern prior; no-op when glob is absent
  ].map(([from, to]) => [from, to]),
);

/**
 * Argument-name priors per TARGET tool (root cause 3, second half: a remapped
 * name used to keep the ORIGINAL call's argument names, so the host received
 * `{"target_file":…}` / `{"contents":…}` / `{"query":…}` for `read` / `write` /
 * `grep` and rejected them as INVALID_ARGS — the rename rescued the tool and
 * the arguments still killed the call).
 *
 * The table is keyed by the RESOLVED name and applies ONLY when a remap
 * actually happened (source name ≠ target name). A key already present in the
 * call's own arguments is never overwritten: the model's own spelling wins
 * whenever it is already a legal one, and a target tool this build does not
 * know simply keeps its arguments untouched (fail-open on shape, fail-closed
 * on overwriting).
 */
const TARGET_ARGUMENT_NAMES = {
  grep: {
    query: "pattern",
    search_query: "pattern",
    searchQuery: "pattern",
    regex: "pattern",
    regexp: "pattern",
    keyword: "pattern",
    target_directories: "path",
    targetDirectories: "path",
    target_directory: "path",
    directory: "path",
    dir: "path",
    folder: "path",
    include_pattern: "glob",
    file_pattern: "glob",
    filePattern: "glob",
  },
  glob: {
    query: "pattern",
    search_query: "pattern",
    keyword: "pattern",
    target_directories: "path",
    target_directory: "path",
    directory: "path",
    dir: "path",
    folder: "path",
  },
  read: {
    target_file: "file_path",
    targetFile: "file_path",
    file_path: "file_path",
    filepath: "file_path",
    path: "file_path",
    file: "file_path",
    filename: "file_path",
    start_line: "offset",
    end_line: "limit",
  },
  write: {
    path: "file_path",
    file_path: "file_path",
    filepath: "file_path",
    file: "file_path",
    contents: "content",
    file_text: "content",
    text: "content",
  },
  edit: {
    path: "file_path",
    file_path: "file_path",
    filepath: "file_path",
    file: "file_path",
    old_str: "old_string",
    oldText: "old_string",
    original: "old_string",
    new_str: "new_string",
    newText: "new_string",
    replacement: "new_string",
    file_text: "new_string",
    contents: "new_string",
  },
  bash: {
    cmd: "command",
    script: "command",
    desc: "description",
    intent: "description",
  },
  pwsh: {
    cmd: "command",
    script: "command",
    desc: "description",
    intent: "description",
  },
  todo_write: {
    items: "todos",
    tasks: "todos",
    plan: "todos",
  },
  subagent: {
    task: "prompt",
    instructions: "prompt",
    message: "prompt",
    description: "description",
    type: "subagent_type",
    agent_type: "subagent_type",
  },
};

/**
 * Move one call's arguments onto its resolved tool's field names. Returns the
 * SAME object when nothing needed moving (so callers can compare by identity
 * and the hot path allocates nothing), and never mutates its input.
 *
 * `sourceName` must be the name the model actually wrote; when it equals
 * `targetName` no remap happened and the arguments are returned untouched —
 * a model calling `grep` correctly with its own legal keys is never rewritten.
 */
export function remapArgumentsForAlias(targetName, args, sourceName) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const target = String(targetName ?? "").toLowerCase();
  const source = String(sourceName ?? "").toLowerCase();
  if (target === source) return args;
  // A host-prefixed spelling of the SAME tool (`dsh_read` → `read`) is not a
  // rename: the model wrote the arguments against that tool's own schema, so
  // its keys are already the host's. Only a name that normalizes to a
  // DIFFERENT tool carries foreign keys (root cause 3).
  if (normalizeToolName(source).replace(/^dsh/, "") === normalizeToolName(target).replace(/^dsh/, "")) return args;
  const table = TARGET_ARGUMENT_NAMES[target];
  if (!table) return args;
  let changed = false;
  const next = { ...args };
  for (const [from, to] of Object.entries(table)) {
    if (from === to) continue;
    if (!(from in next)) continue;
    if (next[to] === undefined) {
      next[to] = next[from];
      changed = true;
    }
    delete next[from];
    changed = true;
  }
  return changed ? next : args;
}

/** JSON-string form of `remapArgumentsForAlias`, for the native call path. */
export function remapArgumentsJsonForAlias(targetName, argsJson, sourceName) {
  const text = typeof argsJson === "string" ? argsJson : "";
  if (text.trim().length === 0) return argsJson;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return argsJson; // broken/half-streamed arguments: leave them to the repair path
  }
  const remapped = remapArgumentsForAlias(targetName, parsed, sourceName);
  if (remapped === parsed) return argsJson;
  try {
    return JSON.stringify(remapped);
  } catch {
    return argsJson;
  }
}

/**
 * Key-order-independent JSON: object keys are emitted sorted, arrays keep
 * their order. Two calls that differ only in how their arguments object was
 * spelled (`{"a":1,"b":2}` vs `{"b":2,"a":1}`) are the SAME logical call and
 * must fingerprint equal — the old whitespace-stripping comparison treated
 * them as different and let a duplicate through (root cause 1).
 */
export function canonicalJson(value) {
  const walk = (node) => {
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(walk);
    // A normal object's `__proto__` assignment invokes the legacy setter,
    // dropping the key and potentially changing the prototype. Keep every JSON
    // key as an own data property so distinct arguments cannot collide.
    const out = Object.create(null);
    for (const key of Object.keys(node).sort()) out[key] = walk(node[key]);
    return out;
  };
  try {
    return JSON.stringify(walk(value));
  } catch {
    return null;
  }
}

/**
 * Canonical fingerprint of a call's arguments given as TEXT: parses, sorts
 * keys, re-serializes; a string that does not parse (a truncated stream) falls
 * back to whitespace-stripping, which is still stricter than nothing. Returns
 * null when there is nothing to fingerprint (empty arguments).
 */
export function canonicalArgsText(text) {
  const source = typeof text === "string" ? text : "";
  if (source.trim().length === 0) return null;
  try {
    return canonicalJson(JSON.parse(source));
  } catch {
    return `raw:${source.replace(/\s+/g, "")}`;
  }
}

/** Lowercase-without-separators form: `TodoWrite` and `todo_write` collide. */
const normalizeToolName = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, "");

function levenshtein(a, b, cap) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let prevDiag = prev[0];
    let rowStart = i;
    prev[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const old = prev[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, rowStart + 1, prevDiag + cost);
      prevDiag = old;
      rowStart = prev[j];
      rowMin = Math.min(rowMin, prev[j]);
    }
    if (rowMin > cap) return cap + 1;
  }
  return Math.min(prev[b.length], cap + 1);
}

/**
 * Is this string shaped like a tool name at all?
 *
 * A model that mis-reads the marker protocol can leak its own prose into the
 * name slot — observed in session-ecfe4726 (turn 6 step 7) as
 * ```bash`...`</longcat_arg_value>`，这是错误的…``` — and the structured path
 * happily hands that to the host, which answers "auto-review: the pending
 * native tool schema is missing or ambiguous" and burns a turn. Nothing the
 * host offers is ever anything but `[A-Za-z0-9_.:$-]` (MCP names included),
 * so anything else is parse noise, not a call: drop it before it can become
 * one. Length > 64 covers the same leak without whitespace (a name is a
 * token, never a sentence).
 */
const TOOL_NAME_SHAPE = /^[A-Za-z0-9_.:$-]{1,64}$/;

export function isPlausibleToolName(raw) {
  return typeof raw === "string" && TOOL_NAME_SHAPE.test(raw);
}

/**
 * Protocol residue in prose. The gate swallows well-formed (and near-miss)
 * markers, but any shape it does not pair still lands in the assistant text and
 * then keeps being replayed to the model by the backend's own history — the
 * measured self-reinforcing loop: one stray `<<<catpaw_tool_call>>` becomes a
 * few-shot example, the next attempt copies it, fails again, and an occasional
 * slip turns chronic. Two consumers:
 *
 * - {@link scrubProtocolResidue} removes the fragments from what we render
 *   (history that predates this guard), and
 * - {@link countProtocolResidue} lets the adapter quarantine the CLI session
 *   when a response carried them, so the backend's copy dies with it.
 */
const OPEN_TOKEN = "<{3}catpaw_tool_call>{0,3}";
const CLOSE_TOKEN = "<{3}end_catpaw_tool_call>{0,3}";
const PAIRED_BLOCK_RE = /<{3}catpaw_tool_call>{1,3}[\s\S]*?<{3}end_catpaw_tool_call>{1,3}/g;
export const PROTOCOL_RESIDUE_RE = new RegExp(
  `${OPEN_TOKEN}[\\s\\S]*?${CLOSE_TOKEN}|${OPEN_TOKEN}|${CLOSE_TOKEN}`,
  "g",
);

/** Remove every protocol fragment (paired or not); returns the cleaned text. */
export function scrubProtocolResidue(text) {
  if (typeof text !== "string" || !text.includes("catpaw_tool_call")) return text;
  return text.replace(PROTOCOL_RESIDUE_RE, "");
}

/**
 * Count fragments that have NO partner. A complete `open…close` block is a
 * normal tool call and appears in the CLI's stored history by design; only an
 * unpaired open, an unpaired close or a bare `catpaw_tool_call>>>` teaches the
 * model a shape that cannot work — which is why those are the ones worth
 * quarantining a conversation over.
 */
export function countProtocolResidue(text) {
  if (typeof text !== "string" || !text.includes("catpaw_tool_call")) return 0;
  const unpaired = String(text).replace(PAIRED_BLOCK_RE, "");
  return (unpaired.match(new RegExp(`${OPEN_TOKEN}|${CLOSE_TOKEN}`, "g"))?.length ?? 0);
}

/**
 * Resolve one parsed call name against the tools the host offers this turn:
 * exact → curated alias table → fuzzy (separator/case-insensitive match, then
 * Levenshtein ≤ 2). A fuzzy hit must be the UNIQUE closest name, otherwise the
 * original is kept and the host's own "no such tool" answer stays in charge.
 * `onResolve` (optional) fires only when something actually changed.
 * `extraAliases` (optional Map) holds user-configured pairs that take
 * precedence over the built-in table for the same key; the same "target must
 * exist this turn" gate applies to their remaps as to the built-in ones.
 */
export function resolveToolName(raw, aliases = new Map(), onResolve, extraAliases) {
  const base = unaliasTool(String(raw ?? ""));
  const available = [...new Set(aliases.values())];
  // A dsh_-aliased or already-exact name needs no notice: only a remap that
  // rescued a wrong name counts for the doctor's `工具名归一 ×N`.
  if (available.length === 0 || available.includes(base)) return base;
  // User pairs (`toolNameAliases` config) win over the built-in table for the
  // same key; when the user target is absent this turn, fall back to the
  // built-in entry — which may itself be a multi-target list.
  const key = base.toLowerCase();
  // A multi-target value (string[] — the bash/pwsh platform split) reduces to
  // the FIRST target the host offers this turn, for user pairs as well as
  // built-in ones (the shipped config normalises user pairs to strings, so a
  // programmatic array value is defence, not a live path). With no target
  // offered the entry is a no-op and the fuzzy pass below stays in charge.
  const pickTarget = (value) =>
    Array.isArray(value) ? value.find((target) => available.includes(target)) : value;
  let aliased = pickTarget(extraAliases && extraAliases.size > 0 ? extraAliases.get(key) : undefined);
  if (aliased === undefined || !available.includes(aliased)) {
    aliased = pickTarget(TOOL_NAME_ALIASES.get(key));
  }
  if (aliased && available.includes(aliased)) {
    onResolve?.(base, aliased);
    return aliased;
  }
  const wanted = normalizeToolName(base);
  let fuzzy = available.find((name) => normalizeToolName(name) === wanted);
  if (!fuzzy) {
    let best = null;
    for (const name of available) {
      const distance = levenshtein(wanted, normalizeToolName(name), 2);
      if (distance <= 2 && (best === null || distance < best.distance)) best = { name, distance };
    }
    // `best.distance === 0` was already caught by the normalized pass above.
    if (best && best.distance >= 1) {
      const ties = available.filter((name) => levenshtein(wanted, normalizeToolName(name), 2) === best.distance);
      if (ties.length === 1) fuzzy = ties[0];
    }
  }
  if (fuzzy) {
    onResolve?.(base, fuzzy);
    return fuzzy;
  }
  return base;
}

/**
 * Per-turn name-resolver context for the structured native path. The
 * adapter's `emitNativeCallDelta` resolves a tool name on EVERY frame of a
 * call — and a tail frame carries no `toolName` at all, so the resolver runs
 * against `""` — and the standalone `resolveToolName` above rebuilds
 * `[...new Set(aliases.values())]` and re-normalizes every candidate on each
 * call: measured ~35µs per unresolved name on a 66-tool table, ~10ms over a
 * 300-frame argument stream. The resolver precomputes the shared tables once
 * per turn:
 *
 *   available            — the deduped host tool names offered this turn
 *   norms                — each available name's normalizeToolName form
 *   extraAliasesPresent  — the hoisted `extraAliases?.size > 0`
 *   emptyInert           — true when NO available name normalizes to ≤ 2
 *                          chars, which is exactly the condition under which
 *                          an empty base can hit in no layer: the alias table
 *                          has no `""` key and `levenshtein("", x) = |x|`, so
 *                          only a normalized name of length ≤ 2 is reachable.
 *
 * `resolve(rawName)` matches the standalone `resolveToolName` layer for layer
 * — exact → user pairs (first; a multi-target value reduces to the FIRST
 * target offered this turn) → built-in table → fuzzy (separator/case-
 * insensitive match, then Levenshtein ≤ 2, unique only) — with two deltas:
 * it reuses the precomputed tables, and it caches RESOLUTIONS in a per-
 * resolver memo keyed by the lowered base name. The memo caches the result,
 * never the side effect: a call whose result differs from its input (a
 * remap) still fires `onResolve(base, result)` on EVERY call, so the
 * doctor's `工具名归一 ×N` per-call count is unchanged by the cache.
 * `emptyInert === true` lets the caller skip `resolve("")` on tail frames
 * outright; `emptyInert === false` keeps the standalone version's behavior
 * byte-for-byte, including the dormant empty-name fuzzy edge (an empty base
 * can hit a 1–2-char tool name — that is deliberately preserved, not fixed).
 *
 * The standalone `resolveToolName` is deliberately untouched: the four
 * parsers and the pinned tests read its exact behavior.
 *
 * Hot-path usage:
 *   const resolver = makeNameResolver(aliases, extraAliases, onNameRemap);
 *   // one tail frame:
 *   const name = resolver.emptyInert ? "" : resolver.resolve("");
 */
export function makeNameResolver(aliases = new Map(), extraAliases, onResolve) {
  const available = [...new Set(aliases.values())];
  const norms = available.map((name) => normalizeToolName(name));
  const extraAliasesPresent = Boolean(extraAliases && extraAliases.size > 0);
  const emptyInert = norms.every((norm) => norm.length > 2);
  const memo = new Map();
  // A multi-target value (string[] — the bash/pwsh platform split) reduces to
  // the FIRST target the host offers this turn. It depends only on the
  // per-turn `available` list, so it is hoisted here rather than per call.
  const pickTarget = (value) =>
    Array.isArray(value) ? value.find((target) => available.includes(target)) : value;
  const resolve = (rawName) => {
    const base = unaliasTool(String(rawName ?? ""));
    // An empty table resolves every input to the bare base with no notice.
    // Bypass the memo here: its lowered key would collapse case-variants of
    // the input, which only matters when there is nothing to resolve against.
    if (available.length === 0) return base;
    if (base === "" && emptyInert) return "";
    const key = base.toLowerCase();
    const cached = memo.get(key);
    if (cached !== undefined) {
      // Cache the result, not the side effect: the standalone version fires
      // `onResolve` exactly when it remaps (result ≠ input), so a cached
      // remap must be noticed on every call.
      if (cached !== base) onResolve?.(base, cached);
      return cached;
    }
    let result;
    if (available.includes(base)) {
      // Layer one: an offered name needs no notice.
      result = base;
    } else {
      // Layer two: user pairs (`toolNameAliases` config) win over the
      // built-in table for the same key; when the user target is absent this
      // turn the built-in entry — which may itself be a multi-target list —
      // is consulted.
      let aliased = pickTarget(extraAliasesPresent ? extraAliases.get(key) : undefined);
      if (aliased === undefined || !available.includes(aliased)) {
        aliased = pickTarget(TOOL_NAME_ALIASES.get(key));
      }
      if (aliased && available.includes(aliased)) {
        result = aliased;
      } else {
        // Layer three: separator/case-insensitive match, then Levenshtein ≤ 2
        // with a UNIQUE closest name; everything else keeps the original so
        // the host's own "no such tool" stays in charge.
        const wanted = normalizeToolName(base);
        let fuzzy = available.find((name, i) => norms[i] === wanted);
        if (!fuzzy) {
          let best = null;
          for (let i = 0; i < norms.length; i += 1) {
            const distance = levenshtein(wanted, norms[i], 2);
            if (distance <= 2 && (best === null || distance < best.distance)) best = { i, distance };
          }
          // `best.distance === 0` was already caught by the normalized pass.
          if (best && best.distance >= 1) {
            const ties = [];
            for (let i = 0; i < norms.length; i += 1) {
              if (levenshtein(wanted, norms[i], 2) === best.distance) ties.push(available[i]);
            }
            if (ties.length === 1) fuzzy = ties[0];
          }
        }
        result = fuzzy || base;
      }
    }
    memo.set(key, result);
    if (result !== base) onResolve?.(base, result);
    return result;
  };
  return { resolve, emptyInert };
}

/**
 * LongCat writes its own tool-call XML when it has no native tool to call:
 *
 *   <longcat_tool_call>bash
 *   <longcat_arg_key>command</longcat_arg_key>
 *   <longcat_arg_value>ls -la</longcat_arg_value>
 *   </longcat_tool_call>
 *
 * One message can carry several blocks. Parsed rather than shown to the user.
 */
export function parseLongcatCalls(text, aliases = new Map(), onResolve, extraAliases) {
  const calls = [];
  const blocks = String(text ?? "").match(/<longcat_tool_call>([\s\S]*?)<\/longcat_tool_call>/g) ?? [];
  for (const block of blocks) {
    const inner = block.slice(LONGCAT_OPEN.length, block.length - LONGCAT_CLOSE.length);
    const named = inner.match(/<longcat_tool_name>([\s\S]*?)<\/longcat_tool_name>/);
    let name = (named ? named[1] : (inner.match(/^\s*([A-Za-z0-9_.:$-]+)/)?.[1] ?? "")).trim();
    if (name.length === 0) continue;
    const args = {};
    const pairs = inner.matchAll(
      /<longcat_arg_key>([\s\S]*?)<\/longcat_arg_key>\s*<longcat_arg_value>([\s\S]*?)<\/longcat_arg_value>/g,
    );
    for (const pair of pairs) args[pair[1].trim()] = pair[2].trim();
    name = resolveToolName(name, aliases, onResolve, extraAliases);
    calls.push({ name, arguments: args });
  }
  return calls;
}

/**
 * DeepSeek writes its own markup when it has no native tool to call:
 *
 *   <｜｜DSML｜｜ calls>
 *   <｜｜DSML｜｜ invoke name="dsh_bash">
 *   <｜｜DSML｜｜ parameter name="command" string="true">cat /tmp/x</｜｜DSML｜｜ parameter>
 *   </｜｜DSML｜｜ invoke>
 *   </｜｜DSML｜｜ calls>
 *
 * The full-width bars are part of the tag, not decoration.
 */
const DSML_OPEN_INVOKE = "<\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke ";
const DSML_CLOSE_INVOKE = "</\uFF5C\uFF5CDSML\uFF5C\uFF5C invoke>";
const DSML_OPEN_PARAM = "<\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter ";
const DSML_CLOSE_PARAM = "</\uFF5C\uFF5CDSML\uFF5C\uFF5C parameter>";

export function parseDsmlCalls(text, aliases = new Map(), onResolve, extraAliases) {
  const source = String(text ?? "");
  const calls = [];
  let from = 0;
  for (;;) {
    const start = source.indexOf(DSML_OPEN_INVOKE, from);
    if (start < 0) break;
    const end = source.indexOf(DSML_CLOSE_INVOKE, start);
    if (end < 0) break;
    const block = source.slice(start, end);
    from = end + DSML_CLOSE_INVOKE.length;
    let name = (block.match(/name\s*=\s*["']([^"']+)["']/)?.[1] ?? "").trim();
    if (name.length === 0) continue;
    name = resolveToolName(name, aliases, onResolve, extraAliases);
    const args = {};
    let pFrom = 0;
    for (;;) {
      const pStart = block.indexOf(DSML_OPEN_PARAM, pFrom);
      if (pStart < 0) break;
      const pEnd = block.indexOf(DSML_CLOSE_PARAM, pStart);
      if (pEnd < 0) break;
      const head = block.slice(pStart, block.indexOf(">", pStart) + 1);
      const key = head.match(/name\s*=\s*["']([^"']+)["']/)?.[1] ?? "";
      const value = block.slice(block.indexOf(">", pStart) + 1, pEnd);
      if (key) args[key.trim()] = value.trim();
      pFrom = pEnd + DSML_CLOSE_PARAM.length;
    }
    calls.push({ name, arguments: args });
  }
  return calls;
}

/**
 * Calls written in the old transcript rendering, e.g.
 *
 *   [tool call: dsh_read {"file_path":"/tmp/a.js"}]
 *
 * Sessions that started before the rendering fix still carry this shape, and a
 * model can repeat it from muscle memory, so it is understood rather than
 * displayed. The body is scanned with brace/quote awareness because the closing
 * bracket also appears inside JSON arguments.
 */
export function parseBracketCalls(text, aliases = new Map(), onResolve, extraAliases) {
  const source = String(text ?? "");
  const calls = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(BRACKET_OPEN, from);
    if (at < 0) break;
    let i = at + BRACKET_OPEN.length;
    while (i < source.length && /\s/.test(source[i])) i += 1;
    const nameStart = i;
    while (i < source.length && !/[\s{]/.test(source[i])) i += 1;
    let name = source.slice(nameStart, i);
    // A model can wrap the name in double quotes (`[tool call: "dsh_read" …]`):
    // strip the pair; when the inner text carries backslashes, re-parse the RAW
    // capture through JSON to restore escaped characters (a failed parse falls
    // back to the bare inner text).
    if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
      const inner = name.slice(1, -1);
      if (inner.includes("\\")) {
        try {
          name = JSON.parse(name);
        } catch {
          name = inner;
        }
      } else {
        name = inner;
      }
    }
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (!name || source[i] !== "{") {
      from = Math.max(i, at + BRACKET_OPEN.length);
      continue;
    }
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
    try {
      const args = JSON.parse(source.slice(i, end));
      let real = name;
      real = resolveToolName(real, aliases, onResolve, extraAliases);
      calls.push({ name: real, arguments: args });
    } catch {
      // intentional: malformed call payload; drop this fragment only
      // not a call after all: leave it to be shown as the text it is
    }
    from = end;
  }
  return calls;
}

/**
 * Remove trailing commas (a comma whose next non-whitespace character is a
 * closing `}` / `]`) that would break strict JSON, but ONLY outside string
 * literals. A global `/,(\s*[}\]])/g` would also eat the comma inside a
 * string value — e.g. `{"note":"v,}"}` has a `,` before the `}` INSIDE the
 * string — corrupting the arguments the host is about to execute. The walker
 * keeps the same string/escape state as `balancedTopLevel`, so a comma is
 * dropped only when it sits outside any string. A no-op on valid JSON (a
 * comma before a closing token is never legal there) and a safe repair on
 * the JSON5-lite slip the model makes (`{"a":1,}`).
 */
function stripTrailingCommas(json) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < json.length; i += 1) {
    const c = json[i];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === ",") {
      // A comma is trailing when, outside the string, the next
      // non-whitespace character is a closing token.
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) j += 1;
      if (j < json.length && (json[j] === "}" || json[j] === "]")) continue;
    }
    out += c;
  }
  return out;
}

/**
 * The first balanced top-level array/object in `body` — its characters up to
 * the closing token that returns nesting depth to zero, strings respected.
 * "" when nothing ever balances. This is what makes `...}] }]` survivable:
 * the extras after the first balanced close are simply outside the slice.
 */
function balancedTopLevel(body) {
  if (body[0] !== "[" && body[0] !== "{") return "";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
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
      if (depth === 0) return body.slice(0, i + 1);
    }
  }
  return "";
}

/**
 * The index of the LAST closing token (`}` / `]`) that is OUTSIDE every
 * string literal, or -1 when none. The truncation repair cuts the payload
 * here: everything before it is the furthest complete prefix worth closer-
 * tail attempts. A plain `lastIndexOf`/`Math.max` would cut at a `]` INSIDE
 * a string value (`{"s":"a]"}` truncates at the `]` in the string, leaving
 * the real structure unclosed and dropping the complete calls before it) —
 * the same string-blindness class as the trailing-comma regex it replaces.
 */
function lastTopLevelClosing(body) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let last = -1;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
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
      last = i;
    }
  }
  return last;
}

export function parseToolCalls(payload, aliases = new Map(), onResolve, extraAliases) {
  let body = String(payload ?? "").trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) body = fence[1].trim();
  const start = body.search(/[[{]/);
  if (start < 0) return [];
  body = body.slice(start);
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
    // Repair path one: the model repeated the closing sequence after the
    // array (an observed `...}] }]` slip) or left prose behind it — the first
    // balanced top-level structure is the real call list, the extras are not.
    const balanced = balancedTopLevel(body);
    if (balanced) {
      try {
        parsed = JSON.parse(balanced);
      } catch {
        // JSON5-lite repair: models write a trailing comma before a closing
        // token (`{"a":1,}`) in the field. String-aware (a comma inside a
        // string value survives), a no-op on valid JSON, and it only touches
        // the balanced slice — it leaves the truncation path below untouched
        // when it fails too.
        try {
          parsed = JSON.parse(stripTrailingCommas(balanced));
        } catch {}
      }
    }
    // Repair path two: a cut-off payload (output limit) — keep the calls that
    // arrived complete instead of dropping the whole block. The cut point is
    // the LAST CLOSING TOKEN OUTSIDE STRINGS (a plain lastIndexOf would cut
    // at a `]`/`}` inside a string value and drop the complete calls before it).
    if (parsed === undefined) {
      const cut = lastTopLevelClosing(body);
      if (cut >= 0) {
        const head = body.slice(0, cut + 1);
        // The as-is head first (the minimal repair wins), then the head with
        // a trailing comma before its closing token stripped: a cut-off tail
        // can carry the JSON5-lite slip too (`[{"name":"a","arguments":{…},]`),
        // and without the strip the complete first call would be lost.
        const heads = [head, stripTrailingCommas(head)];
        let ok = false;
        for (const h of heads) {
          if (ok) break;
          for (const tail of ["", "]", "}]", "}"]) {
            try {
              parsed = JSON.parse(h + tail);
              ok = true;
              break;
            } catch {
              // intentional: this tail did not complete the JSON; try the next
            }
          }
        }
      }
    }
    if (parsed === undefined) return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const calls = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    // OpenAI-style call shape: `name`/`arguments` nested under a `function`
    // object. Consulted only when the item carries no top-level name key
    // (ALL FOUR of them), so every previously-understood shape keeps reading
    // straight off `item` byte-for-byte. The gate side no longer has the old
    // `salvageNamelessArgs` helper: since the 1.10.0 gate rewrite, the raw
    // object verdict (`rawObjectCallVerdict` / `RawVerdictState` top-level
    // key tracking in stream-text.mjs, keyed off `RAW_CALL_KEYS`) decides a
    // raw-JSON candidate, and an object-shaped bare JSON whose first element
    // has no top-level name key is released as prose (not-call) — reading a
    // function-wrapped call's name here is a settled parser-side design
    // decision, not a gate rescue path.
    const src =
      item.name === undefined &&
      item.tool === undefined &&
      item.toolName === undefined &&
      item.tool_name === undefined &&
      item.function !== null &&
      typeof item.function === "object"
        ? item.function
        : item;
    // `tool_name` is the last name-key prior (OpenAI chat-completion style);
    // it is only consulted when every earlier key is undefined, so every
    // previously-understood shape keeps reading byte-for-byte. The gate side
    // (`RAW_CALL_KEYS`) picks it up in the same batch.
    let name = src.name ?? src.tool ?? src.toolName ?? src.tool_name;
    if (typeof name !== "string" || name.length === 0) continue;
    // A name slot holding prose (a leaked marker block, a sentence) is parse
    // noise: executing it only ever yields the host's "schema missing" answer.
    if (!isPlausibleToolName(name)) continue;
    // Keep the name the model WROTE: a remap must move the arguments onto the
    // resolved tool's field names (root cause 3), and that decision needs both
    // sides. The resolved name alone cannot tell whether a rename happened.
    const writtenName = name;
    name = resolveToolName(name, aliases, onResolve, extraAliases);
    // `input` is the args container some OpenAI/agent-style priors use; the
    // raw-call verdict (`RAW_CALL_ARGS_KEYS`) confirms it, so a call written
    // `{"name":…,"input":{…}}` must not execute with `{}` (which would just
    // make the host reject it and the model rewrite the call). `params` is
    // the last container the parse side understands; the gate side
    // (`RAW_CALL_ARGS_KEYS` in stream-text.mjs) adds it in the same batch —
    // until then a first element carrying ONLY `params` is released as prose,
    // which is safe (a dropped call is never a wrong execution).
    let args = src.arguments ?? src.args ?? src.parameters ?? src.input ?? src.params ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    const shaped = args && typeof args === "object" ? args : {};
    // Root cause 3: a renamed call keeps its ORIGINAL argument names unless
    // they are moved too — the tool is found and the host still rejects it.
    calls.push({ name, arguments: remapArgumentsForAlias(name, shaped, writtenName) });
  }
  return calls;
}

/**
 * A stable identity for one parsed call, used so a call shown live while the
 * marker block is still streaming is not re-emitted when the stream ends and
 * the authoritative body is parsed a second time. Both passes parse the same
 * object text through `parseToolCalls`, so a call the live pass revealed has
 * the same signature the end pass computes.
 */
export function callSig(call) {
  // Root cause 1: the arguments are fingerprinted with SORTED keys. Two live
  // passes parse the same body, but a model can respell the same call with a
  // different key order between the live reveal and the end pass — the plain
  // stringify called those different signatures and the call was emitted
  // twice. Sorted keys make the signature key-order-independent; a value that
  // cannot be serialized falls back to the plain stringify (never throws).
  const args = call?.arguments ?? {};
  const canonical = canonicalJson(args);
  return `${call?.name ?? ""}\u0000${canonical !== null ? canonical : JSON.stringify(args)}`;
}

/**
 * Salvage the arguments of a native tool call that was cut off at the output
 * limit: the CLI's `model_end.toolParams` (or the last chunk's) is a JSON string
 * the host would reject as-is, but the key:values that DID complete are usable.
 *
 * Returns a JSON string whose `JSON.parse` succeeds, or `null` when nothing
 * complete survived. Two guarantees keep this conservative:
 *   - a string that already parses is returned unchanged (the common, valid case
 *     short-circuits, so the pinned native-call flow is byte-identical);
 *   - nothing is ever invented: the repair only CLOSERs a prefix the model
 *     already wrote, and a no-arg / unparseable result yields `null`, never a
 *     fabricated `arguments` object.
 */
export function repairTruncatedJsonArgs(broken) {
  const source = String(broken ?? "").trim();
  if (source.length === 0) return null;
  try {
    JSON.parse(source);
    return source; // already valid — nothing to repair
  } catch {
    // intentional: not valid JSON yet, so the repair pass below runs
  }
  if (source[0] !== "{") return null; // an arguments value is a JSON object
  const stack = [];
  let inString = false;
  let escaped = false;
  const cuts = []; // { pos, close } — pos just past a completed value, close = the containers open at pos
  const closeNow = () => {
    let s = "";
    for (let d = stack.length - 1; d >= 0; d -= 1) s += stack[d] === "{" ? "}" : "]";
    return s;
  };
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
        cuts.push({ pos: i + 1, close: closeNow() });
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === "{" || c === "[") {
      stack.push(c);
      continue;
    }
    if (c === "}" || c === "]") {
      stack.pop();
      cuts.push({ pos: i + 1, close: closeNow() });
      continue;
    }
    if (c === "," || /\s/.test(c)) {
      cuts.push({ pos: i, close: closeNow() });
      continue;
    }
  }
  cuts.push({ pos: source.length, close: closeNow() }); // a value may complete exactly at EOF
  // Longest salvageable prefix first: strip a trailing comma, close the still-open
  // containers (as they stood at that cut point), and keep the first that parses.
  for (let k = cuts.length - 1; k >= 0; k -= 1) {
    const head = source.slice(0, cuts[k].pos).replace(/,\s*$/, "");
    if (head.length === 0) continue;
    const candidate = head + cuts[k].close;
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length > 0) return candidate;
    } catch {
      // intentional: this cut is still invalid JSON; try the next cut
    }
  }
  return null;
}

/** The closing marker of the catpaw text protocol (mirrors stream-text.mjs). */
const ORPHAN_CLOSE = "<<<end_catpaw_tool_call>>>";

/**
 * The start index of the balanced top-level JSON structure that ends exactly
 * at `end` (only whitespace between it and `end`), or -1.
 *
 * Scanned forwards from `limit` because a backwards scan cannot tell a quote
 * inside a string value from a structural one: `["a]b"]` read backwards would
 * "balance" at the `]` inside the string. A forward pass with string state
 * records the last structure that closed at depth zero, then the adjacency
 * check (`/^\s*$/`) is what makes it the structure *before the marker*
 * rather than any earlier one in the same prose.
 */
function adjacentJsonStart(source, limit, end) {
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  let last = null; // { start, end } of the last depth-zero structure
  for (let i = limit; i < end; i += 1) {
    const c = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === "[" || c === "{") {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) last = { start, end: i + 1 };
      if (depth <= 0) {
        depth = 0;
        start = -1;
      }
      continue;
    }
  }
  if (!last) return null;
  // Adjacent = only whitespace and code-fence backticks between the structure
  // and the marker. Models often wrap the call in a ```json fence before
  // writing the closing marker; treating that fence as prose would push a
  // perfectly recoverable call back into the silent-drop path.
  // Returns the span so the caller can keep the trailing fence in the prose
  // segment: the JSON handed to the parser must be the structure alone.
  return /^[\s`]*$/.test(source.slice(last.end, end)) ? last : null;
}

/**
 * Orphan-marker salvage: the model sometimes writes the call as JSON followed
 * by ONLY the closing marker (`[{…}]<<<end_catpaw_tool_call>>>`), omitting
 * `<<<catpaw_tool_call>>>`. The marker gate opens blocks on the OPENING marker,
 * so such a block never becomes a block at all: its calls were dropped and the
 * raw text printed as prose — the exact "the call silently vanished" shape
 * seen in session-ecfe4726.
 *
 * This splits such text into ordered segments:
 *
 * - `{ kind: "json", content }`: the balanced structure that sat immediately
 *   before a closing marker. The caller parses it with the normal call
 *   semantics — a segment that names no tool is prose the model was showing,
 *   and the caller decides what to do with it.
 * - `{ kind: "text", content }`: everything else, marker-free.
 *
 * Only a structure ADJACENT to the marker is taken: prose ending in an
 * unrelated `]` two paragraphs earlier stays prose.
 */
export function splitOrphanCloseBlocks(text) {
  const source = String(text ?? "");
  const parts = [];
  let cursor = 0;
  let found = false;
  for (;;) {
    const at = source.indexOf(ORPHAN_CLOSE, cursor);
    if (at < 0) break;
    const span = adjacentJsonStart(source, cursor, at);
    if (!span) {
      cursor = at + ORPHAN_CLOSE.length;
      continue;
    }
    if (span.start > cursor) parts.push({ kind: "text", content: source.slice(cursor, span.start) });
    parts.push({ kind: "json", content: source.slice(span.start, span.end) });
    // A closing fence (or stray whitespace) between the structure and the
    // marker stays prose: it belongs to the model's formatting, not the call.
    if (span.end < at) parts.push({ kind: "text", content: source.slice(span.end, at) });
    found = true;
    cursor = at + ORPHAN_CLOSE.length;
  }
  if (!found) return [{ kind: "text", content: source }];
  if (cursor < source.length) parts.push({ kind: "text", content: source.slice(cursor) });
  return parts;
}
