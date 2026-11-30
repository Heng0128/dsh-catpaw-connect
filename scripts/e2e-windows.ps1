#Requires -Version 7
# <#
# Real-CLI end-to-end check on Windows: starts the 妙手-bundled catpaw-cli.exe
# the way the plugin would (launch config injected via CATPAW_CONFIG_CONTENT),
# runs scripts/e2e-real-cli.mjs against it, and always stops it again — the
# finally block guarantees the server does not outlive this script, which is
# what hung the earlier runs (a live HTTP server keeps the process tree, and
# with it the shell job, alive forever).
#
#   pwsh> .\scripts\e2e-windows.ps1            # free model, no points spent
#   pwsh> .\scripts\e2e-windows.ps1 -AllowPaid
#
# The orchestration exists because under the DSH Windows sandbox node itself
# cannot spawn child processes; outside that sandbox you may just start the
# server by hand and point the node script at its listen URL.
# #>
[CmdletBinding()]
param(
  [switch]$AllowPaid,
  [string]$Cli = "",
  [string]$BaseUrl = "https://ai.catpaw.meituan.com"
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot

# The live 妙手 install, never a `.old-<ts>` sibling (the in-place updater
# renames the previous tree and leaves it behind).
if (-not $Cli) {
  $Cli = Join-Path $env:LOCALAPPDATA "CatPaw\resources\app.asar.unpacked\node_modules\@catpaw\agent-sdk\bin\catpaw-cli.exe"
}
if (-not (Test-Path $Cli)) {
  Write-Error "catpaw-cli not found at $Cli. Install 妙手 for Windows or pass -Cli <path>."
  exit 1
}

$authPath = Join-Path $env:USERPROFILE ".meituan-catpaw\auth.json"
if (-not (Test-Path $authPath)) {
  Write-Error "no 妙手 login at $authPath — log in once (or run the plugin's catpaw_login)."
  exit 1
}
$token = (Get-Content $authPath -Raw | ConvertFrom-Json).auth.accessToken
if (-not $token) { Write-Error "auth.json has no auth.accessToken"; exit 1 }

$launchConfig = @{
  baseURL    = $BaseUrl
  cookie     = "X-Passport-Token=$token"
  authTokens = @{ "x-passport-token" = $token }
  source     = "CatX"
  mode       = "CATX_APP"
} | ConvertTo-Json -Depth 5

$outFile = Join-Path ([System.IO.Path]::GetTempPath()) "dsh-catpaw-e2e.out"
$errFile = Join-Path ([System.IO.Path]::GetTempPath()) "dsh-catpaw-e2e.err"
Remove-Item $outFile, $errFile -ErrorAction SilentlyContinue

$proc = $null
$exit = 1
try {
  Write-Host "==> starting $(Split-Path $Cli -Leaf) server (launch config injected)"
  $env:CATPAW_CONFIG_CONTENT = $launchConfig
  $proc = Start-Process -FilePath $Cli -ArgumentList @("server", "--host", "127.0.0.1") `
    -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile

  # The CLI announces its listen URL on stdout; the plugin's own regex is the
  # contract, so reuse it verbatim.
  $server = ""
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-Path $outFile) {
      $match = [regex]::Match((Get-Content $outFile -ErrorAction SilentlyContinue) -join "`n", '(https?://127\.0\.0\.1:\d+)')
      if ($match.Success) { $server = $match.Groups[1].Value; break }
    }
    if ($proc.HasExited) {
      Write-Warning "the CLI exited early (code $($proc.ExitCode)):"
      Get-Content $outFile -ErrorAction SilentlyContinue | Write-Host
      Get-Content $errFile -ErrorAction SilentlyContinue | Write-Host
      break
    }
  }
  if (-not $server) { Write-Error "no listen URL within 30s"; return }
  Write-Host "==> server at $server"

  Write-Host "==> running the e2e steps (node cannot be spawned under the DSH sandbox, so this is the host that runs it)"
  if ($AllowPaid) {
    & node "$repo\scripts\e2e-real-cli.mjs" $server "--allow-paid" | Write-Host
  } else {
    & node "$repo\scripts\e2e-real-cli.mjs" $server | Write-Host
  }
  $exit = $LASTEXITCODE
}
catch {
  Write-Error "e2e run failed: $($_.Exception.Message)"
  $exit = 1
}
finally {
  # Always stop the server, or it outlives the script and hangs any caller
  # that tracks the process tree.
  if ($proc -and -not $proc.HasExited) {
    Write-Host "==> stopping the server"
    Stop-Process -Id $proc.Id -ErrorAction SilentlyContinue
    $proc.WaitForExit(5000) | Out-Null
  }
  Remove-Item $outFile, $errFile -ErrorAction SilentlyContinue
}
exit $exit
