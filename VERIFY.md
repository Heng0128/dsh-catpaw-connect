# 验证清单

这份文件回答一个问题：**怎么确认这个插件是好的**。它区分离线单元测试、打包核对、需要真实账号的宿主验收，以及尚未纳入已验证结果的 GUI 手动清单。

每一项都可以独立执行；越接近真实宿主路径，越依赖本机环境。本文只对 Windows x64 负责：Linux / macOS 不在支持范围，也不声称在那边做过验证。

---

## 第 1 层：单元测试（离线，Node.js 22 本地矩阵）

```sh
node scripts/test-suite.mjs                            # 显式 22 文件清单，默认并发
node scripts/test-suite.mjs --test-concurrency=1       # 串行
node scripts/test-suite.mjs --test-concurrency=4       # 中间并发
node scripts/test-suite.mjs --experimental-test-coverage # 覆盖率
node scripts/test-suite.mjs --test-reporter=tap | node scripts/check-tap.mjs
```

| 文件 | 守住什么 |
|---|---|
| `stream-text.test.mjs` | 增量/快照归一、标记切分、首字延迟、跨帧标记、配平工具调用对象的抽取 |
| `prompt.test.mjs` | 工具协议文本、别名、裁剪、prompt 预算、消息渲染、重复调用与连续失败护栏 |
| `models.test.mjs` | 模型专属推理档位、`modelParams`、别名归一、线上元数据合并、`usage` 同时具备输入/输出 token、不广告 `defaultMaxTokens` |
| `models-visibility.test.mjs` | 免费/积分显隐、成本徽章、免费置顶、线上目录覆盖、磁盘目录往返、profile 内存/磁盘隔离与身份校验 |
| `adapter.test.mjs` | 适配器端到端（`fixtures/fake-cli.mjs`）、结构化工具调用、白名单启动参数、运行遥测、宿主 `BlockAssembler` 顺序；中途失败留可续 marker、工具已执行时走 `resume` 且不重发前缀 |
| `adapter-http.test.mjs` | HTTP 层错误归一；`maxTokens` / `temperature` / `stop` 在启动后端前永久拒绝 |
| `tool-protocol.test.mjs` | 轮内工具名解析、别名映射、marker / LongCat / DSML / bracket / orphan 解析 |
| `conversation.test.mjs` | 续接决策与指纹、索引损坏恢复、顺序旧实例合并、先合并后限额、唯一临时文件原子写入与失败清理；未完成回合的三路恢复（`resume` / `continue` / `fresh`）与前缀失效回落 |
| `defaults.test.mjs` | 配置默认值、正整数安全整数校验、`warmup` 默认开启且仅显式 `false` 关闭、原生工具排除/数组/`false`/白名单语义、CLI 解析 |
| `login.test.mjs` | 授权 URL、凭据文件结构与权限、凭据原子替换、model-types 归一 |
| `native-toolcall.test.mjs` | 结构化 `model_chunk.toolCalls`、无名参数帧缓冲、同名判重与到达顺序、marker 回声折叠、隐式响应边界、实时/settle 渲染顺序 |
| `server-warmup.test.mjs` | best-effort 保活、显式关闭、发现缺失 RPC 保留旧行为、确认残留或异常工具表面时拒绝真实调用、共享发现独立等待者取消、冷启动/维护/重试竞态、生命周期重置、健康检查/槽位排队转发取消信号 |
| `app-discovery.test.mjs` | 本地服务发现、端口/PID 过滤、`server.info` 与失败降级 |
| `image.test.mjs` | vision 路由的 image_url 编码、offloaded 降级、视觉 token 计价 |
| `host-guard-hard/core.test.mjs` | 宿主守卫的精确/漂移拒绝、救援句前缀、连续链计数与拒绝时状态不变 |
| `duplicate-and-noise.test.mjs` | 结构化/延迟名称/marker/DSML 重复调用在宿主可见前抑制、同名不同参仍可执行、doctor 抑制遥测 |
| `orphan-marker.test.mjs` | 孤儿闭合标记可执行、无名对象块不静默丢弃、原生调用与孤儿/结构化重复只执行一次 |
| `retry-budget.test.mjs` | 第⑤⑥步：后端重试的可见性与有限性（`emitStatus` 后正文出现「已自动重启（第 N/M 次）」、预算耗尽中止的文案与 `kind=backendRetryExhausted` 不得复用「安全上限」/旧「预算耗尽」、中止前正文保留、`failure.budget` 随判定下传且两层预算不相乘）、`timeout.*` / `retry.*` / `thinking.*` 分组键优先于扁平镜像键、`timeoutMs` / `idleTimeoutMs` 仍可解析且逐键告警一次、看门狗按时长取自新键而非硬编码 |
| `tools.test.mjs` | 四个工具的预取消信号、登录/授权探测取消、doctor 取消、配置编辑器可取消、活动 profile 的线上目录计数 |
| `client.test.mjs` | 浏览器侧 vm 用例（自写迷你 React 渲染器 + mock locale/configForms/fetch）：插件页注册契约、首屏分组与覆盖 chip、暂存→保存 ops+revision、字段级校验拦截、恢复默认 unset、白名单归一与工具条计数、设置页只读面板与失败重试 |
| `panel-api.test.mjs` | Host 侧只读状态桥：快照脱敏边界、合并、路由与门禁、`applyPanelPatch` 供 catpaw_config 写回 |
| `local-fast-path.test.mjs` | 本地确定性快速通道：真实 DSH 工具形状下的保守解析、参数键按目标 schema 动态推导、只读白名单门控、stream 级契约 |
| `drift-cutover.test.mjs` | 漂移即接管：结构化调用必失败时于 `model_end` 截断回合、把完整调用交给宿主、丢弃被污染的 CLI 会话 |
| `settings-cache.test.mjs` | `readSettings` 按 config 对象记忆化：命中与失效语义 |
| `settings-schema.test.mjs` | Config schema：宿主 schemastery 缺席时降级为 `undefined` 且不崩、入口导出契约 |

**通过标准**：退出码 0、TAP plan 与 `# tests` 相等、`# fail 0`、`# pass + # skipped == # tests`、总数不少于 763、skip 不超过 1。`scripts/test-suite.mjs` 固定列出 28 个测试文件，避免本地 `.out` 快照或新增但漏进 CI 的套件影响口径。需要 spawn 的用例先做管道-stdio 探测；Windows 上 POSIX-only 执行位用例按平台跳过，受限沙箱可能跳过 spawn 用例，此时 skip 上限会如实失败而不是静默放行。

已知持久化边界：模型目录已按归一化绝对 `authPath` + 归一化 `baseURL` 隔离到内存桶与 SHA-256 profile 文件，并校验文件内身份；会话索引的合并与原子替换都在 `conversations.json.lock` 目录锁内完成（2 秒超时则跳过本次写入）。

---

## 第 2 层：打包（离线）

```sh
./scripts/verify-package.sh          # bash 环境
node scripts/verify-package-win.mjs  # Windows 包验证
```

两条路径都执行 `npm pack`，核对公开文件清单，确认测试、夹具、示例、脚本和凭据没有混入包，再以宿主方式加载模块。Windows 脚本还会装进一个临时项目，检查导出、模型与工具注册，以及 CLI 路径解析；加载过程不得启动 CLI。

**通过标准**：脚本退出码 0，包内容完整、临时项目可加载、模型/工具注册正确。附带 CLI 的真跑只发生在宿主架构匹配时；外来架构打印 `skipped a live run` 是预期行为，不构成该平台的验证结论。

---

## 第 3 层：安装形态（需要真实账号）

```sh
./scripts/verify-bundle.sh            # 加 --offline 只验组合，不调模型

# Windows 等价物（逐步复刻，2026-11-26 实跑 exit 0 / 7 环节全 PASS）
powershell -ExecutionPolicy Bypass -File scripts/verify-bundle-win.ps1
powershell -ExecutionPolicy Bypass -File scripts/verify-bundle-win.ps1 -Offline
powershell -ExecutionPolicy Bypass -File scripts/verify-bundle-win.ps1 -DSH <path\to\dsh.cmd>
```

Windows 版对 `dsh 0.2.2-rc.5` / PowerShell 5.1 做了三处必要修正，改脚本前先读文件头注释：rc.5 **没有 `dsh verify` 子命令**（一律 `dsh --profile verify X`）；`Set-Content -Encoding UTF8` 会写 BOM 而 dsh 对原文 `JSON.parse`，profile 文件必须用 `UTF8Encoding($false)`；headless 的 `cordis.patch.yml` 出厂是空数组 `[]`，必须剔除而非追加。它依赖本机 `dsh` 与 `~/.dsh/profiles/headless`，因此**只在真机跑**，CI 仅做语法解析。

它把仓库打包、装进一个临时 DSH profile（bundles 里加 `dsh-catpaw`），然后依次：

| 阶段 | 期望输出 |
|---|---|
| 组合配置 | `bundle row present` |
| 纯文本调用 | `answer: 你好` |
| 工具调用 | `tool call round-tripped: nonce-…` |
| 自检 | `catpaw-cli: …/node_modules/dsh-catpaw/bin/catpaw-cli` |
| 打包完整性 | `vendored CLI present and executable` |

**这条脚本覆盖了 `dsh plugin add` 之后的真实形态**，除了 GUI 界面本身。

### 宿主侧工具调用验收（`scripts/acceptance-host-tools.mjs`，Windows 可直接跑）

`verify-bundle.sh` 需要 bash，Windows 侧现由 `scripts/verify-bundle-win.ps1` 逐步等价复刻；而下面这个脚本补的是另一个空缺：它不走插件内部、也不 mock，而是**真的起一个 `dsh headless` 宿主进程**，让模型经由插件把工具调用打回宿主执行，再对宿主吐出的 `--json` 事件逐项断言。

```sh
node scripts/acceptance-host-tools.mjs            # 三个场景全跑
node scripts/acceptance-host-tools.mjs --keep     # 保留临时目录便于排查
node scripts/acceptance-host-tools.mjs --verbose  # 打印完整事件流
# 换 dsh / 换 patch：DSH_CMD=... DSH_PATCH=...
```

它做的事：`dsh --patch ./examples/headless-catpaw.yml --profile headless --json "<问题>"`，Windows 上经 `cmd /c` 调 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`（**不要用 PowerShell 调**：`dsh` 可能被解析成别名，且进度流会夹进 CLIXML 噪声，把 stdout 的 JSON 事件冲掉）。

三个场景与断言：

| 场景 | 做法 | 断言 |
|---|---|---|
| 纯文本回复 | 要求只输出一串指定字符 | 退出码 0、有 `final` 事件、正文含该串字符、**没有发生任何工具调用** |
| 单工具调用 | 让模型用 Shell 读一个临时文件并复述 `TOKEN=` 后面的值 | 退出码 0、发生了工具调用、**其中一次是 shell 调用且命令里引用了该文件**、该调用结果为 `completed` 且输出含文件里的随机值、最终正文也含该随机值 |
| 双工具并行 | 要求在同一条消息里发起两个 Shell 调用，分别读两个临时文件，A 在前 B 在后 | 退出码 0、至少两次 shell 调用、两次分别指向两个文件、**这两条落在同一个 `step` 内（即同一条消息的多调用块）**、两条结果各自含对应真值、正文里 A 出现在 B 之前 |

口径说明：纯文本场景要求**零调用**（否则不算纯文本）；单调用/双并行场景看的是"有没有那次指向目标文件的 shell 调用、有没有拿到真值"，**不卡调用总数**——实测模型偶尔会先发一条试探命令（`echo probe`），或改用内置 `read` 工具而不是 shell，卡总数会让脚本随机红。

**为什么真值必须随机、只写在文件里**：实测发现只要答案能从提问本身推断出来（比如让模型"读一个内容是 `hello` 的文件"），模型会跳过工具调用直接作答——这类轮次看起来"通过"，实际什么都没验到。所以脚本每次运行都用 `crypto` 现生成 12 位真值、只落盘、不写进提问，并额外断言"提问里不含该真值"。

临时文件写在系统临时目录（`os.tmpdir()`）下的独立 mkdtemp 目录，跑完即删（`--keep` 时保留并打印路径）；不碰 `packages/cli-*/bin/catpaw-cli`。

**通过标准**：末行打印 `结果：PASS`，退出码 0。每次运行都会重新生成随机真值；验收时应重复执行本命令，要求每一次都独立通过，不沿用上一轮的真值、断言数或耗时。

任何一项断言不通过都会打印 `[FAIL]`、**把该场景的真实 stdout/stderr 与退出码整段倒出来**，并以退出码 1 结束（便于当 CI 门禁或回归对比）。

### 超时四分类三关实测（2026-11-27，Windows 本机真机）

口径：全部走**真实 CLI 帧流**（`catpaw-cli.exe server` + 妙手账号，`LongCat-2.5`，积分 0），无夹具、无 mock。脚本以宿主方式加载插件、直接驱动 `CatPawAdapter.stream()`，用缩短的 `timeoutMs` / `idleTimeoutMs` 把"十分钟等一次"的观察压到分钟级——**缩的是阈值，不是帧流**，判定逻辑与默认值走同一条代码路径。

| 关 | 变量 | 实测观测 | 结论 |
|---|---|---|---|
| 第 1 关：有进展不许当静默 | 真实工具回合，`idleTimeoutMs=20000`（默认 300000） | 51.2 s 完整跑完：6 个工具调用块、原生工具帧 ×8、5 轮模型调用、最大帧间隔 13.5 s < 20 s，**零打断** | 工具帧（`tool_execution_*`）确实计入语义帧并刷新空闲窗口；有进展的回合不会因空闲阈值被误杀 |
| 第 1 关反向：真静默才报警 | 真实长推理回合，`idleTimeoutMs=8000` | 288.9 s / 1740 chunk / 5985 帧（其中语义帧 5980），最大帧间隔 8.4 s，恰在尾部超出 8 s → 触发；错误码 `STREAM_CLOSED`、`kind=interrupted`、文案「断流（有进展后静默）」 | 阈值语义精确：间隔未超即不触发；一旦触发，归类为 `interrupted` 而非 `silence`——这正是本轮要修的自相矛盾记录 |
| 第 2 关：预算耗尽报 budget | 真实长推理回合，`timeoutMs=12000` | 12.0 s 触发 `TIMEOUT`、`kind=budget`、文案「响应总超时（已有进展，预算耗尽）」，detail 带 `frames=135 semantic=130 bytes=yes` | 真实帧流下 `budget` 只由总计时器断言（空闲未到期），文案与计数符合设计 |
| 第 3 关：重启后策略快照 | 独立进程重新加载插件，读 `providerRetryPolicy()` 与 `catpaw_doctor` | `maxRetries=2`；`retryableCodes` 含 `TRANSPORT` 且**不含** `TIMEOUT`/`STREAM_CLOSED`；doctor 配置行输出 `timeoutMs=600000, idleTimeoutMs=300000`（本轮补上总超时字段） | 超时与断流**不在宿主重试清单**，`transport` 只有在"零语义进展"时才可重试；三档实际值在 doctor 可见 |

未覆盖（如实记录，不作为通过项）：

- **单次 >5 分钟纯 `tool_execution_progress`**：本机无法在单轮配额内制造该形态的真实长工具；已用 51 s 的真实工具回合（`tool_execution_*` 帧 ×8，间隔 13.5 s）证明同类帧的 touch 行为，形态等价、时长不等价。
- **一周 kind 分布**：需跨天累计真实失败样本，尚未采集；观察窗口结束后再定步骤 4 的 `stall` 分支是否简化（`stall` 需"只有 keep-alive、零语义帧"且持续十分钟，单机一周可能一次都不出现）。

复现要点：`TEMP` 必须重定向到会话内空目录——`%LOCALAPPDATA%\Temp\catpaw-conversation-executions` 里历史 mutex 残留会让 CLI 启动即 `EPERM`（不是杀软首扫，重跑不复位）。
### 第 ① 步：终止路径保留正文（2026-11-27）

| 验证点 | 命令 / 观测 | 结论 |
|---|---|---|
| 插件侧三路决策 | `node --test conversation.test.mjs`：dirty 用例断言 marker 可读并带 `sideEffects`，`resume` / `continue` / `fresh` 三路各有用例 | 上一轮没跑完不再一律新会话；前缀失效（`boundaryHash` 不符 / `sentCount` 超长 / 无 `conversationId`）仍落 `fresh` |
| 失败路径留证据 | `node --test adapter.test.mjs`：「error mid-turn leaves resumable」构造中途失败，断言 `ok:false` 与 `sideEffects` / `partialCommitted` / `backendSessionAlive` 落盘，且下一轮复用同一 `conversationId` | `markDirty` 接管了原 `forget`，证据取自本轮真实计数（`emittedToolBlocks` / `emittedChars`） |
| 工具已执行不重放 | 同上：「工具已执行 → `resume` 不重放」构造 `catpaw_tool_call` 帧使 `emittedToolBlocks > 0`，断言 `sideEffects === "tool"`、下一轮请求带 `RECOVERY_NOTES.resume` 且不含被重发的前缀 | `resume` 语义在端到端链路上成立，不只是纯函数单测 |
| 宿主侧共用固化路径 | `.asar-src/.../dsh-agent-loop/src/agent.ts` 三条终止路径改用 `settleUnfinished`；`npx esbuild --format=esm` 转译通过（exit 0） | 语法级验证通过；**运行时未验证**，见下条 |
| 宿主侧生效性 | 解析安装目录 `app.asar`（209 MB）：内含 `@deepseek-ai/dsh-agent-loop/lib/index.js` 编译产物，无 `app/` 未打包覆盖层 | 源码副本改动**需重打包 `app.asar` 才生效**，本轮未重打包，故宿主侧行为未改变 |

未覆盖（如实记录）：宿主侧 `settleUnfinished` 的真实帧流验证（需重打包 `app.asar`，属宿主发版范围）；`backendSessionAlive === false` 目前没有写入方——能写 marker 就说明 id 当时可寻址，该位是给「CLI 明确回报会话已不存在」预留的否决位。


### 平台限制（构建事实，不是已验证清单）

**本仓库只维护 Windows x64：不提供 Linux / macOS 的包内构建，也不对这些平台做适配与验证。** 以下说明包内构建与解析规则；命令能运行不等于对应平台已经验收。

子包 `@dsh-catpaw/cli-win32-x64` 里的 `bin/catpaw-cli.exe` 是 **Windows x64 PE 构建**（PE32+，文件头 `4D 5A`），带 `os`/`cpu` 限定，只在 Windows x64 安装时下发。CLI 也可来自妙手 App，其 Windows 版带同一构建：

| 宿主 | 构建/解析事实 | 文档范围 |
|---|---|---|
| Windows x64 | 子包 `@dsh-catpaw/cli-win32-x64` 的 PE，或 `%LOCALAPPDATA%\CatPaw\resources\app.asar.unpacked\node_modules\@catpaw\agent-sdk\bin\catpaw-cli.exe` | 提供包验证与宿主验收命令，不预置通过结论 |
| 其它（Linux / macOS） | 无对应包内构建；解析到不匹配的二进制时 spawn/doctor 报「平台不匹配」 | 不在支持范围，不声称已验证 |

- 需要 spawn 的单元用例由管道-stdio 探测把门；Windows 的 POSIX-only 执行位用例按平台跳过，受限沙箱可能跳过 spawn 用例；
- 妙手就地升级会留下 `.old-<时间戳>` 兄弟目录——**永远跟随现役安装目录**，不要指向 `.old-*`；
- 包内 CLI 与宿主架构不符时，打包脚本打印 `skipped a live run` 是预期行为；
- 主包已不内嵌二进制：要换副本时用 `cliPath` / `CATPAW_CLI` 显式指定，或拷到 `~/.catpaw-dsh/bin/catpaw-cli`；
- Windows 安装形态验收使用 `scripts/verify-bundle-win.ps1`（`verify-bundle.sh` 的逐步等价物，需本机 dsh 与 `~/.dsh/profiles/headless`）；宿主侧工具调用验收使用 `node scripts/acceptance-host-tools.mjs`；不要把 bash 版 `verify-bundle.sh` 当作 Windows 步骤。

---

## 第 4 层：GUI 手动清单（未纳入已验证结果）

代码改动只有重启后才生效。以下是待人工执行的检查，不表示 GUI 已经验收通过：

| # | 操作 | 期望 |
|---|---|---|
| 1 | 打开模型选择器 | 出现 **CatPaw (妙手)**；默认 `hidePaidModels: true`，只展示免费（限时免费）档并置顶、名称带徽章（当前是 `LongCat-2.5 · 限时免费` 一条）；`hidePaidModels: false`（或 agent 调 `catpaw_config`）后 11 个全出，免费的那条仍在最前 |
| 2 | 选 **DeepSeek-V4-Pro（`64`）**，档位「均衡」（或「极致」——1.6.0 起该模型没有「低」档），问一个需要思考的问题 | 先出 reasoning 块再出正文；**首字立刻出现**，不空等 |
| 3 | 让它「用 bash 执行 `uuidgen`」 | 出现工具调用卡，执行结果回到对话。**是否弹出审批由 DSH 自己的权限设置决定**——插件的 `permissionMode` 管的是妙手内部那个已被禁用的工具循环，与 DSH 的审批无关 |
| 4 | 让它「调 catpaw_doctor」 | 报告：CLI / 凭据 / 网关 / 模型表（一致性 + 免费名单 + 倍率漂移 + 显隐状态）/ 本地服务 / 上一次调用；开了原生工具（`exposedNativeTools` 或 `excludeNativeTools: false`）时多一行 ℹ（只读）/⚠（写或网络出口）；本进程调过两轮以上时多「最近几次调用」 |
| 5 | 发一个长任务，点停止 | 立刻停住；后端也被 `agent.stop`（不再空烧额度） |
| 6 | 让 agent「扫码登录妙手」（token 过期时） | 返回授权链接，扫码后自动生效，无需重启 |
| 7 | 在任意一轮的回答上打开回合统计（1.6.0） | 能看到输入/输出/缓存 token 数；扣积分的模型还带积分成本（`usage` chunk 生效的标志） |
| 8 | 同一会话里**连续问两轮**（1.8.0，`conversationContinuity` 默认开） | 第二轮不重传整段历史：`catpaw_doctor`「上一次调用」细节尾部带 `· 增量续接`、行中带 `· 会话 <id>（agent.status: …）`；**关掉 DSH 再打开**（映射落盘）后同一会话继续问，仍是增量；改过第一轮消息内容/换了模型/目录时自动回退全量（细节不带「增量续接」），这是安全网不是故障 |

### GUI 手动清单没通过时查什么

| 现象 | 先看这里 |
|---|---|
| 选择器里**没有** CatPaw (妙手) | profile 的 `package.json` → `dsh.profile.bundles` 是否含 `dsh-catpaw`；`node_modules/dsh-catpaw` 是不是有效软链（`ls -l` 应指向仓库） |
| 有 CatPaw，但**一个模型都没有** | 行配置里是否写了 `models: []`；删掉该键走内置目录，或让 `catpaw_doctor` 看「模型表: 配置 0 个」 |
| 选中模型后报「找不到 catpaw-cli」 | `catpaw_doctor` 第一行给出的路径；用 `cliPath` 或 `CATPAW_CLI` 指过去 |
| 报「没有执行权限」 | 插件会自动 `chmod +x` 并重试一次；仍失败说明文件属主不同，手动 `chmod +x` |
| 报「平台不匹配」（doctor 的 `catpaw-cli` 行带 ⚠） | 当前解析到的 CLI 与宿主架构不符。用 `cliPath` / `CATPAW_CLI` 指到本平台构建；没有对应构建时无法完成真实 CLI e2e（见「平台限制」） |
| 正文能出，但**没有 reasoning 块** | 档位是否选了思考档（默认是）；LongCat 只有 关闭/深度思考，Auto 没有档位。再看 doctor「上一次调用」：`思考链 N 字` = 桥接正常、看界面折叠；`已开思考，模型未返回思考链` = 该轮后端确实没吐推理（2026-11-12 起 LongCat-2.5 已提供思考链，此标注不再是 LongCat 常态，出现即该轮后端行为） |
| 回答突然断掉/夹着 `[tool call: …]` 这种文字 | 1.4.0 之前的历史渲染格式被模型照抄；已修（历史按标记块渲染 + 旧格式解析）。升级后新会话即正常 |
| 模型说「我将执行…」但**没有工具卡** | `catpaw_doctor` 的「上一次调用」应为 `tool-calls`；若不是，说明模型没遵守协议——重发一次。若报残留原生工具安全拒绝，更新 CLI 或修正默认全排除配置；显式数组/`false`/白名单是用户选择，不被该默认门禁拦截 |
| 工具卡出现但**一直转圈** | `permissionMode` 是否为 `dontAsk`；出现 `interaction_pending` 说明停在了需要人工确认的模式 |
| 点**停止**没反应 | 确认加载的是当前版本；宿主取消应到达登录、工具、服务健康检查、发现与在途请求。停止后 `catpaw_doctor` 的「上一次调用」应显示 `stopped — 用户中止`（不是 `error`） |
| **首字延迟**明显（半秒空白） | 1.4.0 起已改为按需保留标记前缀；若仍明显，确认 profile 的软链指向的是本仓库而不是旧的拷贝 |

上报问题时只要贴 `catpaw_doctor` 的输出即可——这些行里已经包含路径、凭据、网关、模型表、服务状态、生效配置与上一次调用的结局（含遥测细节与最近几次调用）。

---

## 出问题时

先让 agent 调 `catpaw_doctor`，它的报告已经包含定位所需的全部信息：

```
catpaw-cli: <解析到的二进制，或「文件不存在 / 没有执行权限 / ⚠ 平台不匹配」>
凭据: <账号> / token 有效 | 已失效（→ 运行 catpaw_login）
网关: <地址> 可访问（<延迟>ms）| 失败 — <原因>
模型表: 配置 N 个 / 线上 M 个（缓存源: live|static）；线上新增: … / 一致；倍率已变: …；免费: …；hidePaidModels=on|off → 选择器展示 X/Y 个
本地服务: http://127.0.0.1:<port> · ping <n>ms · server <版本> fake（已启动）| 未启动      ← 1.8.0 起带 ping 与 server.info 版本
配置: …, excludeNativeTools=<23 个工具（默认全排除）|数组|off>, warmup=on|off, conversationContinuity=on|off, …
原生工具: 模型可见 N 个（启动后可见 X / 桥自动再排除 Y 个: <名字>；可见: <名字>）           ← 1.8.0 新增行，见下
上一次调用: <时间> · 模型 <id> · stop|tool-calls|stopped|timeout|error · <耗时>ms · 会话 <8 位 id>（agent.status: <状态>） — <细节>（细节可带 轮数/压缩/重试/后端自动重启 ×N/重复调用 N 类（最长 ×M）（单类简写 重复调用 ×M）/<工具名> 连续失败 ×N/增量续接 等后缀）
```

可选行：
- **`原生工具`（1.8.0 新增）**：报告 CLI 里模型此刻实际可见的原生工具。全排除且全部排净时是 `模型可见 0 个（全部排除，动作只走 DSH 工具）`；有可见的按性质分类——`ℹ` 只读（`READONLY_NATIVE_TOOLS`：read_file/glob_file_search/list_dir/grep/read_lints/fetch_rules）、`⚠` 写类/网络出口（`NETWORK_NATIVE_TOOLS`：web_fetch/web_search/docs_search/fetch_docs/km_search）、`⚠` 不认识的（新构建加的名词，人工判断后再进白名单）；「桥自动再排除」标出发现机制经 `server.configure` 补排掉的名字。默认全排除时，确认仍有残留工具会拒绝真实调用；发现 RPC 缺失则保留旧行为，不把「未知」当成「已排净」；
- 本进程调过两轮以上时多「最近几次调用」（近 3 次，报告本身在模型回合里生成，「上一次调用」已被本回合覆盖）；
- `上一次调用` 的 `· 会话 …（agent.status: …）` 段只在该轮观察到 CLI 会话 id 时出现；增量续接成功的轮次细节尾部带 `· 增量续接`。

对照 `README.md` 的「常见问题」表处理。如果报告本身就跑不出来，说明插件没加载：检查 profile 的 `cordis.yml` 里是否还有 `- id: dsh-catpaw`。

---

## 各层分别证明了什么

```
单元测试    代码逻辑与回归边界
打包检查    包内容、安装与加载；CLI 真跑仅限宿主架构匹配时
安装检查    真实账号和本机 CLI 下能聊天、能动手、能自检
GUI 清单    待人工确认，不构成已验证结果
```

前两层可离线本地执行；第三层需要账号和真实宿主；GUI 只能人工确认。本文的验证口径只有 Windows x64：Linux / macOS 不在支持范围，GUI 清单未人工确认前不算已验证。
