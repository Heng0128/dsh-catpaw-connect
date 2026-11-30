# Merge note — `dsh-repeat-tool-reminder` hard guard

Drop-in upgrade of the host's built-in `@deepseek-ai/dsh-repeat-tool-reminder`
from **advisory-only** to a **dual-chain hard guard**:

1. **Exact-repeat hard dedup** — the agent's N-th consecutive call of the same
   tool with identical arguments (N = `hard.threshold`, default `3`) is denied
   *before dispatch* (tool body never runs); the model reads a structured
   denial plus the first-result summary.
2. **Drift-streak hard block** — after `hard.driftStreak` (default `3`)
   consecutive *genuine* failures of the same tool (arguments may differ), the
   next call is denied; the denial text carries the tool's most-recent
   successful arguments JSON (copy-verbatim rescue, fixes path-typo drift).
3. The original **advisory reminder layer is preserved** (thresholds `3/5/8`,
   GENTLE→detailed wording, `MessageSourceMap`), but a result already denied by
   the guard no longer re-injects an advisory reminder (no double noise).
4. Config is **fail-loud**, in the package's existing style.

This file is the DSH-maintainer's merge/build/config/verification reference.
The implementation lives under `repeat-tool-reminder/src/` next to this file
and drops into the source tree at **`packages/guard/repeat-tool-reminder`**
(the `repository.directory` declared in the package's `package.json`).

---

## 1. What lands in the source tree

Target: `packages/guard/repeat-tool-reminder` in the `deepseek-harness`
monorepo.

| Action | File | Notes |
| --- | --- | --- |
| **Add** | `src/chains.ts` | Pure-logic twin of `host-guard-hard/core.mjs`: the dual-chain state machine (`RepeatGuardState`) + `validateHardConfig`. **No host imports** — only the public types in this file. |
| **Replace** | `src/index.ts` | The Cordis glue. Keeps every advisory behavior of the old file verbatim and adds the hard layer (pre-execute advance, monotonic `ctx.tools.guard`, post-execute `settleResult` + advisory gating, `agent/pre-step` reset, `hard` config block). |
| **No change** | `package.json` | **No new dependencies.** Every import in the new `index.ts`/`chains.ts` is already satisfied by the existing `dependencies` (`@deepseek-ai/schemastery`), `peerDependencies` (`dsh-agent`, `dsh-tools`, `cordis`), and `devDependencies` (`dsh-llm`, `dsh-session`). `PreToolDecision` / `ToolGuardDenial` / `ToolExecution` / `PostToolDecision` all come from the already-present `@deepseek-ai/dsh-tools`. |
| **No change** | `locale/*.json`, `README`, Agent Note | Add a `hard` section to the README/Agent Note to match (out of code scope). |

The two source files reference each other with the host's relative-import style
(`import { … } from './chains.ts'`), matching how `dsh-tools` imports its own
`./contracts.ts` / `./error-codes.ts`.

### Dependency audit (all already present)

- `@deepseek-ai/cordis` → `Context`, `ctx.on`, `ctx.effect` (peer, `~4.1.0`)
- `@deepseek-ai/schemastery` → `z` (dep, `~3.19.0`)
- `@deepseek-ai/dsh-agent` → `Agent`, `PreStepDecision` (peer)
- `@deepseek-ai/dsh-llm` → `createUserMessage`, `ContextFormed`, `MessageSource`, `MessageSourceMap` augmentation (dev)
- `@deepseek-ai/dsh-session` → `UserMessage` (dev)
- `@deepseek-ai/dsh-tools` → `PreToolDecision`, `PostToolDecision`, `ToolExecution`, `ToolGuardDenial`, and the `Context.tools` augmentation (peer)

Nothing new to install.

---

## 2. Build / test (generic monorepo steps)

Run from the `deepseek-harness` repo root, using its workspace tooling
(`pnpm` in the current checkout). Adjust script names to whatever the repo
actually wires; the shapes below are the conventional ones for this package
(`"type": "module"`, `main: lib/index.js`, `types: lib/types/index.d.ts`).

```bash
pnpm install
# typecheck the package (catches any contract drift against dsh-tools/cordis)
pnpm --filter @deepseek-ai/dsh-repeat-tool-reminder exec tsc --noEmit
# build the published artifacts (lib/index.js + lib/types/**)
pnpm --filter @deepseek-ai/dsh-repeat-tool-reminder build
# run the package's own tests (it has dsh-tool-testkit / dsh-agent-loop-testkit
# as devDeps — port the pure-logic suite over, see §6)
pnpm --filter @deepseek-ai/dsh-repeat-tool-reminder test
```

If the repo's root orchestrates builds/tests differently (e.g. a `build` /
`test` / `check` root script or a turbo/nx task graph), use those and scope to
`@deepseek-ai/dsh-repeat-tool-reminder`. The key guarantees to keep:

- `tsc --noEmit` must pass — this is where the TS twin is checked against the
  real `dsh-tools` / `cordis` contracts (`ToolGuardDenial`, `PreToolDecision`,
  `ctx.effect`, `ctx.tools.guard`).
- Build output must still be `lib/index.js` (CommonJS/ESModule per the package's
  existing `"type"`/toolchain) with `lib/types/index.d.ts` re-exporting the
  `Config` (now including the `hard` block) and `name`.

---

## 3. Config reference

Full config is the existing advisory keys **plus** an optional `hard` block.
Whole-block omitted ⇒ every default; any subset ⇒ each absent key uses its own
default.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `hard.enabled` | boolean | `true` | `false` disables the pre-dispatch denial layer entirely (no guard registered, no pre-execute advance) — degrades to the legacy advisory-only behavior. |
| `hard.threshold` | integer ≥ 2 | `3` | 1-based ordinal of the consecutive identical-argument call that is denied (`TOOL_REPEAT_DENIED`). |
| `hard.driftStreak` | integer ≥ 2 | `3` | Number of consecutive *genuine* failures of one tool after which the next call is denied (`TOOL_DRIFT_DENIED`). |

Existing keys (unchanged): `thresholds` (`[3,5,8]`), `include` / `exclude`
(`*`-wildcard tool-name predicates), `argumentsPreviewChars` (`500`).

**Fail-loud** (thrown at plugin load, prefixed `repeat-tool-reminder: …`):
`hard.enabled` not a boolean; `hard.threshold` or `hard.driftStreak` not an
integer or `< 2`. Same posture as the existing `thresholds` /
`argumentsPreviewChars` checks.

### Denial error identities (structured, on the failed result)

| Code | `info.name` | When |
| --- | --- | --- |
| `TOOL_REPEAT_DENIED` | `RepeatToolGuard` | exact-chain count reached `hard.threshold` |
| `TOOL_DRIFT_DENIED` | `RepeatToolGuard` | tool drift streak reached `hard.driftStreak` |

Exact denial wins over drift when both would fire. The model-facing reason is
the verbatim English template from `BRIEF.md §4` (with the first-result /
last-successful-args parentheticals omitted when unavailable). Two literal
details the templates bake in (tests match by prefix, per §4):

- The ordinal renders as **`${count}-th`**, i.e. `the 3-th consecutive call`
  at threshold 3 — a deliberate verbatim-template artifact, not an English
  ordinal. Do not "fix" it to `3rd` without updating `core.mjs`, `chains.ts`,
  and the test suite together.
- The drift rescue quotes the **raw deep-key-sorted canonical JSON** of the
  most-recent successful arguments — head-truncated to 400 characters, **no
  outer quotes** (per the §0 ruling, which falsified the earlier
  double-encoding wording via smoke): the model sees exactly the shape it can
  copy verbatim into a marker-block argument (`{"q":"old"}`, NOT the
  quoted/escaped `"{\"q\":\"old\"}"`). If the call had no arguments there is
  no JSON to quote and the rescue sentence is omitted. A rescue truncated at 400 characters gains a single `…` (U+2026) marker so the model can tell a complete argument from a head-only one (D1 ruling; a silent cut would invite copying a broken object) — `core.mjs` and `chains.ts` behave identically and the test suite pins the marker.

**Behavior notes (deliberate semantics, review before merging):**

- **Approval ordering**: guards are evaluated *after* the `ask` (approval)
  decision resolves, so a call the user just approved can still be denied by
  the guard; the next call of that tool asks again. This is the intended
  safety-layer precedence (approval authorizes *execution*; the guard
  enforces loop-breaking), not a bug — but deployments with approval-heavy
  workflows should know a denied call does not "consume" the approval.
- **User interjection reset**: only `message.source.kind === 'user'` resets
  both chains (the legacy `agent/pre-step` check, kept verbatim). The
  package's own injected advisory reminders are `role: user` but
  `source.kind === 'repeat-tool-reminder'`, so they never reset the chains
  they just built — do not "simplify" this to a role-based check.
- **Sub-agents**: each `Agent` object owns independent chain state; a
  sub-agent looping does not trip (and is not tripped by) its parent's
  count.
- **Nested PTC calls** (`exec.parent` set, `run_code` inner dispatches)
  pass through the same guard; the denial wording ("N-th consecutive call")
  stays accurate because the chain is per-agent, in call order.

---

## 4. Rollback

Rollback is a **file restoration**, not a migration:

1. Restore the previous `src/index.ts` (the advisory-only file; keep a copy
   before merging).
2. Delete `src/chains.ts` (it is referenced only by the new `index.ts`).
3. Rebuild. No config migration: `hard` is an optional block, so a config that
   set it simply stops being read; users on the old binary see advisory-only.

Because the hard layer is **on by default**, a deploy that ships it changes
behavior for every existing profile that hadn't configured the plugin: loops
that used to produce a soft reminder now also get a hard pre-dispatch denial.
That is the intended product change; to keep an environment advisory-only, set
`hard: { enabled: false }` in that profile's plugin config.

---

## 5. Relationship to the `dsh-catpaw` bridge (1.12.0)

The CatPaw bridge and this host guard are **complementary, non-conflicting,
and run at different layers**:

- **CatPaw bridge (1.12.0) — pre-execution prevention.** It operates on the
  model's *streamed output* before a call is even formed as a host tool call:
  it dedups repeated call signatures, attaches result-linked hints, and
  captures drift via `stalledToolStreak`. It is advisory/coaching — it steers
  the model to stop re-emitting the same call, and it is provider-specific
  (only the CatPaw model path).
- **This host guard — execution-time enforcement.** It sits in the host tool
  pipeline (`tools/pre-execute` + monotonic `checkGuards`) and hard-denies a
  call *after* it has been formed, for **every** provider, before the tool
  body runs. It is the provider-agnostic backstop.

When the host guard denies a call, the denial result (`isError` + English
reason, `info.code ∈ {TOOL_REPEAT_DENIED, TOOL_DRIFT_DENIED}`) flows into the
DSH transcript. The CatPaw bridge's `toolErrorHint` has three regex
heuristics (arg-shape / unknown-tool / enum) and **none of them match these
reasons**, so the reason is presented verbatim to the model with no extra
schema hint stacked on top (to be re-confirmed by the deep-review batch). The
two layers therefore reinforce rather than double-fire: the bridge tries to
prevent the repeated emission, and the host guard guarantees that any
repetition that slips through is stopped at the pipeline with a structured,
copyable rescue.

---

## 6. Verification

### 6a. Pure logic (no host needed, run anywhere with Node)

The batch ships a host-free logic module and its suite under
`host-guard-hard/`:

- `core.mjs` — the ESM twin of `src/chains.ts` (zero host dependencies).
- `core.test.mjs` — `node:test` suite that pins the §2 invariants
  (transparent-untracked, pure-read `guardDecision`, exact-over-drift,
  denial-not-a-failure, reset-to-zero, LRU cap, …).

Run it with the DSH Windows sandbox recipe (piped `node` stdio is `EPERM`
under the sandbox; redirect to files instead):

```powershell
# from the host-guard-hard directory
Start-Process -FilePath node -ArgumentList "core.test.mjs" `
  -RedirectStandardOutput out.txt -RedirectStandardError err.txt -NoNewWindow -Wait
Get-Content out.txt   # TAP; "# fail 0" is a pass — run 3× to rule out flake
node --check core.mjs
```

The serial verifier reconciles `src/chains.ts` against `core.mjs` function by
function; the same assertions should be ported into the package's own test
directory (using the `dsh-tool-testkit` / `dsh-agent-loop-testkit` devDeps) so
the hard layer is covered by the monorepo's CI.

### 6b. Local asar smoke test (optional, with risks)

To exercise the glue end-to-end *before* an official build, the new
`src/index.ts` + `src/chains.ts` can be transpiled to JS and patched into the
installed asar's
`node_modules/@deepseek-ai/dsh-repeat-tool-reminder/lib/` (transpile with the
package's toolchain, keep the `./chains` import resolvable as a sibling file,
then repackage / hot-load). This is **optional and risky**:

- **Risk: asar surgery.** Editing the installed `app.asar` is out-of-band of
  the package toolchain; a botched repackage can break the app. Do it on a
  throwaway install and always keep a restorable copy of the original asar /
  `lib/`.
- **Risk: version drift.** The asar ships `0.2.2-rc.3`; if the source tree has
  moved on, the contracts (`ToolGuardDenial`, `ctx.effect`, `checkGuards`
  ordering) may differ. Verify against the *same* rc the asar pins.
- **Risk: guard scope routing.** `ctx.tools.guard` registers the denial on the
  **service-owning** fiber's scope; the agent's `checkGuards` walks the
  `exec.agent` scope chain. Confirm the plugin-fiber-registered guard is
  actually visible from agent-loop dispatch (the pre-step / post-execute
  listeners prove the event scoping works; the guard path is the one to
  watch). A guard that silently never fires means the exact/drift layer is
  off while advisory still runs — check the transcript for the `RepeatToolGuard`
  denial `info.code`.

For a reliable check, prefer the monorepo's own test harness (§6a port) plus a
headless run, and treat the asar smoke test as a last-resort manual
confirmation only.
