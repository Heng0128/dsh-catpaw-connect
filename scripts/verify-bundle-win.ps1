# verify-bundle-win.ps1 -- Windows equivalent of scripts/verify-bundle.sh
#
# Verifies the INSTALLED form of the plugin (npm tarball -> throwaway profile ->
# compose -> real model call), not the repo checkout that the other smoke tests
# load. Mirrors verify-bundle.sh step for step, with three Windows-specific
# corrections discovered on dsh 0.2.2-rc.5 / PowerShell 5.1:
#
#   1. rc.5 has NO `dsh verify` subcommand. Usage is
#      `dsh [--profile] <name> [options] [app-args...]`, so every `dsh verify X`
#      becomes `dsh --profile verify X`.
#      (`dsh verify --dump-config` on rc.5 dies inside loadProfile with
#       `error: profile "verify" ...` / an unrelated SyntaxError -- it is being
#       read as a profile name, not a subcommand.)
#   2. PowerShell 5.1 `Set-Content -Encoding UTF8` writes a BOM, and dsh's
#      readProfileManifest calls JSON.parse on the raw text, which throws
#      `SyntaxError: Unexpected token '\uFEFF'`. Every profile file this script
#      writes must be BOM-free (UTF8Encoding($false)).
#   3. The headless profile's cordis.patch.yml ships as an empty array `[]`.
#      Appending `- id: ...` to it yields invalid YAML; the empty array marker
#      must be replaced, not appended to.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File verify-bundle-win.ps1           # compose + real model call
#   powershell -ExecutionPolicy Bypass -File verify-bundle-win.ps1 -Offline  # compose only
#
# Requires: node, npm, dsh (dsh.cmd), and a signed-in MiaoShou (CatPaw) account.
param(
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [switch]$Offline,
  [string]$DSH = "C:\Users\$env:USERNAME\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd"
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$UTF8NoBom = New-Object System.Text.UTF8Encoding($false)

function Say($m) { Write-Output ""; Write-Output "==> $m" }
function Die($m) { Write-Output "FAIL: $m"; exit 1 }

if (-not (Test-Path $DSH)) { Die "dsh not found: $DSH`n  pass -DSH <path\to\dsh.cmd> to point at another install." }
if (-not (Test-Path (Join-Path $Repo "package.json"))) { Die "not a repo: $Repo" }

# The throwaway profile is a copy of the stock headless profile that ships with the
# local dsh install. A bare CI runner has neither dsh nor ~/.dsh, which is why this
# script is the real-host layer and is deliberately NOT wired into test.yml -- CI
# only parses it for syntax (see the "PowerShell syntax" step).
$HEADLESS = Join-Path $env:USERPROFILE ".dsh\profiles\headless"
if (-not (Test-Path (Join-Path $HEADLESS "package.json"))) {
  Die ("stock headless profile not found: $HEADLESS`n  run dsh once on this machine so it seeds ~/.dsh/profiles/headless, then retry.")
}

$TMP = Join-Path $env:TEMP ("verify-bundle-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $TMP -Force | Out-Null
$PROFILE = Join-Path $TMP "home\profiles\verify"
$DSH_HOME = Join-Path $TMP "home"
Write-Output "workdir: $TMP"

Say "packing $Repo"
Push-Location $TMP
$packOut = & npm pack --silent $Repo 2>&1
Pop-Location
$TARBALL = "$(($packOut | Where-Object { "$_" -match '\.tgz$' }) | Select-Object -Last 1)".Trim()
if (-not $TARBALL -or -not (Test-Path (Join-Path $TMP $TARBALL))) { Die "npm pack produced no tarball: $packOut" }
Write-Output "tarball: $TARBALL"

Say "building a throwaway profile"
New-Item -ItemType Directory -Path (Join-Path $TMP "home\profiles") -Force | Out-Null
Copy-Item -Recurse -Force (Join-Path $env:USERPROFILE ".dsh\profiles\headless") $PROFILE

$pkgPath = Join-Path $PROFILE "package.json"
$tarFull = ((Join-Path $TMP $TARBALL) -replace '\\', '/')
$pkg = [System.IO.File]::ReadAllText($pkgPath).TrimStart([char]0xFEFF) | ConvertFrom-Json
$pkg.name = 'dsh-profile-verify'
if (-not $pkg.dependencies) {
  $pkg | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) -Force
}
$pkg.dependencies | Add-Member -NotePropertyName 'dsh-catpaw' -NotePropertyValue ("file:" + $tarFull) -Force
$bundles = @($pkg.dsh.profile.bundles)
if ($bundles -notcontains 'dsh-catpaw') { $bundles += 'dsh-catpaw' }
$pkg.dsh.profile.bundles = $bundles
[System.IO.File]::WriteAllText($pkgPath, ($pkg | ConvertTo-Json -Depth 30), $UTF8NoBom)
Write-Output ("bundles=" + ($bundles -join ','))

# patch layer: the stock headless profile has an empty array marker `[]`, which
# must be replaced (appending to it produces invalid YAML).
$patchYml = Join-Path $PROFILE "cordis.patch.yml"
$patchLines = @([System.IO.File]::ReadAllText($patchYml).TrimStart([char]0xFEFF) -split "`r?`n" |
  Where-Object { $_.Trim() -ne '[]' })
$patchLines += @(
  '- id: agent-default-model'
  '  name: "@deepseek-ai/dsh-agent-default-model"'
  '  config:'
  '    provider: catpaw'
  '    model: "107"'
)
[System.IO.File]::WriteAllText($patchYml, ($patchLines -join "`r`n"), $UTF8NoBom)

Say "npm install into the throwaway profile"
Push-Location $PROFILE
& npm install --silent --no-audit --no-fund 2>&1 | Out-Null
$installCode = $LASTEXITCODE
Pop-Location
if ($installCode -ne 0) { Die "npm install failed ($installCode)" }

# The CLI sub-package is not on the registry yet, so a plain install of the main
# tarball would leave the optional dependency unsatisfied and the resolver would
# quietly fall back to 妙手's own copy — the exact path this check must not take.
Say "installing the win32-x64 CLI sub-package tarball"
Push-Location $TMP
$subOut = & npm pack --silent (Join-Path $Repo "packages\cli-win32-x64") 2>&1
Pop-Location
$SUB_TARBALL = "$(($subOut | Where-Object { "$_" -match '\.tgz$' }) | Select-Object -Last 1)".Trim()
if (-not $SUB_TARBALL -or -not (Test-Path (Join-Path $TMP $SUB_TARBALL))) { Die "npm pack produced no CLI sub-package: $subOut" }
Write-Output "sub-package tarball: $SUB_TARBALL"
Push-Location $PROFILE
& npm install --silent --no-audit --no-fund ((Join-Path $TMP $SUB_TARBALL) -replace '\\', '/') 2>&1 | Out-Null
$subCode = $LASTEXITCODE
Pop-Location
if ($subCode -ne 0) { Die "installing the CLI sub-package failed ($subCode)" }

Say "composing the profile"
$env:DSH_HOME = $DSH_HOME
$dumpFile = Join-Path $TMP "dump.yml"
$dumpErr = Join-Path $TMP "dump.err"
cmd /c "`"$DSH`" --profile verify --dump-config > `"$dumpFile`" 2> `"$dumpErr`""
if ($LASTEXITCODE -ne 0) { Die ("dsh --dump-config failed: " + (Get-Content $dumpErr -Raw -Encoding UTF8)) }
$dump = [System.IO.File]::ReadAllText($dumpFile)
if ($dump -notmatch '- id: dsh-catpaw') { Die "the bundle row is missing from the composed profile" }
if ($dump -notmatch 'provider: catpaw') { Die "the catpaw provider row is missing from the composed profile" }
Write-Output "bundle row present; provider row present"

if ($Offline) {
  Say "offline mode: skipping the model call"
  Write-Output "OFFLINE-OK"
  exit 0
}

# prompts are ASCII on purpose: a Chinese argv through PowerShell -> cmd.exe gets
# mangled on this host, and the assertion is about the install shape, not the
# prompt language. The answer itself is retried: the default free model (107)
# occasionally acks the instruction in reasoning ("The user wants exactly hi")
# and then answers in Chinese anyway -- that is model flakiness, not a broken
# install, so give it three tries before failing.
Say "answering one prompt through the installed bundle"
$ansFile = Join-Path $TMP "answer.txt"
$ans = ""
$answerOk = $false
for ($attempt = 1; $attempt -le 3; $attempt++) {
  cmd /c "`"$DSH`" --profile verify `"Reply with exactly one word, lowercase, and nothing else: hi`" > `"$ansFile`" 2>&1"
  if ($LASTEXITCODE -ne 0) {
    if ($attempt -eq 3) { Die "the model call failed ($LASTEXITCODE)" }
    Write-Output "  (retrying: non-zero exit $LASTEXITCODE)"
    continue
  }
  $ansLines = @([System.IO.File]::ReadAllLines($ansFile) | ForEach-Object { "$_".Trim() } | Where-Object { $_ -ne '' })
  $ans = $ansLines[-1]
  if ($ans -match '^hi[.!]?$') { $answerOk = $true; break }
  if ($attempt -lt 3) { Write-Output "  (retrying: the model answered [$ans] instead of hi)" }
}
if (-not $answerOk) { Die "unexpected answer after 3 tries: [$ans]" }
Write-Output "answer: $ans"

Say "driving a tool call through the installed copy"
$NONCE = "nonce-" + [int][double]::Parse((Get-Date -UFormat %s)) + "-" + $PID
$probe = Join-Path $TMP "probe.txt"
[System.IO.File]::WriteAllText($probe, $NONCE, (New-Object System.Text.ASCIIEncoding))
$toolFile = Join-Path $TMP "tool.txt"
cmd /c "`"$DSH`" --profile verify `"read the file $probe and tell me its exact contents`" > `"$toolFile`" 2>&1"
$toolOut = [System.IO.File]::ReadAllText($toolFile)
if ($toolOut -notmatch [regex]::Escape($NONCE)) { Die "the tool call did not come back: $toolOut" }
Write-Output "tool call round-tripped: $NONCE"

Say "asking the installed copy for its own health report"
$report = ""
for ($i = 1; $i -le 2; $i++) {
  $docFile = Join-Path $TMP "doctor.txt"
  cmd /c "`"$DSH`" --profile verify `"call the dsh_catpaw_doctor tool and paste the first line of its report verbatim`" > `"$docFile`" 2>&1"
  $r = [System.IO.File]::ReadAllText($docFile)
  if ($r -match 'catpaw-cli:') { $report = $r; break }
  if ($i -eq 2) { Die "catpaw_doctor did not answer after two tries: $r" }
  Write-Output "  (retrying: the model answered without calling the tool)"
}
$doctorLine = ($report -split "`r?`n" | Where-Object { $_ -match 'catpaw-cli:' } | Select-Object -First 1)
Write-Output $doctorLine.Trim()

Say "checking the main package is source-only and the win32-x64 CLI landed"
$bundledCli = Join-Path $PROFILE "node_modules\dsh-catpaw\bin\catpaw-cli"
if (Test-Path $bundledCli) { Die "the tarball still carries bin/catpaw-cli — the platform split regressed" }
if (Test-Path "$bundledCli.exe") { Die "the tarball still carries bin/catpaw-cli.exe — the platform split regressed" }
$subBin = Join-Path $PROFILE "node_modules\@dsh-catpaw\cli-win32-x64\bin\catpaw-cli.exe"
if (-not (Test-Path $subBin)) { Die "the win32-x64 CLI sub-package did not install; the resolver would fall back to 妙手's copy" }
$mainBytes = (Get-ChildItem (Join-Path $PROFILE "node_modules\dsh-catpaw") -Recurse -File | Measure-Object Length -Sum).Sum
$subBytes = (Get-Item $subBin).Length
Write-Output ("main package payload: {0} MB, no CLI inside" -f [math]::Round($mainBytes / 1MB, 2))
Write-Output ("CLI sub-package binary: {0} MB" -f [math]::Round($subBytes / 1MB, 2))
# The whole point of the split: the resolved CLI must be the packaged sub-package,
# not 妙手's installed copy. The doctor line names the winning path.
if ($doctorLine -notmatch 'cli-win32-x64') {
  Die "the doctor line does not point at the packaged sub-package — the resolver picked something else: $doctorLine"
}
Write-Output "the doctor line points at the packaged win32-x64 build, as designed"

Say "ok"
Write-Output "VERIFY-BUNDLE-OK"
Write-Output "(workdir kept for inspection: $TMP)"
