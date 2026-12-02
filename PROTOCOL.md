# CLI 事件面与 DSH 映射

这份文档回答一个问题：**catpaw-cli 的 SSE 流上到底有哪些东西，桥接把它们转化成了什么，哪些转化不了、为什么。**

事件目录挖自 `packages/cli-win32-x64/bin/catpaw-cli.exe` 内嵌的事件枚举（`A5`，34 个事件）与直接 `yield` 的四个事件；数据形状以 CLAUDE.md 的实测记录为准。**「实测」= 本仓库跑真实 CLI 见过帧；「目录」= 枚举里有，但在当前配置（原生工具全排除）的流里未必来。**

## 一句话

模型的文字与思考走 `model_chunk` / `model_end`；其余事件是**后端 agent 循环的遥测**——轮次、上下文压缩、重试、原生工具执行、目标/工件状态、交互挂起。桥是薄协议层：正文类事件转成 DSH 的块，遥测类事件不进回答、进 doctor 的「上一次调用」行。

## DSH 侧能承载什么（映射的边界）

DSH 的 llm 缝只认 7 种 chunk、7 种 block（摘自 DSH 类型声明）：

```
chunk:  block-start / text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish
block:  text / reasoning / image / file / tool-call / tool-addition / tool-removal
```

由此得到三条硬边界：

- 思考链 → `reasoning` 块 ✓　工具调用 → `tool-call` 块 ✓（宿主执行，审批在宿主）　token/积分 → `usage` 块 ✓
- **没有 meta/status chunk**：`tool_execution_progress`、`status_update`、`goal_state_update`、`artifact_round_summary`、`round_diff_update` 这类 agent 遥测无法一等公民地渲染进对话——今天只能进 doctor 记录（已实现），一等公民渲染要等 DSH 宿主加通道（见文末路线项）。
- **没有权限请求通道**：`interaction_pending` 无法变成「宿主问用户」，只能报成错误（已实现：报出在等的工具名 + 建议改 permissionMode）。

## rc.5 请求边界与流安全

当前兼容目标为已安装 DSH `0.2.2-rc.5`；以下按本地 rc.5 宿主源码与离线用例静态核对，不代表新增真网络或 GUI 验证。

- 显式 `maxTokens`、`temperature`、`stop` 没有已验证的 CatPaw 映射，桥**忽略**它们（每轮一次 debugLog，`lib/adapter.mjs:436-445`），回合照常发起——早期版本会报 `UNSUPPORTED_REQUEST_CONTROLS` 拒绝整轮，导致设置过 `maxTokens` 的宿主档案拿不到任何输出。桥不广告 `defaultMaxTokens`；模型行自己的 `maxTokens` 仅是目录字段。
- 模型别名先定位到配置中的 canonical 行，再合并该行的线上/落盘元数据；发往 CLI 使用 canonical ID，未知 ID 保持原值。实际发出的 `TokenUsage` 始终同时含 `inputTokens` 与 `outputTokens`，缺侧补 0。
- 工具调用按「解析后工具名 + 键排序规范化参数」签名在**宿主可见块发出前**去重。无名结构化参数帧先缓冲，等后续帧或 `model_end` 给出名字；后续同名结构化调用与重复 marker 名称先暂存比较；流尾 DSML、LongCat、bracket、marker 与 orphan 回收进入共同去重。不同签名的调用都保留；结构化、文本与回收路径都按模型响应隔离，`model_end` 只收尾当前块、不提前清空本响应签名，跨响应同名同参仍作为合法调用执行。
- **隐式响应边界只向前看一个 `model_end`**：`model_end` 后的迟到 `model_chunk` 先缓冲；随后若又来 `model_end`，证明它们属于新响应，先封存旧响应（包括仍持有的 marker）并重置签名，再在新作用域重放；若随后是 `model_start` / `turn_start` / `turn_end` / `agent_end` / 错误 / EOF，则证明是旧响应迟到内容，先在旧作用域重放并去重，再推进边界。无缓冲的重复 `model_end` 仍是旧响应幂等收尾。持有中的 marker 在重置前完成修复、判重或明文报错；跨未完成对象/活跃调用的 marker 边界不拆分 end-pass 跨度，避免收尾遍把同一调用再执行一次。已开始的短原生参数前缀可被唯一兼容的完整 marker 回声折叠；因判重而暂存的原生调用会挡住更晚的未发布调用，保持宿主首次出现顺序。
- 宿主 `AbortSignal` 传入模型流、登录、四个工具与 `acquire()` 排队/维护等待；doctor 的健康检查与原生工具发现把它传入已接线的 `ping` / `server.info` / `agent.status` / `agent.getAvailableTools` / `server.configure` RPC。原生工具发现内部单飞共享，每个等待者独立取消并保留精确 abort reason；停止、挂死恢复与自拉进程自然退出重置该进程的发现状态。模型流中止会断开 SSE，并在已知 `conversationId` 时补发 `agent.stop`。App 本地服务发现本身尚未消费该 signal，底层 GET / `server.info` 探针只受自身超时控制；doctor 可通过 `untilAborted()` 停止等待，但后台发现任务仍会按自身超时继续。

## 漂移即接管（2026-12-01）

模型偶尔不写标记块而写客户端原生调用语法（LongCat XML / 裸 JSON）；网关把它转成结构化 `tool_calls`，CLI 收到后必然在自己的（已被桥清空的）注册表里查找失败，并把伪造的 `Tool "…" not found.` 写进会话消息、下一 turn 喂回模型——模型据此认定工具坏了并无限重试。二进制里没有任何关闭该循环的开关，也没有消息级读写接口可清理，因此对策是**截断**：

- **触发点 `model_end`**：流式阶段只记录候选调用名；`model_end` 收尾块之后（参数已完整、块已 finalize）取消 SSE 流并显式 `agent.stop`。选它而不是首个结构帧，是因为那时参数还在流——首帧即切会把半截命令/半截文件交给宿主；实测 `model_end` 仍比 CLI 校验早 340–600ms，够 stop 往返。
- **已捕获的调用照常交宿主**，随后丢弃该 CLI 会话（映射 forget，需 `sameAccountAsPlan`），下一回合以新会话全量渲染——模型只会看到真实结果。
- **兜底**：`tool_validation_error` 一旦到达立即截断（可能已写入一条伪造记录，但会话随即被丢弃，污染不外溢）。
- **不误伤**：白名单 `exposedNativeTools` 中的名字、MCP 中转外壳 `CallMcpTool` 都不算漂移；标记块协议永远不触发。
- **可观测/自愈**：doctor「漂移截断（名字）」；下一回合注入纠正提醒，要求只用 `<<<catpaw_tool_call>>>` 标记块。
- **两条边界**：① 参数始终不配平的调用不会被修复后执行——该索引改写为一条文本说明（装配器以首个 `block-end` 为最终块，所以半截 tool-call 不会变成可执行调用）；② `model_end` 之后入队的缓冲帧在截断时清空，不在流尾重放。映射在**决定截断时**即删除（`executeCutover` 与干净收尾各一次，幂等），因此中止路径也不会留下指向半程会话的干净标记。

证据：单元测试 `drift-cutover.test.mjs`（含分片参数不被执行、relay 豁免、白名单+连续性、三轮映射丢弃），真机验收 `scripts/probe-drift-cutover-e2e.mjs`（截断帧中无 `tool_validation_error`、次轮无 `conversationId`、第三轮恢复连续性、单步 6–7 秒）。

| `model_chunk` 的 `finished:false` / `model_end.message.finished:false` | 实测 | 后端提前收尾 | 桥记录「后端未收尾」；若该轮**零正文块且零工具调用**，报 `EMPTY_RESPONSE`（可重试）而不是正常结束——否则宿主会当作"模型没话说了"，把回合按 `completed` 关掉，任务看起来就是执行到一半断了。2026-12-01 实测：110 步里 4 次，CLI 日志 `Last response is not finished`。**截断不得豁免该判定**：2026-12-02 又实测到「推理-only + 标记被当成垃圾工具名 → CLI 校验失败 → 兜底截断」这条链，旧代码因 `!driftCutover` 门槛静默收工（`session-b524cf69` 第 24 步）；现规则为只要零正文块且零工具调用就报 `EMPTY_RESPONSE`。**重试必须落在干净上下文**：`dropMapping` 删除映射（而非写脏标记让下一轮 `continue` 回旧会话），否则实测同一步三次重试都复制同一残局 |

## 事件目录与桥处置

**信封形态（双历史形态，已处理事实）**：SSE 帧 `data: {…}` 的业务字段可能**直接在 `event` 上**（旧形态），也可能**包在 `event.data` 里**（新形态 `frame.event` 是对象）；本仓 `lib/adapter.mjs`（~1833–1840 行）已按「`event.data` 是（非数组）对象则用之，否则用 event 本身」两形态兼容（已处理事实，双形态并存系姊妹项目探针 2026-11 记录）。**本仓实测（2026-11-23，beta.57 CLI 三轮探测流）：出现的全是新形态——`frame.event` 嵌套帧、业务字段在 `event.data`；旧形态 0 帧**（形态计数见 `scripts/probe-app-surface.mjs` 输出的「信封实测」行）。

| 事件 | 状态 | 数据（实测/推断） | 桥处置 |
|---|---|---|---|
| `model_chunk` | 实测 | `{content?, reasoningContent?}` 增量；`toolCalls?` 结构化工具调用增量 `[{index, toolCallId?, toolName?, toolParams}]`（`toolParams` 已是增量：首帧带完整身份+已产出的参数前缀，后续帧只带新尾巴）。**`index` 是「本次模型响应内」的序号，下一个 `model_start` 从 0 重新开始**——它不是整个流的调用 id | 正文 → text 块；思考 → reasoning 块；`toolCalls` → `tool-call-delta` 流（**主路径**）。无名帧只累积参数，等名字已知后才向宿主发卡；重复候选先暂存并在宿主可见前去重 |
| `model_end` | 实测 | `message.content[]`（text 块可挂 `reasoningContent`；另有 reasoning 块）+ `toolCalls?`（权威完整列表，元素是**原始 `tool_use` 块** `{type,toolCallId,toolName,toolParams}`——有 `toolCallId`、**没有 `index`**；`toolParams` 为完整 JSON 串）+ `contextInfo.usage` | 权威全文对齐 + 用量；`toolCalls` 为无名帧补晚到名字、补缺失参数尾巴并关闭未闭合工具块；与文本/回收调用按共同签名去重 |
| `model_start` | 目录 | `{turn}` | 计数「N 次模型调用」→ doctor |
| `turn_start` / `turn_end` | 目录/实测 | `{turn}` | 轮边界重置；`turn_start` 计数 → doctor |
| `user_message` | 目录 | — | 忽略（用户消息回声，DSH 已有） |
| `tool_validation_*` / `tool_execution_*` | 实测 | 原生工具循环 | **默认排除原生工具后仍会来**：模型只要产出结构化调用，CLI 就会拿它去（已清空的）注册表查找并失败，随后把 `Tool "x" not found. Available tools: .` 写进自己的会话消息喂回下一 turn（2026-12-01 实测 39 条伪造对 15 条真实，单步 5–9 分钟）。桥的对策是「漂移即接管」（见下节）：`model_end` 截断，`tool_validation_error` 作兜底；两类事件仍计数「原生工具 ×N」+「漂移截断」→ doctor |
| `status_update` / `steer_status` / `queue_update` / `task_*` / `resume_*` / `interaction_interrupt` | 目录 | agent 遥测 | 不渲染，类型记入「未渲染事件」→ doctor（可证明没静默丢过未知事件） |
| `goal_state_update` / `artifact_update` / `artifact_round_summary` / `round_diff_update` | 目录 | 目标/工件/文件 diff | 同上（渲染需 DSH meta 通道） |
| `compact_start` / `compact_end` / `compact_failed` | 目录 | `{from?, to?}` | 后端在自己压缩上下文 → 「上下文被压缩」→ doctor |
| `retry` | 目录 | — | 「重试 N 次」→ doctor |
| `agent_restart` | 目录 | `{label,index,retryCount,attempt}` | CLI 自己重启卡住的轮次（用户体感「重复思考」的来源之一）→「后端自动重启 ×N」→ doctor；同批的还有 transcript 重复调用检测（≥3 次同名同参 → recency 段「不要重复执行」提示（1.12.0 起热签名 ≥5 次升级 ⛔ 停止令）+ 最近一次结果下方挂 `repeatedCallHint` + 漂移型连败（同工具连续 ≥3 次失败）挂 `stalledToolHint` 附成功路径救援 → doctor「重复调用 N 类（最长 ×M）」/「<工具名> 连续失败 ×N」） |
| `agent_stopping` / `agent_stopped` | 目录 | `{conversationId, message}` | agent.stop 的确认回执 → 「后端确认停止」→ doctor |
| `agent_end` | 实测 | `reason`、`totalTurns`、`roundDurationMs`、`roundInfo.creditCost`、`contextInfo` | 结局判定 + 积分 + 轮数；`contextInfo.usage` 做用量兜底（最后一轮没拿到 model_end 时） |
| `agent_error` | 实测 | `error` | 错误（登录态失效会补扫码提示） |
| `interaction_pending` | 实测 | `toolName?`、`message?` | 错误信息带上**在等的工具名**（无头桥没有审批 UI） |
| 无名帧 `result.status` | 实测 | `completed` / `stopped` / `error` / `interaction_pending` | 错误 / 挂起 / 完成 |

## 思考链（专项结论）

CLI 里思考数据有**三个**落点，桥全部接住：

1. `model_chunk.data.reasoningContent`（增量）→ `reasoning-delta`；
2. `model_end.message.content[type=reasoning].text`（权威全文）；
3. `model_end.message.content[type=text].reasoningContent`（text 块上挂思考）。

出口是三条：reasoning 块（DSH 对话里独立成块）、usage 块（token 数）、doctor「上一次调用」行（思考链字数 / `已开思考，模型未返回思考链`）。

所以「DSH 里看不到思考」只可能是三件事之一：**(a)** 该轮模型后端根本没返回 reasoning（doctor 的 `已开思考，模型未返回思考链` 标注，不是桥的锅；**2026-11-12 实况：LongCat-2.5 后端已提供思考链**——此前「LongCat 系不吐 reasoning」的口径作废，该标注现在只在该轮后端确实没吐时出现）；**(b)** 选的推理档位是 off；**(c)** DSH 客户端视图没渲染 reasoning 块。桥接侧没有丢思考的路径。

顺带核过：DSH 的 `usage` 块有 `reasoningTokens?` 字段，但 CLI 后端的 `contextInfo.usage` 只报 prompt/completion/total/cacheRead/cacheWrite（二进制里查无 reasoning 计数字段）——没有可映射的源头，留空是正确行为。

## 有货但渲染不出来（需要 DSH 宿主支持，不在本仓库做）

- **agent 遥测的一等公民渲染**（工具执行进度、目标状态、工件 diff、上下文压缩）：需要 DSH 加 meta/status 块或回合级侧栏；今天这些事件进 doctor，升级宿主后是纯加法。
- **原生工具审批通道**：`interaction_pending` → 宿主权限请求事件 → 批准/拒绝回灌 CLI。今天桥只能报「哪个工具在等」+ 建议改 permissionMode；原生工具＋审批的组合只在妙手桌面端 UI 里成立（README 已知限制、CLAUDE.md 不要做的事）。

## 维护这份文档

- 事件目录以 `packages/cli-win32-x64/bin/catpaw-cli.exe` 内嵌枚举为准：升级 CLI 后重新挖一遍（`strings` 找 `J.AGENT_START="agent_start"` 那段自赋值枚举 + `transformCoreEvent` 附近的 yield 点）。
- 数据形状以实际 SSE 帧为准：`settings.debug` 打开跑一轮，`[dsh-catpaw]` 日志里能看到每一帧。
- 「目录」→「实测」的升级：真实 CLI 上跑对应操作（开原生工具、多轮、压缩、挂起审批），把见过的帧补进表。

## RPC 方法面（`POST /api` 上的 JSON-RPC，不止 start/stop）

agent-sdk 源码（`@catpaw/agent-sdk/dist/index.js`，妙手 App 自己就是拿它驱动 CLI 的）加真机探测（`scripts/probe-cli-surface.mjs`，2026-11-12 beta.57）确认的完整方法表：

| 方法 | 形状 | 桥的用法 |
|---|---|---|
| `agent.start` | `{content, conversationId?, directory, permissionMode, config:{model}, dynamicContext?}`，SSE | 主路径。**`content` 是块数组**：`{type:"text", text}` 恒在；vision 路由（模型行 `supportImage: true`）附加 `{type:"image_url", imageUrl:{url:"data:…", detail:"auto"}}`。**`conversationId` 是会话连续性的开关**（见下节）。**（1.14.0）图片受网关 1 MiB 轮体上限约束**：round 端点的网关对请求体（CLI 脚手架 + 渲染 prompt + 全部图片 base64）封顶 1 MiB（实测 ~1.04 MiB 过、~1.10 MiB 413）；`stream()` 按「prompt 字节 + 图片数」算出本轮每张图的 base64 份额与投影长边（`GATEWAY_BODY_CAP` 等常量，`lib/adapter.mjs`），压不进份额的图丢弃降级为 `[image: …]` 句柄 + doctor「图像未转发」行，绝不发出必 413 的轮 |
| `agent.stop` | `{conversationId}` | 用户停止时同步停后端；模型流被取消时仅在已知 `conversationId` 的情况下补发 |
| `agent.resume` | `{conversationId, resumeMode, userMessage?, mcpToolResults?}`，SSE | 恢复 `interaction_pending` 的会话；对已完成会话实测为空操作（直接 completed），未接线 |
| `agent.status` | `{conversationId}` → `{status: completed\|running\|stopped\|error, permissionMode}` | doctor「上一次调用」行查会话实况；接受宿主 signal |
| `agent.getAvailableTools` | `{workspacePath?}` → `[{toolUseName, toolDescrption(原样 typo), enabled}]`（**返回的是配置生效后的可见面**，不是构建全集） | 1.8.0 动态原生工具发现；内部单飞共享，每个宿主等待者独立取消并保留精确 abort reason。旧 CLI 缺此 RPC（method not found）时保留 legacy 行为，不反复重试 |
| `agent.setPermissionMode` | `{conversationId, permissionMode}` | 会话级切模式（桥按调用传 permissionMode，未单用） |
| `agent.getDirectories` / `agent.updateDirectory` | 会话的目录面：`agent.getDirectories` 必参 `conversationId`（字符串；缺参被参数校验拒：`Invalid parameters … [conversationId] Invalid input: expected string, received undefined`）→ `{conversationId, primaryDirectory, currentDirectory, additionalDirectories}`（本仓 2026-11-23 实测形状） | 未用（桥只传 `directory`）；本仓探针用它读回工作目录（`scripts/probe-app-surface.mjs`） |
| `agent.getAgentConfigs` / `agent.updateAgentConfigs` | 工作区 agent 配置 | 未用 |
| `server.configure` | `{config:{excludeTools?/includeTools?/…}}` → **运行时改写运行中 CLI 的过滤配置，不重启**（真机验证：patch 后 `getAvailableTools` 立即反映） | 1.8.0 补排未发现工具；跟随内部发现控制信号，单个宿主等待者取消不会中断共享发现 |
| `server.info` | → `{name, version: "2.0.0", architecture: "Unified", activeAgents}` | doctor「本地服务」行；接受宿主 signal |
| `GET /ping` | → `{"result":"pong"}`（JSON-RPC 壳，无方法） | doctor 健康探测；接受宿主 signal |

**原生工具实况（2026-11-12 实测）**：beta.57 Windows 构建默认提供 21 个——经典 19 个 + `powershell`（平台 shell；macOS 对应 `bash`）+ `docs_search` / `fetch_docs` / `km_search`（知识库检索，网络出口）。19 名种子排除表挡不住这 4 个，默认配置下模型握着一个无审批 shell（`dontAsk` 全放行）。`excludeTools` 对未知名字宽容（多余的不会报错），所以 23 名并集在任何平台都安全。**2026-11-23 复核（beta.79）**：默认提供 **22 个**——比 beta.57 多一个 `bash`（Windows 构建现在 `powershell` 与 `bash` 并存，且无 `edit`）；23 名并集 + 动态补排仍全覆盖。

默认「全排除」意图下，补排后回读仍确认可见的原生工具会让调用**失败关闭**，不再交给模型。显式 `excludeNativeTools` 数组、`false` 与非空 `exposedNativeTools` 白名单保持用户选择，不自动扩排；旧 CLI 缺发现 RPC 时按上表保留 legacy 行为。

## HTTP 面（App agent server）

除 `POST /api` 的 JSON-RPC 外，App 内置 agent server 还有一条**纯 HTTP 面**（不走 `jsonrpc` 壳）。以下事实记录自姊妹项目 DSH-Catpaw2API 2026-11-11/12 对 App 内 CLI（beta.57 时代）的探针；本仓 2026-11-23 已跑 `scripts/probe-app-surface.mjs` 真机确认其中两条（逐项状态见「说明」列）：

| 面 | 形状 | 说明 |
|---|---|---|
| `x-catpaw-directory` 请求头 | `POST /api` 请求头 `x-catpaw-directory: encodeURIComponent(<绝对路径>)`，agent server 认它作为**工作目录** | 传输层传法，与 RPC 体里 `params.directory` 是**两条面**；中文路径必须 encodeURIComponent（请求头只能 ASCII）。实测：不带目录头时 agent 在它自己的安装目录里干活（列出 `妙手.exe` 等不相干文件）；带目录头时正确列出目标目录文件。**本仓实测（2026-11-23，自拉 beta.57 CLI）：未传 `params.directory` 时头单独生效——`agent.start` 带目录头后 `agent.getDirectories({conversationId})` 的 `primaryDirectory` / `currentDirectory` 均落在头部指定的 scratch 目录** |
| `PATCH /api/admin/config` | HTTP 面（非 JSON-RPC 方法）：body **只写需要的键**；实测只认 8 个键：`model / verbose / mode / timeout / maxTurns / enableSubagent / enableTodos / baseURL` | PATCH **无删键语义**；写不在白名单里的键会「存着不生效」且可能污染（实测误写 `mode:"1024000"` 后续报「不存在的模式」）。姊妹项目探针 2026-11，**待人工确认**（本仓探针刻意不执行写面——会污染用户 App 配置） |
| `GET /api/config` | **无活跃 agent** 时返回 `404 {"error":"No active agent found for config query"}` | 这是**正常态**（如设置页做状态检测时根本没有会话），不是配置失败。正确判定：PATCH 2xx 即成功，读回是加分项，只有「确实读到配置且值不符」才算失败。**本仓实测（2026-11-23）：新拉 CLI、无活跃 agent 时即 404 + 上述 error 体** |

**外部调用 content 形状**：`agent.start` 的 `content` 块只收妙手自定义形状——`{type:"text", text}` 与 `{type:"image_url", imageUrl:{url, detail}}`（后者见上方 RPC 表）；OpenAI 标准类型（`tool_result` / `function_result` / `image`）被 `invalid_union: No matching discriminator` 拒。姊妹项目只试了 OpenAI 形状；**本仓 `image_url` 信封在 App 内置 server 上是否仍收：待确认**（本仓探针只用 text 块，未试 image_url）。

（确认状态小结：`x-catpaw-directory` 头单独生效与 `GET /api/config` 的无 agent 404 已在本仓真机确认（2026-11-23）；`PATCH /api/admin/config` 8 键白名单与污染行为、`image_url` 信封兼容性仍待人工/真机确认。）

## 会话连续性（1.8.0，`conversationId`）

CLI 的会话库在**本地磁盘**：`~/.meituan-catpaw/<uid>/projects/<编码后的 cwd>/<会话uuid>/`（jsonl 转录，真机验证**跨 CLI 进程重启存活**——杀进程重拉，同 id 的 `agent.start` 继续答对先前暗号）。妙手 App 的多轮对话就是这个机制；桥 1.7.x 每轮全量重渲染 DSH transcript 才显得「DSH 里不如妙手顺手」。

- 首轮全量渲染（1.7.x 行为不变），帧里带回 `conversationId`；映射 `{会话id, 已发消息数, 前缀指纹, 合同指纹}` 落盘 `<authPath 所在目录>/dsh-bridge/conversations.json`（100 条上限）。每次写入先持 `conversations.json.lock` 目录锁（一次原子 rename 发布、按属主 pid 回收陈旧锁、2 秒超时），再合并现有磁盘条目、经唯一临时文件原子替换；抢锁超时则跳过本次写入而非覆盖，下轮照常重试；
- 后续轮 `agent.start` 带 `conversationId` + 只发新增消息（工具结果 + 新用户消息；**跳过 assistant**——CLI 库里有模型自己那份）；合同变了附带 `<context_update>` 替换段；
- 回退条件（任一命中 → 新会话 + 全量渲染）：前缀指纹不符（DSH 编辑过历史）/ 历史变短 / 模型、permissionMode、目录、账号任一变化（都在键里）/ 上一轮没跑完且后端**什么都没做**（见下节三路判定）；
- 收益：长会话的每轮上传从 O(总长) 降到 O(增量)、后端提示词缓存与 CLI 自身的 `compact_*` 压缩第一次有跨轮机会、120K prompt 截断不再吞旧消息、DSH 重启后（映射落盘）会话能续上——最后一点连妙手 App 自己都没有。
- 代价与边界：模型看到的「历史」以 CLI 会话库为准（DSH 侧编辑 assistant 消息不会反映给模型，编辑 user/工具结果会——它们走增量重发）；`conversationContinuity: false` 回到每轮全量。
- 辅助请求不参与续接（rc.5 对齐）：`GenerateOptions.purpose` 非空的请求（摘要 / 标题 / 评测等）不是用户这条会话，它强制走 `fresh`（`reason: "auxiliary"`），在自己的 CLI 会话里跑；映射既不读也不写——失败 / 中止不清主映射，成功也不覆盖主映射。否则一次摘要请求就会把主会话的增量基线换成别人的前缀。

### 未完成回合的三路恢复（1.18.x，`planDirty`）

「上一轮没跑完」不再直接等于「新会话」。终点相同的三种断法在后端留下的痕迹不同，重放它们的代价也不同，所以 `lib/conversation.mjs` 的 `planDirty(entry, list)` 先验前缀仍可用，再按「后端已经做到哪一步」分三路：

| 上一轮留下的证据 | 决策 | `reason` | 为什么不能全量重渲染 |
| --- | --- | --- | --- |
| 有工具调用块进入过执行（`sideEffects !== "none"`） | `resume` | `dirty-side-effects` | 重放会把同一批副作用再放一遍 |
| 无工具执行，但正文/思考已进后端会话（`partialCommitted === true`） | `continue` | `dirty-partial` | 重渲染会让用户看到重复的正文 |
| 两者皆无 | `fresh` | `dirty` | 没有可保的东西，与 1.18.0 前一致 |

- **前缀仍可用的前置条件**：`backendSessionAlive === true`、`conversationId` 非空、`sentCount` 不超过现存 transcript、`boundaryHash` 相符（`boundaryHash` 缺省时按 `sentCount` 截断）。任一不满足直接落 `fresh`——`dirty` marker 配一份被编辑过的 transcript 不是增量，`sentCount` 超过现存消息的 marker 按过期处理。
- **marker 由谁写**：`lib/adapter.mjs` 的 `markDirty(cause)` 在失败路径（`error`）与流式停止路径（`stopped`）落盘，字段全部来自本轮真实计数——`sideEffects` 看 `emittedToolBlocks`，`partialCommitted` 看 `emittedChars.text + emittedChars.reasoning`。没有 `conversationId` 时仍然 `forget`：不可寻址的 marker 永远续不上，留着只会让下一轮以为能续。
- **`backendSessionAlive` 的口径**：写入路径上它恒为 `true`（能写 marker 就说明断开那一刻 id 还可用）。它是给「CLI 明确回报会话不存在/已过期」这类将来路径留的否决位——一旦有地方能证明 id 不可寻址，把这一位写 `false` 就自动退回 `fresh`，不需要改 `planDirty`。
- **续接时要告诉模型**：`RECOVERY_NOTES` 随请求各带一句——`resume` 说明工具已执行、不要重复调用，`continue` 说明正文已写出一部分、从断点续写。这两句只说「上一轮怎么结束的」，不复述内容，模型仍以 CLI 会话历史为准。`index.js` 导出同一份常量，宿主侧文案不会与桥各写一套。
- **对用户可见**：`catpaw_doctor` 的续接行分开显示「续接（工具已执行）」与「续写（正文已落）」，不再一律报「重新开始」。


## 工具调用的两条路（为什么结构化是主路径）

CLI 把模型的工具调用解析成结构化事件：model_chunk.toolCalls 携带增量（toolParams 已是新尾巴），model_end.toolCalls 携带权威完整列表。桥直接把它转成 DSH 的 tool-call-delta 流——模型每产出几个参数字符，宿主就能开始渲染工具卡片。这是主路径。

文本标记块是兜底，两路可同时出现：同一逻辑调用按「工具名 + 规范化参数」签名在宿主可见前去重，不同签名的结构化与文本调用都保留。**（1.10.0 前）**文本路径必须等整个标记块吐完、括号配平、JSON 解析完才能显示，而结构化路径在第一个参数字符到达时就能显示。实测同一个调用，结构化路径需模型产出 16 个字符即可见，文本路径需 120 个字符（整个标记块）——约 7.5 倍差距。**（1.10.0 起该差距基本抹平）**：标记路径改为随写随出（渲染顺序第 9 条）——调用卡在**名字值闭合帧**（开卡点 ~41 字符）就开、参数原文随写随出，门控层帧成本 p50 0.3µs（1.13.0 门控加固：快照流快路径 + 有界深度工具块 + KMP advance-on-added；毫秒级目标 100× 余量）；结构化路径仍略早（16 字符，第一个参数键到达），但两路首卡差距从 ~7.5× 缩到 ~2.5×。

## 工具目录的承载（`<tools>` 段，1.15.0 起 schema 保真）

DSH 用 `options.tools` 把工具定义交给 provider，但 CLI 没有对应的结构化工具目录请求字段，所以桥把目录写进 prompt 的 `<tools>` 段，参数用压缩写法。**写进去的形状必须和宿主要校验的形状同构**——宿主校验的是 `@deepseek-ai/dsh-tools` 编译出的 JSON Schema，而模型的唯一依据是这段文本：

| 宿主 schema 写法 | `<tools>` 里的呈现 | 依据（`dsh-tools/src/schema.ts`） |
| --- | --- | --- |
| `oneOf: [{type:'string'}, {type:'null'}]` | `string|null` | 可空参数（`file_text`、`view_range`、`timeout` 等）——「可省略，也可以给值」 |
| `type: ['string','null']` | `string|null` | 同上，类型数组形式 |
| `const: 'stdout'` | `string=stdout` | 固定值参数（工具输出的 `kind` 等），模型不该写别的值 |
| 无 `properties` 的 `object` | `object` | 键名自由的字典（如 `workflow.args`）；写成 `{}` 会被模型读成「不接受任何参数」 |
| `properties: {}` | `{}` | 真正无参的工具（`cordis_*`），arguments 直接写 `{}` |
| `type: 'json'` | `any` | 任意 JSON |

`a|b`（枚举 / 可空）、`string=值`（固定值）、`object`（开放对象）、`{}`（无参）四种记号在 `<tools>` 段头有图例，写在工具表之前。1.15.0 之前这里有三处失真：`oneOf` 被原样落成 `oneof` 记号、`const` 被整个丢掉、开放对象与无参对象都渲染成 `{}`——模型的参数错误有一部分根因在此（与 1.7.1 修 `todo_write` 嵌套形状同类）。

## 工具更新通道：为什么不声明 `toolUpdate`（rc.5 对齐）

宿主对「工具目录变了」有两种承载方式，由路由声明的 `toolUpdate` 选择（`@deepseek-ai/dsh-llm` 的 `content.ts: projectToolUpdates`）：

| 声明 | 宿主行为 | 对桥的代价 |
| --- | --- | --- |
| 不声明（**当前选择**） | 剥掉所有 developer 消息、去掉 `deferLoading` 标记，工具一律「立即可用」全量投递 | 无。桥每轮把 `options.tools` 全量写进 `<tools>` 段，形状与宿主校验的 schema 同构 |
| `in-history` | 用 `toolHistory` 快照折叠声明，developer 消息里的 `tool-addition` / `tool-removal` 块按序激活 / 撤销 | 桥得提供 header 里的工具声明快照并在 prompt 里渲染增量块；快照缺任何一条 update，宿主直接回落成「剥 developer 消息」——白声明，还多一条会静默失效的路径 |
| `addition-only` | 同上，但 `tool-removal` 被宿主丢弃（工具只能加不能撤） | 桥的工具目录是**可减的**（App 关掉后它的工具就消失），与「只增不减」直接冲突 |

结论：**保持不声明**。桥的工具目录本来就是「每轮全量替换」（`catalogFingerprint` 只用来判「变没变」），这正是「不声明」这条通道的语义。因此：

- `lib/prompt.mjs` 里 `[tool available: X]` / `[tool removed: X]` 两个渲染分支是**前瞻性保留**——当前宿主下 developer 消息到不了桥，它们不会触发；将来若真声明 `in-history`，这两段就是现成的接收端。
- `toolHistory` 不需要消费：宿主只在 `toolUpdate` 非空时才读它，不声明这条通道就整条不启用。
- 未声明时，`agent.ts` 在「工具集变化」的那一轮会让请求序列重新开始（`startsRequestSeries`），也就是系统提示重放一次。这是宿主写明的行为，不是缺陷，代价就是那一轮多花一次前缀。

## 图片计量口径（`imageRequestPricing`）

宿主用 `priceImages` 在请求前估算图片成本，把 `visualTokens` 与 `text` 的 token 累加进路由用量（`route-pricing.ts`）。桥按 CLI 自己的记账口径回答：**一张图恒为 2000 visual tokens**（常量 `IMAGE_VISUAL_TOKENS`），`offloaded` 的图（宿主已换成文本句柄）为 0，纯文本路由返回 `undefined` 让宿主用它自己的启发式。

不要按 `IMAGE_SIDE`（1536）把它换算成像素估算：CLI 收的是**固定单价**，估算得"更精确"反而和后端账目对不上。

## 渲染顺序（1.7.5 起，对齐 dsh-agnes-connect / pi-ai 的形状；1.8.2 时间序修订）

宿主 `BlockAssembler` 的契约（`@deepseek-ai/dsh-llm` 的 `assembler.ts`）：块按**首次出现下标序**渲染；`block-end` 携带整块最终内容、首次关闭即权威（对已关闭下标的 delta 与重复关闭直接忽略）；`usage` 之后才是 `finish`。桥据此保证：

1. **每块一个稳定下标，首次出现时分配，全程不复用。** 每个连续的正文 / 思考段落各占一个块（首次增量到达时惰性创建）、每个工具调用一个块；**每响应无块数上限**，块按流中的真实时间序排列（`[reasoning][text1][call1][text2][call2]` 这类交错原样保留），下一个响应从新下标继续。
2. **增量永远路由到自己块的下标**，块与块可以交错流。**实时路由**（流式 `model_chunk` 增量）：一段正文 / 思考只有当「最近创建的块」是同类且仍开着时才延续该块；一旦之后开了异类块（例如调用块），下一个同类的实时段落就开**新块**，不会绕回去续旧块。settle（权威 `model_end` / `turn_end`）路径则路由到**最近一个同类且仍开着的块**，晚到的尾巴合并回去、不会在已定稿的调用卡后面重开块。块间交错互不关闭——宿主按下标还原顺序。
3. **收尾按响应的下标顺序**：`model_end` / `turn_end` / 下一个 `model_start` / 流尾，把该响应还开着的块按 0,1,2… 顺序发 `block-end`（每个 end 携带整块内容）。标记路径的随写随出调用例外：配平即闭合（各占独立下标），所以它们的 end 可以先于正文块的 end 出门——宿主按首次出现序渲染，首次出现序不受影响。
4. **同一 delta 帧内思考先于正文、正文先于 toolCalls**（pi-ai 对「一个 delta 同时带思考与正文」的规矩；1.8.2 时间序修订下思考与正文各占独立块，本条仍保证帧内的首次出现顺序为 思考 → 正文 → 调用）。
5. **settle 跨度按响应推进**（`model_start` / `model_end` / `turn_start` / `turn_end` 四处 `settleMarks`）：`model_end` 的权威全文只与**本响应**的通道文本比较（必须是以它开头的前缀关系，改写不回补）；缺 `model_start` 的第二个响应不再拿整轮文本比，尾部不丢。`turn_start` 在重置前先推进，避免下一响应的权威尾把本轮尾巴当成跨响应后缀。
6. 终端顺序：所有 `block-end` → `usage`（有则）→ `finish`。
7. **（1.8.1）思考块不带前导空白。** LongCat 后端的思考流以裸换行开头（`"\nI made a mistake…"`，`model_chunk.reasoningContent` 与 `model_end` 权威全文都带）。宿主折叠的思考行按块的**第一行**做摘要（`ReasoningRow` 的 `firstLine`），前导换行让摘要恒空 → 思考结束后留下一条无文字的 24px 空白条（用户要点开才看得见内容，现场就是任务流里「思考完毕/运行命令后出现的空白」）。桥在**新开**的思考块的首段剥掉前导空白（`publish` 层，只对开新块的第一个 piece；段内换行保留；**新开的正文块则原样保留尾部的散文，不剥**）；**通道层（`TextChannel`）保留原文**——settle 的权威全文比对（第 5 条）两边同含前导换行，前缀关系不受影响。纯空白的思考段直接不出块。
8. **（1.8.1）裸 JSON 调用候选。** 同一现场的另一半：模型反复**忘记标记块**，把调用写成裸 JSON 数组 `[{"name":"dsh_bash","arguments":{…}}]`（思考文本里的 "I keep forgetting the marker block" 序列），旧行为是调用直接丢失、模型重写同一调用。`MarkerGate` 现在在未发布尾部里把「前一字符不是标识符的 `[`」立为候选（`rawCallVerdict`，只审**首元素**：对象且带 `name`/`tool`/`toolName` 键才算调用形；否则/空数组/超 `RAW_CALL_CAP`（32KB）判散文放行）；候选在判定未定或数组未配平时**整段悬置**（不半打印），配平后走 `parseToolCalls`——名称须能解析到**本轮工具表**才发块，否则整段放行回正文；裸 JSON 只有与已发结构化调用**同签名**时才当回声吞掉（`markRawDiscard` / `flush(dropRaw)`）；不同签名仍作为独立调用解析，两路可以并存。悬置发生在 gate 层，通道与 settle（第 5 条）均按原文工作；发出的块遵守第 1–6 条的全部不变式（`adapter.test.mjs` 的 `assertHostOrder` 覆盖）。
9. **（1.10.0）标记块调用卡随写随出。** 兜底路径不再「等整块配平 + 整段 parse」：`extractStreamingCalls` 逐对象发 open/args/close 事件——**卡片在名字值闭合帧（开卡点 ~41 字符）就开**（不再是整块 ~120 字符），参数原文随写随出（`argumentsDelta` 增量），配平帧按 `JSON.stringify(parsed.arguments)` 归一收尾（与旧 `emitToolCallBlock` 输出逐字节一致，close span 与 `extractCompletedCalls` 逐字节一致）。未配平对象（输出上限截断）在 `model_end`/流尾由 `settleLiveMarkerCalls` 走 `repairTruncatedJsonArgs` 修成可解析参数并注册签名，end pass 不再重发；重复 `model_end` 不重修复、不重开卡。门控层 O(1) 帧成本（W1 纯正文 p50 0.3µs；tool-mode 128K 块 4.7µs 亚线性封顶；快照形态 11.2µs，`scripts/bench-gate.mjs` 钉死）：分块存储 + 128 字尾窗、KMP 前缀轨、frontier 游标、`RawVerdictState` 逐字增量判定（与参考 verdict 逐前缀差分钉死，含「候选 span 超 32KB 当帧释放为散文」的 cap 语义——释放发生在 span 越 cap 的**那一帧**，不是配平帧）。结构化 `toolCalls` 在场时，重复 marker 名称先暂存，规范化比较后只抑制同签名卡，不同参数的同名调用仍按到达顺序保留。无名配平对象（无 name 键）**不开卡**，因为桥不发布没有可执行工具名的卡；由「无法解析」短注 + doctor「标记块解析失败」承载，模型下一轮重写。结构化无名帧走另一条路：先缓冲参数，等后续帧或 `model_end` 给出名字后再发。

10. **（1.18.1）近失配开标记也配对。** 实测（2026-12-01，`session-737b0b9a`）：模型偶尔把开标记最后一个 `>` 写丢，写成 `<<<catpaw_tool_call>>`（21 字符）。近 6 小时的转录里，145 个含标记的助手正文块中 **11 个是这种半截形式、3 个是孤儿闭标记**，且这些样本**没有伴随结构化 `tool_use`**——配不上对就双重失败：残片当正文印给用户（即用户报告的「半括号/非正文内容流入正文」），同时调用整体丢失。修法：`MarkerGate` 把该近失配形式登记为同一 close 的第二种 open，选择时**同偏移取更长的 open**（完整标记永远优先）；若近失配先被识别、而紧接着到达的正文首字符是 `>`，把它并回标记（升级成完整形式，不打印那个 `>`）；近失配始终等不到 close 且 body 超过 `RAW_CALL_CAP` 时整段退回正文（既不无限悬置、也不静默丢弃）。

11. **（1.18.2）残片不回灌。** 模型偶发写出配不上对的标记残片（`<<<catpaw_tool_call>>`、孤儿闭标记、裸 `catpaw_tool_call>>>`）。这类残片一旦进入 CLI 自存的历史，后端会在后续每轮把它当"示范"回灌，模型模仿 → 失败 → 重试 → 再模仿（实测会把偶发变成常发）。桥的处理：发射侧按块统计**未配对**残片（完整配对块是正常调用形态），命中即**隔离该 CLI 会话**（丢弃映射，下轮新开会话）；同时渲染历史时对助手正文/推理做 `scrubProtocolResidue` 兜底（工具结果不 scrub——文件内容可能合法包含该字符串）。doctor 行「协议残片 ×N（会话已隔离）」，下一轮注入纠正提醒。

旧设计（1.7.4 及以前）是「至多一个开块」：新块必须等旧块闭合。它把第 2、3 条做反了——晚到的正文尾巴会关掉还开着的调用块（end 带着截断参数先出门、权威尾巴再也进不去，只好开第二张卡片），再在调用卡后面新开文本块；思考尾巴同理。1.7.5 起这批错序全部按上面的不变式纠正，`native-toolcall.test.mjs` 的 4 条回归用例钉住（文本尾回原块 / 无 model_start 的按响应 settle / 部分参数调用不被正文冻住 / 思考尾不回落到正文后）。

**（1.8.2 时间序修订）** 取消 1.7.5 的「每响应至多一个 reasoning 块、一个 text 块」上限：每个正文 / 思考**段落**各占一个块，按流中真实时间序排列（`[reasoning][text1][call1][text2][call2]` 原样保留）。settle 路径「晚到的尾巴回到最近同类开块」的不变式不变，四条回归里 **文本尾回到原块 / 思考尾回到原块（settle 路径）** 两条仍成立；另**新增**「实时段落开新块」用例：调用块之后实时到达的正文 / 思考段开自己的新块，不再合并回旧块。

**（顺序的三层归属——别把宿主分节当成桥的 bug）** 上面 1–9 条只约束**块流层**（provider 发出的 `reasoning`/`text`/`tool-call` 块的先后）。用户看到的「顺序」其实是**三层叠加**，只有第 ①层归本插件：

① **块流（provider = 本插件）**：块的先后 = 真实时间序。已在真实妙手会话（LongCat `10002544`，`session-031b5d71…` 解出 81 zstd 帧 / 146 事件）验证：9 条 assistant 消息里 30 个 reasoning 块**交错**在 22 个 tool-call 之间、text 恒在后，**未重排**（思考没有全部前置、正文没有全部后置）。加载技能 / 任务表 / 开子智能体 / 下载等**都是同一个 `tool-call` 块类型**，只是 `name`/`arguments` 不同，故第 ①层对它们**统一**按时间序出块，无需逐个特判。

② **宿主 client 分节（DSH，不在本插件）**：宿主把 assistant 消息投影成「宿主拥有的节点模型」——tool-call 块**离开** assistant 行、各成独立 tool 行（`dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx` 的 `case 'tool-call': break`）；折叠节节点由 `turn-process.ts` 造、`chat-snapshot-builder.ts` 的 presentation 通道负责**定位与呈现数据**，`process-groups.ts` 把 process 行收成「可折叠 step run 组 + Think 行（**每个思考块各一行**，非固定一条）」。分节**成员归属**的键是**节点 kind + 组树位置 + 回合相邻**，**从不是工具名**（但宿主确实用工具名做**组标题/图标分类** `activity(name)` 与 **subagent 计数**，只影响显示文案、不影响成员归属）；所以「所有工具卡归进一个固定节 / 思考钉成 Think 行」是**纯宿主 client 行为，provider 零控制、本插件改不动**；节**内部**仍按 event-seq 保时间序，故第 ①层的相对顺序被尊重、只是「逃不出」宿主的分节。宿主侧想摊平：把宿主「工作步骤展示（work details）」设成 `verbose`（`presentation-policy` 的 `stepGrouping:'none'`）即取消 step run 分组——是宿主 UI 偏好，不是 provider 的事。

③ **重复同名同参调用（模型 + 宿主，桥只能 nudge）**：桥是纯 provider（`prepareCall` 只出 `{model, stream}`，工具由宿主执行），**挡不住**宿主重跑同一调用。早期会话的重复热点是 `pwsh "Get-Location" ×4` 与 `glob(tang-poets) ×3`；2026-11-16 的「重复调用 ×13」会话实测出更重的形状：单个 read 签名 ×62（同一文件反斜杠/正斜杠两种写法 ×62+×34）+ 路径拼写逐次退化（`Csh\…`、`C:\Users\sworld\…`）的漂移连败 + 思考链涨到 44K 字。1.12.0 起 nudge 是三层（`lib/prompt.mjs`）：`callSignatureCounts`（`repeatedCallSignatures` 底层）≥3 次 → ① recency 段重复调用行（热签名优先、最热 ≥5 次升级 ⛔ 停止令）+ ② **结果挂接** `repeatedCallHint`（挂在该签名**最近一次**工具结果下方——循环中的模型读的是结果不是 recency 段）+ ③ **漂移捕获** `stalledToolStreak`（同工具连续 ≥3 次失败即在最后一个错误结果下挂 `stalledToolHint`，附「之前成功用过的路径/参数写法」供原样复制——漂移循环里每次调用都是新签名，精确计数结构性看不见）。doctor「上一次调用」记 `重复调用 N 类（最长 ×M）`（单类 `重复调用 ×M`——旧口径 ×N 是类数不是次数）与 `<工具名> 连续失败 ×N`。硬挡第 N 次同名同参调用**不安全**（文件改动后重读同参是合法的、字节同参无法区分），故桥只做到 nudge，彻底要宿主执行侧去重或模型不重发。**宿主可见前去重**：签名 = 解析后工具名 + 键排序规范化参数。结构化 `publishedCallFingerprints` 每响应重置；无名结构化帧先缓冲参数，等后续帧或 `model_end` 给出名字后再发。首个同名调用可随写随出，后续同名结构化调用与重复 marker 名称先暂存，参数可规范化比较后，重复项在 `block-start` / `tool-call-delta` 前抑制，不同参数的同名调用按到达顺序保留。流尾 DSML、LongCat、bracket、marker 与 orphan 回收进入共同签名去重；结构化与文本两路的不同调用都保留。闭合标记孤儿块成功回溯记 `orphanRescues`，没有可执行调用则记 `orphanLost` 并在正文给明文提示。文本/回收路径与结构化路径共用按模型响应隔离的签名；`model_end` 只收尾块、不提前清空本响应签名。抑制与非法名字分别记 `duplicateCallsSuppressed` / `malformedCallsSuppressed`，均进 `telemetryBits`。跨响应重复仍只 nudge，桥不越权。

## 附件丢弃与静默失败口径（1.17.0）

模型的输入是「文本 + 图片字节」。任一附件没进请求时，桥要让**两端都看见缺口**，而不是当作从来没有这张图：

- **正文侧（给模型）**：`[image: 文件名]` 句柄仍在，并追加一句「本轮 N 张图片因…未随轮转发，只能看到 [image: …] 文件名句柄。」——否则模型会对着文件名假装看过图。
- **doctor 侧（给人）**：`lastCall.detail` 追加 ` · 图像未转发（原因）：文件1（1.2MB）、文件2…`（最多列 3 个，仅在知道字节数时带体积）。

`reason` 只有四个，新增前先确认文案分支（`lib/adapter.mjs` 的 `whyReasons` / `whyTextReasons`）：

| reason | 触发 | doctor 文案 | 正文文案 |
| --- | --- | --- | --- |
| `oversize` | 原图或投影超出网关 1MiB / 每轮预算 | 超网关 1MiB 请求上限 | 体积超出网关 1MiB 请求上限 |
| `mime` | MIME 无法转码（如保留 alpha 的 webp） | MIME 不可转码 | 格式不受支持 |
| `budget` | 逐级降质（ladder）也用尽字节预算 | 超网关 1MiB 请求上限 | 体积超出网关 1MiB 请求上限 |
| `read-failed` | 宿主能读却读不出来（抛错 / 空字节 / 两条投影都失败） | 附件读取失败 | 附件读取失败 |

`read-failed` 的判据是**宿主具备读图能力**（`imageStore.readImage` 或 `readImageRequest` 存在）。宿主没有附件存储属于「不支持图片」，不是失败：按跳过处理且**不记**——否则每轮都会刷一条误报（`image.test.mjs` 有断言钉住）。

同一原则适用于 `catch`：**清理 / 锁恢复 / 进程终止**类异常有意静默（日志噪音无收益，不要加 `console.warn`）；凡是「用户要的东西没送到模型或宿主」的丢弃都必须有痕（doctor 行、`lastCall.detail` 或 telemetry 计数），不得静默丢弃。

## 超时与断流分类（1.18.0 后，发射时选码）

后端「不再吐字」有多种成因，宿主对它们的处置必须不同：`TIMEOUT` 会**整步重跑**，重跑一次已执行过工具的回合等于把副作用再放一遍。故桥只在「零进展」时报可重试的码。

| kind | 判据（`classifyTimeout`） | 发射码 | 宿主行为 |
| --- | --- | --- | --- |
| `silence` | `semanticFrames === 0` 且零字节（`sawAnyData === false`） | `STREAM_CLOSED` | 不重试 |
| `stall` | `semanticFrames === 0` 但有字节（仅心跳/生命周期帧） | `STREAM_CLOSED` | 不重试 |
| `interrupted` | `semanticFrames > 0` 且 idle 计时器到点 | `STREAM_CLOSED` | 不重试 |
| `budget` | `semanticFrames > 0` 且总计时器到点 | `TIMEOUT` | 不重试（步骤 5 另行决定是否续跑） |

- **掩码**：`retryableCodes` 现在是 `rateLimit` / `server` / `transport` / `empty`；`TIMEOUT` 与 `STREAM_CLOSED` 都已出列。
- **字节与语义两口径**：`sawAnyData` 是**字节级**（`reader.read()` 返回非空 chunk 才置位，`done === true` 的空返回不置位——「响应头到达即关闭」因此落在 `silence` 或既有 `EMPTY_RESPONSE`，不会被误判 `stall`）；`semanticFrames` 只数 `SEMANTIC_FRAME_TYPES` 里的 12 种真语义帧，`message_start` / `message_stop` / `ping` / `status_update` 这类生命周期帧只算 `frameCount`。
- **`touch()` 反转**：任意 typed 帧都刷新 idle，而不只是文本增量——`tool_execution_progress` 让一次 >5 分钟的长工具保持存活。
- **transport 家族同构**：`classifyTransportFailure({ semanticFrames })` 在流内 `catch` 处做同一次判定，`semanticFrames > 0` 的 socket 死亡改写为 `STREAM_CLOSED`(`interrupted`)，`message` / `cause` 保留 transport 原文；零进展仍是 `TRANSPORT`，可重试。
- **kind 不上 wire**：区分只进 `failure` 的 `meta` 与 `doctor` 行（`[kind=… frames=… semantic=… bytes=…]`），错误文案不改写用户可见措辞（`interrupted` 仍是「断流」）。
- **选码时机**：计时器与流内 `catch` 都在**发射那一刻**读计数器取值，而不是事后读共享字段——两处「码被改写」漏洞就是这么冒出来的（握手 `catch` 把 `STREAM_CLOSED` 降级成 `TRANSPORT`、后端错误合并丢 `kind`），判别点是：**任何 `catch` / `merged` 包装都不得把 timeout 家族映射回可重试码**。

### 步骤 4/5 的前置要求（现在就当验收条件）

`interaction_pending` 不计进展（它是「回合停下等人」而非「后端在干活」），但由此产生一个必须显式处理的角落：回合先产出 `model_chunk`、再进入审批等待、总计时器到点 → `semanticFrames > 0` → `kind=budget`。

- **续跑路径先查「是否停在 `interaction_pending`」**：是则**重新呈现审批提示**，不得按 `budget` 自动续跑——否则会去「续」一个正在等人批准的回合。
- **过渡期消息区分成因**：用 `lastFrameType` 区分「等待审批期间超时」与「预算耗尽」，两种文案不能合并成一句。
- 审核通过后再决定是否引入 `agent.resume` 续跑；该 RPC 对已完成会话实测为空操作，未接线。

## 终止路径保留正文（第 ① 步，宿主侧需重打包才生效）

分类只决定「发哪个码」，还有一条与码无关的硬要求：**任何终止路径都必须固化已经生成的正文**。此前只有一条路径做到了——用户在流中按下停止（`signal.aborted`），宿主才把已收到的块落成 `assistant/message`（`interrupted: true`）；后端报错、断流、预算耗尽三条路径都直接抛错，用户已经看到的文字和已经发出去的工具调用一起消失，下一轮只能从头再来。

| 终止路径 | 1.18.0 前的落盘 | 现在 |
| --- | --- | --- |
| 用户中止（`signal.aborted`） | `assistant/message`（`interrupted: true`） | 不变 |
| 流内异常（`catch`，已开流） | `assistant/attempt` | `assistant/message`（有内容）/ `attempt`（无内容） |
| `finish.kind === "error" \| "aborted"` 且不再重试 | 直接 `throw` / `throwIfAborted()`，什么都不落 | `assistant/message`（有内容）/ `attempt`（无内容）后再抛 |
| 仍要重试的失败 | `assistant/attempt` | 不变（重试会重发这一步，这次尝试不该成为历史） |

- **判据是「有没有内容」而不是「谁喊停的」**：`.asar-src` 里的宿主源码（`dsh-agent-loop/src/agent.ts`）把三条路径统一交给私有方法 `settleUnfinished(live, request, turn, step)`：`live.interruptedBlocks()` 非空就落 `assistant/message`（带 `usage` / `stream` / `replayState`），为空才退回 `assistant/attempt`。
- **停止原因不新增字段**：`assistant/message` 的 payload 是封闭形状（`turn` / `step` / `message` / `stream` / `usage` / `interrupted`，由 `dsh-session` 校验），而两种成因在日志里已经可区分——`turn/end` 为 `{ kind: "aborted", reason }` 即用户中止，为 `{ kind: "error", error }` 即失败。加 `stopCause` 之类的同义字段只会逼出一次会话格式迁移，故以 `turn/end` 为准。
- **生效边界**：`.asar-src` 是宿主 `app.asar` 的源码镜像，安装目录里只有 `app.asar`（内含 `@deepseek-ai/dsh-agent-loop/lib/index.js` 编译产物），没有 `app/` 未打包覆盖层。这处改动**要重新打包 `app.asar` 才生效**；源插件侧（`lib/conversation.mjs` / `lib/adapter.mjs`）的改动不受此限，装好即生效。

## 后端重试有限且可见（第 ⑤ 步）

CLI 会在**它自己**那一层重跑：`agent_restart`（卡住的轮次被重启）与 `retry`（transport 级自愈）。两者对用户是同一件事——「后端不吭声地从头开始」——所以共用一个预算，而不是各记一本账。

- **可见**：每次重试先发 `emitStatus({ kind: "backend-retry", attempt, max, source })`。当前宿主的 yield 面只有 text / reasoning delta 与终止 `finish`，故可见性落在**正文里的短 blockquote**：`> 后端本轮无实质进展，已自动重启（第 N/M 次）；已生成内容保留。` 同一事实另进 `doctor` 的「上一次调用」行（`后端重试 X/Y`）。宿主将来长出 status 通道时，`emitStatus` 变为 yield chunk 即可，无需改调用点。
- **有限**：`retry.maxBackendRetries` 到顶即 `abort.abort(failure(...))` + `stopBackend()`，不重抛最后那个后端错误——正文必须留在屏幕上（第 ① 步不变量），判定必须是「预算」而不是「碰巧死掉的 socket 说了什么」。
- **文案三分离**：`后端重试预算耗尽`（本条）/ `安全上限`（hard cap）/ 已删除的「预算耗尽（总时长）」互不复用；`kind=backendRetryExhausted` 作为独立标记落在 `failure.kind`，虽与超时同属「不是调用方的错」一族，但不借用任何 timeout kind。
- **账本随判定走**：中止时 `freezeLedger(ledger)` 冻结并挂到 `failure.ledger`；`sideEffects` / `partialChars` / `semanticFrames` 一起带出，**由宿主决定** resume / 续写 / 重放，桥本身不决定。
- **两层预算不相乘**：`budget: { maxHostAttempts, maxBackendRetries, backoff }` 随 `failure` 下传。外层是宿主对本步的尝试次数，内层是**一次尝试**能容忍的后端重启次数——最坏情况是相加（`maxHostAttempts × 每次的 maxBackendRetries` 次后端重启），任何一层都不得抬高另一层的数字，也不存在「合成一个共享池」。

## 配置键与遥测（第 ⑥ 步）

三段新配置，旧键保留为弃用别名：

```jsonc
{
  "timeout": { "firstByteMs": 300000, "thinkingFirstByteMs": 900000, "byteIdleMs": 600000,
               "semanticIdleMs": 1800000, "hardCapMs": 21600000 },
  "retry":   { "maxHostAttempts": 3, "maxBackendRetries": 3,
               "backoff": { "baseMs": 1000, "capMs": 30000, "jitter": "full" } },
  "thinking": { "budgetTokens": 32768 }
}
```

优先级与映射（逐字段）：`timeout.<leaf>` > 看门狗那批扁平键（`firstByteTimeoutMs` / `byteIdleTimeoutMs` / `semanticIdleTimeoutMs` / `hardCapTimeoutMs`）> 最初的两个键：

| 旧键 | 现映射到 | 说明 |
| --- | --- | --- |
| `idleTimeoutMs` | `timeout.byteIdleMs` | 原义是 socket 静默，不涉及总时长 |
| `timeoutMs` | `timeout.hardCapMs` | 原义是 600s **总墙**；墙已删除，显式值只能理解为硬上限，且**不继承旧默认 600s**（否则等于把墙悄悄装回来） |

- **弃用告警**：加载时 `console.warn('[catpaw] ...')` 逐键一行，同时挂在 `settings.deprecations` 上供 `catpaw_doctor` 显示条数；映射关系写进告警正文，用户可照抄修改。
- **doctor 行**：`timeout={firstByteMs:…, thinkingFirstByteMs:…, byteIdleMs:…, semanticIdleMs:…, hardCapMs:…}, retry={maxHostAttempts:…, maxBackendRetries:…, backoff:{baseMs:…, capMs:…, jitter:…}}, thinking.budgetTokens=…`，`timeoutMs` / `idleTimeoutMs` 不再作为展示键。
- **长 CoT 不再算异常**：`思考链 N 字（仅供参考）`；循环告警只在「滑窗重复率高（≥5）且无新工具进展」时出现（`疑似循环：滑窗重复率高且无新工具进展`）；`max-tokens` 与超时文案分开，`length` 走续写不算错误。
- **示例**：`examples/headless-catpaw.yml` 已带三段注释示例。

看门狗五层的取值语义（默认值即「长链路不误杀」一侧）：

| 层 | 默认 | 判什么 | `0` 的含义 |
| --- | ---: | --- | --- |
| `firstByteMs` | 300s | 明确不是深度思考时，后端多久该把这一轮接起来 | 非法（须 `> 0`） |
| `thinkingFirstByteMs` | 900s | **默认窗口**：深度思考、状态未知、状态缺省一律走它 | 非法（须 `> 0`） |
| `byteIdleMs` | 600s | 连接是否已经实际断死（只看字节） | 非法（须 `> 0`） |
| `semanticIdleMs` | 1800s | 是否只剩心跳、没有任何实质帧（僵尸流） | `0` = 关闭 |
| `hardCapMs` | 21600s | 进程级兜底，不是正常任务预算 | `0` = 关闭 |

首字节窗口的选择是「**非明确关闭即按长档等待**」：只有 `modelParams.thinking.enabled === false` 或 `effort === "off"` 这类**能被证明不是思考**的状态才用 `firstByteMs`；`modelParams` 里根本没有 `thinking` 键（模型未声明该参数）属于**未知**，同样走长档——把"未知"读成"没开思考"，正是长 CoT 被短档杀掉的原因。

超时报告（`finish.reason.failure`）除 `code` / `kind` / 文案外，还带一组**阶段与流量**字段，均经 `failureExtra` 合并进 finish：

```text
stage                  waiting_first_byte | streaming
stageCode              TIMEOUT_FIRST_BYTE | TIMEOUT_THINKING_FIRST_BYTE
                       | TIMEOUT_BYTE_IDLE | TIMEOUT_SEMANTIC_IDLE | TIMEOUT_HARD_CAP
windowMs               该层实际布防的窗口（不是默认值，改配置后可核对）
elapsedMs              本轮已耗时
lastByteElapsedMs      距最后一个字节（从未收到为 null）
lastSemanticElapsedMs  距最后一个实质帧（从未收到为 null）
receivedBytes / byteEvents / heartbeatFrames / frames / semanticFrames
model / provider / requestId / sawAnyData
```

`stage` 一旦收到任意字节即转 `streaming`，首字节窗口随即不再参与判定；心跳帧只续 `byteIdleMs`、**不续** `semanticIdleMs`，否则语义窗口会被心跳无限续期而失去意义。
