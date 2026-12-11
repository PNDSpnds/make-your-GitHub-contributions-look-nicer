# 诗签 · 打包脚本
# 用法：在项目根目录执行  powershell -ExecutionPolicy Bypass -File build\build.ps1
#      加 -Zip 额外生成可直接拷走的压缩包；加 -SkipTest 跳过打包后自测。
param([switch]$Zip, [switch]$SkipTest)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$icon = Join-Path $root 'build\icon.ico'

Write-Host ''
Write-Host '=== 诗签 打包 ===' -ForegroundColor Cyan
Write-Host "项目目录：$root"

# ---------- 1. 找 node ----------
$node = $null
$cands = @(
  (Join-Path $env:USERPROFILE 'node\node-v26.13.1-win-x64\node.exe'),
  'C:\Users\pnds\node\node-v26.13.1-win-x64\node.exe'
)
foreach ($c in $cands) { if (Test-Path $c) { $node = $c; break } }
if (-not $node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $node = $cmd.Source }
}
if (-not $node) { throw '找不到 node.exe，请把 node 放到 PATH 或修改本脚本里的路径' }
Write-Host "node： $node"

# ---------- 2. 找 csc ----------
$csc = $null
foreach ($p in @(
  (Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)) { if (Test-Path $p) { $csc = $p; break } }
if (-not $csc) { throw '找不到 csc.exe（需要 .NET Framework 4.x）' }
Write-Host "csc：  $csc"

# ---------- 3. 生成图标 ----------
if (-not (Test-Path $icon)) {
  Write-Host '生成图标…'
  & $node (Join-Path $root 'tools\make-icon.js')
  if ($LASTEXITCODE -ne 0) { throw '图标生成失败' }
}

# ---------- 4. 准备目录 ----------
if (Test-Path $dist) { Remove-Item $dist -Recurse -Force }
$rtDir = Join-Path $dist '运行时'
$appDir = Join-Path $dist 'app'
$uiDir = Join-Path $appDir 'ui'
New-Item -ItemType Directory -Path $rtDir, $appDir, $uiDir -Force | Out-Null

# ---------- 5. 拷运行时 ----------
Write-Host '复制 node 运行时（约 95MB）…'
Copy-Item $node (Join-Path $rtDir 'node.exe') -Force

# ---------- 6. 拷程序 ----------
Write-Host '复制程序文件…'
Get-ChildItem (Join-Path $root 'src') -Filter *.js | ForEach-Object { Copy-Item $_.FullName $appDir -Force }
Get-ChildItem $uiDir -ErrorAction SilentlyContinue | Out-Null
Copy-Item (Join-Path $root 'src\ui\*') $uiDir -Force -Recurse

# ---------- 7. 编译托盘启动器 ----------
Write-Host '编译托盘启动器…'
$exe = Join-Path $dist '诗签.exe'
& $csc /nologo /target:winexe /codepage:65001 /optimize+ /win32icon:"$icon" /out:"$exe" `
  /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
  (Join-Path $root 'build\launcher.cs')
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $exe)) { throw "编译失败（退出码 $LASTEXITCODE）" }

# ---------- 8. 附带的启动脚本 ----------
$panel = @'
@echo off
cd /d "%~dp0"
if exist "运行时\node.exe" (
  "运行时\node.exe" "app\app.js" --open
) else (
  node "app\app.js" --open
)
'@
Set-Content -Path (Join-Path $dist '打开面板.cmd') -Value $panel -Encoding ASCII

$debug = @'
@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 调试模式：关闭窗口即停止
if exist "运行时\node.exe" (
  "运行时\node.exe" "app\app.js" --open
) else (
  node "app\app.js" --open
)
pause
'@
Set-Content -Path (Join-Path $dist '调试运行.cmd') -Value $debug -Encoding ASCII

$doc = Join-Path $root 'docs\使用说明.txt'
if (Test-Path $doc) { Copy-Item $doc (Join-Path $dist '使用说明.txt') -Force }

# ---------- 9. 打包后自测 ----------
if (-not $SkipTest) {
  Write-Host ''
  Write-Host '运行打包后自测…' -ForegroundColor Cyan
  & (Join-Path $rtDir 'node.exe') (Join-Path $appDir 'selftest.js')
  if ($LASTEXITCODE -ne 0) { throw '自测未通过，请检查上面的输出' }
}

# ---------- 10. 压缩 ----------
if ($Zip) {
  $zipPath = Join-Path $root '诗签-便携版.zip'
  if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
  Write-Host '压缩中…'
  # .NET Framework 的 CreateFromDirectory 会把条目名写成 a\b，少数解压工具会当成文件名里
  # 带反斜杠；这里手工建条目，统一用标准的 a/b。
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $za = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
  try {
    $base = (Resolve-Path $dist).Path.TrimEnd('\')
    Get-ChildItem -Path $base -Recurse -File | ForEach-Object {
      $rel = $_.FullName.Substring($base.Length + 1).Replace('\', '/')
      [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $za, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
    }
  } finally {
    $za.Dispose()
  }
  $mb = [math]::Round((Get-Item $zipPath).Length / 1MB, 1)
  Write-Host "已生成：$zipPath（$mb MB）" -ForegroundColor Green
}

$sizeMb = [math]::Round(((Get-ChildItem $dist -Recurse | Measure-Object Length -Sum).Sum) / 1MB, 1)
Write-Host ''
Write-Host "完成：$dist（$sizeMb MB）" -ForegroundColor Green
Write-Host '把整个 dist 文件夹拷到那台常年开机的电脑，双击 诗签.exe 即可。'
Write-Host ''
