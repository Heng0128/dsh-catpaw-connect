/**
 * dsh-catpaw 浏览器侧两个 surface，按宿主官方约定分工：
 *
 *  - 插件页（Plugins）行级配置：`plugins.row.config`（键 `dsh-catpaw#dsh-catpaw`），
 *    暂存表单 + 保存栏 + 「已覆盖 / 恢复默认」+ 字段级校验；写入走
 *    `ctx.configForms`（schema 校验、revision 冲突保护、共享镜像）。
 *    注册经 `whileServed(['dsh-catpaw'])` 跟随命名空间。
 *  - 设置页（Settings）只读状态面板：`settings.section`，展示运行时事实；
 *    数据来自 Host 侧 `/api/dsh-catpaw/status`（只读桥，见 lib/panel-api.mjs）。
 *
 * 参考：@deepseek-ai/dsh-client-ui-settings（configForms 契约）、
 * ui-settings-shell（staged form 交互范式）、ui-plugin-manager（插件页配置归属）。
 */
window.__ModuleLoader__.load({
  id: "dsh-catpaw",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const NS = "settings.catpaw";
    const API = "api/dsh-catpaw";

    /** 配置字段规格：path 相对插件行 config 根；label/hint 为字典键。 */
    const FIELDS = [
      { key: "hidePaidModels", path: ["hidePaidModels"], kind: "toggle", label: "hidePaid", hint: "hidePaidHint" },
      { key: "enabledModelIds", path: ["enabledModelIds"], kind: "models", label: "whitelist", hint: "whitelistHint" },
      { key: "conversationContinuity", path: ["conversationContinuity"], kind: "toggle", label: "continuity", hint: "continuityHint" },
      { key: "localFastPath", path: ["localFastPath"], kind: "toggle", label: "fastPath", hint: "fastPathHint" },
      { key: "warmup", path: ["warmup"], kind: "toggle", label: "warmup", hint: "warmupHint" },
      { key: "debug", path: ["debug"], kind: "toggle", label: "debug", hint: "debugHint" },
      { key: "systemPrompt", path: ["systemPrompt"], kind: "select", label: "systemPrompt", hint: "systemPromptHint", options: ["transcript", "none"] },
      {
        key: "permissionMode",
        path: ["permissionMode"],
        kind: "select",
        label: "permissionMode",
        hint: "permissionModeHint",
        options: ["dontAsk", "acceptEdits", "default", "plan", "bypassPermissions", "unsafeBypassPermissions"],
      },
      { key: "thinkingBudgetTokens", path: ["thinking", "budgetTokens"], kind: "number", label: "thinkingBudget", hint: "thinkingBudgetHint", min: 256, max: 32768, allowEmpty: true, optional: true },
      { key: "maxPromptChars", path: ["maxPromptChars"], kind: "number", label: "maxPromptChars", hint: "maxPromptCharsHint", min: 120000, max: 2000000 },
      { key: "toolResultChars", path: ["toolResultChars"], kind: "number", label: "toolResultChars", hint: "toolResultCharsHint", min: 4000, max: 200000 },
      { key: "messageChars", path: ["messageChars"], kind: "number", label: "messageChars", hint: "messageCharsHint", min: 20000, max: 500000 },
    ];

    const PERMISSION_KEYS = {
      dontAsk: "perm_dontAsk",
      acceptEdits: "perm_acceptEdits",
      default: "perm_default",
      plan: "perm_plan",
      bypassPermissions: "perm_bypassPermissions",
      unsafeBypassPermissions: "perm_unsafeBypassPermissions",
    };

    const SYSTEM_PROMPT_KEYS = { transcript: "sys_transcript", none: "sys_none" };

    const DICTS = {
      zh: {
        pluginTitle: "CatPaw（妙手）",
        pluginDesc: "配置妙手桥的行为。修改暂存在本页，点保存才写入。",
        groupModel: "模型",
        groupSession: "会话与思考",
        hidePaid: "隐藏付费模型",
        hidePaidHint: "只展示 rate 为 0 的「限时免费」模型；关掉恢复完整列表",
        whitelist: "模型白名单",
        whitelistHint: "留空 = 不限制；勾选后只有选中的模型可用",
        whitelistSearch: "搜索模型名或 id",
        shownOf: "展示 {shown}/{total}",
        whitelistAll: "全选",
        whitelistNone: "不限制",
        pickedOf: "已选 {picked}/{total}",
        noModels: "配置里没有模型行（检查插件行的 models 或内置表）",
        free: "免费",
        notShown: "当前不展示",
        continuity: "会话连续性",
        continuityHint: "同一会话后续轮次只发增量消息并沿用 CLI 磁盘会话；关掉则每轮全量渲染",
        fastPath: "本地快速通道",
        fastPathHint: "列目录 / 按模式找文件 / 读明确路径等高频只读操作直接合成工具调用，跳过模型回合；可用 CATPAW_DISABLE_LOCAL_FAST_PATH=1 强制关闭",
        warmup: "空闲预热",
        warmupHint: "空闲时低频预热后端连接，保持首字秒回；会占用一个 CLI 注册位",
        debug: "调试日志",
        debugHint: "打开后宿主日志里出现 [dsh-catpaw] 前缀的诊断输出",
        systemPrompt: "系统提示",
        systemPromptHint: "transcript = 完整转录；none = 不带系统提示",
        sys_transcript: "transcript（完整转录）",
        sys_none: "none（不带系统提示）",
        permissionMode: "权限模式",
        permissionModeHint: "CLI 侧语义；无审批模式下模型自己的工具会静默执行，一般保持 dontAsk",
        perm_dontAsk: "dontAsk（自动执行，不问权限）",
        perm_acceptEdits: "acceptEdits（自动接受编辑）",
        perm_default: "default（默认策略）",
        perm_plan: "plan（计划模式）",
        perm_bypassPermissions: "bypassPermissions（跳过权限检查）",
        perm_unsafeBypassPermissions: "unsafeBypassPermissions（不安全绕过）",
        thinkingBudget: "思考预算（token）",
        thinkingBudgetHint: "仅显式设置才生效：把推理档位钳到不超过该预算；不设 = 按模型默认档位",
        maxPromptChars: "整段渲染字符上限",
        maxPromptCharsHint: "超出按锚点策略裁剪旧消息",
        toolResultChars: "单条工具结果上限",
        toolResultCharsHint: "单条工具结果的最大字符数",
        messageChars: "单条消息上限",
        messageCharsHint: "单条消息的最大字符数",
        overridden: "已覆盖",
        reset: "恢复默认",
        unsaved: "{count} 项未保存",
        saved: "已保存",
        save: "保存",
        saving: "保存中…",
        discard: "放弃修改",
        saveFailed: "本部署没有接受这些值，已保留供你修改。",
        readOnly: "本部署的设置为只读。",
        unavailable: "该插件当前未加载，暂时无法配置。",
        loading: "正在读取配置…",
        invalidRange: "需填 {min}..{max} 的整数；留空表示使用默认值",
        permWarn: "该模式会跳过权限检查，模型的工具可能在没有确认的情况下执行——确认你知悉风险",
        saveBarHint: "修改暂存在本页，点保存才写入",
        statusTitle: "CatPaw（妙手）· 状态",
        readonly: "设置页 · 只读",
        configEntry: "配置入口",
        configEntryValue: "在「插件」页编辑 →",
        refresh: "刷新",
        groupStatus: "状态",
        stVersion: "插件版本",
        stCli: "CLI 路径",
        stCliHintOk: "二进制格式与平台匹配",
        stCliHintMissing: "未找到时可改用 cliPath / CATPAW_CLI 指定",
        stAuth: "登录态",
        stAuthHintLogin: "{type} · 更新于 {time}",
        stAuthHintLogout: "让 agent 调 catpaw_login 扫码登录，或先打开并登录妙手",
        stServer: "本地服务",
        stServerHint: "首次调用时自动拉起",
        stLastCall: "最近一次调用",
        stNoCall: "还没有调用过",
        stNative: "原生工具表面",
        stAutoExcluded: "桥自动补排 {count} 个",
        stCatalog: "模型目录",
        stSource: "来源：{source}",
        stDeprecations: "弃用键",
        stDepNone: "无",
        stDepCount: "{count} 条（见加载日志）",
        catLive: "线上实时",
        catDisk: "磁盘缓存",
        catStatic: "内置表",
        ready: "就绪",
        notFound: "未找到",
        foreignPlatform: "平台不匹配（{format}）",
        loggedIn: "已登录",
        loggedOut: "未登录",
        valid: "有效",
        notLoggedIn: "未登录",
        running: "运行中",
        stopped: "未启动",
        allExcluded: "已全部排除",
        visibleCount: "可见 {count} 个",
        probing: "尚未探测（首次调用后可知）",
        probeFailed: "探测失败：{detail}",
        relayLeak: "中继 shell {count}",
        outcomeToolCalls: "有工具调用",
        outcomeStop: "完成",
        outcomeStopped: "已中止",
        outcomeTimeout: "超时",
        outcomeError: "失败",
        readingStatus: "正在读取状态…",
        statusFail: "状态读取失败：{message}",
        retry: "重试",
        close: "关闭",
        callSuffix: "{model} · {duration}",
        durMs: "{ms} ms",
        durS: "{s} s",
        durM: "{m} 分 {s} 秒",
        metCli: "CLI",
        metAccount: "账号",
        metServer: "本地服务",
        metCatalog: "模型目录",
        modelsCount: "{count} 个",
      },
      en: {
        pluginTitle: "CatPaw",
        pluginDesc: "Configure the CatPaw bridge. Edits are staged on this page and only written when you save.",
        groupModel: "Models",
        groupSession: "Session & thinking",
        hidePaid: "Hide paid models",
        hidePaidHint: "Show only rate-0 limited-free models; turn off for the full list",
        whitelist: "Model whitelist",
        whitelistHint: "Empty = no restriction; when checked, only selected models are available",
        whitelistSearch: "Search name or id",
        shownOf: "{shown}/{total} shown",
        whitelistAll: "Select all",
        whitelistNone: "No restriction",
        pickedOf: "{picked}/{total} selected",
        noModels: "No model rows configured (check the row's models or the built-in table)",
        free: "Free",
        notShown: "Hidden",
        continuity: "Conversation continuity",
        continuityHint: "Later turns send only deltas and reuse the CLI's on-disk conversation; off = full render every turn",
        fastPath: "Local fast path",
        fastPathHint: "Read-only ops (list dir / glob / read a path) skip the model turn; force off via CATPAW_DISABLE_LOCAL_FAST_PATH=1",
        warmup: "Idle warm-up",
        warmupHint: "Low-frequency warm-up keeps first-token latency low; occupies one CLI registration slot",
        debug: "Debug log",
        debugHint: "Prints [dsh-catpaw] prefixed diagnostics to the host log",
        systemPrompt: "System prompt",
        systemPromptHint: "transcript = full transcript; none = no system prompt",
        sys_transcript: "transcript (full)",
        sys_none: "none (no system prompt)",
        permissionMode: "Permission mode",
        permissionModeHint: "CLI-side semantics; without an approval mode the model's own tools run silently — dontAsk is the norm",
        perm_dontAsk: "dontAsk (act without asking)",
        perm_acceptEdits: "acceptEdits (auto-accept edits)",
        perm_default: "default (default policy)",
        perm_plan: "plan (plan mode)",
        perm_bypassPermissions: "bypassPermissions (skip checks)",
        perm_unsafeBypassPermissions: "unsafeBypassPermissions (unsafe bypass)",
        thinkingBudget: "Thinking budget (tokens)",
        thinkingBudgetHint: "Only enforced when set explicitly: clamps the reasoning tier to this budget; empty = model default",
        maxPromptChars: "Rendered prompt cap",
        maxPromptCharsHint: "Older messages are trimmed once exceeded",
        toolResultChars: "Per-tool-result cap",
        toolResultCharsHint: "Maximum characters of a single tool result",
        messageChars: "Per-message cap",
        messageCharsHint: "Maximum characters of a single message",
        overridden: "Overridden",
        reset: "Reset to default",
        unsaved: "{count} unsaved",
        saved: "Saved",
        save: "Save",
        saving: "Saving…",
        discard: "Discard",
        saveFailed: "The deployment did not accept these values; they were left for you to correct.",
        readOnly: "This deployment stores settings read-only.",
        unavailable: "This plugin is not loaded, so it cannot be configured right now.",
        loading: "Loading configuration…",
        invalidRange: "Enter an integer in {min}..{max}; leave blank for the default",
        permWarn: "This mode skips permission checks and the model's tools may run without confirmation — make sure you accept that risk",
        saveBarHint: "Edits are staged on this page until you save",
        statusTitle: "CatPaw · Status",
        readonly: "Settings · read-only",
        configEntry: "Configuration",
        configEntryValue: "Edit on the Plugins page →",
        refresh: "Refresh",
        groupStatus: "Status",
        stVersion: "Plugin version",
        stCli: "CLI path",
        stCliHintOk: "Binary format matches this platform",
        stCliHintMissing: "When missing, point cliPath / CATPAW_CLI at a build",
        stAuth: "Sign-in",
        stAuthHintLogin: "{type} · updated {time}",
        stAuthHintLogout: "Ask the agent to run catpaw_login, or open and sign in to CatPaw first",
        stServer: "Local server",
        stServerHint: "Started automatically on the first call",
        stLastCall: "Last call",
        stNoCall: "No calls yet",
        stNative: "Native tool surface",
        stAutoExcluded: "Bridge auto-excluded {count}",
        stCatalog: "Catalogue",
        stSource: "Source: {source}",
        stDeprecations: "Deprecated keys",
        stDepNone: "None",
        stDepCount: "{count} (see startup log)",
        catLive: "live",
        catDisk: "disk cache",
        catStatic: "built-in",
        ready: "Ready",
        notFound: "Not found",
        foreignPlatform: "Platform mismatch ({format})",
        loggedIn: "Signed in",
        loggedOut: "Signed out",
        valid: "Valid",
        notLoggedIn: "Signed out",
        running: "Running",
        stopped: "Not started",
        allExcluded: "Fully excluded",
        visibleCount: "{count} visible",
        probing: "Not probed yet (known after the first call)",
        probeFailed: "Probe failed: {detail}",
        relayLeak: "relay shell {count}",
        outcomeToolCalls: "with tool calls",
        outcomeStop: "completed",
        outcomeStopped: "stopped",
        outcomeTimeout: "timeout",
        outcomeError: "failed",
        readingStatus: "Loading status…",
        statusFail: "Failed to load status: {message}",
        retry: "Retry",
        close: "Close",
        callSuffix: "{model} · {duration}",
        durMs: "{ms} ms",
        durS: "{s} s",
        durM: "{m} m {s} s",
        metCli: "CLI",
        metAccount: "Account",
        metServer: "Local server",
        metCatalog: "Catalogue",
        modelsCount: "{count} models",
      },
    };

    function apiUrl(path) {
      const base = new URL(API + "/", document.baseURI);
      return new URL(path, base).toString();
    }

    async function api(path, options = {}) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeout ?? 30000);
      try {
        const res = await fetch(apiUrl(path), {
          credentials: "same-origin",
          ...options,
          signal: controller.signal,
          headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers ?? {}) },
        });
        const text = await res.text();
        let payload;
        try {
          payload = text ? JSON.parse(text) : undefined;
        } catch {
          throw new Error(`响应不是合法 JSON（HTTP ${res.status}）`);
        }
        if (!res.ok) throw new Error(payload?.error ?? `HTTP ${res.status}`);
        return payload;
      } finally {
        clearTimeout(timer);
      }
    }

    function getByPath(obj, path) {
      let current = obj;
      for (const key of path) {
        if (current == null) return undefined;
        current = current[key];
      }
      return current;
    }

    const CSS = `
.cp-wrap { color-scheme: dark; display: flex; flex-direction: column; gap: 30px; padding: 6px 2px 36px; color: var(--cp-fg);
  --cp-fg: var(--dsw-alias-label-primary, #e6e8ec); --cp-fg-dim: var(--dsw-alias-label-secondary, #9aa4b2); --cp-fg-faint: var(--dsw-alias-label-tertiary, #8a94a6);
  --cp-surface: rgba(255,255,255,.05); --cp-surface-hover: rgba(255,255,255,.075); --cp-border: var(--dsw-alias-border-l1, rgba(148,163,184,.28));
  --cp-field-border: var(--dsw-alias-border-l1, rgba(148,163,184,.38)); --cp-accent: var(--dsw-alias-brand-primary, #5b96ff);
  --cp-ok: var(--dsw-alias-state-success-primary, #3ecf8e); --cp-warn: var(--dsw-alias-state-warn-primary, #f0b429);
  --cp-danger: var(--dsw-alias-state-error-primary, #ff6b6b); --cp-knob: var(--dsw-alias-label-primary, #eef2f8);
  --cp-track: rgba(255,255,255,.18);
  --cp-fs-lg: 14px; --cp-fs-md: 12.5px; --cp-fs-sm: 11.5px; --cp-lh: 1.55;
  --cp-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  scrollbar-width: thin; scrollbar-color: var(--cp-border) transparent; }
@media (prefers-color-scheme: light) {
  .cp-wrap { color-scheme: light; --cp-fg-dim: var(--dsw-alias-label-secondary, #414c5a); --cp-fg-faint: var(--dsw-alias-label-tertiary, #5f6a78);
    --cp-surface: rgba(0,0,0,.04); --cp-surface-hover: rgba(0,0,0,.07); --cp-track: rgba(0,0,0,.22);
    --cp-border: var(--dsw-alias-border-l1, rgba(15,23,42,.24)); --cp-field-border: var(--dsw-alias-border-l2, rgba(15,23,42,.4));
    --cp-accent: var(--dsw-alias-brand-primary, #2563eb); --cp-ok: var(--dsw-alias-state-success-primary, #0f8a5f);
    --cp-warn: var(--dsw-alias-state-warn-primary, #a16207); --cp-danger: var(--dsw-alias-state-error-primary, #d92d20);
    --cp-knob: var(--dsw-alias-label-primary, #f4f7fb); }
}
.cp-group { display: flex; flex-direction: column; }
.cp-group-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding-bottom: 10px; border-bottom: 1px solid var(--cp-border); }
.cp-group-heading { min-width: 0; }
.cp-group-title { margin: 0; font-size: var(--cp-fs-lg); font-weight: 600; line-height: 1.35; color: var(--cp-fg); }
.cp-group-side { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.cp-group-state { font-size: var(--cp-fs-sm); color: var(--cp-fg-dim); line-height: calc(var(--cp-fs-lg) * 1.35); white-space: nowrap; }
.cp-group-desc { margin: 6px 0 0; font-size: var(--cp-fs-sm); font-weight: 400; line-height: var(--cp-lh); color: var(--cp-fg-dim); max-width: 78ch; }
.cp-group-body { display: flex; flex-direction: column; }
.cp-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 13px 0; border-bottom: 1px solid var(--cp-border); }
.cp-row:last-child { border-bottom: 0; }
.cp-row-head { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.cp-row-label { font-size: var(--cp-fs-md); font-weight: 500; line-height: var(--cp-lh); color: var(--cp-fg); }
.cp-row-hint { font-size: var(--cp-fs-sm); font-weight: 400; line-height: var(--cp-lh); color: var(--cp-fg-faint); max-width: 72ch; }
.cp-row-value { font-size: var(--cp-fs-md); line-height: var(--cp-lh); color: var(--cp-fg-dim); text-align: right; word-break: break-all; }
.cp-row-control { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.cp-mono { font-family: var(--cp-mono); font-size: var(--cp-fs-sm); }
.cp-ellipsis { display: inline-block; max-width: min(320px, 46vw); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
.cp-badge {
  display: inline-flex; align-items: center; height: 18px; padding: 0 6px; border-radius: 4px;
  font-size: 11px; font-weight: 500; line-height: 1; background: var(--cp-surface-hover);
  color: var(--cp-fg-dim); white-space: nowrap;
}
.cp-badge-ok { color: var(--cp-ok); }
.cp-badge-warn { color: var(--cp-warn); }
.cp-badge-danger { color: var(--cp-danger); }
.cp-badge-info { color: var(--cp-accent); }
.cp-input, .cp-select {
  min-width: 140px; padding: 5px 8px; border: 1px solid var(--cp-field-border); border-radius: 6px;
  background: var(--cp-surface); color: var(--cp-fg); font-size: var(--cp-fs-md); line-height: var(--cp-lh);
  color-scheme: inherit;
}
.cp-input { min-width: 110px; width: 110px; }
.cp-input:focus-visible, .cp-select:focus-visible, .cp-btn:focus-visible, .cp-switch:focus-visible,
.cp-check:focus-visible, .cp-link:focus-visible { outline: 2px solid var(--cp-accent); outline-offset: 1px; }
.cp-input-invalid { border-color: var(--cp-danger); }
.cp-btn {
  padding: 5px 12px; border: 1px solid var(--cp-field-border); border-radius: 6px;
  background: var(--cp-surface); color: var(--cp-fg); font-size: var(--cp-fs-md); font-weight: 500; cursor: pointer;
}
.cp-btn:hover:not(:disabled) { background: var(--cp-surface-hover); }
.cp-btn:disabled { opacity: .5; cursor: default; }
.cp-btn-sm { padding: 3px 10px; font-size: var(--cp-fs-sm); }
.cp-btn-primary { background: var(--cp-accent); border-color: var(--cp-accent); color: #fff; }
.cp-btn-primary:hover:not(:disabled) { background: var(--cp-accent); filter: brightness(1.08); }
.cp-link { border: 0; background: none; padding: 0; color: var(--cp-accent); font-size: var(--cp-fs-sm); cursor: pointer; }
.cp-link:disabled { opacity: .5; cursor: default; }
.cp-info-banner {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px; margin-bottom: 4px;
  border: 1px solid var(--cp-border); border-radius: 8px; background: var(--cp-surface);
  font-size: var(--cp-fs-md); color: var(--cp-fg-dim);
}
.cp-switch { position: relative; width: 34px; height: 19px; padding: 0; border: 0; border-radius: 999px; background: var(--cp-track); cursor: pointer; flex-shrink: 0; }
.cp-switch:is(:hover, :focus-visible) { filter: brightness(1.12); }
.cp-switch:disabled { opacity: .5; cursor: default; }
.cp-switch-track { position: absolute; inset: 0; border-radius: inherit; }
.cp-switch-knob { position: absolute; top: 2.5px; left: 3px; width: 14px; height: 14px; border-radius: 50%; background: var(--cp-knob); transition: transform .16s ease; }
.cp-switch.is-on { background: var(--cp-accent); }
.cp-switch.is-on .cp-switch-knob { transform: translateX(14px); }
.cp-check { width: 15px; height: 15px; accent-color: var(--cp-accent); cursor: pointer; flex-shrink: 0; }
.cp-field { padding: 12px 0; border-bottom: 1px solid var(--cp-border); }
.cp-field:last-child { border-bottom: 0; }
.cp-field-head { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.cp-field-label { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: var(--cp-fs-md); font-weight: 500; line-height: var(--cp-lh); color: var(--cp-fg); }
.cp-field-hint { font-size: var(--cp-fs-sm); font-weight: 400; line-height: var(--cp-lh); color: var(--cp-fg-faint); max-width: 72ch; }
.cp-field-main { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.cp-field-ctrl { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.cp-field-error { margin-top: 6px; font-size: var(--cp-fs-sm); line-height: var(--cp-lh); color: var(--cp-danger); }
.cp-field-warn { margin-top: 6px; font-size: var(--cp-fs-sm); line-height: var(--cp-lh); color: var(--cp-warn); }
.cp-chip {
  display: inline-flex; align-items: center; height: 17px; padding: 0 6px; border-radius: 5px;
  font-size: 10.5px; font-weight: 500; line-height: 1; color: var(--cp-accent);
  background: rgba(91,150,255,.14); white-space: nowrap;
}
.cp-model-list { display: flex; flex-direction: column; }
.cp-model { display: flex; align-items: center; gap: 10px; padding: 9px 8px; border-bottom: 1px solid var(--cp-border); border-radius: 6px; }
.cp-model:last-child { border-bottom: 0; }
.cp-model:hover { background: var(--cp-surface-hover); }
.cp-model-name { font-size: var(--cp-fs-md); font-weight: 500; line-height: var(--cp-lh); color: var(--cp-fg); }
.cp-dim { color: var(--cp-fg-faint); font-weight: 400; }
.cp-model-id { font-size: var(--cp-fs-sm); color: var(--cp-fg-faint); font-family: var(--cp-mono); }
.cp-model-tags { margin-left: auto; display: flex; gap: 6px; align-items: center; flex-shrink: 0; }
.cp-check { width: 15px; height: 15px; accent-color: var(--cp-accent); cursor: pointer; flex-shrink: 0; }
.cp-search { margin: 10px 0 4px; width: 100%; box-sizing: border-box; }
.cp-model-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.cp-model-tools .cp-search { flex: 1 1 160px; margin: 0; }
.cp-model-picked { font-size: var(--cp-fs-sm); color: var(--cp-fg-faint); white-space: nowrap; }
.cp-savebar { display: flex; align-items: center; gap: 10px; padding: 12px 2px 0; border-top: 1px solid var(--cp-border); }
.cp-savebar-hint { font-size: var(--cp-fs-sm); color: var(--cp-fg-faint); margin-right: auto; }
.cp-savebar-note { font-size: var(--cp-fs-sm); color: var(--cp-fg-faint); }
.cp-savebar-fail { font-size: var(--cp-fs-sm); color: var(--cp-danger); }
.cp-metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.cp-metric { background: var(--cp-surface); border-radius: 8px; padding: 10px 12px; min-width: 0; }
.cp-metric-label { font-size: var(--cp-fs-sm); color: var(--cp-fg-faint); }
.cp-metric-value { margin-top: 4px; font-size: 15px; font-weight: 600; line-height: 1.3; color: var(--cp-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cp-foot { margin: 0; font-size: var(--cp-fs-sm); line-height: var(--cp-lh); color: var(--cp-fg-faint); }
.cp-empty { padding: 18px 0; font-size: var(--cp-fs-md); color: var(--cp-fg-dim); }
@media (prefers-reduced-motion: reduce) { .cp-switch-knob { transition: none; } }
@media (max-width: 560px) { .cp-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } .cp-field-main { flex-direction: column; align-items: stretch; } }
`;

    function Group({ title, desc, state, actions, children }) {
      return h(
        "section",
        { className: "cp-group", "aria-label": title },
        h(
          "header",
          { className: "cp-group-head" },
          h("div", { className: "cp-group-heading" }, h("h3", { className: "cp-group-title" }, title)),
          h("div", { className: "cp-group-side" }, state ? h("span", { className: "cp-group-state" }, state) : null, actions ?? null),
        ),
        desc ? h("p", { className: "cp-group-desc" }, desc) : null,
        h("div", { className: "cp-group-body" }, children),
      );
    }

    function Row({ label, hint, value, children }) {
      return h(
        "div",
        { className: "cp-row" },
        h("div", { className: "cp-row-head" }, h("span", { className: "cp-row-label" }, label), hint ? h("span", { className: "cp-row-hint" }, hint) : null),
        value != null ? h("div", { className: "cp-row-value" }, value) : null,
        children ? h("div", { className: "cp-row-control" }, children) : null,
      );
    }

    function Badge({ tone, children }) {
      return h("span", { className: "cp-badge" + (tone ? ` cp-badge-${tone}` : "") }, children);
    }

    function Toggle({ label, checked, disabled, onChange }) {
      return h(
        "button",
        {
          type: "button",
          role: "switch",
          "aria-checked": Boolean(checked),
          "aria-label": label,
          className: "cp-switch" + (checked ? " is-on" : ""),
          disabled: disabled === true,
          onClick: () => onChange(!checked),
        },
        h("span", { className: "cp-switch-track" }, h("span", { className: "cp-switch-knob" })),
      );
    }

    /**
     * 配置字段行：label + hint + 控件区；支持「已覆盖」chip、恢复默认、字段级错误。
     * `children` 为控件。
     */
    function FieldRow({ t, spec, overridden, error, warning, onReset, disabled, children }) {
      return h(
        "div",
        { className: "cp-field" },
        h(
          "div",
          { className: "cp-field-main" },
          h(
            "div",
            { className: "cp-field-head" },
            h(
              "div",
              { className: "cp-field-label" },
              t(spec.label),
              overridden ? h("span", { className: "cp-chip" }, t("overridden")) : null,
              overridden && onReset
                ? h("button", { type: "button", className: "cp-link", disabled, onClick: onReset }, t("reset"))
                : null,
            ),
            h("div", { className: "cp-field-hint" }, t(spec.hint)),
          ),
          h("div", { className: "cp-field-ctrl" }, children),
        ),
        error ? h("div", { className: "cp-field-error", role: "alert" }, error) : null,
        warning ? h("div", { className: "cp-field-warn" }, warning) : null,
      );
    }

    /** 数字控件（暂存）：只改草稿，校验发生在保存时（与官方 SettingsForm 一致）。 */
    function NumberInput({ t, spec, value, disabled, onChange }) {
      return h("input", {
        className: "cp-input",
        type: "number",
        inputMode: "numeric",
        "aria-label": t(spec.label),
        min: spec.min,
        max: spec.max,
        placeholder: spec.allowEmpty ? t("reset") : "",
        value: value ?? "",
        disabled: disabled === true,
        onChange: (event) => onChange(event.target.value),
      });
    }

    function SelectInput({ t, spec, value, disabled, onChange }) {
      const options = spec.options.map((option) => {
        const dictKey = spec.key === "systemPrompt" ? SYSTEM_PROMPT_KEYS[option] : PERMISSION_KEYS[option];
        return [option, t(dictKey)];
      });
      return h(
        "select",
        { className: "cp-select", "aria-label": t(spec.label), value, disabled: disabled === true, onChange: (event) => onChange(event.target.value) },
        options.map(([optionValue, text]) => h("option", { key: optionValue, value: optionValue }, text)),
      );
    }

    function formatDuration(t, ms) {
      if (!ms || ms < 0) return t("durMs", { ms: 0 });
      if (ms < 1000) return t("durMs", { ms });
      const seconds = ms / 1000;
      if (seconds < 60) return t("durS", { s: seconds.toFixed(1) });
      return t("durM", { m: Math.floor(seconds / 60), s: Math.round(seconds % 60) });
    }

    function formatTime(ms) {
      if (!ms) return "";
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return "";
      const pad = (n) => String(n).padStart(2, "0");
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    const LAST_CALL_TONES = { "tool-calls": "ok", stop: "ok", stopped: "warn", timeout: "danger", error: "danger" };
    const LAST_CALL_KEYS = {
      "tool-calls": "outcomeToolCalls",
      stop: "outcomeStop",
      stopped: "outcomeStopped",
      timeout: "outcomeTimeout",
      error: "outcomeError",
    };
    const CATALOG_SOURCES = { live: "catLive", disk: "catDisk", static: "catStatic" };

    /* ════════════════════════════════════════════════════════════════════
     * 插件页：行级配置（暂存表单）
     * ════════════════════════════════════════════════════════════════════ */

    function draftsFrom(value, models) {
      const allIds = (Array.isArray(models) ? models : []).map((model) => String(model.id));
      return {
        hidePaidModels: Boolean(getByPath(value, ["hidePaidModels"]) ?? true),
        enabledModelIds: [...(Array.isArray(getByPath(value, ["enabledModelIds"])) ? getByPath(value, ["enabledModelIds"]).map(String) : [])],
      conversationContinuity: getByPath(value, ["conversationContinuity"]) !== false,
      localFastPath: getByPath(value, ["localFastPath"]) !== false,
      warmup: getByPath(value, ["warmup"]) !== false,
        debug: getByPath(value, ["debug"]) === true,
        systemPrompt: String(getByPath(value, ["systemPrompt"]) ?? "transcript"),
        permissionMode: String(getByPath(value, ["permissionMode"]) ?? "dontAsk"),
        thinkingBudgetTokens: getByPath(value, ["thinking", "budgetTokens"]) == null ? "" : String(getByPath(value, ["thinking", "budgetTokens"])),
        maxPromptChars: String(getByPath(value, ["maxPromptChars"]) ?? ""),
        toolResultChars: String(getByPath(value, ["toolResultChars"]) ?? ""),
        messageChars: String(getByPath(value, ["messageChars"]) ?? ""),
        __allIds: allIds,
      };
    }

    const TOGGLE_DEFAULTS = { hidePaidModels: true, conversationContinuity: true, localFastPath: true, warmup: true, debug: false };

    function effectiveOf(spec, value) {
      const raw = getByPath(value, spec.path);
      if (spec.kind === "toggle") return raw === undefined ? TOGGLE_DEFAULTS[spec.key] : Boolean(raw);
      return raw;
    }

    /** 白名单归一：空数组与「全选」都表示「不限制」，两者等价。 */
    function normalizeIds(ids, allIds) {
      const set = new Set((Array.isArray(ids) ? ids : []).map(String));
      if (set.size === 0 || (allIds.length > 0 && set.size === allIds.length)) return null;
      return [...set].sort().join(",");
    }

    /**
     * 当前装载的配置表单与译文函数。注册组件直接就是 ConfigPage / StatusPage，
     * 由渲染器传入 slot props；form/t 经此闭包注入，保证注册项是带 hooks 的
     * 顶层组件（与官方页面把 CardController 闭包进注册项的做法一致）。
     */
    let PANEL_FORM = null;
    let PANEL_T = null;

    function ConfigPage(props) {
      const { view } = props;
      const t = props.t ?? PANEL_T;
      const form = props.form ?? PANEL_FORM;
      const [snap, setSnap] = useState(() => form.getSnapshot());
      const [drafts, setDrafts] = useState(null);
      const [errors, setErrors] = useState({});
      const [resetMarks, setResetMarks] = useState({});
      const [saving, setSaving] = useState(false);
      const [failMsg, setFailMsg] = useState(null);
      const [query, setQuery] = useState("");

      useEffect(() => form.subscribe(() => setSnap(form.getSnapshot())), [form]);

      // 首次 ready 时播种草稿；之后的快照变化由保存成功 / 外部刷新驱动。
      useEffect(() => {
        if (snap.status !== "ready") return;
        setDrafts((prev) => prev ?? draftsFrom(snap.value, snap.value?.models));
      }, [snap]);

      const value = snap.status === "ready" ? snap.value ?? {} : {};
      const models = Array.isArray(value.models) ? value.models : [];
      const draft = drafts ?? {};
      const readOnly = snap.status === "ready" && snap.writable === false;

      const dirtyFields = () => {
        if (!drafts) return [];
        return FIELDS.filter((spec) => {
          if (resetMarks[spec.key]) return true;
          if (spec.kind === "models") {
            const eff = Array.isArray(getByPath(value, spec.path)) ? getByPath(value, spec.path) : [];
            const all = draft.__allIds ?? [];
            return normalizeIds(eff, all) !== normalizeIds(draft.enabledModelIds, all);
          }
          const eff = effectiveOf(spec, value);
          const current = spec.kind === "number" ? (getByPath(value, spec.path) == null ? "" : String(getByPath(value, spec.path))) : eff;
          return String(draft[spec.key] ?? "") !== String(current ?? "");
        });
      };

      const setDraft = (key, next) => {
        setDrafts((prev) => ({ ...(prev ?? {}), [key]: next }));
        setErrors((prev) => ({ ...prev, [key]: undefined }));
      };

      const resetField = (key) => {
        const spec = FIELDS.find((item) => item.key === key);
        setResetMarks((prev) => ({ ...prev, [key]: true }));
        if (spec.kind === "models") setDraft(key, []);
        else if (spec.kind === "number") setDraft(key, "");
        else {
          const fallback = spec.kind === "toggle" ? key !== "debug" : String(getByPath(value, spec.path) ?? "");
          setDraft(key, fallback);
        }
      };

      const validate = () => {
        const next = {};
        for (const spec of FIELDS) {
          const text = String(draft[spec.key] ?? "").trim();
          if (spec.kind !== "number") continue;
          // 留空统一语义为「恢复默认」（提交时 unset），不报错。
          if (text === "") continue;
          if (!/^[+-]?\d+$/.test(text)) {
            next[spec.key] = t("invalidRange", { min: spec.min, max: spec.max });
            continue;
          }
          const parsed = Number(text);
          if (!Number.isSafeInteger(parsed) || parsed < spec.min || parsed > spec.max) {
            next[spec.key] = t("invalidRange", { min: spec.min, max: spec.max });
          }
        }
        return next;
      };

      const save = async () => {
        const found = validate();
        setErrors(found);
        if (Object.values(found).some(Boolean)) return;
        const ops = [];
        for (const spec of dirtyFields()) {
          const current = spec.kind === "number" ? (getByPath(value, spec.path) == null ? "" : String(getByPath(value, spec.path))) : effectiveOf(spec, value);
          const next = draft[spec.key];
          if (resetMarks[spec.key]) {
            ops.push({ op: "unset", path: spec.path });
            continue;
          }
          if (spec.kind === "models") {
            const all = draft.__allIds;
            const nextIds = [...next];
            // 空与「全选」都表示不限制：写 unset，让配置回到默认层。
            if (nextIds.length === 0 || nextIds.length === all.length) ops.push({ op: "unset", path: spec.path });
            else ops.push({ op: "set", path: spec.path, value: nextIds });
            continue;
          }
          if (spec.kind === "number") {
            const text = String(next ?? "").trim();
            if (text === "") {
              // 留空 = 恢复默认：只在用户层真有时才需要 unset，否则是无意义写。
              if (getByPath(snap.user, spec.path) !== undefined) ops.push({ op: "unset", path: spec.path });
              continue;
            }
            if (Number(text) !== Number(current)) ops.push({ op: "set", path: spec.path, value: Number(text) });
            continue;
          }
          if (next !== current) ops.push({ op: "set", path: spec.path, value: next });
        }
        if (ops.length === 0) return;
        setSaving(true);
        setFailMsg(null);
        try {
          const accepted = await form.mutate(ops, snap.revision);
          if (accepted) {
            setResetMarks({});
            setErrors({});
            setSnap(form.getSnapshot());
          } else {
            setFailMsg(t("saveFailed"));
          }
        } finally {
          setSaving(false);
        }
      };

      const discard = () => {
        setDrafts(draftsFrom(value, value.models));
        setErrors({});
        setResetMarks({});
        setFailMsg(null);
      };

      if (view === "summary") return h("p", { className: "cp-foot" }, t("pluginDesc"));

      if (snap.status === "loading") return h("p", { className: "cp-empty" }, t("loading"));
      if (snap.status === "unavailable") return h("p", { className: "cp-empty" }, t("unavailable"));

      const dirtyCount = dirtyFields().length;
      const disabled = readOnly || saving;
      const hidePaid = Boolean(draft.hidePaidModels);
      const whitelist = draft.enabledModelIds ?? [];
      const allowed = whitelist.length > 0 ? new Set(whitelist) : null;
      const visibleModels = query.trim()
        ? models.filter((model) => String(model.name ?? "").toLowerCase().includes(query.trim().toLowerCase()) || String(model.id).includes(query.trim()))
        : models;
      const shownCount = models.filter((model) => {
        const id = String(model.id);
        const checked = allowed ? allowed.has(id) : true;
        return checked && (!hidePaid || model.rate === 0);
      }).length;
      const pickedCount = allowed ? allowed.size : models.length;

      return h(
        "div",
        { className: "cp-wrap", style: { gap: 22 } },
        h("p", { className: "cp-group-desc", style: { margin: 0 } }, t("pluginDesc")),
        readOnly ? h("div", { className: "cp-info-banner" }, t("readOnly")) : null,
        failMsg ? h("div", { className: "cp-info-banner", style: { color: "var(--cp-danger)", borderColor: "color-mix(in srgb, var(--cp-danger) 45%, transparent)" }, role: "alert" }, failMsg) : null,

        h(
          Group,
          { title: t("groupModel"), state: `${t("shownOf", { shown: shownCount, total: models.length })}` },
          h(
            FieldRow,
            {
              t,
              spec: FIELDS[0],
              disabled,
              overridden: getByPath(snap.user, FIELDS[0].path) !== undefined,
              onReset: () => resetField("hidePaidModels"),
              error: errors.hidePaidModels,
            },
            h(Toggle, { label: t("hidePaid"), checked: hidePaid, disabled, onChange: (next) => setDraft("hidePaidModels", next) }),
          ),
          h(
            "div",
            { style: { paddingTop: 4 } },
            h(FieldRow, {
              t,
              spec: FIELDS[1],
              disabled,
              overridden: getByPath(snap.user, FIELDS[1].path) !== undefined,
              onReset: () => resetField("enabledModelIds"),
              error: errors.enabledModelIds,
            }),
            models.length === 0
              ? h("p", { className: "cp-empty" }, t("noModels"))
              : h(
                  "div",
                  { className: "cp-model-tools" },
                  h(
                    "button",
                    { type: "button", className: "cp-btn cp-btn-sm", disabled, onClick: () => setDraft("enabledModelIds", [...(draft.__allIds ?? [])]) },
                    t("whitelistAll"),
                  ),
                  h(
                    "button",
                    { type: "button", className: "cp-btn cp-btn-sm", disabled, onClick: () => setDraft("enabledModelIds", []) },
                    t("whitelistNone"),
                  ),
                  h("span", { className: "cp-model-picked" }, t("pickedOf", { picked: pickedCount, total: models.length })),
                  h("input", {
                    className: "cp-input cp-search",
                    type: "search",
                    "aria-label": t("whitelistSearch"),
                    placeholder: t("whitelistSearch"),
                    value: query,
                    disabled,
                    onChange: (event) => setQuery(event.target.value),
                  }),
                ),
            models.length === 0
              ? null
              : h(
                  "div",
                  { className: "cp-model-list" },
                  visibleModels.map((model) => {
                    const id = String(model.id);
                    const checked = allowed ? allowed.has(id) : true;
                    const shownNow = checked && (!hidePaid || model.rate === 0);
                    return h(
                      "label",
                      { key: id, className: "cp-model" },
                      h("input", {
                        type: "checkbox",
                        className: "cp-check",
                        "aria-label": `${t("whitelist")} ${model.name ?? id}`,
                        checked,
                        disabled,
                        onChange: (event) => {
                          // 空草稿 = 全部可用；从「全部」里去掉当前项，而不是从空集开始。
                          const base = draft.enabledModelIds.length > 0 ? new Set(draft.enabledModelIds) : new Set(draft.__allIds ?? []);
                          if (event.target.checked) base.add(id);
                          else base.delete(id);
                          setDraft("enabledModelIds", [...base]);
                        },
                      }),
                      h("span", { className: "cp-model-name" + (shownNow ? "" : " cp-dim") }, model.name ?? id),
                      h("span", { className: "cp-model-id" }, id),
                      h(
                        "span",
                        { className: "cp-model-tags" },
                        model.rate === 0 ? Badge({ tone: "ok", children: t("free") }) : null,
                        shownNow ? null : Badge({ tone: "warn", children: t("notShown") }),
                      ),
                    );
                  }),
                ),
          ),
        ),

        h(
          Group,
          { title: t("groupSession") },
          FIELDS.slice(2).map((spec) => {
            const overridden = getByPath(snap.user, spec.path) !== undefined;
            const error = errors[spec.key];
            // 高风险权限模式在字段下加常驻警示（区别于「错误」：不阻止保存）。
            const risky =
              spec.key === "permissionMode" && ["bypassPermissions", "unsafeBypassPermissions"].includes(String(draft[spec.key]));
            let control;
            if (spec.kind === "toggle") control = h(Toggle, { label: t(spec.label), checked: Boolean(draft[spec.key]), disabled, onChange: (next) => setDraft(spec.key, next) });
            if (spec.kind === "select") control = h(SelectInput, { t, spec, value: String(draft[spec.key]), disabled, onChange: (next) => setDraft(spec.key, next) });
            if (spec.kind === "number") control = h(NumberInput, { t, spec, value: draft[spec.key], disabled, onChange: (next) => setDraft(spec.key, next) });
            return h(
              FieldRow,
              { key: spec.key, t, spec, disabled, overridden, onReset: () => resetField(spec.key), error, warning: risky ? t("permWarn") : undefined },
              control,
            );
          }),
        ),

        h(
          "div",
          { className: "cp-savebar" },
          h("span", { className: "cp-savebar-hint" }, t("saveBarHint")),
          h("span", { className: "cp-savebar-note" }, dirtyCount > 0 ? t("unsaved", { count: dirtyCount }) : t("saved")),
          failMsg ? h("span", { className: "cp-savebar-fail" }, t("saveFailed")) : null,
          h("button", { type: "button", className: "cp-btn", disabled: disabled || dirtyCount === 0, onClick: discard }, t("discard")),
          h(
            "button",
            { type: "button", className: "cp-btn cp-btn-primary", disabled: disabled || dirtyCount === 0, onClick: () => void save() },
            saving ? t("saving") : t("save"),
          ),
        ),
      );
    }

    /* ════════════════════════════════════════════════════════════════════
     * 设置页：只读状态面板
     * ════════════════════════════════════════════════════════════════════ */

    function StatusPage(props) {
      const { t } = props;
      const [status, setStatus] = useState(null);
      const [loadError, setLoadError] = useState(null);
      const [banner, setBanner] = useState(null);
      const [busyCount, setBusyCount] = useState(0);
      const busy = busyCount > 0;
      const mounted = useRef(true);
      const requestId = useRef(0);
      const loadedRef = useRef(false);

      const refresh = useCallback(async () => {
        const id = ++requestId.current;
        setBusyCount((count) => count + 1);
        try {
          const data = await api("status");
          if (!mounted.current || id !== requestId.current) return;
          loadedRef.current = true;
          setStatus(data);
          setLoadError(null);
          setBanner(null);
        } catch (error) {
          if (!mounted.current || id !== requestId.current) return;
          const message = String(error?.message ?? error);
          setLoadError(message);
          setBanner(loadedRef.current ? t("statusFail", { message }) : null);
        } finally {
          if (mounted.current && id === requestId.current) setBusyCount((count) => count - 1);
        }
      }, [t]);

      useEffect(() => {
        refresh();
        return () => {
          mounted.current = false;
          requestId.current++;
        };
      }, [refresh]);

      if (loadError && !status) {
        return h(
          "div",
          { className: "cp-wrap" },
          h(
            "div",
            { className: "cp-info-banner", style: { justifyContent: "space-between" } },
            h("span", null, t("statusFail", { message: loadError })),
            h("button", { type: "button", className: "cp-btn cp-btn-sm", onClick: () => refresh() }, t("retry")),
          ),
        );
      }
      if (!status) return h("div", { className: "cp-wrap" }, h("p", { className: "cp-empty" }, t("readingStatus")));

      const { cli, auth, server, nativeTools, catalog, deprecations, plugin, platform, lastCall } = status;
      const cliBadge = !cli.found
        ? Badge({ tone: "danger", children: t("notFound") })
        : cli.foreign
          ? Badge({ tone: "warn", children: t("foreignPlatform", { format: cli.format }) })
          : Badge({ tone: "ok", children: t("ready") });
      const nativeText = !nativeTools.discovered
        ? nativeTools.failure
          ? t("probeFailed", { detail: nativeTools.failure })
          : t("probing")
        : nativeTools.visible.length > 0
          ? t("visibleCount", { count: nativeTools.visible.length })
          : t("allExcluded");
      const lastTone = lastCall ? LAST_CALL_TONES[lastCall.outcome] ?? "warn" : null;
      const lastLabel = lastCall ? LAST_CALL_KEYS[lastCall.outcome] ?? lastCall.outcome : null;

      return h(
        "div",
        { className: "cp-wrap" },
        h("div", { className: "cp-info-banner" }, h("span", null, t("configEntry"), "：", h("span", { style: { color: "var(--cp-accent)" } }, t("configEntryValue")))),
        banner ? h("div", { className: "cp-info-banner", style: { color: "var(--cp-danger)" }, role: "alert" }, banner) : null,

        h(
          Group,
          {
            title: t("groupStatus"),
            state: busy ? t("readingStatus") : null,
            actions: h(
              "button",
              { type: "button", className: "cp-btn cp-btn-sm", disabled: busy, onClick: () => refresh() },
              busy ? t("readingStatus") : t("refresh"),
            ),
          },
          h(
            "div",
            { className: "cp-metrics", style: { paddingTop: 12 } },
            h(
              "div",
              { className: "cp-metric" },
              h("div", { className: "cp-metric-label" }, t("metCli")),
              h("div", { className: "cp-metric-value", style: cli.found ? { color: "var(--cp-ok)" } : { color: "var(--cp-danger)" } }, cli.found ? t("ready") : t("notFound")),
            ),
            h(
              "div",
              { className: "cp-metric" },
              h("div", { className: "cp-metric-label" }, t("metAccount")),
              h("div", { className: "cp-metric-value" }, auth.present ? auth.name || t("loggedIn") : t("notLoggedIn")),
            ),
            h(
              "div",
              { className: "cp-metric" },
              h("div", { className: "cp-metric-label" }, t("metServer")),
              h("div", { className: "cp-metric-value" }, server.running ? h("span", { className: "cp-mono" }, server.url) : t("stopped")),
            ),
            h(
              "div",
              { className: "cp-metric" },
              h("div", { className: "cp-metric-label" }, t("metCatalog")),
              h("div", { className: "cp-metric-value" }, t("modelsCount", { count: catalog.configured })),
            ),
          ),
          h(Row, { label: t("stVersion"), value: `v${plugin.version} · ${platform}` }),
          h(
            Row,
            {
              label: t("stCli"),
              hint: cli.found ? t("stCliHintOk") : t("stCliHintMissing"),
              value: h("span", { className: "cp-mono cp-ellipsis", title: cli.path || "" }, cli.path || t("notFound")),
            },
            cliBadge,
          ),
          h(
            Row,
            {
              label: t("stAuth"),
              hint: auth.present
                ? t("stAuthHintLogin", { type: auth.loginType || "passport", time: formatTime(auth.updatedAt) })
                : t("stAuthHintLogout"),
              value: auth.present ? `${t("loggedIn")}${auth.name ? ` · ${auth.name}` : ""}` : t("loggedOut"),
            },
            auth.present ? Badge({ tone: "ok", children: t("valid") }) : Badge({ tone: "warn", children: t("notLoggedIn") }),
          ),
          h(Row, { label: t("stServer"), hint: server.running ? null : t("stServerHint"), value: server.running ? h("span", { className: "cp-mono" }, server.url) : t("stopped") }),
          lastCall
            ? h(
                Row,
                {
                  label: t("stLastCall"),
                  hint: `${formatTime(lastCall.at)}${lastCall.detail ? ` · ${lastCall.detail}` : ""}`,
                  value: t("callSuffix", { model: lastCall.model || "?", duration: formatDuration(t, lastCall.ms) }),
                },
                lastTone ? Badge({ tone: lastTone, children: t(lastLabel) }) : null,
              )
            : h(Row, { label: t("stLastCall"), value: t("stNoCall") }),
          h(
            Row,
            {
              label: t("stNative"),
              hint: nativeTools.autoExcluded.length > 0 ? t("stAutoExcluded", { count: nativeTools.autoExcluded.length }) : null,
              value: nativeText,
            },
            nativeTools.relayShellLeak.length > 0 ? Badge({ tone: "warn", children: t("relayLeak", { count: nativeTools.relayShellLeak.length }) }) : null,
          ),
          h(
            Row,
            {
              label: t("stCatalog"),
              hint: t("stSource", { source: t(CATALOG_SOURCES[catalog.source] ?? "catStatic") }),
              value: `${catalog.configured} / ${catalog.live}`,
            },
          ),
          h(Row, { label: t("stDeprecations"), value: deprecations.length > 0 ? t("stDepCount", { count: deprecations.length }) : t("stDepNone") }),
        ),
        h("p", { className: "cp-foot" }, t("readonly")),
      );
    }

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement("style");
        style.setAttribute("data-plugin", "dsh-catpaw");
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, "dsh-catpaw: styles");

      ctx.effect(() => ctx.locale.register(NS, DICTS), "dsh-catpaw: dictionaries");
      const t = ctx.locale.bind(NS);
      const form = ctx.configForms.get("dsh-catpaw");
      PANEL_FORM = form;
      PANEL_T = t;

      // 插件页行级配置：只在 Host 服务 dsh-catpaw 命名空间时存在（官方约定）。
      ctx.effect(
        () =>
          ctx.configForms.whileServed(["dsh-catpaw"], () =>
            ctx.slots.inject("plugins.row.config", () =>
              ctx.slots.register(
                {
                  name: "plugins.row.config",
                  key: "dsh-catpaw#dsh-catpaw",
                  locale: NS,
                },
                ConfigPage,
              ),
            ),
          ),
        "dsh-catpaw: plugin config page",
      );

      // 设置页只读状态面板。
      ctx.slots.inject("settings.section", () =>
        ctx.slots.register(
          {
            name: "settings.section",
            id: "dsh-catpaw-status",
            order: 40,
            label: () => t("statusTitle"),
            locale: NS,
          },
          StatusPage,
        ),
      );
    }

    return { inject: ["slots", "locale", "configForms"], apply };
  },
});
