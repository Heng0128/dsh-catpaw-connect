# @dsh-catpaw/cli-win32-x64

Windows x64 build of `catpaw-cli`, the 妙手 (CatPaw) agent CLI that `dsh-catpaw`
spawns as its local backend.

## Why a separate package

`catpaw-cli.exe` is a ~110 MB single-file Bun/PowerShell-free PE binary that
belongs to 妙手, not to this repository. Keeping it inside the main package made
every install of `dsh-catpaw` pay for it, which is why it now travels as an
`optionalDependency` selected by `os`/`cpu`: the main tarball stays under 2 MB
of source, and only Windows x64 hosts pull the binary.

This repository targets Windows x64 only. There is no darwin or linux
sub-package, and those platforms are out of scope: the acceptance suite here
only ever runs on Windows x64.

## What is inside

- `bin/catpaw-cli.exe` — the same build that ships inside the 妙手 desktop app
  (`resources/app.asar.unpacked/node_modules/@catpaw/agent-sdk/bin/catpaw-cli.exe`),
  copied verbatim. It is the PE build of the agent CLI: `catpaw-cli.exe server`
  speaks the JSON-RPC-over-SSE protocol documented in `PROTOCOL.md`.

## How it is used

`dsh-catpaw` resolves its CLI in this order (see `lib/config.mjs`):

1. an explicit `cliPath` from the plugin config,
2. `CATPAW_CLI`,
3. this sub-package's `bin/catpaw-cli.exe` (installed copy first, then the
   in-repo copy under `packages/`),
4. `~/.catpaw-dsh/bin/catpaw-cli`,
5. 妙手's own bundled build.

Because this sub-package is listed ahead of 妙手's own copy, a Windows host with
both installed runs the binary pinned here. To follow the 妙手 app's upgrades
instead, set `cliPath` (or `CATPAW_CLI`) to
`%LOCALAPPDATA%\CatPaw\resources\app.asar.unpacked\node_modules\@catpaw\agent-sdk\bin\catpaw-cli.exe`.

## Versioning

The sub-package tracks the main package version. When you refresh the binary,
bump both manifests together and re-run `npm run verify:package` plus the
acceptance suite; `packaging.test.mjs` fails if the two versions drift.

## License

The binary is proprietary to 妙手/美团 and is redistributed here unmodified for
local use by the plugin. It is marked `UNLICENSED`; the MIT license of
`dsh-catpaw` covers the wrapper code only.
