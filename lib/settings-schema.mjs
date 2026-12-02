/**
 * DSH 设置页的 Config schema。
 *
 * 宿主（DeepSeek Harness）的设置页会自动把插件 Config 里 `.volatile()` 的字段
 * 投影成表单，命名空间就是 Loader 条目 id（本插件是 `dsh-catpaw`）。因此"加面板"
 * 在本项目里的正确形态是：**声明一份 schema 并标出可热改的字段**，而不是自绘 UI。
 *
 * 运行期两点事实（与姊妹项目 dsh-agnes-connect 一致）：
 * - `@deepseek-ai/schemastery` 由宿主的模块上下文解析（peerDependency）；工作区
 *   里裸跑测试时可能解析不到——所以用 TLA 动态导入并允许降级为
 *   `Config === undefined`（此时不显示面板，插件其余功能不受影响）。
 * - volatile 字段到达 `apply(ctx, config)` 时是活引用；`lib/config.mjs` 的
 *   `readValue()` 已经会 `.get()` 解包，运行时读取无需改动。
 *
 * 键的清单以 `readSettings()` 实际读取为准（见 lib/config.mjs），不要凭记忆增删：
 * 多写的键会让宿主在写回配置时出现用户没填过的字段。
 */

const host = await import("@deepseek-ai/schemastery").catch(() => undefined);

/** 是否拿到了宿主的 schema 构造器（本地裸跑测试时为 false）。 */
export const hasSettingsSchema = Boolean(host?.default);

/** @param {import('@deepseek-ai/schemastery').default} z */
export function buildConfigSchema(z) {
  const positive = (fallback, max) => z.number().min(1).max(max).default(fallback);
  // 允许 0=关闭 的窗口类字段
  const nonNegative = (fallback, max) => z.number().min(0).max(max).default(fallback);

  return z.object({
    // ---- 模型目录 ----
    hidePaidModels: z.boolean().default(true).description(
      "模型选择器只保留不耗积分的模型（默认开）；关掉恢复完整列表",
    ).volatile(),
    enabledModelIds: z.array(z.string()).description(
      "细选模型 id（如 [\"107\",\"89\"]）；留空 = 不额外限制",
    ).volatile(),
    excludeNativeTools: z.union([z.boolean(), z.array(z.string())]).default(true).description(
      "排除 CLI 原生工具：true=全排除（默认），列表=只排这些名字，false=全开",
    ).volatile(),
    exposedNativeTools: z.array(z.string()).default([]).description(
      "例外白名单：即使排除也交给 CLI 执行的原生工具名",
    ).volatile(),
    // `models` 结构复杂（每行含目录/别名/参数定义），不进表单；但必须声明，
    // 否则宿主在按 schema 校验/写回时可能把它当成未知字段丢掉。`z.any()` 只做
    // 透传，形状仍由配置文件自己负责。
    models: z.array(z.any()).description("自定义模型表（结构复杂，建议只用配置文件）"),

    // ---- 会话与续接 ----
    conversationContinuity: z.boolean().default(true).description(
      "同一 DSH 会话后续轮次只发增量消息并沿用 CLI 磁盘会话（默认开）；关掉=每轮全量",
    ).volatile(),
    conversationIndexPath: z.string().description("会话映射索引的自定义路径"),
    localFastPath: z.boolean().default(true).description(
      "本地确定性快速通道：列目录 / 按模式找文件 / 读明确路径等高频只读操作直接合成工具调用，跳过模型回合（默认开）",
    ).volatile(),
    directory: z.string().description("传给 CLI 的工作目录（一般留空=跟随宿主）"),
    warmup: z.boolean().default(true).description(
      "空闲时低频预热后端连接（保持首字秒回）；注意它会占用一个 CLI 注册位",
    ).volatile(),

    // ---- 思考 ----
    thinking: z.object({
      enabled: z.boolean().default(true).description("关闭后请求不带思考参数").volatile(),
      budgetTokens: z
        .number()
        .min(256)
        .max(32768)
        .description(
          "思考预算（token）。只有显式填写才生效：会把档位钳到不超过该预算；留空 = 按模型默认档位",
        )
        .volatile(),
    }),

    // ---- 重试 ----
    retry: z.object({
      maxHostAttempts: positive(3, 10).description("宿主对失败步骤的重试次数（含首次）").volatile(),
      maxBackendRetries: positive(3, 10).description("插件内部的后端重启预算（与宿主重试相互独立）").volatile(),
      backoff: z.object({
        baseMs: positive(1000, 60000).description("退避基数（毫秒）").volatile(),
        capMs: positive(30000, 300000).description("退避封顶（毫秒）").volatile(),
        jitter: z.string().default("full").description("抖动策略：none / equal / full").volatile(),
      }),
    }),

    // ---- 五层静默看门狗（只测静默，不测总时长）----
    timeout: z.object({
      firstByteMs: positive(300000, 3600000).description("非思考请求的首字节窗口").volatile(),
      thinkingFirstByteMs: positive(900000, 7200000).description("思考请求的首字节窗口（覆盖长 CoT）").volatile(),
      byteIdleMs: positive(600000, 3600000).description("socket 字节静默上限（判断连接是否已死）").volatile(),
      semanticIdleMs: nonNegative(1800000, 7200000).description(
        "僵尸流上限：只有心跳、没有真语义帧；0 = 关闭该层",
      ).volatile(),
      hardCapMs: nonNegative(21600000, 86400000).description("进程级硬上限（默认 6h）；0 = 关闭").volatile(),
      // 体量维度：前四层只看「有没有在动」，失控生成会一路畅通直到连接被拖垮。
      maxResponseBytes: nonNegative(33554432, 8589934592).description(
        "单轮接收的数据量上限（字节，默认 32MB）；超过即中止该轮；0 = 关闭",
      ).volatile(),
      // 旧键：保留声明以免宿主在写回时把它们当成未知字段丢掉。
      firstByteTimeoutMs: positive(300000, 3600000).description("已弃用别名 → timeout.firstByteMs"),
      firstByteThinkingTimeoutMs: positive(900000, 7200000).description("已弃用别名 → timeout.thinkingFirstByteMs"),
      byteIdleTimeoutMs: positive(600000, 3600000).description("已弃用别名 → timeout.byteIdleMs"),
      semanticIdleTimeoutMs: nonNegative(1800000, 7200000).description("已弃用别名 → timeout.semanticIdleMs"),
      hardCapTimeoutMs: nonNegative(21600000, 86400000).description("已弃用别名 → timeout.hardCapMs"),
      timeoutMs: nonNegative(21600000, 86400000).description("已弃用别名 → timeout.hardCapMs（原「总时长墙」已删除）"),
      idleTimeoutMs: positive(600000, 3600000).description("已弃用别名 → timeout.byteIdleMs"),
    }),

    // ---- 提示词预算 ----
    maxPromptChars: positive(120000, 2000000).description("整段渲染字符上限（超出按锚点策略裁剪旧消息）").volatile(),
    toolResultChars: positive(4000, 200000).description("单条工具结果上限").volatile(),
    messageChars: positive(20000, 500000).description("单条消息上限").volatile(),

    // ---- 请求语义 ----
    systemPrompt: z.string().default("transcript").description("系统提示模式：transcript / none").volatile(),
    permissionMode: z.string().default("dontAsk").description("权限模式（CLI 侧语义，一般保持 dontAsk）").volatile(),

    // ---- 可见性与诊断 ----
    visibility: z.object({
      progressIntervalMs: nonNegative(10000, 600000).description(
        "进度心跳节奏（debug/doctor 用，不进上下文）；0 = 关",
      ).volatile(),
    }),
    debug: z.boolean().default(false).description("打开调试日志（[dsh-catpaw] 前缀）").volatile(),

    // ---- 连接面（一般只用配置文件）----
    cliPath: z.string().description("catpaw-cli 路径（留空=自动探测）"),
    authPath: z.string().description("客户端凭据文件路径"),
    baseURL: z.string().description("CatPaw BFF 地址"),
    gateway: z.string().description("LongCat 开放平台网关地址（默认 api.longcat.chat/openai/v1）"),
    toolNameAliases: z.array(z.array(z.string())).description(
      "工具名别名表（[原写法, 归一名]），例 [[\"powershell\",\"pwsh\"]]",
    ).volatile(),
  });
}

/**
 * 设置页 schema；宿主解析不到 schemastery 时为 `undefined`（本地裸跑测试即此
 * 情形），此时插件照常工作，只是设置页没有本插件的表单。
 */
export const Config = hasSettingsSchema ? buildConfigSchema(host.default) : undefined;
