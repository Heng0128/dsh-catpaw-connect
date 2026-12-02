/**
 * readSettings 缓存改前/改后实测。
 */
import { readSettings, clearSettingsCache } from '../lib/config.mjs';

const CONFIG = {
  cliPath: '',
  authPath: 'C:/Users/snowb/.meituan-catpaw/auth.json',
  gateway: 'https://api.longcat.chat/openai/v1',
  baseURL: 'https://ai.catpaw.meituan.com',
};

function bench(label, makeConfig, n = 5000) {
  // 预热
  for (let i = 0; i < 200; i += 1) readSettings(makeConfig());
  const t0 = performance.now();
  let sink = 0;
  for (let i = 0; i < n; i += 1) {
    const s = readSettings(makeConfig());
    sink += s.cliPath.length + s.models.length;
  }
  const ms = performance.now() - t0;
  console.log(`${label.padEnd(34)} ${(ms / n * 1000).toFixed(1)} µs/次   (${n} 次 ${ms.toFixed(1)}ms)  sink=${sink % 7}`);
}

console.log('== 每次新 config 对象（缓存不命中，等于改前）==');
bench('fresh object', () => ({ ...CONFIG }));

console.log('\n== 同一 config 对象复用（真实插件路径：每轮 3 次调用）==');
clearSettingsCache();
const shared = { ...CONFIG };
bench('same object（命中缓存）', () => shared);

console.log('\n== 失效后 ==');
clearSettingsCache();
bench('after clearSettingsCache', () => shared);
