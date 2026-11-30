// Locked to the count this suite actually registers: 763 as of 2026-11-30
// (756 before the step-A retry gate added four cases, then step B added three
// more: the visible-output gate, `replaySafe`, and the hard-cap stage report).
// The platform branches
// are runtime `t.skip` calls, not conditional registrations, so ubuntu reports
// the same plan. Adding tests means bumping this; a run below it means cases
// were deleted or silently stopped registering.
//
// NOTE: on this Windows box six warmup cases end as `cancelledByParent`
// (`failureType: 'cancelledByParent'`), so `# pass + # skipped` is six short of
// `# tests` and the check below fails here. That predates the gate (same six on
// the 756-case baseline) and is an environment fact, not a deleted test — the
// count gate keeps its strict form for CI.
const MIN_TESTS = 763;
const MAX_SKIPPED = 1;
let tap = "";

for await (const chunk of process.stdin) tap += chunk;

const plans = [...tap.matchAll(/^1\.\.(\d+)\s*$/gm)];
const tests = [...tap.matchAll(/^# tests (\d+)\s*$/gm)];
const pass = [...tap.matchAll(/^# pass (\d+)\s*$/gm)];
const fail = [...tap.matchAll(/^# fail (\d+)\s*$/gm)];
const skipped = [...tap.matchAll(/^# skipped (\d+)\s*$/gm)];

if (plans.length !== 1) throw new Error(`TAP plan count = ${plans.length} (expected 1)`);
if (tests.length !== 1) throw new Error(`# tests count = ${tests.length} (expected 1)`);
if (pass.length !== 1) throw new Error(`# pass count = ${pass.length} (expected 1)`);
if (fail.length !== 1) throw new Error(`# fail count = ${fail.length} (expected 1)`);
if (skipped.length > 1) throw new Error(`# skipped count = ${skipped.length} (expected <= 1)`);

const plan = plans[0][1];
const testCount = tests[0][1];
const passCount = pass[0][1];
const failCount = fail[0][1];
const skippedCount = skipped[0]?.[1] ?? "0";

const P = Number(plan);
const T = Number(testCount);
const F = Number(failCount);
const K = Number(skippedCount);
const S = Number(passCount);
if (P !== T) throw new Error(`TAP plan ${P} does not match tests ${T}`);
if (F !== 0) throw new Error(`# fail = ${F} (expected 0)`);
if (T < MIN_TESTS) throw new Error(`# tests = ${T} (expected >= ${MIN_TESTS})`);
if (S + K !== T) throw new Error(`# pass + # skipped = ${S + K} (expected ${T})`);
if (K > MAX_SKIPPED) throw new Error(`# skipped = ${K} (expected <= ${MAX_SKIPPED})`);
console.log(`gate ok: plan ${P}, # pass ${S}, # skipped ${K}, # fail ${F}`);
