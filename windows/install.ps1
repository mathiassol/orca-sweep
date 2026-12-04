<#
.SYNOPSIS
  Adds "Sweep" to the Windows File Explorer right-click menu for folders (per user, no admin).

.DESCRIPTION
  Right-click a folder, or the empty space inside one, then Sweep >
    Clean build output | Deep clean (also dependencies) | Preview what would be removed
  Same engine and safety rules as the Sweep plugin for Orca. Needs Node.js 22.18 or newer;
  offers to install it with winget when it is missing.

  On Windows 11 with Developer Mode on, Sweep registers as an app (a sparse package, like
  Zed or VS Code) so it sits in the top-level menu. Otherwise it uses the classic menu
  (Show more options / Shift + right-click).

  Install:    irm https://raw.githubusercontent.com/mathiassol/orca-sweep/main/windows/install.ps1 | iex
  Uninstall:  Settings > Apps > Sweep > Uninstall   (or run this script with -Uninstall)
  Options:    -Classic   always use the classic menu
              -Ref <git ref>   install from another branch or tag

  This file is ASCII on purpose: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
#>
param(
  [switch]$Uninstall,
  [switch]$Classic,
  [string]$Ref = 'main'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo     = 'mathiassol/orca-sweep'
$AppDir   = Join-Path $env:LOCALAPPDATA 'Sweep'
$PkgDir   = Join-Path $AppDir 'windows'
$PkgName  = 'mathiassol.Sweep'
$Classes  = 'HKCU:\Software\Classes'
$MenuKeys = @("$Classes\Directory\shell\Sweep", "$Classes\Directory\Background\shell\Sweep")
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Sweep'
$Files = @(
  'src/rules.ts', 'src/scan.ts', 'src/remove.ts', 'cli/sweep.ts', 'orca-plugin.json', 'LICENSE',
  'windows/install.ps1', 'windows/sweep.ico', 'windows/AppxManifest.xml',
  'windows/logo-44.png', 'windows/logo-50.png', 'windows/logo-150.png'
)
$Binaries = @('sweep_menu.dll', 'sweep.exe')   # built by CI, attached to each GitHub release
$Ellipsis = [char]0x2026

function Say($text, $color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }

function Remove-Package {
  $pkg = Get-AppxPackage -Name $PkgName -ErrorAction SilentlyContinue
  if ($pkg) { $pkg | Remove-AppxPackage -ErrorAction SilentlyContinue }
  # The COM surrogate may still hold the DLL for a moment after the package goes.
  Get-Process dllhost -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Modules.ModuleName -contains 'sweep_menu.dll' } catch { $false }
  } | Stop-Process -Force -ErrorAction SilentlyContinue
}

function Remove-ClassicMenu {
  foreach ($key in $MenuKeys) { if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force } }
}

function Remove-Folder($path) {
  for ($i = 0; $i -lt 5 -and (Test-Path -LiteralPath $path); $i++) {
    Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $path) { Start-Sleep -Milliseconds 400 }
  }
  if (Test-Path -LiteralPath $path) { throw "Couldn't remove $path (is a file in it open?)" }
}

if ($Uninstall) {
  Remove-Package
  Remove-ClassicMenu
  if (Test-Path -LiteralPath $UninstallKey) { Remove-Item -LiteralPath $UninstallKey -Recurse -Force }
  Remove-Folder $AppDir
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
  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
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

# --- Which menu this machine can have -----------------------------------------------------
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$win11 = [Environment]::OSVersion.Version.Build -ge 22000
$devMode = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' -ErrorAction SilentlyContinue).AllowDevelopmentWithoutDevLicense -eq 1
$wantModern = $win11 -and $arch -eq 'AMD64' -and $devMode -and -not $Classic

# --- Files: from this checkout, or downloaded from GitHub -------------------------------
$checkout = $null
if ($PSScriptRoot) {
  $root = Split-Path -Parent $PSScriptRoot
  if (Test-Path -LiteralPath (Join-Path $root 'src\scan.ts')) { $checkout = $root }
}
$staging = Join-Path $env:TEMP ("sweep-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging | Out-Null
$haveBinaries = $false
try {
  foreach ($file in $Files) {
    $dest = Join-Path $staging $file
    New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
    if ($checkout) { Copy-Item -LiteralPath (Join-Path $checkout $file) -Destination $dest }
    else { Invoke-WebRequest -Uri "https://raw.githubusercontent.com/$Repo/$Ref/$file" -OutFile $dest -UseBasicParsing }
  }
  $version = (Get-Content -Raw -LiteralPath (Join-Path $staging 'orca-plugin.json') | ConvertFrom-Json).version
  Say "Files from $(if ($checkout) { $checkout } else { "github.com/$Repo@$Ref" })" DarkGray

  if ($wantModern) {
    # A local build when installing from a checkout, else the release's CI-built binaries.
    $haveBinaries = $true
    foreach ($bin in $Binaries) {
      $dest = Join-Path $staging "windows\$bin"
      $local = if ($checkout) { Join-Path $checkout "windows\menu\target\release\$bin" } else { $null }
      try {
        if ($local -and (Test-Path -LiteralPath $local)) { Copy-Item -LiteralPath $local -Destination $dest }
        else { Invoke-WebRequest -Uri "https://github.com/$Repo/releases/download/v$version/$bin" -OutFile $dest -UseBasicParsing }
      } catch { $haveBinaries = $false }
    }
    if (-not $haveBinaries) { Say "Couldn't get the menu handler for v$version; using the classic menu." Yellow }
  }

  # Sanity check before touching anything: the CLI must start with this Node.
  $help = & $node.Path --no-warnings (Join-Path $staging 'cli\sweep.ts') --help 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Sweep's CLI did not start: $help" }

  Remove-Package   # an old registration would hold the DLL we are about to replace
  if (Test-Path -LiteralPath $AppDir) { Remove-Folder $AppDir }
  Move-Item -LiteralPath $staging -Destination $AppDir
} finally {
  if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
}
Set-Content -LiteralPath (Join-Path $PkgDir 'node-path.txt') -Value $node.Path -Encoding ASCII

$icon = Join-Path $PkgDir 'sweep.ico'
function Set-Key($path, [hashtable]$values) {
  New-Item -Path $path -Force | Out-Null
  foreach ($name in $values.Keys) {
    $value = $values[$name]
    $type = if ($value -is [int]) { 'DWord' } else { 'String' }
    New-ItemProperty -LiteralPath $path -Name $name -Value $value -PropertyType $type -Force | Out-Null
  }
}

# --- Top-level menu: register Sweep as a sparse app package -------------------------------
$modern = $false
if ($wantModern -and $haveBinaries) {
  $manifest = Join-Path $PkgDir 'AppxManifest.xml'
  $xml = (Get-Content -Raw -LiteralPath $manifest).Replace('Version="0.0.0.0"', "Version=""$version.0""")
  [IO.File]::WriteAllText($manifest, $xml)
  try {
    Add-AppxPackage -Register $manifest -ExternalLocation $PkgDir -ErrorAction Stop
    $modern = $true
  } catch {
    Say "Couldn't register the app package ($($_.Exception.Message.Trim())); using the classic menu." Yellow
  }
}

# --- Classic menu (Show more options), when the top-level one isn't available ---------------
Remove-ClassicMenu
if (-not $modern) {
  $cli = Join-Path $AppDir 'cli\sweep.ts'
  $items = @(
    @{ Key = '1clean';   Verb = 'Clean build output';                        Action = 'clean' },
    @{ Key = '2deep';    Verb = "Deep clean (also dependencies)$Ellipsis";   Action = 'deep' },
    @{ Key = '3preview'; Verb = 'Preview what would be removed';             Action = 'preview'; Flags = 0x20 }  # separator before
  )
  foreach ($menu in $MenuKeys) {
    Set-Key $menu @{ MUIVerb = 'Sweep'; Icon = $icon; SubCommands = '' }
    foreach ($item in $items) {
      $values = @{ MUIVerb = $item.Verb; Icon = $icon }
      if ($item.Flags) { $values.CommandFlags = [int]$item.Flags }
      Set-Key "$menu\shell\$($item.Key)" $values
      $command = "`"$($node.Path)`" --no-warnings `"$cli`" $($item.Action) `"%V`" --pause"
      Set-Key "$menu\shell\$($item.Key)\command" @{ '(default)' = $command }
    }
  }
}

# Listed in Settings > Apps, so it can be removed like any other app.
Set-Key $UninstallKey @{
  DisplayName = 'Sweep (Explorer right-click menu)'
  DisplayVersion = "$version"
  Publisher = 'mathiassol'
  DisplayIcon = $icon
  InstallLocation = $AppDir
  URLInfoAbout = "https://github.com/$Repo"
  UninstallString = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $PkgDir 'install.ps1')`" -Uninstall"
  NoModify = 1
  NoRepair = 1
}

Say "Installed Sweep $version." Green
Write-Host ''
Say 'Right-click any project folder (or the empty space inside one) > Sweep.'
if ($modern) {
  Say 'It is in the main menu, next to Open in Terminal.' DarkGray
} elseif ($win11) {
  Say 'It is under "Show more options", or Shift + right-click to go straight there.' DarkGray
  if (-not $devMode -and $arch -eq 'AMD64' -and -not $Classic) {
    Say 'For the main menu: Settings > System > For developers > Developer Mode, then run this again.' DarkGray
  }
}
Say 'Remove it any time from Settings > Apps > Sweep.' DarkGray
Write-Host ''
