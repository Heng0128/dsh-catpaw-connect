/**
 * 用「真·宿主 schemastery」验证设置页 Config schema：结构、默认值、覆盖、
 * volatile 投影集合。裸跑解析不到 `@deepseek-ai/schemastery`（它是
 * peerDependency，只在 DSH 的模块上下文里存在），所以先把宿主包从 app.asar
 * 提取到本地再注入：
 *
 *   python scripts/probe-host-packages.py '@deepseek-ai/schemastery' '@deepseek-ai/cosmokit'
 *   node scripts/probe-settings-schema.mjs
 *
 * 只读探针；提取产物在 .probe-tmp/host/ 下，可随时删除后重跑上面的命令重建。
 */
import { pathToFileURL } from 'node:url';
const z = (await import(pathToFileURL('C:/Users/snowb/Desktop/work/dsh-catpaw-main/.probe-tmp/host/node_modules/@deepseek-ai/schemastery/lib/index.mjs').href)).default;
const { buildConfigSchema, hasSettingsSchema } = await import('../lib/settings-schema.mjs');
const schema = buildConfigSchema(z);

console.log('本地裸跑能否解析宿主模块(应为 false，这里手动注入):', hasSettingsSchema);
const keys = Object.keys(schema.dict ?? {}).sort();
const required = [
  'hidePaidModels', 'enabledModelIds', 'excludeNativeTools', 'exposedNativeTools',
  'conversationContinuity', 'conversationIndexPath', 'directory', 'warmup',
  'thinking', 'retry', 'timeout', 'maxPromptChars', 'toolResultChars', 'messageChars',
  'systemPrompt', 'permissionMode', 'visibility', 'debug',
  'cliPath', 'authPath', 'baseURL', 'gateway', 'toolNameAliases',
];
console.log('顶层字段数:', keys.length, '| 缺失:', required.filter((k) => !keys.includes(k)).join(',') || '无');

// volatile 标记统计（设置页投影的依据）
const vol = [];
(function walk(node, path) {
  // schemastery 的节点既是函数也是对象（可调用解析），不能按 typeof 过滤
  if (!node) return;
  if (node.meta?.volatile) vol.push(path);
  for (const [k, child] of Object.entries(node.dict ?? {})) walk(child, path ? `${path}.${k}` : k);
})(schema, '');
console.log('volatile 节点数:', vol.length);
console.log('  含 conversationContinuity / thinking.budgetTokens / timeout.byteIdleMs:',
  ['conversationContinuity', 'thinking.budgetTokens', 'timeout.byteIdleMs'].every((p) => vol.includes(p)));

// 默认值与覆盖解析
const d = schema({});
const get = (v) => (v && typeof v.get === 'function' ? v.get() : v);
console.log('\n默认值: continuity=%s hidePaid=%s budgetTokens=%s byteIdleMs=%s hardCapMs=%s systemPrompt=%s progress=%s excludeNativeTools=%s',
  get(d.conversationContinuity), get(d.hidePaidModels), get(d.thinking?.budgetTokens),
  get(d.timeout?.byteIdleMs), get(d.timeout?.hardCapMs), get(d.systemPrompt),
  get(d.visibility?.progressIntervalMs), JSON.stringify(get(d.excludeNativeTools)));
const o = schema({ conversationContinuity: false, thinking: { budgetTokens: 2048 }, excludeNativeTools: ['bash'] });
console.log('覆盖值: continuity=%s budgetTokens=%s excludeNativeTools=%s',
  get(o.conversationContinuity), get(o.thinking?.budgetTokens), JSON.stringify(get(o.excludeNativeTools)));

// 模拟设置服务的投影：只挑 volatile 叶子
const projected = vol.map((p) => p.replace(/\./g, '.')).length;
console.log('\n可被设置页投影的字段数:', projected);
