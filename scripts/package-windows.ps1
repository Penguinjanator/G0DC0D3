<#
.SYNOPSIS
  Packages G0DM0D3 for Windows x64 with native Windows launcher (WebView2 or stock Win32),
  native AppContainer/DPAPI helper (g0d-win-sandbox.exe), and bundled Node.js 22 runtime
  into dist/release/G0DM0D3-<version>-windows-x64.zip.
#>
$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Pkg = Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json
$Version = if ($env:G0D_VERSION) { $env:G0D_VERSION } else { $Pkg.version }
$OutDir = Join-Path $Root 'dist\release'
$StageDir = Join-Path $Root "dist\stage-windows-$Version"
$RuntimeDir = Join-Path $StageDir 'runtime'

Remove-Item -Recurse -Force $StageDir -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $OutDir, $RuntimeDir | Out-Null

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
}

function Write-Utf8Bom([string]$Path, [string]$Content) {
  [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($true)))
}

function Get-FileSha256Hex([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Resolve-CscExe {
  $candidates = @(
    (Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  $cmd = Get-Command csc.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

# 1. Bundle zero-dependency runtime assets
foreach ($dir in @('src', 'public', 'bin', 'data', 'native')) {
  $srcPath = Join-Path $Root $dir
  if (Test-Path $srcPath) {
    Copy-Item -Recurse -Force $srcPath (Join-Path $RuntimeDir $dir)
  }
}
& node (Join-Path $Root 'scripts/stage-examples.mjs') $RuntimeDir
if ($LASTEXITCODE -ne 0) { throw "Could not stage the desktop examples." }
foreach ($file in @('package.json', 'LICENSE', 'README.md')) {
  $srcFile = Join-Path $Root $file
  if (Test-Path $srcFile) {
    Copy-Item -Force $srcFile (Join-Path $RuntimeDir $file)
  }
}
$BuildCommit = try { (& git rev-parse --short=7 HEAD 2>$null).Trim() } catch { 'unknown' }
if (-not $BuildCommit) { $BuildCommit = 'unknown' }
$PkgPath = Join-Path $RuntimeDir 'package.json'
if (Test-Path $PkgPath) {
  $PkgObj = Get-Content -Raw $PkgPath | ConvertFrom-Json
  if ($Version) { $PkgObj.version = $Version }
  $PkgObj | Add-Member -NotePropertyName 'buildCommit' -NotePropertyValue $BuildCommit -Force
  Write-Utf8NoBom $PkgPath (($PkgObj | ConvertTo-Json -Depth 10) + "`n")
}

# 2. Bundle portable node.exe from the build runner
$NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
Copy-Item -Force $NodeExe (Join-Path $RuntimeDir 'node.exe')

# 3. Compile native Windows AppContainer + DPAPI + Keep-Awake helper
$Csc = Resolve-CscExe
if ($Csc) {
  $SandboxSrc = Join-Path $Root 'native\windows\g0d-win-sandbox.cs'
  $RuntimeNativeBin = Join-Path $RuntimeDir 'native\windows\bin'
  New-Item -ItemType Directory -Force -Path $RuntimeNativeBin | Out-Null
  $SandboxExe = Join-Path $RuntimeNativeBin 'g0d-win-sandbox.exe'
  Write-Host "Compiling native Windows AppContainer helper (g0d-win-sandbox.exe)..."
  & $Csc /nologo /optimize+ /target:exe /platform:x64 `
    /r:System.Security.dll /r:System.Web.Extensions.dll `
    "/out:$SandboxExe" $SandboxSrc
  if ($LASTEXITCODE -ne 0) { throw "Failed to compile g0d-win-sandbox.cs (exit $LASTEXITCODE)." }
  $StageSandboxExe = Join-Path $StageDir 'g0d-win-sandbox.exe'
  Copy-Item -Force $SandboxExe $StageSandboxExe
  $SandboxStampJson = (@{
    sourceSha256 = (Get-FileSha256Hex $SandboxSrc)
    binarySha256 = (Get-FileSha256Hex $SandboxExe)
  } | ConvertTo-Json -Compress) + "`n"
  Write-Utf8NoBom "$SandboxExe.sha256" $SandboxStampJson
  Write-Utf8NoBom "$StageSandboxExe.sha256" $SandboxStampJson
}

# 4. Compile native WebView2 + JobObject launcher when .NET 8+ SDK is available,
#    or fall back to zero-SDK stock csc.exe standalone native launcher.
$HasDotnetSdk = $false
$Dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if ($Dotnet) {
  $sdks = & dotnet --list-sdks 2>$null
  if ($LASTEXITCODE -eq 0 -and ($sdks | Where-Object { $_ -match '^(?:8|9|[1-9]\d+)\.' })) {
    $HasDotnetSdk = $true
  }
}

if ($HasDotnetSdk) {
  Write-Host "Building native Windows WebView2 + JobObject launcher..."
  & dotnet publish (Join-Path $Root 'native\windows\G0DM0D3.csproj') `
    -c Release -r win-x64 --self-contained true `
    -p:Version=$Version `
    -o $StageDir
  if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }
} elseif ($Csc) {
  Write-Host ".NET 8+ SDK not installed; compiling zero-SDK native G0DM0D3.exe launcher via stock csc.exe..."
  $LauncherSrc = Join-Path $Root 'native\windows\G0DM0D3StandaloneLauncher.cs'
  & $Csc /nologo /optimize+ /target:winexe /platform:x64 `
    /r:System.Security.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    "/out:$(Join-Path $StageDir 'G0DM0D3.exe')" $LauncherSrc
  if ($LASTEXITCODE -ne 0) { throw "Failed to compile G0DM0D3StandaloneLauncher.cs (exit $LASTEXITCODE)." }
} else {
  Write-Host "No C# compiler installed; emitting portable G0DM0D3.cmd launcher."
  $PortableCmd = @"
@echo off
setlocal
"%~dp0runtime\node.exe" "%~dp0runtime\src\server.mjs" %*
"@ + "`r`n"
  Write-Utf8NoBom (Join-Path $StageDir 'G0DM0D3.cmd') $PortableCmd
}

# 5. Emit godmode.cmd & godmode.ps1 CLI shims for Windows terminals
$CliCmd = @"
@echo off
setlocal
"%~dp0runtime\node.exe" "%~dp0runtime\bin\godmode.mjs" %*
"@ + "`r`n"
Write-Utf8NoBom (Join-Path $StageDir 'godmode.cmd') $CliCmd

$CliPs = @"
& (Join-Path `$PSScriptRoot 'runtime\node.exe') (Join-Path `$PSScriptRoot 'runtime\bin\godmode.mjs') @args
exit `$LASTEXITCODE
"@ + "`r`n"
Write-Utf8Bom (Join-Path $StageDir 'godmode.ps1') $CliPs

$ZipPath = Join-Path $OutDir "G0DM0D3-$Version-windows-x64.zip"
Remove-Item -Force $ZipPath -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $StageDir '*') -DestinationPath $ZipPath -CompressionLevel Optimal
Write-Host "Built $ZipPath"
