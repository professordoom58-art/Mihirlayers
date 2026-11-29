<#
.SYNOPSIS
    Installs the Mihirlayers CEP panel for local After Effects development.

.DESCRIPTION
    Two things are needed for an unsigned CEP panel to load:

      1. PlayerDebugMode = 1 in HKCU:\Software\Adobe\CSXS.<n> for every CSXS
         runtime After Effects might use (10..13 here; 11 and 12 cover AE 2024
         through AE 2026). Without it CEP refuses to load the extension and the
         panel simply never appears under Window > Extensions.
      2. The built panel folder must live in the per-user CEP extensions
         directory: %APPDATA%\Adobe\CEP\extensions\com.mihirlayers.cep

    Rather than copying files (which goes stale after every rebuild), this
    script creates a directory *junction* from that path to <repo>\dist\cep, so
    `npm run build` (or `npm run watch`) updates the panel in place.

    Everything is per-user and reversible:
        Remove-Item "<CEP extensions>\com.mihirlayers.cep"
        Remove-ItemProperty "HKCU:\Software\Adobe\CSXS.12" PlayerDebugMode

.PARAMETER SkipBuild
    Do not run `npm run build` first. Use when dist/cep is already up to date.

.PARAMETER CepVersions
    CSXS runtime versions to enable. Defaults to 10..13.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File tools\install-dev-windows.ps1

.EXAMPLE
    .\tools\install-dev-windows.ps1 -SkipBuild
#>

[CmdletBinding()]
param(
    [switch] $SkipBuild,
    [int[]]  $CepVersions = @(10, 11, 12, 13)
)

$ErrorActionPreference = 'Stop'

# --- Paths ------------------------------------------------------------------

$repoRoot    = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$distCep     = Join-Path $repoRoot 'dist\cep'
$extensionId = 'com.mihirlayers.cep'
$cepRoot     = Join-Path $env:APPDATA 'Adobe\CEP\extensions'
$linkPath    = Join-Path $cepRoot $extensionId

function Write-Step($message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Write-Ok($message)   { Write-Host "    $message" -ForegroundColor Green }
function Write-Warn2($message) { Write-Host "    $message" -ForegroundColor Yellow }

Write-Step "Mihirlayers CEP dev install"
Write-Host "    repo     : $repoRoot"
Write-Host "    panel dir: $distCep"
Write-Host "    CEP dir  : $cepRoot"
Write-Host ""

# --- 1. Build ---------------------------------------------------------------

if ($SkipBuild) {
    Write-Step 'Skipping build (-SkipBuild)'
} else {
    Write-Step 'Building panel (npm run build)'
    Push-Location $repoRoot
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
    Write-Ok 'build ok'
}

$manifest = Join-Path $distCep 'CSXS\manifest.xml'
if (-not (Test-Path $manifest)) {
    throw "Missing $manifest. Run 'npm run build' first (or drop -SkipBuild)."
}

# --- 2. PlayerDebugMode -----------------------------------------------------

Write-Step 'Enabling CEP PlayerDebugMode (HKCU only)'
foreach ($version in $CepVersions) {
    $key = "HKCU:\Software\Adobe\CSXS.$version"
    if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -Path $key -Name 'PlayerDebugMode' -Value '1' -PropertyType String -Force | Out-Null
    Write-Ok "CSXS.$version -> PlayerDebugMode = 1"
}

# --- 3. Junction into the CEP extensions folder -----------------------------

Write-Step "Linking $linkPath"
if (-not (Test-Path $cepRoot)) {
    New-Item -ItemType Directory -Path $cepRoot -Force | Out-Null
}

$existing = Get-Item -LiteralPath $linkPath -Force -ErrorAction SilentlyContinue
if ($existing) {
    $target = $null
    if ($existing.LinkType) {
        $target = ($existing.Target | Select-Object -First 1)
    }

    if ($target -and ([IO.Path]::GetFullPath($target) -eq [IO.Path]::GetFullPath($distCep))) {
        Write-Ok 'junction already points at dist\cep (nothing to do)'
    } elseif ($existing.PSIsContainer -and -not $existing.LinkType) {
        # A real folder left over from an earlier copy-install: keep it out of
        # the way rather than deleting a user's files.
        $backup = "$linkPath.bak-$(Get-Date -Format 'yyyyMMddHHmmss')"
        Move-Item -LiteralPath $linkPath -Destination $backup
        Write-Warn2 "existing folder moved to $backup"
        $existing = $null
    } else {
        Remove-Item -LiteralPath $linkPath -Force -Recurse
        Write-Warn2 'stale link removed'
        $existing = $null
    }
}

if (-not $existing) {
    New-Item -ItemType Junction -Path $linkPath -Target $distCep | Out-Null
    Write-Ok "junction created -> $distCep"
}

# --- 4. Sanity check --------------------------------------------------------

$mainHtml = Join-Path $linkPath 'main\index.html' -ErrorAction SilentlyContinue
$check = Join-Path $linkPath 'CSXS\manifest.xml'
if (Test-Path $check) {
    Write-Ok 'manifest visible through the link'
} else {
    Write-Warn2 "could not read $check through the link - check permissions"
}

# --- 5. Next steps ----------------------------------------------------------

Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
Write-Host 'Next:'
Write-Host '  1. Fully quit and restart After Effects (CEP only scans extensions at startup).'
Write-Host '  2. Open Window > Extensions > Mihirlayers.'
Write-Host '  3. For live panel reloads use: npm run watch  (rebuilds dist/cep in place).'
Write-Host ''
Write-Host 'To undo:'
Write-Host "  Remove-Item '$linkPath' -Force"
foreach ($version in $CepVersions) {
    Write-Host "  Remove-ItemProperty 'HKCU:\Software\Adobe\CSXS.$version' PlayerDebugMode"
}
