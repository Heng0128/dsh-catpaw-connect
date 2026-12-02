/**
 * 本地确定性快速通道（local deterministic fast path）。
 *
 * 目标：用户的高频只读文件操作（列目录 / 按模式找文件 / 读一个明确路径）
 * 不经过后端模型回合，直接由桥合成一个宿主工具调用块交给 DSH 执行。后端回合
 * 是每回合串行开销的大头（实测 TTFT 2.7–5.2s + 解码 3.8–4.3s），跳过它才有意
 * 义；本模块只做「自然语言 → 工具调用」的保守解析与置信度门控。
 *
 * 设计原则：
 * - 保守优先。拿不准就返回 `null`，让调用方走原来的模型路径。宁可少命中，
 *   不可把「分析一下这些文件」误判成一次工具执行。
 * - 参数键名从**解析后真实工具的 schema** 动态推导（参考 lib/tool-protocol.mjs
 *   的 TARGET_ARGUMENT_NAMES 与 remap 模式）：例如真实 `read` 要求 `file_path`，
 *   绝不能一律发 `path`——那会立刻 INVALID_ARGS。
 * - 只读保证。经 nameResolver 归一的结果如果落在本机原生工具里，必须在
 *   READONLY_NATIVE_TOOLS 内；写/删/Shell 类一律拒绝，绝不合成变异调用。
 * - 语义兼容。目录列表意图只接受真实存在且带路径样参数的目录类工具；解析不到
 *   或文本里残留无法解释的目标 Token 时回退模型，不静默按 cwd 执行。
 */

import { aliasTool } from "./tool-protocol.mjs";
import { clipText } from "./prompt.mjs";
import { NATIVE_TOOLS, READONLY_NATIVE_TOOLS } from "./config.mjs";

/** 只解析这么长的最后一条用户文本；更长的请求交给模型。 */
export const DEFAULT_MAX_TEXT_CHARS = 400;

const stripDshPrefix = (name) => String(name ?? "").replace(/^dsh_/i, "");

/**
 * 本机原生工具里，凡不在 READONLY_NATIVE_TOOLS 的全部拒绝——变异类当然不行，
 * 网络出口（web_fetch/知识库检索）也不是「本地只读文件操作」，别名逃过去同
 * 样不接受。自定义非原生工具再走下面的变异词根检查。
 */
const NORMALIZED_NATIVE = new Set(NATIVE_TOOLS.map(stripDshPrefix));
const NORMALIZED_READONLY = new Set(READONLY_NATIVE_TOOLS.map(stripDshPrefix));

/** 三个意图的工具名候选；顺序即优先级。名字均为“宿主可能提供”的拼写。 */
const INTENT_DEFS = [
  { key: "read_file", prefer: "read_file", names: ["read_file", "read", "view_file", "file_read"] },
  { key: "glob", prefer: "glob", names: ["glob", "glob_file_search", "glob_file", "file_search"] },
  { key: "list_dir", prefer: "list_dir", names: ["list_dir", "list_directory", "list_files", "listdir"] },
];

/** 参数键推导偏好（真名优先，最后一项是 schema 完全不可知时的兜底）。 */
const READ_PATH_KEYS = ["file_path", "path", "target_file", "targetFile", "filepath", "filePath", "filename", "file"];
const GLOB_PATTERN_KEYS = ["pattern", "glob", "query", "search_query", "searchQuery", "file_pattern", "filePattern", "include_pattern"];
const DIRECTORY_KEYS = ["path", "directory", "dir", "target_directory", "targetDirectory", "target_directories", "folder"];

const QUESTION_RE = /\bhow\s+(?:do|can|to)\b|\bhow\s+i\b|怎么|怎麼|怎样|怎樣|如何|为什么|為什麼/;
const NEGATION_RE =
  /\bdon't\b|\bdo\s+not\b|\bdont\b|\bnever\b|\bskip\b|\bavoid\b|不要|不用|不需要|没必要|沒必要|避免|別|别|无需|無需|禁止/;
// 「列出来并总结」「分析一下」不是单一确定性动作：交给模型。文件名语境例外
// （analysis.md / compare.py / 说明.md 不算分析动词）。
const ANALYSIS_RE =
  /总结|總結|分析|概括|解释|解釋|说明|說明|对比|對比|评价|評價|建议|建議|优化|優化|review|summar|analy|analys|explain|compare/i;
const MARKER_RE = /catpaw_tool_call|<<<|>>>/;

// 列目录的动词。英文 view/show/list/display。
const LIST_ZH_RE = /(?:列出|列一下|列出来|列出來|顯示|显示|查看|看看|看一看|浏览|瀏覽)/;
const LIST_EN_RE = /\b(?:list|show|display|view)\b/i;

// glob 的动词。含 find/search/match 与 list/show/view（“查看 **/*.ts”）。
const GLOB_ZH_RE = /(查找|寻找|尋找|搜索|匹配|找|列出|查看|看看|显示|顯示|浏览|瀏覽)/;
const GLOB_EN_RE = /\b(?:find|search|look\s+for|glob|match|list|show|files?)\b/i;

const STOPWORDS = new Set([
  // English fillers
  "the", "a", "an", "this", "that", "these", "those", "it", "its", "me", "my",
  "please", "and", "or", "of", "to", "for", "on", "at", "with", "from", "in",
  "inside", "under", "into", "all", "any", "some", "what", "whats", "what's",
  "is", "are", "there", "here", "show", "list", "display", "view", "read",
  "open", "cat", "find", "search", "glob", "match", "files", "file", "folder",
  "folders", "directory", "dir", "contents", "content",
  // Chinese fillers
  "请", "請", "麻烦", "麻煩", "帮我", "幫我", "为我", "為我", "然后", "然後",
  "接着", "接著", "一下", "这个", "這個", "那个", "那個", "这些", "這些",
  "那些", "所有", "全部", "当前", "當前", "里面", "裡面", "当中", "當中",
  "当前目录", "當前目錄", "当前文件夹", "当前工作目录", "这个目录", "這個目錄",
  "这个文件夹", "所有目录", "整個目錄", "整个目录",
  "里", "中", "下", "的", "了", "有", "和", "跟", "与", "與", "在", "于",
  "於", "从", "從", "向", "把", "被", "对", "對", "告诉", "告訴", "我", "你",
  "他", "她", "它", "们", "們", "列出", "列一下", "列出来", "列出來", "显示",
  "顯示", "查看", "看看", "看一看", "浏览", "瀏覽", "读取", "讀取", "打开",
  "打開", "阅读", "閱讀", "读", "讀", "有哪些", "有些什么", "有些什麼",
  "有什么", "有什麼", "包含哪些", "文件", "檔案", "文件夹", "資料夾", "目录",
  "目錄", "内容", "內容", "东西", "東西", "上", "都是", "以及", "还有", "還有",
]);

/** 去掉包裹引号与句末标点；相对路径保持不变。 */
function cleanToken(raw) {
  if (typeof raw !== "string") return "";
  let token = raw.trim();
  if (token.length === 0) return "";
  // 成对包裹引号（含中文引号/方括号式引用）
  const pairs = [
    ["'", "'"],
    ['"', '"'],
    ["`", "`"],
    ["「", "」"],
    ["『", "』"],
    ["【", "】"],
  ];
  for (const [open, close] of pairs) {
    if (token.length >= 2 && token.startsWith(open) && token.endsWith(close)) {
      token = token.slice(1, -1);
      break;
    }
  }
  token = token.replace(/[。！？!?；;，,、\s]+$/u, "");
  // 英文句末句点：`package.json.` → `package.json`；但 `.` / `..` / `src/..`
  // 这类纯点号路径段是合法目录名，不能吞。
  if (!/(?:^|[./])\.+$/.test(token)) token = token.replace(/\.+$/u, "");
  token = token.replace(/^[。！？!?；;，,、\s]+/u, "");
  return token;
}

/** 明确的文件路径：含分隔符/扩展名/家目录标记，且不含 glob 元字符。 */
function isFilePath(token) {
  if (!token) return false;
  if (/[*?{}\[\]]/.test(token)) return false;
  if (token.includes("`")) return false;
  if (/^[A-Za-z]:[\\/]/.test(token)) return true;
  if (token.startsWith("~")) return true;
  if (/^[\./\\]/.test(token)) return true;
  if (/[/\\]/.test(token)) return true;
  // 单个带扩展名的文件名（package.json / README.md / a.ts）
  if (/^[^\s/\\]+\.[A-Za-z0-9]{1,10}$/.test(token)) return true;
  return false;
}

/**
 * 目录名：允许 `src` / `./lib` / `..` / `src/..` / `C:\x`；拒绝纯中文泛指词
 * （“项目”“当前”）和带扩展名的文件 Token。相对路径保持相对。
 */
function isDirPath(token) {
  if (!token) return false;
  if (/[*?{}\[\]]/.test(token)) return false;
  if (STOPWORDS.has(token.toLowerCase())) return false;
  // “list src/app.ts”是文件而不是目录；最后一段带扩展名的一律不当目录。
  if (/^.*[/\\][^/\\]+\.[A-Za-z0-9]{1,10}$/.test(token)) return false;
  if (/^[A-Za-z]:[\\/]/.test(token)) return true;
  if (token === "." || token === ".." || token === "~") return true;
  if (/^[.]{1,2}\/$/.test(token)) return true;
  if (/[/\\]/.test(token)) return true;
  // 含中文的 Token 必须有路径分隔符，避免把「项目」当目录。
  if (/[一-鿿]/.test(token)) return false;
  if (!/^[A-Za-z0-9._~-]+$/.test(token)) return false;
  // package.json 这类明显是文件；目录通常没有扩展名。
  if (/^[A-Za-z0-9._~-]+\.[A-Za-z0-9]{1,10}$/.test(token)) return false;
  return true;
}

/** 提取「读文件」路径。命中不了就返回空串。 */
function extractReadPath(text) {
  const zh = text.match(
    /(?:读取|讀取|读一下|讀一下|打开|打開|阅读|閱讀|读|讀)\s*[`"'「『【]?([^\s`"'」』】，。；,;：！!？?、]+)/,
  );
  if (zh) {
    const token = cleanToken(zh[1]);
    if (isFilePath(token)) return token;
  }
  const en = text.match(/\b(?:read|open|view|cat)\s+(?:the\s+|this\s+|me\s+)?[`"']?([^\s,;]+)/i);
  if (en) {
    const token = cleanToken(en[1]);
    if (isFilePath(token)) return token;
  }
  return "";
}

/** 把列目录句式里「目录本体」之外的部分剥掉。 */
function stripListSyntax(text) {
  let rest = text;
  rest = rest.replace(/\b(?:list|show|display|view)\b/gi, " ");
  rest = rest.replace(LIST_ZH_RE, " ");
  rest = rest.replace(/^(?:请|請|麻烦|麻煩|帮我|幫我|为我|為我)+/, " ");
  rest = rest.replace(
    /(?:有哪些|有些什麼|有些什么|有什么|有什麼|包含哪些|里的|裡的|中的|下的|当中的|當中的|的文件|的档案|的檔案|的内容|的內容).*$/u,
    " ",
  );
  return rest;
}

/** 常规 Token 切分：允许路径中的 `.`、`:` 与逗号（逗号在花括号里由扫描器保留）。 */
const TOKEN_RE = /[^\s`"'「『【」』】，。；;：！!？?、()（）]+/g;

/**
 * 列目录目标。返回 `{ dir }` / `{ ambiguous: true }`：
 * - `dir` 非空：确认目录；
 * - `dir` 为空且无歧义：真·没说目标，调用方可产出 `{}`（cwd）；
 * - `ambiguous`：残余有非停用词、又解释不成目录/文件——回退模型。
 */
function extractListTarget(text) {
  const prep = text.match(/\b(?:in|inside|under|from)\s+[`"'`(]?([^\s,;)"'`]+)/i);
  if (prep) {
    const token = cleanToken(prep[1]);
    if (isDirPath(token)) return { dir: token };
  }
  const rest = stripListSyntax(text);
  const tokens = rest.match(TOKEN_RE) ?? [];
  for (const raw of tokens) {
    const token = cleanToken(raw);
    if (!token) continue;
    if (STOPWORDS.has(token.toLowerCase())) continue;
    // 目录判定先于文件判定：`.` / `..` / `./x` 这类 Token 同样匹配 isFilePath，
    // 但对列目录而言它们是合法目录名。
    if (isDirPath(token)) return { dir: token };
    if (isFilePath(token)) return { ambiguous: true };
    return { ambiguous: true };
  }
  return { dir: "" };
}

/** glob 场景里可选的独立目录（“find *.ts in src”）。 */
function extractOptionalDir(text) {
  const prep = text.match(/\b(?:in|inside|under)\s+[`"'`(]?([^\s,;)"'`]+)/i);
  const token = prep ? cleanToken(prep[1]) : "";
  return token && isDirPath(token) && !/[*?{}\[\]]/.test(token) ? token : "";
}

/**
 * 花括号感知的 Token 扫描：`{ts,md}` 视为一个原子；同时报告花括号是否配平。
 * 不配平的直接视为无效（避免发出 `{ts` 这种残缺模式）。
 */
function scanGlobTokens(text) {
  const tokens = [];
  let current = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth -= 1;
      current += ch;
      continue;
    }
    if (depth === 0 && /[\s`"'「『【」』】，。；;：！!？?、()（）,]/.test(ch)) {
      if (current) tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return { tokens, unbalanced: depth !== 0 };
}

/** 明确的路径模式（双星号/单星号/问号/花括号形态，如任意层级的 ts 文件）。 */
function extractGlobPattern(text) {
  const { tokens, unbalanced } = scanGlobTokens(text);
  if (unbalanced) return "";
  for (const raw of tokens) {
    const token = cleanToken(raw);
    if (!token || token.length > 200) continue;
    if (!/[*?{}]|\[[^\]]*\]/.test(token)) continue;
    const opens = (token.match(/{/g) ?? []).length;
    const closes = (token.match(/}/g) ?? []).length;
    if (opens !== closes || token.startsWith("}")) continue;
    if (!/[/\\]/.test(token) && !token.includes("*") && !token.includes("?")) continue;
    // 排除 URL / 邮箱；Windows 盘符（C:\**\*.ts）必须放行。
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) continue;
    if (/^[^/\s]+@[^/\s]+$/.test(token)) continue;
    if (/^[.\-]+$/.test(token)) continue;
    return token;
  }
  return "";
}

/** 本轮宿主工具名集合（容忍 Set / 数组 / 未传）。 */
function toNameSet(offeredToolNames) {
  if (!offeredToolNames) return new Set();
  if (offeredToolNames instanceof Set) return offeredToolNames;
  if (Array.isArray(offeredToolNames)) return new Set(offeredToolNames);
  if (typeof offeredToolNames[Symbol.iterator] === "function") {
    return new Set(offeredToolNames);
  }
  return new Set();
}

/** 工具 schema 可能出现在 parameters / inputSchema / schema。 */
function schemaOfTool(tool) {
  if (!tool || typeof tool !== "object") return null;
  return tool.parameters ?? tool.inputSchema ?? tool.schema ?? null;
}

/** 名字解析失败一律当“没有这个工具”，不抛。 */
function safeResolve(nameResolver, raw) {
  let resolved = "";
  try {
    if (nameResolver && typeof nameResolver.resolve === "function") {
      resolved = String(nameResolver.resolve(raw) ?? "");
    }
  } catch {
    resolved = ""; // 解析器异常按不命中处理
  }
  return resolved;
}

/**
 * 只读保证分三层：
 * (1) 命中本机原生工具：必须在 READONLY_NATIVE_TOOLS 内（网络出口也拒）；
 * (2) 名字/分段命中变异词根（run/save/write/sh/bash/upload/download/build/
 *     install/rm/mv/chmod/kill/...）即拒——防「read 意图经用户别名表逃逸」；
 * (3) 名字本身干净还不够：schema 可见时必须通过 isSchemaSafe，schema 不可见
 *     （$ref/组合式）且不在原生只读白名单时拒绝。
 */
const MUTATING_STEMS = [
  "run", "spawn", "start", "launch", "term", "cmd", "shell", "powershell", "bash",
  "zsh", "fish", "upsert", "trunc", "save", "put", "post", "send", "upload",
  "download", "build", "deploy", "install", "chmod", "kill", "reset", "restore",
  "sync", "commit", "invoke", "eval", "delete", "write", "writ", "edit", "patch",
  "replace", "replac", "creat", "inser", "updat", "apply", "mkdir", "touch",
  "renam", "move", "delet", "remov", "exec",
];
const EXACT_MUTATING_SEGMENTS = new Set(["sh", "zsh", "fish", "bash", "powershell", "rm", "mv", "cp", "dd", "kill", "sudo", "su"]);

/** schema 里“安全”的字符串键：路径/目录/模式/查询；数字行号等其余类型不限制。 */
const PATHY_KEY_RE = /(path|file|director|^dir$|folder|pattern|glob|query|quer)/;
/** 一出现就说明这不是只读文件工具（命令、代码、正文、消息……）。 */
const DANGEROUS_KEY_RE =
  /(command|cmd|shell|script|code|expression|content|newstring|oldstring|topic|prompt|message|body|payload|url|uri|email|sql|instruction|stdin|payload|data|text)/;

function isReadOnlyToolName(name) {
  const bare = stripDshPrefix(name).toLowerCase();
  // (1) 本机原生工具：只读白名单之外一律拒绝。
  if (NORMALIZED_NATIVE.has(bare) && !NORMALIZED_READONLY.has(bare)) return false;
  // (2) 词根与短词分段黑名单。
  const compact = bare.replace(/[^a-z0-9]/g, "");
  const segments = bare.split(/[^a-z0-9]+/).filter(Boolean);
  if (segments.some((segment) => EXACT_MUTATING_SEGMENTS.has(segment))) return false;
  if (MUTATING_STEMS.some((stem) => compact.includes(stem))) return false;
  return true;
}

function isStringProperty(properties, key) {
  const property = properties[key];
  return Boolean(property) && property.type === "string";
}

/**
 * schema 结构安检（词根干净之后还要看形）：
 * - 每个字符串属性的键必须落入路径/模式词表（真实的 read 还带数字 start/end
 *   line，属非字符串，允许）；
 * - 任意危险键（命令/脚本/正文/消息/URL…）立即否决；
 * - required 若指向 properties 之外、或键名不像路径，否决。
 * 返回 true=安全，false=拒绝，null=schema 不可见（交给调用方按白名单裁决）。
 */
function isSchemaSafe(schema) {
  if (!schema || typeof schema !== "object") return null;
  const compositionOnly =
    Boolean(schema.$ref) ||
    (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf) || Array.isArray(schema.allOf)) && !schema.properties;
  if (compositionOnly) return null;
  const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  for (const [key, value] of Object.entries(properties)) {
    const normalized = normalizeKeyName(key);
    if (DANGEROUS_KEY_RE.test(normalized)) return false;
    if (value && value.type === "string" && !PATHY_KEY_RE.test(normalized)) return false;
  }
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (typeof key !== "string") return false;
    const normalized = normalizeKeyName(key);
    if (DANGEROUS_KEY_RE.test(normalized)) return false;
    if (!(key in properties) && !PATHY_KEY_RE.test(normalized)) return false;
  }
  return true;
}

/** 名字闸 + schema 闸合一；schema 不可见时只认原生只读白名单。 */
function isToolAllowed(name, schema) {
  if (!isReadOnlyToolName(name)) return false;
  const verdict = isSchemaSafe(schema);
  if (verdict === null) {
    return NORMALIZED_READONLY.has(stripDshPrefix(name).toLowerCase());
  }
  return verdict;
}

/**
 * 把一个意图解析到本轮真实提供的宿主工具名。
 *
 * 先精确匹配候选名；否则用 `prefer` 过一遍 nameResolver，但只接受「仍属本意
 * 图」的结果——若归一落到了别的快速通道工具族（典型：宿主只有 `glob`，
 * `list_dir` 的内置别名正好指向它），拒绝，避免语义降级。解析结果还必须通
 * 过只读闸：别名逃到 bash/write/delete_file 等变异工具同样拒绝。
 */
function resolveIntentTool(intent, offered, nameResolver, schemaOf = () => null) {
  for (const name of intent.names) {
    if (offered.has(name) && isToolAllowed(name, schemaOf(name))) return name;
  }
  const resolved = safeResolve(nameResolver, intent.prefer);
  if (!resolved || !offered.has(resolved)) return "";
  // 跨族守卫大小写不敏感：别名指向 "Glob" 也算落到 glob 族。
  const resolvedLower = resolved.toLowerCase();
  for (const other of INTENT_DEFS) {
    if (other.key === intent.key) continue;
    if (other.names.some((name) => name.toLowerCase() === resolvedLower)) return "";
  }
  return isToolAllowed(resolved, schemaOf(resolved)) ? resolved : "";
}

const normalizeKeyName = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * 从真实 schema 推导参数键：
 * 1) required 里的字符串键（按偏好序；未知工具则原样采用它要求的键）；
 * 2) properties 里符合偏好的字符串键（大小写/下划线归一后比较）；
 * 3) 无路径样键且存在其它字符串属性 → 返回 ""（不猜，回退模型）。
 *
 * `options.ignoreRequired` 用于**次要可选参数**（如 glob 的 path）：此时不能
 * 把主参数（pattern）当作目录键。`options.reserved` 明确排除已用的键。
 */
function pickArgKey(schema, preferred, fallback, options = {}) {
  const { ignoreRequired = false, reserved = [] } = options;
  // 只有“完全看不到 schema”才允许兜底；只要 schema 可见就必须推得出路径键，
  // 否则返回 ""（回退模型）——绝不硬塞 file_path/path 造成 INVALID_ARGS。
  if (!schema || typeof schema !== "object") return ignoreRequired ? "" : fallback;
  const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string") : [];
  const usable = Object.keys(properties).filter(
    (key) => isStringProperty(properties, key) && !reserved.includes(key),
  );
  const preferredNormalized = preferred.map(normalizeKeyName);

  if (!ignoreRequired && required.length > 0) {
    for (let i = 0; i < preferred.length; i += 1) {
      if (required.includes(preferred[i]) && usable.includes(preferred[i])) return preferred[i];
    }
    const normalizedMap = new Map(usable.map((key) => [normalizeKeyName(key), key]));
    for (let i = 0; i < preferredNormalized.length; i += 1) {
      const hit = normalizedMap.get(preferredNormalized[i]);
      if (hit && required.includes(hit)) return hit;
    }
    // required 指向 properties 之外、或键名不像路径：不猜。
    const pathishRequired = required.find((key) => usable.includes(key) && PATHY_KEY_RE.test(normalizeKeyName(key)));
    return pathishRequired ?? "";
  }

  for (const key of preferred) {
    if (usable.includes(key)) return key;
  }
  const normalizedMap = new Map(usable.map((key) => [normalizeKeyName(key), key]));
  for (let i = 0; i < preferredNormalized.length; i += 1) {
    const hit = normalizedMap.get(preferredNormalized[i]);
    if (hit) return hit;
  }
  return ""; // 次要可选参数找不到就省略；主参数找不到就回退模型。
}

/**
 * 去重查表键必须与 lib/prompt.mjs 的 transcriptToolWalk（607-608 行）**逐字**
 * 一致：`${block.name}\0${clipText(JSON.stringify(args), 60)}`，不剥 dsh_ 前缀，
 * 参数按 clipText 保留首尾、中间省略。生产端的 callSignatureCounts 与
 * repeatedFromSigCounts 都是用这个格式；本地若改用完整 JSON，长参数（Windows
 * 绝对路径几乎必然 >60 字符）将永远查不中，去重形同失效。注意：这里的一致性只
 * 用于“识别同一历史调用”，发给宿主的 arguments 仍是完整、未裁剪的对象。
 */
function productionSignature(name, argsText) {
  return `${name}\u0000${clipText(argsText, 60)}`;
}

function productionArgsText(argsText) {
  return clipText(argsText, 60);
}

/** 去重：同一签名刚在本会话执行过（或已被标记为循环重复）→ 不命中。 */
function alreadyRan(callSignatureCounts, repeatedNow, name, argsText) {
  const prior = callSignatureCounts?.get?.(productionSignature(name, argsText))?.count ?? 0;
  if (prior > 0) return true;
  const expectedArgs = productionArgsText(argsText);
  const entries = Array.isArray(repeatedNow) ? repeatedNow : [];
  return entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    // 历史里的名字可能带桥的 dsh_ 拼写，宽松比对；args 必须与生产裁剪一致。
    const entryName = stripDshPrefix(entry.name);
    const mine = stripDshPrefix(name);
    if (entryName !== mine && entryName !== stripDshPrefix(aliasTool(name))) return false;
    return String(entry.args ?? "") === expectedArgs;
  });
}

/** 分析/总结类意图只在“非文件名语境”生效，避免 analysis.md / compare.py 被拦。 */
function mentionsAnalysis(text) {
  const residue = (text.match(TOKEN_RE) ?? [])
    .map((raw) => cleanToken(raw))
    .filter((token) => token && !isFilePath(token))
    .join(" ");
  return ANALYSIS_RE.test(residue);
}

/**
 * 主入口。返回工具调用数组（当前最多一项）或 `null`（不命中，走原路径）。
 */
export function resolveLocalFastPath(input = {}) {
  const {
    options,
    offeredToolNames,
    nameResolver,
    tools,
    callSignatureCounts,
    repeatedNow,
    enabled = true,
    maxTextChars = DEFAULT_MAX_TEXT_CHARS,
  } = input ?? {};

  if (enabled === false) return null;
  const opts = options && typeof options === "object" ? options : {};
  // 辅助请求（标题/摘要/评测）不是用户主线程，绝不能劫持。
  if (typeof opts.purpose === "string" && opts.purpose.length > 0) return null;

  const text = lastUserText(opts.messages);
  if (!text) return null;
  if (maxTextChars > 0 && text.length > maxTextChars) return null;
  if (MARKER_RE.test(text)) return null;
  if (QUESTION_RE.test(text) || NEGATION_RE.test(text) || mentionsAnalysis(text)) return null;

  const offered = toNameSet(offeredToolNames);
  const schemas = new Map();
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool && typeof tool === "object" && typeof tool.name === "string") {
      schemas.set(tool.name, schemaOfTool(tool));
    }
  }
  const schemaOf = (name) => schemas.get(name) ?? null;

  // ① 读文件：动词 + 明确文件路径；参数键按真实工具 schema 推导。
  const readPath = extractReadPath(text);
  if (readPath) {
    const name = resolveIntentTool(INTENT_DEFS[0], offered, nameResolver, schemaOf);
    if (name) {
      const key = pickArgKey(schemaOf(name), READ_PATH_KEYS, "file_path");
      if (!key) return null;
      const args = { [key]: readPath };
      const argsText = JSON.stringify(args);
      if (!alreadyRan(callSignatureCounts, repeatedNow, name, argsText)) {
        return [{ name, arguments: args }];
      }
      return null;
    }
  }

  // ② glob：明确路径模式 + 文件查找类动词。pattern 已验证正确，保持。
  const pattern = extractGlobPattern(text);
  if (pattern && (GLOB_ZH_RE.test(text) || GLOB_EN_RE.test(text))) {
    const name = resolveIntentTool(INTENT_DEFS[1], offered, nameResolver, schemaOf);
    if (name) {
      const patternKey = pickArgKey(schemaOf(name), GLOB_PATTERN_KEYS, "pattern");
      if (!patternKey) return null;
      const args = { [patternKey]: pattern };
      const dir = extractOptionalDir(text);
      if (dir) {
        const dirKey = pickArgKey(schemaOf(name), DIRECTORY_KEYS, "path", {
          ignoreRequired: true,
          reserved: [patternKey],
        });
        if (dirKey) args[dirKey] = dir;
      }
      const argsText = JSON.stringify(args);
      if (!alreadyRan(callSignatureCounts, repeatedNow, name, argsText)) {
        return [{ name, arguments: args }];
      }
      return null;
    }
  }

  // ③ 列目录：只接受真实存在且 schema 兼容的目录类工具。
  if (LIST_ZH_RE.test(text) || LIST_EN_RE.test(text)) {
    const name = resolveIntentTool(INTENT_DEFS[2], offered, nameResolver, schemaOf);
    if (name) {
      const target = extractListTarget(text);
      // 残留目标解释不了就回退模型；绝不静默按 cwd 执行。
      if (target.ambiguous) return null;
      const args = target.dir ? {} : {};
      if (target.dir) {
        const key = pickArgKey(schemaOf(name), DIRECTORY_KEYS, "path");
        if (!key) return null;
        args[key] = target.dir;
      }
      const argsText = JSON.stringify(args);
      if (!alreadyRan(callSignatureCounts, repeatedNow, name, argsText)) {
        return [{ name, arguments: args }];
      }
    }
  }

  return null;
}

/** 默认导出与具名导出同义，方便两种引入风格。 */
export default resolveLocalFastPath;

/**
 * 最后一条消息是「纯文本 user 消息」时才返回其文本；否则返回 null。
 * content 可以是字符串，或仅由 text block 组成的数组（含图片等非文本块时
 * 保守返回 null）。
 */
function lastUserText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") return null;
  const content = last.content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed ? content : null;
  }
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || block.type !== "text" || typeof block.text !== "string") {
      return null;
    }
    parts.push(block.text);
  }
  const joined = parts.join("\n").trim();
  return joined ? joined : null;
}
