---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 8708daab06cbcc5566b729789e600000_80788f54e9ab11f1aa8b525400dc9a98
    ReservedCode1: IuJDGRi/VeXt60N/CxGeLrlvZTrCtb+l6F4q6QgISKTqURTGDnuuZb9lmQf356ztgx9LJ48e7iFRMUT+ESfMZIEC5T2YYXmK4ghbhPhyefyx7tDfcz/ckF0Km0VrZARW2jFG/ljUz5gHxIqDKfyUCG30kc65UjG1cJJdKOIFvdJEPv5s0oa2A/RhSwI=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 8708daab06cbcc5566b729789e600000_80788f54e9ab11f1aa8b525400dc9a98
    ReservedCode2: IuJDGRi/VeXt60N/CxGeLrlvZTrCtb+l6F4q6QgISKTqURTGDnuuZb9lmQf356ztgx9LJ48e7iFRMUT+ESfMZIEC5T2YYXmK4ghbhPhyefyx7tDfcz/ckF0Km0VrZARW2jFG/ljUz5gHxIqDKfyUCG30kc65UjG1cJJdKOIFvdJEPv5s0oa2A/RhSwI=
---

# 更新日志

## 1.19.0

设置面板、本地快速通道与漂移接管三条线一次收口：本地确定性快速通道（默认开，高频只读操作跳过模型回合）、按宿主官方约定重做的插件页暂存配置与设置页只读状态面板、Config schema 投影、工具漂移即截断接管、单轮响应体量上限与设置读取缓存（2026-12-02）。全量 829 项 0 失败。

### 本地确定性快速通道：高频只读操作跳过模型回合（默认开，`localFastPath`）

- **背景**：每回合串行开销的大头是后端模型回合（实测 TTFT 2.7–5.2s + 解码 3.8–4.3s），prompt 渲染/扫描只有 0.2–2ms。「列出 src 有哪些文件」「查找 **/*.ts」「读取 package.json」这类高频确定性操作完全不必占用后端。
- **做法**：新增纯函数模块 `lib/local-fast-path.mjs`；`adapter.stream()` 在取得路由字段后保守解析最后一条用户文本，命中即直接合成 `block-start/tool-call-delta/block-end/finish(tool-calls)` 四条 chunk，CLI 一次都不调用，工具结果毫秒级出现。命中时整段跳过 prompt 渲染与看门狗建表，并复用 `cleanup()` 停表摘监听。
- **安全边界**：仅辅助请求之外的主线程、纯文本消息；只接受本轮真实提供且 schema 兼容的只读工具（参数键按目标工具 schema 动态推导，read 族取 `file_path`）；名字词根与 schema 形状双重检查——可识别的写/删/Shell/网络类工具一律拒绝，schema 不可见（`$ref`/组合式）且非原生只读白名单的自定义工具也回退模型路径。去重查表键与 `prompt.callSignatureCounts` 的生产格式逐字一致（含 `clipText(…,60)`），长绝对路径不会漏判。连续性按漂移截断处理（只 forget 映射，不推进 baseline）。
- **开关**：`localFastPath`（布尔，默认 `true`，设置页可改，doctor「配置」行可见）；`CATPAW_DISABLE_LOCAL_FAST_PATH=1` 强制关闭，便于排查误触发。
- **验证**：`local-fast-path.test.mjs` 13+ 条（纯函数 + stream 级契约）；全量套件与 `check-syntax`/`lint` 通过。

### 设置面板续：留空语义、风险提示与白名单工具条

- **留空 = 恢复默认**：数字字段清空不再报「必填」错误，而是提交 `unset`（仅当用户层真有该键；嵌套 `thinking.budgetTokens` 同规则）——与官方页面「leave blank for the default」一致。
- **权限模式风险提示**：选中 `bypassPermissions` / `unsafeBypassPermissions` 时，字段下方出现琥珀色警示（非错误、不阻止保存），避免误选后不知情。
- **白名单工具条**：模型组新增「全选 / 不限制」快捷按钮与「已选 x/y」计数；组头显示「展示 x/y」（综合隐藏付费与白名单草稿实时计算）；搜索框并入工具条。
- **保存栏说明**：底部增加常驻文案「修改暂存在本页，点保存才写入」，暂存语义一目了然。
- 字典清理：`invalidRangeRequired` 移除（留空不再报错），新增 `permWarn` / `saveBarHint` / `shownOf` / `whitelistAll` / `whitelistNone` / `pickedOf`（zh/en）。测试补到 16 条（清空=unset、风险警示、工具条归一与计数）。

### 设置面板重做：按宿主官方约定拆成「插件页配置 + 设置页只读状态」

- **背景**：原方案（设置页自绘 UI + 自造 `/api/*` 读写桥）与宿主约定相悖——`dsh-client-ui-plugin-manager` 明确「自带配置的插件把配置渲染在插件页而不是设置里」，设置页只保留只读清单；且即改即写缺少暂存/覆盖/校验语义。本轮按官方形态重做。
- **插件页行级配置**：`client.js` 经 `ctx.configForms.whileServed(["dsh-catpaw"])` 注册 `plugins.row.config`（键 `dsh-catpaw#dsh-catpaw`），行上出现「配置」入口。页面为**暂存表单**：模型组（隐藏付费开关、逐模型白名单 + 搜索，空/全选都归一为「不限制」）与会话与思考组（连续性/预热/调试/系统提示/权限模式/思考预算/三档字符上限）；被用户覆盖的字段带**已覆盖**chip + **恢复默认**（提交 `unset`），非法输入在**字段下**报错并阻止保存，底部**保存/放弃修改**栏唯一写入口。写入走 `configForms.get("dsh-catpaw").mutate(ops, revision)`：schema 校验、revision 冲突保护、共享镜像自动刷新。`inject` 补齐 `slots/locale/configForms`（dsh.client.inject 增加 ui-renderer / ui-plugin-manager / ui-settings）。
- **设置页只读状态面板**：`settings.section` 改为「CatPaw（妙手）· 状态」——指标卡（CLI/账号/本地服务/目录）+ 诊断行（最近调用/原生工具/弃用键）+ 刷新，顶部指引去插件页配置。Host 侧 `/api/dsh-catpaw` 桥收窄为**只读** `/status`（`lib/panel-api.mjs` 移除自造 POST /config 写路径，写路径单一化到 configForms）；`applyPanelPatch` 保留给 `catpaw_config` 工具。locale 字典 `settings.catpaw`（zh/en）与多语言占位符。
- **验证**：`client.test.mjs` 重写（vm + 自写递归迷你 React 渲染器，mock locale/configForms/fetch）共 7 条——注册契约、首屏覆盖 chip、暂存→保存 ops+revision、字段级校验拦截、恢复默认 unset、白名单 set/unset 语义、状态面板失败重试；`panel-api.test.mjs` 6 条。全套 0 失败；语法/lint 通过；`verify-package-win` 通过。

### 设置面板：新增「CatPaw（妙手）」页面（自定义 UI + Host 数据桥）

- **背景**：此前设置页只有 Config schema 投影出的自动表单——能改配置，但看不到运行时状态（CLI / 登录态 / 本地服务 / 原生工具表面 / 模型目录来源），也没法逐模型管理。参照姊妹项目 `dsh-orcaterm-connect` 的面板形态（`window.__ModuleLoader__` + `ctx.slots.inject("settings.section")` + host 侧 `/api/*` 前缀路由）落地。
- **浏览器侧**（`client.js`，`package.json` 新增 `exports: ./client` 与 `dsh.client`：platform web / immediately / inject `@deepseek-ai/dsh-client-ui-settings`）：注册 `settings.section`（id `dsh-catpaw`，order 40，label「CatPaw（妙手）」），三个分区——**状态**（版本 / CLI 二进制格式与平台匹配 / 登录态（不含 token）/ 本地服务 / 原生工具表面 / 模型目录来源 / 弃用键）、**模型**（隐藏付费开关 + 逐模型白名单，全不选被拒绝以保留至少一个）、**配置**（连续性 / 预热 / 调试 / 系统提示 / 权限模式 / 思考预算 / 三档字符上限；数字输入本地草稿、blur/Enter 提交、非法值不落盘并提示）。样式走宿主 `--dsw-alias-*` token，暗/浅主题都有兜底。
- **Host 侧**（`lib/panel-api.mjs`）：`/api/dsh-catpaw/status`（一次集齐三区数据）与 `POST /config`（白名单严格校验 + 经 `editEntryConfig` 复用 `catpaw_config` 工具的 `configEditor` seam 写回插件行）。挂在 `ctx.inject(["webServer","connection"])` 上，宿主没提供时静默降级；`connection.requestRejection` 可用时先过门禁。快照只上报登录态的存在性 / 账号名 / 更新时间，不含 token。
- **验证**：新增 `panel-api.test.mjs`（9 条：快照脱敏 / 校验 / 合并 / 路由 / 门禁）与 `client.test.mjs`（6 条：注册契约 / 首屏 / 开关保存后刷新 / 数字校验 / 模型白名单 / 失败重试）；全套 806 项 0 失败；`verify-package-win` 通过（client.js 与 lib/panel-api.mjs 进包，tarball 446 KB）。
- **续（同日）**：面板打磨——状态区加「刷新」按钮与**最近一次调用**行（`/status` 新增 `lastCall`：时间 / 模型 / 时长 / 结果徽标，失败带 detail）；CLI 长路径单行省略 + 悬浮全文；toast 按 ok/error 上语义色左边条；模型行 hover 底色、不展示的模型名降淡、空目录有兜底文案；`prefers-reduced-motion` 关掉开关动画；数字输入未改动就 blur 时静默回落（不再弹「配置未保存」）。测试补到 17 条（新增刷新按钮、静默 blur 两条）。

### 响应体量上限：失控生成不再灌爆连接（2026-12-03）
- **实测（`session-64c38e22`，60 步 / 85 次工具调用）**：某一步的 LLM 调用连续 2 分多钟以每 5 秒约 5MB 的速度接收数据（17MB→141MB 仍在涨），最终连接被拖垮，回合以 `STREAM_CLOSED` 终止；全机日志抽样 1616 个请求中 **21 个 ≥50MB、39 个 ≥20MB**。五层看门狗全部只测「静默」，对这种洪水完全无效。
- **修法**：新增 `timeout.maxResponseBytes`（默认 32MB，`0`=关）。桥在读流时累计字节，超限即中止该轮：向宿主报「数据量超过上限…已中止；这是防失控生成，不是网络故障」（`STREAM_CLOSED`，不重试），并丢弃该 CLI 会话（`dropMapping`），避免半成品历史被下一轮续接。设置页同步可改（volatile）。
- **验证**：新增适配器用例（超限 → 明确错误 + 下轮不带 conversationId）、配置默认值/关闭用例；全套 790 项 0 失败。

### 设置页面板：声明 Config schema，设置页自动出表单（2026-12-03）
- **背景**：原先插件的可调项只能改配置文件（或 `cordis.patch.yml`），而 DSH 的设置页会把插件 Config 里 `.volatile()` 字段投影成表单，命名空间 = Loader 条目 id（本插件 `dsh-catpaw`）。我们此前没有 Config schema，所以设置页里根本没有本插件的面板。
- **做法**：新增 `lib/settings-schema.mjs`（schemastery `z.object`），在 `index.js` 以具名导出 `Config`（并挂 `apply.Config`）暴露；`@deepseek-ai/schemastery` 作为 peerDependency 由宿主模块上下文解析（与姊妹项目一致）。裸跑解析不到时优雅降级为 `undefined`——不显示面板、插件其余功能不变。
- **可热改字段 26 个**：模型目录（hidePaidModels/enabledModelIds/excludeNativeTools/exposedNativeTools）、会话与续接（conversationContinuity/warmup）、思考（thinking.enabled/budgetTokens）、重试（retry.*）、五层静默看门狗（timeout.*）、提示词预算（maxPromptChars/toolResultChars/messageChars）、请求语义（systemPrompt/permissionMode）、可见性与诊断（visibility.progressIntervalMs/debug）、工具名别名（toolNameAliases）。连接面（cliPath/authPath/baseURL/gateway）保持仅配置文件；弃用键全部声明以免写回时丢失。
- **运行期零改动**：`readValue()` 已会解包 Volatile 引用（`.get()`），配置读取路径不用动。
- **验证**：从 app.asar 提取真 schemastery 构建并校验——24 个顶层字段齐全、默认值正确（continuity=true/hardCapMs=21600000/…）、覆盖生效（budgetTokens=2048 等）、26 个 volatile 叶子可被设置页投影；新增 `settings-schema.test.mjs`（本地降级 + 入口导出契约）。全套 788 项 0 失败。
- **探针**：`scripts/probe-host-packages.py` + `scripts/probe-settings-schema.mjs`（人工复核 schema 用）。

### 空响应重试改为「干净上下文」：删除映射而不是就地续接（2026-12-03）
- **实测**：`EMPTY_RESPONSE` 曾在同一步连试三次全部得到同样的"只有推理"输出（`session-737b0b9a` turn5 step1：16:13:33 / :45 / :53 三次 attempt 均失败）。原因是宿主重试会**沿用同一个 CLI 会话**，而该会话的历史里存着那次"思考完就停、无正文无结果"的残缺记录，模型顺着它继续想、再停——自强化。用户可见的表现是反复出现的「重试延迟：9xx 毫秒」。
- **修法**：空响应分支新增 `dropMapping`——`finishError` 据此调用 `markDirty("drop")`，**删除**映射而不是写"脏部分"标记（后者会让下一轮计划成 `continue`，正是续接回旧会话的原因）。宿主重试因此落在全新会话；失败负载不再携带内部标记。
- **测试**：新增用例断言空响应后第二轮 `agent.start` 不带 `conversationId`。另顺手修掉一处并行负载下的计时脆弱用例（`recovery.test.mjs` 看门狗窗口 1500ms→6000ms，原用例在全套运行中约 1/4 概率因 CPU 争用误报）。全套 786 项 0 失败。

### 协议残片不再回灌：识别 → 隔离会话 → 渲染兜底（2026-12-02）
- **用户报告的循环**：偶发的一次标记残片流入正文后，会在后续每轮上下文注入时被当作"正确示范"读回，模型于是模仿这个错误写法 → 调用失败 → 重试 → 再模仿；偶发问题因此变成常发。
- **实测依据**：残片一旦进入 CLI 自己存下的历史，就会由后端每轮回灌——门控只影响我们这一侧的展示，拦不住后端回放。
- **三层处置**：① 发射侧按块统计**配不上对**的残片（`<<<catpaw_tool_call>>`、孤儿闭标记、裸 `catpaw_tool_call>>>`）；完整配对块是正常调用形态、不算污染。② 发现即**隔离该 CLI 会话**（丢弃映射），下一轮新开会话，后端的历史副本随之消亡——这是断掉自强化循环的关键；doctor 记「协议残片 ×N（会话已隔离）」并向下一轮注入纠正提醒。③ 渲染侧兜底：助手正文/推理里的残片在拼 prompt 时清除（`scrubProtocolResidue`），工具结果原样保留（文件内容可能合法包含该字符串）。
- **测试**：新增 3 条（残片 → 隔离且下轮不带 conversationId、助手正文被清而工具结果保留、配对块不计入污染）。全套 785 项 0 失败。

### 修复：兜底截断绕过空响应判定，任务"无声中断"（2026-12-02）
- **实测（`session-b524cf69`，24 步）**：最后一步模型只回推理、零正文零调用；同时标记文本被当成工具名 `catpaw_tool_call>>>` 触发 CLI 校验失败。桥因此走「校验错误兜底截断」，而空响应判定里原有的 `!driftCutover` 门槛把这一轮放成了正常结束——宿主按 `completed` 收工，用户看到的就是**没有任何提示、没有正文的中断**（CLI 日志同刻：`textLength=0 toolCallsCount=0` → `hasToolCalls=true` → `status=canceled / exitReason=aborted_stream`）。
- **修法**：去掉该门槛——只要**零正文块 + 零工具调用**，无论是否截断过都归类为 `EMPTY_RESPONSE`（可重试，宿主 `dsh-llm-retry` 会重跑该步）。截断路径要么已交出完整调用（blocks>0）、要么已发出丢卡说明（text>0），都不受影响；显式 `replaySafe` 保证不被降级成 `STREAM_CLOSED`。
- **测试**：新增用例复刻现场形状（推理帧 + `tool_validation_error(toolName=catpaw_tool_call>>>)` + `agent_end`）→ 必须报 `EMPTY_RESPONSE`。全套 783 项 0 失败。
- **运维提醒**：插件代码由 DSH 宿主进程加载并缓存；改完需要**重启 DSH（或重新载入插件）**才会生效。

### 文档与实现对齐：请求控制策略、超时体系、缺失的设置项（2026-12-02）
- **请求控制**：四处文档（README/README.en/CLAUDE/PROTOCOL）仍写「显式 `maxTokens`/`temperature`/`stop` 永久拒绝，报 `UNSUPPORTED_REQUEST_CONTROLS`，不发起 agent.start」，而实现早已改为**忽略并照常进行**（`lib/adapter.mjs:436-445`，有回归用例钉死）。已全部改写，并注明早前的拒绝会让任何设置过 `maxTokens` 的宿主档案拿不到输出。
- **超时体系**：README 的 `timeoutMs=600000 / idleTimeoutMs=300000 / 「5 分钟无内容帧」`三项与实际不符。按代码事实（`lib/config.mjs:471-492` + `defaults.test.mjs`）改写为五层静默看门狗：`firstByteMs` 300000 / `thinkingFirstByteMs` 900000 / `byteIdleMs` 600000 / `semanticIdleMs` 1800000（僵尸流）/ `hardCapMs` 21600000，总时长墙已删除；两个旧键标注为弃用别名（`timeoutMs`→`hardCapMs`，`idleTimeoutMs`→`byteIdleMs`），排查表同步。
- **补文档缺口**：`retry.maxHostAttempts/maxBackendRetries/backoff.*`、`thinking.budgetTokens`（默认 8192 且仅显式设置才生效）、`visibility.progressIntervalMs`、`toolNameAliases` 此前在主文档 0 命中，已在 README/README.en 设置表中列出；校验规则（哪些键允许 `0`）一并说明。

### 预热探测分级退避：750 → 44 次/7 小时（2026-12-02）
- **实测**：空闲机器上 CLI 日志里 `conversationId=fake-conversation` 的探测 **750 次 / 7 小时**（≈每 34–45s 一次），每次都是一次真实模型请求 + 对注册记录的触碰；策略模拟对比为 **560 → 44 次 / 7h（-92%）**。
- **做法**：空闲窗口从固定 45s 改为阶梯 `[45s, 120s, 300s, 600s]` 封顶；每次真实回合（`touch()`）把层级清零，活跃期仍按 45s 快速续热。新增 `server-warmup.test.mjs` 用例钉住阶梯推进、封顶与复位。
- **关于"注册位"**：只要仍用「真实回合」预热就会占用一个 CLI 注册表位，而 CLI 没有删除/释放记录的 RPC（二进制确认），所以**无法彻底消除该占用**；能消除的是它引发的高频后台负载与记录重建 churn——退避后这部分下降一个数量级。

### 近失配开标记配对：消除"半括号"流入正文（2026-12-01）
- **现象（用户报告 + 实测确认）**：正文里经常出现「半括号」，里面裹着工具调用内容——既像调用残片，也像思考外泄。实测 `session-737b0b9a` 的 T2s52 等步骤：助手正文块依次是 `<<<catpaw_tool_call>>`（21 字符，少一个 `>`）、工具卡、`<<<end_catpaw_tool_call>>>`。
- **根因**：模型自己把开标记最后一个 `>` 写丢。近 6 小时 145 个含标记的助手正文块中 11 个半截开标记、3 个孤儿闭标记，且这些样本**没有伴随结构化 `tool_use`**——门控配不上对就双重失败：残片当正文印出，调用也一起丢。
- **修法**：`MarkerGate` 登记近失配 open（同一 close），同偏移取更长 open（完整形式优先）；近失配先到达而随后又来了 `>` 时并回标记；近失配等不到 close 且 body 超 `RAW_CALL_CAP` 时整段退回正文（有界，不无限悬置）。
- **验证**：新增 3 条门控用例（半截配对、完整优先、超 cap 退回）+ 1 条适配器用例（模型原文照抄现场字符串 → 调用被执行、正文无 `<<<`/`>>>` 残片）；`stream-text.test.mjs` 84 项、全套 781 项 0 失败。

### 残缺回合不再静默结束：推理-only / 未收尾 → EMPTY_RESPONSE（2026-12-01）
- **实测（会话 `session-737b0b9a`，110 步）**：4 个步骤的助手消息只有推理、没有正文也没有工具调用，宿主据此判定"无工具调用"→ 回合按 `completed` 正常结束，任务看起来就是"执行到一半突然断了"。CLI 日志给出根因：后端有时提前结束生成，`llm-caller` 打印 `Last response is not finished`（对应 `model_chunk.finished:false`，也可能整字段缺失），`turn-executor` 随后以 `hasToolCalls=false` 收工；同一批日志里还有 `[AgentRegistry] maxAgents=100 excess=2 evicting LRU` 的会话驱逐与 `toolName=catpaw_tool_call>>>` 的模型噪声。
- **修复**：桥把"零正文块 + 零工具调用"的回合一律归类为 `EMPTY_RESPONSE`——不论有没有推理、有没有 `finished:false`。该码在插件声明的宿主重试白名单内（`RETRYABLE_CODES`，最多 2 次退避重试），因此宿主的 `dsh-llm-retry` 会重跑该步，而不是让用户以为任务完成。
- **可重放声明**：这类回合唯一的"部分输出"是推理，`gateRetryableCode` 原本会因 `partialChars>0` 把它降级成不可重试的 `STREAM_CLOSED`；现在由桥显式声明 `replaySafe`（仅在这种可证明"没有任何用户可见产物"的情况下），保持 `EMPTY_RESPONSE` 可被宿主重试。
- **可观测**：doctor 行新增「后端未收尾」标记；`PROTOCOL.md` 同步记录该协议面与处置。
- **测试**：改写原"reasoning-only 不算空响应"的用例（该断言已被实测推翻），新增"未收尾响应被重试"用例；全套 777 项 0 失败。

### 设置读取加缓存（2026-12-01）
- **实测**：`readSettings` 每轮被调 3 次（adapter + server ×2），每次都重新做一次 CLI 路径探测（`existsSync` / `require.resolve` 遍历打包与应用内候选）。基准：每次新 config 对象 **158.9 µs/次**；同一 config 对象复用后 **1.2 µs/次**（约 130×），每轮省下约 0.47 ms（此前另一次测量为 559 µs/次、约 1.7 ms/轮，占当轮桥内 CPU 的近一半）。
- **做法**：按 config **对象身份**记忆（宿主每次挂载插件传一个对象，配置变更会以新对象重新挂载）；`resolveCliPath` 另按「显式值 + `CATPAW_CLI`」记忆。新增 `clearSettingsCache()` 作为显式失效口。测试：`settings-cache.test.mjs`（命中/重算/失效语义）。

### 工具通道根治：漂移即接管（2026-12-01）
- **根因**：catpaw-cli 自带 agent 循环，会把它从模型输出里解析出的结构化 `tool_calls` 拿去自己的工具注册表查找；桥按设计清空了该注册表（原生工具全排除），于是每个结构化调用都必然失败——CLI 立刻 yield `tool_validation_error`，并把 `Tool "…" not found. Available tools: .` 写进它的会话消息，下一 turn 直接喂回模型。模型据此认定「工具坏了」，不断换招重试直到轮次预算耗尽：真实会话里 39 条伪造失败对 15 条真实结果，单步 5–9 分钟。
- **判定依据（实测）**：结构化调用帧比 CLI 校验帧早约 1.1 秒；`model_end` 仍比校验早 340–600ms。二进制中不存在任何关闭工具循环的开关，也没有消息级读写接口（清理已写入的记录不可行），因此选择截断而非清洗。
- **新机制「漂移即接管」**：流式阶段只记录候选调用名（`noteDriftCandidates`），在 `model_end` 收尾块之后、参数已完整时立即取消 SSE 流并显式 `agent.stop`；已捕获的调用照常交给宿主执行，随后丢弃该 CLI 会话（映射 forget），下一回合以新会话全量渲染，模型只会看到真实结果。`tool_validation_error` 作为兜底截断（此时可能已写入一条伪造记录，但会话随即被丢弃，污染不外溢）。
- **不误伤**：白名单 `exposedNativeTools` 中的名字与 MCP 中转外壳（`CallMcpTool`）不算漂移，继续走既有路径；标记块协议（`<<<catpaw_tool_call>>>`）永远不触发截断。
- **可观测与自愈**：doctor 新增「漂移截断（名字）」一行；下一回合自动注入纠正提醒，说明该写法会被本地客户端接管并污染上下文，要求只用标记块。
- **真机验收**：模型首轮即用结构化原生调用 → 截断且 CLI 帧中无 `tool_validation_error`、无 `turn_end`；次轮 `agent.start` 不带 `conversationId`、模型自述「上轮是格式问题，这次用标记块」并交付完整 `pwsh` 调用；第三轮连续性自动恢复，全程无「工具不可用」表述，单步 6–7 秒。
- **测试**：新增 `drift-cutover.test.mjs`（11 例，含分片参数不被执行、relay 豁免、白名单+连续性、映射丢弃三轮验证、同 chunk 截断、纠正文案）；`native-toolcall.test.mjs` / `orphan-marker.test.mjs` 中两个断言旧契约（同回合后续响应仍被投递）的用例改写为截断后的新契约。全套 773 项 0 失败。
- **边界处理**：参数始终不配平的调用不会被"修复"后执行——该卡片改写为一条文本说明（宿主装配器以首个 block-end 为最终块，半截调用因此不会变成可执行调用）；`model_end` 之后缓冲的帧在截断时一并丢弃，不在流尾重放；映射在**决定截断时**即删除，避免中止路径留下指向半程会话的干净标记。

### 工程门禁接入 + adapter 拆分出失败分类模块（2026-11-29）
- **新增零依赖门禁脚本**（`scripts/`）：`check-syntax.mjs`（全仓库逐文件 `node --check`，跳过构建残留与打包二进制）、`lint.mjs`（空 catch、行尾空白、Tab 缩进、CRLF、`var`、超长行、`lib/` 内 console；支持 `// intentional:` 行级豁免与 `--json`）、`clean.mjs`（默认 dry-run，仅 `--yes` 才删除）、`version-check.mjs`（主包 / 平台子包 / `optionalDependencies` 三处版本一致，不一致退出码 1）。`package.json` 相应补 `check` / `lint` / `test` / `test:serial` / `test:gate` / `verify` / `verify:posix` / `clean` / `version:check` 九个入口。
- **格式化与类型配置**：新增 `.editorconfig`、`.prettierrc.json`、`eslint.config.mjs`（ESLint 9 flat config，不 import 任何未安装的包）、`jsconfig.json`（`checkJs`，供编辑器内的类型提示）。仓库仍为零运行时依赖，未引入 devDependencies。
- **CI 接入**：`.github/workflows/test.yml` 的 `offline` 与 `windows` 两个 job 在 `Syntax` 之后各增加一个 `Static gates` 步骤，串行执行语法、静态与版本三道门禁，任一失败即整步失败。
- **adapter 拆分**（`lib/adapter.mjs` → `lib/adapter/failure.mjs`）：把失败码、超时分类、看门狗层、重试预算、Retry-After、用量映射等 20 个符号抽到新模块，`adapter.mjs` 以 `import` + `export *` 再导出，对外导出面与拆分前完全一致；`KNOWN_FAILURE_CODES` 仍为模块私有，由 `FAILURE_CODES` 本地派生，不因拆分而被迫公开。`adapter.mjs` 3885 → 3546 行，`failure.mjs` 375 行。
- **打包校验补齐**：`scripts/verify-package-win.mjs` 与 `scripts/verify-package.sh` 的必检清单加入 `lib/adapter/failure.mjs`——否则子文件漏包时两个脚本仍会判定通过，装到用户机器上才在 import 阶段炸。
- **空 catch 全部标注**：44 处空 `catch` 逐处按真实语义补 `// intentional: <原因>` 或改写为可读处理，未改动函数签名、控制流与返回值。`node scripts/lint.mjs` 从 44 errors / 22 warnings 降到 0 / 0（22 条告警靠拆分超长 import 与导出列表、正则与 console 告警加豁免注释清零）。
- **测试入口自动发现**（`scripts/test-suite.mjs`）：保留显式清单以固定执行顺序并使文件缺失立刻失败，同时自动补跑未登记的 `*.test.mjs` 并在 stdout 打印提示，新增测试不再可能被静默漏掉。
- **仓库忽略项**（`.gitignore`）：排除 `packages/cli-win32-x64/bin/`——约 105 MB 的专有二进制只走平台子包的发布渠道，不进主仓库历史（一次提交会让此后每次 clone 都固定下载 105 MB 且无法压缩）。
- **验证**：`node scripts/check-syntax.mjs`、`node scripts/lint.mjs`、`node scripts/version-check.mjs` 全部 exit 0；`node scripts/test-suite.mjs` 715 项（714 通过 / 1 跳过 / 0 失败）；`node scripts/verify-package-win.mjs` 通过，主包 tarball 329.5 KB 且含新增的 `lib/adapter/failure.mjs`，`loaded: 44 exports, 11 models, 4 tools`。

### 看门狗放宽到「长链路不误杀」+ 超时阶段与流量指标（2026-11-27）
- **默认值放宽五层**（`lib/config.mjs`）：`firstByteMs` 120s→300s、`thinkingFirstByteMs` 300s→900s、`byteIdleMs` 60s→600s、`semanticIdleMs` 300s→1800s、`hardCapMs` 2h→6h。这不是整体后移，而是分工：首字节层管"后端什么时候把这一轮接起来"，`byteIdleMs` 只判连接是否真断死，`semanticIdleMs` 只判"只剩心跳、无实质帧"，`hardCapMs` 只做进程级兜底。
- **首字节窗口改为「非明确关闭即长档」**（`lib/adapter.mjs`）：原逻辑仅 `modelParams.thinking?.enabled === true` 时走 `thinkingFirstByteMs`，未知/缺省一律落短档——模型未声明 `thinking` 参数（GLM、Auto 等）在深度思考时会被 120s 掐断。现改为 `explicitlyNonThinking = thinking?.enabled === false || reasoningEffort === "off"`，只有能证明不是思考才用 `firstByteMs`。
- **两层可关闭**：`semanticIdleMs = 0`、`hardCapMs = 0` 表示关闭该层（`armLayer` 遇 `windowMs <= 0` 直接不布防，不是"立即超时"）；`firstByteMs` / `thinkingFirstByteMs` / `byteIdleMs` 仍须为正——关掉它们等于关掉全部故障发现。`defaults.test.mjs` 相应把 0 的期望从"非法"改为"该两层合法、其余非法"。
- **超时事件带阶段与流量**：`fireTimeout` 新增 `stage`（`waiting_first_byte` / `streaming`）与 `stageCode`（`TIMEOUT_FIRST_BYTE` / `TIMEOUT_THINKING_FIRST_BYTE` / `TIMEOUT_BYTE_IDLE` / `TIMEOUT_SEMANTIC_IDLE` / `TIMEOUT_HARD_CAP`），连同 `windowMs` / `elapsedMs` / `lastByteElapsedMs` / `lastSemanticElapsedMs` / `receivedBytes` / `byteEvents` / `heartbeatFrames` / `frames` / `semanticFrames` / `sawAnyData` / `model` / `provider` / `requestId` 一起经 `failureExtra` 合并进 `finish.reason.failure`——此前 `errorFinish` 只保留 message/code/kind/ledger，这些事实会被裁掉，事后无法区分"后端慢"、"代理卡住"与"插件误杀"。
- **计数真实性**：`onBytes(byteCount, isWireChunk)` 与 `onSemanticProgress` 分别记 `lastByteAt` / `lastSemanticAt`；单 chunk 解出多帧时传 `0` 不重复计字节；心跳帧只续 `byteIdleMs`、不续 `semanticIdleMs`，否则语义层被心跳无限续期而失去意义。`armLayer` 记录 `armedWindow[layer]`，让报告里的 `windowMs` 是"实际布防值"而非默认值。
- **测试**：`adapter-http.test.mjs` 新增 7 例——`effort=off` 走短首字节、`thinking` 走长首字节、无 `thinking` 键的未知状态回落长档、仅心跳被 `semanticIdle` 捕获（`heartbeatFrames > 0` 且 `frames === 0`）、`semanticIdleMs=0` 关闭后不再因僵尸流中止、`hardCapMs=0` 无上限、超时报告字段完整性。全量 718 项（717 通过 / 1 跳过 / 0 失败），TAP 硬门 `MIN_TESTS` 707 → 718。
- **文档**：`PROTOCOL.md` 补五层默认值语义表、"非明确关闭即长档"的判定口径、超时报告字段清单与心跳不续语义层的约定；`examples/headless-catpaw.yml` 注释同步新默认值。

## 后端重试有限且可见 + 配置/遥测新键（第⑤⑥步，2026-11-27）

- **重试可见（lib/adapter.mjs）**：`agent_restart` / `retry` 两类「后端自己重跑」共用一个预算，每次先 `emitStatus({ kind: "backend-retry", attempt, max, source })`；因宿主 yield 面只有 delta 与终止 `finish`，可见性落在正文短引述「后端本轮无实质进展，已自动重启（第 N/M 次）；已生成内容保留」，同事实进 doctor「后端重试 X/Y」。宿主将来长出 status 通道时只改 `emitStatus` 一处
- **重试有限（lib/adapter.mjs）**：`retry.maxBackendRetries` 到顶即 `abort.abort(failure("后端重试预算耗尽", CODES.backendExhausted, {…frozenLedger, failureExtra: budget}))` + `stopBackend()`；`kind=backendRetryExhausted` 独立标记、不借用任何 timeout kind，`finish` 记 `outcome=timeout` 但文案与「安全上限」（hard cap）、已删除的「预算耗尽（总时长）」三分离；中止沿用第①步不变量——已生成正文照常落盘，`failure.ledger`（sideEffects/partialChars/semanticFrames）随判定下传，resume/续写/重放由宿主决定
- **两层预算不相乘**：`failure.budget = { maxHostAttempts, maxBackendRetries, backoff:{baseMs,capMs,jitter} }` 随判定下传；内层是「一次尝试」能容忍的后端重启数，外层是宿主对本步的尝试数，最坏相加，任何一层都不得抬高或吞并另一层
- **配置新键（lib/config.mjs）**：新增 `timeout`（firstByteMs 120000 / thinkingFirstByteMs 300000 / byteIdleMs 60000 / semanticIdleMs 300000 / hardCapMs 7200000）、`retry`（maxHostAttempts 3 / maxBackendRetries 3 / backoff）、`thinking`（budgetTokens 32768）三段解析；看门狗四层阈值改为从 `timeout.*` 读，`timeout.<leaf>` > 扁平镜像键（firstByteTimeoutMs 等）> 最初两键
- **旧键弃用别名**：`idleTimeoutMs` → `timeout.byteIdleMs`、`timeoutMs` → `timeout.hardCapMs`（600s 总墙已删除，显式值只能理解为硬上限，故**不继承旧默认**），加载时 `console.warn('[catpaw] …已弃用…')` 逐键一次并挂 `settings.deprecations` 供 doctor 计数；doctor 配置行改为 `timeout={…}, retry={…}, thinking.budgetTokens=…`，不再展示旧键
- **长 CoT 与告警口径**：长思考仅作信息展示（`思考链 N 字（仅供参考）`），不再打「可能循环规划」类异常标签；循环告警收窄为「滑窗重复率高（≥5）且无新工具进展」；`max-tokens` 与超时文案分开，`length` 走续写不算错误
- **示例**：`examples/headless-catpaw.yml` 补 `timeout` / `retry` / `thinking` 三段注释示例
- **测试**：新增 `retry-budget.test.mjs`（6 例）覆盖后端重试可见文案、超预算中止的码/文案/kind 三分离、中止前正文保留与账本随行、两层预算下传不相乘、新键优先级、旧键别名解析与逐键告警、看门狗从新键读取（400ms 窗口实测而非默认 60s）；全量 707 项（706 通过 / 1 跳过 / 0 失败），TAP 硬门 `MIN_TESTS` 689 → 707，`gate ok: plan 707, # pass 706, # skipped 1, # fail 0`
- **生效边界**：宿主侧 `agent.ts` 的 `settleUnfinished` 改动仍需**重新打包 `app.asar`** 才生效；插件侧（config / adapter / register-tools）装好即生效


超时/断流四分类与「发射时选码」（2026-11-26 → 11-27）。起因是插件把「后端不再输出」一律报成 `TIMEOUT`，宿主对 `TIMEOUT` 整步重跑两次——一次工具已经执行完的回合被重放，同一批副作用跑了两遍。

- **四分类器（`lib/adapter.mjs`）**：新增 `TIMEOUT_KINDS`（`budget` / `stall` / `silence` / `interrupted`）与纯函数 `classifyTimeout({ sawAnyData, semanticFrames, totalPhase })`——`semanticFrames > 0` 时按阶段分 `budget`（总超时）与 `interrupted`（idle 断流），零语义帧时按**字节级** `sawAnyData` 分 `stall`（只有心跳/生命周期帧）与 `silence`（一个字节都没到）。`FAILURE_CODES` 新增 `streamClosed: "STREAM_CLOSED"`，与 `TIMEOUT` 一起移出 `retryableCodes`（现在的可重试集是 `rateLimit` / `server` / `transport` / `empty`）；`failure()` 新增 `meta` 透传，kind 随错误载荷走、不进 wire 文案，`catpaw_doctor` 行尾以 `[kind=… frames=… semantic=… bytes=…]` 暴露计数。
- **字节与语义分离**：`SEMANTIC_FRAME_TYPES` 收窄为 12 种真·语义帧（剔除 `message_start` / `message_stop` / `ping` / `status_update` 等生命周期帧），`sawAnyData` 只在 `reader.read()` 返回**非空** chunk 时置位（`if (done) break` 之后、`value.length > 0` 同时成立），`frameCount` 与 `semanticFrames` 各记一口径；`touch()` 反转为「任意 typed 帧刷新 idle」——`tool_execution_progress` 这类长工具进度帧现在能续命，长工具不再被 idle 误杀。
- **发射时选码（timeout 家族）**：两个计时器统一走 `fireTimeout(totalPhase)`，它调用 `timeoutKindNow()` 取**当下**计数器判定、再按 kind 发 `TIMEOUT` 或 `STREAM_CLOSED`，并置 while-`timedOut` 一次性守卫防止双 timer 互踩；`cleanup()` 一并置 `timedOut=true` 并清双 timer，正常结束与非超时错误出口都不会留下迟到开火的 timer 污染遥测。
- **发射时选码（transport 家族）**：新增 `classifyTransportFailure({ semanticFrames })`，流内 `catch` 处对 `isTransportStreamError` 的错误按同样口径判定——`semanticFrames > 0` 改写为 `STREAM_CLOSED`(`kind=interrupted`)、`message` / `cause` 保留 socket 原文；零进展仍留 `TRANSPORT`（可重试）。原先 transport 无条件在可重试集里，等于「工具执行后中途断流 → 宿主整步重跑」，是 timeout 家族同一个重放洞的未关半边。**此判定不依赖 `agent.status` 探针**：探针只在 `silence` 决定「重试还是等」时才需要。
- **两处「码被改写」漏洞**：① 握手 `catch` 原先无条件把错误压成 `TRANSPORT`，会把刚判好的 `STREAM_CLOSED` 降级成可重试码——现按「timeout 家族原样保留、其余才归 TRANSPORT」；② 后端 `agent_end` 带错误时 `merged` 只搬了 message、丢了 `kind`/`code` 语义——现 `merged.code` 按已知码透传。两处都属「靠分类探针测不出来」的类型，只有读代码能发现。
- **回归测试入库**：`temp/probe_classify.mjs` 提升为 `classify-timeout.test.mjs` 并登记进 `scripts/test-suite.mjs`（四分类判定表、字节/语义口径、transport 选码、标签与 kind 一一对应）。`adapter-http.test.mjs` 的 idle 用例改为「有进展 → `STREAM_CLOSED`/断流」，新增「仅 keep-alive → `stall`」与「headers 后立即关闭 → 零字节」两例（后者实测落在既有 `EMPTY_RESPONSE` 分支，`sawAnyData` 不被空 `done` 误置位），`pacedSseResponse` 随之支持 `keepAliveOnly` / `closeAfterHeaders` 且有界心跳。全量 `node scripts/test-suite.mjs` **689 项：688 pass、0 fail、1 skip**（skip 仍是 POSIX-only 执行位用例在 win32 的预期跳过），`check-tap.mjs` 的 `MIN_TESTS` 由 672 上调至 689，TAP 硬门 `gate ok: plan 689`。
- **真机三关实测（2026-11-27，真实 CLI 帧流、无夹具）**：① 有进展不误杀——真实工具回合（6 个工具调用块、`tool_execution_*` 帧 ×8、5 轮模型调用）在 `idleTimeoutMs=20000` 下 51.2 s 完整跑完，最大帧间隔 13.5 s，零打断；反向验证把 idle 压到 8 s 后，288.9 s 的长推理回合（5985 帧 / 语义帧 5980）在最大间隔 8.4 s 处触发，得到 `STREAM_CLOSED` + `kind=interrupted` + 「断流（有进展后静默）」，证明阈值语义精确且不再冒充 `silence`。② 预算耗尽——真实帧流 + `timeoutMs=12000` 得到 `TIMEOUT` / `kind=budget` / 「响应总超时（已有进展，预算耗尽）」，detail 带 `frames=135 semantic=130 bytes=yes`。③ 重启快照——独立进程重载插件后 `maxRetries=2`、`retryableCodes` 含 `TRANSPORT` 且不含 `TIMEOUT` / `STREAM_CLOSED`，doctor 配置行补齐 `timeoutMs=600000`（原先只有 `idleTimeoutMs`）。细节与复现要点记入 `VERIFY.md` 第 3 层。
- **仍未覆盖**：单次 >5 分钟「纯 `tool_execution_progress`」长工具未能在本机单轮配额内制造（形态已由上述真实工具回合证明，时长不等价）；keep-alive 形态在 CLI bundle 内仍无实证（`: ping` 命中 0），`stall` 继续按「近乎理论的类别」对待，一周 kind 分布采集完再决定步骤 4 的 stall 分支是否简化。另：`%LOCALAPPDATA%\Temp\catpaw-conversation-executions` 里历史 mutex 残留会让 CLI 启动即 `EPERM`，真跑时须把 `TEMP` 指向空目录。

P0/P1/P2 批：原生 `CallMcpTool` 外壳收口与提醒降噪（2026-11-26）。起因是一轮真实会话里宿主连续 12 次 `unknown tool "CallMcpTool"`，同时每一步都在重读同一段工具协议文案。

- **P0 外壳解包（`lib/adapter.mjs`）**：`finishOneBlock` 识别 MCP 中转外壳——一个 block 同时含 `server` / `toolName` / `arguments` 三键即判为外壳，内层名剥掉 `dsh_` 前缀后交给 `nameResolver` 解析并就地替换，宿主永远收不到 `CallMcpTool` 这个名字；本会话不可用时改为一条明文提示（「它只是一层 MCP 中转外壳，宿主并没有注册这个工具，本次未执行任何调用」），不再伪装成失败调用。
- **P1 原生工具面彻底排除（`lib/server.mjs`）**：`discoverNativeTools` 把外壳名（`CallMcpTool` 等）强补进排除集，启动侧与发现后的最终可见集都再算一遍；若仍可见则记入 `server.relayShellLeak`，`catpaw_doctor` 输出「⚠ MCP 中转外壳仍可见: …（模型会把它当工具调用，宿主必然拒绝）」。
- **P2 提醒降噪（`lib/prompt.mjs`）**：`<tool_protocol>` 不再每轮固定注入，改由 `needsToolProtocolReminder(messages, signals, repeated)` 门控——只允许省略「纯静态协议复述」这一段。判据三条，任一成立即注入：上一轮记到工具协议错误信号、本轮存在 ≥3 次的重复签名（`repeated` 非空）、会话尚未出现模型自己发出的 tool-call（首步）。`renderPrompt` 与 `renderDeltaContent` 两处调用点都传 `repeated`（delta 用 `pre.repeated ?? repeated` 的当前值），因此 note 档 / stop 档提醒与结果下方挂接的 `repeatedCallHint` 警告在所有路径上照常出现，文案与位置字节级不变。
- **回归修复**：P2 首版把 `repeated` 漏在门控口径外，导致已建立会话里重复警告被整块省略，`adapter-http.test.mjs:375`、`conversation.test.mjs:254`、`prompt.test.mjs:91/1401/1410/1514` 六项失败（661 pass / 6 fail）。修复后降噪目标保留（干净步长仍不出文案），六项失败全绿。
- **测试**：`prompt.test.mjs` 追加 3 条门控契约用例（干净步长零复述 / `repeated` 非空时注入的块与无门控 `renderReminder` 逐字节相同且落在末尾 / `signals` 非空时同样注入且文案一致）；`conversation.test.mjs` 把「delta 只含新消息」的断言改为不再静态复述，另加一条「卡住的一轮仍会念出 ×3 签名」。全量 `node scripts/test-suite.mjs` **672 项：671 pass、0 fail、1 skip**（skip 仍是 POSIX-only 执行位用例在 win32 的预期跳过），`check-tap.mjs` 的 `MIN_TESTS` 由 662 上调至 672，TAP 硬门 `gate ok`。复核：`native-toolcall.test.mjs` 71/71、`duplicate-and-noise.test.mjs` 17/17、`tools.test.mjs` 8/8，`lib/adapter.mjs` 与 `lib/server.mjs` 本轮零改动。

第 ① 步：终止路径一律保留已生成正文（2026-11-27）。起因是「用户中止」是唯一会固化正文的终止路径，其余（后端报错、断流、预算耗尽）都把已经渲染给用户的文字和已经发出去的工具调用直接丢掉——用户看到字在流，重开后却什么都没留下，下一轮还要从头再来。

- **插件侧 dirty 决策三路（`lib/conversation.mjs`）**：上一轮没跑完不再等于「新会话 + 全量重渲染」。`planDirty(entry, list)` 只在前缀仍可寻址（`backendSessionAlive === true`、有 `conversationId`、`sentCount` 不超过现存 transcript、`boundaryHash` 相符）时复用，再按后端已经做到哪一步分三种：`sideEffects !== "none"` → `resume`（`reason: "dirty-side-effects"`，工具已执行，重放等于把副作用再放一遍，只能让模型基于已有结果续）；`partialCommitted === true` → `continue`（`reason: "dirty-partial"`，正文已进后端会话，重渲染会重复）；否则 → `fresh`（`reason: "dirty"`，与 1.18.0 前一致）。
- **dirty 标记的真实写入（`lib/adapter.mjs`）**：`finishError` 与 `relay` 的 `stopped` 分支不再 `index.forget(key)`，改由 `markDirty(cause)` 落一条带证据的 marker——`sideEffects`（`emittedToolBlocks > 0 ? "tool" : "none"`）、`partialCommitted`（`emittedChars.text + emittedChars.reasoning > 0`）、`backendSessionAlive`（写入前提是有 `conversationId`，没有就仍 `forget`，因为不可寻址的 marker 永远续不上）、`dirtyCause`（`error` / `stopped`）。`emittedChars` / `emittedToolBlocks` 的统计声明上移到 `finishError` 之前，否则失败路径读不到计数。
- **消费端续接与可见性（`lib/adapter.mjs`）**：`resume` / `continue` 复用同一 `conversationId` 走增量，并在请求前各带一条 `RECOVERY_NOTES` 提示（`resume`：不要再重复已执行的工具调用；`continue`：从断点续写、不要重复已写出的正文）；`catpaw_doctor` 的续接行区分「续接（工具已执行）」与「续写（正文已落）」，`index.js` 导出 `RECOVERY_NOTES` 便于宿主侧对齐文案。
- **宿主侧共用固化路径（`.asar-src/dsh/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts`）**：新增私有方法 `settleUnfinished(live, request, turn, step)`——`live.interruptedBlocks()` 有内容即落 `assistant/message`（`interrupted: true`，带 `usage` / `stream` / `replayState`），无内容才退回 `assistant/attempt`。三条终止路径都改走它：流内 `catch`（原「仅 `signal.aborted` 才固化」）、`finish.kind === "error" | "aborted"` 且不再重试（原直接 `throw` / `throwIfAborted()`，正文全丢）。仍在重试的 `assistant/attempt` 语义不变——重试会重发这一步，这次尝试不该成为历史。
- **停止原因不进 `assistant/message`**：规格里的 `stopCause` 没有新增字段落盘。`assistant/message` 的 payload 是封闭形状（`turn` / `step` / `message` / `stream` / `usage` / `interrupted`，`dsh-session` 校验），而两种成因在日志里已经可区分——`turn/end` 是 `{ kind: "aborted", reason }`（对应 `user-abort`）还是 `{ kind: "error", error }`（对应 `describeFailure(finish.failure)`）。加同义字段只会逼出一次会话格式迁移，故不落字段，读取方以 `turn/end` 为准。
- **生效边界（如实说明）**：`.asar-src/` 是宿主 `app.asar` 的源码镜像，安装目录只有 `app.asar`（209 MB，内含 `@deepseek-ai/dsh-agent-loop/lib/index.js` 编译产物），没有 `app/` 未打包覆盖层。宿主侧这处改动**需重新打包 `app.asar` 才生效**，本次只落到源码副本；插件侧（`conversation.mjs` / `adapter.mjs`）立即生效。
- **测试**：`conversation.test.mjs` 的 dirty 用例改为断言 marker 可读且带 `sideEffects` 与 `resume`，并新增 `resume` / `continue` / `fresh` 三路用例；`adapter.test.mjs` 新增「error mid-turn leaves resumable」（中途报错后 marker 可续、下次仍复用同一 `conversationId`）与「工具已执行 → `resume` 不重放」（构造 `catpaw_tool_call` 帧让 `emittedToolBlocks > 0`，断言 `sideEffects === "tool"`、下一轮增量不重发前缀、带 `RECOVERY_NOTES.resume`）。

## 1.18.0

包体拆分：主包只留源码，`catpaw-cli` 移入 Windows x64 子包（2026-11-26）。**适配范围只有 Windows x64**——本机装什么就适配什么，Linux / macOS 不再提供包内构建，也不做适配与验证：

- **新增子包**：`packages/cli-win32-x64`（`@dsh-catpaw/cli-win32-x64`，自带 `os: ["win32"]` / `cpu: ["x64"]` 与 `files: ["bin/catpaw-cli.exe", "README.md"]`），主包改为 `optionalDependencies` 钉死同版本引用它。npm 只会为匹配平台的安装拉取该子包，其他平台当它不存在——二进制因此不再随主包分发。子包内的 `catpaw-cli.exe` 就是妙手 App 内那份 PE（beta.79，105.2 MB，sha256 与 App 内副本完全一致）。
- **不再维护 darwin 子包**：`packages/cli-darwin-arm64` 及其 `optionalDependencies` 条目一并移除。原先那份 2025-11-04 的 macOS beta.45 快照（73.076 MB）已过时，留着只会让「包内到底发什么」有两种口径；本仓库此后只认 win32-x64。
- **主包瘦身**：`files` 去掉 `bin/` 与 `packages/`，`bin` 字段一并移除（主包不再提供 `catpaw-cli` 可执行入口）。`npm pack` 产物由 **28.13 MB → 298.9 KB**；按用户安装形态计主包约 0.66 MB、子包 105.23 MB。
- **解析链改为按子包找**：`lib/config.mjs` 的包内候选由 `bin/catpaw-cli` 改为 `packages/cli-win32-x64/bin/catpaw-cli.exe`（`REPO_CLI` 与 `createRequire.resolve('@dsh-catpaw/cli-win32-x64/package.json')` 都指向它），顺序仍是 `cliPath` → `CATPAW_CLI` → 包内子包 → `~/.catpaw-dsh/bin/` → 妙手 App 内，`classifyCliBinary` 的魔数识别与「优先本平台构建」口径不变（分类现在只用于把「命名平台不匹配」讲清楚）。
- **校验脚本跟上拆分**：`verify-package.sh` / `verify-package-win.mjs` 的必需文件清单去掉 `bin/catpaw-cli`，改为禁止 `^bin/` 与 `^packages/` 进主包、断言主包 tgz 小于 2 MB、`manifest.bin` 不存在、`optionalDependencies` 与主包同版本；`verify-package-win.mjs` 另读子包 `.exe` 前两字节确认 `MZ`（PE）。`verify-bundle.sh` / `verify-bundle-win.ps1` 改为检查子包里的二进制存在、主包 `bin/catpaw-cli(.exe)` 不存在（出现即判拆分回退），Windows 安装形态脚本额外自行 `npm pack` 并安装子包 tarball，再断言 `catpaw_doctor` 的 CLI 行指向 `@dsh-catpaw/cli-win32-x64`。
- **新增 `packaging.test.mjs`**（已登记进 `scripts/test-suite.mjs`）：主包只含源码、`bin` 字段为空、`optionalDependencies` 钉死同版本子包、子包自包含且带 `os`/`cpu`、解析顺序落到子包；`check-tap.mjs` 的 `MIN_TESTS` 随之由 658 上调至 662。
- **文档同步**：`README.md` / `README.en.md` / `VERIFY.md` / `PROTOCOL.md` / `CLAUDE.md` / 子包 `README.md` 及 `image.test.mjs`、`fixtures/test-env.mjs`、`scripts/dump-cli-events.mjs`（默认路径改指 `packages/cli-win32-x64/bin/catpaw-cli.exe`，文件缺失即报错退出）里的包内路径、解析顺序、平台限制与版权段全部改为 win32-x64 单平台口径；macOS 路径只作为追溯记录保留一行。
- **本机实测**：① 子包 `catpaw-cli.exe --version` → `CatPaw CLI v1.2.0-beta.79 / catpaw-cli/1.2.0-beta.79 win32-x64`；② `scripts/e2e-windows.ps1` 用仓库内子包 PE 真跑一轮对话：`agent.start` HTTP 200（免费档 LongCat-2.5），SSE 34 content / 23 reasoning 帧，`model_end`、`agent_end` 齐、回答非空；③ 三组对照实验（仓库 cwd + 子包 PE、仓库 cwd + 临时目录副本、临时目录 cwd + 临时目录副本）全部通过 —— 先前那次 `EPERM` 写 `catpaw-conversation-executions/*.mutex` 是 110 MB PE 首次运行时的一次性偶发（杀软首扫/占用），与 exe 所在盘符、cwd、仓库是否在 Desktop 无关；`bin` 目录本身写入正常（`File.WriteAllText` / `Directory.CreateDirectory` 均成功）。结论：不需要为此加任何规避代码，重跑即通。④ 真实安装形态解析实测（`npm pack` 主包与子包，两个空工程 `npm i`）：主包 + 子包 → 命中 `node_modules/@dsh-catpaw/cli-win32-x64/bin/catpaw-cli.exe`（PE/win32/foreign=false）；主包 `--omit=optional`（子包缺失，模拟 npm 没拉到）→ 不报错，按设计降级到妙手 App 内那份 PE；⑤ `verify-bundle-win.ps1` 安装形态全绿（主包不含 CLI、子包安装到位、`doctor` 指向子包 PE、真实 prompt 与工具调用都通，末行 `VERIFY-BUNDLE-OK`）。
- **测试**：全量 `node scripts/test-suite.mjs` **662 项：661 pass、0 fail、1 skip**（skip 仍是 POSIX-only 执行位用例在 win32 的预期跳过），TAP 硬门 `ok`。

## 1.17.0

DSH `0.2.2-rc.5` 兼容性与安全加固批（2026-11-25 → 11-26）：

- **宿主契约对齐**：补齐 `TokenUsage` 的输入/输出字段；模型别名沿用实时元数据；无可靠映射的 `maxTokens` / `temperature` / `stop` 显式永久拒绝，不再广告 `defaultMaxTokens`。
- **工具调用去重前移**：结构化迟到的工具名先缓冲参数，同名调用等待规范化参数可比后再发射；标记、LongCat、DSML、裸 JSON 与孤儿块在宿主可见发射前统一去重，避免 rc.5 装配器执行未闭合的重复半调用。签名与文本快照窗口按模型响应隔离，`model_end` 不提前结束本响应去重范围；迟到 chunk 采用单边界前瞻，持有 marker 在重置前完成修复/判重，暂存原生调用保持首次出现顺序，完整 marker 回声可折叠唯一兼容的短原生前缀。
- **失败关闭与取消传播**：默认排除全部原生工具时，确认仍有残留工具或发现表面异常/未验证则拒绝真实调用；登录、四个工具、服务健康检查、槽位排队与原生工具发现的宿主取消信号传递到网络请求。发现内部共享、等待者独立取消，停止/挂死恢复/自拉进程自然退出重置发现状态；冷启动取消不会跳过后续发现，预热不与维护/槽位重叠，发现重试不会与在途维护或调用重叠。
- **生命周期与持久化**：零在途维护串行化、预热单飞、认证变更重启、Windows `.cmd` 启动与进程树清理加固；模型目录按归一化 `authPath` + `baseURL` 隔离，磁盘文件使用 SHA-256 profile 名与身份校验、唯一临时文件原子写入；会话索引合并后原子落盘。
- **辅助请求不续接主会话**：消费宿主 `GenerateOptions.purpose`——非空的 purpose（摘要 / 标题 / 评测）强制全量渲染（`reason: "auxiliary"`），会话映射既不读也不写，失败/中止不清主映射、成功也不覆盖主映射。此前一次摘要请求就能把主会话的增量基线换成别人的前缀。
- **`toolUpdate` 明确不声明**：逐条对照 rc.5 `projectToolUpdates` 的三条通道，桥的工具目录是「每轮全量替换、可增可减」，`in-history` 要桥不维护的快照契约（缺一条 update 宿主就静默回落），`addition-only` 会丢掉工具撤销——故保持不声明，依据写进 `PROTOCOL.md`；`prompt.mjs` 的 tool-addition / removal 渲染分支转为前瞻性保留，`toolHistory` 不需消费。
- **图片计量收口**：`imageRequestPricing` 的 2000 visual tokens 抽为 `IMAGE_VISUAL_TOKENS` 常量，并注明它是 CLI 固定单价、不按 `IMAGE_SIDE` 像素估算（与后端账目对齐）。
- **验证**：Node 22 默认、串行、并发 4 与覆盖率插桩四轮均为 600 项（599 pass + 1 预期 skip，0 fail）；Windows 打包安装/加载通过；真实 DSH 宿主连续两轮各 21/21 项验收通过。C3–C7 批（purpose 续接守卫 / `toolUpdate` 口径 / 图片计量常量）全量 **659 项：553 pass、105 fail、新增失败 0**——105 项全为改前既有的 Windows 端到端 CLI 用例（本机无妙手登录态，下游一律 `TRANSPORT: 找不到妙手登录态`）；涉及的 `conversation.test.mjs` 21/21 全绿（含新增 auxiliary 用例）、`image.test.mjs` 的 visualTokens 定价两条用例全绿。改动前快照见 `.out/backup-c3c7-20261125/`。本轮（打包元数据 / 静默吞异常分级）全量 **659 项：564 pass、94 fail、1 skip、新增失败 0**——94 项仍是改前既有的 Windows 端到端 spawn 用例（本机无对应平台 CLI 与妙手登录态），`image.test.mjs` 由 5/16 提升到 **16/16**（11 项原先因 `平台不匹配` / `TRANSPORT: 找不到妙手登录态` 而失败）；改前快照见 `.out/backup-packaging-20261126/`。随后测试环境自足化收尾把最后的 94 项也清零：**660 项 659 pass / 0 fail / 1 skip**（见下条）。
- **打包元数据**：`description` 从乱码 `濡欐墜` 改回正文（CatPaw（妙手）model bridge for DeepSeek Harness …）；补 `engines.node >= 22`（CI 与实际运行一致）与 `license: MIT`（仓库 LICENSE 就是这个），不再依赖 npm 的缺省猜测。`files` 与新加的字段无冲突。
- **静默吞异常分级**：全仓 82 处空 `catch` / 空 `promise.catch` 逐点分级——清理、锁恢复、进程终止类**保持静默**（日志噪音无收益）；`lib/adapter.mjs` 读图失败原先整段吞掉且 `droppedImages` 只记体积/MIME，现按「宿主能读却读不出来」记 `read-failed`，doctor 行出现 `图像未转发（附件读取失败）：文件名`，正文同步告知模型「未随轮转发」。判据与四条 `reason` 文案写进 `PROTOCOL.md`「附件丢弃与静默失败口径」。
- **`image.test.mjs` 不再依赖环境**：原先整套用例只在装了对应平台 CLI 且已登录妙手的机器上能跑（Windows 一律 `平台不匹配`/`TRANSPORT: 找不到妙手登录态`），现自带 `fixtures/fake-cli.cmd|mjs` 与临时 `auth.json`，16/16 在纯 Windows 终端通过；补 `read-failed` 与「无附件存储不算失败」两条断言。
- **测试环境自足化（同一批收尾）**：新增 `fixtures/test-env.mjs`，把「不 spawn 但要过平台校验与登录读取」的两个前提（`FAKE_CLI` + 临时 `FAKE_AUTH`）收敛到一处；`native-toolcall` / `duplicate-and-noise` / `adapter-http` / `orphan-marker` / `image` 五个套件统一 import 它，替换掉 6 处 `cliPath: ""` / `authPath: ""`。Windows 纯终端下 93 项 `平台不匹配` / `TRANSPORT: 找不到妙手登录态` 随此清零（`native-toolcall` 64、`duplicate-and-noise` 15、`adapter-http` 9、`orphan-marker` 5）。`server-warmup.test.mjs` 的「取消的冷启动等待者不跳过后续发现」另属测试自身前态缺陷：`fakeServer()` 出厂即 `initializationDone = true`，用例只清了 `url`/`ready`/`discoveryDone`，于是 `ensure()` 两次都跳过发现——补 `initializationDone = false` 后通过，与平台无关。全量 **660 项：659 pass、0 fail、1 skip**（skip 仍是 POSIX-only 执行位用例在 win32 的预期跳过），产品代码零改动；改前快照见 `.out/backup-packaging-20261126/`。
- **CI 硬门与锁口径收尾**：`scripts/check-tap.mjs` 的 `MIN_TESTS` 由 636 上调至本轮实测的 658（平台差异走运行时 `t.skip`，不改变注册数，故 ubuntu 的 TAP plan 相同），少一例即红；`VERIFY.md` 的「通过标准」同步为 658。另修正 6 处过时的「会话索引没有跨进程锁」描述（`CLAUDE.md` / `PROTOCOL.md` / `README.md` ×2 / `README.en.md` / `VERIFY.md`）：`lib/conversation.mjs` 的 `acquireIndexLock` 一直是目录锁——一次原子 rename 发布、owner 记录按 pid 判活回收陈旧锁（`EPERM` 视为存活）、2 秒抢不到就跳过本次写入（`persist` 的 `catch` 注明索引只是优化、不承载正确性），合并读盘与原子替换都在锁内。本轮全量 **658 项：657 pass、0 fail、1 skip**（skip 仍是 POSIX-only 执行位用例在 win32 的预期跳过）。
- **打包校验脚本适配 bsdtar**：`scripts/verify-package-win.mjs` 的 win32 分支原先硬编码 `tar --force-local -tzf`，而 `--force-local` 是 GNU tar 专有选项，Windows 自带的是 bsdtar（`C:\Windows\System32\tar.exe`），一律报 `Option --force-local is not supported` —— 该脚本在纯 Windows 终端上从未真正跑通过，「Packaged form (Windows)」这道门形同虚设。现改为按平台给候选命令链（win32：`tar -tzf` → `tar --force-local -tzf`；其他平台 `tar -tzf`），逐条尝试、全部失败才抛错并汇总各次失败原因。修后本机全链路通过：15 个必需文件齐全，无测试 / `fixtures` / `examples` / `scripts` / 凭据泄漏，装进空工程后可加载（43 exports、11 models、4 tools），`adapter.server.url` 为 `null`。
- **版本切档 1.16.2 → 1.17.0**：`package.json` 与 `CLAUDE.md` 文件树同步；本段由 `Unreleased` 转为 `## 1.17.0`；`PROTOCOL.md`「附件丢弃与静默失败口径」的批次标注一并落到 1.17.0。切档后重跑全量 **658 项：657 pass / 0 fail / 1 skip**，TAP 硬门 `gate ok`，按 CI 同款管线（`test-suite.mjs --test-reporter=tap | check-tap.mjs`）通过。

## 1.16.1

妙手应用更新同步批（2026-11-20 → 11-23，应用 `2026.1120.1155` → `2026.1123.1826`）：**CLI 换代但桥接运行时代码零改动**。全量用例 548 条不变（纯 Windows 终端 547 pass + 1 skip，0 失败）。

- **换代判定**：`catpaw-cli.exe` beta.57 → **beta.79**（SHA256 `F79493C8…` → `C37B433C…`）、agent-sdk beta.22 → **beta.24**；新旧 `resources\product.json` 逐 key diff，桥相关键（登录网关 / 模型端点 / agent.query）零差异。
- **事件面等价**：`scripts/dump-cli-events.mjs` 对 beta.79 PE 重挖，枚举仍 **34 条**（`tool_execution_start/progress/result/error` + `tool_validation_start/success/error`），与 `lib/adapter.mjs` 处理分支逐条对齐；`agent_stopping` / `agent_stopped` / `agent_restart` / `interaction_pending` 仍在，无 `tool_execution_end` / `interaction_resolved`。
- **原生工具**：beta.79 Windows 构建默认 **22 个**（比 beta.57 多 `bash`；`powershell` 与 `bash` 并存，无 `edit`）——23 名种子并集 + 动态补排仍全覆盖，`dontAsk` 下无漏网的无审批 shell。
- **修复 `scripts/dump-cli-events.mjs` 取参 bug**（dev-only 不进包）：`process.argv.find(...)` 会命中 `argv[0]`（node 可执行文件本身），导致传路径参数时读 node.exe、不传时也不读仓库 `bin/catpaw-cli`——脚本实际上一直读错文件。改 `process.argv.slice(2).find(...)`，2026-11-23 对 beta.79 PE 重挖成功。
- **文档同步**：`CLAUDE.md` / `README.md` / `README.en.md` / `PROTOCOL.md` 的现役版本号、CLI 版本、原生工具数与同步检查清单更新到 11-23 口径；beta.57 时代的 dated 历史记录保留不动。

## 1.16.0

「可见性 + 发现」批：让桥的工作目录来源、以及用户运行中的妙手 App 内置服务，都能被 doctor 看见；协议文档补上 HTTP 面。全量用例 533 → **548 条 / 17 个文件**（根目录 16 个 500 条〔含 1.16.0 新增 15〕+ host-guard-hard 48；纯 Windows 终端 547 pass + 1 skip，受限沙箱 508 pass + 40 skip，0 失败）。

- **目录来源可见化**（`lib/adapter.mjs` + `adapter.test.mjs`）：`resolveDirectory` 返回 `{path, source}`，五来源标记（`config / session / header-cwd / default / process-cwd`），路径行为逐分支与旧实现字节一致；`record()` 的 `lastCall` 构造点恒带 `directorySource`（三个调用点全经此单一构造器，无条件字段）。doctor「上一次调用」行在来源为 `process-cwd` 时追加 `⚠ 工作目录回落到宿主进程 cwd（workingDirectory 服务缺失，请检查宿主）`——「看起来成功、实际改错地方」的最严重一类从此有可见标记。新增 1 条用例（adapter.test 64 → 65 条，40 条 spawn 门不变）。
- **妙手 App 本地服务发现**（新 `lib/app-discovery.mjs` + 14 条纯模块级用例 `app-discovery.test.mjs`，注入 fake fetch/进程查询，零 spawn 零联网；测试文件放根目录避免 `files:["lib/"]` 打进 tarball）：win32 单次 PowerShell 按 `catpaw-cli` 进程定位监听端口（实测出现过 8553/9465/14608 在静态段外，故进程定位优先、6983..6990 兜底）、`GET /` 响应体横幅 `CatPaw Agent Server` 识别（忽略状态码，顺序探不并发、单端口 1s 超时）、`excludePids` 排除桥自拉 CLI（doctor 传 `server.proc?.pid`，防「把自己的服务当成 App 的」误报）、`server.info` 富化（失败不降级命中）、全函数永不抛错。doctor 新行「妙手 App 本地服务」：发现 → baseUrl/版本/定位方式，桥 CLI 同在时做版本对比（不一致 ⚠ 指向同步检查清单；**版本口径是 `server.info` 的 version 字段而非 CLI 构建版本**，构建级漂移仍手工 Get-FileHash）；未发现 →「妙手 App 未运行，桥接自拉 CLI 不受影响」。本行只读、绝不写 `PATCH /api/admin/config`（写面会污染用户 App 配置）。
- **协议文档补全**（`PROTOCOL.md` + 新 `scripts/probe-app-surface.mjs`）：新增「HTTP 面（App agent server）」节——`x-catpaw-directory` 目录头（encodeURIComponent，与 `params.directory` 两条面；**2026-11-23 自拉 beta.57 CLI 真机确认头单独生效**，`agent.getDirectories` 读回判据）、`PATCH /api/admin/config` 8 键白名单（model/verbose/mode/timeout/maxTurns/enableSubagent/enableTodos/baseURL；PATCH 无删键语义、白名单外键「存着不生效」且可能污染，姊妹项目实测、待人工确认）、`GET /api/config` 无活跃 agent 404 正常态（本仓实测）；`agent.getDirectories` RPC 行升级（必参 `conversationId` + 返回形状，本仓实测）；SSE 双历史信封形态注记（adapter 双形态兼容，本仓实测当前构建全部为新形态）。新探针只读 + 一次最小免费轮（LongCat-2.5/107，"hi"），刻意不执行 PATCH 写面；排除表用 `NATIVE_TOOLS` 23 名并集（对齐 1.8.0「种子挡不住漏网鱼」纪律：`dontAsk` 下不留无审批 shell 可见）；结束清理 scratch 目录、输出剥 uid 前缀。2026-11-23 实测 4 PASS / 0 FAIL / 2 SKIP。
- **当时口径收口**（`.github/workflows/test.yml` + `CLAUDE.md`）：CI TAP 硬门下限 533 → 548（两个 job）；CLAUDE.md 文件树 / 测试口径 / doctor 行 / 同步检查清单第 1 步全档同步。该数字为 1.16.0 历史快照，现行显式套件与硬门见 1.17.0。

全量用例 548 条（纯 Windows 终端 547 pass + 1 skip，0 失败）。

## 1.15.4

纯工程 / 文档侧改动，**运行时代码零改动**（沿用 1.15.1 的先例）。本批把「全量用例」口径收口，并给 CI 加一道会恒红的硬门。

- **当时 CI 硬门**（`.github/workflows/test.yml`）：ubuntu 与 windows 两个 job 都跑 `node --test --test-reporter=tap`，用内联 node 断言 `# fail == 0` 且 `# pass + # skipped >= 533` 且 `# skipped <= 1`（`# skipped` 缺失按 0 计）；另加 `node --test --test-concurrency=1` 串行对照步与 `node --check` 语法步，两个 job 对称。这是 1.15.4 的实现快照，后续门禁已改为显式套件与 TAP plan 校验。
- **口径统一为 533 条 / 16 个文件 / 532 pass + 1 skip**（受限沙箱 493 pass + 40 skip）。构成：**533 = 根目录 15 个 `*.test.mjs` 的 485 条 + `host-guard-hard/core.test.mjs` 的 48 条**。`README.md` / `README.en.md` / `VERIFY.md` / `CLAUDE.md` / `CHANGELOG.md` 全档同步（历史条目里的旧数字保留不动）。
- **`host-guard-hard/` 取消 .gitignore 忽略**：它的 48 条计入全量，不跟踪则 CI 新鲜检出只有 485 条、硬门恒红；另加 `host-guard-hard/.gitignore` 忽略 `.verify/` 草稿。
- **文档补漏**：`CLAUDE.md` 结构清单补 `examples/headless-catpaw.yml`、`bench-scratch/`；`host-guard-hard/core.test.mjs` 注释旧条数 47 → 48。

全量用例 533 条（532 pass + 1 skip，0 失败）。

## 1.15.3

修「残缺标记块被静默丢弃」——1.15.2 之后仍未闭合的最后一类丢失：模型把调用写成**只有闭合标记、没有开头标记**的半块（`[{…}]<<<end_catpaw_tool_call>>>`），不触发任何 block，调用从未下发，正文里却打出一段 JSON。会话 `session-ecfe4726` 里 assistant 正文出现 0 次开标记 / 13 次闭标记、5 处半块，就是这么"消失"的。全量用例 524 → 533 条（532 pass + 1 skip，0 失败）。

- **改 1：孤儿闭标记回溯解析**（`lib/tool-protocol.mjs` + `lib/adapter.mjs`）。新增 `splitOrphanCloseBlocks` / `adjacentJsonStart`：遇到闭标记时**向前**找最近的、与它只隔空白或代码围栏的顶层 JSON 结构（按引号状态跳过字符串里的 `]`，散文里更早的 `[注]` 不会被误认）。命中的结构交给正常调用语义解析，解析出的调用与原生路径共用 `liveSig` 去重后进入尾部 emit 循环；未命中的闭标记不再当散文打印。**流式期间**只隐藏标记本身，原文另存 `orphanMarkerText`（JSON 与标记必须同处一段才能判定相邻，先剥标记会把判断依据一起删掉），收尾时以 `keepProse: false` 再走一遍，只提取调用、不重复打印正文。
- **改 2：解析不出来必须说出来**（`lib/adapter.mjs`）。半块解析不到任何可执行调用时不再静默：`orphanLost` 计数 + 尾部可见提示「有 N 个工具调用块缺少开头标记，未能执行。」；成功回收计 `orphanRescues`（doctor 行「残缺标记块已回收 ×N」）。两条计数都进 `telemetryBits`——静默丢弃与"什么都没发生"在日志里长得一样，必须靠断言钉住可见性。
- **改 3：单消息内原生与文本块强制合并**（`lib/adapter.mjs`）。1.15.2 只在同签名时抑制文本回退（1 成功掩盖 N 丢失）：原生调用已下发时，文本标记块先**持有**（`heldMarkerSpans`）不立即开卡，等 block 关闭再按 `liveSig` 判重——重复则抑制并计 `duplicateCallsSuppressed`，是**另一个**调用就照常发布成卡，解析失败则出明文提示。同一消息里的原生调用与文本块调用现在都执行，不再二选一。
- **回归夹具**：新增根目录 `orphan-marker.test.mjs`（5 例）复刻 `session-ecfe4726` 的半块场景——跨帧到达的孤儿块仍执行一次、无名块必须报明文、原生 + 孤儿同一调用只执行一次、原生 + 文本不同调用都执行、文本块先到结构化后到时不去重成两次；断言的是**宿主实际可执行的调用数与参数**，不是日志里有没有关键词。`tool-protocol.test.mjs` 另加 4 例直测切分算法（相邻判定、围栏容忍、无关括号不误判、字符串内 `]` 不断句）。
- **文档**：`CLAUDE.md` / `PROTOCOL.md` 的重复调用条目补 1.15.3 口径——文本标记路径**不再是**"结构化到达就整块丢弃"，而是逐调用按签名合并。

## 1.15.2

修 3 类插件侧根因 + 1 类解析卫生问题。起因是 DSH 会话 `session-ecfe4726` 的「工具通道间歇性断裂」：解压事件流（893 事件、143 `tool/call` / 143 `tool/result` 无悬空、50 条错误）后确认**通道从未真断**，问题全在插件下发的调用形状上——同一条响应被两条通道重复投递、参数 schema 被投影坏、别名改写不迁参，外加模型正文漏进工具名槽。**首个改动运行时代码的修复版本**，全量用例 518 → 524 条（523 pass + 1 skip，0 失败）。

- **根因 1：一条响应里的同一逻辑调用被发两次**（`lib/adapter.mjs`）。适配器同时走结构化原生通道（`model_chunk.toolCalls` / `model_end.toolCalls`）与文本标记通道，同一次调用两路各发一遍、**call id 不同**，宿主按 id 去重只能照单执行：
  - 新增**每响应重置**的 `publishedCallFingerprints`，指纹 = `解析后工具名\0键排序规范化后的参数`；各下发入口（`tool-call-delta` 首帧、`block-end`、`model_end` 单通道、文本标记收尾）在下发前统一查重，命中且非同 id 即抑制并累加 `duplicateCallsSuppressed`。
  - `model_end` 单通道路径**同样登记指纹**，否则重复 end pass 会再执行一遍（`rememberPublishedCall` 三处调用点覆盖）。
  - 指纹只在**单响应窗口**内有效：下一轮的同参调用是合法重试，不跨响应抑制。
- **根因 2：`<tools>` 段的参数 schema 被投影坏、整段被截断**（`lib/prompt.mjs`）：
  - `renderToolSection(tools, maxChars)` 裁的是**整条工具**而不是字符前缀，不再出现「某个工具 schema 切一半」的残契约（旧行为会丢掉 `</tools>` 收尾或留下半截参数表，模型照残表发参，宿主全判非法）。
  - 预算不足时先量结构下限 `renderToolSection(tools, 0).length`，再按剩余空间重排，重排后仍按整条裁剪。
- **根因 3：工具名被别名改写后参数名不跟着走**（`lib/tool-protocol.mjs`）：
  - 新增 `remapArgumentsForAlias(targetName, args, sourceName)` 与 JSON 串版 `remapArgumentsJsonForAlias`：名字从 `read_file` 改写成宿主的 `read` 之后，把源工具字段名迁到目标工具字段名；判定不了就保留原键，不猜。
  - 覆盖文本标记路径与两条原生路径；`block-end` 保留**原始拼写**正是为了做这一跳迁移。
- **解析卫生：名称槽里的正文不再当调用**（`lib/adapter.mjs` + `lib/tool-protocol.mjs`）：
  - 新增 `isPlausibleToolName`（`^[A-Za-z0-9_.:$-]{1,64}$`），在 `parseToolCalls` 与两条原生路径解析前丢弃非法名并累加 `malformedCallsSuppressed`。此前模型把正文漏进名字槽会产生一条名字是半句话的调用，宿主 auto-review 直接失败，看起来就像通道断。
  - `canonicalArgsText` 改为**键排序规范化** JSON 串：重复判据由「去空白字符串比较」升级，键序不同但逻辑相同的两条调用算同一签名（F3 折叠同理）。
- **遥测**：`telemetryBits` 补 `重复调用已抑制 ×N`、`非法工具名已丢弃 ×N` 两项，抑制行为在会话状态行里可见；不新增上报字段，doctor 输出口径不变。两条计数另有断言钉住（`lastCall.detail` 必须真的带出这两项——静默抑制和「什么都没挡」在日志里长得一样）。
- **回归夹具**：新增根目录 `duplicate-and-noise.test.mjs`（6 例），按真实会话事件形状复刻「同参不同 id 双通道投递」（chunk 帧与 `model_end` 单通道各一例）、「名称槽污染」与遥测外泄，断言宿主**实际可执行的调用数**，而不是只看日志里有没有抑制字样。
- **文档**：`CLAUDE.md` / `PROTOCOL.md` 的「重复同名同参调用」条款补 1.15.2 口径——桥从「只能 nudge」变为「能挡同响应内的双通道重复与非法名」，跨响应重复仍只 nudge。

## 1.15.1

新增**宿主侧工具调用真机验收**脚本：不再只依赖单元测试和插件内部断言，而是真起一个 `dsh headless` 宿主进程，让模型经插件把工具调用打回宿主执行，再对宿主吐出的 `--json` 事件流逐项断言。**纯工程/验收侧改动，运行时代码零改动**，全量用例仍是 518 条（517 pass + 1 skip，0 失败）。

- **新增 `scripts/acceptance-host-tools.mjs`**（Windows 可直接跑，无需 bash）：走 `dsh --patch ./examples/headless-catpaw.yml --profile headless --json "<问题>"`；Windows 上经 `cmd /c` 调 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`（不用 PowerShell 直调：`dsh` 可能被解析成别名，且进度流会夹进 CLIXML 噪声冲掉 stdout 的 JSON 事件）。
  - **场景 1 纯文本回复**：退出码 0、有 `final` 事件、正文含指定短词、**零工具调用**（否则不算纯文本）。
  - **场景 2 单工具调用**：模型用 shell 读一个临时文件并复述 `TOKEN=` 后的值；断言发生了工具调用、**其中一次是 shell 调用且命令里引用了该文件**、该调用 `completed` 且输出含文件里的随机值、最终正文也含该值。
  - **场景 3 双工具并行**：同一条消息里两个 shell 调用分别读两个临时文件；断言至少两次 shell 调用、分别指向两个文件、**两条落在同一个 `step`**（即同一条消息的多调用块）、两条结果各含对应真值、正文里 A 在 B 之前。
  - **真值必须随机、只落盘**：每次运行用 `crypto` 现生成 12 位随机串写进 `os.tmpdir()` 下的 mkdtemp 目录，**不写进提问**，并额外断言「提问里不含该真值」——实测只要答案能从提问推断（如"读一个内容是 hello 的文件"），模型会跳过工具调用直接作答，这类轮次看起来通过却什么都没验到。
  - **断言口径（踩过坑）**：首版要求「恰好 1 次调用且必须是 shell 类」，实测复现假失败——模型先发了试探命令 `pwsh "echo probe"`，随后改用内置 `read` 工具取到真值，链路其实是通的。现在单/双场景只看「确有指向目标文件的 shell 调用且拿到真值」，**不卡调用总数**；纯文本场景仍要求零调用。提问里同时显式禁止试探命令与 `read` 类工具。
  - 临时目录跑完即删（`--keep` 保留、`--verbose` 打完整事件流）；失败打印 `[FAIL]` 并整段倒出该场景 stdout/stderr 与退出码，以退出码 1 结束，可当 CI 门禁；不碰 `bin/catpaw-cli`。
  - **真机实测**：连续三次全跑通，21/21 项断言（4 + 7 + 10），三场景耗时约 11–15s / 20–28s / 22–24s，整轮一分钟出头。
- **`VERIFY.md` 第 3 层新增「宿主侧工具调用验收」节**：调用方式、为何 Windows 走 `cmd /c`（别名 + CLIXML）、三场景断言表、断言口径说明、随机真值必要性、通过标准样例、失败行为；「平台限制」条目补一句"第 3 层在 Windows 上的等价步是 `node scripts/acceptance-host-tools.mjs`"（`verify-bundle.sh` 要 bash，跑不了）。
- **`README.md` / `README.en.md` 验证节**：工具调用验证示例后追加该脚本与三场景说明，细节指向 `VERIFY.md`。

## 1.15.0

对照本机真实底层契约（宿主 `DeepSeek Harness` 已解包源码 `@deepseek-ai/dsh-llm` / `dsh-tools` / `dsh-llm-pi-ai`，CatPaw `@catpaw/agent-sdk`）逐环节核对工具调用链路，修复 `<tools>` 段的参数 schema 渲染失真。

- **修复：宿主真实 schema 写法在提示词里被抹平**（`lib/prompt.mjs`）。`defineTool` 的参数 DSL 投影到模型上下文时用的是 `oneOf` / `const` / 开放对象三种写法，旧的 `compactSchema` 把它们分别渲染成 `oneof`、丢掉、以及空 `{}`——模型看到的形状和宿主要校验的形状不是同一个东西：
  - `oneOf: [{type:'string'}, {type:'null'}]`（`str_replace_editor` 的 `file_text` / `view_range`）→ 渲染为 `string|null` / `array<integer>|null`（可省可给值），不再是一个不可执行的 `oneof` 记号；
  - `const`（工具输出的固定 `kind`）→ 渲染为 `string=值`，模型不再往固定值参数里写别的值；
  - `type: ['string','null']` 这类类型数组 → `string|null`，不再渲染成逗号串；
  - 无 `properties` 的开放对象（`workflow` 的 `args`）→ 单独的 `object`，不再渲染成 `{}`（`{}` 会被读成「不接受任何参数」）；
  - **`properties: {}`（`cordis_*` 等无参工具）→ `{}`**，与「开放对象」区分开：前者 arguments 就写 `{}`。
- **`<tools>` 段新增参数写法图例**：`a|b` / `string=值` / 单独的 `object` / `{}` 四种记号各一句，写在工具列表之前，模型不必从形状里猜。
- `prompt.test.mjs` +7 用例（`oneOf` 可空、类型数组、`const`、开放对象、无参 `{}`、`type:'json'`、图例存在）；全量 511 → 518 条（517 pass + 1 skip，0 失败）。
- 其余环节核对后与本机契约一致，未改动：`tool-call-delta` 每帧带 `id`/`argumentsDelta`（宿主 `BlockAssembler` 每次 delta 都会覆盖 `toolCallId`，缺 id 会被降级成 `call-<index>`）、每个 `block-start` 都有携带最终内容的 `block-end`（block-end 权威、先关者胜）、空 `arguments` 串（宿主 `parseArguments` 对空串落 `{}`）、`isError` 驱动 `<tool_result error="true">`、错误文案正则对上宿主真实文案（`unknown tool "…"`、`"x" is not a declared property`、`missing required property "x"`、`"x" must be one of […]`）、`usage` 先于 `finish` 且 `inputTokens`/`outputTokens` 必有、工具名解析「精确名优先于别名表」（`str_replace_editor` 这类真实同名工具不会被改写成 `edit`）、`tool-addition` / `tool-removal` 块的呈现。

## 1.14.0

修复「上传图片 → 整轮 413」：CatPaw 的 round 端点（`POST /api/agent/conversation/round`）背后网关对请求体封顶 **1 MiB**，旧的固定投影目标（4096² / 2MB，base64 后 ~2.75MB）让大图转发轮必然 413（宿主 `readImageRequest` 的快速通道还会把 ≤2MB 的源图原样放行，放大问题）。

- **实测定位**（2026-11-18，经本地 CLI 发 `agent.start`、免费模型 107 + 受控 base64 长度）：轮体 ~1.04 MiB 过、~1.10 MiB 回 413 → 上限 = 1 MiB（nginx 默认 `client_max_body_size`）。413 以 `agent_error` 帧回到桥（错误文案 `Request failed with status code 413 [POST …/round]`），整轮作废。
- **每轮预算化**（`lib/adapter.mjs`）：投影目标不再固定，`stream()` 按本轮实际算——base64 预算 = `GATEWAY_BODY_CAP(1MiB) − promptBytes − BODY_FIXED_OVERHEAD(2KiB) − N×32`，每张图取平均份额的 **3/4 为 base64 前字节上限**（base64 膨胀 4/3），投影长边 `side = clamp(round(1536/√N), 512, 1536)` 随图片数收缩；prompt 越大 / 图越多，单图份额越小，总和恒在 1 MiB 内。
- **丢弃降级守卫**：宿主质量梯（85/75/60）压不进份额、raw fallback（宿主无 `readImageRequest`）或 MIME 不可转码（如 alpha webp 仍是 webp）→ **丢该图**，prompt 里 `[image: …]` 句柄保留、文本尾注告知模型「N 张图片因体积/格式未随轮转发」；doctor「上一次调用」行追加「图像未转发（超网关 1MiB 请求上限 / MIME 不可转码）：文件名（大小）」。一次 413 杀死整轮，丢图不会。
- **`imageRequestTarget` 收紧**为单图最坏值 `{1536, 1536, 384KiB}`（宿主 forward-path / CUA / read_image 的投影目标：base64 后 512KiB，给满额 prompt 留半壁 1 MiB）。
- `image.test.mjs` +5 用例（raw 超限丢弃、梯级耗尽丢弃、每轮份额数学 N=1/2、MIME 丢弃、`imageRequestTarget` 值）；全量 458 → 463 条（沙箱基线 423 pass + 40 skip，0 失败）。

## 1.13.0

管道传输加固：尾帧零成本名解析、快照流快路径、有界深度工具块、单遍 transcript 走查。全部改动是门控层（`stream-text.mjs`）/ 适配器（`lib/adapter.mjs`）/ 名解析（`lib/tool-protocol.mjs`）/ 渲染（`lib/prompt.mjs`）的帧成本与每轮渲染成本优化——**宿主 chunk/block 形状与四条宿主不变式零改动**（`PROTOCOL.md`「渲染顺序」节无需新增措辞；`adapter.test.mjs` 的 `assertHostOrder` 与 `native-toolcall.test.mjs` 的 4 条渲染顺序回归原样通过）。

### 门控层：快照流快路径（H1，`stream-text.mjs`）

- `TextChannel` 新增 `#lastFrame` + `#equalsLastFrame` 不变式（`stream-text.mjs:342–347`）：「通道文本 ≡ 上一帧」在快照流上恒成立，两个帧校验都在**帧字符串**上做——重复帧是 memcmp（`part === #lastFrame`，`stream-text.mjs:388`）、快照扩展是前缀比对，不再为判重做 O(total) 的 `#flat + #chunks.join("")` 物化（旧形状 100K 纯快照 turn 实测 6.2s CPU）；
- 前缀判定用 **`indexOf(lastFrame) === 0` 而非 `startsWith`**（判定逐字节等价——前缀命中即首次出现为 0，但 V8 实测 100K 下 startsWith ≈ 217µs/帧、indexOf ≈ 23µs，且 `slice(0,N) === lastFrame` 虽然 6.3µs 却每帧分配 N 字节垃圾；indexOf 零分配，`stream-text.mjs:380–385`）；
- 命中扩展帧时 **`#flat = part` 直接 rebind**、只取扩展增量（`stream-text.mjs:391–401`）；既不重复也不扩展的帧回落 delta 追加、慢路径校验照旧（`stream-text.mjs:418–443`，旧语义逐字节保留）；
- **H1 结果**：100K 纯快照流帧成本 124.6µs/帧 → **11.2µs**、整流 6.2s → **0.56s**（W5，`scripts/bench-gate.mjs` 新增工作负载；W5 p50 目标 <20µs 达成）。

### 门控层：有界深度工具块（H2，`stream-text.mjs`）

- tool-mode 旧形状每帧「物化通道 + 切整个 marker body」——O(body) 且每次物化在 V8 字符串树上多包一层 cons（实测 p50 1.4µs @16K → 5.8µs @64K → **37.7µs / p99 105µs @128K**，深树劣化，`stream-text.mjs:800–806` 注释留档）；
- 现在 `MarkerGate` 自持进行中 body：每帧一个 cons wrap（`bodyText += added`，`stream-text.mjs:892`），每 **`BODY_REFOLD_EVERY = 512` 帧** refold 摊平一次（`stream-text.mjs:104`；refold 内容不变——全区间 slice 可能被 V8 判同串短路，故 `slice(0,-1) + slice(-1)` 强制拷贝且只留 1 层 cons，`#refoldBody` `stream-text.mjs:904–910`）——深度封顶 K 界住流式扫描器按字处理 body 的成本；
- close 标记判定**不走树上的 indexOf**（本 V8 上 indexOf 先对 cons 树做惰性摊平、搜索成本随 **body 长度** 而非深度 K 走——这正是旧形状 p99 105µs 的来源），改由 **KMP 自动机**（`closeKmp`）逐帧新字符推进，O(δ) 于 body 长度与深度两者（`#makeCloseKmp` `stream-text.mjs:913–921`、`#advanceClose` `stream-text.mjs:935–959`）；close 索引用**逐字符位置**锚定（`base = bodyText.length − added.length`）——close 在帧中途完成的帧若按帧末 body 长度记账会晚 1–2 个字符，实施中的 off-by-one 已修正并有差分用例钉死；`closeEnd` sticky（第二个 close 归下一块，语义与旧 indexOf 首命中一致）；
- **H2 结果**：128K 工具块 37.7µs → **4.7µs p50**、p99 105 → **13.3µs**（W4，`stream-text.mjs:811–813` 注释与 `.out/bench-gate-after.txt` 同档）。

### 门控层：K1 + K3/K4/K5/K6 微优化（`stream-text.mjs`）

- **K1 KMP advance-on-added**：KMP 前缀轨改逐帧新字符推进（摊销 O(4·δ)，`stream-text.mjs:559–565`——稳态 state-0 的轨只有标记首字符（`<`/`[`）才可能离 0，散文帧每轨一次比较）；一次性 `reseed` 只在 `kmpStale` 时跑（构造初态——门控建在已有文本的通道上——与 `discardMarker` 重入，`stream-text.mjs:849–854`、`1315`）；
- **K3 无括弧帧候选跳过**：`candScanUpTo` 证明「无开括候选」前沿——未证明区 `[max(candScanUpTo, emitted), L)` 不含 `{`/`[` 时 drain 跳过候选扫描（`stream-text.mjs:872–875`）；
- **K4 尾窗满窗维护**：128 字尾窗满窗时自带头裁剪 + 拼新字符（至多 `added.length` 个），取代旧 `(tail + added).slice(-128)` 的 128+δ 重建（最小分配路径，`stream-text.mjs:454–468`；窗语义不变——恒为最后 min(TAIL_WINDOW, 通道长) 字符）；
- **K5 rawCandidate open 对象复用**：`rawOpenForm` 缓存（`#clearRawState` 是唯一失效点，`stream-text.mjs:876–878`）；
- **K6 `sliceRange` 单 slice**：尾窗路径两步 `tail(L−from).slice(0,length)`（两次分配）改一次区间 slice（`stream-text.mjs:489–502`）。

### 传输：轮内名解析上下文与空名短路（I-A，`lib/tool-protocol.mjs` / `lib/adapter.mjs`）

- `makeNameResolver(aliases, extraAliases, onResolve)`（`lib/tool-protocol.mjs:360–430`，新导出）：可用表 / 归一表**预计算**在本轮工具表上，`resolve` 与独立版 `resolveToolName` 逐名字节一致（16 探针 0 drift）+ 结果 memo（热名 0.11µs/次）——memo 缓存的是**结果**不是副作用：remap 计数逐次保留（doctor 的「工具名归一 ×N」口径不变）；
- **`emptyInert` 空名惰性短路**（`lib/tool-protocol.mjs:332,364,377`）：本轮无任何归一化长度 ≤2 的工具名时，`resolve("")` 直接短路返回（结构化原生路径**尾帧 14.4µs/帧 → 0.00µs/帧**，66 工具表实测）——**≤2 字符工具名的「空名 fuzzy 雷」（空串距任何 1–2 字工具名都在 Levenshtein ≤2 内、可能被模糊层唯一命中）被 short-circuit 挡在热路径外**；本轮确有 ≤2 字工具名时 `emptyInert === false` 保留独立版行为（字节同构，专测钉死，含 `native-toolcall` 端到端 pin）；
- 接入点 `lib/adapter.mjs:351`（`stream()` 每轮构造一次，`nameRemaps` 计数随解析器线程走）。

### 传输：每帧热路径削减（I-B，`lib/adapter.mjs`）

- **空闲看门狗惰性 re-arm**（`lib/adapter.mjs:522–541`）：旧语义每进度帧重付 clearTimeout+setTimeout 一对（实测 2–6µs/帧）；改 **1s 粒度**（`ARM_GRANULARITY_MS = min(1000, idleTimeoutMs)`——小预算配置下锚点落后被钳在预算内，健康流任何预算下都不误触发；`lib/adapter.mjs:522–547`）。挂死判定**至多早 ~1s、不晚于**旧语义（锚定最后一次实际 re-arm）；超时码 / abort reason / 重试策略全不变；
- **标记形状 guard**（`lib/adapter.mjs:1342–1350`）：`emitLiveToolCalls` 先查 `gate.marker?.open === TOOL_CALL_OPEN` 再切片——DSML/BRACKET/LONGCAT 标记（保留 end-of-stream pass）不再每帧付一次整 body 的 `payload()` slice 才发现自己是 no-op；
- **RESULT_ECHO 前置过滤**（`lib/adapter.mjs:877–887`）：`publish` 的 text 分支先 `piece.includes("<|")` 再跑 `RESULT_ECHO_RE`——正则字面是 **ASCII 竖线**（`<|DSML|>`，U+007C），**不是** DSML 标记用的全角 ｜：无 `<|` 前缀的片段正则不可能命中、整条跳过（严格等价，`resultEchoesStripped` 计数语义不变）。推论：**真机全角 DSML 回声下该正则本就是 no-op（0 命中）**——过滤是零成本快路径而非修复现场回声；
- **每轮 O(transcript) 扫描 5–6 遍 → 2 遍**（`lib/adapter.mjs:352–364`）：入口算一次 `sigCounts`（`callSignatureCounts`）/ `streak`（`stalledToolStreak`）/ `repeated`（`repeatedFromSigCounts`，旧 `repeatedCallSignatures` 全扫降为同值回退），线程进渲染（`lib/adapter.mjs:415,428`）与流尾 doctor 遥测（`lib/adapter.mjs:1984–1995`）——旧代码在 `repeatedCallSignatures`（入口）、`renderPrompt` 内三遍、流尾遥测各扫一遍。

### 每轮渲染：单遍 transcript 走查 + precomputed 线程（I-C，`lib/prompt.mjs`）

- `transcriptToolWalk(messages)`（`lib/prompt.mjs:428`）：fresh 4 条 / delta 3 条全量 transcript 扫描合并为**单遍**（每块 parse 2→1）；`callSignatureCounts` / `repeatedCallSignatures` / `stalledToolStreak` 全部改走它的薄封装（返回形状逐字节不变）；
- 新导出 `repeatedFromSigCounts(sigCounts, threshold)`（`lib/prompt.mjs:598`）：从 sigCounts 直接出 ≥3 重复列表，与旧全扫结果深等值（专测逐表钉死）；
- `renderPrompt` / `renderDeltaContent` 接受可选 `precomputed`（`lib/prompt.mjs:825–843`、`981–997`）：`{repeated?, sigCounts?, streak?}`——**缺席 = 旧行为逐字节**（自算）；在场则跳过对应扫描，输出必须与自算逐字节一致（字节等价专测钉死）；
- 既有 92 条 prompt 用例**逐行 TAP 一致**（before/after diff 仅 `1..92`→`1..98` 计划行与 6 条新增 subtest，`.out/run/I-C-tap-diff.txt` 留证）。

### 设计偏差（计划 → 实测的三处纠偏，均已在码内留档）

1. **close 游标 indexOf → KMP 自动机（成本模型证伪 + off-by-one 修正）**：原计划的「body 上推进 indexOf 游标」成本模型被实测证伪——本 V8 上 K 深 cons 树的 indexOf 先摊平树再搜，成本随 body 长度而非深度 K 走；改 KMP 自动机逐新字符推进（O(δ) 双界），实施中修正 close 索引 off-by-one（逐字符位置锚定，见 H2）；
2. **K4 公式勘误**：尾窗维护原设计公式为「重建 128+δ 串再 slice」，勘误为满窗自带头裁剪 + 拼新字符（`stream-text.mjs:454–468`，最小分配路径）；
3. **H1 startsWith → indexOf===0**：快照扩展判定原计划 `startsWith`，100K 实测 217µs/帧；改 `indexOf(lastFrame) === 0`（≈23µs、零分配、判定等价，`stream-text.mjs:380–385`）。

### bench 口径更新（`scripts/bench-gate.mjs`，dev-only，不进包）

- 基线更新：W1 纯正文 100K p50 **0.5 → 0.3µs**、W2 混合 / W3 悬置 32K 同档（0.7/0.5 → 0.3µs）；
- **新增 W4 tool-mode**（16K / 128K body）与 **W5 纯快照 100K** 工作负载；
- **W4 未达 <2µs 目标的诚实记录**：W4 128K p50 = **4.70µs**（16K 0.80µs、ratio 5.87），bench 输出原样标 `target < 1.5: FAIL; 128K p50 target < 2us: FAIL`——残余地板是 `extractStreamingCalls` 侧逐字符处理在 K 深 cons 树上的 **V8 惰性摊平**成本（超出本批范围），亚线性封顶证据：8× body 只涨 5.9× 成本（旧深树形状是超线性 37.7µs/p99 105µs）。

### 测试口径（403/12 → 458/13）

- 新增 `tool-protocol.test.mjs` **11 条**（resolver 与独立版逐名等价 / 用户 pairs 优先 / remap 逐次计数 / memo 稳态 / 空表全惰性 / ≤2 字工具名雷 / emptyInert 归一长度判定 / 独立版回归 ×3 / 返回形状）；`stream-text.test.mjs` +9（57→66，H1 快照快路径三态 / H2 refold 边界与 close KMP-vs-参考差分 / K1 reseed 与 K3 跳过）；`prompt.test.mjs` +6（92→98，走查合并跳过条件、`repeatedFromSigCounts` 等价、precomputed 线程 fresh/delta、junk fixture 回归）；`native-toolcall.test.mjs` +6（34→40，DSML/BRACKET 无 live-card 回归 pin、emptyInert=false 分支、nameRemaps 逐次计数等）；`adapter-http.test.mjs` +4（6→10，看门狗惰性 re-arm 双边界、RESULT_ECHO 前置过滤等价、H4 precomputed 字节等价）；
- **对抗复审补钉 +19**（五位复审「可放行」后把未钉住的行为边界收进套件）：`stream-text.test.mjs` +14（66→80：H2 帧切分/快照驱动 close/长尾跨 refold/伪 close 前缀/帧中段 close off-by-one/丢弃重入两态 + K4 分支 1 单帧 ≥128 尾窗 + K1 快照跨前缀/重入跨边界/用户自定义 markers + K3 cap 释放后再立案 + K5 再立新对象 + K6 128 边界）；`prompt.test.mjs` +4（98→102：rescue 级 1 多成功取最旧 / 级 2 并列取最近 / 无 callId 错断 run / 等 count 并列提醒行 Map 首现序）；`adapter-http.test.mjs` +1（10→11：RESULT_ECHO 前置过滤 includes-true-但-不命中分支）；
- **全量实测 458 条 / 13 文件**（本批 +36 + 补钉 +19；「403/12」为过期基线），沙箱 **418 pass + 40 skip**（40 条 spawn 门不变：39 条 spawn-gated + 1 条 POSIX-only，全在 `adapter.test.mjs`），纯 Windows 终端 457 pass + 1 skip，ubuntu CI 全量 458 0 skip；
- 包面核对：`lib/tool-protocol.mjs`（新）与 `stream-text.mjs` / `lib/adapter.mjs` / `lib/prompt.mjs` 在包内；全部 13 个 `.test.mjs`、`.tmp-audit/`、`.out/` 不进包；`bin/catpaw-cli` 专有二进制不受影响（21 文件 tarball，npm 自动附带的 LICENSE/README 照旧）。

### 二期留口（本批未做，记账）

- **W4 残余**：128K p50 4.7µs 地板（`extractStreamingCalls` 侧 V8 cons 惰性摊平）；
- **conversation boundaryHash 滚动指纹**：`boundaryHash` 现每轮对前缀做 JSON+sha256（实测 0.52–0.54ms/轮），改跨轮增量滚动指纹；
- **K2**：门控层 `#drain` 的 4×indexOf 标记窗口扫描（~99ns/帧）改由 K1 的 KMP 轨道产出「标记刚配平」信号取代（依赖 K1 先行；frontier 等价性风险中，本期未做；其半步「通道暴露 `#tail` 免 30 字 slice（−23ns）」可先行）（本批落地 K1/K3–K6，K2 顺延）；
- **跨轮增量 sigCounts**：`callSignatureCounts` 现每轮 O(transcript)，改「带上轮表 + 增量更新」。

## 1.12.0

防重复调用护栏三层加固：警告挂到工具结果下方（不再只靠 recency 段一行提醒）、提醒在热签名 ≥5 次时升级为停止令、新增漂移型循环捕获（参数逐次拼错、签名永不重复——精确计数结构性看不见的死循环）并给出「复制之前成功的路径」。由「重复调用 ×13」会话实测驱动：单个 read 签名 ×62（同一文件反斜杠/正斜杠两种写法 ×62+×34）+ `Csh\…`、`C:\Users\sworld\…` 路径漂移连败 + 思考链涨到 44K 字的循环规划。

### 结果挂接的重复调用警告（`lib/prompt.mjs`）

- `callSignatureCounts(messages)`（新导出）：`Map<签名, {name, args, count}>`，`repeatedCallSignatures` 改为它的薄封装（返回形状逐字节不变，深等值测试照旧）；
- `repeatedCallHint(entry)`（新导出）：每个 ≥3 次签名的**最近一次**工具结果下方挂警告——3–4 次 ⚠ 注意（「不要原样重试」），≥5 次升级 ⛔ 停止令（「禁止再原样输出这个调用」）。`renderPrompt` 与 `renderDeltaContent` 统一挂接：delta 按**整个 transcript** 计数、只把警告挂进 suffix（重试轮 suffix 为空则只由提醒行承载）。只挂最近一次：最近结果必被 transcript 预算保留（旧条目可能整条被省略，全挂会白白膨胀 prompt）；
- 设计动机：循环中的模型读的是**结果**，不是 recency 段。×13 会话里旧版单行提醒（埋在 `<tool_protocol>` 十行文案末行）被模型直接穿过——同一个 read 签名 ×62 一次没停。

### 漂移循环捕获（`lib/prompt.mjs`）

- `stalledToolStreak(messages)`（新导出）：同一工具**连续 ≥3 次失败**即捕获（中间隔模型的思考不算断；成功、换工具、用户新一轮都断）→ 返回 `{index, name, count, rescue}`。这是精确签名计数看不见的循环：模型重读同一文件，路径拼写逐次退化（`C:\Users\snowb\…` → `Csh\…` → `C:\Users\sworld\…`），每次调用都是新签名、永不触发同名同参计数；
- `stalledToolHint(streak)`（新导出）：挂在最后一个错误结果下——「停止盲目重试」+ **rescue**：找该文件**之前成功用过的写法**（归一化精确优先：反斜杠/正斜杠/大小写差异；其次同 basename 且长度最接近、并列取最近一次成功）原样供复制；没有可救路径时只说「把卡点如实告诉用户」；
- 同一结果可叠三条 hint（参数修正 + 重复调用 + 漂移停止），顺序：`toolErrorHint`（教怎么修）→ `repeatedCallHint`（别原样重放）→ `stalledToolHint`（别盲目重试/复制好写法）。

### 提醒升级 + doctor 诚实化

- `renderReminder` 的重复调用行改**热签名优先**列出（旧版按首次出现序，×62 可能躲在三个 ×3 后面不进前 3）；最热 ≥5 次时从「注意：…」升级「⛔ 停止：…（最多 ×N）」（3–4 次文案逐字节保留，既有测试照钉）；
- doctor「上一次调用」的 `重复调用 ×N` 旧口径 N = **签名类数**而非重复次数（×13 实为 13 类、热类 ×62，读起来像「重复 13 次」）：现单类报 `重复调用 ×<最长次数>`、多类报 `重复调用 N 类（最长 ×M）`；新增 `<工具名> 连续失败 ×N` 遥测行（streak ≥3 才出）。

### 测试口径

- `prompt.test.mjs` 新增 11 条：结果挂接（只挂最近一次 / 5 次升级 / 4 次留注意档 / 2 次双无 / 提醒热签名优先 / 干净 transcript 无警告）、`callSignatureCounts` 归一化、漂移 streak（rescue 精确与 basename 两级、成功断、换工具断、阈值下 undefined）、delta 全文计数 + suffix 挂接 + 重试轮不挂。全量实测 **403 条 / 12 文件**（本批 11 条；「392」为过期基线），沙箱 **363 pass + 40 skip**（40 条 spawn 门照旧），纯终端 / ubuntu CI 全量 403 0 skip。

## 1.11.0

工具调用补全 + 误标纠正：惯用名表扩到 82 项、双前缀守卫、prompt 文案按本轮工具表条件化、hint 预算制 + 惯用名对按目标去重。

### 别名表 47 → 82（`lib/tool-protocol.mjs`）

- **Tier-2 35 条分族追加**（键一律小写——`resolveToolName` 先 `toLowerCase()` 再查表，大写键永远命不中）：子智能体族 `spawn_subagent` / `spawn_agent` / `delegate_task` → `subagent`；web 检索族 `internet_search` / `search_the_web` / `google_search` / `bing_search` → `web_search`；web 抓取族 `get_url` / `fetch_page` / `read_url` / `download_url` → `web_fetch`（GET 语义）；目录族 `get_cwd` / `set_cwd` / `pwd` → `working_directory`；图像族 `read_image_file` / `view_image` / `show_image` → `read_image`、`text_to_image` / `generate_image` / `image_generation` → `agnes_text_to_image`、`text_to_video` / `generate_video` → `agnes_text_to_video`；后台任务族 `bashoutput` / `bashoutput2` / `job_status` → `job_output`、`killshell` / `kill_job` / `cancel_job` / `stop_job` → `job_kill`、`list_jobs` → `job_list`；用户交互族 `ask_user` / `request_user_input` → `ask_user_question`；目标族 `set_goal` → `update_goal`；代码检索 `code_search` → `grep`；
- **`set_goal` 误标修复**：`setgoal` 归一化后距 `getgoal` 仅 Levenshtein-1，旧口径下模糊层唯一劫持——写意图被降级成读（`get_goal`）。表项优先于模糊层，现在 `set_goal` 在 `update_goal` 在场时落 `update_goal`；目标缺席仍自动 no-op；
- **`task` 救援条目**：裸 `task`（Claude Code 的委托工具名）在旧口径下落到模糊层，而 `task` 是 `bash` 的 Levenshtein-2、在 shell 预设里被唯一劫持——委托意图被静默降级成 shell。现加多目标表项 `task` → `[subagent, team_task_create]`（`subagent` 在场则先命中，team 预设只给 `team_task_create` 时落任务板）；两个目标都缺席时为整轮 no-op、模糊层接管。有专测钉死三态；
- **负面纪律注释扩写**（表头「Deliberately NOT in this table」块）：`delegate` / `TaskCreate` 等逐项任务 / `clarify` / `cron` / `remind` / `request_url` / `browse_url` / `download_file` / `open_image` / `screenshot` / `NotebookEdit` / `python` / `code_interpreter` / 文件管理 / `git_*` / `lint` / `browser` / `spawn` / `wait` / `schedule` / `cat` / `open` / `export` / `tts` 族 / `email` 等，逐项钉死「为什么不加」（双竞争、动词歧义、HTTP 动词降级、二进制落盘、无目标或 shell 诚实通道）。`task` 已从此清单移出、改为救援表项（见上条）。

### `safeAlias` 双前缀守卫（`lib/tool-protocol.mjs` 新增导出）

历史/跨源 transcript（另一 provider 导入、CLI 会话回放）里的工具名可能**已经带 `dsh_` 前缀**（`dsh_read`），再经 `aliasTool` 渲染就成 `dsh_dsh_read`。`safeAlias` 幂等：已带前缀原样返回、真名才加前缀。历史渲染点全部换用：`renderBlocks` 的 tool-call 块、重复调用行、`toolErrorHint` 参数修正行（共 3 处）+ tool-addition / tool-removal 块（`[tool available: dsh_read]` / `[tool removed: dsh_grep]` 恰好一个前缀）；本轮目录行与 hint 名字清单仍用 `aliasTool`（输入恒为宿主真名）。

### prompt 条件化文案（`lib/prompt.mjs`）

- **示例 shell 优先（F1）**：`<tools>` 段示例取 `bash ?? pwsh`；bash 示例 `{"command":"ls"}`，**pwsh 示例必带必填项** `{"description":"List files","command":"dir"}`（宿主 pwsh schema `required=[description,command]`，缺 `description` 照抄即 INVALID_ARGS）；无 shell 时示例退化为「无必填参数的工具」兜底第一个、args `{}`，示例行文案改「调用该工具时」；
- **引导句按本轮表拼装（F2）**：「需要执行命令就写 dsh_bash / dsh_pwsh」「需要读文件就写 dsh_read」只在对应工具在场时说，三者全缺席改「（对照上面列出的名字写）」；禁语括号补 Windows 原生 shell 名「（bash / powershell、read_file、write、grep、glob_file_search、list_dir、web_fetch 等 23 个，全部被禁用）」；
- **截断注条件化（F3）**：`truncatedResultNote(tools)` 按本轮表拼装（有 `read` 说 dsh_read 分段读、有 `grep` 说先定位行号、都没有只说「再分段读取该文件」）；`renderMessage` 加第 4 参 `tools`（缺省 = 旧文案原样，两参调用行为不变）；`renderPrompt` / `renderDeltaContent` 把作用域内已过滤的 tools 传下去；
- **提醒行动指引条件化（F4）**：`shellName` 允许 undefined——无 shell 时整句不出「执行命令用 dsh_xxx」（旧口径静态兜底 `dsh_pwsh` 会持续毒化 Unix 会话）；行动提示按工具存在性拼装（bash/pwsh、read、write、edit、grep、glob 各一句）；「创建→write / 修改→edit」动词规则仅当 write 与 edit 同时在时整句渲染（只有 write 出创建半句、只有 edit 出修改半句、皆无不出）；提示全空（极简表）退化为「具体能做什么以上面 <tools> 列表为准」；信号行 / 重复调用 / 防循环行不动；
- **未知工具提示（F7）**：名字清单改预算制——全列表 `join` 后 ≤ 900 字符全列，超预算才 `slice(0,40)` + `…`（本会话 66 名表实测 ~1200 字符、走截断分支；经典小表全列）；惯用名 pairs 改「按目标去重（表序第一个 from）+ cap 8」——8 个 pair 覆盖 8 个不同工具，不再是 6 个同目标变体；
- **bracket 解析器引号名加固**：`parseBracketCalls` 捕获的名字整体被双引号包裹时剥引号；名内含反斜杠再试 `JSON.parse` 还原转义，失败回剥引号结果（非 JSON 参数静默放行行为不变）。

### 其他

- 过期注释修：`parseToolCalls` 的 function 包装注释不再指已不存在的 `salvageNamelessArgs`，改指现行 `rawObjectCallVerdict` / `RawVerdictState` 顶层键判定（object 形裸 JSON 的 function 包装按 not-call 放行，已钉死的设计取舍）；键链代码零改动；
- 测试口径：本批（1.11.0）新增 12 条——`defaults.test.mjs` 表大小 47→82 守卫 + 点检/排除名扩批 + `set_goal` 误标修复专测 + `task` 救援三态专测；`prompt.test.mjs` fullTable 补 10 个 Tier-2 目标 + 端到端保名清单并入 `cron` / `python` / `screenshot` / `remind`（`task` 由模糊劫持改为表项救援，断言 `task`→`subagent`）+ 新增 10 条（F1 示例两分支、F3 截断注条件化与两参兼容、F4 行动指引/动词规则三态、F5 双前缀、F6 工具增删块、F7 pairs 去重与名字清单预算、bracket 引号名、`safeAlias` 单测）。**全量实测 392 条 / 12 文件**（本批 12 条 + 并行 1.10.2 模型别名 6 条；「374/386」为过期基线），沙箱 **352 pass + 40 skip**，纯终端 / ubuntu CI 全量 392 0 skip。

## 1.10.2

模型 ID 别名机制 + 线上对齐：LongCat-2.5 静态行从 `10002544` 切到规范 ID `107`（上游 re-key），旧 ID 降为 `aliases` 保留——发线值走规范 ID、会话连续性 key 保留请求方 ID、白名单/diff 自动归一化。

### 别名机制（`lib/models.mjs`）

- LongCat-2.5 行 `id: "107"`、`aliases: ["10002544"]`、`supportImage: true`（1.10.1 已加）；
- 新增 `findModelEntry(models, id)`：先精确 ID 匹配、再别名匹配——旧 ID 的 `resolveModel` / `imageRequestPricing` 照走不误；
- 新增 `canonicalModelId(models, id)`：`stream()` 发线时用规范 ID（`107`），`conversationKey` 保留请求方 ID（旧会话不炸）；
- `visibleModels` 白名单展开别名：`enabledModelIds: ["10002544"]` 仍命中 `107` 行；
- `catalogueDiff` 归一化 configured 侧 ID：配置表 `107`（含别名 `10002544`）vs 线上 `107` → 无 missing/added，doctor 不再报差异。

### 联动更新

- `lib/adapter.mjs`：`resolveModel` / `imageRequestPricing` 改用 `findModelEntry`；`stream()` 发线值经 `canonicalModelId`；
- `lib/server.mjs`：`WARM_MODEL = 107`；
- `scripts/probe-cli-surface.mjs`：`FREE_MODEL = 107`；
- `examples/*.yml` / `cordis.patch.yml` / 全部测试文件：`10002544` → `107`（历史注释保留）；
- `models.test.mjs` 新增 6 条别名用例（findModelEntry / canonicalModelId / visibleModels 白名单 / catalogueDiff 归一化）。

测试口径 386 → **392 条 / 12 文件**（纯 Windows 391 pass + 1 skip，ubuntu CI 全量 392）。

## 1.10.1

静态模型表补 `supportImage`（7 个 VLM 行），修复 ID 失配导致的图片链路断链。

### 背景

线上 model-types 接口把 LongCat-2.5 的 modelTypeId 从 `10002544` 改成了 `107`（旧 ID 仍可调用，但新条目不在旧 ID 下）。`mergedModel` 按 ID 查线上缓存，`10002544` 查不到 → 合并失败 → 静态行原样返回（无 `supportImage`）→ DSH 宿主视为纯文本模型 → 不传 image block → 图片无法上传。

### 改动

- **`lib/models.mjs`**：`DEFAULT_MODELS` 里 7 个 VLM 行补 `supportImage: true`（LongCat-2.5、GLM-5.3-FlashX、GLM-5.3-Flash、DeepSeek-V4.1-Flash、MiniMax-M3、Kimi-K3.1-Pro、Kimi-K3；与线上 model-types 实况一致）；
- **`defaults.test.mjs`**：旧守卫「静态表不得有 supportImage」更新为「VLM 行必须钉住 true、文本行不得有」；
- 图片转发代码（`adapter.mjs` 的 `image_url` 编码 + `agent.start` content 组装）与 `image.test.mjs` 11 条用例**无需改动**——链路本身完整，只差模型行的门控标志。

## 1.10.0

毫秒级工具通道版（多子智能体：3 路设计 → 4 路实现 → 双路深审 → 修复 → 全量复测 → 深度查漏，goal 驱动）。目标：工具传输 / 应用 / 调用通道顺畅、兼容、毫秒级。

### 门控层重构（`stream-text.mjs`）——传输通道毫秒级

- **帧成本 ~37µs → p50 0.5–0.7µs**（对 1ms 目标 100× 余量）：`TextChannel` 分块存储（`#flat` 128 字尾窗，惰性合并；快照/重复帧 O(1) 识别），KMP 前缀轨取代逐帧 `indexOf`×4 的标记前缀探测，frontier 扫描游标（标记只在未发布区域找一次），`RawVerdictState` 逐字增量裸 JSON 判定机取代每帧重扫（最多 32KB）的参考 verdict；
- **逐字节等价钉死**：参考 verdict（`rawCallVerdict` / `rawObjectCallVerdict`）保留为 oracle，增量机与它**逐前缀差分**（数百个种子 span）；200K 字符混合流发布逐字节一致；close 事件 span 与 `extractCompletedCalls` 逐字节一致；
- **cap 语义**：候选 span（rawStart → 通道尾）一旦超过 32KB **当帧**释放为散文（与参考 verdict 的重扫判定帧一致，深审揪出的回归已修并有专测）；
- 基准 `scripts/bench-gate.mjs`（dev-only，不进包）：W1 纯正文 100K p50 0.6µs / W2 混合 p50 0.7µs / W3 悬置 32K p50 0.5µs（p99 1.5µs）。

### 标记块调用卡随写随出（`lib/adapter.mjs`）——应用通道首卡提前

- 旧行为：标记块里的调用卡要等**整段 JSON 配平 + 整段 parse** 才开卡，首卡延迟 = 整块长度；
- 新行为：`extractStreamingCalls` 逐对象发 open/args/close 事件——**卡片在名字值闭合帧（~41 字符处）开**，参数原文随写随出（`argumentsDelta` 增量），配平帧按 `JSON.stringify(parsed.arguments)` 归一收尾（与旧 `emitToolCallBlock` 输出逐字节一致）；
- 未配平对象（输出上限截断）在 `model_end` / 流尾由 `settleLiveMarkerCalls` 走 `repairTruncatedJsonArgs` 修成可解析参数并注册签名，end pass 不再重发；重复 `model_end` 不重修复、不重开卡；
- F3 折叠口径不变：结构化 `toolCalls` 再送同一调用时折叠进在途 / 已配平卡（前缀折叠），跨响应不折叠。

### 工具协议加固（`lib/tool-protocol.mjs` / `lib/prompt.mjs`）——兼容与自纠

- **字符串感知尾逗号修复**：`stripTrailingCommas`（inString/escaped 状态机）取代全局正则——旧正则会把字符串值里 `"v,}"` 的逗号当尾逗号吃掉、弄坏宿主要执行的参数（深审 major，已修并有回归）；截断恢复路径同套；
- **字符串感知截断切点**：`lastTopLevelClosing` 取代 `lastIndexOf`——旧切点会落在字符串值里的 `]`/`}` 上、丢掉前面已完整的调用；
- **名字键链补 `tool_name`、参数容器链补 `params`**（OpenAI chat-completion 惯用形），与门控侧 `RAW_CALL_KEYS` / `RAW_CALL_ARGS_KEYS` 同批对齐；顶层 `tool_name` 优先于嵌套 `function` 对象（与门控侧 `salvage` 条件一致）；
- **`TOOL_NAME_ALIASES` 扩到 47 项**：shell 家族多目标条目（bash/pwsh 按本轮工具表决议）、`write_file` / `search_web` / `list_directory` / `file_read` / `file_write` 等 Tier-1 训练惯用名；用户 `toolNameAliases` 对同键优先；
- **回合信号进 recency**：本轮 `raw_json` 裸 JSON 挽回 ×N / `malformed_block` 标记块解析失败 ×N 在下一轮 delta 的 `<tool_protocol>` 重申（`renderReminder` 第三参），模型忘写标记 / 写坏块时多一条自纠通道；
- **无名配平对象不再发明空名卡**（宿主 `BlockAssembler` 拒绝空 `name` 的 delta，空名卡装配不出来）：失败载体改为「无法解析」短注 + doctor「标记块解析失败」；有名字的被截断卡仍由 settle 修好留在屏上、抑制短注（重复 `model_end` 不重发）；
- prompt `<tools>` 段 shell 名按宿主实况动态（`dsh_bash` / `dsh_pwsh`），未知工具提示附别名映射行（≤6 对，只列本轮存在的 target）。

### 测试（299 → 374，12 文件）

- 门控层 8 条新用例（frontier / KMP-vs-参考差分 / 快照重投 / 200K 字节一致 / 增量机逐前缀差分 / 两个 cap 帧专测 / 快照 mid-prefix 重投）+ 流式扫描 8 条（open/args/close 事件、差分 vs `extractCompletedCalls`）+ 协议回归 7 条 + 信号提示 7 条 + 别名表守卫 3 条 + 深审修复回归 6 条；
- **口径**：40 条 spawn 门（沙箱基线 334 pass + 40 skip；纯 Windows 终端 39 跑 1 跳；ubuntu CI 全量 374 0 skip）；`adapter.test.mjs` 24→64 条中的 spawn 门用例需 CI 真跑。

## 1.9.0

兼容性加固版（多子智能体：并行审计 → 并行修复 → 全量复测 → 对抗性深度查漏）。行为变更全部有回归用例钉住，**全量测试 257 → 299 条**（顺带校正了文档里早已过期的「257」数字）。

### 宿主契约（`lib/adapter.mjs` / `lib/catalog.mjs`）

- **`resolveModel` 整型归一**：宿主 `normalizeModelInfo` 硬校验 `contextWindow` / `defaultMaxTokens` 为正整数，任一非法会把整个 catpaw 组在选择器里打成 failure 组——`positiveInt` 归一（非正整数 / NaN / 缺失回落默认）；live `contextMax` 覆盖静态值同样加整数门槛；
- **usage payload 补必填**：宿主 `TokenUsage` 的 `inputTokens` / `outputTokens` 是必填，缺失会让宿主 token-meter 投影出 NaN——后端只报 total/cache 时补 0；
- **断连归可重试**：CLI 中途死 / socket 断（undici `fetch failed` / `ECONNRESET` / `other side closed` / `socket hang up`）现在归 `TRANSPORT`（宿主重试 2 次），不再落默认 `permanent` 让宿主放弃；
- **重复 `model_end` 守卫**：同一响应的权威全文再发一遍（边界漂移）不再把回答重复上屏（settle 时「message 已是通道尾部后缀」直接跳过）；
- **`agent_error` 不被断连盖掉**：收尾时拼回后端最后报告的错误文本（如登录态失效提示）；
- **401 / 403 走宿主内置码** `AUTH` / `ACCOUNT_TOKEN_INVALID`（已对照宿主 0.2.2-rc.3 的 `error.ts` 核验：均为内置码且不在 `RETRY_CODE_CHOICES`，不再吃 2 次白试）；
- **非字符串 `model_chunk` content 进 doctor**：CLI 换代漂移时不再静默 EMPTY_RESPONSE，「非字符串正文帧 ×N」进「上一次调用」细节。

### CLI 进程管理（`lib/server.mjs` / `lib/conversation.mjs` / `lib/config.mjs`）

- **挂死 CLI 的重启触发**（`reviveIfHung`）：上次调用 transport/timeout 失败时，`acquire()` 先 ping 一次本地 listener（3s 预算）——死了就 killTree + `ensure()` 重拉，活了原样放行；成功路径零延迟。配 **exit handler 身份守卫**：被替换进程晚到的 `exit` 抹不掉新进程的 `url/proc/ready`（否则挂死场景会泄漏孤儿 CLI）；
- **补排失败不锁死**：`server.configure` 瞬时失败不再把 `discoveryDone` 锁死（只有「CLI 无此 RPC」才锁），记 `discoveryFailure {count, reason}`，下次重拉 / doctor 惰性重试；doctor「原生工具」行带「补排未生效 ×N（原因）」；
- **`planContinuity` 加 `conversationId` 非空守卫**：映射条目缺字段 / CLI 会话库被清时回退全量（`no-conversation-id`），不再把 delta 发进空白新会话静默丢上下文；
- **保活 sweep 记会话前看 reason**：`agent_end reason=error` 的保活会话不再被下一轮续接；
- **win32 未知格式 CLI 候选不再遮蔽原生构建**：`~/.catpaw-dsh/bin/` 里的 POSIX 脚本在 win32 上视为 foreign（`.exe`/`.cmd`/`.bat` 才可 spawn），POSIX 端行为不变；
- **三个脚本口径**：`probe-native-tools.mjs` 的「桥默认」排除表改 import `NATIVE_TOOLS`（23 名，不再手抄 19 名旧表）、`dump-cli-events.mjs` 事件值正则放宽（大写/连字符不漏挖）、`verify-package-win.mjs` 的 `execSync` 对齐 `stdio:"ignore"`。

### 登录与平台（`login.mjs`）

- **win32 登录 URL 被 `&` 截断修复（本轮唯一功能 bug）**：原 `cmd /c start "" <url>` 里授权 URL 的 `&` 是 cmd 命令分隔符，`sid` / `redirect` 参数被丢弃 → 双通道登录同死、只能 5 分钟超时。改 `explorer <url>`（CreateProcess 直传 argv，不经 cmd 解析）；
- **`saveAuth` 权限友好化**：写 `auth.json` 的 EPERM/EACCES 不再裸抛 errno，提示区分「目录写权限 / DSH 沙箱边界」。

### 测试（257 → 299）

- 新增 24 条回归 + 1 条竞态回归：整型归一 / usage 补零（models ×4）、断连 TRANSPORT（adapter-http + adapter 真 socket `streamDeath` fixture）、重复 `model_end`（native-toolcall）、401/403（adapter-http）、非字符串 content 遥测（adapter）、挂死重启 / 补排重试 / sweep reason 门 / **被替换进程晚到 exit 抹不掉新进程**（server-warmup ×8，经 `spawnCli` 测试缝驱动真 `spawnServer`）、`conversationId` 守卫（conversation）、win32 explorer / saveAuth（login ×3）、win32 未知格式候选（defaults）；
- **管道-stdio 探测改跨平台**：`node -e process.exit(0)` 探一次（旧口径「win32 探 `cmd /c exit 0`」作废）——未来 macOS 上的 DSH 沙箱也得到「38 条跳过而非红」的对称保护；ubuntu CI / 纯 Windows 终端行为不变（全跑 + 1 条 POSIX-only 跳过）；
- `spawnCli` 测试缝：`spawnServer` 的 spawn 调用抽成可覆写方法，竞态用例不 spawn 真 CLI。

**口径**：沙箱内 261 pass + 38 skip（全 299 条）、纯 Windows 终端 298 pass + 1 skip、ubuntu CI 全量 299 条 0 skip。文档（`CLAUDE.md` / `VERIFY.md` / `README*.md`）数字与探测口径同步；「badge 裸字符串 spread 乱码」表述按 rc.3 实况更正（宿主原样保留字符串，对象形仍是稳定最小要求）。

**并入的另一条并行工作流**：同一时段另一条工作流在同工作区加固了 `lib/prompt.mjs` / `lib/tool-protocol.mjs` / `stream-text.mjs` / `lib/config.mjs` / `lib/catalog.mjs` / `lib/register-tools.mjs` 方向（prompt 预算截断提示、裁剪工具结果的可操作重读提示、`toolErrorHint` 数组项的「正确/错误」具体示例等），并新增 18 条用例（stream-text +3、prompt +4、models-visibility +3、defaults +6、server-warmup 发现语义 +2）。与本版的宿主契约 / CLI 进程 / 平台改动**互不冲突**，全量测试全绿，一并计入 299 条出货口径。（若非你期望的改动，请核对这 18 条用例与对应源码后决定是否保留。）

## 1.8.3

用例补全与落账版：新增 4 条边界用例，把 1.8.2 之后未记账的 7 条增量用例落账，顺手清了 3 处源码隐患并全仓同步文档口径。**无行为变更**。

- **新增 4 条边界用例**：`stream-text` 钉住 `RAW_CALL_CAP` 32KB 边界（恰好 `RAW_CALL_CAP + 1` 字节的 span → `not-call` 散文放行；恰好 `RAW_CALL_CAP` 仍判定未定悬置）；`prompt` 钉住 `compactSchema` 深度上限（第 4 层退化为类型名、`†` 标记保留）；Levenshtein 距离 2 两端（最近名唯一时仍归一，两名字距离 2 平票时保持原名、交给宿主自己报 `no such tool`）；
- **补落账 1.8.2 后的 7 条增量用例**（套件里已有、此前未记账）：`stream-text` raw-discard flush 2 条（JSON span 前后的散文保留 / 无 raw-discard 时 flush 照发全部未发布尾部）、`prompt` delta no-new-content 2 条（重试探针轮带提示 / 真有新消息的 delta 不带）、`conversation` 内存索引 100 条上限 1 条、`adapter-http.test.mjs` 整文件 2 条（server 层 fake，不 spawn CLI：200 null body 与 throw 的 `acquire()` 都以 TRANSPORT 错误收尾，不崩不挂）；
- **3 处源码隐患清理**（行为不变）：`stream-text.mjs` 孤儿 JSDoc 归位（`flush` 的 dropRaw/echo 说明回到所属方法上方）；`lib/adapter.mjs` 「settled 是 adapter 层哨兵值」的不变式注释上移到 `gate.mode = "settled"` 赋值处旁；`lib/adapter.mjs` `conversationId` 声明上移，消除后文闭包先引用后声明的 TDZ 风险；
- **全仓文档口径同步**：「十个用例文件 / 246 条」统一为 11 文件 / 257 条（`CLAUDE.md` / `README.md` / `README.en.md` / `VERIFY.md`，含 ubuntu CI 全量数字；VERIFY 表格补 `adapter-http.test.mjs` 行）；`CLAUDE.md` 文件树补 `lib/tool-protocol.mjs`（工具名归一 + 四个解析器 + `callSig`）与 `adapter-http.test.mjs`，并补 `fixtures/fake-cli.cmd`、`scripts/verify-package-win.mjs`、`scripts/e2e-windows.ps1` / `e2e-real-cli.mjs` / `dump-sessions.mjs`、`examples/_dbg.yml`、`.github/workflows/test.yml`；`adapter.test.mjs` 头部注释的过期「31 streaming tests」更正为 37 条 spawn-gated 用例；`package.json` 1.8.2 → 1.8.3。
- **宿主 0.2.2-rc.3 核对通过（2026-11-16）**：升级索引无 rc.2→rc.3 条目，dsh-llm 六份源文件静态契约核对差距 0 处，插件代码零改动；CLAUDE.md 宿主节同步。

## 1.8.2

渲染顺序的**时间序块修订**（`lib/adapter.mjs` 块装配重构）：1.7.5 的「每响应至多一个 reasoning 块、一个 text 块 + 文档序 思考 → 正文 → 调用」改为**每个连续的正文 / 思考段落各占一块，按流中真实时间序排列**——每响应无块数上限，`[reasoning][text1][call1][text2][call2]` 这类交错原样保留；每块仍在首次出现时取稳定下标（全程不复用）、`block-end` 仍携带整块最终内容，宿主 `BlockAssembler` 仍按首次出现下标序渲染。

- **实时路由**（流式 `model_chunk` 增量）：一段正文 / 思考只有当「最近创建的块」是同类且仍开着时才延续该块；一旦之后开了异类块（例如调用块），下一个同类的实时段落就开**新块**，不再绕回去续旧块；
- **settle 路由不变式保留**（权威 `model_end` / `turn_end` 尾）：路由到**最近一个同类且仍开着的块**——晚到的正文 / 思考尾巴合并回它扩展的那个块，不会在已定稿的调用卡后面重开块；块开到响应边界、宿主接受晚到的 `block-end`；
- 仅**新开**的思考块剥前导空白（1.8.1 行为），新开的正文块原样保留尾部散文；
- 用例：`native-toolcall.test.mjs` 的 4 条渲染顺序回归里，**文本尾回到原块 / 思考尾回到原块**（settle 路径）两条仍成立，另**新增**实时路径用例（调用块之后实时到达的正文 / 思考段开自己的新块）；
- 文档同步：`PROTOCOL.md`「渲染顺序」节（含 1.8.2 修订注记与回归口径）、`CLAUDE.md`、`README.md`、`VERIFY.md` 的时间序块口径。

**F3：静默双工具执行去重**（`lib/adapter.mjs`）：模型把调用写成裸 JSON（忘标记块）被桥**本地挽回**出一张卡后，CLI 又把同一逻辑调用以结构化 `toolCalls` 重投一遍，旧行为是开**第二张卡**→宿主把工具跑两遍。现每响应记一份本地已出卡（`emittedCallCards`，`emitToolCallBlock` 记录、`finishResponseBlocks` 复位），`emitNativeCallDelta` 建新 native 态时按**同名 + 参数去空白后的相等/前缀**找唯一匹配，命中即**折叠**（`merged` 态，`nativeDone` 记、`closeNativeCall` 守卫、后续帧短路），不再开第二张卡；0 个或 ≥2 个候选一律走原生路径（不猜、不误吞）。参数比对**剥空白**（`stripWs`），紧凑卡与模型带空白的 `toolParams`（`{"command": "ls"}`）也能对上。用例：`native-toolcall.test.mjs` 新增 3 条（裸 JSON 挽回 + 结构化重投折叠成 1 张 / 异名原生调用开自己的卡不误吞 / 带空白参数的重投仍折叠）。已知残留（未修，防误判优先）：无 `toolCallId` 的 `model_end` 调用可经 `end-<uuid>` 新键重开（协议声明带 id，属防御态）；两个完全相同的并行调用塌成一次执行（既有 `liveSig` 特性，非本次引入）。

**清理仓库根的陈旧副本**：删去根目录 `adapter.mjs`、`models.mjs`——经只读普查，二者均无任何活引用（全部 `adapter.mjs`/`models.mjs` 引用都解析到 `lib/`），根 `adapter.mjs` 还是 1.8.2 之前的旧快照、且其自身 import 在根位置无法解析（不可加载），`models.mjs` 与 `lib/models.mjs` 逐字节相同；`package.json` 的 `files` 只发 `lib/`。删前已备份。

- 用例 237 → 246：本版的 `native-toolcall` 实时路径用例（时间序修订）与 F3 折叠用例落地时没有写「237 → N」用例行，套件总数现为 246（adapter 60 / stream-text 32 / prompt 41 / models 26 / models-visibility 24 / conversation 9 / defaults 22 / native-toolcall 20 / server-warmup 8 / login 4）；`scripts/verify-package.sh` 的 `shownCount` 断言同步 12 → 11（LongCat-2.0 `77` 于 1.7.2 下线后的 11 模型表）。（1.8.3 起口径见 257 条 / 11 文件，上行的分解是 1.8.2 时点的快照）

## 1.8.1

模型选择器的成本徽章从「名称串」拆成宿主原生小块：

- 名称只放模型自己的显示名（`LongCat-2.5`），成本改走宿主 `LlmModelInfo.badge` 字段——选择器在名称旁渲染的小块：限时免费档 `success` 绿色 `限时免费`，积分档 `neutral` 灰色 `积分 0.59×`（随线上倍率走），成本未知（Auto）无小块；
- 信息不丢：要积分还是限时免费一眼可辨，只是视觉上「缩小一块」；
- 徽章文本走本地化对象（`{en, zh}`，宿主要求英文键）；`resolveModel`（精确路由）按宿主契约不带徽章，统计/切换行引用的名称同步改回纯名；
- **思考行空白条修复**：LongCat 后端的思考流以裸换行开头（`"\nI made a mistake…"`），宿主折叠的思考行按块的第一行做摘要，前导换行让摘要恒为空 → 思考结束后留下一条 24px 空白条（要点开才展开，现场就是任务流里「思考完毕/运行命令后出现的空白」）。桥现在在新思考块的首段剥掉前导空白（通道层保留原文，权威 settle 比对不受影响；纯空白块直接不出）；
- **裸 JSON 调用的宽容路径**（现场动机：同一条会话里模型 10+ 次「忘记标记块」，把调用写成裸 JSON 数组 `[{"name":"dsh_bash",…}]`，调用丢失、模型反复重写同一调用）：未被任何标记包裹的调用形 JSON 数组现在会被识别并**随写随出**为真工具块——候选在「未发布尾部」里从首个合法 `[` 悬置（`rawCallVerdict` 增量判定：首元素是对象且带 `name`/`tool`/`toolName` 键才算调用形；纯量/无此键/超 32KB 即判散文放行）；配平后走 `parseToolCalls` 常规解析，**名称必须能解析到本轮工具表**才发块，否则整段放行回正文；结构化 `toolCalls` 在场时裸 JSON 视为回声，随 flush 吞掉不重发。doctor「上一次调用」新增「裸 JSON 调用已挽回 ×N」；
- 用例 225 → 237（badge 形状 + 选择器输出 + 前导换行的思考块 + 宽容判定器 6 条门级 + 宽容路径 3 条适配级；既有名称断言改为纯名 + 徽章断言）。

## 1.8.0

深挖 catpaw-cli 的 RPC 面（agent-sdk 源码 + 真机探测），把三个此前没接上的口子补上，修一个安全洞，并顺带修了 Windows 上夹具 CLI 起不来的问题。

### 安全：原生工具面从「写死的 19 个」变成「问 CLI 要」

实测（beta.57 / 妙手 2026.1112.1409）：`agent.getAvailableTools` 报出 **21 个**原生工具——比种子表多出的 4 个里有一个是 **`powershell`**（Windows 构建的平台 shell，和 macOS 的 `bash` 对应）外加 3 个知识库检索工具（`docs_search` / `fetch_docs` / `km_search`）。旧的 19 名排除表挡不住它们：桥默认配置下模型手里一直握着一个**无审批的本地 shell**（现场证据：探测的第一轮，模型就自己掏 `powershell` 去写 `~/.catpaw\memory\MEMORY.md`）。

- 种子表 19 → 23（`lib/config.mjs`，`NATIVE_TOOLS` 现含 `powershell` 与三个知识库工具；未知名字的 `excludeTools` CLI 容忍，并集对每个平台安全）；
- **动态发现 + 运行时补排**：`CatPawServer.discoverNativeTools()` 在服务起来后问 CLI「模型现在可见哪些原生工具」（`agent.getAvailableTools`），默认「全排除」意图下把种子表没见过的名字经 **`server.configure`**（真机验证：不重启、即时生效）补进 `excludeTools`，再回读一遍确认模型可见为 0；
- 意图区分（`excludeAllNative`）：`excludeNativeTools: true`/缺省 = 「全排除」→ 允许自动补排；显式数组 = 用户自己的名单 → 照单执行不扩，doctor 如实报剩余可见面；`exposedNativeTools` 白名单是闭集，新工具天然进不来；
- doctor 新增「原生工具」行：启动后可见 N / 桥自动再排除 M（列出名字）/ 当前模型可见 K；「上一次调用」行带会话 id 与 `agent.status` 实况；「本地服务」行带 `GET /ping` 延迟与 `server.info` 版本。

### 旗舰：conversationId 会话连续性（默认开，`conversationContinuity`）

妙手 App 的多轮对话本来就是这个机制：第一轮发全量，之后只发新消息，CLI 的**磁盘会话库**（`~/.meituan-catpaw/<uid>/projects/<目录>/<会话uuid>/`，跨 CLI 进程重启存活——真机验证：进程杀掉重拉，同 id 继续答对暗号）+ 后端提示词缓存扛住其余。桥 1.7.x 每轮把 DSH 整段 transcript 重新渲染成一个 prompt 发出去：长会话越聊越慢、120K 截断静默丢旧消息、CLI 的上下文压缩永远没机会跨轮生效——「比在妙手里更得心应手」就差这一项。

- 首个轮次 = 从前的全量渲染（`agent.start` 不带 `conversationId`），成功后把「会话 id + 已发消息数 + 前缀指纹 + 合同指纹」写进磁盘映射（`<authPath 所在目录>/dsh-bridge/conversations.json`，100 条上限）；
- 后续轮次只发**新增消息**（工具结果 + 新用户消息；assistant 消息跳过——CLI 会话库里有它自己那份，重发等于让模型读两遍自己的回答），合同（system/工具目录/模式）变了才附带一段 `<context_update>` 全量替换段 + 近端 `<tool_protocol>` 复述；
- 每个回退条件都是**可证明的分歧**，不是猜测：前缀指纹不符（DSH 侧改过历史）/ 历史变短 / 换模型 / 换 permissionMode / 换目录 / 换账号 / 上一轮没跑完（错误、超时、用户中止）→ 一律回退全量渲染（即 1.7.x 行为），映射弃用重写；
- 映射落盘 ⇒ **DSH 重启不丢**：关掉 GUI 再开，会话接着 CLI 会话库走，这是妙手 App 自己也没有的体验；
- 键的 uid 读自凭据文件而非服务实例（首轮时服务还没起来，服务端 uid 为空会把同一会话劈成两个键——测试抓到并修掉）；
- 顺带：warmup 探针改为**复用一个小会话**（id 存 `~/.meituan-catpaw/dsh-bridge-warmup/`），保活 ping 不再每 45 秒新开一个会话、攒一堆垃圾 transcript。

### 修：Windows 上 `.cmd` 垫片起不来（`spawn EINVAL`）

`CreateProcess` 直接执行 `.cmd` 在 Windows 上就是 EINVAL：夹具（`fixtures/fake-cli.cmd`）和任何用户自包脚本壳都起不了，31 条 spawn 用例在 Windows 终端全灭。`.cmd`/`.bat` 改走 `shell: true`（真机验证可带管道 stdio 正常跑），且 kill 路径在 win32 上对壳进程做 `taskkill /T` 整树清理（壳下的 `node` 子进程不成了孤儿）。

### 其它

- `GET /ping` / `server.info` / `agent.status` / `agent.resume` 摸清（`agent.resume` 目前只报完成态、无新收益，未接线）；`scripts/probe-cli-surface.mjs`、`probe-native-tools.mjs`、`probe-configure.mjs` 三个探测脚本入档（可重复跑）；
- 妙手 11-11 → 11-12 更新（`2026.1111.1116 → 2026.1112.1409`）对 agent 侧为空操作：CLI 仍 beta.57（SHA256 `F79493C8…`）、agent-sdk 仍 beta.22、product.json 桥相关键零差异；新增的 office-runtime/agent-browser 等 unpacked 资源树与桥无关；
- `bin/catpaw-cli`（包内 macOS beta.45）仍落后 beta.57 基线，Mac 侧更新后照旧从 App 取新 CLI 替换；
- 用例 210 → 224（`conversation.test.mjs` 9 条新文件 + adapter 5 条端到端：delta 续接 / 编辑前缀回退 / 会话隔离 / 关闭态 / 发现补排；test 35 执行位修复为 POSIX-only 显式跳过，win32 31→30 跑 1 跳）；`defaults.test.mjs` 新增 23 工具种子与连续性默认值守卫。（更正：1.8.0 实际以 225 条收尾——与 1.8.1 的「225 → 237」起跳线一致，上面的 224 少计 1）

## 1.7.5

学习 `dsh-agnes-connect`（pi-ai 的 OpenAI 风格工具流）的**渲染顺序**，把本桥的块装配从「至多一个开块」改成「**每块稳定下标 + 响应结束时按下标顺序收尾**」，纠正一批顺序错乱。

**agnes 那边的不变式**（`@earendil-works/pi-ai` 的 `openai-completions` + `dsh-llm-pi-ai` 的 `toStreamChunks`）：每个块在**首次出现时**拿到稳定下标（文档序：思考 → 正文 → 各工具调用）；增量永远带自己块的下标，块与块可以交错流；`block-end` 携带整块最终内容；收尾按内容数组顺序发 `block-end`，然后 `usage`、再 `finish`。宿主 `BlockAssembler` 按**首次出现下标序**渲染、`block-end` 首次关闭即权威，所以交错增量是安全形状。

**本桥原来的「至多一个开块」设计在四处把顺序搞反了：**

- 文本尾部晚到（标记预留窗、`model_end` 权威全文）会**关闭还开着的调用块**（它的 `block-end` 带着截断参数先出门，权威遍再也进不去），再在调用卡**后面**新开一个文本块——用户看到「工具卡，然后才出正文/思考」；
- 权威参数尾巴因此被开成**第二张同调用卡片**（只含尾巴），一张卡片参数残缺、一张参数是尾巴；
- 思考链尾部同理会跑到正文/调用块后面重开一个 reasoning 块（「思考」渲染在自己的回答下面）；
- settle 跨度只在 `turn_end` 推进：同一轮里第二个模型响应（没收到 `model_start` 时，比如 `agent_restart`）的权威尾被当成对**整轮**文本的比较而丢弃。

现在：

- **每响应一个 reasoning 块、一个 text 块、每个调用一个块**，首次出现时取全局递增下标；增量路由到自己块，跨块交错不再互相关闭；
- `model_end` / `turn_end` / 下一个 `model_start` / 流尾**按下标顺序**收尾该响应的块（pi-ai 的收尾形状），`block-end` 一律携带整块最终内容；标记路径的随写随出调用仍「配平即闭合」，只是各自占独立下标；
- settle 跨度在 `model_start`、`model_end`、`turn_end` 三处都推进（`settleMarks`），缺 `model_start` 的响应也能对齐自己的权威全文；
- `model_end` 的权威参数尾巴收敛成一条 `closeNativeCall`（补差 + 收尾延迟到响应定稿），删掉了旧代码里两段重复的内联发尾逻辑；
- 终端顺序不变式：所有 `block-end` → `usage` → `finish`。
- 用例 206 → 210（`native-toolcall` 新增 4 条回归：文本尾回到原块 / 无 `model_start` 的按响应 settle / 部分参数调用不被正文冻住 / 思考尾不回落到正文后）；`adapter.test.mjs` 的「块不得重叠」断言换成宿主 `BlockAssembler` 的四条不变式（下标稳定、start<end、delta 不出界、end 携带整块）。
- **顺带记录（2026-11-12 实况）**：LongCat-2.5（`10002544`，免费档）后端**已开始提供思考链**——此前文档口径「LongCat 系后端不吐 reasoning，`已开思考，模型未返回思考链` 是常态」作废。桥代码无需改动（reasoning 路径是通用的：`model_chunk.reasoningContent` → reasoning 块，1.7.5 起恒为响应首块，文档序 思考 → 正文 → 调用；doctor 行本就条件化——有思考链显示 `思考链 N 字`，确实没吐才显示未返回标注）；同步更新了 CLAUDE.md / PROTOCOL.md / VERIFY.md / README 的相关口径。

## 1.7.4

妙手 App 就地升级（Windows `2026.1110.2125 → 2026.1111.1116`，2026-11-11）之后的一次**同步核对：桥接侧无需协议改动**，把核对证据与文档口径固化进仓库。

- **CLI 未换代**：新旧安装目录里的 `catpaw-cli.exe` SHA256 相同（`F79493C8…`，`catpaw-cli/1.2.0-beta.57 win32-x64 node-v24.3.0`），事件面与工具排除名单原样，`PROTOCOL.md` 继续有效。
- **App 配置未变**：新旧 `product.json` 深度 diff 只有 version/commit/date 三行；`app.asar` 差异仅 `utf-8-validate` 两个预编译体（约 93 字节）；`paw`（`resources\cli\catpaw-cli.js`）字节相同。登录网关（`catx.nocode.cn`）、模型端点（`ai.catpaw.meituan.com`）、auth.json 格式均不变。
- **线上模型表一致**：`catpaw_doctor` 报「配置 11 个 / 线上 11 个（缓存源: live）；一致；免费: LongCat-2.5」，静态表不用动。
- **文档同步**：`package.json` 与 `README.en.md` 残留的「12 个模型」改为 11；`CLAUDE.md` 用例数（八/196 → 九/206）与 Windows 应用信息更新（现役 `2026.1111.1116`、就地升级机制、与桥无关的新资源树），并新增「妙手应用更新同步检查」一节（CLI 哈希 → 版本串 → product.json diff → 模型表 → doctor → 文档，六步）；`VERIFY.md` 补上 `native-toolcall` / `server-warmup` 两个用例文件与 206 条总数；`lib/config.mjs` 的 19 工具排除名单标注 beta.57 复核。
- **顺带记录**：包内 `bin/catpaw-cli` 仍是 11-4 的 macOS beta.45 构建，落后于 beta.57 基线（Windows 解析走 App 内 PE 构建，不受影响）；Mac 侧妙手更新后应从其 App 取新 CLI 替换。另：`/api/v1/chat/completions` 直连探针（`~/.meituan-catpaw` 的 auth-probe-report v2/v3）证实个人 Passport token 对该端点一律 403/认证失败，薄 OpenAI shim 路线不可行。

## 1.7.3

修一个现场最刺眼的工具调用失败：模型照着 `<tools>` 表里的名字调 `dsh_read` / `dsh_pwsh`，宿主报 `unknown tool "dsh_read"`。对那一次失败的会话逐条归类，**65 次工具错误全部是这一类**（`dsh_pwsh` ×36、`dsh_read` ×15、`powershell` ×4、`dsh_glob` ×4、`dsh_read_image` ×4、`dsh_working_directory` ×2），没有第二条错误路径。

同一个根因还连累了会话存档：**每次重启 DSH，凡是走过 longcat 的历史会话一律报 `assistant/message repeats advertised tool call`，整份历史读不回来。** 原因是 `model_end.toolCalls` 用的 key 和增量帧不同，于是每个调用都被补发成一个「同 id 的新块」——宿主按 id 记工具结果、存档也按 id 校验，一条 assistant 消息里同一个 id 出现两次就直接判损坏。两份现场日志都印证了：多调用那条消息里每个 id 恰好出现两次，单调用（走文本标记块那条路）的消息一个重复都没有。

- **结构化主路径补上同一套工具名归一**：`model_chunk.toolCalls` 与 `model_end.toolCalls` 现在和文本标记块走同一个 `resolveToolName`（`dsh_read` → `read`、`dsh_pwsh` → `pwsh`）。此前 `dsh_` 前缀只在文本标记块那条路上被剥掉，而结构化路径是主路径——模型读的是带前缀的目录，回的却是结构化 `toolCalls`，桥把 `dsh_read` 原样交给只认识 `read` 的宿主。
- **`powershell` → `pwsh` 别名**：Windows 宿主把 shell 工具叫 `pwsh`，`powershell` 是模型训练里的叫法；补进别名表（目标名必须在本轮工具表里才生效，否则交给宿主自己判）。
- **结构化调用的状态 key 从 `index` 换成 `toolCallId`**：CLI 的 `index` 是**单次模型响应内**的序号，下一个 `model_start` 就从 0 重新开始（它自己按响应维护列表来切参数尾巴）。桥却把 `nativeState` 按 `index` 存在整个流上，于是第二次响应的第一个调用会复用第一次响应的状态，`publishedArgs` 累乘成 `{"command":"a"}{"command":"b"}` 交给宿主。`model_end.toolCalls` 是原始 `tool_use` 块（只有 `toolCallId`、没有 `index`），现在两边用同一个 key；只带 `{index, toolParams}` 的尾巴帧经「当次响应的 index → key」映射归位。
- 用例 204 → 206（新增两条：跨响应参数累乘、`model_end` 补发同 id 块）。旧写法下这两条都会红。

## 1.7.2

把「这份 CLI 是不是给当前平台的」从难懂的 `ENOENT` 变成一行诊断，并在 Windows 上打通真实 CLI 的端到端路径：

- **`classifyCliBinary` 魔数识别**：spawn 前读已解析 CLI 的前 8 字节，识别 Mach-O / PE / ELF。二进制与当前平台不匹配时，doctor 的 `catpaw-cli` 行报 `⚠ 是 Mach-O 64-bit (macOS) 二进制，无法在 Windows 上运行 → 用 cliPath / CATPAW_CLI 指定本平台构建`，adapter 的 `start()` 以同一诊断提前失败，不再等一个难懂的 `ENOENT`。包装脚本（`.cmd`/`.bat` 垫片）没有原生魔数，永远不被拦。
- **解析优先本平台构建**：候选（`cliPath` → `CATPAW_CLI` → 包内 → `~/.catpaw-dsh/` → 妙手 App 内）里存在者优先取对味平台的一份。妙手 Windows 版自带 `catpaw-cli.exe`（PE win32-x64，装在 `%LOCALAPPDATA%\CatPaw\resources\app.asar.unpacked\...\agent-sdk\bin\`），装了它就不需要任何配置——**Windows 上真实 CLI 的端到端从此可做**（登录态用同机的 `%USERPROFILE%\.meituan-catpaw\auth.json`）。妙手就地升级会把旧安装目录改名成 `.old-<时间戳>`，解析永远跟现役目录。
- **VERIFY.md 记录各宿主的可跑范围**：包内二进制是 macOS 构建；Windows（装妙手）与 macOS 全层可跑，没有本平台构建的宿主第 3 层做不完、报「平台不匹配」而不是 `ENOENT`。
- **静态模型表刷新为 2026-11-10 线上实况（beta.57 口径）**：11 个模型——LongCat-2.0（`77`）已下线；GLM-5.3 全系（FlashX / Flash / GLM-5.3）上下文上限降到 800K；免费档只剩 LongCat-2.5。`defaults.test.mjs` 的目录/免费档/档位/上下文窗口守卫与两个 README、`verify-package.sh`、`CLAUDE.md` 同步更新。
- **31 条 spawn 用例由「平台跳过」改成「环境探测」**：win32 上先探一次管道 stdio 的 `cmd /c exit 0`（与 adapter 拉 CLI 的 `stdio: ["ignore","pipe","pipe"]` 同形）——Node 的 child_process 被挡的环境（DSH Windows 沙箱：管道 spawn 报 EPERM，`inherit`/`ignore` 不受限）才跳过；纯 Windows 终端与 CI 全量运行 196 条。
- 用例 191 → 196。

## 1.7.1

修一个现场反复出现的工具调用失败：模型调 `todo_write` 这类**列表型工具**时宿主报 `invalid arguments`——它把数组元素填成 `subject`/`activeForm`/`text` 这些凭记忆发明的属性，而宿主要的是 `content`/`status`。根因是 prompt 里 `<tools>` 段的紧凑 schema **只渲染顶层属性**，`array`/`object` 的嵌套形状对模型不可见，它只能靠训练先验猜；且参数报错后没有自纠路径，下一轮照猜。

- **紧凑 schema 嵌套感知**：`array` 带上元素形状（`array<{content:string,status:string[pending|in_progress|completed]†}>`），`object` 按自身 `properties`/`required` 逐层渲染；`additionalProperties: false` 的对象标 `†`，`<tools>` 段加一句「不要发明 schema 里没有的属性」。`todo_write` 的真实形状第一次对模型可见。
- **参数错误带修正提示**：`tool_result` 命中参数形态错误（`invalid arguments` 一类）时，结果下方附上该工具自己的 schema；工具名不存在时附上本会话可用工具名清单——下一轮有依据可自纠，不用重猜。
- **工具名归一**：训练惯用名（`read_file`/`TodoWrite`/`update_plan`/`fetch_url`/…）映射到宿主当轮提供的真名（**目标名必须在本轮工具表里存在才生效**，映射不到再走模糊匹配：大小写/下划线不敏感 + Levenshtein ≤ 2 且必须唯一命中）。归一记数进 doctor「上一次调用」的 `工具名归一 ×N`。
- **recency 护栏加强**：`<tool_protocol>` 段加一行「arguments 严格照 schema 形状写（含 array<> 嵌套），传未列出的属性会被直接拒绝」。
- 用例 155 → 165。

## 1.7.0

这一版解决两件事：**给模型一点本机能力、又不让它裸奔**，以及**工具调用写完就能看见，而不是「结尾一串」**。另外 doctor 的「上一次调用」行补齐了 CLI 运行遥测。

- **`exposedNativeTools` 原生工具白名单（新配置键）**：把一组原生工具名以 `includeTools` 交给 CLI，**取代**排除名单——非空时整个原生面就是这份名单，其余工具全没了（与 `excludeNativeTools` 不是叠加关系）。用法是「中间态」：只列只读工具（`read_file`/`glob_file_search`/`list_dir`/`grep`/`read_lints`/`fetch_rules`），模型就有了本地读/搜能力，写/Shell 仍走 DSH 标记块 → 宿主 `write`/`edit` 的审批。白名单混入任何写类工具，或 `web_fetch`/`web_search`（网络出口），`catpaw_doctor` 的原生工具行由 ℹ 转 ⚠；全量原生（`excludeNativeTools: false`）同 ⚠——无头桥接没有审批界面，写/网络暴露就是裸奔（`dontAsk`/`bypassPermissions` 下模型对本机直接行动；`default`/`plan` 下需审批的调用停在 `interaction_pending` 无人放行）。
- **工具调用随写随出**：此前标记块里的 JSON 数组要等流结束后整体解析、一次喷出，多个调用「结尾一串」；现在每个调用对象配平的瞬间（`extractCompletedCalls`）就发 `block-start`/`tool-call-delta`/`block-end` 三连，多调用按写入顺序逐个出现。流尾权威遍按签名去重（live 遍与 end 遍不会把同一个调用发两遍），被截断的尾部对象由 end 遍补全而不是丢弃。
- **doctor「上一次调用」行带上 CLI 运行遥测**：`N 轮`、`N 次模型调用`、`上下文被压缩`/`压缩失败`、`重试 N 次`、`原生工具 ×N`、`后端自动重启 ×N`（`agent_restart`——CLI 自己重启卡住的轮次，用户体感「一直在重复思考」的来源之一）、`重复调用 ×N`、`标记块解析失败`、`后端确认停止`、未渲染事件清单。普通的单轮运行保持沉默（有值得报的才出后缀）；另加「最近几次调用」（近 3 次）——doctor 报告在模型回合里生成，「上一次调用」已被本回合覆盖，有了历史才找得到用户问的那次失败。
- **防重复调用护栏**：`repeatedCallSignatures` 扫 transcript 里 assistant 的工具调用块（同名同参，字符串/对象参数归一），≥3 次就在 recency 段的 `<tool_protocol>` 里加一行「不要重复执行相同调用」，模型不再原地循环复读。
- **PROTOCOL.md 事件面梳理**：34+4 事件目录（「实测 / 目录」两级标注）、DSH 侧 chunk/block 的三条硬边界、逐事件桥处置、思考链三落点结论；升级 CLI 后 `node scripts/dump-cli-events.mjs` 重挖事件目录对照。
- 用例 133 → 155。

## 1.6.0

这一版回答一个用户反复反馈的问题：**「这个模型在 DSH 里呈现不出它的能力」**——思考链和工具调用都显得「没开」。根因是插件一直在用一张 2026-11 的静态快照代表模型：推理档位对所有模型一律是同一套 low/high/max，上下文一律 1M，且调用花了多少 token、多少积分，DSH 完全不知道。现在这些都跟着模型自己的 `parameterDefinitions` 走。

- **推理档位按模型各自的参数定义生成**：`model-types` 接口的 `parameterDefinitions` 现在原样带进目录（`paramDefs`）。档位表因此是模型真实的——
  - MiniMax-M3.1-Flash 是五档 `低/中/高/超高/最强`（`xhigh` 以前根本选不到）；
  - DeepSeek-V4-Pro 只有 `均衡/极致` 两档，不再有它并不支持的「低」；
  - 档位名与「消耗更多积分」提示直接抄自线上 `displayName` / `increasesCost`。
  选中的档位值**原样透传**给后端（`effort: "xhigh"` 之类），不再套通用映射；`off` 时不再附带一个 `effort: "low"`（后端只在思考开启时才用它）。没有定义的自定义行配置仍走旧的通用档位。
- **上下文窗口按模型自己的上限**：静态表同步为线上值——GLM-5.3 是 800K、DeepSeek-V4.1-Flash 600K、DeepSeek-V4-Pro 700K，其余 1M；线上缓存每次刷新时再用 `contextMax` 覆盖。
- **每轮用量进 DSH**：`model_end` 的 `contextInfo.usage`（prompt/completion/cache 分词数）与 `agent_end` 的 `roundInfo.creditCost`（积分）现在合成一个 `usage` chunk 交给宿主——DSH 的回合统计（input/output/推理 token、积分成本）从此有数，不再只有「跑了」。
- **doctor 能回答「为什么没有思考链」**：「上一次调用」一行记下本轮思考链字数与积分；开思考但模型没返回 reasoning（LongCat 系后端目前的行为）会明确标注 `已开思考，模型未返回思考链`，而不是让人以为桥接坏了。
- 线上参数定义随 10 分钟缓存生效：上游加档位/改上下文上限，选择器与下一轮调用自动跟上，离线退回静态表（静态表本身已是本次线上实况的快照）。
- 用例 118 → 133。

## 1.5.0

模型选择器学会「免费优先、积分挡门」。参考 `dsh-connect-miaoshou` 与 `dsh-agnes-connect` 两个兄弟插件的做法，落到本插件的 `listModels` 缝上：

- **`hidePaidModels`（默认开）**：选择器只展示积分倍率为 0（「限时免费」）的模型——当前是 LongCat-2.5 / LongCat-2.0 两条。首次安装不该在没看见的情况下把扣积分的模型塞进选择器；显式写 `false` 恢复完整列表。
- **免费模型置顶，名称带成本徽章**：`GLM-5.3 · 0.59×`、`LongCat-2.5 · 限时免费`，挑模型时不用回 App 对价目。
- **`enabledModelIds` 白名单**：与免费档取交集；交集为空时退回未过滤列表（选择器宁可全显也不能空着）。
- **倍率是活的**：静态表里的 `rate`/`marketing` 抄自妙手 `model-types` 接口的 `extendedInfo`，插件另挂一份 10 分钟 TTL 的线上缓存，调价/上新免费模型时显隐划分跟着上游走；离线退回静态值，选择器与对话永不依赖网络。
- **`catpaw_config` 工具**：不带参数读现状（开关/白名单/展示条数）；带参数经宿主 config editor 写回，插件重载即生效、选择器自动刷新（`llm/models-updated` 广播）。
- **`catpaw_doctor` 的「模型表」行**：加上免费名单、线上/静态倍率漂移、缓存来源与当前显隐状态。
- 显隐只是选择器层规则：被挡住的模型照常可作会话默认、照常可调用。
- 顺带把测试做成了跨平台：win32 上 .mjs 夹具无法直接 spawn（EFTYPE，.cmd 垫片在此环境也是 EINVAL），20 条流式用例显式跳过、ubuntu CI 覆盖；POSIX 路径与文件权限断言加了平台适配。用例 95 → 118。

## 1.4.0

这一版几乎全是「让它真的能用」的修复。如果你在 1.3.0 上遇到过答案被截断、重复、半天不出字、工具调用不生效、停止按钮没用——对应条目都在下面。

### 回答「中断、不连贯」

- **模型照抄历史里的假调用格式**。提示里的历史工具调用被渲染成 `[tool call: dsh_read {...}]`，模型读了自己的历史，就用这种"人话"格式继续写下去——插件不认，什么都没执行，一轮对话就断在那里。七个真实会话都有这个痕迹。现在历史按**真正的标记块**渲染，模型照抄就是合法的；同时 `[tool call: …]` 这种旧格式也被当作标记解析，旧会话同样能跑。

### 流式与显示

- **答案不再被截断或重复**。`model_chunk.content` 是增量而非快照，旧实现按快照处理，导致长回答丢字；`model_end` 每轮都带全文，又被整段追加了一次。现在按轮对齐，逐字拼接与模型输出一致。
- **首字立刻出现**。标记保护原本无条件保留末尾 21 字（约半秒空白），现在只保留「可能构成标记前缀」的尾巴。
- **reasoning 单独成块**，顺序为「思考 → 正文」，两块都不丢。

### 工具调用

- **妙手自带的 19 个工具在启动时被排除**（`excludeTools`）。此前模型会调用它们、被拒、然后向你解释"我做不到"——单文件任务成功率约 1/3；排除后实测 6/6。
- **三种工具格式都能解析**：本插件的标记块、LongCat 原生 `<longcat_tool_call>`、DeepSeek 的 `<｜｜DSML｜｜>`。
- **历史里的工具调用按 `dsh_` 别名渲染**，不再和提示里的协议自相矛盾。

### 生命周期

- **停止真的会停后端**：中止时向 CLI 发 `agent.stop`，不再空烧额度。
- **不会再无限转圈**：心跳帧不再重置空闲计时，超时后中止并停止后端。
- **`agent_end` 异常不再伪装成正常结束**，会明确报「CatPaw 提前结束（reason）」。
- **失败码可被 harness 重试**（TIMEOUT / RATE_LIMIT / SERVER / TRANSPORT 等），而不是一律当成永久错误。

### 诊断

- `catpaw_doctor` 新增「上一次调用」一行：时间、模型、结局（`stop` / `tool-calls` / `stopped` / `timeout` / `error`）、耗时与细节。用户主动停止显示为 `stopped — 用户中止`，不再被当成故障。

### 修复的隐患

- **prompt 预算可能被自己的前导撑爆**：system 段、工具目录、结尾协议块现在从同一份 `maxPromptChars` 里分配。
- **扫码登录后新 token 到不了正在运行的 CLI**：启动签名变化时会在两次调用之间重启 CLI，无需重启 DSH。
- **重启 CLI 不再打断在途调用**（并发会话时尤其重要）。
- **工作目录解析**：`workingDirectory.get()` 返回 `undefined` 时正确回退到会话 header，而不是让妙手在自己目录里跑。
- **历史里的工具调用参数**若是对象而非字符串，不再渲染成 `[object Object]`。

### 打包与跨平台

- **自带二进制丢失可执行位**：git 记录为 `100755`，`package.json` 声明 `bin`，运行期遇到 `EACCES` 还会自动 `chmod +x` 重试一次。此前 Linux 用户安装后第一次调用即失败。
- **模型目录只有一个来源**（`index.js` 的 `DEFAULT_MODELS`），行配置不再重复一份。

### 测试与文档

- 用例从 57 条增至 92 条，六个文件，全部离线。
- 新增 `scripts/verify-package.sh`（打包层，CI 每次跑）与 `scripts/verify-bundle.sh`（安装形态：文本 + 工具调用 + doctor + 自带 CLI）。
- 新增 `VERIFY.md`：四层验证清单，含每步期望输出与失败对照表。
- README 快速开始改为真实路径（装插件 → 扫码 → `catpaw_doctor`），CLI 副本放置说明降级为独立小节。

## 1.3.0 及更早

初版：把妙手（CatPaw）的 12 个模型接入 DeepSeek Harness，支持按模型区分的推理档位、扫码登录与 `catpaw_doctor` 自检。
*（内容由AI生成，仅供参考）*
