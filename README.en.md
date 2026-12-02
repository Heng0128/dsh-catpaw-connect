# CatPaw (妙手) model bridge

`dsh-catpaw` registers a `catpaw` LLM provider on DeepSeek Harness's `llm` service, so 妙手's 11 real models (LongCat, GLM, DeepSeek, MiniMax, Kimi, Auto) are selectable in the model picker as **CatPaw (妙手)**. The compatibility target is **DeepSeek Harness `0.2.2-rc.5`**.

## What it does

妙手 ships no local model and no OpenAI/Anthropic-compatible endpoint. Its model is only reachable through the local `catpaw-cli server`, which speaks JSON-RPC 2.0 over HTTP and streams SSE from `agent.start`. This plugin translates a harness model call into one CatPaw agent run and streams the model's reasoning/text back as harness `StreamChunk`s:

```
DSH agent loop
  -> ctx.llm.stream({ provider: 'catpaw', model: '107', messages, system, tools })
  -> CatPawAdapter.stream()
  -> catpaw-cli server (POST /api, stream: true, text/event-stream)
  -> CatPaw cloud
  -> model_chunk { content, reasoningContent }
  -> StreamChunk (reasoning-delta / text-delta / block-start / block-end / finish)
```

The plugin also passes the same per-launch config the desktop app injects (`baseURL` + passport token from `~/.meituan-catpaw/auth.json`), because the CLI's built-in default endpoint (`catpaw-agent.sankuai.com`) is not reachable on a normal network.

## Requirements

- The `catpaw-cli` binary — either the copy bundled with 妙手, or a standalone copy at `~/.catpaw-dsh/bin/catpaw-cli` (see [Login without 妙手](#login-without-妙手))
- A CatPaw account. Run `catpaw_login` once and scan the QR code; the credential is written to `~/.meituan-catpaw/auth.json`
- Calls consume the signed-in account's CatPaw quota

## Install

The repository root is the plugin package. The `catpaw-cli` binaries live in
per-platform sub-packages (`@dsh-catpaw/cli-<platform>-<arch>`) pulled in via
`optionalDependencies`, so only the matching platform is downloaded — one
command is the whole install:

```sh
dsh plugin --profile web add github:Smartloe/dsh-catpaw
```

From a checked-out clone, a DSH session can also install it locally:

```
plugin_manager install_bundle target=<repo>
```

Then ask the agent for `catpaw_login` and scan. `catpaw_doctor` reports the
resolved binary, the credential, the gateway, catalogue drift, the local server
and how the previous call went.

## Login without 妙手

The bridge no longer needs the desktop app to stay installed or signed in.

**1. The CLI binary.** Nothing to do — the sub-package brings one. The
`@dsh-catpaw/cli-win32-x64` sub-package carries a **Windows x64 PE** binary and
is installed on Windows x64 only. This repository maintains that one platform
only: no packaged build is shipped (or supported) for Linux or macOS. To use a
different copy — 妙手's own build, say — point the plugin at it:

```powershell
# name it directly (Windows: point at the .exe)
$env:CATPAW_CLI = "$env:LOCALAPPDATA\CatPaw\resources\app.asar.unpacked\node_modules\@catpaw\agent-sdk\bin\catpaw-cli.exe"

# or set cliPath on the plugin row
#   cliPath: C:\path\to\catpaw-cli.exe
```

Resolution order: config `cliPath` → `CATPAW_CLI` → the copy inside the platform
sub-package (`@dsh-catpaw/cli-<platform>-<arch>`) → `~/.catpaw-dsh/bin/catpaw-cli`
→ the 妙手 bundle.

**2. The credential.** Ask the agent to call `catpaw_login`; open the returned URL and scan. `catpaw_auth_status` reports the account and whether the token is still accepted; when something is unclear, ask the agent for `catpaw_doctor` — one report covering the resolved CLI binary, the credential, the gateway, whether the configured catalogue still matches 妙手's live one, the local server, how the previous call went, and the effective settings.

Under the hood it is the same pure-HTTP flow the app uses — no Electron:

```
GET  https://catx.nocode.cn/api/gateway/passport/login-config   -> { loginEntryUrl }
open {loginEntryUrl}?state=<hex>&redirect=http://127.0.0.1:<port>/callback&sid=<hex>
race: loopback callback (?token=&state=)  vs  GET /api/gateway/passport/poll-token?sid=<hex>
write ~/.meituan-catpaw/auth.json  (same shape the app writes)
```

Personal (Passport) accounts get **no refresh token** — the app itself reports `canRefresh: false` for this provider — so an expired token always means a fresh scan. Enterprise (EPassport) accounts go through the device-code flow at `passport.catpaw.meituan.com` and do return one.

## Use

Open the model picker in the DSH Web GUI and choose **CatPaw (妙手)**. By default the picker offers only the **free tier** — models whose points multiplier is 0 (currently just LongCat-2.5, "限时免费") — with the free models on top and a small cost chip beside the name (since 1.8.1 the chip is the host's `badge` field: green `限时免费` for the free tier, neutral `积分 0.59×` for a points rate). Each model exposes its own reasoning-effort ladder built from its `parameterDefinitions` (Off/Low/High/Max, five tiers for MiniMax-M3.1-Flash, Off + two tiers for DeepSeek-V4-Pro, or Off/深度思考 for thinking-only models).

7 of the 11 models accept image input (`supportImage: true`): LongCat-2.5, GLM-5.3-FlashX, GLM-5.3-Flash, DeepSeek-V4.1-Flash, MiniMax-M3, Kimi-K3.1-Pro, Kimi-K3.

To make it the profile default, add this to `~/.dsh/profiles/desktop/cordis.patch.yml` (or edit it in the GUI):

```yaml
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: catpaw
    model: "107"
```

## Picker visibility

The free/paid split follows the semantics of the sibling `dsh-connect-miaoshou` and
`dsh-agnes-connect` plugins: a first install must not offer models that spend
points the user never looked at.

- `hidePaidModels` (default `true`) narrows the picker to the free tier
  (`rate: 0`, i.e. 限时免费). An explicit `false` restores the whole catalogue;
  an absent field means "on".
- `enabledModelIds` is an optional whitelist of modelType ids (e.g.
  `["89", "107"]`); empty means all. It intersects the free filter — if the
  intersection comes out empty the unfiltered list is shown instead of an empty
  picker.
- Free models are sorted to the top; every row carries a cost badge
  (`限时免费`, `0.59×`).
- Visibility is a **picker-layer** rule only: a hidden model still resolves and
  streams normally when it is the session's chosen model.

The `rate` values come from 妙手's `model-types` endpoint (`extendedInfo.rateMultiplier`);
a 10-minute local cache refreshes them in the background and `catpaw_doctor`
reports any drift. In memory and on disk, the live catalogue is scoped by
normalized `authPath` plus `baseURL`, so profiles do not overwrite each other's
live metadata. Each disk mirror has a SHA-256 profile-derived filename and a
checked identity payload. The `catpaw_config` tool reads the active profile's
effective visibility and, when given `hidePaidModels` / `enabledModelIds`, writes
them back through the host's config editor — the plugin reloads and the picker
refreshes without a DSH restart. Disk persistence uses a unique temp file
followed by an atomic rename.

## Tool calling

`catpaw-cli` is an agent runtime, not a chat-completion endpoint. The bridge accepts its structured `toolCalls` and also carries fallback calls over a small text protocol.

1. The prompt lists every harness tool (name, description, compact argument schema — since 1.7.1 the schema is **nested-aware**: arrays carry their item shape, strict objects are marked `†`, so the model can see the field layout of list-shaped tools like `todo_write` instead of guessing it).
2. To act, the model emits one marked block:

```
<<<catpaw_tool_call>>>
[{"name":"dsh_bash","arguments":{"command":"uuidgen"}}]
<<<end_catpaw_tool_call>>>
```

3. The adapter parses that payload into real harness `tool-call` blocks, so **DeepSeek Harness** executes the tool and owns the approval decision — CatPaw never runs it.
4. Results return as `tool_result` messages on the next turn.

Tool-name aliases resolve against the tools actually offered in the current turn, not a stale global list.

CatPaw's own native tools are excluded at CLI spawn (`excludeTools`, on by default via `excludeNativeTools`). A discovery pass asks the running CLI which native tools the model can actually see and closes any the seed never named (`agent.getAvailableTools` → `server.configure`, no restart). Under that default exclude-everything intent, **confirmed residual native tools block real model calls** rather than silently leaving an unsafe execution path. Explicit arrays, `false`, and `exposedNativeTools` whitelists remain user choices and are not blocked by this default gate. If the discovery RPC is unavailable, the bridge preserves legacy behavior instead of treating discovery as a safety failure.

LongCat sometimes writes its own `<longcat_tool_call>` XML instead; that is parsed too (`parseLongcatCalls`), so either shape lands as a real tool call. A turn that emits no marker streams as ordinary text — **except** a bare JSON call list the model wrote without the marker block (`[{"name":"dsh_bash","arguments":{…}}]`): the gate holds the span back while it could still be a call list, parses it once it balances, and emits the calls when their names resolve to this turn's tools. JSON the model is merely *showing* (no tool name, or a name that is not offered this turn) publishes as text, and a bare list that echoes an already-structured `toolCalls` event is swallowed.

Tool calls normally stream **as they are written**, but ambiguous calls are held before host-visible emission. Duplicate deliveries are suppressed before host-visible tool-call emission for structured calls (including delayed names), marker blocks, LongCat/DSML fallbacks, and orphan marker blocks. Fingerprints normalize argument JSON; nameless structured argument frames buffer until a name is known, and same-name calls whose identity is still ambiguous are held long enough to compare. Distinct calls still stream individually, and a truncated tail object is completed rather than dropped.

**Rendering order** (since 1.7.5 in the `dsh-agnes-connect` / pi-ai shape; revised 1.8.2 to true chronological order): every block takes a stable index at first appearance, and each *contiguous* text or reasoning segment gets its own block — a segment that resumes after a tool-call block opens a fresh block, so the visible order is the true stream order (e.g. `[reasoning][text1][call1][text2][call2]`), with no per-response block cap. Deltas route to their own block's index and may interleave across blocks; a response's blocks are finalised in index order at `model_end`/`turn_end`/stream end, each `block-end` carrying the block's full final content. Routing splits two ways: **live** (streamed `model_chunk` deltas) — a prose piece separated from the previous one by a call opens a new block of its kind; **settle** (the authoritative `model_end`/`turn_end` tail) — the tail merges back into the most-recent still-open block of its kind instead of re-opening a block after already-finalised call cards. The host renders by first-appearance index. See the "Rendering order" section of `PROTOCOL.md`.

The middle ground: `exposedNativeTools` hands the CLI an `includeTools` whitelist instead of the exclusion list, so the model gets local read-only capability (`read_file`, `grep`, …) while writes still go through DSH's marker block and host approval — see [Configuration](#configuration) and [Limitations](#limitations).

## Configuration

The row config (see `cordis.patch.yml`) accepts:

| Field | Default | Meaning |
|---|---|---|
| `cliPath` | auto-resolved | CLI binary to spawn; resolution: config → `CATPAW_CLI` → the copy in the platform sub-package (`@dsh-catpaw/cli-<platform>-<arch>`) → `~/.catpaw-dsh/bin/catpaw-cli` → 妙手 bundle |
| `authPath` | `~/.meituan-catpaw/auth.json` | 妙手 login state |
| `baseURL` | `https://ai.catpaw.meituan.com` | CatPaw cloud endpoint (the app's endpoint) |
| `gateway` | `https://catx.nocode.cn` | Login gateway used by `catpaw_login`; model calls still use `baseURL` |
| `permissionMode` | `dontAsk` | `dontAsk`, `acceptEdits`, `default`, `plan`, `bypassPermissions`, `unsafeBypassPermissions` |
| `excludeNativeTools` | `true` | Hide CatPaw's native tools from the model. `true` (also an absent value) is the "exclude everything" intent: a seed **plus a runtime discovery pass** (`agent.getAvailableTools` → `server.configure` closes any tool the seed never named, no restart). Confirmed residual tools then block real calls. An explicit array hides exactly those names and is never auto-extended; `false` keeps everything. Replaced by the whitelist whenever `exposedNativeTools` is non-empty |
| `conversationContinuity` | `true` | **Conversation continuity (1.8.0)**: later turns of one DSH session send only the *new* messages and continue the CLI's on-disk conversation (the same mechanism 妙手's own app uses for multi-turn). Long sessions stop re-uploading the whole transcript, the 120K prompt budget no longer eats old messages, and the backend's prompt cache can actually work. DSH-side edits to history, a model/directory/account change, or a turn that did not finish all fall back to a full re-render (a safety net, not a fault). The mapping is persisted, so restarting DSH does not break the chain. `false` returns to full re-render every turn |
| `conversationIndexPath` | `~/.meituan-catpaw/dsh-bridge/conversations.json` | Where the DSH-session → CLI-conversation map (with prefix + contract fingerprints) is kept; disk state is re-read and merged before the 100-entry cap and atomic write |
| `exposedNativeTools` | `[]` | Native-tool **whitelist** (handed to the CLI as `includeTools`): a non-empty list is the whole native surface — everything not listed is gone. List only read-only tools (`read_file`/`glob_file_search`/`list_dir`/`grep`/`read_lints`/`fetch_rules`) to give the model local read/search while writes/Shell stay under DSH approval; any write tool, or `web_fetch`/`web_search` (a network exit), is a runaway surface — `catpaw_doctor` reports the combination as ℹ (read-only) or ⚠ (write/network) |
| `models` | the 11 models in `DEFAULT_MODELS` (lib/models.mjs), copied from 妙手's `/api/agent/maas/model-types` | Catalogue shown in the picker; declaring it here overrides the built-in list. Each entry: `id` (modelType), `name`, `contextWindow` (the model's own cap: 800K for the GLM-5.3 family, 600K V4.1-Flash, 700K V4-Pro, 1M for the rest), `maxTokens`, `params` (`context`/`thinking`/`effort`), `paramDefs` (the parameter definitions the effort ladder and context value are built from), optional `defaultEffort`, plus the cost fields `rate` (points multiplier; `0` = 限时免费, absent = unknown), `marketing` (badge copy), and optional `supportImage` (boolean; true = VLM; the DSH host gates image blocks on this flag and the adapter forwards them as image_url entries in agent.start) |
| `hidePaidModels` | `true` | The picker shows only the free tier (`rate: 0`); `false` restores the whole catalogue. See [Picker visibility](#picker-visibility) |
| `enabledModelIds` | `[]` (all) | Whitelist of modelType ids the picker may show; an empty array means all |
| `warmup` | `true` | Best-effort idle server warmup; only an explicit `false` disables it |
| `timeout.firstByteMs` / `thinkingFirstByteMs` | `300000` / `900000` | First-byte silence for non-thinking / thinking requests (covers queueing, cold start, long CoT) |
| `timeout.byteIdleMs` | `600000` | Socket **byte-silence** cap — answers only "is the connection dead?"; keep-alives are bytes too, so they keep this layer alive |
| `timeout.semanticIdleMs` | `1800000` (`0` = off) | **Zombie-stream** cap: socket open but only lifecycle frames (keep-alives), no real semantic frame — this is the layer that notices a stalled model |
| `timeout.hardCapMs` | `21600000` (`0` = off) | Process-level hard backstop (6h). **The total-duration wall is gone**: the old 600s whole-call timeout no longer exists; all five layers measure *silence*, never duration |
| `timeoutMs` / `idleTimeoutMs` | `21600000` / `600000` | **Deprecated flat aliases** (still read, migration hinted at load): `timeoutMs` → `hardCapMs`; `idleTimeoutMs` → `byteIdleMs` |
| `retry.maxHostAttempts` / `retry.maxBackendRetries` | `3` / `3` | Host retry budget / in-plugin backend retry budget (retryable codes in Troubleshooting) |
| `retry.backoff.baseMs` / `capMs` | `1000` / `30000` | Backoff base and cap (jitter on top) |
| `thinking.budgetTokens` | `8192`, **effective only when set explicitly** | Clamps the effort tier to that token budget; unset = model default (`thinking.enabled=false` disables thinking entirely) |
| `visibility.progressIntervalMs` | `10000` (`0` = off) | Local progress cadence for debug/doctor; never enters the context (the host has no status channel) |
| `toolNameAliases` | `[]` | Custom tool-name alias table (softens drift like `pwsh` vs `dsh_pwsh`) |
| `systemPrompt` | `transcript` | `transcript` puts DSH's system prompt in a `<system>` block; `none` keeps CatPaw's native prompt |
| `maxPromptChars` | `120000` | Total prompt budget; oldest messages are dropped and oversized ones clipped to stay under CatPaw's request limit (HTTP 413) |
| `toolResultChars` | `4000` | Per-tool-result limit; head and tail are kept, the middle is elided |
| `messageChars` | `20000` | Per-message clip |
| `directory` | session cwd | Override CatPaw's working directory |
| `debug` | `false` | Log the CLI server's stdout/stderr to the host console |

Per-request `maxTokens`, `temperature`, and `stop` have no verified CatPaw mapping, so the bridge **ignores** them (one debug line per round) and the turn proceeds — refusing the whole round used to make any host profile that sets `maxTokens` unusable. `defaultMaxTokens` is not advertised to DSH. `maxPromptChars`, `toolResultChars`, and `messageChars` accept only positive safe integers; `timeout.*` and `retry.backoff.*` take positive integers, with `0` additionally allowed for `semanticIdleMs` / `hardCapMs` / `visibility.progressIntervalMs` (that layer off). Invalid values fall back to their defaults.

Host cancellation reaches login, all bridge tools, server-health checks, native-tool discovery, slot-acquisition waits, and in-flight requests. Discovery is shared internally while each waiter cancels independently with its exact abort reason; stop, hung-process revival, and natural owned-process exit reset that process's discovery state. The conversation index re-reads and merges disk state before its unique-temp atomic write, so sequential stale instances do not erase newer entries. App local-service discovery is the exception: it does not consume the host signal, so its read-only probes continue until their own timeout even after the doctor tool stops waiting.

### Settings page

The DSH settings surface for this plugin follows the host's own conventions (see `dsh-client-ui-settings` / `ui-plugin-manager`), split across two places:

- **Plugins page → row configuration**: per the host rule "a plugin that carries its own configuration renders it on the Plugins page rather than in Settings". `client.js` registers `plugins.row.config` (key `dsh-catpaw#dsh-catpaw`) through `ctx.configForms.whileServed(["dsh-catpaw"])`, so the row gains a Configure entry. The page is a **staged form**: models (hide-paid switch + per-model whitelist with search, select-all / no-restriction shortcuts and a live "x/y shown" count) and session & thinking (continuity / warm-up / debug / system prompt / permission mode / thinking budget / three character caps). User-overridden fields carry an **Overridden** chip with **Reset to default** (`unset`), and blanking a number means the same; picking `bypassPermissions` / `unsafeBypassPermissions` shows a risk warning under the field; invalid input reports under the field and blocks saving; a **Save / Discard** bar ("edits are staged until you save") is the only write path. Writes go through `ctx.configForms.get("dsh-catpaw").mutate(ops, revision)` — schema validation, revision fencing and shared-mirror refresh included.
- **Settings page → "CatPaw · Status"**: a read-only panel. Metric cards (CLI / account / local server / catalogue), diagnostics (last call / native-tool surface / deprecated keys) and manual refresh, with a banner pointing to configuration on the Plugins page. Data comes from the host-side `/api/dsh-catpaw/status` bridge (`lib/panel-api.mjs`, a read-only prefix route on the host `webServer`, gated by `connection.requestRejection` when present). Sign-in reporting carries presence, account name and timestamp only — never tokens.

The auto-generated `.volatile()` form still exists; both it and the Plugins-page form write the same Loader config through the host settings document (`catpaw_config` agent tool keeps using `configEditor.edit(entry, …)`). Connection targets (`cliPath` / `authPath` / `baseURL` / `gateway`) stay file-only.

`permissionMode` controls CatPaw's own tool loop. `dontAsk` works for read-only file tools; `bypassPermissions` lets CatPaw edit files and run commands without an approval UI. Use the latter only if you intend CatPaw to act on this machine.

### Reasoning effort

Each catalogue entry carries the model's own `parameterDefinitions` (`paramDefs`, mirrored from 妙手's `model-types` endpoint and kept fresh by the live cache). The plugin builds the harness `reasoning.efforts` ladder from those definitions, so every model exposes **its own** tiers, and maps the selected effort verbatim into CatPaw's `dynamicContext.requestContext.modelParams`:

| Backend params | Harness efforts | Mapping |
|---|---|---|
| `context` + `thinking` | Off, 深度思考 (`high`) | `thinking: { enabled: effort !== 'off' }` |
| `context` + `effort` | one row per value the model accepts (e.g. GLM: Low/High/Max; MiniMax-M3.1-Flash: Low/Medium/High/Extra-high/Max) | the selected value verbatim, e.g. `effort: "xhigh"` |
| `context` + `thinking` + `effort` | Off + the model's effort values (DeepSeek-V4-Pro has no Low tier) | `off` disables thinking and sends **no** effort (the backend applies effort only while thinking is on); the rest send `thinking: { enabled: true }` + the effort value |
| none (Auto) | — | no Effort row |

`context` is sent as the model's own window cap (GLM-5.3 800K, DeepSeek-V4.1-Flash 600K, DeepSeek-V4-Pro 700K, others 1M). Entries without definitions (hand-written row configs) fall back to the generic ladder. Canonical model IDs and aliases resolve through the same live-merged catalogue entry, so rate, parameter definitions, context limits, and image support stay consistent with the picker.

**Per-turn usage**: the last `model_end`'s token stats and `agent_end`'s points cost are emitted as a harness `usage` chunk, so DSH's per-turn stat readout works for plugin providers too. Every emitted usage chunk includes both `inputTokens` and `outputTokens`; a missing side is filled with `0`.

## Verify

[VERIFY.md](VERIFY.md) documents the Node.js 22 local matrix (default, serial, intermediate concurrency, and coverage), Windows package verification, and repeatable real-host acceptance. These are verification procedures, not claims that every platform or the GUI has been validated.

```sh
cd <repo>
node --test
node --test --test-concurrency=1
node --test --test-concurrency=4
node --test --experimental-test-coverage

# offline package checks
./scripts/verify-package.sh
node scripts/verify-package-win.mjs   # Windows package shape

# real DSH host; requires a configured account and host-native CLI
dsh headless --patch ./examples/headless-catpaw.yml "只回复两个字：你好"
node scripts/acceptance-host-tools.mjs
```

The acceptance script starts a real headless host, creates fresh random file-backed ground truth, checks plain text plus one- and two-tool-call scenarios, and passes only when every scenario prints `结果：PASS`. Rerun it for each acceptance pass; details are in [VERIFY.md](VERIFY.md). GUI checks remain a manual checklist and are not claimed as completed here.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The picker shows only one CatPaw model (currently just LongCat-2.5) | `hidePaidModels` (default `true`) keeps the free tier only. Ask the agent to call `catpaw_config` with `hidePaidModels: false`, or set it in the row config |
| Answers stop halfway, or a paragraph repeats | The 1.0.x streaming bug (deltas read as snapshots). Fixed in 1.1.0 — check which version is installed |
| The model says it will run something and then does nothing | It may have called one of CatPaw's own tools. Keep `excludeNativeTools: true` unless you intentionally chose an array, `false`, or a whitelist |
| `安全拒绝调用` / residual native tools | Discovery confirmed native tools remain visible under the default exclude-everything intent. Update the CLI or correct `excludeNativeTools`; real calls stay blocked until then |
| Request controls ignored (`maxTokens` / `temperature` / `stop`) | No verified CatPaw mapping, so they are dropped with one debug line and the round proceeds (older builds refused the whole turn with `UNSUPPORTED_REQUEST_CONTROLS`). Set them via the model's own knobs if you need them |
| `interaction_pending` | `permissionMode` is a mode that needs a human. Use `dontAsk` |
| 401 / 403, or "the login may have expired" | The token expired. Ask the agent for `catpaw_login` |
| Something is wrong but unclear | Ask the agent for `catpaw_doctor`: CLI path, credential, gateway, catalogue drift, local server, effective settings |
| "catpaw-cli 没有执行权限" (POSIX only) | The binary lost its executable bit. The plugin chmods it and retries once; if it still fails, `chmod +x` it yourself |
| "找不到 catpaw-cli" | Point `cliPath` at your binary; the bundled one is a Windows x64 `.exe` |
| It spins and then times out | The backend stalled. Silence layers abort the turn: `timeout.byteIdleMs` (600s, no bytes at all), `timeout.semanticIdleMs` (1800s, keep-alives but nothing semantic — the zombie stream), `timeout.hardCapMs` (21600s backstop); the backend run is stopped when a `conversationId` is known |
| Long sessions lose earlier context | Since 1.8.0 conversation continuity is on by default: history lives in the CLI's on-disk conversation and later turns send only the delta, so the 120k single-prompt budget no longer eats old messages. Still forgetting? Ask the agent for `catpaw_doctor` — the "last call" line shows `· 增量续接` for a delta turn; a full-render turn (edited history, changed model) is back under the `maxPromptChars` budget, and the CLI's own compaction shows up as a `压缩 ×N` telemetry suffix |
| A tool result is missing its middle | Results over `toolResultChars` (4000) keep their head and tail with the middle elided |

## Limitations

- Tool calling is protocol-driven: the model must emit structured `toolCalls` or a supported text form (marker block, LongCat/DSML XML, or a recognizable bare-JSON list). The bridge normalizes and deduplicates these before host-visible emission, but a prose-only response cannot execute a tool; resend if the model only narrates the action.
- The backend occasionally stalls without sending a content frame. Five minutes of silence aborts the turn and sends `agent.stop`, so it does not spin forever.
- With the default exclude-everything setting, CatPaw's native tools are excluded and any residual tools confirmed by discovery block real calls. Explicit arrays, `excludeNativeTools: false`, and `exposedNativeTools` whitelists are deliberate user choices: they can expose direct native execution outside DSH's approval boundary. Prefer DSH-side tools for writes and Shell. If native tools are enabled, restrict them to read-only names where possible; write tools or network exits are a runaway surface in a headless bridge with no approval UI. `catpaw_doctor` reports the effective native surface.

- Since 1.8.0, consecutive turns of one DSH session continue the CLI's on-disk conversation and send only the delta (history stays in CatPaw's store, the backend's prompt cache can work, and the mapping survives a DSH restart). The first turn, and any fallback (edited history / changed model or directory / account / a turn that did not finish), still render the whole transcript into the prompt under the `maxPromptChars` budget — so finish long tasks inside one session. `conversationContinuity: false` restores the always-full behaviour.
- The conversation index merges before its atomic write, and both the merge and the replace happen under a cross-process `conversations.json.lock` directory lock (published by one atomic rename, stale owners reclaimed by pid liveness, 2 s timeout). A writer that cannot take the lock skips that write instead of overwriting, and retries on the next round.
- CatPaw's tool loop runs server-side. Its tool calls are **not** forwarded as DSH tool calls, and DSH's tools are reachable through structured `toolCalls` or the fallback marker protocol.
- The token is re-read on every call; once `catpaw_login` writes a new credential the CLI server restarts automatically. Personal accounts cannot refresh, so expiry needs a new scan.
- `agent.getAvailableModels` only returns `auto` (modelType 0). The real catalogue comes from 妙手's `POST /api/agent/maas/model-types` (`tenant=CatDesk`, `scene=CATX_APP`, `env=EXTERNAL`). If the account's catalogue changes, refresh `models` from that endpoint.
- The client module does not declare a `Config` schema, so its row is configured through `cordis.patch.yml` rather than a settings form.
