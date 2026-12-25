<#
.SYNOPSIS
  Builds native Windows artifacts for G0DM0D3 into dist/G0DM0D3/:
   1. g0d-win-sandbox.exe (Win32 AppContainer + JobObject + DPAPI + Keep-Awake helper)
   2. G0DM0D3.exe (Native WebView2 host when .NET 8 SDK is installed; zero-SDK Win32
      native launcher compiled via stock csc.exe otherwise)
   3. godmode.cmd & godmode.ps1 CLI shims
#>
$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Pkg = Get-Content (Join-Path $Root 'package.json') -Raw | ConvertFrom-Json
$Version = if ($env:G0D_VERSION) { $env:G0D_VERSION } else { $Pkg.version }
$OutDir = Join-Path $Root 'dist\G0DM0D3'
$NativeBinDir = Join-Path $Root 'native\windows\bin'

New-Item -ItemType Directory -Force -Path $OutDir, $NativeBinDir | Out-Null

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

$Csc = Resolve-CscExe
if (-not $Csc) {
  throw 'Could not locate Windows csc.exe (.NET Framework 4.x compiler).'
}

# 1. Compile native Windows AppContainer + DPAPI + Keep-Awake helper
$SandboxSrc = Join-Path $Root 'native\windows\g0d-win-sandbox.cs'
$SandboxBin = Join-Path $NativeBinDir 'g0d-win-sandbox.exe'
$SandboxOut = Join-Path $OutDir 'g0d-win-sandbox.exe'
Write-Host "Compiling native Windows AppContainer helper (g0d-win-sandbox.exe)..."
& $Csc /nologo /optimize+ /target:exe /platform:x64 `
  /r:System.Security.dll /r:System.Web.Extensions.dll `
  "/out:$SandboxBin" $SandboxSrc
if ($LASTEXITCODE -ne 0) { throw "Failed to compile g0d-win-sandbox.cs (exit $LASTEXITCODE)." }
& $SandboxBin --version | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Compiled g0d-win-sandbox.exe failed --version check (exit $LASTEXITCODE)." }
Copy-Item -Force $SandboxBin $SandboxOut
$SandboxStampJson = (@{
  sourceSha256 = (Get-FileSha256Hex $SandboxSrc)
  binarySha256 = (Get-FileSha256Hex $SandboxBin)
} | ConvertTo-Json -Compress) + "`n"
Write-Utf8NoBom "$SandboxBin.sha256" $SandboxStampJson
Write-Utf8NoBom "$SandboxOut.sha256" $SandboxStampJson

# 2. Build native G0DM0D3.exe desktop launcher
$HasDotnetSdk = $false
$Dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if ($Dotnet) {
  $sdks = & dotnet --list-sdks 2>$null
  if ($LASTEXITCODE -eq 0 -and ($sdks | Where-Object { $_ -match '^(?:8|9|[1-9]\d+)\.' })) {
    $HasDotnetSdk = $true
  }
}

$StandaloneSrc = Join-Path $Root 'native\windows\G0DM0D3StandaloneLauncher.cs'
if ($HasDotnetSdk) {
  Write-Host "Building native Windows WebView2 + JobObject host (dotnet 8+ SDK)..."
  & dotnet publish (Join-Path $Root 'native\windows\G0DM0D3.csproj') `
    -c Release -r win-x64 --self-contained true `
    -p:Version=$Version `
    -o $OutDir
  if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

  # Always verify the zero-SDK fallback launcher compiles cleanly so CI catches regressions.
  $StandaloneCheckOut = Join-Path $env:TEMP ("g0d-standalone-check-" + $PID + ".exe")
  try {
    Write-Host "Verifying zero-SDK fallback launcher compilation (G0DM0D3StandaloneLauncher.cs)..."
    & $Csc /nologo /optimize+ /target:winexe /platform:x64 `
      /r:System.Security.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll `
      "/out:$StandaloneCheckOut" $StandaloneSrc
    if ($LASTEXITCODE -ne 0) { throw "Failed to compile G0DM0D3StandaloneLauncher.cs (exit $LASTEXITCODE)." }
  } finally {
    Remove-Item -Force $StandaloneCheckOut -ErrorAction SilentlyContinue
  }
} else {
  Write-Host ".NET 8+ SDK not found; compiling zero-SDK native Windows launcher (G0DM0D3.exe via stock csc.exe)..."
  $LauncherOut = Join-Path $OutDir 'G0DM0D3.exe'
  & $Csc /nologo /optimize+ /target:winexe /platform:x64 `
    /r:System.Security.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    "/out:$LauncherOut" $StandaloneSrc
  if ($LASTEXITCODE -ne 0) { throw "Failed to compile G0DM0D3StandaloneLauncher.cs (exit $LASTEXITCODE)." }
}

# 3. Emit Windows CLI shims (godmode.cmd + godmode.ps1)
$NodeExe = Get-Command node.exe -CommandType Application -ErrorAction Stop
$NodeBin = (Resolve-Path -LiteralPath $NodeExe.Source).Path
$CliScript = Join-Path $Root 'bin\godmode.mjs'
$CmdNode = $NodeBin.Replace('%', '%%')
$CmdCli = $CliScript.Replace('%', '%%')
$CmdEncoding = if (($NodeBin + $CliScript) -match '[^\x00-\x7f]') { '"%SystemRoot%\System32\chcp.com" 65001 >nul || exit /b 1' } else { '' }
$PsNode = "'" + $NodeBin.Replace("'", "''") + "'"
$PsCli = "'" + $CliScript.Replace("'", "''") + "'"

$CmdShim = @"
@echo off
setlocal DisableDelayedExpansion
$CmdEncoding
if exist "%~dp0runtime\node.exe" (
  "%~dp0runtime\node.exe" "%~dp0runtime\bin\godmode.mjs" %*
) else (
  "$CmdNode" "$CmdCli" %*
)
"@ + "`r`n"
Write-Utf8NoBom (Join-Path $OutDir 'godmode.cmd') $CmdShim

$PsShim = @"
`$RuntimeNode = Join-Path `$PSScriptRoot 'runtime\node.exe'
if (Test-Path `$RuntimeNode) {
  & `$RuntimeNode (Join-Path `$PSScriptRoot 'runtime\bin\godmode.mjs') @args
} else {
  & $PsNode $PsCli @args
}
exit `$LASTEXITCODE
"@ + "`r`n"
Write-Utf8Bom (Join-Path $OutDir 'godmode.ps1') $PsShim

Write-Host "Built native Windows desktop bundle in $OutDir"
