# CatPaw (妙手) bridge for DeepSeek Harness

![test](https://github.com/Smartloe/dsh-catpaw/actions/workflows/test.yml/badge.svg)

把妙手（CatPaw）桌面端背后的模型接进 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的模型选择器：11 个真实模型、可调推理等级、可回传真实工具调用，并且扫码登录后不再依赖妙手 App 常驻。

> **先说适用范围。** 模型请求走 `ai.catpaw.meituan.com`，登录走 `catx.nocode.cn`，两者都是美团内网服务。**只有拥有美团账号（Passport 或 EPassport）并且能访问内网的人才能真正用起来。** 这个仓库公开的意义是分享实现，不是给外部用户提供一个可用的模型源。

## 它做了什么

妙手不是本地模型，也没有 OpenAI / Anthropic 兼容接口。它的模型只能通过本机的 `catpaw-cli` 访问，而该进程只绑 `127.0.0.1` 的随机端口，用 JSON-RPC 2.0 + SSE 通信。

当前兼容目标为已安装 DSH `0.2.2-rc.5`；本次加固按本地 rc.5 宿主源码与离线用例核对，不代表新增真网络或 GUI 验证。

本插件在 DSH 的 `llm` 服务上注册一个 `catpaw` provider，把 DSH 的一次模型调用翻译成一次 CatPaw agent run，再把流式结果翻译回 DSH 的 `StreamChunk`：

```
DSH agent loop
  → ctx.llm.stream({ provider:'catpaw', model, messages, system, tools })
  → CatPawAdapter.stream()
  → catpaw-cli server (POST /api, stream:true, text/event-stream)
  → CatPaw cloud
  → model_chunk { content, reasoningContent }
  → StreamChunk (reasoning-delta / text-delta / tool-call / finish)
```

五个关键点：

- **真实模型表**：来自妙手的 `POST /api/agent/maas/model-types`（`tenant=CatDesk`、`scene=CATX_APP`、`env=EXTERNAL`），不是 `product.json` 里那几个内部 ID。
- **推理等级**：每个模型按它**自己的** `parameterDefinitions` 暴露档位（档位值、档位数、默认档都随模型走），经 `dynamicContext.requestContext.modelParams` 传给服务端。
- **每轮用量**：token 统计与积分成本随 `usage` chunk 交给 DSH；实际发出的 `TokenUsage` 始终同时含 `inputTokens` 与 `outputTokens`（缺侧补 0），缓存等可选字段按上游数据保留。
- **工具调用**：CLI 既给结构化 `toolCalls` 增量，也可能只给文本；插件把两路都解析成真的 `tool-call` 块，由 DSH 执行、DSH 掌握审批。
- **会话连续性（1.8.0）**：同一个 DSH 会话的后续轮只发新增消息、沿用 CLI 自己的磁盘会话（妙手 App 多轮对话的同款机制，且映射落盘、DSH 重启不丢）——长会话不再每轮重传整段历史，比在妙手 App 里还少一次「关 App 就断」。

## 目录

```
.
├── package.json             dsh.bundle 清单 + 包入口（仓库根即插件包）
├── index.js                 provider、流解析、工具协议、登录工具
├── login.mjs                扫码登录（纯 HTTP，不依赖 Electron）
├── cordis.patch.yml         插入到 profile 的行配置（模型表在 lib/models.mjs）
├── locale/                  中英文显示名
├── assets/icon-512.png      插件图标（源图 icon-source.jpg）
├── packages/cli-win32-x64/     平台子包：catpaw-cli 的 Windows PE 构建（见版权说明）
├── examples/
│   └── headless-catpaw.yml  无头冒烟测试用的 patch
└── CLAUDE.md                仓库内的开发指引
```

## 快速开始

三步：装插件 → 扫码登录 → 选模型。装完就用，不需要额外准备二进制。

**1. 安装插件。** 仓库根就是插件包；`catpaw-cli` 被拆成按平台的子包（`@dsh-catpaw/cli-<platform>-<arch>`），由主包的 `optionalDependencies` 按 `os`/`cpu` 自动取用，只有对味的平台才会下载：

```sh
# 从 GitHub 安装（推荐）
dsh plugin --profile web add github:Smartloe/dsh-catpaw

# 本地已经 clone 时，也可以从 DSH 会话里装
plugin_manager install_bundle target=<repo>
```

启用 `dsh-catpaw`，模型选择器里就会出现 **CatPaw (妙手)**。

**2. 扫码登录。** 对 agent 说「扫码登录妙手」，它会调用 `catpaw_login` 返回授权链接；浏览器完成扫码后凭据自动写入 `~/.meituan-catpaw/auth.json`，下一次调用自动生效，不用重启。

**3. 确认状态。** 让 agent 调 `catpaw_doctor`，它会一次性报告：CLI 解析到哪份二进制、凭据是否还有效、网关是否可达、**线上模型表与配置是否一致**、本地服务是否在跑、**上一次调用耗时与结果**，以及当前生效的设置。

### 需要换用别的 CLI 副本时

子包 `@dsh-catpaw/cli-win32-x64` 里装的是 **Windows x64** 的 PE 构建（`os`/`cpu` 限定，只有 Windows x64 安装才会下发它）。本仓库只维护这一个平台：Linux / macOS 不提供包内构建，也不在本仓库的适配范围内。插件仍按魔数识别候选 CLI 的平台，**优先用与当前宿主匹配的那份**，所以手上有多份副本（例如妙手 App 里的 PE）时不会用错；一份对味的都没有时，才退回第一份存在的候选，并由 spawn/doctor 明确报「平台不匹配」（而不是难懂的 `ENOENT`）。

想指定某一份时，按下面任一方式：

```powershell
# 方式一：直接告诉插件（Windows 上指到 .exe）
$env:CATPAW_CLI = "$env:LOCALAPPDATA\CatPaw\resources\app.asar.unpacked\node_modules\@catpaw\agent-sdk\bin\catpaw-cli.exe"

# 方式二：在插件行的 config 里写 cliPath
#   cliPath: C:\path\to\catpaw-cli.exe
```

`~/.catpaw-dsh/bin/catpaw-cli` 这个「约定位置」是为 POSIX 的裸二进制设计的：Windows 上该文件名没有 `.exe` 扩展，CreateProcess 起不来，所以它不会被选为可用候选——Windows 侧请用 `cliPath` / `CATPAW_CLI` 指到 `.exe`。

解析顺序（存在者中优先本平台构建）：`cliPath` → `CATPAW_CLI` → 包内子包 `@dsh-catpaw/cli-<platform>-<arch>/bin/catpaw-cli` → `~/.catpaw-dsh/bin/catpaw-cli` → 妙手 App 包内。显式的 `cliPath` / `CATPAW_CLI` 永远最优先；包装脚本（`.cmd`/shell 垫片）按「平台不可知」处理、不被拦。

## 模型

档位与上下文抄自妙手 `model-types` 接口里每个模型自己的 `parameterDefinitions`（插件另挂 10 分钟线上缓存，上游改档位/改窗口时跟着走；下表是最近一次线上实况）：

模型别名（如 LongCat-2.5 的旧 `10002544`）先定位到配置中的 canonical 行，再合并该行的线上/落盘元数据；发往 CLI 使用 canonical ID，未知 ID 保持原值。请求里的 `maxTokens` / `temperature` / `stop` 没有已验证的 CatPaw 映射，桥**忽略**它们（每轮最多一次 debug 记录），回合照常进行——早先是直接报 `UNSUPPORTED_REQUEST_CONTROLS` 拒绝整轮，结果任何设置了 `maxTokens` 的宿主档案都拿不到一个 token。桥不广告 `defaultMaxTokens`；模型行的 `maxTokens` 仅是目录字段。

| modelType | 名称 | 推理等级 | 上下文 | 积分倍率 |
|---|---|---|---|---|
| 107（旧 10002544） | LongCat-2.5 | 关闭思考 / 深度思考 | 1M | 0（限时免费） |
| 98 | GLM-5.3-FlashX | 低 / 中 / 高 | 800K | 0.16× |
| 91 | GLM-5.3-Flash | 低 / 中 / 高 | 800K | 0.06× |
| 89 | GLM-5.3 | 低 / 中 / 高 | 800K | 0.59× |
| 97 | DeepSeek-V4.1-Flash | 关闭思考 / 低 / 中 / 高 | 600K | 0.06× |
| 64 | DeepSeek-V4-Pro | 关闭思考 / 中 / 高 | 700K | 0.48× |
| 10002518 | MiniMax-M3.1-Flash | 低 / 中 / 高 / 超高 / 最强（默认低） | 1M | 0.05× |
| 70 | MiniMax-M3 | 关闭思考 / 深度思考 | 1M | 0.22× |
| 10002533 | Kimi-K3.1-Pro | 关闭思考 / 低 / 中 / 高 | 1M | 0.61× |
| 83 | Kimi-K3 | 关闭思考 / 低 / 中 / 高 | 1M | 0.94× |
| 0 | Auto | — | 1M | 未知（上游不给倍率） |

其中 7 个模型支持图片输入（`supportImage: true`）：LongCat-2.5、GLM-5.3-FlashX、GLM-5.3-Flash、DeepSeek-V4.1-Flash、MiniMax-M3、Kimi-K3.1-Pro、Kimi-K3。

等级映射（`dynamicContext.requestContext.modelParams`）：

- 选中的档位值**原样发给后端**（`effort: "low"|"medium"|"high"|"xhigh"|"max"`——各模型只接受自己表里的那些）；
- `关闭思考` → `thinking: { enabled: false }`，且**不再附带 effort**（后端只在思考开启时才用它）；
- 其余档位 → `thinking: { enabled: true }` + 对应 `effort`；
- `context` 发该模型自己的窗口上限（上表「上下文」列）。

**每轮用量**：`model_end` 的 token 统计与 `agent_end` 的积分成本会被插件合成 DSH 的 `usage` chunk——回合统计里的输入/输出/缓存 token 与积分成本从这一版起有数。

积分倍率来自妙手 `model-types` 接口的 `extendedInfo.rateMultiplier`（与妙手 App 模型选择器同源）；
`catpaw_doctor` 会把它拉一遍并更新本地 10 分钟缓存，调价后免费/付费的划分跟着走，离线时退回表里的静态值。

## 模型选择器显隐

借鉴 `dsh-connect-miaoshou` / `dsh-agnes-connect` 的「免费模型优先、需积分模型默认挡住」语义，
本插件的模型选择器默认只展示**不耗积分**（倍率为 0，即「限时免费」）的模型——当前就是
LongCat-2.5 一条；其余带积分倍率的模型被挡住，但随时可以打开：

- `hidePaidModels: false`（写在插件行 config，或让 agent 调 `catpaw_config`）→ 恢复完整列表。
  缺省即开启：首次安装不该在没看见的情况下把要扣积分的模型塞进选择器。
- `enabledModelIds: ["89", "107"]` → 白名单，只展示这些 modelType（空 = 全部；
  白名单与免费档取交集后若为空，退回完整列表——选择器宁可全显也不能空着）。
- 展示顺序**免费模型置顶**；成本徽章是模型名旁的小块（宿主选择器的 `badge` 字段，1.8.1 起不再混进名称）：限时免费档绿色小块 `限时免费`（`success`），积分档灰色小块 `积分 0.59×`（`neutral`）——一眼可辨要积分还是免费。
- 显隐只是**选择器层**规则：被挡住的模型照常可作会话默认模型、照常可调，
  只是不出现在下拉里。

`catpaw_config` 工具：不带参数读现状（开关、白名单、展示条数）；传 `hidePaidModels` /
`enabledModelIds` 写入（走宿主 config editor，插件重载即生效，选择器自动刷新，不用重启 DSH）。

## 工具调用

1. prompt 里用 `<tools>` 段列出所有 Harness 工具（名称、描述、紧凑参数 schema——1.7.1 起**嵌套感知**：`array` 带元素形状、strict 对象标 `†`，列表型工具的字段模型看得见，不再靠猜；1.15.0 起**形状保真**：可空参数渲染成 `string|null`、固定值参数渲染成 `string=值`、键名自由的对象渲染成 `object`、无参工具渲染成 `{}`，与宿主 `dsh-tools` 编译出的校验形状同构）。
2. 模型要动手时必须输出：

```
<<<catpaw_tool_call>>>
[{"name":"dsh_bash","arguments":{"command":"uuidgen"}}]
<<<end_catpaw_tool_call>>>
```

3. 插件把这段解析成真实的 `tool-call` 块，**由 DSH 执行并掌管审批**，妙手不参与。
4. 结果作为 `tool_result` 在下一轮回到模型。

工具调用**随写随出，但先过安全判定**：已确定且不构成重复候选的调用在名字/参数帧到达时发 `block-start`/`tool-call-delta`，配平帧发 `block-end`。无名结构化帧只累积参数，等后续帧或 `model_end` 给出名字后再发；首个同名调用可随写随出，后续同名结构化调用与重复 marker 名称会暂存到参数可做规范化比较，重复项在宿主可见块发出前抑制，不同参数的同名调用仍按到达顺序执行。流尾的 DSML、LongCat、bracket、marker 与 orphan 回收统一走「解析后工具名 + 键排序参数」签名去重：结构化与文本两路的不同调用都保留，同一响应里的同一逻辑调用只发一次；被截断的尾部对象仍由权威解析补全。

**渲染顺序**（1.7.5 起，对齐 `dsh-agnes-connect` 的 pi-ai 形状；**1.8.2 时间序修订**）：每个块在首次出现时取稳定下标，全程不复用——**1.8.2 起每个正文/思考段落各占一块、每调用一块，无每响应块数上限，块按流中真实时间序排列**；增量路由到自己块的下标、块间可以交错；响应的块在 `model_end`/`turn_end`/流尾**按下标顺序**收尾，`block-end` 携带整块最终内容。路由分两条：**实时**（流式增量）——被调用块隔断的正文/思考段开**新块**（`思考 → 正文 → 调用 → 正文 → 调用` 原样保留，连续同段仍是一块）；**settle**（权威 `model_end`/`turn_end` 尾）——路由到最近一个同类且仍开着的块，晚到的正文/思考尾巴因此合并回它原来的块，不在已定稿的工具卡后面重开块。宿主按首次出现下标序渲染，用户看到的顺序就是块的真实出现顺序。详见 `PROTOCOL.md` 的「渲染顺序」节。

启动 catpaw-cli 时会把妙手自带的工具用 `excludeTools` 全部排除（`excludeNativeTools: true`，默认开；内置名单 23 个，beta.79 实测 22 个可见——Windows 构建的平台 shell `powershell` 与 `bash` 都在（该构建无 `edit`）），模型只能调用 DSH 注入的工具，桥同时承接结构化 `toolCalls` 与文本标记——这是工具调用成功率从约 1/3 提到 13/14 的关键。**（1.8.0）名单之外还有一道动态闸**：服务起来后问 CLI「模型现在可见哪些原生工具」（`agent.getAvailableTools`），名单没见过的（新构建加的工具，如知识库检索 `docs_search`/`fetch_docs`/`km_search`）经 `server.configure` 运行时补排、不重启。协议在 transcript 之后还会重申一次（recency）。没有原生工具可调时，模型会把自己训练时的格式当正文吐出来——LongCat 的 `<longcat_tool_call>`、DeepSeek 的 `<｜｜DSML｜｜ invoke>`——插件都能解析（`parseLongcatCalls` / `parseDsmlCalls`），所以三种写法都能落地；提示词里也明确禁止输出 XML 标签。**（1.8.1）还有一种第四种写法：模型把调用写成裸 JSON 数组（忘了包标记块）**——LongCat 现场实测反复如此（思考文本里 "I forgot the marker block AGAIN" 连发 10+ 次）。现在这种写法的调用随写随被识别并**挽回**成真工具块（形状判定 + 名称必须落在本轮工具表 + 同签名结构化调用在场时当回声吞掉），忘写标记块不再丢调用；模型在正文里展示 JSON 数据（不是调用）不受影响，照旧打印。

**原生工具兜底**：默认「全排除」意图下，动态发现后仍确认可见的原生工具会让调用**失败关闭**，而不是继续交给模型；显式 `excludeNativeTools` 数组、`false` 与非空 `exposedNativeTools` 白名单保持用户选择，不自动扩排。旧 CLI 若没有 `agent.getAvailableTools`（method not found），保留启动配置的 legacy 行为，不把该错误当临时故障反复重试。

## 配置

写在插件条目的 `config` 里（见 `cordis.patch.yml`）：

| 键 | 默认 | 含义 |
|---|---|---|
| `models` | 上表 11 个（定义在 `lib/models.mjs` 的 `DEFAULT_MODELS`） | 模型目录；每项含 `id`、`name`、`contextWindow`（该模型自己的上下文上限：GLM-5.3 全系 800K、DeepSeek-V4.1-Flash 600K、V4-Pro 700K，其余 1M）、`maxTokens`（仅目录元数据，不广告为 `defaultMaxTokens`，也不作为请求控制）、`params`、`paramDefs`（档位表与 context 值由它生成）、可选 `defaultEffort`，以及成本字段 `rate`（积分倍率，`0` = 限时免费，缺省 = 未知）、`marketing`（营销徽章）与可选 `supportImage`（布尔；`true` = VLM，DSH 宿主据此把 image block 传给适配器转发为 agent.start 的 image_url 块）。行配置里写 `models` 会覆盖内置表 |
| `hidePaidModels` | `true` | 选择器只展示 `rate` 为 0 的免费模型（见「模型选择器显隐」）；写 `false` 恢复完整列表 |
| `enabledModelIds` | `[]`（= 全部） | 选择器白名单，modelType 字符串数组；与免费档取交集，交集为空时退回未过滤列表 |
| `cliPath` | 自动解析 | CLI 二进制路径 |
| `authPath` | `~/.meituan-catpaw/auth.json` | 凭据文件 |
| `baseURL` | `https://ai.catpaw.meituan.com` | 模型端点 |
| `gateway` | `https://catx.nocode.cn` | 登录网关（模型调用仍用 `baseURL`） |
| `permissionMode` | `dontAsk` | 妙手自身工具循环的权限模式 |
| `excludeNativeTools` | `true` | 关掉妙手自带的工具（23 名内置名单，含 Windows 的 `powershell` 与知识库检索三件套）。`true` = 「全排除」意图：内置名单 + **服务起来后动态补排名单外新工具**（`agent.getAvailableTools` 发现、`server.configure` 补排）；显式数组 = 只排你列的名字，不自动扩；`false` 保留全部原生工具。`exposedNativeTools` 非空时本键被白名单取代 |
| `exposedNativeTools` | `[]` | 原生工具**白名单**（发给 CLI 的 `includeTools`）：只列只读工具（`read_file`/`glob_file_search`/`list_dir`/`grep`/`read_lints`/`fetch_rules`）时模型拿到本地只读能力，写/Shell 仍归 DSH 审批；含 `web_fetch`/`web_search`/知识库检索（`docs_search`/`fetch_docs`/`km_search`）即网络出口，含任何写类即裸奔——doctor 按组合报 ℹ/⚠ |
| `conversationContinuity` | `true` | **会话连续性（1.8.0）**：同一 DSH 会话的后续轮只发新增消息、沿用 CLI 自己的磁盘会话（妙手 App 多轮对话的同款机制）——长会话不再每轮重传整段历史，120K 截断不再吞旧消息，后端提示词缓存才用得上。DSH 侧改过历史、换模型/目录/账号或上一轮没跑完时自动回退全量渲染（安全网）；映射落盘，DSH 重启不丢。`false` 回到每轮全量 |
| `localFastPath` | `true` | **本地确定性快速通道**：列目录 / 按模式找文件 / 读一个明确路径这类高频只读请求直接合成宿主工具调用块，跳过整个后端模型回合（实测后端 TTFT+解码约 6.5–9.5s，命中后毫秒级出结果）。解析保守：辅助请求、疑问/否定/分析类语句、非纯文本消息、拿不准的路径一律回退原模型路径；只接受真实提供且 schema 兼容的只读工具（参数键按目标工具 schema 推导）；名字或 schema 可识别的写/删/Shell/网络类工具会被拒绝，schema 不可见的自定义工具按保守规则回退模型路径。环境变量 `CATPAW_DISABLE_LOCAL_FAST_PATH=1` 强制关闭 |
| `conversationIndexPath` | `~/.meituan-catpaw/dsh-bridge/conversations.json` | 会话映射（DSH 会话 → CLI 会话 id + 前缀指纹）的落盘位置；100 条上限。每次写入先与现有磁盘条目合并，再经唯一临时文件原子替换 |
| `systemPrompt` | `transcript` | `transcript` 把 DSH 的 system prompt 放进 `<system>`；`none` 保留妙手原生提示 |
| `maxPromptChars` | `120000` | 单轮 prompt 字符预算，超出丢最旧的消息 |
| `toolResultChars` | `4000` | 单条工具结果上限，超出时保留首尾、省略中间 |
| `messageChars` | `20000` | 单条消息截断 |
| `timeout.firstByteMs` / `thinkingFirstByteMs` | `300000` / `900000` | 首字节静默：非思考请求 / 思考请求（覆盖排队、冷启动、长 CoT） |
| `timeout.byteIdleMs` | `600000` | socket **字节静默**上限：只回答「连接是不是已经死了」。心跳也算字节，所以光有心跳不会触发这一层——那正是僵尸流层存在的理由 |
| `timeout.semanticIdleMs` | `1800000`（`0`=关） | **僵尸流**上限：socket 还开着但只有生命周期帧（心跳等）、没有真语义帧；这一层才是「模型卡住不动」的判定 |
| `timeout.hardCapMs` | `21600000`（`0`=关） | 进程级硬上限（6h）。**总时长墙已删除**：旧的 600s 「总超时」不再存在，五层全部只测静默、不测时长，健康的长回答不会被拖慢 |
| `timeout.maxResponseBytes` | `33554432`（32MB，`0`=关） | **体量维度**：静默层只管「有没有在动」，失控生成会一路畅通直到把连接灌爆。超过即中止该轮（报「数据量超过上限」，非网络故障），并丢弃该 CLI 会话避免半成品历史被续接 |
| `timeoutMs` / `idleTimeoutMs` | `21600000` / `600000` | **已弃用的扁平别名**（仍可读，加载时提示迁移）：`timeoutMs` → `hardCapMs`；`idleTimeoutMs` → `byteIdleMs` |
| `retry.maxHostAttempts` / `retry.maxBackendRetries` | `3` / `3` | 宿主重试预算 / 插件内部后端重试预算（哪些码可重试见 §故障排查） |
| `retry.backoff.baseMs` / `capMs` | `1000` / `30000` | 退避基数与封顶（另含抖动） |
| `thinking.budgetTokens` | `8192`，且**仅在显式设置时生效** | 把思考档位钳到不超过该 token 预算；不设 = 按模型默认档位（`thinking.enabled=false` 可直接关闭思考） |
| `visibility.progressIntervalMs` | `10000`（`0`=关） | 本地进度节奏（debug/doctor），不进上下文——宿主没有状态通道，写进正文会污染下一轮 |
| `toolNameAliases` | `[]` | 自定义工具名别名表（缓解模型把 `dsh_pwsh` 写成 `pwsh` 之类的漂移） |
| `warmup` | `true` | 空闲时用免费模型做后台预热；仅显式 `false` 关闭 |
| `directory` | 会话 cwd | 覆盖妙手的工作目录 |
| `debug` | `false` | 打印 CLI 的 stdout/stderr |

`maxPromptChars`、`toolResultChars`、`messageChars` 只接受正安全整数；`timeout.*` 与 `retry.backoff.*` 接受正整数，`semanticIdleMs` / `hardCapMs` / `visibility.progressIntervalMs` 额外允许 `0`（=关闭该层）。非法值一律回退到表中默认值。

### 设置页面板

本插件在宿主里有两个 surface，按官方约定分工（参考 `dsh-client-ui-settings` / `ui-plugin-manager` 的说明）：

- **插件页（Plugins）→ 行级配置**：宿主约定「自带配置的插件把配置渲染在插件页而不是设置里」。`client.js` 经 `ctx.configForms.whileServed(["dsh-catpaw"])` 注册 `plugins.row.config`（键 `dsh-catpaw#dsh-catpaw`），该行走「配置」进入本页。页面是**暂存表单**：模型（隐藏付费开关 + 逐模型白名单 + 搜索/全选/不限制 + 「展示 x/y」实时计数）与会话与思考（连续性 / 预热 / 调试 / 系统提示 / 权限模式 / 思考预算 / 三档字符上限）；被用户覆盖的字段带**已覆盖**chip 与**恢复默认**（提交 `unset`），数字留空同样表示恢复默认；选中 `bypassPermissions` / `unsafeBypassPermissions` 会在字段下给风险警示；非法输入在**字段下方**报错并阻止保存，底部**保存 / 放弃修改**栏是唯一写入口（附「修改暂存在本页」说明）。写入走 `ctx.configForms.get("dsh-catpaw").mutate(ops, revision)`——schema 校验、revision 冲突保护、共享镜像自动刷新。
- **设置页（Settings）→ 「CatPaw（妙手）· 状态」**：只读面板。指标卡概览（CLI / 账号 / 本地服务 / 模型目录）+ 诊断列表（最近一次调用 / 原生工具表面 / 弃用键）+ 手动刷新，顶部指引去插件页配置。数据来自 Host 侧 `/api/dsh-catpaw/status` 只读桥（`lib/panel-api.mjs`，挂在宿主 `webServer` 上，有 `connection.requestRejection` 时先过门禁）。登录态只上报存在性 / 账号名 / 更新时间，不含 token。

此外 DSH 设置页仍会把 Config schema 里 `.volatile()` 的字段投影成自动表单（26 个可热改字段）。三条路径写的是同一份 Loader 配置：`configForms`（插件页）与自动表单都经宿主 settings 文档（schema 校验 + revision），`catpaw_config` agent 工具仍走 `configEditor.edit(entry, …)`。连接面字段（`cliPath` / `authPath` / `baseURL` / `gateway`）只走配置文件。

线上模型目录的内存与落盘镜像都按归一化绝对 `authPath` + 归一化 `baseURL` 分桶；落盘路径为 `<authPath 所在目录>/dsh-bridge/live-catalog-<SHA-256 profile 哈希>.json`，文件内含并校验 profile 身份，通过唯一临时文件原子替换。

取消信号会到达登录、四个工具、健康检查、原生工具发现、槽位等待与在途请求；原生工具发现内部共享、每个等待者独立取消。**例外是妙手 App 本地服务发现**：它尚未消费宿主 signal，doctor 可停止等待，但后台只读探针仍按自身超时继续。会话索引在 `conversations.json.lock` 跨进程目录锁内先合并磁盘与本地状态、再经唯一临时文件原子替换；锁由一次原子 rename 发布、按属主 pid 回收陈旧锁，2 秒抢不到就跳过本次写入（索引只是优化，不承载正确性）。

## 登录是怎么工作的

妙手的扫码登录本身是纯 HTTP，不需要 Electron：

```
GET  https://catx.nocode.cn/api/gateway/passport/login-config   -> { loginEntryUrl }
open {loginEntryUrl}?state=<hex>&redirect=http://127.0.0.1:<port>/callback&sid=<hex>
race: 本地回调 (?token=&state=)  vs  GET /api/gateway/passport/poll-token?sid=<hex>
write ~/.meituan-catpaw/auth.json
```

个人（Passport）账号**不返回 refresh token**——妙手自己在该 provider 上标注 `canRefresh: false`——所以 token 过期只能重新扫码。企业（EPassport）账号走 `passport.catpaw.meituan.com` 的 device code 流程，会返回 refresh token。

### 取消传播

宿主 `AbortSignal` 会传入模型流、登录、四个工具与 `acquire()` 排队/维护等待；doctor 的健康检查与原生工具发现把它传入 `ping`、`server.info`、`agent.status`、`agent.getAvailableTools` / `server.configure` 等已接线 RPC。原生工具发现内部单飞共享，每个等待者独立取消并保留精确 abort reason；停止、挂死恢复与自拉进程自然退出都会重置该进程的发现状态。模型流中止会断开 SSE，并在已知 `conversationId` 时补发 `agent.stop`。App 本地服务发现本身尚未消费宿主 signal，底层 GET / `server.info` 探针只受自身超时控制；doctor 可通过 `untilAborted()` 停止等待，但后台发现任务仍会按自身超时继续。

## 验证

四层验证清单（单元 → 打包 → 安装 → GUI）见 [VERIFY.md](VERIFY.md)；版本变化见 [CHANGELOG.md](CHANGELOG.md)。

```sh
cd <repo>
node --test                        # 全部用例，不联网；spawn 夹具用例由环境探测把门，CI 全量运行
dsh headless --patch ./examples/headless-catpaw.yml "只回复两个字：你好"

# 安装形态（= 用户 `dsh plugin add` 之后的样子）：打包、装进一个临时 DSH profile、
# 组合配置、跑一句真模型调用、走一次真实工具调用、让 doctor 自检，并确认用的是
# 插件自带的那份 catpaw-cli
./scripts/verify-bundle.sh           # 加 --offline 只验组合不调模型
./scripts/verify-package.sh          # 只验打包本身：不依赖 DSH，CI 每次都会跑
```

期望 stdout 输出 `你好`、退出码 `0`。这条路径加载的就是 `index.js`，和 GUI 走同一份代码。

工具调用可以用一个模型猜不到的输入验证：

```sh
echo -n "nonce-$(date +%s)" > /tmp/probe.txt
dsh headless --patch ./examples/headless-catpaw.yml "用 bash 执行 cat /tmp/probe.txt，把内容原样告诉我"
```

Windows（以及想一次性验完三条路径的场合）直接用验收脚本——它自己起宿主、自己造随机真值、自己断言，失败非 0 退出并打印实际输出：

```sh
node scripts/acceptance-host-tools.mjs
```

它跑通三个场景：纯文本回复（且确认没有误触发工具）、单工具调用（Shell 读临时文件，工具输出与正文都要含文件里的随机值）、双工具并行（同一条消息里两个 Shell 调用分别读两个文件，正文里 A 在 B 之前）。细节与断言清单见 [VERIFY.md](VERIFY.md) 第 3 层的「宿主侧工具调用验收」。

## 常见问题

| 现象 | 原因与处理 |
|---|---|
| 模型选择器里只剩一个模型（当前就是 LongCat-2.5 一条） | 默认的 `hidePaidModels: true` 只展示免费（限时免费）档。要全部：对 agent 说「打开积分模型」，或把行配置里 `hidePaidModels` 改成 `false` |
| 回答只出来一半，或者同一段重复两次 | 1.0.x 的流式 bug（把增量当快照）。1.1.0 起已修；确认装的是新版本 |
| 模型说"我将执行…"但什么都没做 | 它调了妙手自带工具、被拒后开始解释。1.1.0 起默认 `excludeNativeTools: true` 会把这些工具从模型手里拿走；若你手动改过这行，改回 `true` |
| 报 `interaction_pending` | `permissionMode` 停在需要人工确认的模式。设成 `dontAsk` |
| 报 401 / 403，或提示"登录态可能已失效" | token 过期。让 agent 调 `catpaw_login` 重新扫码 |
| 说不清哪里不对 | 让 agent 调 `catpaw_doctor`，它会把 CLI 路径、凭据、网关、模型表一致性、本地服务与生效设置一次列出来 |
| 开了思考却看不到 reasoning 块 | 先确认选的档位是思考档（深度思考/具体等级，不是「关闭思考」）。再让 agent 调 `catpaw_doctor`：「上一次调用」若写着 `思考链 N 字`，说明桥接已收到思考链，是界面折叠没展开（2026-11-12 起 LongCat-2.5 也已提供思考链）；若写着 `已开思考，模型未返回思考链`，才是该轮后端没吐推理，换 DeepSeek 系可稳定看到 |
| 想知道一轮花了多少 token / 积分 | DSH 回合统计里已有（1.6.0 起插件随 `usage` chunk 回传）；`catpaw_doctor` 的「上一次调用」行也带 `积分 N` |
| 任务列表类工具（`todo_write` 等）报 `invalid arguments`（缺 `content`、多了 `subject`/`activeForm`） | 1.7.1 之前 `<tools>` 段的紧凑 schema 只渲染顶层属性，数组元素的字段形状对模型不可见，它按记忆填错字段；且参数报错后没有自纠路径。1.7.1 起 schema 嵌套感知（`array<{…}>`、`†` 标记 strict 对象）+ 参数错误下方附该工具的真实 schema + 工具名归一（`read_file`/`TodoWrite` 等训练惯用名自动落回宿主真名）——确认装的是 1.7.1 |
| 报"catpaw-cli 没有执行权限"（POSIX） | 二进制丢了 +x。插件会自己 `chmod +x` 并重试一次；仍失败再手动 `chmod +x` 那份文件 |
| 报"找不到 catpaw-cli" | 用 `cliPath` 指到你那份二进制；包内自带的是 Windows x64 的 `.exe` |
| 报"平台不匹配"（doctor 的 `catpaw-cli` 行带 ⚠） | 解析到的那份二进制不是给当前平台的。Windows 上装了妙手就自动用它的 `catpaw-cli.exe`；没装（或想换一份）就用 `cliPath` / `CATPAW_CLI` 指过去 |
| 一直转圈，最后超时 | 后端卡住或网络抖动。默认按三层静默判定中止：`byteIdleMs`（600s，socket 完全没字节=连接已死）、`semanticIdleMs`（1800s，只有心跳没有真语义帧=僵尸流）、`hardCapMs`（21600s 进程级兜底）；中止时若已知 `conversationId` 会通知后端停止。可调 `timeout.byteIdleMs` / `timeout.semanticIdleMs` / `timeout.hardCapMs` |
| 长会话后模型忘了前面说过什么 | 1.8.0 起会话连续性默认开：历史留在 CLI 的磁盘会话里，后续轮只发增量，不再受 12 万字符单轮预算截断。仍忘的话先 `catpaw_doctor` 看「上一次调用」——没有 `· 增量续接` 说明这一轮走了全量（改过历史/换了模型），全量路径仍受 `maxPromptChars` 截断；有则看 CLI 自己是否触发了上下文压缩（遥测里的 `压缩 ×N`） |
| 工具结果的中间部分不见了 | 单条结果超过 `toolResultChars`（默认 4000）时保留首尾、省略中间 |

## 已知限制

- 模型请求是本机 `catpaw-cli` 进程，只绑 `127.0.0.1`，只有本机能调。
- 工具调用依赖模型遵守结构化或文本协议。妙手自带的原生工具（23 名内置名单，另加运行时动态发现）在启动 CLI 时就被排除了，所以模型只能走桥接的结构化 `toolCalls` 或标记协议；偶发情况下它仍会吐自己的原生 XML（插件照样解析），或干脆用纯文本回答——后者重发一次通常就成。LongCat-2.5 与 DeepSeek-V4.1-Flash 实测可用。
- 后端偶尔会卡住（不发内容帧）。默认由 `timeout.byteIdleMs`（600s）与 `timeout.semanticIdleMs`（1800s，专抓只发心跳的僵尸流）判定中止，另有 `hardCapMs`（21600s）兜底；中止时若已知 `conversationId` 就向后端发 `agent.stop`，不会一直转圈。
- 个人账号 token 无法自动续期，到期需重新扫码。
- 1.8.0 起同一会话的后续轮只发增量（历史在 CLI 的磁盘会话里），**首轮**与**回退全量**（编辑过历史、换模型/目录/账号、上一轮没跑完）仍会把整段对话渲染进 prompt，受 `maxPromptChars` 截断——所以「同一会话连续多轮」比「每轮开新会话」省得多，长任务尽量在一个会话里做完；`conversationContinuity: false` 可关回每轮全量。
- 会话索引写入前会合并磁盘与本地状态，合并与原子替换都在 `conversations.json.lock` 目录锁内完成（原子 rename 发布、按属主 pid 回收陈旧锁、2 秒超时）；抢不到锁时跳过本次写入而不是覆盖，下一轮照常重试。
- 「安全地给模型开发权」走 DSH 一侧：模型唯一的行动出口是 DSH 注入的工具（结构化 `toolCalls` 或标记块）——写文件经 `dsh_write`/`dsh_edit` 落到宿主的 `write`/`edit`，由宿主会话的审批策略逐个把关。中间态：`exposedNativeTools` 白名单只放**只读**原生工具（读/搜/列举），本地读不绕 DSH、写/Shell 仍在宿主审批之下。全量原生（`excludeNativeTools: false`）或白名单混入写类/网络工具后，无头桥接没有审批界面：`dontAsk`/`bypassPermissions` 下模型对本机直接行动、无任何审批（裸奔），`default`/`plan` 下需要审批的调用停在 `interaction_pending` 无人放行——原生工具＋审批的组合只在妙手桌面端 UI 里存在。doctor 会按实际原生面（白名单/全量 × 只读/非只读/网络）补上 ℹ 或 ⚠ 行。

## 版权与许可

源代码以 MIT 发布，见 [LICENSE](LICENSE)。

**`catpaw-cli` 是美团（Meituan）所有的专有二进制，不随本仓库的 MIT 条款授权。** 主包已不再携带它：二进制只随 `@dsh-catpaw/cli-<platform>-<arch>` 子包分发，在那里只为方便取用；使用与再分发请遵循其所有者允许的范围。本项目引用的内网服务端点同样归美团所有，本许可证不授予你对它们的任何权利。
