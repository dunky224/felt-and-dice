# Felt & Dice: one-click setup and play for Windows.
# Installs nothing system-wide: it downloads Node.js and the game into one folder, then starts the game.
# Run again any time to play (it only downloads what is missing). Set $env:FD_UPDATE=1 first to fetch the latest version.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # makes downloads much faster in Windows PowerShell
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo   = 'dunky224/felt-and-dice'
$Branch = if ($env:FD_BRANCH) { $env:FD_BRANCH } else { 'feat/accounts-ui-wiring' }

function Say($m)  { Write-Host "`n==> $m" -ForegroundColor Yellow }
function Fail($m) { Write-Host "`nSomething went wrong: $m" -ForegroundColor Red; Write-Host 'Take a screenshot of this window and send it to whoever sent you this script.'; Read-Host 'Press Enter to close'; exit 1 }

try {
  # Pick a folder without spaces if we can (some tools dislike spaces in paths).
  $Root = 'C:\FeltAndDice'
  try { New-Item -ItemType Directory -Force -Path $Root | Out-Null; $t = Join-Path $Root '.w'; Set-Content $t 'x'; Remove-Item $t } catch { $Root = Join-Path $env:USERPROFILE 'FeltAndDice'; New-Item -ItemType Directory -Force -Path $Root | Out-Null }
  $NodeDir = Join-Path $Root 'node'
  $AppDir  = Join-Path $Root 'app'
  $DataDir = Join-Path $Root 'data'
  Write-Host "Felt & Dice will live in $Root (about 700 MB). Your chips and account are kept in $DataDir."

  # 1. Node.js (portable copy, no installer, no admin rights)
  if (-not (Test-Path (Join-Path $NodeDir 'node.exe'))) {
    Say 'Downloading Node.js (the engine that runs the game)...'
    $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
    $ver = ($index | Where-Object { $_.version -like 'v22.*' -and $_.lts } | Select-Object -First 1).version
    if (-not $ver) { $ver = ($index | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1).version }
    if (-not $ver) { Fail 'Could not find a Node.js 22 download.' }
    $zip = Join-Path $env:TEMP "node-$ver.zip"
    Invoke-WebRequest "https://nodejs.org/dist/$ver/node-$ver-win-x64.zip" -OutFile $zip
    $tmp = Join-Path $env:TEMP "node-extract-$ver"
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
    Expand-Archive $zip -DestinationPath $tmp -Force
    if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
    Move-Item (Join-Path $tmp "node-$ver-win-x64") $NodeDir
    Remove-Item $zip -Force
  }
  $env:PATH = "$NodeDir;$env:PATH"
  $npm = Join-Path $NodeDir 'npm.cmd'

  # 2. The game code (a zip from GitHub, so Git is not needed)
  $fresh = -not (Test-Path (Join-Path $AppDir 'package.json'))
  if ($fresh -or $env:FD_UPDATE) {
    Say 'Downloading the game...'
    $zip = Join-Path $env:TEMP 'felt-and-dice.zip'
    Invoke-WebRequest "https://github.com/$Repo/archive/refs/heads/$Branch.zip" -OutFile $zip
    $tmp = Join-Path $env:TEMP 'felt-and-dice-extract'
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
    Expand-Archive $zip -DestinationPath $tmp -Force
    New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
    $src = Get-ChildItem $tmp -Directory | Select-Object -First 1
    Copy-Item (Join-Path $src.FullName '*') $AppDir -Recurse -Force
    Remove-Item $zip -Force
    $fresh = $true
  }

  # 3. Install and build (first run takes a few minutes)
  Set-Location $AppDir
  if ($fresh -or -not (Test-Path (Join-Path $AppDir 'web\dist\index.html'))) {
    Say 'Setting up the game. This takes a few minutes the first time...'
    & $npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { Fail 'npm install failed.' }
    & $npm run build:web
    if ($LASTEXITCODE -ne 0) { Fail 'building the web app failed.' }
  }

  # 4. A launcher so next time is one double-click
  $launcher = Join-Path $Root 'Play Felt and Dice.cmd'
  @"
@echo off
title Felt and Dice
set "PATH=$NodeDir;%PATH%"
set "PLAY_DATA_DIR=$DataDir"
cd /d "$AppDir"
call "$npm" run play
pause
"@ | Set-Content -Encoding ASCII $launcher
  try {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $sc = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop 'Felt and Dice.lnk'))
    $sc.TargetPath = $launcher; $sc.WorkingDirectory = $Root; $sc.Save()
  } catch { }

  # 5. Play
  Say 'Starting Felt & Dice. Your browser will open in a moment.'
  Write-Host 'If Windows asks about the firewall, either choice is fine: the game only listens on this computer.'
  Write-Host 'Keep this window open while you play. Close it (or press Ctrl+C) to stop.'
  $env:PLAY_DATA_DIR = $DataDir
  & $npm run play
}
catch { Fail $_.Exception.Message }
