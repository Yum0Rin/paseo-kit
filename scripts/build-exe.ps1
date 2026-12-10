# 打一个别人直接双击就能用的单文件 exe
#
#   pwsh -NoProfile -File scripts\build-exe.ps1
#
# 产出：dist\paseo-kit.exe
# 说明：--windowed 不带控制台黑框（图形界面为主）；命令行用法请走源码
#       `python -m kit acp list`，exe 带参数时输出看不到。

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "构建目录：$root"

# --add-data 用绝对路径：--specpath 会把相对路径解析到 spec 所在目录，
# 写 "kit/providers.json" 会被当成 build-exe\kit\providers.json 而报找不到。
$providers = Join-Path $root "kit\providers.json"
$modules = Join-Path $root "modules"

python -m PyInstaller --noconfirm --clean --onefile --windowed `
  --name paseo-kit `
  --collect-all customtkinter `
  --add-data "$providers;kit" `
  --add-data "$modules;modules" `
  --paths $root `
  --distpath dist --workpath build-exe --specpath build-exe `
  scripts/kit_entry.py

if ($LASTEXITCODE -ne 0) { throw "PyInstaller 失败" }

$exe = Join-Path $root "dist\paseo-kit.exe"
if (-not (Test-Path $exe)) { throw "没找到产物 $exe" }
$size = [math]::Round((Get-Item $exe).Length / 1MB, 1)
Write-Host "产出：$exe（$size MB）"
