# 猎聘自动投递浏览器 独立一键部署脚本（Windows PowerShell）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 [-NoLaunch] [-Browser edge|chrome|brave]
param(
  [switch]$NoLaunch,
  [string]$Browser = "",
  [string]$InstallDir = "",
  [string]$ProfileDir = ""
)
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PkgDir = Join-Path $ScriptDir "extension"
if (!(Test-Path (Join-Path $PkgDir "manifest.json")) -or !(Test-Path (Join-Path $PkgDir "content.js"))) {
  Write-Host "❌ 未找到 extension 目录（请确认 install.ps1 与 extension 文件夹在一起）" -ForegroundColor Red
  exit 1
}
if ([string]::IsNullOrWhiteSpace($InstallDir)) { $InstallDir = Join-Path $env:LOCALAPPDATA "AutoApplyLiepin" }
if ([string]::IsNullOrWhiteSpace($ProfileDir)) { $ProfileDir = Join-Path $InstallDir "Profile" }

function Find-Browser([string]$name) {
  $candidates = @()
  if ($name -eq "edge") {
    $candidates = @(
      (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
      (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe")
    )
  } elseif ($name -eq "chrome") {
    $candidates = @(
      (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
      (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
      (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    )
  } elseif ($name -eq "brave") {
    $candidates = @(
      (Join-Path $env:ProgramFiles "BraveSoftware\Brave-Browser\Application\brave.exe"),
      (Join-Path ${env:ProgramFiles(x86)} "BraveSoftware\Brave-Browser\Application\brave.exe")
    )
  }
  foreach ($p in $candidates) { if ($p -and (Test-Path $p)) { return $p } }
  return $null
}

$BrowserNames = if ($Browser) { @($Browser.ToLower()) } else { @("edge", "chrome", "brave") }
$BrowserExe = $null; $BrowserFound = $null
foreach ($n in $BrowserNames) { $b = Find-Browser $n; if ($b) { $BrowserExe = $b; $BrowserFound = $n; break } }
if (-not $BrowserExe) {
  Write-Host "❌ 未找到 Edge / Chrome / Brave，请先安装其中一个浏览器。" -ForegroundColor Red
  exit 1
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
$target = Join-Path $InstallDir "extension"
if (Test-Path $target) { Remove-Item -Recurse -Force $target }
Copy-Item -Recurse -Force $PkgDir $target
foreach ($sz in @(16, 48, 128)) {
  $png = Join-Path $target "icons\icon$sz.png"
  $b64 = "$png.b64"
  if (-not (Test-Path $png) -and (Test-Path $b64)) {
    $raw = (Get-Content -Raw -Path $b64).Trim()
    [IO.File]::WriteAllBytes($png, [Convert]::FromBase64String($raw))
  }
}

$LaunchPs1 = Join-Path $InstallDir "launch-liepin-auto-apply-browser.ps1"
$launchContent = @"
`$ErrorActionPreference = "Stop"
`$BrowserExe = if (`$env:AUTO_APPLY_BROWSER_EXE) { `$env:AUTO_APPLY_BROWSER_EXE } else { "$BrowserExe" }
`$InstallBase = if (`$env:AUTO_APPLY_INSTALL_BASE) { `$env:AUTO_APPLY_INSTALL_BASE } else { "$InstallDir" }
`$Profile = if (`$env:AUTO_APPLY_PROFILE_DIR) { `$env:AUTO_APPLY_PROFILE_DIR } else { "$ProfileDir" }
`$ExtDir = Join-Path `$InstallBase "extension"
`$argsList = @(
  "--user-data-dir=`$Profile",
  "--load-extension=`$ExtDir",
  "--disable-features=DisableLoadExtensionCommandLineSwitch,msEdgeFirstRunExperience",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-search-engine-choice-screen",
  "--start-maximized",
  "https://c.liepin.com/"
)
if (`$env:AUTO_APPLY_DRY_RUN -eq "1") {
  Write-Host "BROWSER=`$BrowserExe"
  Write-Host "PROFILE=`$Profile"
  Write-Host "EXTENSION=`$ExtDir"
  `$argsList | ForEach-Object { Write-Host "ARG=`$_" }
  exit 0
}
New-Item -ItemType Directory -Force -Path `$Profile | Out-Null
Start-Process -FilePath `$BrowserExe -ArgumentList `$argsList
"@
Set-Content -Path $LaunchPs1 -Value $launchContent -Encoding UTF8

$CmdPath = Join-Path $InstallDir "启动猎聘自动投递浏览器.cmd"
$cmdContent = "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$LaunchPs1`" %*`r`n"
Set-Content -Path $CmdPath -Value $cmdContent -Encoding ASCII

$Desktop = [Environment]::GetFolderPath("Desktop")
if ($Desktop) { Copy-Item -Force $CmdPath (Join-Path $Desktop "启动猎聘自动投递浏览器.cmd") }
$Programs = [Environment]::GetFolderPath("Programs")
if ($Programs) {
  $MenuDir = Join-Path $Programs "猎聘自动投递浏览器"
  New-Item -ItemType Directory -Force -Path $MenuDir | Out-Null
  Copy-Item -Force $CmdPath (Join-Path $MenuDir "启动猎聘自动投递浏览器.cmd")
}

Write-Host "✅ 猎聘自动投递浏览器 部署完成"
Write-Host "   ├─ 浏览器: $BrowserExe"
Write-Host "   ├─ 扩展目录: $InstallDir\extension"
Write-Host "   ├─ 专用浏览器数据: $ProfileDir"
Write-Host "   └─ 以后启动: 桌面「启动猎聘自动投递浏览器.cmd」"
Write-Host "提示：首次打开在猎聘首页登录一次即可，之后会记住登录状态。请始终用「猎聘自动投递浏览器」打开网站。"

if (-not $NoLaunch) {
  Start-Process -FilePath $BrowserExe -ArgumentList @(
    "--user-data-dir=$ProfileDir",
    "--load-extension=$InstallDir\extension",
    "--disable-features=DisableLoadExtensionCommandLineSwitch,msEdgeFirstRunExperience",
    "--no-first-run", "--no-default-browser-check", "--disable-search-engine-choice-screen", "--start-maximized",
    "https://c.liepin.com/"
  )
  Write-Host "🚀 已启动 猎聘自动投递浏览器（已打开猎聘首页）。"
}
