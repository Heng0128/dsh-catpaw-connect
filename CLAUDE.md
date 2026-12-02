# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 这个仓库

把妙手（CatPaw）桌面端的模型桥接进 DeepSeek Harness 的插件。仓库根就是插件包本身（`package.json` 声明 `dsh.bundle`），没有构建步骤，改完直接用。

```
package.json            插件清单（`dsh.bundle` 声明、version 1.19.0）
CHANGELOG.md           版本变更记录（历史批次条数口径以这里为准）
VERIFY.md              四层验证清单（单元 → 打包 → 安装 → GUI）
LICENSE                许可证
.gitignore             忽略规则（覆盖 auth.json / token）
.editorconfig / .prettierrc.json / eslint.config.mjs / jsconfig.json  格式化与静态检查配置（零依赖；lint 门禁由 scripts/lint.mjs 自实现，eslint.config.mjs 不 import 任何未安装的包）
index.js                provider 注册、SSE 解析、工具协议、登录工具、选择器显隐
lib/adapter.mjs         适配器：块装配、结构化/标记双路工具流、宿主可见前去重、会话连续性计划、doctor 记录；失败分类已拆到 lib/adapter/failure.mjs（`export *` 再导出，对外导出面不变）
lib/adapter/failure.mjs  失败分类：失败码、超时分类、看门狗层、重试预算、Retry-After、用量映射（2026-11-29 从 adapter.mjs 拆出）
lib/recovery.mjs        失败回合的恢复策略：按「失败类别 × 副作用账本 × 共享尝试预算」决定 retry / continue / resume / fail，取代旧的 retryableCodes 白名单
lib/server.mjs          catpaw-cli 进程管理：spawn/重启、默认开启且可用 warmup:false 关闭的保活 sweep、原生工具动态发现+运行时补排+残留失败关闭、ping/serverInfo/会话状态与取消传播
lib/conversation.mjs    会话连续性：DSH 会话 → CLI conversationId 的磁盘映射（100 条上限）、前缀/合同指纹、delta 计划与回退守卫；写入前在 `<索引>.lock` 跨进程目录锁内合并磁盘状态，再经唯一临时文件原子替换（锁 2 秒超时即跳过本次写入）
lib/prompt.mjs          提示渲染（全量 + delta + context_update + 近端复述）、紧凑 schema、防重复调用
lib/models.mjs          11 模型静态表 + 别名定位 canonical 行 + 推理档位 + 显隐
lib/catalog.mjs         线上模型表缓存（10 分钟 TTL）：内存与落盘镜像均按归一化绝对 authPath + 归一化 baseURL 分桶，落盘文件名含 SHA-256 profile 身份哈希并校验载荷身份，写入用唯一临时文件原子替换
lib/config.mjs          配置读取（数值预算只接受正安全整数）、CLI 解析（魔数分平台）、凭据、23 名原生工具种子表
lib/register-tools.mjs  四个 agent 工具：catpaw_login / catpaw_doctor / catpaw_config / catpaw_auth_status；检查并传播宿主取消信号
client.js               浏览器侧两个 surface：① 插件页行级配置（plugins.row.config，键 dsh-catpaw#dsh-catpaw，经 whileServed(['dsh-catpaw']) 注册）——暂存表单 + 已覆盖/恢复默认 + 字段级校验 + 保存栏，写入走 ctx.configForms.get('dsh-catpaw').mutate(ops, revision)；② 设置页只读状态面板（settings.section「CatPaw（妙手）· 状态」，指标卡 + 诊断 + 刷新），数据来自 /api/dsh-catpaw/status。locale 字典 settings.catpaw（zh/en）
lib/panel-api.mjs       设置面板 host 侧只读状态桥：GET /api/dsh-catpaw/status（前缀路由挂在 ctx.inject(["webServer","connection"]) 上，缺失静默降级）；快照不含 token。配置写入不在此（统一走 configForms；applyPanelPatch 仅供 catpaw_config 工具写回）
lib/app-discovery.mjs    妙手 App 本地 agent server 只读发现（1.16.0 新增）：win32 单次 PowerShell 按 catpaw-cli 进程定位监听端口 ∪ 6983..6990 静态兜底、GET / 响应体横幅识别（忽略状态码）、excludePids 排除桥自拉 CLI、server.info 富化（失败不降级命中）、全函数永不抛错；doctor「妙手 App 本地服务」行消费。尚未消费宿主 signal，底层探针只受自身超时控制；doctor 可停止等待，但发现任务仍按自身超时继续
lib/tool-protocol.mjs   工具名归一（dsh_ 前缀剥离 + TOOL_NAME_ALIASES 惯用名表 + Levenshtein ≤ 2 模糊，两道都以目标名在本轮工具表里存在为前提）与四个解析器 parseToolCalls（标记块与裸 JSON 共用）/ parseLongcatCalls / parseDsmlCalls / parseBracketCalls，callSig 去重调用签名；经 index.js 再导出。1.13.0 起新增 makeNameResolver 轮内解析上下文（预计算可用表/归一表 + 结果 memo + emptyInert 空名惰性短路）
stream-text.mjs         增量/快照归一 + 标记块切分 + 裸 JSON 调用候选（可单测）。1.10.0 起门控层重构：TextChannel 分块存储（#flat 128 字尾窗，惰性合并）、KMP 前缀轨取代逐帧 indexOf×4、frontier 扫描游标、RawVerdictState 逐字增量判定机（取代每帧重扫 32KB 的参考 verdict，与参考逐前缀差分钉死）、extractStreamingCalls 让标记块里的调用卡在**名字值闭合帧**开卡、参数随写随出（卡片开卡点从 ~120 字符提前到 ~41 字符）；帧成本从 ~37µs 降到 p50 0.5–0.7µs（100× 余量对 1ms 目标）。1.13.0 起快照流快路径（#lastFrame + indexOf(lastFrame)===0 零分配判定 + #flat rebind）、有界深度工具块（body refold 每 512 帧 + close KMP 自动机）、K1 advance-on-added + K3–K6 微优化：W1 p50 0.3µs、W4 128K 4.7µs 亚线性封顶、W5 11.2µs（bench-gate dev-only 不进包）
stream-text.test.mjs    流式与标记块的用例
prompt.test.mjs         工具协议/裁剪的用例
models.test.mjs         推理档位映射的用例
models-visibility.test.mjs  免费/积分显隐、成本徽章、catpaw_config 工具的用例
conversation.test.mjs   会话连续性的守卫决策表、指纹、磁盘索引（纯模块，不 spawn）
adapter.test.mjs        适配器端到端用例（用 fixtures/fake-cli.mjs 假装 catpaw-cli；win32 用 .cmd 垫片 + shell:true；spawn 用例由管道-stdio 探测把门，其余是 mountStream 的模块级块流用例；POSIX-only 执行位用例在 win32 显式跳过，child_process 被挡的环境跳过，纯终端/CI 全跑）
adapter-http.test.mjs   桥 `stream()` 的 HTTP 层边界用例（server 层 fake，不 spawn CLI：200 null body 与 throw 的 acquire() 都以 TRANSPORT 错误收尾，不崩不挂）
tool-protocol.test.mjs  工具名解析器 makeNameResolver（轮内解析上下文 / 结果 memo / emptyInert 空名惰性短路）与四个解析器的回归用例（1.13.0 新增，纯模块，不 spawn）
defaults.test.mjs       文档里那张配置表的默认值守卫（改了默认值它会红）
native-toolcall.test.mjs  结构化 model_chunk.toolCalls 随写随出、无名帧缓冲与晚到名字补全（不 spawn CLI 的模块级用例）
server-warmup.test.mjs    服务保活 sweep、进程替换守卫、原生工具发现/失败关闭/legacy 行为与健康 RPC 取消传播；不 spawn CLI
client.test.mjs         浏览器侧用例（vm 装载 + 自写递归迷你 React 渲染器 + mock locale/configForms/fetch；覆盖注册契约、暂存保存/校验/恢复默认/白名单语义、状态面板）
panel-api.test.mjs      只读状态桥用例（快照脱敏、路由与门禁、applyPanelPatch；纯模块）
image.test.mjs          图片转发链路用例（vision 路由 image_url 编码、offloaded/读取失败降级、2000 视觉 token 计价、网关 1MiB 体上限的每轮预算与丢弃降级；不 spawn）
duplicate-and-noise.test.mjs   钉同响应双通道重复投递 / 名称槽污染的抑制
orphan-marker.test.mjs         钉孤儿闭合标记回收
app-discovery.test.mjs        App 本地服务发现的用例（1.16.0 新增；注入 fake fetch/进程查询，零 spawn 零联网；从 lib/ 移到根目录避免 `files:["lib/"]` 打进 tarball）
classify-timeout.test.mjs   超时 / 断流四分类判定表（timeout 家族保码、transport 选码、字节与语义口径；spawn 夹具）
packaging.test.mjs       打包形态守卫（主包只含源码、无 `bin`、optionalDependencies 钉死子包同版本、子包自包含带 os/cpu、CLI 解析落到子包）
recovery.test.mjs        恢复策略用例（retry / continue / resume / fail 决策表、副作用账本的单调性、两层预算不相乘）
retry-budget.test.mjs    后端自动重启的可见性与有限性（emitStatus 文案、预算耗尽中止 `kind=backendRetryExhausted`、分组键优先于扁平镜像键）
tools.test.mjs           四个 agent 工具的取消信号、doctor 诚实报告、catpaw_config 使用活动 profile 的线上目录
fixtures/fake-cli.mjs   测试用的假 CLI：按脚本发 SSE，不联网；模拟 getAvailableTools/server.configure/ping/server.info/agent.status 与 conversationId 回显（.cmd 垫片供 win32 选路径用）
fixtures/fake-cli.cmd  win32 spawn 垫片：经 node 跑 fake-cli.mjs（CreateProcess 直接 exec .cmd 是 EINVAL，经 shell:true 起、taskkill /T 整树收）
fixtures/test-env.mjs   不 spawn 的套件共用的环境夹具：导出 `FAKE_CLI`（按平台选 fake-cli.mjs/.cmd）与 `FAKE_AUTH`（临时 auth.json，只含 `readAuth` 需要的 `auth.accessToken`，进程退出即删）。mount 了适配器但 mock 掉 `server.request` 的用例（native-toolcall / duplicate-and-noise / adapter-http / orphan-marker / image）统一 import 它——否则这些用例只在装了对应平台 CLI 且已登录妙手的机器上能跑（win32 直接 `平台不匹配` / `TRANSPORT: 找不到妙手登录态`）。真驱动 CLI 的用例（adapter.test.mjs 的 spawn 块）不得使用
PROTOCOL.md             CLI 事件面 + RPC 方法面梳理：34+4 事件目录、DSH 侧 chunk/block 边界、逐事件桥处置、agent.* / server.* 方法表、conversationId 会话连续性；1.16.0 起新增「HTTP 面（App agent server）」节（x-catpaw-directory 目录头 / PATCH /api/admin/config 8 键白名单 / GET /api/config 无 agent 404 语义 / content 形状限制）
login.mjs               扫码登录（纯 HTTP，含 model-types 归一化）
login.test.mjs          授权 URL 与凭据文件格式的用例
cordis.patch.yml        默认模型表 + 显隐开关（hidePaidModels）+ 会话连续性开关（conversationContinuity）
packages/cli-win32-x64/     平台子包：catpaw-cli 的 Windows x64 PE 构建（专有二进制；现为 1.2.0-beta.79，与妙手 App 内构建 sha256 一致——妙手更新后取其新 CLI 替换）。主包本身不带任何二进制，`os`/`cpu` 限定只在对味平台下发。**本仓库只维护 win32-x64 一个平台**：Linux / macOS 不提供包内构建，也不做适配
assets/                 插件图标资源（icon-180.png / icon-512.png 等）
locale/                 本地化文案（en.json / zh.json——badge 等 `{en, zh}` 对象）
examples/               无头冒烟测试 patch
examples/_dbg.yml       调试 patch：收窄单模型 + debug:true（冒烟 patch 的 override 能力，不进包）
examples/headless-catpaw.yml  无头冒烟 patch（VERIFY 第 3 层用；headless profile 从模板建）
scripts/verify-bundle.sh 按安装形态验一遍：文本调用 + 工具调用 + doctor + 自带 CLI
scripts/verify-bundle-win.ps1  verify-bundle.sh 的 Windows 等价物（真机层，需本机 dsh 与 ~/.dsh/profiles/headless；CI 只解析语法）：rc.5 无 dsh verify 子命令、profile 文件须无 BOM、headless 的 [] 须剔除
scripts/verify-package.sh 只验打包（CI 跑这个，不需要 DSH）
scripts/verify-package-win.mjs  pack + 包内容核对 + 临时项目 install + 宿主方式 load（Windows 没有可跑的 bash 形态时的等价步）
scripts/check-syntax.mjs 全仓逐文件 `node --check`（跳过构建残留与打包二进制）
scripts/lint.mjs       零依赖静态门禁：空 catch、行尾空白、Tab、CRLF、`var`、超长行、`lib/` 内 console（`// intentional:` 行级豁免，支持 `--json`）
scripts/test-suite.mjs 测试入口：显式 22 文件清单固定顺序，并自动补跑漏登记的 `*.test.mjs`
scripts/check-tap.mjs TAP 硬门：plan == tests、fail 0、pass + skip == tests、总数下限、skip 上限
scripts/version-check.mjs 主包 / 平台子包 / optionalDependencies 三处版本一致
scripts/clean.mjs      清理本地构建与探针产物（默认 dry-run，仅 `--yes` 删除）
scripts/dump-cli-events.mjs  重挖 catpaw-cli 的事件目录（升级 CLI 后跑，对照 PROTOCOL.md）
scripts/probe-cli-surface.mjs  真机探新 RPC 面：ping / server.info / getAvailableTools / agent.status / conversationId 续接（含跨 CLI 重启）
scripts/probe-context-overflow.mjs  溢出 / 413 探针（dev-only 不进包）：控制轮 / 文本超上下文 / 1MiB 体顶三组用例；传 `http://127.0.0.1:<port>` 则不打新 CLI、直接打运行中的服务（第二个 CLI 实例与 App 自带 CLI 抢共享状态文件会 EPERM，打运行中的服务可避开）
scripts/probe-native-tools.mjs  三种工具过滤配置下的原生工具实况
scripts/probe-configure.mjs    验证 server.configure 运行时改工具过滤
scripts/probe-app-surface.mjs  真机探针（1.16.0 新增）：x-catpaw-directory 目录头 / GET /api/config 读面 / SSE 信封形态 / agent.getDirectories（只读 + 一次最小免费轮，刻意不执行 PATCH 写面——写面会污染用户 App 配置；dev-only 不进包）
scripts/e2e-windows.ps1        Windows 真 CLI e2e 编排：拉起妙手自带的 catpaw-cli.exe（CATPAW_CONFIG_CONTENT 注入）跑 e2e-real-cli.mjs，finally 停服
scripts/e2e-real-cli.mjs       真 CLI 端到端冒烟（需同机妙手登录）：JSON-RPC 面 / model-types / 一次真模型调用
scripts/dump-sessions.mjs      逐帧解码 DSH 会话日志（zstd 帧 → JSONL），离线复盘历史
scripts/bench-gate.mjs        门控层帧成本基准（W1–W5；dev-only 不进包）
scripts/bench-turn-prompt.mjs 回合 prompt 渲染路径微基准（dev-only 不进包）
scripts/bench-resolver-hot.mjs 工具名解析器热路径前后对比探针（dev-only 不进包）
scripts/bench-model-latency.mjs 模型用时 / TTFT / TPS 实测（catpaw-cli HTTP 边界；dev-only 不进包）
scripts/acceptance-host-tools.mjs 宿主侧工具调用真机验收（DSH 宿主 + 插件端到端；dev-only 不进包）
scripts/bench-results/       基准产物目录（dev-only，不进包）
.github/workflows/test.yml     CI（ubuntu + windows）：node --check + node --test（全部用例）+ TAP 硬门 + verify-package（Windows 用 -win 等价脚本）
.asar-src/              DSH 宿主 rc.3 历史源码副本（约 114 MiB，仅本地挖掘用；.gitignore 忽略；当前 rc.5 快照在 .out/dsh-host-audit）
.asar-dsh-files.txt     asar 挖掘残留清单（刻意不进包）
.asar-dsh-src.txt       asar 挖掘残留清单（刻意不进包）
host-guard-hard/        面向 DSH 宿主源码树的交付物（不进插件包；见其 MERGE.md），含 core.mjs / core.test.mjs / run-tests.mjs / smoke.mjs / repeat-tool-reminder/
bench-scratch/          一次性探针草稿（dev-only，不进包；.gitignore 忽略）
.out/                   批次运行日志 / TAP 产物（dev-only，不进包）
```

四层验证清单（单元 → 打包 → 安装 → GUI）见 `VERIFY.md`。

修改后先跑 `npm run check`（全仓语法）、`npm run lint`、`npm run version:check`，再跑 `npm test`（全部用例，= `node scripts/test-suite.mjs`）；CI 同款硬门是 `npm run test:gate`（TAP 总数校验）。需要 spawn 夹具的用例由环境探测把门：一次管道 stdio 的 `node -e process.exit(0)` 同时保护 POSIX 与 Windows；Node 的 child_process 被挡的环境（DSH Windows 沙箱，管道 stdio spawn 报 EPERM；inherit/ignore 不受限）显式跳过，POSIX-only 执行位用例在 win32 显式跳过。`.cmd` 垫片经 `shell: true` 起、`taskkill /T` 整树收（CreateProcess 直接 exec `.cmd` 是 EINVAL）。0 失败即通过。DSH Windows 沙箱里 `node --test` 本身 spawn 子进程会 EPERM，逐文件 `node <file>.test.mjs` 跑即可，再用 `examples/headless-catpaw.yml` 做一次无头验证（`dsh <headless-profile> --patch examples/headless-catpaw.yml headless "…"`，headless profile 从 `headless` 模板建；desktop profile 被 Electron 独占、`dsh` CLI 拒跑）。改了 package.json / files / bundle 相关的东西，再跑 `./scripts/verify-bundle.sh`：它按用户安装后的形态（tarball + profile bundle + 自带 CLI）走一遍（Windows 上没有可跑的 bash 形态时用 `scripts/verify-package-win.mjs` 的 pack + install + load 等价步）。

## 妙手应用在哪（只维护 Windows；Linux / macOS 已不在范围内）

macOS 的旧记录仅供追溯：应用 `/Applications/妙手.app`，CLI 在 `Contents/Resources/app.asar.unpacked/node_modules/@catpaw/agent-sdk/bin/catpaw-cli`。本仓库不再为其提供包内构建、也不适配，新工作一律不要按 macOS 侧推演。

Windows（安装于 `%LOCALAPPDATA%\CatPaw\`，就地升级（`tools\catpaw_inno_updater.exe`，`windowsUpdateMode: mutex`）会把旧目录改名成 `.old-<时间戳>`——只跟现役目录走）：

- 应用版本看 `resources\product.json` 的 `version`（2026-11-23 现役 `2026.1123.1826`，commit `8ae4aa57…`；上一版 `2026.1120.1155` 留在 `.old-1795437623`，再往前 `2026.1112.1409` / `2026.1111.1116` / `2026.1110.2125` 在更早的 `.old-*`）。**11-10 → 11-11 与 11-11 → 11-12 两次更新对 agent 侧都是空操作**（`catpaw-cli.exe` SHA256 始终是 `F79493C8…`（beta.57）、agent-sdk 始终 beta.22、`product.json` 桥相关键零差异；11-12 只新增了与桥无关的 unpacked 资源树）；**11-20 → 11-23 是 CLI 换代**：`catpaw-cli.exe` beta.57 → **beta.79**（SHA256 `C37B433C…`）、agent-sdk beta.22 → **beta.24**，但 `product.json` 桥相关键（登录网关 / 模型端点 / agent.query）仍零差异、事件面等价（枚举仍 34 条，`tool_*` 族为 `tool_execution_start/progress/result/error` + `tool_validation_start/success/error`，与 `lib/adapter.mjs` 分支逐条对齐）→ 桥接无需改动
- agent CLI：`resources\app.asar.unpacked\node_modules\@catpaw\agent-sdk\bin\catpaw-cli.exe`（PE win32-x64，Bun 编译；2026-11-23 实测 v1.2.0-beta.79，`--version` 输出 `catpaw-cli/1.2.0-beta.79 win32-x64 node-v24.3.0`；agent-sdk 包版本 `1.2.0-beta.24`）
- 桌面 CLI：`resources\cli\catpaw-cli.js`（**这就是 `paw`**——管设置/会话/MCP 的纯 node 脚本，不发模型请求；别把它当桥接 CLI；入口垫片在 `resources\bin\paw.cmd` 与 `%USERPROFILE%\.meituan-catpaw\bin\paw.cmd`）
- 登录态：`%USERPROFILE%\.meituan-catpaw\auth.json`
- 与桥无关的新资源树（11-10 版已存在）：`exec-runtime`（`catpaw-runtime.exe`/`exec-server.exe` 沙箱执行）、`skills`/`plugins`/`capabilities`、`office-mcp`/`widget-mcp`/`app-mcp`、`gui-interaction`（computer use）、`runtimes`（node/python/powershell 捆绑）、`cli-apps`（预装 provider 机制，当前无预装 provider）；用户数据里另有 `agent-host`（pike 长连遥测）

插件的 CLI 解析（1.7.2 起；1.18.0 起包内二进制改为单一 win32-x64 子包）：`cliPath` → `CATPAW_CLI` → 包内子包 `@dsh-catpaw/cli-win32-x64/bin/catpaw-cli.exe` → `~/.catpaw-dsh/bin/` → 妙手 App 内 PE，存在者中**优先本平台构建**（`classifyCliBinary` 魔数识别 PE / Mach-O / ELF，分类只用于把「命名平台不匹配」讲清楚；脚本/垫片不拦），全都不对味才退回第一份，spawn/doctor 报「平台不匹配」。注意 `~/.catpaw-dsh/bin/catpaw-cli` 在 Windows 上没有 `.exe` 后缀、CreateProcess 起不来，那份候选实际不会被选中。

## catpaw-cli 协议

应用启动后拉起 `catpaw-cli server`，只绑 `127.0.0.1` 随机端口。JSON-RPC 2.0，`POST /api`，流式加 `"stream": true` 返回 SSE。`/v1/messages`、`/v1/chat/completions`、`/v1/models` 都是 404。

已确认的行为：

- `agent.getAvailableModels` 只返回 `auto`，不是完整模型表
- 真正的模型是数字 `modelType`，经 `agent.start` 的 `config.model` 传入
- 模型参数走 `dynamicContext.requestContext.modelParams`：`context`（字符串枚举）、`thinking`（`{enabled: boolean}`）、`effort`（取值**因模型而异**——GLM/Kimi/DeepSeek-V4.1-Flash 是 `low|high|max`，DeepSeek-V4-Pro 只有 `high|max`，MiniMax-M3.1-Flash 是 `low|medium|high|xhigh|max`；以线上 `parameterDefinitions` 为准）。`thinking` 必须是对象，传字符串会被后端 Jackson 拒掉
- 权限模式：`dontAsk`、`acceptEdits`、`default`、`plan`、`bypassPermissions`、`unsafeBypassPermissions`。没有界面时 `default` 会停在 `interaction_pending`
- SSE 帧双层：`event.type` 是类型，字段在 `event.data`。`model_chunk.content` 是**增量**（实测每帧 1–4 字符，整轮拼接与 `model_end` 全文逐字节相同）；`model_end` 只带**本轮**文本，一次 run 可以有多轮，所以按轮对齐，不能整段再追加一次
- CLI 云端默认地址不可达，必须在启动时注入 `CATPAW_CONFIG_CONTENT`：`{ baseURL, cookie, authTokens, source:"CatX", mode:"CATX_APP" }`
- **不止 `agent.start` / `agent.stop`**（1.8.0 深挖，完整表在 `PROTOCOL.md` 的「RPC 方法面」节）：`agent.getAvailableTools`（返回**配置生效后**模型可见的原生工具名，beta.79 实测 22 个）、`server.configure`（**运行时**改写过滤配置，不重启）、`agent.status`（查会话状态）、`agent.resume`（恢复 pending 会话；对已完成会话实测为空操作）、`GET /ping`、`server.info`
- **`agent.start` 带 `conversationId` 继续既有会话**（会话库在 CLI 本地磁盘 `~/.meituan-catpaw/<uid>/projects/<目录>/<uuid>/`，跨 CLI 进程重启存活——真机验证）。这是 1.8.0 会话连续性（`conversationContinuity`，默认开）的底层机制：首轮全量、后续轮只发增量，映射存 `<authPath 所在目录>/dsh-bridge/conversations.json`

## 模型表从哪来

`POST /api/agent/maas/model-types`，body `{tenant:"CatDesk", scene:"CATX_APP", env:"EXTERNAL"}`，带 `Access-Token` / `x-passport-token`。返回 11 个模型（2026-11 线上实况；旧版有 12 个，LongCat-2.0 / `77` 已下线），每项含 `modelTypeId`、`modelTypeName`、`parameterDefinitions`。模型表的 `params` 字段就是从 `parameterDefinitions` 的 `id` 抄下来的；`rate` / `marketing` 抄自同接口的 `extendedInfo`（`rateMultiplier` 是**字符串**，如 `"0.59"`，`"0.00"` 即限时免费；`marketingCopy` 常为 `""`，归一成 `null`），改表时以该接口为准。静态表现在是 11 行（1.7.2 按 beta.57 口径刷新：删 77、GLM-5.3 全系上下文上限 800K、免费档只剩 LongCat-2.5），线上 `modelTypeName` 是小写（`glm-5.3`），静态表沿用妙手 UI 的显示名（大写）——`mergedModel` 不覆盖 `name`，两边口径别改。

**rc.5 请求边界**：`findModelEntry` 先精确匹配 ID，再查配置行的 `aliases`；别名命中后 `mergedModel` 合并 canonical 行的线上/落盘元数据，`stream()` 发 canonical ID，未知 ID 保持原值。`resolveModel` 不广告 `defaultMaxTokens`（rc.5 宿主会把合法值自动注入请求的 `maxTokens`）；显式 `maxTokens`、`temperature`、`stop` 因没有已验证映射而**被忽略**（每轮一次 debugLog，`lib/adapter.mjs:436-445`），回合照常发起——早先是拒绝整轮并报 `UNSUPPORTED_REQUEST_CONTROLS`，会让任何设置了 `maxTokens` 的宿主档案拿不到一个 token。模型行自己的 `maxTokens` 仅是目录字段。

**1.6.0 起 `normalizeModelType` 还带出 `paramDefs`（每个参数定义的 `id`/`type`/`values`/`defaultValue`）与 `contextMax`（该模型 `context` 枚举的最大值）。** 推理档位表不再写死三档：`reasoningFor` 优先按 `paramDefs` 生成——`thinking` 布尔出「关闭」+「深度思考」两行，`effort` 枚举按模型自己的取值一行一个（MiniMax-M3.1-Flash 是 `low/medium/high/xhigh/max` 五档，DeepSeek-V4-Pro 只有 `high/max` 两档）。`modelParamsFor` 把选中档位值**原样**发给后端（`effort:"xhigh"` 之类），`off` 时不再附带 `effort`（后端只在思考开启时才用它）；`mergedModel` 用线上 `paramDefs` / `contextMax` 覆盖静态表。没有 `paramDefs` 的自定义行配置仍走旧通用三档。

**1.10.1 起 7 个 VLM 静态行钉 `supportImage: true`**（LongCat-2.5、GLM-5.3-FlashX、GLM-5.3-Flash、DeepSeek-V4.1-Flash、MiniMax-M3、Kimi-K3.1-Pro、Kimi-K3）。线上 `normalizeModelType` 的布尔值覆盖静态（`mergedModel` 行 124：线上 `false` 压静态 `true`，线上缺字段沿用静态）；`inputModalitiesFor`（`lib/models.mjs:315`）据此出 `["text","image"]` 路由，DSH 宿主只在 vision 路由上把 image block 传给 `stream()`，后者编码 `image_url` 塞进 `agent.start`。背景：线上把 LongCat-2.5 的 modelTypeId 从 `10002544` 改成了 `107`，旧 ID 仍可调用但线上条目不在旧 ID 下，`mergedModel` 查不到 → 静态行必须自带标志。

**1.14.0 起图片转发有「网关 1 MiB 体上限」的每轮预算**：CatPaw 的 round 端点（`POST /api/agent/conversation/round`）背后网关对请求体有 **1 MiB 硬顶**（2026-11-18 实测：经本地 CLI 发 `agent.start`，~1.04 MiB 体过、~1.10 MiB 体直接 413 `Request failed with status code 413`）——轮体 = CLI 脚手架 + 渲染后的 prompt + 本轮全部转发图片的 base64。旧的固定投影目标 4096²/2MB（base64 后 ~2.75MB，超顶 3 倍）在宿主 `readImageRequest` 的**快速通道**（源图 ≤ 目标尺寸且 ≤ maxBytes → 原样返回）下把 ~2MB 的原图直接放行 → 大图上传必 413。现在投影目标**按轮计算**（`lib/adapter.mjs` 的 `stream()`）：base64 预算 = `GATEWAY_BODY_CAP(1MiB) − promptBytes − BODY_FIXED_OVERHEAD(2KiB) − N×DATA_URL_PREFIX_LEN`，单图取平均份额的 3/4（base64 前字节数），投影长边 `side = clamp(round(1536/√N), 512, 1536)` 随图片数 N 收缩；宿主质量梯（85/75/60）压不进份额、或 raw fallback（宿主无 `readImageRequest`）字节超限 → **丢该图**（prompt 里 `[image: …]` 句柄保留 + 文本尾注告诉模型图没到）并在 doctor「上一次调用」行记「图像未转发（超网关 1MiB 请求上限 / MIME 不可转码）：文件名（大小）」——一次 413 杀死整轮，丢图不会。`imageRequestTarget`（宿主 forward-path / CUA / read_image 的投影目标）取单图最坏值 `{1536, 1536, 384KiB}`（base64 后 512KiB，给 prompt 留半壁）。

**2026-11-30 溢出 / 413 探针结论（`scripts/probe-context-overflow.mjs`，对运行中的桥 CLI 实测，dev-only）**：① **文本超上下文后端不报错**——`context=204800`（全模型最小档）下，950KB ASCII（~237K token，1.16× 超限）与 900KB CJK（~300K+ 字，1.5× 超限）的 `agent.start` 都**正常完成**（后端静默截断），线上不存在可映射的「提供方确认的上下文超限」错误——宿主 `CONTEXT_WINDOW_EXCEEDED` 的 overflow 恢复通道（压缩 + 重试）因此无法经由本 provider 触发，宿主侧唯一的上下文控制是 pressure 自动压缩（锚点是我们回传的 usage）；② **413（网关体顶）的线形**：SSE 里一个 `agent_error` 帧（带 `conversationId`），`error` 文本 = `Request failed with status code 413 [POST https://ai.catpaw.meituan.com/api/agent/conversation/round]`，CLI `code=2005020001`；桥目前把它归进通用 STREAM_CLOSED/TRANSPORT 家族（宿主可能对同一超尺寸请求白重试）——若映射到宿主 `CONTEXT_WINDOW_EXCEEDED`，宿主会先压缩再重试，是能把 413 变成可恢复路径的唯一现有通道（未实施，待决策）；③ **第二个 CLI 实例与 App 自带 CLI 抢共享状态文件**（`.catpaw\logs` 轮转文件、`catpaw-conversation-executions` 的 `.mutex`）会 EPERM——环境互扰不是 bug，探针因此支持打运行中的服务（传 `http://127.0.0.1:<port>`）。

**每轮用量**：`model_end.data.contextInfo.usage`（prompt/completion/total/cacheRead/cacheWrite tokens）与 `agent_end.data.roundInfo.creditCost`（字符串积分）由 `usagePayload()` 归一后作为 DSH `usage` chunk 发出（GUI 回合统计里可见）；实际发出的 `TokenUsage` 始终同时含 `inputTokens` 与 `outputTokens`，缺侧补 0，缓存等可选字段按上游数据保留。doctor「上一次调用」行另记思考链字数与积分。`已开思考，模型未返回思考链` 只在该轮后端确实没吐 reasoning 时出现，不是桥接故障。**2026-11-12 实况：LongCat-2.5（`10002544`）后端已开始提供思考链**（`model_chunk.reasoningContent` 流）——此前「LongCat 系不吐 reasoning」的口径作废；开深度思考的 LongCat-2.5 轮次现在应显示 reasoning 块（**1.8.2 起**：reasoning 段按时间序出现——本响应首个 thinking 段为首块，后续 thinking 段各占一块；1.7.5 单块口径已废）与 doctor 的 `思考链 N 字`。

## 选择器显隐（1.5.0）

语义抄自 `dsh-connect-miaoshou` / `dsh-agnes-connect`：`hidePaidModels` 缺省即开（只显 `rate === 0`），显式 `false` 才恢复全表；`enabledModelIds` 白名单与免费档取交集，交集为空退回未过滤列表（选择器不能空）。免费模型置顶；**（1.8.1 起）成本徽章走宿主 `LlmModelInfo.badge` 小块**（`modelBadge`：免费档 `success` 绿色「限时免费」、积分档 `neutral` 灰色「积分 N×」、成本未知无块；`text` 恒发本地化对象 `{en, zh}`——当前 rc.5 宿主对裸字符串 `badge.text` 是原样保留的（「spread 乱码」为 rc.2 时代口径，1.9.0 核验作废），对象形仍是稳定最小要求（英文键必填）），名称只放模型自己的显示名（`modelLabel` 的「名称·徽章」写法留在 doctor 等纯文本场景）。`listModels` 是纯读路径：静态表 + `liveCatalog`（10 分钟 TTL 的线上缓存，`apply` / `listModels` 后台刷新，失败退回静态）；`resolveModel` 按宿主契约不带 `badge`。显隐只是选择器规则，`resolveModel` / `stream` 不受影响。开关经 `catpaw_config` 工具走宿主 `configEditor.edit(ctx.fiber.entry, …)` 写回；`apply` 结尾广播 `llm/models-updated`（+ `llm/adapters-updated`，签名不带参）让选择器重读。

## 工具

- `catpaw_login` / `catpaw_auth_status`：扫码登录、查登录态
- `catpaw_doctor`：一次拿到 CLI 路径、凭据、网关、**线上模型表与配置的差异**（`fetchModelTypes` + `catalogueDiff`）、免费/付费划分与当前显隐状态、倍率漂移、本地服务、**妙手 App 本地服务**（1.16.0 起：只读发现用户运行中的妙手 App 内置 agent server + 版本漂移对比；版本口径是 `server.info` 的 version 字段而非 CLI 构建版本，构建级换代仍走同步检查清单手工 Get-FileHash）、生效设置；「上一次调用」行在 `lastCall.directorySource === "process-cwd"` 时追加 ⚠（工作目录回落到宿主进程 cwd，workingDirectory 服务缺失）
- `catpaw_config`：读/写选择器显隐（`hidePaidModels`、`enabledModelIds`）。不带参数只读；写入走宿主 `configEditor.edit(ctx.fiber.entry, …)`，插件重载后 `apply` 结尾的 `llm/models-updated` 广播让选择器重读。profile 没有可写的 configEditor 时如实报「直接改行 config」

## 登录

纯 HTTP，见 `login.mjs`：`login-config` 拿 `loginEntryUrl`，拼 `state` / `redirect` / `sid`，然后本地回调和 `poll-token` 双通道抢 token，写入 `auth.json`（格式与妙手一致）。个人 Passport 账号没有 refresh token，过期只能重扫；企业 EPassport 走 device code，有 refresh token。

宿主取消信号会传入登录、四个工具、模型流、`acquire()` 排队/维护等待；doctor 的健康检查与原生工具发现把它传入 `ping` / `server.info` / `agent.status` / `agent.getAvailableTools` / `server.configure` 等已接线 RPC。原生工具发现内部单飞共享，每个等待者独立取消并保留精确 abort reason；停止、挂死恢复与自拉进程自然退出都会重置该进程的发现状态。模型流中止会断开 SSE，并在已知 `conversationId` 时补发 `agent.stop`。App 本地服务发现本身尚未消费该 signal，底层 GET / `server.info` 探针只受自身超时控制；doctor 可通过 `untilAborted()` 停止等待，但后台发现任务仍会按自身超时继续，不能宣称整条发现链路都可立即中止。

## 工具协议

DSH 通过 `options.tools` 传工具定义；CLI 的结构化 `toolCalls` 是主路径，文本标记协议是兜底，两路可同时出现：

- prompt 里的 `<tools>` 段列工具与紧凑 schema。**（1.7.1 起）schema 嵌套感知**：`compactSchema` 递归渲染——`array` 带元素形状（`array<{content:string,status:string[pending|…]†}>`）、`object` 按自身 `properties`/`required` 逐层（深度上限 3）、`additionalProperties: false` 的对象标 `†`（图例在 `<tools>` 段头）。扁平 schema 保持旧的一行形状不动（有测试守着）。**嵌套不可省**：`todo_write` 这类列表型工具的字段形状以前对模型不可见，它按训练先验填 `subject`/`activeForm`/`text`，宿主 `INVALID_ARGS` 拒绝——现场反复出现的参数错误根因在此。**（1.15.0 起）schema 保真补齐**（对照宿主 `dsh-tools` 的真实参数 DSL，`lib/prompt.mjs`）：`oneOf`（含 `null` 分支 → `string|null`，即「可省可给值」）、`type: […]` 类型数组（→ `a|b`）、`const`（→ `string=值`）、无 `properties` 的开放对象（→ 单独的 `object`，不能渲染成 `{}`，后者会被读成「不接受任何参数」）、`properties: {}`（→ `{}`，无参工具，arguments 就写 `{}`）、`type: 'json'`（→ `any`）；四种记号在 `<tools>` 段头有图例。旧实现把 `oneOf` 原样落成 `oneof` 记号、把 `const` 整个丢掉、把开放对象和空参对象混成同一个 `{}`——模型看到的形状和宿主要校验的形状因此不是同一个
- 模型输出 `<<<catpaw_tool_call>>>` + JSON 数组 + `<<<end_catpaw_tool_call>>>`；工具名带 `dsh_` 前缀（`dsh_bash`、`dsh_read`），解析时映射回宿主真名
- `stream-text.mjs` 的 `TextChannel` 同时吃增量和快照，`MarkerGate` 在累积文本上扫标记：只把**可能构成标记前缀的尾部**暂留（固定预留 21 字会让首字延迟约半秒）；`stream()` 把结果组装成 `block-start` / `tool-call-delta` / `block-end`，`finish` 用 `{kind:"tool-calls"}`。**（1.7.5 起）渲染顺序对齐 dsh-agnes-connect（pi-ai 的 OpenAI 风格工具流）的不变式**：每块在首次出现时取**稳定下标**，全程不复用（**1.8.2 时间序修订：每响应无块数上限，每个连续的正文 / 思考段落各占一块、每调用一块，按流中真实时间序排列**）；增量路由到自己块、跨块可交错；响应边界（`model_end` / `turn_start` / `turn_end` / 下一个 `model_start` / 流尾）**按下标顺序**收尾，`block-end` 一律携带整块最终内容；settle 跨度在四类边界都推进（`settleMarks`，权威全文必须扩展本响应的通道文本，改写不回补）；终端顺序 `block-end*` → `usage` → `finish`。宿主 `BlockAssembler` 按首次出现下标序渲染、`block-end` 首次关闭即权威（已关闭下标的 delta 与重复关闭被忽略）。路由分两条：**实时**（流式 `model_chunk` 增量）——被调用块隔断的正文/思考段开**新块**（`[reasoning][text1][call1][text2][call2]` 原样保留，连续同段仍是一块）；**settle**（权威 `model_end` / `turn_end` 尾）——路由到**最近一个同类且仍开着的块**，晚到的正文/思考尾巴因此合并回原块、不再在已定稿的调用卡后面重开块。形状与回归用例：`PROTOCOL.md` 的「渲染顺序」节 + `native-toolcall.test.mjs` 最后 4 条（文本尾回原块 / 无 `model_start` 的按响应 settle / 部分参数调用不被正文冻住 / 思考尾不回落正文后）；`adapter.test.mjs` 的 `assertHostOrder` 钉住四条宿主不变式（下标稳定不复用、start<end、delta 不出界、end 携带整块）
- 妙手自带的 23 个工具（1.8.0 起，`NATIVE_TOOLS` 种子表；beta.79 实测 22 个可见——Windows 构建 `powershell` 与 `bash` 都在（该构建无 `edit`））在启动 CLI 时用 `CATPAW_CONFIG_CONTENT.excludeTools` 排除（通配符 `*` 无效，必须逐个列名；`excludeTools` 对未知名字宽容，所以 23 名并集在任何平台都安全）；排除后模型只能走桥接的结构化 `toolCalls` 或文本标记（实测单文件 6/6、双文件 5/6；未排除时约 1/3）。**（1.8.0）种子表挡不住新构建加的工具**：默认「全排除」意图下 `CatPawServer.discoverNativeTools()` 在服务起来后问 `agent.getAvailableTools` 要模型实际可见的名字，种子表没见过的经 `server.configure`（运行时，不重启）补排、再回读确认；显式数组 / 白名单不自动扩。实测漏网鱼：`powershell`（无审批的本地 shell！）与知识库检索三件套。**注意 `powershell` 在 macOS 构建里不存在但列进 `excludeTools` 无副作用**；同理 macOS 的 `bash` 列进 Windows 也无效。模型仍会偶发原生 XML——`<longcat_tool_call>`、DeepSeek 的 `<｜｜DSML｜｜ invoke>`——`MarkerGate` 把这两种也当标记，分别由 `parseLongcatCalls` / `parseDsmlCalls` 解析；transcript 里的历史工具调用**按标记块本身渲染**（只用 `dsh_` 别名），否则模型会照抄“人话”格式、什么都不执行；旧会话遗留的 `[tool call: …]` 也当标记解析（`parseBracketCalls`）。默认「全排除」意图下，补排后回读仍确认有原生工具会让 `ensure`/`acquire` 失败关闭；显式数组、`false` 与非空 `exposedNativeTools` 白名单保持用户选择。旧 CLI 缺 `agent.getAvailableTools`（method not found）时保留启动配置的 legacy 行为，不反复重试
- **（1.8.1）裸 JSON 调用的宽容路径**：模型（LongCat 实测 10+ 次）会**忘记标记块**，把调用写成裸 JSON 数组 `[{"name":"dsh_bash","arguments":{…}}]`——以前这种调用直接丢失、模型反复重写同一调用。现在 `MarkerGate` 在未发布尾部里把「前一个字符不是标识符的 `[`」立为**调用候选**（`rawCallVerdict` 增量判定：只看**首元素**——它是对象且带 `name`/`tool`/`toolName` 键才算调用形；首元素不是对象/元素闭合时没有此键/空数组/超 32KB → 判散文放行，后续元素不参与判定），候选随写随悬置、**配平后**走 `parseToolCalls` 常规解析——名称必须能解析到**本轮工具表**才发块（`dsh_` 别名/别名表/模糊三道照旧），否则整段放行回正文（模型在展示 JSON 数据，不是忘写标记）；裸 JSON 与已发结构化调用**同签名**时视为回声吞掉；不同签名仍按独立调用解析，两路可以并存。通道层保留原文（settle 比对不受影响）；挽回记数进 doctor「上一次调用」的「裸 JSON 调用已挽回 ×N」。
- 协议在 transcript 之后重申一次（recency），否则模型会退回自带工具
- **防重复调用（1.12.0 三层）**：`callSignatureCounts`（`repeatedCallSignatures` 的底层，后者是其薄封装、返回形状不变）扫 transcript 里 assistant 的 tool-call 块（同名同参，字符串/对象参数归一），≥3 次触发三层：① recency 段 `<tool_protocol>` 的重复调用行（热签名优先列出，最热 ≥5 次从「注意」升级为「⛔ 停止令」）；② **结果挂接**——每个重复签名的**最近一次**工具结果下挂 `repeatedCallHint`（3–4 次 ⚠「不要原样重试」、≥5 次 ⛔「禁止再原样输出这个调用」；循环中的模型读的是结果不是 recency 段——×13 会话里单个 read 签名 ×62 直接穿过旧单行提醒就是证据，只挂最近一次：最近结果必被 transcript 预算保留）；③ **漂移捕获** `stalledToolStreak`：同一工具连续 ≥3 次失败（中间隔思考不算断；成功/换工具/用户新一轮都断）即在最后一个错误结果下挂 `stalledToolHint`，并给出该文件「之前成功用过的写法」（归一化精确优先——反斜杠/正斜杠/大小写；其次同 basename 长度最接近、并列取最近）供原样复制——漂移循环（路径拼写逐次退化、签名永不重复）是精确计数结构性看不见的。doctor「上一次调用」记「重复调用 N 类（最长 ×M）」（单类报「重复调用 ×M」——旧口径 ×N 是类数不是次数，×13 实为热类 ×62）、`<工具名> 连续失败 ×N`，与「后端自动重启 ×N」（`agent_restart`，CLI 自己重启卡住的轮次——用户体感「一直在重复思考」的主要来源之一）。**同响应宿主可见前去重**：签名 = 解析后工具名 + 键排序规范化参数。结构化 `publishedCallFingerprints` 每响应重置；无名结构化帧只累积参数，等后续帧或 `model_end` 给出名字后再发。首个同名调用可随写随出，后续同名结构化调用与重复 marker 名称先暂存，参数可规范化比较后，重复项在 `block-start`/`tool-call-delta` 前抑制，不同参数的同名调用按到达顺序保留。流尾 DSML、LongCat、bracket、marker 与 orphan 回收进入共同签名去重；结构化与文本两路的不同调用都保留。闭合标记孤儿块成功回溯记 `orphanRescues`，没有可执行调用则记 `orphanLost` 并在正文给明文提示。文本/回收路径与结构化路径共用按模型响应隔离的签名；`model_end` 只收尾块、不提前清空本响应签名。其后的迟到 chunk 采用单边界前瞻：下一个 `model_end` 证明新响应并先重置再重放，其他边界/EOF 证明旧响应迟到并先在旧作用域判重；持有 marker 在重置前完成收尾，未完成对象内的边界不切开 end-pass 跨度。原生调用因判重暂存时会挡住更晚未发布调用；唯一兼容的完整 marker 回声可折叠已开始的短原生参数前缀。抑制与非法名字分别记 `duplicateCallsSuppressed` / `malformedCallsSuppressed`。跨响应重复仍只 nudge——同参重读在文件改动后合法，桥不越权
- **（1.7.1）工具名归一**：`resolveToolName` 在 `dsh_` 剥离之后接两道：① `TOOL_NAME_ALIASES` 训练惯用名表（`read_file`/`TodoWrite`/`update_plan`/`fetch_url`/…→宿主真名）；② 模糊匹配（大小写/下划线不敏感 + Levenshtein ≤ 2，必须**唯一**命中）。**两道都以「目标名在本轮工具表里存在」为生效前提**，映射不到就保持原名让宿主自己报「no such tool」。四个解析器（marker/LongCat/DSML/bracket）共用；归一记数进 doctor「工具名归一 ×N」
- **（1.7.1）参数错误自纠提示**：`toolErrorHint` 在 `renderPrompt` 渲染 `role:"tool"` 且 `isError` 的消息时看错误文本——命中参数形态（`invalid arguments` 一类）就把**该工具自己的紧凑 schema**（嵌套形状全）附在结果下方；命中「工具不存在」就附本会话可用工具名清单。普通执行失败（文件不存在、fetch 失败等）**不附**——需要的是不同的修正
- **（1.10.0）标记块调用卡随写随出（毫秒级门控）**：以前标记块里的调用要等整段 JSON 配平、整段 `JSON.parse` 之后才开卡，首卡延迟 = 整块长度（模型写 200 字参数就卡 200 字的时间）。现在 `extractStreamingCalls` 逐对象发 open/args/close 事件：**卡片在名字值闭合帧（开卡点 ~41 字符）就开**，参数原文随写随出（`argumentsDelta` 增量），配平帧按 `JSON.stringify(parsed.arguments)` 归一收尾（与旧 `emitToolCallBlock` 逐字节一致）；未配平的对象在 `model_end` / 流尾由 `settleLiveMarkerCalls` 走 `repairTruncatedJsonArgs` 修成可解析参数并注册签名（end pass 不再重发）。门控层（`TextChannel`/`MarkerGate`/`RawVerdictState`）全部 O(1) 帧成本（p50 0.5–0.7µs，对 1ms 目标 100× 余量；基准 `scripts/bench-gate.mjs` 不进包）：分块存储 + 128 字尾窗、KMP 前缀轨取代逐帧 indexOf×4、frontier 扫描游标、逐字增量裸 JSON 判定（与参考 verdict 逐前缀差分钉死，含「候选 span 超 32KB 当帧释放为散文」的 cap 语义）。
- **（1.10.0）工具协议加固**：`parseToolCalls` 的尾逗号修复与截断切点改为**字符串感知**（`stripTrailingCommas` / `lastTopLevelClosing` 带 inString/escaped 状态机——全局正则会把字符串值里 `"v,}"` 的逗号当尾逗号吃掉、`lastIndexOf` 会切在字符串里的 `]` 上，两者都会弄坏宿主要执行的参数）；名字键链补 `tool_name`、参数容器链补 `params`（与门控侧 `RAW_CALL_KEYS`/`RAW_CALL_ARGS_KEYS` 同批对齐）；`TOOL_NAME_ALIASES` 扩到 47 项（多目标条目按「本轮工具表先出现的 target」决议）；recency 段新增**回合信号**（`raw_json` 裸 JSON 挽回 ×N / `malformed_block` 标记块解析失败 ×N，下一轮 delta 重申——模型忘了标记块或写坏块时多一条自纠通道）。无名的配平对象**不再发明空名卡**——rc.5 的 `tool-call-delta.name` 虽可省略，但桥仍不发布没有可执行工具名的卡；失败载体是「无法解析」短注 + doctor 标记，模型下一轮重写。结构化无名帧是另一条路：先缓冲参数，等后续帧或 `model_end` 给出名字后再发。有名字的被截断卡仍由 settle 修好留在屏上、抑制短注。
- **（1.11.0）工具协议补全**：`TOOL_NAME_ALIASES` 扩到 82 项（Tier-2 35 条——34 条分族：子智能体 / web 检索 / web 抓取 / 目录 / 图像 / 后台任务 / 用户交互 / 目标 / 代码检索 + 裸 `task` 救援条 `task`→`[subagent, team_task_create]`（多目标按「本轮表先出现的 target」决议），键小写口径；`set_goal`→`update_goal` 修复模糊层劫持误标：`setgoal` 距 `getgoal` 仅 Levenshtein-1，表项优先于模糊层后写意图不再降级成读；`task` 同理是 `bash` 的 Levenshtein-2、shell 预设里委托意图会被静默降级成 shell，救援条在 `subagent` 在场时拦截、双目标缺席时整轮 no-op 模糊层接管；负面纪律清单扩写钉死不加名的理由）；`safeAlias` 幂等前缀守卫（历史/跨源 transcript 的 `dsh_` 名不再双标成 `dsh_dsh_read`：`renderBlocks` tool-call 块 / 重复调用行 / `toolErrorHint` 参数修正行 3 处历史渲染点 + tool-addition / tool-removal 块；本轮目录行与 hint 名字清单仍用 `aliasTool`——输入恒为宿主真名）；prompt 条件化文案（`<tools>` 示例 shell 优先——bash 示例 `{"command":"ls"}`、pwsh 示例带必填 `description`、无 shell 退化为无必填参数工具的 `{}` 示例；引导句 / 截断注（`truncatedResultNote(tools)`，两参 `renderMessage` 走旧文案）/ 提醒行动指引按本轮工具表拼装、缺席即省略——无 shell 时「执行命令用 dsh_xxx」整句不出）；`toolErrorHint` 名字清单预算制（≤ 900 字符全列，超预算才前 40 + `…`）+ 惯用名 pairs 按目标去重（表序第一个 from）cap 8；bracket 解析器引号名加固（名字被双引号包裹剥引号，内含反斜杠再试 `JSON.parse` 还原转义）；`salvageNamelessArgs` 过期注释改指 `rawObjectCallVerdict` / `RawVerdictState`（object 形裸 JSON 的 function 包装按 not-call 放行，已钉死的设计取舍；键链代码未动）。

- **（1.13.0）管道传输加固（尾帧零成本名解析 / 快照流快路径 / 有界深度工具块 / 单遍走查）**：结构化原生路径的**尾帧**（无 toolCalls 的帧）旧行为每帧都走一遍独立 `resolveToolName` 解析空名（66 工具表实测 35µs/帧，大头在重建可用表）——现在 `makeNameResolver`（`lib/tool-protocol.mjs` 新导出，`lib/adapter.mjs:351` 接入）把可用表 / 归一表**预计算**在本轮工具表上，`resolve` 与独立版逐名字节一致（16 探针 0 drift）+ 结果 memo（热名 0.11µs/次；memo 只缓存**结果**不缓存副作用，remap 计数逐次保留、doctor「工具名归一 ×N」不变）；**`emptyInert` 空名惰性**：本轮无任何归一化长度 ≤2 的工具名时空名解析直接短路（尾帧 14.4µs → **0.00µs/帧**）——**≤2 字符工具名的空名 fuzzy 雷被 short-circuit 挡在热路径外**（空串距 1–2 字工具名都在 Levenshtein ≤2 内、可被模糊层唯一命中）；本轮确有 ≤2 字工具名时 `emptyInert === false` 保留独立版行为（字节同构，专测钉死）。**惰性 touch 1s 粒度**（`lib/adapter.mjs:522–541`）：空闲看门狗旧语义每进度帧付一对 clearTimeout+setTimeout（2–6µs/帧）；改 1s 粒度 re-arm（粒度取 `min(1000, idleTimeoutMs)`——小预算配置下锚点落后不超过预算本身，健康流任何预算下都不误触发）——挂死判定**早 ≤1s 不晚**，超时码 / abort reason / 重试策略不变。**标记 guard**：`emitLiveToolCalls` 先查 `gate.marker?.open === TOOL_CALL_OPEN` 再切片（`lib/adapter.mjs:1342–1350`）——DSML/BRACKET/LONGCAT 标记保留 end-of-stream pass，不再每帧付一次整 body 的 `payload()` slice。**RESULT_ECHO 前置过滤**（`lib/adapter.mjs:877–887`）：text 分支先 `piece.includes("<|")` 再跑 `RESULT_ECHO_RE`——**正则字面为 ASCII 竖线**（`<|DSML|>`，U+007C），不是 DSML 标记用的全角 ｜；无 `<|` 前缀的片段不可能命中、整条跳过（严格等价）。推论：**真机全角 DSML 回声下该正则是 no-op（0 命中）**，过滤是零成本快路径而非修复现场回声。**每轮 O(transcript) 扫描 5–6 遍 → 2 遍**（`lib/adapter.mjs:352–364`）：入口算一次 `sigCounts`/`streak`/`repeated`，线程进渲染（`precomputed` 参数）与流尾 doctor 遥测（`lib/adapter.mjs:415,428,1984–1995`）。门控层（`stream-text.mjs`）：**H1 快照流快路径**（`TextChannel.#lastFrame` + `indexOf(lastFrame) === 0` 零分配判定 + `#flat = part` rebind——100K 纯快照流 124.6µs/帧 → 11.2µs、6.2s → 0.56s；判定原计划 `startsWith`，实测 217µs vs 23µs 改 indexOf，设计偏差③）；**H2 有界深度工具块**（tool-mode 每帧 `bodyText += added` 一个 cons wrap + 每 **`BODY_REFOLD_EVERY = 512` 帧** refold 摊平（深度封顶界住流式扫描器逐字成本）+ **close KMP 自动机**逐帧新字符推进取代树上 indexOf——成本模型证伪：本 V8 上 K 深 cons 树的 indexOf 先摊平再搜、成本随 body 长度而非深度 K（设计偏差①），close 索引逐字符位置锚定的 off-by-one 一并修正；128K 工具块 37.7µs → 4.7µs p50、p99 105 → 13.3µs，**亚线性封顶**（8× body 只涨 5.9× 成本；残余地板是 `extractStreamingCalls` 侧 V8 cons 惰性摊平，二期））；**K1** KMP advance-on-added（一次性 `kmpStale` reseed：构造初态 + `discardMarker` 重入）+ **K3** 无括弧帧候选跳过（`candScanUpTo`）/ **K4** 尾窗满窗最小分配维护（设计偏差②公式勘误）/ **K5** rawCandidate open 对象复用 / **K6** `sliceRange` 单 slice。**单遍走查 + precomputed 线程**（`lib/prompt.mjs`）：`transcriptToolWalk` 把 fresh 4 条 / delta 3 条全量扫描合并为单遍（每块 parse 2→1），新导出 `repeatedFromSigCounts`（与旧全扫深等值）；`renderPrompt` / `renderDeltaContent` 接受可选 `precomputed`——缺席 = 旧行为逐字节，在场则跳过对应扫描且输出必须与自算逐字节一致（字节等价专测）。既有 92 条 prompt 用例逐行 TAP 一致。**bench 口径**（`scripts/bench-gate.mjs`，dev-only 不进包）：W1 纯正文 100K p50 **0.3µs**（旧 0.5）、W2/W3 同档；新增 **W4 tool-mode**（128K 4.7µs 亚线性——「<2µs @128K」目标未达，bench 输出原样 FAIL，诚实记录）与 **W5 纯快照 100K**（11.2µs，目标 <20µs 达成）。**宿主不变式零改动**：块流形状 / open-args-close 事件序 / settle 语义 / 四条宿主不变式全部不变，`PROTOCOL.md`「渲染顺序」节无需新增措辞。

改动这块时注意：`tool-call-delta` 的 `id` 不能为空；rc.5 的 `name` 可省略，但桥的结构化策略是名字未知时不发帧，名字到达后首个 delta 必须带上解析后的工具名。

`parseToolCalls` 的三条解析路径（改顺序会掉测试）：① 整体 `JSON.parse`；② 失败后取**第一个配平的顶层数组/对象**再解析——模型实测会把收尾重复一遍（`…}] }]`），多余尾巴因此被丢弃；②.5 配平切片仍失败则做**字符串感知的尾逗号修复**（`stripTrailingCommas`：只删字符串外、且下一非空白字符是 `}`/`]` 的逗号——全局正则 `/,(\s*[}\]])/g` 会吃掉字符串值里 `"v,}"` 的逗号、弄坏要执行的参数，1.10.0 起有测试守着）；③ 仍失败则按截断恢复——切点是**字符串外最后一个闭合符**（`lastTopLevelClosing`；裸 `lastIndexOf` 会切在字符串值里的 `]` 上、丢掉前面完整的调用），补 `]`/`}` 尾巴、保留已完整的调用，尾巴也过一遍尾逗号修复。都失败且块内容像 JSON（以 `[`/`{` 开头）时，**不**把原始块倒进对话（破损格式会被模型照抄回历史），只发一行「工具调用块无法解析，未执行」，并在 doctor「上一次调用」记「标记块解析失败」。块内容是散文（模型引用协议文档，如反引号包着的标记对）时则原样保留引用。prompt 的 `<tools>` 段有一行「数组只用一个 ] 收尾」的护栏。

**CLI 事件面**（完整梳理见 `PROTOCOL.md`）：SSE 上除了 `model_chunk`/`model_end` 正文事件，还有 30+ 个 agent 循环遥测事件（轮次、`compact_*` 上下文压缩、`retry`、`tool_execution_*` 原生工具循环、`goal_*`/`artifact_*`/`round_diff_update`、`agent_stopping/stopped`、`interaction_pending` 细节…）。DSH 的 llm 缝没有 meta/status chunk，所以遥测**不进回答、进 doctor「上一次调用」行**（轮数、压缩、重试、原生工具次数、未渲染事件清单、在等审批的工具名）；思考链走 reasoning 块。CLI 升级后重挖事件目录：`node scripts/dump-cli-events.mjs`。

## 妙手应用更新同步检查

妙手 App 就地升级之后，按这个清单判断插件要不要动（2026-11-11 `2026.1110.2125 → 2026.1111.1116` 与 2026-11-12 `2026.1111.1116 → 2026.1112.1409` 各走完一遍，两次结论都是 **agent 侧空操作、桥接无需改动**：CLI SHA256 不变（`F79493C8…`）、agent-sdk beta.22 不变、桥相关键零差异；2026-11-23 `2026.1120.1155 → 2026.1123.1826` 走完：**CLI 换代 beta.57 → beta.79（agent-sdk beta.22 → beta.24）但 agent 侧协议等价、桥接无需改动**——事件面等价（34 条枚举不变）、桥相关键零差异、真机 e2e 与全量用例通过）：

1. **CLI 是否换代**：对 `.old-<ts>` 与现役目录里的 `app.asar.unpacked\node_modules\@catpaw\agent-sdk\bin\catpaw-cli.exe` 各跑一次 `Get-FileHash`（SHA256）。**相同 = 事件面/协议原样，PROTOCOL.md 继续有效**；不同才需要 `node scripts/dump-cli-events.mjs` 重挖事件目录对照 PROTOCOL.md、并跑真 CLI 验证。（1.16.0 起 doctor 新行「妙手 App 本地服务」会自动发现 App 内置 CLI 并做版本对比——但对比口径是 `server.info` 的 version 字段（服务端/agent-sdk 协议版本），最常见的「CLI 构建换代但 agent-sdk 不变」场景不会响，SHA256 换代判定仍须手工。**1.16.1 修了 `scripts/dump-cli-events.mjs` 的取参 bug**：`process.argv.find(...)` 会命中 `argv[0]`（node 可执行文件本身），传路径参数时读的是 node.exe、不传时也不是仓库 `bin/catpaw-cli`；改 `slice(2)` 后 2026-11-23 对 beta.79 PE 重挖成功，枚举仍 34 条。）
2. **版本串**：新 CLI `--version`（`catpaw-cli/<v> <plat>-<arch> node-v<x>`），对照 `lib/models.mjs` 注释里的静态表口径（rate 实测基线）；agent-sdk 包版本看同目录 `package.json`。
3. **product.json 深度 diff**：新旧 `resources\product.json` 逐 key 对比——登录网关（`personalAuth`/`enterpriseAuth`）、模型端点（`nocode.streamBaseUrl`）、`agent.query` 的 model id 与 permissionMode 变了才要动 `login.mjs` / 静态表。
4. **线上模型表**：`catpaw_doctor` 的「模型表」行（配置 N / 线上 M、倍率漂移、缓存源 live|static），不一致再对照 `lib/models.mjs` 刷新静态表。
5. **本地实况**：`catpaw_auth_status` + `catpaw_doctor` 全绿（CLI 解析、凭据、网关、本地服务、上一次调用），最后按 `VERIFY.md` 走四层。
6. **文档同步**：应用版本/CLI 版本变化更新本文「妙手应用在哪」一节、`README*.md` 与 `CHANGELOG.md`；包内子包 `packages/cli-win32-x64/bin/catpaw-cli.exe` 落后于基线时，从本机妙手 App 取新 CLI 替换（先比 sha256）并跑 `dump-cli-events`。

顺带记录：`~/.meituan-catpaw` 里出现过 `/api/v1/chat/completions` 直连探针（auth-probe-report v2/v3）——个人 Passport token 对该端点一律 `auth failed (passport)` 或 403 无权，**薄 OpenAI shim 路线不可行**，桥接必须继续走 agent CLI。

## DSH 宿主升级同步检查（与上面的妙手更新检查对称）

DSH 宿主就地升级之后，插件侧要核对的是**宿主缝**，不是 CLI。当前兼容目标为已安装 DSH `0.2.2-rc.5`，本地证据是 `.out/dsh-host-audit` 快照；`.asar-src` 是 rc.3 历史参考。历史核对记录：2026-11-12 为 44.7.0 / `0.2.2-rc.2`；2026-11-16 起为 `0.2.2-rc.3`，asar 内 `@deepseek-ai/dsh-desktop` 与全部 `dsh-*` 依赖统一 rc.3，build commit 6b729fed…，本机未见 44.7.0 式应用版本号、`resources\version` 不存在。核对清单：

1. **升级索引**：读 `$env:DSH_INSTALL_DIR\docs\upgrade-guide\README.md`（asar 内，宿主 read 工具可读；包路径用 ELECTRON 的 asar 感知 fs 定位，普通 node 不行），逐条扫与本插件相关的条目——2026-11-12 核对：v0.2.2-rc.1 → rc.2 各条（账号通知、Forge、CUA、BundleInfo.update…）均不触及 `llm` 适配器注册、`tools.register`、chunk/block 形状或 `configEditor`；`LlmError` 内置码限制与「辅助 LLM 请求用途声明」只约束 LlmError 构造者与宿主内部辅助调用，本插件两者都不做。2026-11-16 核对：rc.2→rc.3 无新条目（指南与 asar 目录树均无 v0.2.2-rc.2 段），rc.1→rc.2 的 19 条中无 llm 适配器/tools/configEditor 相关，llm 两特例（LlmError 内置码、请求用途声明）对 rc.3 源码复核仍不适用。
2. **适配器契约**：`lib/adapter.mjs` 必须实现宿主 `LlmAdapter` 全量可调用面——`providerInfo`（缺了注册直接 TypeError）、`providerRetryPolicy`（返回**解析后**字段，非嵌套 backoff 配置）、`imageRequestPricing`/`imageRequestTarget`、`prepareCall`（返回 `{model, stream}`）、`listModels`/`resolveModel` 的返回形状（宿主逐字段校验：`provider` 必须等于注册名、`reasoning.efforts` 非空且 `defaultEffort ∈ efforts`——`reasoningFor` 的兜底已保证）。宿主源码在 `...\dsh-llm\src\{index,types,assembler}.ts`，升级后重读一遍 `StreamChunk` 联合与 `prepareRoutes`/`normalizeModelInfo` 的校验分支。
3. **宿主行为回归**：装好新版后跑一次无头冒烟（`dsh <headless-profile> --patch examples/headless-catpaw.yml headless "…"`，全 agent 回路）+ GUI 里跑一次 `catpaw_doctor`（第 4 层清单）；确认 profile 的 dsh-catpaw 指向仓库（本机 desktop profile 的 `node_modules/dsh-catpaw` 是**指向仓库目录的联接**——GUI 直接加载仓库实况，改完代码**重启 DSH 即生效**；若是 `npm` 装出的快照目录，则改完仓库要重装/重链才进 GUI）。

当前 rc.5 静态核对：合法的 `defaultMaxTokens` 会被宿主自动注入请求；`BlockAssembler` 接受可省略的 `tool-call-delta.name`。本次只核对本地 rc.5 宿主源码与离线用例，未新增真网络或 GUI 验证。

2026-11-12 结论：44.7.0 / 0.2.2-rc.2 宿主下**无需任何插件改动**；desktop profile 经联接直接跑仓库代码，GUI 21:04 重启组合成功。1.8.1（成本徽章小块）改在仓库里，重启 DSH 后进选择器。

2026-11-16 结论：0.2.2-rc.3 宿主静态契约核对（StreamChunk/LlmAdapter/normalizeModelInfo/retry/LlmError 码/tools.register/configEditor）与仓库实现差距 0 处，无需代码改动；进程内加载断言（11 模型/4 工具）与全量测试在 rc.3 下通过；无头冒烟与 GUI catpaw_doctor 待补（需 DSH 外终端）。
同日 1.9.0 兼容性加固（多子智能体审计→修复→复测→深度查漏）：宿主契约侧 `resolveModel` 的 contextWindow/defaultMaxTokens 整型归一（宿主 `normalizeModelInfo` 硬校验非整数会把整个选择器组打成 failure）、usage payload 缺 inputTokens/outputTokens 补 0（防宿主 token-meter NaN）；CLI 侧断连归 TRANSPORT（宿主不再放弃重试）、重复 `model_end` settle 守卫（防回答重复上屏）、挂死 CLI 的 `reviveIfHung` 重启触发 + exit handler 身份守卫（被替换进程晚到 exit 抹不掉新进程状态）、`planContinuity` 的 conversationId 非空守卫（防 delta 进空白会话静默丢上下文）、补排失败不锁死（`discoveryFailure` 可重试 + doctor 可见）；平台侧 win32 登录 URL 被 `cmd /c start` 的 `&` 截断改 `explorer`、win32 未知格式 CLI 候选不再遮蔽原生构建、`saveAuth` 权限友好化、管道-stdio 探测改跨平台（`node -e process.exit(0)`）；401/403 走宿主内置码 AUTH / ACCOUNT_TOKEN_INVALID（已对照 asar 内宿主 error.ts 核验：均为内置码且不在 RETRY_CODE_CHOICES）。全量测试口径同步为 299 条 / 11 文件（「257」为过期数字，本轮校正；38 条 spawn 门，沙箱 261 pass + 38 skip，ubuntu CI 全量 299）。另：同一时段另一条并行工作流在同工作区加固了 prompt/tool-protocol 方向（`lib/prompt.mjs` 预算截断提示、裁剪结果重读提示、`toolErrorHint` 数组项正确/错误示例等 + 18 条用例），与本轮改动互不冲突、全量测试全绿，已并入 1.9.0 出货口径（见 CHANGELOG）。

同日 1.10.0 毫秒级工具通道（多子智能体设计→实现→双路深审→修复→复测→查漏，goal 驱动）：门控层重构（`stream-text.mjs`：TextChannel 分块存储 + KMP 前缀轨 + frontier + RawVerdictState 增量判定机，帧成本 ~37µs → p50 0.5–0.7µs，`scripts/bench-gate.mjs` 钉死基准）；标记块调用卡随写随出（`extractStreamingCalls` open/args/close 事件，开卡点 ~120 字符 → ~41 字符，`settleLiveMarkerCalls` 权威边界修复截断卡）；工具协议加固（字符串感知尾逗号修复 `stripTrailingCommas` + 字符串感知截断切点 `lastTopLevelClosing`、`tool_name`/`params` 键链、`TOOL_NAME_ALIASES` 扩 47 项、recency 回合信号 `raw_json`/`malformed_block` 下一轮重申）；无名配平对象改由「无法解析」短注 + doctor 承载（空名卡宿主装配不出来，不再发明）。双路深审各揪出 1 个 major（裸 JSON 候选超 32KB cap 的释放帧回归、尾逗号全局正则毁字符串值）与若干 minor，全部修复并有回归用例。全量测试口径同步为 **374 条 / 12 文件**（40 条 spawn 门，沙箱基线 334 pass + 40 skip，ubuntu CI 全量 374）；40 条 spawn 门用例需纯终端 / CI 真跑（DSH Windows 沙箱管道 stdio 被挡）。

## 不要做的事

- 不要把妙手配进 CC Switch。CC Switch 写 `ANTHROPIC_BASE_URL`，Claude Code 发的是 Anthropic Messages API，妙手接不住。
- 不要在仓库里提交 `auth.json` 或任何 token（`.gitignore` 已覆盖）。
- 不要把 `packages/cli-win32-x64/bin/catpaw-cli.exe` 当成 MIT 覆盖的内容——它是美团的专有二进制。
- 不要把「原生工具＋审批」做进桥接：无头桥接没有审批 UI，`default`/`plan` 只会停在 `interaction_pending`，`dontAsk`/`bypassPermissions` 是裸奔（**1.8.0 实测漏网鱼 `powershell` 就是这种情况：Windows 构建的无审批本地 shell，种子表 19 名时代一直挡不住**）。给模型开发权走 DSH 工具（标记块→宿主 `write`/`edit`，宿主审批策略把关）；原生工具＋审批只在妙手桌面端 UI 里成立。中间态：`exposedNativeTools`（CLI 的 `includeTools` 白名单，**取代** `excludeNativeTools`）只放只读原生工具——`READONLY_NATIVE_TOOLS`（read_file/glob_file_search/list_dir/grep/read_lints/fetch_rules，按 CLI 自报的 `isReadOnly()` 实测）；白名单混入写类或 `NETWORK_NATIVE_TOOLS`（web_fetch/web_search/docs_search/fetch_docs/km_search）时 doctor 由 ℹ 转 ⚠，全量原生同 ⚠。白名单是**闭集**：新构建加的工具天然进不来，但写类工具改名时不会自动跟上——doctor 的「原生工具」行报出的可见名里出现不认识的，先确认它是只读还是写类再进白名单。
