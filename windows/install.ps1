<#
.SYNOPSIS
  Adds "Sweep" to the Windows Explorer right-click menu for folders (per user, no admin).

.DESCRIPTION
  Right-click a folder, or the empty space inside one, then Sweep >
    Clean build output | Deep clean (also dependencies) | Preview what would be removed
  Same engine and safety rules as the Sweep plugin for Orca. Needs Node.js 22.18 or newer;
  offers to install it with winget when it is missing.

  Install:    irm https://raw.githubusercontent.com/mathiassol/orca-sweep/main/windows/install.ps1 | iex
  Uninstall:  Settings > Apps > Sweep > Uninstall   (or run this script with -Uninstall)

  This file is ASCII on purpose: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
#>
param(
  [switch]$Uninstall,
  [string]$Ref = 'main'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$AppDir   = Join-Path $env:LOCALAPPDATA 'Sweep'
$Classes  = 'HKCU:\Software\Classes'
$MenuKeys = @("$Classes\Directory\shell\Sweep", "$Classes\Directory\Background\shell\Sweep")
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Sweep'
$Files = @('src/rules.ts', 'src/scan.ts', 'src/remove.ts', 'cli/sweep.ts', 'windows/sweep.ico', 'windows/install.ps1', 'orca-plugin.json', 'LICENSE')
$Ellipsis = [char]0x2026

function Say($text, $color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }

function Remove-Menu {
  foreach ($key in $MenuKeys + $UninstallKey) {
    if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force }
  }
}

if ($Uninstall) {
  Remove-Menu
  if (Test-Path -LiteralPath $AppDir) { Remove-Item -LiteralPath $AppDir -Recurse -Force -ErrorAction SilentlyContinue }
  Write-Host ''
  Say 'Sweep was removed from the right-click menu.' Green
  Write-Host ''
  return
}

Write-Host ''
Say 'Sweep for Windows Explorer' White
Write-Host ''

# --- Node.js 22.18+ (runs Sweep's TypeScript directly) ------------------------------------
function Get-NodeExe {
  $candidates = @()
  $onPath = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($onPath) { $candidates += $onPath.Source }
  $candidates += Join-Path $env:ProgramFiles 'nodejs\node.exe'
  foreach ($exe in $candidates) {
    if (-not (Test-Path -LiteralPath $exe)) { continue }
    try { $v = [version](& $exe -p 'process.versions.node') } catch { continue }
    $ok = ($v.Major -eq 22 -and $v.Minor -ge 18) -or ($v.Major -eq 23 -and $v.Minor -ge 6) -or ($v.Major -ge 24)
    if ($ok) { return @{ Path = $exe; Version = $v } }
  }
  return $null
}

$node = Get-NodeExe
if (-not $node) {
  Say 'Sweep needs Node.js 22.18 or newer, and none was found.' Yellow
  $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
  if ($winget) {
    $answer = Read-Host '  Install Node.js LTS with winget now? [Y/n]'
    if ($answer -eq '' -or $answer -match '^[yY]') {
      & winget install --id OpenJS.NodeJS.LTS -e --source winget --accept-package-agreements --accept-source-agreements
      $node = Get-NodeExe
    }
  }
  if (-not $node) {
    Say 'Install Node.js from https://nodejs.org (LTS), then run this again.' Red
    Write-Host ''
    return
  }
}
Say "Node.js $($node.Version) at $($node.Path)" DarkGray

# --- Files: from this checkout, or downloaded from GitHub -------------------------------
$checkout = $null
if ($PSScriptRoot) {
  $repo = Split-Path -Parent $PSScriptRoot
  if (Test-Path -LiteralPath (Join-Path $repo 'src\scan.ts')) { $checkout = $repo }
}
$staging = Join-Path $env:TEMP ("sweep-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging | Out-Null
try {
  foreach ($file in $Files) {
    $dest = Join-Path $staging $file
    New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
    if ($checkout) {
      Copy-Item -LiteralPath (Join-Path $checkout $file) -Destination $dest
    } else {
      $url = "https://raw.githubusercontent.com/mathiassol/orca-sweep/$Ref/$file"
      Invoke-WebRequest -Uri $url -OutFile $dest -UseBasicParsing
    }
  }
  $source = if ($checkout) { $checkout } else { "github.com/mathiassol/orca-sweep@$Ref" }
  Say "Files from $source" DarkGray

  # Sanity check before touching the registry: the CLI must start with this Node.
  $help = & $node.Path --no-warnings (Join-Path $staging 'cli\sweep.ts') --help 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Sweep's CLI did not start: $help" }

  if (Test-Path -LiteralPath $AppDir) { Remove-Item -LiteralPath $AppDir -Recurse -Force }
  Move-Item -LiteralPath $staging -Destination $AppDir
} finally {
  if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
}

# --- Right-click menu ---------------------------------------------------------------------
$cli  = Join-Path $AppDir 'cli\sweep.ts'
$icon = Join-Path $AppDir 'windows\sweep.ico'
function Command-For($action) { "`"$($node.Path)`" --no-warnings `"$cli`" $action `"%V`" --pause" }

function Set-Key($path, [hashtable]$values) {
  New-Item -Path $path -Force | Out-Null
  foreach ($name in $values.Keys) {
    $value = $values[$name]
    if ($value -is [int]) { New-ItemProperty -LiteralPath $path -Name $name -Value $value -PropertyType DWord -Force | Out-Null }
    else { New-ItemProperty -LiteralPath $path -Name $name -Value $value -PropertyType String -Force | Out-Null }
  }
}

$items = @(
  @{ Key = '1clean';   Verb = 'Clean build output';                  Action = 'clean' },
  @{ Key = '2deep';    Verb = "Deep clean (also dependencies)$Ellipsis"; Action = 'deep' },
  @{ Key = '3preview'; Verb = 'Preview what would be removed';       Action = 'preview'; Flags = 0x20 }  # separator before
)

Remove-Menu
foreach ($menu in $MenuKeys) {
  Set-Key $menu @{ MUIVerb = 'Sweep'; Icon = $icon; SubCommands = '' }
  foreach ($item in $items) {
    $values = @{ MUIVerb = $item.Verb; Icon = $icon }
    if ($item.Flags) { $values.CommandFlags = [int]$item.Flags }
    Set-Key "$menu\shell\$($item.Key)" $values
    Set-Key "$menu\shell\$($item.Key)\command" @{ '(default)' = (Command-For $item.Action) }
  }
}

# Listed in Settings > Apps, so it can be removed like any other app.
$version = (Get-Content -Raw -LiteralPath (Join-Path $AppDir 'orca-plugin.json') | ConvertFrom-Json).version
$uninstallCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $AppDir 'windows\install.ps1')`" -Uninstall"
Set-Key $UninstallKey @{
  DisplayName = 'Sweep (Explorer right-click menu)'
  DisplayVersion = "$version"
  Publisher = 'mathiassol'
  DisplayIcon = $icon
  InstallLocation = $AppDir
  URLInfoAbout = 'https://github.com/mathiassol/orca-sweep'
  UninstallString = $uninstallCmd
  NoModify = 1
  NoRepair = 1
}

Say "Installed Sweep $version." Green
Write-Host ''
Say 'Right-click any project folder (or the empty space inside one) > Sweep.'
if ([Environment]::OSVersion.Version.Build -ge 22000) {
  Say 'Windows 11: it is under "Show more options", or Shift + right-click to go straight there.' DarkGray
}
Say 'Remove it any time from Settings > Apps > Sweep.' DarkGray
Write-Host ''
