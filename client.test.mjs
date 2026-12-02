// 浏览器侧用例：在 vm 里装载 client.js，用一台最小递归 React 渲染器驱动
// （每个函数组件实例独立的 hooks 上下文，效果在渲染后执行），mock 三样宿主面：
// locale、configForms（快照 + mutate 记录）、fetch（状态桥）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const clientSource = readFileSync(new URL("./client.js", import.meta.url), "utf8");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(payload) {
  return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
}

class FakeApi {
  constructor() {
    this.calls = [];
  }

  fetch = (url, options = {}) => {
    const pending = deferred();
    this.calls.push({
      path: new URL(url).pathname,
      method: options.method ?? "GET",
      settled: false,
      ...pending,
    });
    return pending.promise;
  };

  latest(method, path) {
    const call = [...this.calls].reverse().find((item) => item.method === method && item.path.endsWith(path));
    assert.ok(call, `missing ${method} ${path}`);
    return call;
  }

  resolve(call, payload) {
    assert.equal(call.settled, false, "request already settled");
    call.settled = true;
    call.resolve(jsonResponse(payload));
  }

  reject(call, error) {
    assert.equal(call.settled, false, "request already settled");
    call.settled = true;
    call.reject(error);
  }
}

function sameDeps(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => Object.is(value, right[index]))
  );
}

/**
 * 最小递归渲染器：函数组件按出现位置分配稳定实例键，各自持有 hooks 槽位与
 * 待执行效果；setState 触发整体重渲染。行为对齐 React 的核心语义（钩子顺序、
 * 效果清理、状态更新调度），足够驱动设置页这类纯展示+本地状态界面。
 */
function createRenderer(react) {
  const instances = new Map();
  let root = null;
  let tree = null;
  let counters = new Map();
  let active = null;
  let dirty = false;
  let effectDirty = false;
  let scheduled = false;

  function ctx(key) {
    if (!instances.has(key)) instances.set(key, { key, hooks: [], cursor: 0 });
    return instances.get(key);
  }

  function invoke(type, props, key) {
    const context = ctx(key);
    const previous = active;
    active = context;
    context.cursor = 0;
    try {
      return type(props);
    } finally {
      active = previous;
    }
  }

  function buildNode(node, key) {
    if (node == null || node === false || node === true) return node;
    if (typeof node === "string" || typeof node === "number") return node;
    if (Array.isArray(node)) return node.map((child, index) => buildNode(child, `${key}/${index}`));
    if (typeof node.type === "function") {
      const name = node.type.name || "anonymous";
      const occurrence = counters.get(`${key}<${name}>`) ?? 0;
      counters.set(`${key}<${name}>`, occurrence + 1);
      const instanceKey = `${key}<${name}#${occurrence}>`;
      const output = invoke(node.type, node.props, instanceKey);
      return buildNode(output, instanceKey);
    }
    return { type: node.type, props: { ...(node.props ?? {}), children: buildNode(node.props?.children, `${key}/children`) } };
  }

  function runEffects() {
    for (const context of instances.values()) {
      for (const slot of context.hooks) {
        if (!slot || slot.kind !== "effect") continue;
        if (!slot.deps || !sameDeps(slot.deps, slot.pendingDeps)) {
          slot.cleanup?.();
          slot.cleanup = slot.pendingEffect();
          slot.deps = slot.pendingDeps;
        }
      }
    }
  }

  function render() {
    counters = new Map();
    tree = buildNode(root, "$");
    runEffects();
    // 效果里触发的 setState 需要一次后续重渲染：不能被本次的收尾直接清掉。
    dirty = effectDirty;
    effectDirty = false;
    return tree;
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (dirty) render();
    });
  }

  const api = {
    setRoot(type, props) {
      root = { type, props: props ?? {} };
    },
    render,
    get tree() {
      return tree;
    },
    activeContext() {
      return active;
    },
    markDirty() {
      dirty = true;
      effectDirty = true;
      schedule();
    },
    async flush() {
      await new Promise(setImmediate);
      if (dirty) render();
      await new Promise(setImmediate);
      if (dirty) render();
    },
    unmount() {
      for (const context of instances.values()) {
        for (const slot of context.hooks) slot.cleanup?.();
      }
      dirty = false;
    },
  };

  return api;
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (!node || typeof node !== "object") return;
  visit(node);
  walk(node.props?.children, visit);
}

function findAll(node, predicate) {
  const found = [];
  walk(node, (item) => {
    if (predicate(item)) found.push(item);
  });
  return found;
}

function nodeText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  return nodeText(node.props?.children);
}

function treeText(node) {
  return nodeText(node);
}

function treeFindAll(node, predicate) {
  return findAll(node, predicate);
}

function setByPath(obj, path, value) {
  const copy = { ...obj };
  let current = copy;
  for (let index = 0; index < path.length - 1; index += 1) {
    current[path[index]] = { ...(current[path[index]] ?? {}) };
    current = current[path[index]];
  }
  current[path[path.length - 1]] = value;
  return copy;
}

function unsetByPath(obj, path) {
  const copy = { ...obj };
  let current = copy;
  for (let index = 0; index < path.length - 1; index += 1) {
    current[path[index]] = { ...(current[path[index]] ?? {}) };
    current = current[path[index]];
  }
  delete current[path[path.length - 1]];
  return copy;
}

function createFakeForm(snapshot) {
  const state = { current: snapshot, writes: [], listeners: new Set() };
  return {
    writes: state.writes,
    getSnapshot: () => state.current,
    subscribe(listener) {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
    async mutate(ops, expectedRevision) {
      // 经 JSON 往返，避免 vm realm 对象在宿主机 deepEqual 下因原型不同报错。
      state.writes.push(JSON.parse(JSON.stringify({ ops, expectedRevision })));
      let value = state.current.value;
      for (const op of ops) {
        value = op.op === "set" ? setByPath(value, op.path, op.value) : unsetByPath(value, op.path);
      }
      state.current = { ...state.current, value, revision: state.current.revision + 1 };
      for (const listener of state.listeners) listener();
      return true;
    },
  };
}

function defaultSnapshot(overrides = {}) {
  return {
    status: "ready",
    value: {
      hidePaidModels: true,
      enabledModelIds: [],
      conversationContinuity: true,
      warmup: true,
      debug: false,
      systemPrompt: "transcript",
      permissionMode: "dontAsk",
      thinking: { budgetTokens: 8192 },
      maxPromptChars: 120000,
      toolResultChars: 4000,
      messageChars: 20000,
      models: [
        { id: "107", name: "LongCat-2.5", rate: 0 },
        { id: "89", name: "DeepSeek-V4", rate: 1.5 },
      ],
    },
    base: {},
    user: {},
    revision: 7,
    writable: true,
    ...overrides,
  };
}

function loadPlugin({ api = new FakeApi(), form } = {}) {
  let definition;
  const context = {
    window: {
      __ModuleLoader__: {
        load(value) {
          definition = value;
        },
      },
    },
    document: {
      baseURI: "https://host.test/settings/",
      createElement: () => ({ setAttribute() {}, remove() {} }),
      head: { appendChild() {} },
    },
    URL,
    AbortController,
    fetch: api.fetch,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(clientSource, context, { filename: "client.js" });

  const registrations = [];
  // 宿主 t(key, params) 会查字典再替换占位符；测试只镜像带参键的模板。
  const TEMPLATES = {
    callSuffix: "{model} · {duration}",
    unsaved: "{count} 项未保存",
    durMs: "{ms} ms",
    durS: "{s} s",
    durM: "{m} 分 {s} 秒",
    modelsCount: "{count} 个",
    stAuthHintLogin: "{type} · 更新于 {time}",
    stAutoExcluded: "桥自动补排 {count} 个",
    stDepCount: "{count} 条（见加载日志）",
    stSource: "来源：{source}",
    foreignPlatform: "平台不匹配（{format}）",
    visibleCount: "可见 {count} 个",
    probeFailed: "探测失败：{detail}",
    relayLeak: "中继 shell {count}",
    invalidRange: "需填 {min}..{max} 的整数；留空表示使用默认值",
    shownOf: "展示 {shown}/{total}",
    pickedOf: "{picked}/{total} 已选",
  };
  const t = (key, params) =>
    String(TEMPLATES[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => (params && params[name] !== undefined ? String(params[name]) : `{${name}}`));

  // 先造渲染器外壳，再把 hooks 实现交给它注入的上下文。
  let renderer;
  const react = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children } };
    },
  };
  renderer = createRenderer(react);
  const baseUseState = (initial) => {
    const context = renderer.activeContext();
    const index = context.cursor++;
    if (!context.hooks[index]) context.hooks[index] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
    const slot = context.hooks[index];
    return [
      slot.value,
      (update) => {
        const next = typeof update === "function" ? update(slot.value) : update;
        if (!Object.is(next, slot.value)) {
          slot.value = next;
          renderer.markDirty();
        }
      },
    ];
  };
  react.useState = baseUseState;
  react.useRef = (initial) => {
    const context = renderer.activeContext();
    const index = context.cursor++;
    if (!context.hooks[index]) context.hooks[index] = { kind: "ref", current: initial };
    return context.hooks[index];
  };
  react.useCallback = (fn) => {
    const context = renderer.activeContext();
    const index = context.cursor++;
    if (!context.hooks[index]) context.hooks[index] = { kind: "callback", value: fn };
    return context.hooks[index].value;
  };
  react.useEffect = (effect, deps) => {
    const context = renderer.activeContext();
    const index = context.cursor++;
    const slot = context.hooks[index] ?? { kind: "effect", cleanup: null };
    context.hooks[index] = slot;
    slot.kind = "effect";
    slot.pendingEffect = effect;
    slot.pendingDeps = deps;
  };

  const plugin = definition.factory(() => react);
  plugin.apply({
    effect(runner) {
      return runner();
    },
    locale: { register() {}, bind: () => t },
    configForms: {
      get: () => form,
      whileServed: (_names, register) => register(new Set(_names)),
    },
    slots: {
      inject(_name, register) {
        register();
      },
      register(options, component) {
        registrations.push({ options, component });
      },
    },
  });
  return { api, form, renderer, plugin, registrations, t };
}

function configEntry(registrations) {
  const entry = registrations.find((item) => item.options.name === "plugins.row.config");
  assert.ok(entry, "missing plugins.row.config registration");
  return entry;
}

function statusEntry(registrations) {
  const entry = registrations.find((item) => item.options.name === "settings.section");
  assert.ok(entry, "missing settings.section registration");
  return entry;
}

async function mountConfig(form) {
  const harness = loadPlugin({ form });
  const entry = configEntry(harness.registrations);
  harness.renderer.setRoot(entry.component, { t: harness.t, view: "page" });
  harness.renderer.render();
  await harness.renderer.flush();
  return { ...harness, entry };
}

async function mountStatus(api) {
  const harness = loadPlugin({ form: createFakeForm(defaultSnapshot()), api });
  const entry = statusEntry(harness.registrations);
  harness.renderer.setRoot(entry.component, { t: harness.t });
  harness.renderer.render();
  api.resolve(api.latest("GET", "/status"), makeStatus());
  await harness.renderer.flush();
  return { ...harness, entry };
}

function makeStatus() {
  return {
    ok: true,
    plugin: { name: "dsh-catpaw", version: "0.0.0-test" },
    platform: "win32",
    cli: { path: "C:\\CatPaw\\catpaw-cli.exe", found: true, format: "PE (Windows)", foreign: false },
    auth: { present: true, name: "测试账号", loginType: "passport", updatedAt: 1767225600000 },
    server: { running: true, url: "http://127.0.0.1:54321" },
    lastCall: { at: 1767225600000, model: "107", ms: 12345, outcome: "tool-calls", detail: "" },
    nativeTools: { discovered: true, visible: [], autoExcluded: ["powershell"], relayShellLeak: [], failure: null },
    catalog: { configured: 2, live: 2, source: "live" },
    deprecations: [],
  };
}

test("注册契约：插件页行级配置 + 设置页状态，均按官方 slot 注册", () => {
  const { plugin, registrations } = loadPlugin({ form: createFakeForm(defaultSnapshot()) });
  // plugin 对象来自 vm realm，跨 realm 数组逐项断言。
  assert.deepEqual([...plugin.inject].sort(), ["configForms", "locale", "slots"].sort());

  const cfg = configEntry(registrations);
  assert.equal(cfg.options.key, "dsh-catpaw#dsh-catpaw");
  assert.equal(cfg.options.locale, "settings.catpaw");

  const status = statusEntry(registrations);
  assert.equal(status.options.id, "dsh-catpaw-status");
  assert.equal(typeof status.component, "function");
});

test("插件页首屏：分组渲染、覆盖标记与保存栏就位", async () => {
  const snapshot = defaultSnapshot();
  snapshot.user = { thinking: { budgetTokens: 4096 }, hidePaidModels: true };
  const form = createFakeForm(snapshot);
  const { renderer } = await mountConfig(form);
  const text = treeText(renderer.tree);
  for (const key of ["groupModel", "groupSession", "hidePaid", "whitelist", "continuity", "permissionMode", "thinkingBudget", "save", "discard"]) {
    assert.ok(text.includes(key), `缺少字段: ${key}`);
  }
  assert.equal(findAll(renderer.tree, (node) => node.props?.className === "cp-chip").length, 2, "两个用户覆盖字段应有 chip");
  const save = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "save")[0];
  assert.equal(save.props.disabled, true, "无脏字段时保存应禁用");
  renderer.unmount();
});

test("暂存 → 保存：只提交变化的路径操作并携带 revision", async () => {
  const form = createFakeForm(defaultSnapshot());
  const { renderer } = await mountConfig(form);
  const toggle = findAll(renderer.tree, (node) => node.type === "button" && node.props.role === "switch" && node.props["aria-label"] === "hidePaid")[0];
  toggle.props.onClick();
  await renderer.flush();

  const save = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "save")[0];
  assert.equal(save.props.disabled, false, "有脏字段时保存应可用");
  await save.props.onClick();
  await renderer.flush();

  assert.equal(form.writes.length, 1);
  assert.deepEqual(form.writes[0].ops, [{ op: "set", path: ["hidePaidModels"], value: false }]);
  assert.equal(form.writes[0].expectedRevision, 7);
  assert.ok(treeText(renderer.tree).includes("saved"), "保存后应回到已保存态");
  renderer.unmount();
});

test("字段级校验：非法数字阻止保存并在字段下报错", async () => {
  const form = createFakeForm(defaultSnapshot());
  const { renderer } = await mountConfig(form);
  const input = findAll(renderer.tree, (node) => node.type === "input" && node.props["aria-label"] === "maxPromptChars")[0];
  input.props.onChange({ target: { value: "abc" } });
  await renderer.flush();

  const save = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "save")[0];
  await save.props.onClick();
  await renderer.flush();

  assert.equal(form.writes.length, 0, "非法值不得提交");
  const errors = findAll(renderer.tree, (node) => node.props?.className === "cp-field-error");
  assert.equal(errors.length, 1);
  assert.equal(nodeText(errors[0]), "需填 120000..2000000 的整数；留空表示使用默认值");
  renderer.unmount();
});

test("恢复默认：生成 unset 操作并清除覆盖标记", async () => {
  const snapshot = defaultSnapshot();
  snapshot.user = { thinking: { budgetTokens: 4096 } };
  const form = createFakeForm(snapshot);
  const { renderer } = await mountConfig(form);

  const reset = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "reset")[0];
  assert.ok(reset, "被覆盖字段应有恢复默认入口");
  reset.props.onClick();
  await renderer.flush();

  const save = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "save")[0];
  await save.props.onClick();
  await renderer.flush();

  assert.ok(
    form.writes.some((write) => write.ops.some((op) => op.op === "unset" && op.path.join(".") === "thinking.budgetTokens")),
    "恢复默认应提交 unset",
  );
  renderer.unmount();
});

test("清空数字 = 恢复默认：用户层有该键时提交 unset", async () => {
  const snapshot = defaultSnapshot();
  snapshot.user = { maxPromptChars: 150000 };
  const form = createFakeForm(snapshot);
  const { renderer } = await mountConfig(form);

  const input = findAll(renderer.tree, (node) => node.type === "input" && node.props["aria-label"] === "maxPromptChars")[0];
  input.props.onChange({ target: { value: "" } });
  await renderer.flush();

  const save = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "save")[0];
  assert.equal(save.props.disabled, false, "清空后应可保存");
  await save.props.onClick();
  await renderer.flush();

  assert.ok(
    form.writes.some((write) => write.ops.some((op) => op.op === "unset" && op.path.join(".") === "maxPromptChars")),
    "清空应提交 unset",
  );
  renderer.unmount();
});

test("权限模式风险提示：选中跳过检查的模式时字段下出现警示", async () => {
  const form = createFakeForm(defaultSnapshot());
  const { renderer } = await mountConfig(form);
  const select = findAll(renderer.tree, (node) => node.type === "select" && node.props["aria-label"] === "permissionMode")[0];

  assert.equal(findAll(renderer.tree, (node) => node.props?.className === "cp-field-warn").length, 0, "默认 dontAsk 不应有警示");
  select.props.onChange({ target: { value: "bypassPermissions" } });
  await renderer.flush();

  const warns = findAll(renderer.tree, (node) => node.props?.className === "cp-field-warn");
  assert.equal(warns.length, 1);
  assert.match(nodeText(warns[0]), /permWarn/);
  renderer.unmount();
});

test("白名单工具条：全选/不限制即时归一，组头显示展示计数", async () => {
  const form = createFakeForm(defaultSnapshot());
  const { renderer } = await mountConfig(form);
  // 默认隐藏付费模型：免费的 LongCat 展示，付费的 DeepSeek 隐藏。
  assert.match(treeText(renderer.tree), /展示 1\/2/);

  // 取消「隐藏付费模型」后两个都展示。
  const hidePaidToggle = findAll(renderer.tree, (node) => node.type === "button" && node.props.role === "switch" && node.props["aria-label"] === "hidePaid")[0];
  hidePaidToggle.props.onClick();
  await renderer.flush();
  assert.match(treeText(renderer.tree), /展示 2\/2/);
  assert.match(treeText(renderer.tree), /2\/2 已选/);

  const none = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "whitelistNone")[0];
  none.props.onClick();
  await renderer.flush();
  const all = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "whitelistAll")[0];
  all.props.onClick();
  await renderer.flush();
  const boxesAfter = findAll(renderer.tree, (node) => node.type === "input" && node.props.type === "checkbox");
  assert.equal(boxesAfter.every((box) => box.props.checked === true), true, "全选后应全部勾选");

  // 显式去掉一个模型 → 展示计数随之变化。
  boxesAfter[1].props.onChange({ target: { checked: false } });
  await renderer.flush();
  assert.match(treeText(renderer.tree), /展示 1\/2/);
  assert.match(treeText(renderer.tree), /1\/2 已选/);
  renderer.unmount();
});

test("模型白名单：勾选子集提交 set；回到不限制提交 unset", async () => {
  const form = createFakeForm(defaultSnapshot());
  const { renderer } = await mountConfig(form);
  const boxes = findAll(renderer.tree, (node) => node.type === "input" && node.props.type === "checkbox");
  assert.equal(boxes.length, 2);

  boxes[1].props.onChange({ target: { checked: false } });
  await renderer.flush();
  let save = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "save")[0];
  assert.equal(save.props.disabled, false);
  await save.props.onClick();
  await renderer.flush();
  assert.deepEqual(form.writes[0].ops, [{ op: "set", path: ["enabledModelIds"], value: ["107"] }]);

  // 再取消 107：从「显式白名单」回到「不限制」是一次真实变更，应提交 unset。
  const fresh = findAll(renderer.tree, (node) => node.type === "input" && node.props.type === "checkbox");
  fresh[0].props.onChange({ target: { checked: false } });
  await renderer.flush();
  save = findAll(renderer.tree, (node) => node.type === "button" && nodeText(node) === "save")[0];
  assert.equal(save.props.disabled, false, "回到不限制也应可保存");
  await save.props.onClick();
  await renderer.flush();
  assert.deepEqual(form.writes.at(-1).ops, [{ op: "unset", path: ["enabledModelIds"] }]);
  renderer.unmount();
});

test("设置页状态：只读面板渲染指标与诊断；失败可重试", async () => {
  const api = new FakeApi();
  const harness = loadPlugin({ form: createFakeForm(defaultSnapshot()), api });
  const entry = statusEntry(harness.registrations);
  harness.renderer.setRoot(entry.component, { t: harness.t });
  harness.renderer.render();
  api.reject(api.latest("GET", "/status"), new Error("boom"));
  await harness.renderer.flush();
  assert.match(treeText(harness.renderer.tree), /statusFail/);

  const retry = findAll(harness.renderer.tree, (node) => node.type === "button" && nodeText(node) === "retry")[0];
  retry.props.onClick();
  api.resolve(api.latest("GET", "/status"), makeStatus());
  await harness.renderer.flush();

  const text = treeText(harness.renderer.tree);
  for (const key of ["metCli", "metAccount", "metServer", "metCatalog", "stLastCall", "stNative", "readonly"]) {
    assert.ok(text.includes(key), `缺少状态区块: ${key}`);
  }
  assert.match(text, /107 · .*12\.3 s/);
  harness.renderer.unmount();
});
