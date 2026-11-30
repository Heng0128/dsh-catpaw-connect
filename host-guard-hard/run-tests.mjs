// host-guard-hard — 沙箱测试跑器（BRIEF §5 配方：单进程内 node:test run()，不 spawn、不管道 stdio）。
// 用法（DSH Windows 沙箱，pwsh）：
//   Start-Process -FilePath node -ArgumentList "host-guard-hard\run-tests.mjs" -RedirectStandardOutput o.txt -RedirectStandardError e.txt -NoNewWindow -Wait
// TAP 打到本进程 stdout（由 Start-Process 重定向到文件，不违反配方）；结尾一行 [runner] 汇总。
// exit code：0 = 全过；1 = 有用例失败 / 零用例；2 = core.mjs/core.test.mjs 导入失败（并行批次未就位）。

(async () => {
  let suite;
  try {
    suite = (await import('./core.test.mjs')).default;
  } catch (err) {
    console.log(`[runner] import core.test.mjs 失败（core.mjs 可能尚未就位）：${err && err.message ? err.message : String(err)}`);
    console.log('[runner] exit-code=2');
    process.exitCode = 2;
    return;
  }

  const { run } = await import('node:test');
  const runner = run(); // 跑本进程已注册的用例（core.test.mjs 导入时注册的），TAP → stdout
  // node:test 的 run() 返回 TestsStream（Readable），没有 counts 属性；结果靠事件累加。
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let pending = 0;
  runner.on('test:pass', () => { passed += 1; });
  runner.on('test:fail', () => { failed += 1; });
  runner.on('test:skip', () => { skipped += 1; });
  runner.on('test:todo', () => { pending += 1; });
  await new Promise((resolve, reject) => {
    runner.on('end', resolve);
    runner.on('error', reject);
  });
  const total = passed + failed + skipped + pending;
  const exit = failed > 0 || total === 0 ? 1 : 0;
  console.log(`[runner] tests=${total} pass=${passed} fail=${failed} skip=${skipped} pending=${pending}（suite=${suite ? 'loaded' : 'n/a'}）`);
  console.log(`[runner] exit-code=${exit}`);
  process.exitCode = exit;
})();
