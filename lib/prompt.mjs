import { TOOL_CALL_CLOSE, TOOL_CALL_OPEN } from "../stream-text.mjs";
import { CONTINUATION_NOTE, sha256 } from "./conversation.mjs";
import { TOOL_ALIAS_PREFIX, aliasTool, safeAlias, TOOL_NAME_ALIASES, scrubProtocolResidue } from "./tool-protocol.mjs";

export function clipText(text, max) {
  if (typeof text !== "string") return "";
  if (max <= 0 || text.length <= max) return text;
  // Keep both ends: a file listing or a diff loses its point when only the head
  // survives, and the tail is usually where the answer is.
  const tail = Math.min(800, Math.floor(max * 0.3));
  const note = (dropped) => `\n…（中间省略 ${dropped} 字符，原文 ${text.length} 字符）…\n`;
  const head = Math.max(0, max - tail - note(text.length).length);
  return text.slice(0, head) + note(text.length - head - tail) + text.slice(-tail);
}

/**
 * Compact one JSON Schema into `name:type[...]` pairs so 100+ tools fit — and
 * keep the NESTED shapes in: arrays carry their item schema and objects carry
 * their own properties. That is what a `todo_write`-shaped tool (`todos:
 * array<{content, status}>`) cannot afford to lose: the flat view
 * `{todos:array}` left the item shape to the model's training priors, which is
 * how observed calls invented `subject`/`activeForm`/`text` items that the
 * host rejected. Depth is capped so a pathological schema stays one line.
 */
export function compactSchema(schema) {
  // A parameter map with no declared shape at all (`{}`, or a bare object node)
  // is the host's way of saying "this tool takes no arguments". Rendering that
  // as `any` invited the model to invent keys the host then rejects, so say it
  // literally: the argument object has to be `{}`.
  if (schema === undefined || schema === null) return "{}";
  if (typeof schema !== "object") return "any";
  if (
    !schema.type
    && !schema.properties
    && !schema.oneOf
    && !schema.anyOf
    && !schema.items
    && !schema.enum
  ) {
    return "{}";
  }
  return renderSchemaNode(schema, 0);
}

/** Type-only rendering used once the depth cap is reached. */
function bareTypeOf(node) {
  if (!node || typeof node !== "object") return "any";
  if (Array.isArray(node.type)) {
    const parts = node.type.map(String);
    return parts.length > 0 ? parts.join("|") : "any";
  }
  if (typeof node.type === "string") return node.type;
  const branches = Array.isArray(node.oneOf) ? node.oneOf : (Array.isArray(node.anyOf) ? node.anyOf : null);
  if (branches) {
    const parts = [];
    for (const branch of branches) {
      const bare = bareTypeOf(branch);
      if (!parts.includes(bare)) parts.push(bare);
    }
    return parts.length > 0 ? parts.join("|") : "any";
  }
  if (Array.isArray(node.enum)) return `enum[${node.enum.slice(0, 6).map(String).join("|")}]`;
  return "any";
}

function renderSchemaNode(node, depth) {
  if (!node || typeof node !== "object") return "any";
  const type = node.type;
  // `type: ['string','null']` is the JSON-Schema spelling of a nullable slot;
  // keep both halves rather than rendering the raw array as "string,null".
  if (Array.isArray(type)) return bareTypeOf(node);
  // The host wraps nullable parameters in `oneOf: [{...}, {type:'null'}]`
  // (str_replace_editor's file_text / view_range, ...). The old bare `oneof`
  // token told the model nothing at all: it could not even tell whether the
  // value was a string, an array or a number. Render the branches instead.
  if (Array.isArray(node.oneOf) || Array.isArray(node.anyOf)) {
    const branches = Array.isArray(node.oneOf) ? node.oneOf : node.anyOf;
    const parts = [];
    for (const branch of branches) {
      const rendered = depth < 4 ? renderSchemaNode(branch, depth) : bareTypeOf(branch);
      if (rendered && !parts.includes(rendered)) parts.push(rendered);
    }
    return parts.length > 0 ? parts.join("|") : "any";
  }
  // A single allowed value (`const`) is the narrowest contract the host can
  // express, so it must survive: `string` alone lets the model write anything.
  const literal = node.const;
  if (type === "string" || type === "number" || type === "integer" || type === "boolean") {
    if (typeof literal === "string" || typeof literal === "number" || typeof literal === "boolean") {
      return `${type}=${literal}`;
    }
    const values = Array.isArray(node.enum) ? `[${node.enum.slice(0, 6).map(String).join("|")}]` : "";
    return `${type}${values}`;
  }
  if (type === "object" || node.properties) {
    const properties = node.properties ?? {};
    if (node.properties === undefined) {
      // An open object with unknown keys (dsh workflow's `args`): `{}` would
      // read as "must be empty", so name the container instead.
      return node.additionalProperties === false ? "{}" : "object";
    }
    if (Object.keys(properties).length === 0) {
      // An explicitly empty property map is the host saying "no arguments".
      return "{}";
    }
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const parts = [];
    for (const [key, value] of Object.entries(properties)) {
      const child = depth < 3 ? renderSchemaNode(value, depth + 1) : bareTypeOf(value);
      const optional = required.has(key) ? "" : "?";
      parts.push(`${key}${optional}:${child}`);
    }
    // † marks a strict object (additionalProperties: false): the host rejects
    // any property that is not listed, so the model must not invent keys.
    const strict = node.additionalProperties === false ? "†" : "";
    return `{${parts.join(",")}}${strict}`;
  }
  if (type === "array" || node.items) {
    const item = node.items && depth < 3 ? renderSchemaNode(node.items, depth + 1) : "";
    return item ? `array<${item}>` : "array";
  }
  if (Array.isArray(node.enum)) return `enum[${node.enum.slice(0, 6).map(String).join("|")}]`;
  // The host's author-side DSL projects `type: 'json'` to a free-form node.
  if (type === "json") return "any";
  if (type) return String(type);
  return "any";
}

/**
 * Render the tool catalogue and the call protocol the model must follow.
 *
 * `maxChars` (root cause 2) makes the catalogue fit by WHOLE TOOLS instead of
 * slicing the text: a raw `clipText` of this section cut a tool's `参数:` line
 * mid-schema (the model then saw `参数: {path:string,content` and invented the
 * rest) and dropped the `</tools>` closer, so the protocol it must obey was
 * gone exactly when the catalogue was large. The header, the closing tag, and
 * every tool line that appears are now always intact; the tools that did not
 * fit are COUNTED and named as unavailable, so the model prefers what it can
 * see instead of guessing at a half-printed schema.
 */
export function renderToolSection(tools, maxChars = Number.POSITIVE_INFINITY) {
  // Shell tools own the worked example: they are what the model reaches for
  // first, and their argument shapes differ — the host's `pwsh` schema makes
  // `description` REQUIRED, so a bare `{"command":"dir"}` example would be an
  // INVALID_ARGS if copied verbatim.
  const shell =
    tools.find((tool) => tool?.name === "bash") ?? tools.find((tool) => tool?.name === "pwsh");
  let exampleName;
  let exampleArgs;
  let exampleLine;
  if (shell?.name === "bash") {
    exampleName = aliasTool("bash");
    exampleArgs = '{"command":"ls"}';
    exampleLine = "示例（要执行 ls 时，输出且只输出这一块）：";
  } else if (shell) {
    exampleName = aliasTool(shell.name);
    exampleArgs = '{"description":"List files","command":"dir"}';
    exampleLine = "示例（要执行 ls 时，输出且只输出这一块）：";
  } else {
    // No shell: example a tool with NO required arguments so the arguments
    // object stays copyable as `{}`, falling back to the first tool.
    const generic =
      tools.find(
        (tool) =>
          tool && typeof tool.name === "string" && (tool.parameters?.required?.length ?? 0) === 0,
      ) ?? tools.find((tool) => tool && typeof tool.name === "string");
    exampleName = generic?.name ? aliasTool(generic.name) : "?";
    exampleArgs = "{}";
    exampleLine = "示例（调用该工具时，输出且只输出这一块）：";
  }
  // The guidance examples are assembled from THIS turn's table: naming a tool
  // the host did not offer teaches the model to call something that will fail.
  // 原生（XML/function-call）通道的示例参数行；与标记块示例同源。
  const nativeParameterLines = (() => {
    try {
      const parsed = JSON.parse(exampleArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return Object.entries(parsed).map(([key, value]) => `  <parameter name="${key}">${String(value)}</parameter>`);
      }
    } catch (error) {
      void error; // 形状异常时省略参数行
    }
    return [];
  })();

  const has = (n) => tools.some((tool) => tool?.name === n);
  const examples = [
    has("bash") ? "需要执行命令就写 dsh_bash" : "",
    has("pwsh") ? "需要执行命令就写 dsh_pwsh" : "",
    has("read") ? "需要读文件就写 dsh_read" : "",
  ].filter(Boolean);
  const guidanceLine =
    "宿主工具在 <tools> 里带 dsh_ 前缀呈现：" +
    (examples.length > 0 ? `${examples.join("，")}。` : "（对照上面列出的名字写）");
  const lines = [
    "<tools>",
    "本会话提供下列工具，由宿主程序负责执行。",
    "",
    "重要：CatPaw 自带的工具（bash / powershell、read_file、write、grep、glob_file_search、"
      + "list_dir、web_fetch 等 23 个，全部被禁用）在本会话中调用只会收到一条拒绝消息、"
      + "浪费一轮，而且不会产生任何效果。能用的只有 <tools> 里列出的宿主工具。",
    guidanceLine,
    // 双协议（2026-12-03 实测五个模型）：只教自定义标记块时，调用语法必然留在
    // 正文里——上游不会把它转成结构化调用，任何写法漂移都会漏成散文并污染后续
    // 回合；而教模型用它自己的原生格式时，上游会转换成结构化 tool_calls，正文
    // 残片为 0。所以原生优先，标记块只作为回退。
    "首选：用你原生的工具调用格式发起调用（function call / `<invoke …><parameter …>` "
      + "之类，以你所用客户端的惯例为准）。它会被直接转成真正的工具调用，正文里不会出现调用语法。",
    "示例（要调用时，输出且只输出这一段）：",
    '```longcat_tool_call',
    `<invoke name="${exampleName}">`,
    ...nativeParameterLines,
    '</invoke>',
    '```',
    "只输出调用本身，前后不要写解释文字；一次可以给多个调用。",
    "仅当你的客户端确实不支持原生调用时才回退到标记块（" + TOOL_CALL_OPEN + " + JSON 数组 + " + TOOL_CALL_CLOSE + "）。"
      + "无论走哪种形式，调用语法都不允许出现在正文里：不要只写开标记不写数组和收尾，"
      + "也不要把 " + TOOL_CALL_OPEN.slice(0, -1) + " 写成少一个 > 的形式。",
    "",
    "arguments 必须严格按各工具列出的 schema 写：属性名只能取 schema 里出现的；array<…> 里是数组元素的形状，要逐层照写。",
    "参数写法：`a|b` 表示二者之一（最常见的是 `string|null`，即该参数可以省略、也可以直接给字符串）；"
      + "`string=值` 表示该参数只能写这个固定值；单独的 `object` 表示键名自由的 JSON 对象；"
      + "某工具的参数写成 `{}` 表示它不接受任何参数，arguments 就写 {}。",
    "不要发明 schema 里没有的属性——宿主对未列出的属性直接报错（带 † 的对象是 strict 的，未列出的属性一定不被接受）。",
    "可用工具（参数名后带 ? 的是可选参数，† 表示该对象不接受未列出的属性）：",
  ];
  // Tools are appended as WHOLE entries (name line + its `参数:` line). The
  // header and the closer are paid for first, so what the section shows is
  // always a well-formed `<tools>` block; the tools that do not fit are
  // counted and declared missing instead of being half-printed.
  const head = lines.join("\n");
  const entries = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string") continue;
    const description = String(tool.description ?? "").replace(/\s+/g, " ").slice(0, 180);
    entries.push([`- ${aliasTool(tool.name)}: ${description}`, `  参数: ${compactSchema(tool.parameters)}`]);
  }
  const CLOSER = "</tools>";
  const budget = maxChars === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Math.max(0, maxChars);
  let used = head.length + 1 + CLOSER.length;
  let omitted = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const cost = entry[0].length + entry[1].length + 2; // two newlines
    if (used + cost > budget) {
      omitted = entries.length - i;
      break;
    }
    used += cost;
    lines.push(entry[0], entry[1]);
  }
  if (omitted > 0) {
    lines.push(
      `（本表因预算只列出 ${entries.length - omitted} 个工具；另有 ${omitted} 个工具未列出，`
        + "它们的参数 schema 无从得知，不要凭猜测调用；同类需求优先用上面已列出的工具。）",
    );
  }
  lines.push(CLOSER);
  return lines.join("\n");
}

export function renderBlocks(content, limits, { scrubProse = true } = {}) {
  const parts = [];
  for (const block of content ?? []) {
    if (!block || typeof block !== "object") continue;
    switch (block.type) {
      case "text":
        // Scrubbed for prose: an unpaired fragment replayed here is a few-shot
        // example. Tool results opt out (`scrubProse:false`) — they can quote
        // these strings legitimately, and the bytes came from a file.
        if (block.text) {
          const raw = scrubProse ? scrubProtocolResidue(block.text) : block.text;
          parts.push(clipText(raw, limits.messageChars));
        }
        break;
      case "reasoning":
        if (block.text) {
          const raw = scrubProse ? scrubProtocolResidue(block.text) : block.text;
          parts.push(`<reasoning>\n${clipText(raw, limits.messageChars)}\n</reasoning>`);
        }
        break;
      case "image":
        parts.push(`[image: ${block.attachment?.name ?? block.attachment?.attachmentId ?? "image"}]`);
        break;
      case "file":
        parts.push(`[file: ${block.attachment?.name ?? "file"}]`);
        break;
      case "tool-call": {
        // `arguments` is a JSON string in this adapter's own blocks, but a
        // history imported from another provider can hold the parsed object;
        // String({}) would render "[object Object]" and lose the call.
        const raw = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
        const args = clipText(raw, Math.min(limits.messageChars, 2000));
        // Render the protocol itself, not a human-readable look-alike. A real
        // session showed the model copying a `[tool call: …]` rendering out of
        // its own history as prose, which executed nothing and stalled the turn.
        // `safeAlias`, not `aliasTool`: history imported from another provider
        // or a replayed CLI conversation can already hold the prefixed name
        // (`dsh_read`) — re-prefixing it would render `dsh_dsh_read`.
        const name = block.name ? safeAlias(String(block.name)) : "?";
        parts.push(`${TOOL_CALL_OPEN}[{"name":"${name}","arguments":${args}}]${TOOL_CALL_CLOSE}`);
        break;
      }
      case "tool-addition":
        // These blocks come from the host's history: `toolName` is either the
        // host's real name or already carries the prefix — `safeAlias` is
        // idempotent, a fresh name gets exactly one `dsh_`.
        parts.push(`[tool available: ${safeAlias(String(block.toolName))}]`);
        break;
      case "tool-removal":
        parts.push(`[tool removed: ${safeAlias(String(block.toolName))}]`);
        break;
      default:
        break;
    }
  }
  return parts.join("\n");
}

export function renderMessage(message, limits, hint = "", tools) {
  if (!message || typeof message !== "object") return "";
  // Tool results keep their bytes verbatim (they can quote the protocol from a
  // file); every other role gets its prose scrubbed.
  const content = renderBlocks(message.content, limits, { scrubProse: message.role !== "tool" });
  if (message.role === "tool") {
    const call = message.toolCallId ? ` call_id="${message.toolCallId}"` : "";
    const error = message.isError ? ' error="true"' : "";
    const clipped = clipText(content, limits.toolResultChars);
    // The actionable note is only worth it when a clip actually dropped bytes:
    // telling the model to re-read the middle of a result that fully fits is
    // just noise. Both the hint and the no-hint shapes inherit the note.
    // Callers that pass the turn's tool table get advice built against what
    // is actually offered; the two-arg form (tests / external) keeps the
    // legacy note byte-for-byte.
    const wasClipped = limits.toolResultChars > 0 && content.length > limits.toolResultChars;
    const note =
      wasClipped ? (tools === undefined ? LEGACY_TRUNCATED_RESULT_NOTE : truncatedResultNote(tools)) : "";
    const body = hint ? `${clipped}${note}\n${hint}` : `${clipped}${note}`;
    return `<tool_result${call}${error}>\n${body}\n</tool_result>`;
  }
  if (!content) return "";
  return `<${message.role}>\n${clipText(content, limits.messageChars)}\n</${message.role}>`;
}

// The host's argument-validation text, observed in the field: `Error: invalid
// arguments: "todos[0].subject" is not a declared property …`. Matching it is
// what decides the hint attaches at all — execution failures (a missing file,
// a flaky fetch) get no schema lecture, they need a different fix.
const ARG_SHAPE_ERROR =
  /invalid arguments|INVALID_ARGS|not a declared property|missing required|must be an object|must be one of|should be one of|not a valid value/i;
const UNKNOWN_TOOL_ERROR = /tool.{0,24}not found|unknown tool|no such tool/i;
// The phrases that name an out-of-enum value: the error says the value, so
// the hint can name the parameter AND the values the schema actually allows.
const ENUM_ERROR = /must be one of|should be one of|not a valid value/i;

/**
 * A concrete correct/wrong pair derived from the tool's own schema, for the
 * `not a declared property` loop where the model invents an array-item key
 * (`todos[0].subject` when the item is `{content, status}`). Appended under the
 * failed result so the model stops re-guessing the item fields.
 */
function inventedKeyPair(tool, text) {
  const properties = tool?.parameters?.properties ?? {};
  // 1) a `root[i].invented` reference in the error text (lenient, not anchored).
  const ref = text.match(/"([\w$]+)\[\d+\]\.([\w$]+)/);
  let root = ref ? ref[1] : "";
  let invented = ref ? ref[2] : "";
  // 2) a bare invented property name, e.g. `"z" is not a declared property`.
  if (!invented) {
    const bare = text.match(/"([\w$]+)"\s*(?:is\s+)?not a declared/i);
    if (bare) invented = bare[1];
  }
  // 3) no reference at all: locate the array-of-objects parameter.
  if (!root) {
    root = Object.keys(properties).find((key) => properties[key]?.items?.properties) ?? "";
  }
  // 4) the real item keys of that array parameter (≤3, like the schema view).
  const itemKeys =
    root && properties[root]?.items?.properties
      ? Object.keys(properties[root].items.properties).slice(0, 3)
      : [];
  if (itemKeys.length === 0) {
    return ` 正确：数组元素只写 schema 列出的属性（${invented || "?"} 不在其中）。`;
  }
  const correct = itemKeys.map((key) => `${key}:"…"`).join(",");
  return ` 正确 ${root}:[{${correct}}]，错误 ${root}:[{"${invented || "?"}":"…"}]（${invented || "?"} 不在该工具的 schema 里）。属性名只取 schema 列出的。`;
}

/**
 * For an out-of-enum error (`"status" must be one of …`), name the failing
 * parameter and the values the schema allows, so the model picks from the
 * list instead of inventing yet another value on the next try.
 */
function enumValueHint(tool, text) {
  if (!ENUM_ERROR.test(text)) return "";
  const properties = tool?.parameters?.properties ?? {};
  // The validator quotes the failing reference: `status`, or a nested one
  // like `todos[0].status`. Keep the whole reference for the line; the
  // schema lookup walks the top-level property (the part before `[`/`.`).
  const ref = text.match(/"([\w$]+(?:\[\d+\](?:\.[\w$]+)*)?)/);
  if (!ref) return "";
  const values = enumOf(properties[ref[1].split(/[\[.]/)[0]]);
  if (!values || values.length === 0) return "";
  return ` 参数 "${ref[1]}" 的取值只能是 [${values.map(String).join(", ")}]（schema 枚举），不要发明取值，从允许值里选。`;
}

/**
 * The `enum` of a property, following array `items` one level: a direct
 * `items.enum`, or an object item whose own properties carry the enum
 * (the `todos[0].status` shape).
 */
function enumOf(node) {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node.enum)) return node.enum;
  if (node.items && typeof node.items === "object") {
    const direct = enumOf(node.items);
    if (direct) return direct;
    for (const child of Object.values(node.items.properties ?? {})) {
      const found = enumOf(child);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * One line under a failed tool result that tells the model HOW to fix it,
 * instead of leaving it to re-guess. An argument-shape error gets the tool's
 * own compact schema (nested shapes included — that is what the model lacked);
 * an unknown tool name gets the list of names that actually exist this turn.
 */
export function toolErrorHint(toolMessage, tools, callIdToName = new Map()) {
  if (!toolMessage || toolMessage.role !== "tool" || !toolMessage.isError) return "";
  const text = renderBlocks(toolMessage.content, { messageChars: 4000, toolResultChars: 4000 });
  const name = toolMessage.toolCallId ? callIdToName.get(String(toolMessage.toolCallId)) : undefined;
  if (UNKNOWN_TOOL_ERROR.test(text)) {
    const names = [...new Set((tools ?? []).map((tool) => aliasTool(String(tool.name))))];
    // Budget the name list: the FULL list whenever it fits; only when it
    // outgrows the 900-char budget fall back to the first-40 + ellipsis.
    // (The current 66-name table joins to ~1200 chars, so it takes the
    // truncation branch; a slimmer classic table fits whole.)
    const shownAll = names.join(", ");
    const overBudget = shownAll.length > 900;
    const shown = overBudget ? names.slice(0, 40).join(", ") : shownAll;
    let hint = `⚠ 工具名修正：本会话没有名为「${name ?? "?"}」的工具。可用工具（带 ${TOOL_ALIAS_PREFIX} 前缀）：${shown}${overBudget ? "…" : ""}。请改用上面列出的名字。`;
    // A wrong name is usually a training-time habit (`read_file`, `shell`, …).
    // Offer the built-in alias pairs whose target the host actually offers
    // THIS turn, deduped BY TARGET (the first table-order `from` per target)
    // and capped at 8, so the eight pairs cover eight different tools instead
    // of six variants of one. When no target exists the line is omitted —
    // pointing at tools that are not there just poisons the next call.
    const hostNames = new Set((tools ?? []).map((tool) => String(tool.name)));
    const firstFromByTarget = new Map();
    for (const [from, targets] of TOOL_NAME_ALIASES) {
      const list = Array.isArray(targets) ? targets : [targets];
      const target = list.find((candidate) => hostNames.has(candidate));
      if (target && !firstFromByTarget.has(target)) firstFromByTarget.set(target, from);
    }
    const pairs = [...firstFromByTarget.entries()]
      .slice(0, 8)
      .map(([target, from]) => `${from}→${aliasTool(target)}`);
    if (pairs.length > 0) hint += ` 若你写的是训练惯用名，常见映射：${pairs.join("、")}。`;
    return hint;
  }
  if (name && ARG_SHAPE_ERROR.test(text)) {
    const tool = (tools ?? []).find((candidate) => String(candidate.name) === name);
    if (!tool) return "";
    // `name` comes off the transcript's call-id table (a history import can
    // hold the prefixed form), so the idempotent `safeAlias` keeps `dsh_read`
    // a single prefix.
    let hint = `⚠ 参数修正：${safeAlias(name)} 的参数 schema 是 ${compactSchema(tool.parameters)}。只写 schema 里列出的属性（† 对象不接受未列出的属性）、补齐未带 ? 的必填项后重试。`;
    // "must be an object" on an array item is the shape the model most often
    // gets wrong: it fills options / items / children with bare strings when
    // the schema says array<{label:string,…}>. A concrete correct/wrong pair
    // is more effective than the schema shape alone.
    if (/must be an object/i.test(text)) {
      hint += ` "must be an object" 说明该位置需要带属性的 JSON 对象，不是纯字符串：正确 options:[{"label":"选项A"},{"label":"选项B"}]，错误 options:["选项A","选项B"]。对照 schema 里 array<{…}> 的形状逐字段补齐。`;
    }
    // An invented array-item key is the `not a declared property` loop: a
    // concrete correct/wrong pair from the schema beats the shape alone.
    if (/not a declared property/i.test(text)) {
      hint += inventedKeyPair(tool, text);
    }
    // An out-of-enum value gets the parameter name plus the allowed values
    // straight from the schema (including array items).
    const enumLine = enumValueHint(tool, text);
    if (enumLine) hint += enumLine;
    return hint;
  }
  return "";
}

// Appended under a tool result ONLY when `clipText` actually dropped bytes, so
// the model knows what to do next (re-run + redirect + re-read in slices)
// instead of re-running the same long-output command and getting truncated
// again. The legacy wording is kept for two-argument `renderMessage` callers
// (tests / external): they carry no tool table, so the advice stays the full
// `dsh_read` + `dsh_grep` form.
const LEGACY_TRUNCATED_RESULT_NOTE =
  "\n（该工具结果因长度被截断，只保留了头尾。需要中间内容：命令类结果请重跑并先重定向到文件、再用 dsh_read 带 offset/limit 分段读，或先 dsh_grep 定位行号；不要原样重跑同一条长输出命令。）";

/**
 * The actionable re-read note, built against THIS turn's tool table: the
 * `dsh_read` / `dsh_grep` advice is only honest when those tools are actually
 * offered — a table without them gets the generic "re-read in slices" phrasing
 * instead. `tools === undefined` falls back to the legacy note unchanged.
 */
export function truncatedResultNote(tools) {
  if (tools === undefined) return LEGACY_TRUNCATED_RESULT_NOTE;
  const has = (n) => (tools ?? []).some((t) => t?.name === n);
  const parts = [];
  if (has("read")) parts.push("再用 dsh_read 带 offset/limit 分段读");
  if (has("grep")) parts.push("或先 dsh_grep 定位行号");
  const how = parts.length ? parts.join("，") : "再分段读取该文件";
  return `\n（该工具结果因长度被截断，只保留了头尾。需要中间内容：命令类结果请重跑并先重定向到文件、${how}；不要原样重跑同一条长输出命令。）`;
}

/**
 * The ONE forward pass over the transcript that replaces the separate full
 * scans the prompt paths used to run (the fresh render ran FOUR over the
 * same blocks — the repeated-signature count for the reminder, the callId
 * dual map, the repeated-signature count again for the result hints, and the
 * streak's own name/args tables; the delta ran three). Each block's string
 * arguments are JSON.parse'd ONCE here and shared by the signature and the
 * streak's args table.
 *
 * Skip conditions, carried over verbatim from the old scans:
 *  - a non-assistant message is skipped by all of them;
 *  - an assistant `content` must be an array (the `Array.isArray` gate);
 *  - callId/args tables (old callId loop + old streak tables): a block
 *    enters when `block?.type === "tool-call"` AND `block.id` is a string
 *    AND `block.name` is a string — a NO-CALLID block and a non-call block
 *    are skipped from these two tables, while an EMPTY-NAME block still
 *    enters them (an empty name is a string; the old loops recorded
 *    `callIdToName.set(id, "")` for it, and its success could back a
 *    rescue for the same empty name);
 *  - signatures (the old `toolCallSignature`): the gate is `block?.type ===
 *    "tool-call"` AND `block.name` a NON-EMPTY STRING — with NO call-id
 *    requirement: a call whose id was never recorded still counts into
 *    sigCounts (its results just cannot be matched back to it); it only
 *    misses the callIdToSig entry because there is no id to key on. An
 *    empty-name block earns no signature at all;
 *  - args shapes: a string argument is JSON.parse'd once per block. A
 *    failed parse keeps the ORIGINAL STRING in the signature (it gets
 *    stringified, quotes and all) but records `undefined` in the streak's
 *    args table; a non-string argument passes through untouched (objects
 *    get JSON.stringify'd, a missing argument renders as {});
 *  - tool results: a falsy `toolCallId` resolves to no name (the old
 *    `nameAt` gate); only SUCCESS results feed the per-name
 *    successful-path table, and only when the name resolves AND the args
 *    carry path-like values;
 *  - streak state: a user message, a non-error tool message, an error whose
 *    name does not resolve, or any message of another role BREAKS the
 *    current run (the old backward walk broke at the first such message);
 *    assistant messages do not break it. The run is snapshotted at each
 *    error, because the old streak anchored at the LAST error of the whole
 *    transcript and never looked past it — a user turn that follows the
 *    last error must not erase the streak.
 */
function transcriptToolWalk(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const sigCounts = new Map();
  const callIdToName = new Map();
  const callIdToSig = new Map();
  const callIdToArgs = new Map();
  const successPaths = new Map(); // tool name → successful path values, forward order
  let runLive = false;
  let runName;
  let runCount = 0;
  let snapLive = false;
  let snapName;
  let snapCount = 0;
  let lastErrorIndex = -1;
  let lastErrorToolCallId;
  for (let i = 0; i < list.length; i += 1) {
    const message = list[i];
    const role = message?.role;
    if (role === "assistant") {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (!block || block.type !== "tool-call" || typeof block.name !== "string") continue;
        const hasId = typeof block.id === "string";
        const rawArgs = block.arguments;
        let parsedArgs;
        let parsedOk = false;
        if (typeof rawArgs === "string") {
          try {
            parsedArgs = JSON.parse(rawArgs);
            parsedOk = true;
          } catch {
            // intentional: fragment is not JSON; leave it as raw text
            /* malformed JSON string: the signature keeps the raw text, the args table records undefined */
          }
        }
        if (hasId) {
          // The callId tables' gate (old callId loop + old streak tables): a
          // string call id; an empty name still enters these two.
          callIdToName.set(block.id, block.name);
          callIdToArgs.set(block.id, parsedOk ? parsedArgs : typeof rawArgs === "string" ? undefined : rawArgs);
        }
        if (block.name.length > 0) {
          // The signature gate (old toolCallSignature): non-empty name, NO
          // id requirement — a call whose id was never recorded still counts
          // into sigCounts, it just has no callIdToSig entry to match on.
          // Sharing this parse: a failed string parse keeps the original
          // string as the signature's arguments.
          const sigArgs = parsedOk ? parsedArgs : rawArgs;
          const argText = clipText(JSON.stringify(sigArgs ?? {}), 60);
          const key = `${block.name}\u0000${argText}`;
          if (hasId) callIdToSig.set(block.id, key);
          const entry = sigCounts.get(key) ?? { name: block.name, args: argText, count: 0 };
          entry.count += 1;
          sigCounts.set(key, entry);
        }
      }
      continue;
    }
    if (role === "tool") {
      const id = message.toolCallId;
      const name = id ? callIdToName.get(String(id)) : undefined;
      if (message.isError) {
        lastErrorIndex = i;
        lastErrorToolCallId = id;
        if (name === undefined) {
          runLive = false;
          runCount = 0;
        } else if (runLive && runName === name) {
          runCount += 1;
        } else {
          runLive = true;
          runName = name;
          runCount = 1;
        }
        snapLive = runLive;
        snapName = runName;
        snapCount = runCount;
      } else {
        runLive = false;
        runCount = 0;
        if (name !== undefined && id) {
          const paths = pathValuesOf(callIdToArgs.get(String(id)));
          if (paths.length > 0) {
            const acc = successPaths.get(name) ?? [];
            for (const value of paths) acc.push(value);
            successPaths.set(name, acc);
          }
        }
      }
      continue;
    }
    // A user turn or any other role message: the old backward walk broke the
    // streak at the first one it met stepping back from the last error.
    runLive = false;
    runCount = 0;
  }
  return {
    sigCounts,
    callIdToName,
    callIdToSig,
    callIdToArgs,
    successPaths,
    streakLive: snapLive,
    streakName: snapName,
    streakCount: snapCount,
    lastErrorIndex,
    lastErrorToolCallId,
  };
}

/**
 * The old `stalledToolStreak` result, derived from a walk: the run
 * snapshotted at the LAST error (three or more same-name consecutive
 * errors), plus the rescue — the most recently SUCCEEDED spelling of the
 * same file, offered for verbatim copying. The two rescue tiers
 * (normalized-exact first, then same-basename closest length, ties to the
 * most recent success) are unchanged.
 */
function streakFromWalk(walk) {
  if (!walk.streakLive || walk.streakCount < 3) return undefined;
  const target = walk.streakName;
  const failedPaths = pathValuesOf(walk.callIdToArgs.get(String(walk.lastErrorToolCallId)));
  const successes = walk.successPaths.get(target) ?? [];
  let rescue;
  if (successes.length > 0) {
    for (const failed of failedPaths) {
      // 1) a normalized-exact match: backslash/slash/case drift of the SAME
      // spelling.
      const norm = normPath(failed);
      rescue = successes.find((value) => normPath(value) === norm);
      if (rescue) break;
      // 2) same basename, closest length (ties prefer the most recent
      // success): the file the drifted spelling still points at.
      const sameBase = [...successes]
        .reverse()
        .filter((value) => baseNameOf(value) === baseNameOf(failed))
        .sort((a, b) => Math.abs(a.length - failed.length) - Math.abs(b.length - failed.length));
      if (sameBase.length > 0) {
        rescue = sameBase[0];
        break;
      }
    }
  }
  return { index: walk.lastErrorIndex, name: target, count: walk.streakCount, rescue };
}

/** Per-signature counts across the transcript: `Map<key, {name, args, count}>`. */
export function callSignatureCounts(messages) {
  return transcriptToolWalk(messages).sigCounts;
}

/**
 * Assistant tool-call signatures repeated the same way across the transcript
 * (same name, same arguments). The transcript shows every past call, so a
 * model that keeps re-running one is not "thinking in circles" by accident —
 * nobody ever told it the call already happened. Three or more identical
 * calls earn a stop-repeating notice in the next prompt.
 */
export function repeatedCallSignatures(messages, threshold = 3) {
  return repeatedFromSigCounts(transcriptToolWalk(messages).sigCounts, threshold);
}

/**
 * `repeatedCallSignatures` without the message table — the I-B threading
 * contract. Given the signature-count table (from `callSignatureCounts` or a
 * shared walk over the SAME transcript snapshot) it returns the same
 * ≥-threshold entries with the same first-occurrence order and the same
 * `{name, args, count}` shape, so a consumer that computed the table once
 * does not re-scan the transcript. For ANY message table M:
 * `repeatedFromSigCounts(callSignatureCounts(M))` is deep-equal to
 * `repeatedCallSignatures(M)` (pinned in prompt.test.mjs).
 */
export function repeatedFromSigCounts(sigCounts, threshold = 3) {
  return [...(sigCounts ?? new Map()).values()].filter((entry) => entry.count >= threshold);
}

/**
 * The warning attached to the MOST RECENT tool result of a repeated
 * signature. The recency reminder names the same calls in the protocol
 * restatement, but a looping model reads its results, not the protocol — the
 * session behind `重复调用 ×13` (one read signature 62×, the same file) rode
 * straight through the reminder line, so the warning now lands where the
 * result lands: the last thing the model sees before it emits the next call.
 * Five or more repeats escalate from a note to a stop order.
 */
export function repeatedCallHint(entry) {
  const label = `${safeAlias(entry.name)} ${entry.args}`;
  if (entry.count >= 5) {
    return (
      `⛔ 停止：${label} 已同名同参执行 ${entry.count} 次。原样重放只会得到同样结果，这是循环——` +
        `禁止再原样输出这个调用。换参数或换方法继续；做不到就把卡点如实告诉用户、直接给结论。`
    );
  }
  return (
    `⚠ ${label} 已同名同参执行 ${entry.count} 次。不要原样重试——改参数或改方法继续，` +
      `或直接基于已有结果给结论。`
  );
}

// Argument keys that hold a filesystem path: the drift loop (below) corrupts
// exactly these values, and the rescue is offered through them.
const PATH_KEY = /path|file|dir/i;
const normPath = (value) => String(value).replace(/\\/g, "/").toLowerCase();
const baseNameOf = (value) => {
  const s = String(value).replace(/\\/g, "/");
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(i + 1) : s;
};

/**
 * The path-like argument values of one call's parsed arguments: the streak
 * rescue is offered through exactly these keys.
 */
function pathValuesOf(args) {
  if (!args || typeof args !== "object") return [];
  return Object.entries(args)
    .filter(([key, value]) => typeof value === "string" && PATH_KEY.test(key) && (value.includes("/") || value.includes("\\")))
    .map(([, value]) => value);
}

/**
 * The drift loop the exact-signature counter structurally cannot see: the
 * model re-reads one file, the path spelling degrades on each retry
 * (`C:\Users\snowb\...` → `Csh\...` → `C:\Users\sworld\...`), so no two
 * calls share a signature while the same tool errors out in a row. Three or
 * more consecutive same-name error results are the tell (the streak ends at
 * the transcript's LAST error; assistant thinking between results does not
 * break it, a success or a different tool does). The rescue is the most
 * recently SUCCEEDED spelling of the same file, offered for verbatim copying
 * — the fix for a drifting argument is to copy it, not to re-type it.
 *
 * The shared walk builds the name/args tables and the per-name
 * successful-path table in one pass; `streakFromWalk` then derives the
 * result — byte-identical to the old two-table + backward-scan +
 * forward-success-scan implementation. Signature and return shape
 * (`{index, name, count, rescue}` or `undefined`) are unchanged: doctor and
 * the tests call it standalone.
 */
export function stalledToolStreak(messages) {
  return streakFromWalk(transcriptToolWalk(messages));
}

/**
 * The warning attached to a drifting-error streak's last result: stop the
 * blind retry, copy a known-good argument instead of re-typing it, and say
 * so plainly when the way is genuinely blocked.
 */
export function stalledToolHint(streak) {
  let text =
    `⛔ ${safeAlias(streak.name)} 已连续失败 ${streak.count} 次：原样重试没有用，参数可能在逐次漂移（或这条路本身走不通）。` +
    `停止盲目重试——逐字符对照之前成功的调用核对参数`;
  if (streak.rescue) text += `，之前成功用过的写法是 ${streak.rescue}（原样复制它，不要重新拼写）`;
  text += "；仍失败就把卡点如实告诉用户，不要再循环。";
  return text;
}

/**
 * The repeated-call line of the recency reminder. Listed hottest-first so the
 * signature the model is actually stuck on (×62) is never hidden behind three
 * older ×3 ones. Below five repeats it is the byte-locked note wording —
 * tests match it; at five or more it escalates to a stop order, because the
 * session-level data shows the note alone no longer stops the loop.
 */
function renderRepeatedCallLine(repeated) {
  const sorted = [...repeated].sort((a, b) => b.count - a.count);
  const list = sorted
    .slice(0, 3)
    .map((entry) => `${safeAlias(entry.name)} ${entry.args} ×${entry.count}`)
    .join("；");
  const hottest = sorted[0]?.count ?? 0;
  return hottest >= 5
    ? `⛔ 停止：以下调用本会话已同名同参执行过多次（最多 ×${hottest}）：${list}。` +
      `原样重放只会得到同样结果，这是循环——禁止再原样输出这些调用；换参数或换方法继续，或把卡点如实告诉用户、直接给结论。`
    : `注意：以下调用本会话已同名同参执行过多次：${list}。不要重复执行相同调用——基于已有结果继续任务，或直接给出结论。`;
}

/**
 * Whether this request still needs the full `<tool_protocol>` block.
 *
 * The block used to be re-injected on EVERY request, so a twelve-step turn read
 * the same five lines twelve times and the model's own format errors competed
 * with boilerplate. Two occasions justify the cost: the session has not yet
 * shown a tool call it made itself (first step — nothing has taught it the
 * format yet), or the previous round recorded a protocol failure. A clean step
 * in an established conversation adds nothing, so it gets nothing.
 *
 * What may be dropped is ONLY the purely static restatement. Anything earned by
 * the live transcript — a repeated-signature notice (`repeated`), a
 * previous-round protocol signal — is a fact about THIS turn, not boilerplate,
 * so it keeps the block exactly as the ungated renderer worded it. `repeated`
 * is therefore part of the gate: a step that is stuck in a loop reads the loop
 * warning even when the session is long established.
 */
export function needsToolProtocolReminder(messages, signals, repeated = []) {
  if (Array.isArray(signals) && signals.some((signal) => signal && typeof signal === "object")) return true;
  if (Array.isArray(repeated) && repeated.length > 0) return true;
  const list = Array.isArray(messages) ? messages : [];
  for (const message of list) {
    if (!message) continue;
    if (message.role === "tool") return false;
    if (message.role !== "assistant") continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (blocks.some((block) => block && block.type === "tool-call")) return false;
  }
  return true;
}

/**
 * The recency restatement of the tool contract. Built from `tools` and the
 * transcript's repeated-call history; used at the END of a fresh prompt and,
 * in compact form, after every delta message (recency is what keeps a long
 * continued conversation from drifting back onto native tool formats).
 *
 * `signals` are structured facts about the PREVIOUS round, recorded on the
 * doctor's last-call entry by the adapter (not parsed out of its detail
 * string, which drifts): `{id:"raw_json", count}` earned a nudge line about
 * writing calls inside the marker block, `{id:"malformed_block"}` one about
 * re-emitting a complete, well-formed block. Unknown ids are ignored.
 */
export function renderReminder(tools, repeated = [], signals = []) {
  if (!tools.length) return "";
  // The shell tool's real name is platform-dependent (`bash` on Unix hosts,
  // `pwsh` on Windows). Naming one is a WRONG tool on the other, and this
  // reminder restates the contract every turn — a static `dsh_pwsh` keeps
  // poisoning Unix sessions. Use whichever shell the host actually offers;
  // when neither is listed the command hint is omitted ENTIRELY rather than
  // naming a tool that is not there.
  const shellName = tools.find((tool) => tool.name === "bash" || tool.name === "pwsh")?.name;
  const has = (n) => tools.some((tool) => tool?.name === n);
  // Action hints are assembled from THIS turn's table: each one names a tool,
  // so an absent tool's hint is omitted instead of teaching a failing call.
  const actionHints = [];
  if (has("bash") || has("pwsh")) actionHints.push(`执行命令用 dsh_${shellName}`);
  if (has("read")) actionHints.push("读文件用 dsh_read");
  if (has("write")) actionHints.push("写/创建文件用 dsh_write");
  if (has("edit")) actionHints.push("改已有文件用 dsh_edit");
  if (has("grep")) actionHints.push("按内容搜索用 dsh_grep");
  if (has("glob")) actionHints.push("按文件名查找用 dsh_glob");
  const actionLine =
    "不要说「无法调用工具」「只能用 PWSH / bash」——<tools> 里列出的 dsh_ 工具就是你全部可用的工具，"
    + (actionHints.length > 0
        ? `照标记块格式写就一定能执行。${actionHints.join("，")}。`
        : "具体能做什么以上面 <tools> 列表为准。");
  // The create→write / modify→edit verb rule only makes sense when BOTH
  // tools are offered: with just one, state that tool's half, with neither,
  // say nothing (a bare write-only host has no patching tool to point at).
  const verbRule =
    has("write") && has("edit")
      ? "用户说「创建/新建/写一个」→ 用 dsh_write 写入完整内容（同名文件已存在就直接覆盖，"
        + "不要改成 dsh_edit 在旧文件上打补丁）；用户说「修改/调整/加一段/改某处」→ 才用 dsh_edit 定位替换。"
        + "判断依据是用户的动词，不是文件是否已存在。"
      : has("write")
        ? "用户说「创建/新建/写一个」→ 用 dsh_write 写入完整内容（同名文件已存在就直接覆盖）。"
        : has("edit")
          ? "修改已有文件用 dsh_edit 定位替换。"
          : "";
  // Structured signals from the PREVIOUS round, recorded on the doctor's
  // last-call entry (rescued bare-JSON calls, a malformed marker block). They
  // name a format slip the model just made, so they are said BEFORE the
  // repeated-call notice: fix the format before the content. Unknown ids are
  // ignored on purpose — an older prompt lib next to a newer adapter still
  // keeps the doctor record working, it just loses no phrasing it lacks.
  const signalLines = [];
  for (const signal of signals ?? []) {
    if (!signal || typeof signal !== "object") continue;
    if (signal.id === "raw_json") {
      const count = Number(signal.count) || 1;
      signalLines.push(
        `⚠ 上一轮工具调用以裸 JSON 出现（没写标记块，桥已代为执行${count > 1 ? ` ×${count}` : ""}）。` +
          `裸 JSON 不保证被识别：工具调用必须写在 ${TOOL_CALL_OPEN}…${TOOL_CALL_CLOSE} 标记块内，块外的 JSON 只是正文。`,
      );
    } else if (signal.id === "malformed_block") {
      signalLines.push(
        "⚠ 上一轮标记块解析失败或被截断，调用没有执行。检查：数组只用一个 ] 收尾（不重复收尾符）、" +
          "arguments 写完整对象、块内不加说明文字；然后重发完整标记块。",
      );
    } else if (signal.id === "unknown_tool") {
      const count = Number(signal.count) || 1;
      signalLines.push(
        `⚠ 上一轮有${count > 1 ? ` ${count} 次` : ""}工具名不在本轮 <tools> 表里（例如把 MCP 中转外壳 CallMcpTool 当工具用），` +
          `宿主直接拒绝、什么都没执行。工具名必须原样取自 <tools> 列表（带 ${TOOL_ALIAS_PREFIX} 前缀），` +
          `调 dsh_ 工具只能写标记块，不能套外壳。`,
      );
    } else if (signal.id === "protocol_residue") {
      signalLines.push(
        `⚠ 上一轮的回复里混进了工具调用的标记残片（第 ${signal.count} 处）。` +
          `它们不是正文，也不要照抄：一旦当作示例，后面每一轮都会模仿这个错误写法。` +
          `工具调用只能写在 ${TOOL_CALL_OPEN}…${TOOL_CALL_CLOSE} 标记块内，名称原样取自 <tools>。`,
      );
    } else if (signal.id === "tool_drift") {
      const names = typeof signal.names === "string" && signal.names ? `（${signal.names}）` : "";
      signalLines.push(
        `⚠ 上一轮工具调用写成了客户端原生调用语法${names}：这种写法会被本地客户端自己接管，` +
          `它找不到对应工具，只会失败并把「工具不可用」写进上下文，白等一轮。` +
          `桥已当场截断，已捕获的调用已代为执行、本轮结果不受影响；下次请直接写 ` +
          `${TOOL_CALL_OPEN}…${TOOL_CALL_CLOSE} 标记块，不要再输出其它调用语法。`,
      );
    }
  }
  return [
    "",
    "<tool_protocol>",
    `工具调用格式：${TOOL_CALL_OPEN}`,
    '[{"name":"工具名","arguments":{...}}]',
    TOOL_CALL_CLOSE,
    "标记块之外的文本会作为普通回答展示给用户。",
    `工具名以上面的 <tools> 列表为准（都带 ${TOOL_ALIAS_PREFIX} 前缀）；arguments 严格照 <tools> 里各工具的 schema 形状写（含 array<> 里的嵌套结构），传未列出的属性会被直接拒绝——不要凭印象加字段。`,
    "CatPaw 自带的 bash / read_file / write / grep 等工具在此会话被禁用，"
      + "调用它们只会失败并浪费一轮；所有动作都必须通过上面的标记块表达。",
    actionLine,
    ...(verbRule ? [verbRule] : []),
    "规划只写一遍：想清楚要做什么后立刻输出标记块执行，不要反复重述计划、"
      + "不要写「OK 再继续」「让我重新想想」这类循环。一轮里想清楚了就动手。",
    ...signalLines,
    ...(repeated.length > 0 ? [renderRepeatedCallLine(repeated)] : []),
    "</tool_protocol>",
  ].join("\n");
}

/**
 * The system text of a request, from BOTH places the host can put it.
 *
 * `options.system` is only filled for one-shot generations; a request built by
 * the agent loop carries the system prompt as `messages[0]` (`role: "system"`)
 * and leaves the field empty. Reading only the field made the prompt a plain
 * transcript message: the first thing `keep()` drops when the budget is tight,
 * so a long session lost the harness's rules (and its identity) entirely —
 * while short sessions looked fine. Both sources are collected here, trim-
 * dropped, and joined the way the host joins its own system parts.
 *
 * Callers must skip `role: "system"` messages in their transcript pass, or the
 * text is paid for twice and rendered in two places.
 */
export function collectSystemText(options) {
  const parts = [];
  const push = (value) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text) parts.push(text);
  };
  push(options?.system);
  const messages = Array.isArray(options?.messages) ? options.messages : [];
  for (const message of messages) {
    if (message?.role !== "system") continue;
    const content = message.content;
    if (typeof content === "string") {
      push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => block && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
    push(text);
  }
  return parts.join("\n\n");
}

/**
 * The `<system>` / `<tools>` sections, unclipped. Fresh prompts pay for them
 * out of their own budget (see `renderPrompt`); a delta's `<context_update>`
 * sends them whole, because a contract change is the one moment the model
 * must see the full replacement, not a clipped one.
 */
export function renderContextSections(options, settings) {
  const tools = (Array.isArray(options.tools) ? options.tools : []).filter((tool) => tool && typeof tool.name === "string");
  const systemText = settings.systemPrompt === "transcript" ? collectSystemText(options) : "";
  const system = systemText ? `<system>\n${systemText}\n</system>` : "";
  const toolSection = tools.length > 0 ? renderToolSection(tools) : "";
  return [system, toolSection].filter(Boolean).join("\n\n");
}

/**
 * A stable fingerprint of the CONTRACT a conversation was started under —
 * the system text, the tool catalogue, and the systemPrompt mode. When it
 * moves mid-session (DSH adds a tool, the user switches the system prompt),
 * the next delta carries a `<context_update>` with the replacement sections.
 * The transcript itself is NOT part of it: that is `boundaryHash`'s job.
 */
export function catalogFingerprint(options, settings) {
  return sha256([renderContextSections(options, settings), String(settings.systemPrompt)].join("\u0000"));
}

// ---------------------------------------------------------------------------
// P0-1 early-context anchoring: the transcript-area budget policy shared by a
// fresh render and a delta.
//
// The old local `keep()` filled from the tail and dropped any piece that did
// not fit whole, so a long task lost its objective first and a single oversized
// tool result could vanish entirely. The policy here is:
//
//   1. ANCHORS are structural: the first user message (the task goal), system
//      messages, and plan/goal/todo traffic (`<todo>`/`<plan>` blocks,
//      `todo_write`-shaped calls and their results). They are taken first, in
//      message order, clipped when they alone overrun the room.
//   2. The newest user instruction is taken next, then the remaining pieces
//      tail-first; a piece that straddles the remaining room is CLIPPED (both
//      ends kept), never dropped whole.
//   3. Whatever room is left fills from the head, so early context around the
//      anchors survives too; the overflow lands in the middle.
//   4. Anything dropped is announced in one `<omitted>` notice naming the
//      categories and counts, plus how many pieces were clipped.
// ---------------------------------------------------------------------------

// Text is only plan-shaped when it carries STRUCTURE: a paired
// `<todo|plan|goal>…</todo|plan|goal>` block, or a message whose first line is a
// plan heading. A passing mention (`看看 <plan> 标签怎么用`, or prose naming
// `todo_write`) must NOT make the whole message an anchor — one misjudged
// anchor eats the anchor budget and can push newer pieces out entirely.
const PLAN_BLOCK_RE = /<(todo|plan|goal)\b[^>]*>[\s\S]*<\/\1\s*>/i;
const PLAN_HEADING_RE = /^\s*(?:<(?:todo|plan|goal)\b|#{1,6}\s*(?:todo|plan|goal)\b|(?:计划|目标|待办)(?:[:：]|\s|$))/i;
function hasPlanTextSignal(text) {
  return PLAN_BLOCK_RE.test(text) || PLAN_HEADING_RE.test(text);
}
const PLAN_TOOL_RE = /(?:^|[_\-/])(?:todo_?write|update_?plan|create_?plan|write_?plan)$/i;
const KIND_LABELS = { user: "用户消息", assistant: "模型消息", tool: "工具结果", system: "系统消息" };
const KIND_ORDER = ["user", "assistant", "tool", "system"];

/**
 * Is this transcript message an anchor (see the block comment above)?
 *
 * `callIdToName` is the merged walk's id→name table: it lets a `role:"tool"`
 * result be recognised as the outcome of a `todo_write`-shaped call even when
 * its own text is only a status line. `isFirstUser` marks the transcript's
 * opening instruction, which carries the task goal.
 */
export function isAnchorMessage(message, callIdToName, isFirstUser = false) {
  if (!message || typeof message !== "object") return false;
  const role = message.role;
  if (role === "system") return true;
  if (role === "user" && isFirstUser) return true;
  if (role === "tool" && message.toolCallId && callIdToName instanceof Map) {
    const name = String(callIdToName.get(String(message.toolCallId)) ?? "");
    if (PLAN_TOOL_RE.test(name)) return true;
  }
  const content = message.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool-call" && typeof block.name === "string" && PLAN_TOOL_RE.test(block.name)) {
        return true;
      }
      if (block.type === "text" && typeof block.text === "string" && hasPlanTextSignal(block.text)) {
        return true;
      }
    }
    return false;
  }
  return typeof content === "string" && hasPlanTextSignal(content);
}

function describeOmitted(kinds, clippedCount) {
  const parts = [];
  for (const kind of KIND_ORDER) {
    const count = kinds[kind] | 0;
    if (count > 0) parts.push(`${KIND_LABELS[kind]} ${count} 条`);
  }
  let body = parts.length > 0
    ? `更早的内容（${parts.join("、")}）因长度上限被省略`
    : "更早的消息因长度上限被省略";
  if (clippedCount > 0) body += `；另有 ${clippedCount} 条被裁剪保留首尾`;
  return `${body}。`;
}

/**
 * The `<omitted>` breakdown as bare "类别 N" pairs, for the doctor's compact
 * text line. Reads the very object `assembleTranscript` returns — no second
 * counting pass, so the report cannot disagree with the rendered notice.
 * Empty when nothing was omitted.
 */
export function omittedBreakdown(stats) {
  if (!stats || !(Number(stats.omitted) > 0) || stats.kinds === null || typeof stats.kinds !== "object") return "";
  const parts = [];
  for (const kind of KIND_ORDER) {
    const count = Number(stats.kinds[kind]) | 0;
    if (count > 0) parts.push(`${KIND_LABELS[kind]} ${count}`);
  }
  return parts.join("、");
}

/**
 * Budget a list of rendered transcript pieces into one area.
 *
 * `pieces` are `{ text, kind, anchor }` in message order; `room` is the
 * character budget for the assembled area. Returns `{ text, omitted, clipped }`
 * where `omitted`/`clipped` are piece counts (a clipped piece still appears in
 * `text`, shortened by `clipText`). When everything fits, the join is exactly
 * the input order with no notice.
 */
export function assembleTranscript(pieces, room) {
  const list = (Array.isArray(pieces) ? pieces : [])
    .filter((piece) => piece && typeof piece.text === "string" && piece.text.length > 0);
  if (list.length === 0) return { text: "", omitted: 0, clipped: 0 };
  const budget = Math.max(0, Number(room) || 0);
  const joinedLength = list.reduce((sum, piece) => sum + piece.text.length + 2, -2);
  if (joinedLength <= budget) {
    return { text: list.map((piece) => piece.text).join("\n\n"), omitted: 0, clipped: 0 };
  }

  const anchors = new Set();
  let latestUserIndex = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].anchor) anchors.add(i);
    if (list[i].kind === "user") latestUserIndex = i; // last assignment wins: the newest user
  }

  // A clip of the newest instruction beats a complete older one: hold back a
  // quarter of the room (at most the message itself) so a hungry anchor cannot
  // consume the text the model is currently acting on.
  const latestReserve =
    latestUserIndex >= 0 && !anchors.has(latestUserIndex)
      ? Math.min(list[latestUserIndex].text.length + 2, Math.floor(budget / 4))
      : 0;

  const select = (reservedNotice) => {
    const chosen = new Map();
    let used = 0;
    const take = (index, sideCap) => {
      const left = sideCap - used;
      if (left <= 2) return false;
      const piece = list[index];
      if (piece.text.length + 2 <= left) {
        chosen.set(index, { text: piece.text, clipped: false });
        used += piece.text.length + 2;
        return true;
      }
      const clipped = clipText(piece.text, Math.max(1, left - 2));
      if (!clipped) return false;
      chosen.set(index, { text: clipped, clipped: true });
      used += clipped.length + 2;
      return false;
    };
    const totalCap = Math.max(0, budget - reservedNotice);
    const anchorCap = Math.max(0, totalCap - latestReserve);
    for (let i = 0; i < list.length; i += 1) {
      if (anchors.has(i)) take(i, anchorCap);
    }
    // The newest user instruction outranks every other tail piece.
    if (latestUserIndex >= 0 && !chosen.has(latestUserIndex)) take(latestUserIndex, totalCap);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (!chosen.has(i) && !take(i, totalCap)) break;
    }
    for (let i = 0; i < list.length; i += 1) {
      if (!chosen.has(i) && !take(i, totalCap)) break;
    }
    return chosen;
  };

  const countsOf = (chosen) => {
    const kinds = {};
    let omitted = 0;
    let clipped = 0;
    for (let i = 0; i < list.length; i += 1) {
      const hit = chosen.get(i);
      if (!hit) {
        omitted += 1;
        const kind = KIND_LABELS[list[i].kind] ? list[i].kind : "assistant";
        kinds[kind] = (kinds[kind] | 0) + 1;
      } else if (hit.clipped) {
        clipped += 1;
      }
    }
    return { kinds, omitted, clipped };
  };

  // The notice is structural: reserve its exact length, then re-select when the
  // first estimate was short, so the assembled area stays inside `room`.
  let reserved = Math.min(256, Math.max(0, Math.floor(budget / 4)));
  let chosen = select(reserved);
  let stats = countsOf(chosen);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const notice = `<omitted messages="${stats.omitted}">${describeOmitted(stats.kinds, stats.clipped)}</omitted>`;
    if (notice.length <= reserved) break;
    reserved = notice.length;
    chosen = select(reserved);
    stats = countsOf(chosen);
  }
  const ordered = [...chosen.keys()].sort((a, b) => a - b).map((index) => chosen.get(index).text);
  const content = ordered.join("\n\n");
  // Nothing dropped: no `<omitted>` wrapper. A clip is already declared inline
  // by `clipText`'s own ellipsis note, and an empty notice (`messages="0"`)
  // would only add noise.
  if (stats.omitted === 0) return { text: content, omitted: 0, clipped: stats.clipped };
  const notice = `<omitted messages="${stats.omitted}">${describeOmitted(stats.kinds, stats.clipped)}</omitted>`;
  const text = content ? `${notice}\n\n${content}` : notice;
  return { text, omitted: stats.omitted, clipped: stats.clipped };
}

export function renderPrompt(options, settings, extra = {}) {
  const limits = { messageChars: settings.messageChars, toolResultChars: settings.toolResultChars };
  const budget = Math.max(2000, Number(settings.maxPromptChars) || 120000);
  const tools = Array.isArray(options.tools) ? options.tools.filter((tool) => tool && typeof tool.name === "string") : [];

  // `extra.precomputed` (the I-B threading contract) may carry
  // `{ repeated?, sigCounts?, streak? }` for THIS transcript snapshot: a
  // present field stands in for the corresponding scan, an absent one falls
  // back to the computation below — byte-identical to the legacy behavior.
  const pre = extra?.precomputed;
  // Optional observability sink: the adapter passes an object and reads back
  // the SAME numbers assembleTranscript produced (`omitted`/`clipped`/`kinds`)
  // plus the character budget. Absent = the renderer behaves exactly as before.
  const telemetry = extra?.telemetry && typeof extra.telemetry === "object" ? extra.telemetry : null;
  const messages = options.messages ?? [];
  // One merged walk stands in for the old four scans over the same blocks
  // (the repeated-signature count for the reminder, the callId dual map, the
  // repeated-signature count again for the result hints, and the streak's
  // tables): one parse per block, one traversal.
  const walk = transcriptToolWalk(messages);
  const sigCounts = pre?.sigCounts !== undefined ? pre.sigCounts : walk.sigCounts;
  // Recency matters: restate the contract after the transcript so the model
  // does not fall back to its own built-in tools when the task needs action.
  // It is built first because it has to be paid for out of the same budget:
  // the round's signal lines are part of it, so the reserved-length math that
  // follows pays for them too. P2: only when this request still needs it —
  // a clean step in an established conversation gets no restatement at all.
  const repeated =
    pre?.repeated !== undefined ? pre.repeated : tools.length > 0 ? repeatedFromSigCounts(sigCounts, 3) : [];
  const reminder = needsToolProtocolReminder(messages, extra.signals ?? [], repeated)
    ? renderReminder(tools, repeated, extra.signals ?? [])
    : "";
  const reserved = reminder ? reminder.length + 2 : 0;
  const available = Math.max(0, budget - reserved);

  // Every part is a share of what is left for it, so a small budget cannot be
  // blown by a long system prompt or a large tool catalogue.
  // `options.system` is empty when the host built the request from the loop
  // (the prompt rides in `messages[0]`), so the text is collected from both
  // sources — see `collectSystemText`. Once collected here it is a prefix
  // section that survives the budget, not a transcript message `keep()` may
  // drop.
  const systemText = settings.systemPrompt === "transcript" ? collectSystemText(options) : "";
  const system = systemText
    ? `<system>\n${clipText(systemText, Math.min(settings.messageChars, 40000, Math.floor(available * 0.25)))}\n</system>`
    : "";
  // A big tool catalogue is what usually blows the budget. Root cause 2: the
  // section used to be `clipText`-ed, which cut a tool's schema line in half
  // (`参数: {path:string,content`) and dropped the `</tools>` closer — the
  // model saw a half-printed contract and invented the rest (`target_file`,
  // `contents`, `explanation`). Now the catalogue is fitted by WHOLE tools and
  // the ones that did not fit are declared unavailable, so no tool is ever
  // half-shown.
  let toolSection = "";
  if (tools.length > 0) {
    // `maxChars` is a SOFT cap: the header, the worked example and the closer
    // are structure, not catalogue — they cannot be shortened without leaving
    // a half-printed contract (root cause 2). Ask for the structural floor
    // first, then treat it as the real minimum the budget has to pay.
    const floor = renderToolSection(tools, 0).length;
    const cap = Math.max(floor, Math.max(600, Math.floor(available * 0.35)));
    toolSection = renderToolSection(tools, cap);
  }
  let prefix = [system, toolSection].filter(Boolean).join("\n\n");
  // Leave a floor for the transcript area so a long system prompt + a big tool
  // catalogue can never swallow the whole budget. The omission notice is
  // structural (like the reminder): it must always fit, so cap the prefix to
  // leave room for it. (Normally a no-op — only a tight budget trips it.)
  const NOTICE_FLOOR = 200;
  const prefixCap = Math.max(0, available - NOTICE_FLOOR);
  if (prefix.length > prefixCap) {
    // Shrink the SYSTEM PROMPT first and re-fit the catalogue by whole tools —
    // never slice the assembled prefix. Slicing is what cut a schema line in
    // half and dropped `</tools>` (root cause 2). The catalogue keeps its
    // structural floor even when that overruns: a truncated tool list the
    // model can read beats a well-fed budget with a broken contract.
    const systemRoom = Math.max(0, Math.min(system.length, prefixCap - toolSection.length - 2));
    const systemPart = systemRoom > 0 ? clipText(system, systemRoom) : "";
    const toolsRoom = Math.max(0, prefixCap - systemPart.length - 2);
    const refit = tools.length > 0 && toolsRoom < toolSection.length ? renderToolSection(tools, toolsRoom) : toolSection;
    prefix = [systemPart, refit].filter(Boolean).join("\n\n");
  }

  // Which tool did each past result belong to? The call id on the result
  // message matches the id of the assistant tool-call block, so a failed call
  // can get its own schema attached on the next render. Both tables come off
  // the merged walk above (its `messages` local was hoisted with it).
  const callIdToName = walk.callIdToName;
  const callIdToSig = walk.callIdToSig;

  // The repeated-call guard, result-attached: the reminder names the repeat
  // offenders, but a looping model reads its results, not the protocol
  // restatement. The warning lands under the most recent result of each
  // repeated signature and under the last error of a drifting-error streak —
  // the last thing the model sees before the next call. Older occurrences
  // stay clean: the most recent survives transcript clipping, and the rest
  // would only bloat the prompt. (The count table is `sigCounts` above: a
  // precomputed one skips the scan entirely, a self-computed one is the
  // walk's own.)
  const repeatHintByIndex = new Map();
  for (const [key, entry] of sigCounts) {
    if (entry.count < 3) continue;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message?.role === "tool" && message.toolCallId && callIdToSig.get(String(message.toolCallId)) === key) {
        repeatHintByIndex.set(i, repeatedCallHint(entry));
        break;
      }
    }
  }
  const streak = pre?.streak !== undefined ? pre.streak : streakFromWalk(walk);
  const streakText = streak ? stalledToolHint(streak) : "";

  const rendered = [];
  // P0-1: anchors are the first user message (the task goal), plan/goal/todo
  // traffic, and system messages (the latter are already the budget-exempt
  // `<system>` prefix above, so they never reach this list).
  let firstUserSeen = false;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    // The system prompt is already the unclipped, budget-exempt `<system>`
    // prefix (see `collectSystemText`). Rendering it here as well would pay for
    // it twice and could drop a duplicate while the real one survived.
    if (message?.role === "system") continue;
    const hints = [];
    if (message?.role === "tool") {
      if (message.isError) {
        const shapeHint = toolErrorHint(message, tools, callIdToName);
        if (shapeHint) hints.push(shapeHint);
      }
      const repeatHint = repeatHintByIndex.get(i);
      if (repeatHint) hints.push(repeatHint);
      if (streak && streak.index === i && streakText) hints.push(streakText);
    }
    const isFirstUser = message?.role === "user" && !firstUserSeen;
    if (message?.role === "user") firstUserSeen = true;
    const anchor = isAnchorMessage(message, callIdToName, isFirstUser);
    // Pass THIS turn's tool table so a clipped result gets advice built
    // against the tools actually offered (legacy wording without it).
    const piece = renderMessage(message, limits, hints.join("\n"), tools);
    if (!piece) continue;
    rendered.push({ text: piece, kind: message.role, anchor });
  }
  // Budget the transcript area. That area is `available` minus the prefix (the
  // floor cap above reserves room for the omission notice), so the notice can
  // never be squeezed out — it is structural, like the reminder. The 24-char
  // slack pays for the joining separators and clip ellipses, so the assembled
  // prompt stays inside `budget` to the character instead of drifting a few
  // dozen past it. The selection/clipping policy itself lives in
  // `assembleTranscript`, shared with the delta renderer.
  const transcriptRoom = Math.max(0, available - prefix.length - 24);
  let areaStats = { omitted: 0, clipped: 0, kinds: {} };
  const assembleArea = (room) => {
    const result = assembleTranscript(rendered, room);
    areaStats = { omitted: result.omitted, clipped: result.clipped, kinds: result.kinds };
    return result.text;
  };
  const publishTelemetry = () => {
    if (telemetry) Object.assign(telemetry, { budget }, areaStats);
  };
  const assembled = [prefix, assembleArea(transcriptRoom), reminder].filter(Boolean).join("\n\n");
  if (assembled.length <= budget) {
    publishTelemetry();
    return assembled || "（空对话）";
  }
  // Last resort (a catalogue floor larger than the whole budget): the contract
  // and the protocol restatement are structural and stay whole. Refit the
  // transcript to the room that is left rather than slicing the assembled body
  // — slicing cut the notice open-ended and took the anchor with it.
  const slack = Math.max(0, budget - prefix.length - reminder.length - 4);
  const refit = [prefix, assembleArea(slack), reminder].filter(Boolean).join("\n\n");
  publishTelemetry();
  return refit || "（空对话）";
}

/**
 * The body of a CONTINUED turn: what the CLI conversation does not yet have.
 *
 *   - the DSH messages after `entry.sentCount` — tool results and the new user
 *     message. Assistant messages are deliberately skipped: the CLI's own
 *     store already recorded what it generated, and re-sending it would print
 *     the answer twice to the model (the same duplication bug `model_end`
 *     settling avoids);
 *   - a `<context_update>` when the contract fingerprint moved since the
 *     conversation started (DSH added a tool, the system prompt changed):
 *     the replacement sections, whole and unclipped;
 *   - the recency reminder, so a long continued conversation keeps the tool
 *     contract fresh without re-reading the first turn; `signals` (structured
 *     facts about the PREVIOUS round, e.g. rescued bare-JSON calls) become
 *     nudge lines in it, exactly as in a fresh `renderPrompt`.
 *
 * The limits are the SAME ones a fresh render uses for individual messages,
 * so a delta never clips a piece differently than the full render would.
 */
export function renderDeltaContent(
  options,
  settings,
  entry,
  { catalogChanged = false, repeated = [], signals = [], precomputed, telemetry } = {},
) {
  const limits = { messageChars: settings.messageChars, toolResultChars: settings.toolResultChars };
  const tools = (Array.isArray(options.tools) ? options.tools : []).filter((tool) => tool && typeof tool.name === "string");
  const messages = Array.isArray(options.messages) ? options.messages : [];
  const suffix = messages.slice(Math.max(0, Number(entry?.sentCount) || 0));
  // `precomputed` = `{ repeated?, sigCounts?, streak? }` on THIS transcript
  // snapshot (the I-B threading contract): a present field stands in for the
  // corresponding derivation; an absent one falls back to the shared walk
  // below — byte-identical to the legacy behavior.
  const pre = precomputed;

  // The hint pass needs the full transcript's call-id table (a tool result in
  // the suffix names a call that may sit in the prefix): one merged walk
  // builds the name map, the signature map, the sig counts and the streak
  // inputs (old three scans → one).
  const walk = transcriptToolWalk(messages);
  const callIdToName = walk.callIdToName;
  const callIdToSig = walk.callIdToSig;
  const sigCounts = pre?.sigCounts !== undefined ? pre.sigCounts : walk.sigCounts;
  // Result-attached guard lines, counted across the FULL transcript: a delta
  // only re-sends the suffix, but the loop the model is in spans both halves,
  // and the suffix is where the warning must land.
  const repeatHintByIndex = new Map();
  for (const [key, sigEntry] of sigCounts) {
    if (sigEntry.count < 3) continue;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message?.role === "tool" && message.toolCallId && callIdToSig.get(String(message.toolCallId)) === key) {
        repeatHintByIndex.set(i, repeatedCallHint(sigEntry));
        break;
      }
    }
  }
  const streak = pre?.streak !== undefined ? pre.streak : streakFromWalk(walk);
  const streakText = streak ? stalledToolHint(streak) : "";
  const offset = Math.max(0, Number(entry?.sentCount) || 0);

  // Structural pieces (contract update / retry note) stay whole and outside
  // the transcript budget; the suffix itself goes through the same anchoring
  // and clipping policy as a fresh render.
  const structural = [];
  if (catalogChanged) {
    const sections = renderContextSections(options, settings);
    if (sections) {
      structural.push(
        "<context_update>\n合同更新：以下 <system>/<tools> 段取代第一轮里的旧段，其余历史不变。\n" +
          sections +
          "\n</context_update>",
      );
    }
  }
  const suffixPieces = [];
  for (let i = 0; i < suffix.length; i += 1) {
    const message = suffix[i];
    if (message?.role === "assistant") continue;
    const absolute = offset + i;
    const hints = [];
    if (message?.role === "tool") {
      if (message.isError) {
        const shapeHint = toolErrorHint(message, tools, callIdToName);
        if (shapeHint) hints.push(shapeHint);
      }
      const repeatHint = repeatHintByIndex.get(absolute);
      if (repeatHint) hints.push(repeatHint);
      if (streak && streak.index === absolute && streakText) hints.push(streakText);
    }
    // Pass THIS turn's tool table so a clipped result gets advice built
    // against the tools actually offered (legacy wording without it).
    const piece = renderMessage(message, limits, hints.join("\n"), tools);
    if (!piece) continue;
    suffixPieces.push({ text: piece, kind: message.role, anchor: isAnchorMessage(message, callIdToName) });
  }
  // A retried turn (nothing after `sentCount`) carries the note no matter what
  // else is in the delta: with tools present the reminder used to mask it and
  // the model re-ran finished steps on a bare-reminder retry.
  if (suffix.length === 0) structural.push(CONTINUATION_NOTE);
  // `precomputed.repeated` (when the adapter threaded it) stands in for the
  // `repeated` parameter; an absent field keeps the parameter — legacy.
  // P2: a delta runs mid-conversation, so the STATIC contract is only restated
  // when the transcript has not shown a self-made call yet, or the last round
  // failed. The live parts of the same block (a repeated-signature notice, a
  // previous-round signal) are never dropped: they describe this very turn.
  const repeatedNow = pre?.repeated !== undefined ? pre.repeated : repeated;
  const reminder = needsToolProtocolReminder(messages, signals, repeatedNow)
    ? renderReminder(tools, repeatedNow, signals)
    : "";
  const structuralText = structural.filter(Boolean).join("\n\n");
  const budget = Math.max(2000, Number(settings.maxPromptChars) || 120000);
  const room = Math.max(0, budget - structuralText.length - reminder.length - 4);
  const suffixStats = assembleTranscript(suffixPieces, room);
  if (telemetry) {
    Object.assign(telemetry, {
      budget,
      omitted: suffixStats.omitted,
      clipped: suffixStats.clipped,
      kinds: suffixStats.kinds,
    });
  }
  const transcript = suffixStats.text;
  const all = [structuralText, transcript, reminder].filter(Boolean);
  return all.length > 0 ? all.join("\n\n") : CONTINUATION_NOTE;
}
